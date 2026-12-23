from datetime import date
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, urlparse

from chart_data.identity import ArtistIndex, digest, load_artist_aliases, load_artist_profiles
from chart_data.rankings import (build_snapshot, catalog_status, group_recordings, order, recording_artwork,
                                 recording_key, score_sights, select_issues, artist_score, points)
from chart_data.sources import (OFFICIAL, SOURCES, apple, artwork_url, canonicalize_japan_artists,
                                enrich_kugou_artwork, fetch, netease, new_row, parse_billboard, parse_japan,
                                person, qq, validate)
from scripts.collect_artist_top import fuse_artist
from scripts.enrich_apple import enrich, resolve_credits, track_page_credits
from scripts.enrich_musicbrainz import match_recording
from scripts.generate import public_snapshot
from scripts.export_feed import artist_paths, search_parts
from scripts.evaluate_artists import compare_weeks
from chart_data.sources import OFFICIAL_URLS

WEEK = date(2026, 12, 12)
NETEASE_COVER = 'https://p2.music.126.net/pvktHNC7hTN_2dKL7Is0kw==/109951174237859282.jpg?param=480y480'
KUGOU_COVER = 'https://imgessl.kugou.com/stdmusic/400/20230413/20230413131617714479.jpg'


def track(rank=1, id='one', title='歌曲', artist='歌手', language='mandarin', **fields):
    return new_row(rank, id, title, [person(artist)], language=language, **fields)


def source(key, *rows, depth=None, issue='2026-12-11'):
    frame = {'source': key, 'issue': issue, 'rows': list(rows), 'depth': depth or len(rows),
             'captured': f'{issue}T00:00:00Z', 'url': 'https://example.org/chart'}
    frame['complete'] = validate(key, frame)
    return frame


class ChartTests(unittest.TestCase):
    def test_unclassified_hits_remain_searchable_without_affecting_scores(self):
        frame = source('netease-western', track(title='Hong Kong', language=None))
        snapshot, audit = build_snapshot([frame], WEEK)
        self.assertFalse(snapshot['charts']['english']['rows'])
        self.assertFalse(snapshot['charts']['artists']['rows'])
        self.assertEqual(len(snapshot['sourceOnly']), 1)
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = search_parts(root, snapshot['week'], snapshot['charts'], snapshot['sourceOnly'] * 2)
            songs = json.loads((root / 'pages' / files[0]).read_text())['songs']
            self.assertEqual(len(songs), 1)
            self.assertEqual(songs[0]['title'], 'Hong Kong')
            self.assertEqual(songs[0]['chartLabel'], SOURCES['netease-western'].label + ' #1')

    def test_published_official_issue_stays_in_provider_order_and_out_of_artist_rankings(self):
        for key, size in OFFICIAL.items():
            cover = 'https://charts-static.billboard.com/img/1994/12/track-180x180.jpg'
            rows = [track(i, str(i), '相同曲名', '相同署名', delta=2, artworkUrl=cover)
                    for i in range(1, size + 1)]
            data = source(key, *rows)
            snapshot, audit = build_snapshot([data], WEEK)
            view = snapshot['charts'][key]
            self.assertEqual(view['title'], 'Billboard')
            self.assertEqual(view['issue'], data['issue'])
            self.assertEqual(audit['recordings'], 0)
            self.assertEqual([x['rank'] for x in view['rows']], list(range(1, size + 1)))
            self.assertEqual([x['evidence'][0]['sourceId'] for x in view['rows']], [str(i) for i in range(1, size + 1)])
            self.assertTrue(all(x['delta'] == 2 for x in view['rows']))
            self.assertTrue(all(x['artworkUrl'] == cover for x in view['rows']))
            self.assertEqual(snapshot['artistSongs'], {})
            self.assertEqual(snapshot['charts']['artists']['rows'], [])
            self.assertTrue(all(not chart['rows'] for chart in snapshot['charts'].values() if chart is not view))
            snapshot['preview'] = False
            result = public_snapshot(snapshot)
            self.assertEqual(result['charts'][key]['rows'], view['rows'])
            self.assertEqual(result['sourceIssues'][key]['issue'], data['issue'])

    @staticmethod
    def billboard_page(ranks):
        return '<div id="chart-date-picker" data-chart-code="HSI" data-date="2026-12-12"></div>' + ''.join(
            f'<ul class="o-chart-results-list-row"><li><span class="c-label">{rank}</span></li>'
            '<li><img class="c-lazy-image__img" src="/placeholder.gif" '
            'data-lazy-src="https://charts-static.billboard.com/img/2026/12/track-180x180.jpg"></li>'
            f'<li><h3 class="c-title">Song {rank}</h3><span class="c-label">Artist &amp; Guest</span>'
            '<span class="c-span">LW</span><ul><li><span class="c-label">'
            f'{"4" if rank == 1 else "-"}</span></li></ul></li></ul>'
            for rank in ranks
        )

    def test_billboard_fetch_parses_full_dated_issue(self):
        key = 'billboard-hot-100'
        html = self.billboard_page(range(1, 101))
        with patch('chart_data.sources.read_url', return_value=html) as read_url:
            data = fetch(key, '2026-12-12')
        read_url.assert_called_once_with(f'{OFFICIAL_URLS[key]}2026-12-12/')
        self.assertTrue(data['complete'])
        self.assertEqual(data['url'], f'{OFFICIAL_URLS[key]}2026-12-12/')
        self.assertEqual(data['rows'][0]['title'], 'Song 1')
        self.assertEqual(data['rows'][0]['artists'], [person('Artist & Guest')])
        self.assertEqual(data['rows'][0]['delta'], 3)
        self.assertNotIn('delta', data['rows'][1])
        self.assertTrue(data['rows'][0]['artworkUrl'].endswith('/track-180x180.jpg'))

    def test_billboard_rejects_wrong_issue_and_bad_rank_sequences(self):
        with self.assertRaisesRegex(ValueError, 'requested 2026-12-05, got 2026-12-12'):
            parse_billboard(self.billboard_page(range(1, 101)), '2026-12-05')
        with self.assertRaisesRegex(ValueError, 'out-of-order'):
            parse_billboard(self.billboard_page(reversed(range(1, 101))))
        with patch('chart_data.sources.read_url', return_value=self.billboard_page(range(1, 100))):
            data = fetch('billboard-hot-100')
        self.assertIn('99 of 100', data['error'])
        self.assertNotIn('rows', data)

    def test_old_global_200_archive_does_not_affect_active_charts(self):
        retired = 'billboard-global-200'
        hot = source('billboard-hot-100', *(track(i, str(i)) for i in range(1, 101)))
        japanese = source('japan-hot-100', track(language='japanese'))
        archived = source(retired, *(track(i, str(i)) for i in range(1, 201)))
        previous = {'week': '2026-12-05', 'charts': {retired: {'kind': 'official', 'rows': []}}}
        current = build_snapshot([hot, japanese], WEEK)
        legacy = build_snapshot([hot, japanese, archived], WEEK, previous=previous)
        self.assertEqual(legacy, current)
        snapshot, audit = legacy
        self.assertNotIn(retired, snapshot['charts'])
        self.assertNotIn(retired, snapshot['sourceIssues'])
        self.assertNotIn(retired, audit['counts'])
        self.assertEqual(len(snapshot['charts']['billboard-hot-100']['rows']), 100)
        self.assertEqual(len(snapshot['charts']['japanese']['rows']), 1)

    def test_artist_rollup_uses_the_entire_discography_with_diminishing_returns(self):
        hit = {'score': 1, 'artists': ['a']}
        three = artist_score([hit] * 3)
        four = artist_score([hit] * 4)
        self.assertAlmostEqual(four - three, 0.65**3)
        self.assertGreater(artist_score([hit] * 41), artist_score([hit] * 40))
        self.assertLess(artist_score([hit] * 41) - artist_score([hit] * 40), four - three)
        self.assertAlmostEqual(artist_score([dict(hit, artists=['a', 'b'])] * 4), four / 2)
        self.assertLess(artist_score([dict(hit, score=0.01)] * 100), artist_score([hit]))

    def test_artist_volume_cannot_swamp_the_leading_hits(self):
        def score(*ranks):
            return artist_score([{'score': points(rank, 100, 'balanced'), 'artists': ['a']} for rank in ranks])

        self.assertLess(score(*([50] * 1000)), score(1))
        self.assertGreater(score(16, 17, 18, 19, 20), score(1))
        self.assertGreater(score(1, 2, 3), score(*range(20, 100)))
        self.assertAlmostEqual(score(1, 1, 1) / score(*([1] * 1000)), 1 - 0.65**3)
        self.assertAlmostEqual(score(8, 10, 3), score(3, 8, 10))
        self.assertLess(score(1, 2, 3), score(1, 2, 3, 100))

    def test_artist_replay_groups_full_credits_and_rejects_partial_weeks(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            ref = [[i, f'歌手{i}'] for i in range(1, 101)]
            (root / '2026-12-09-artist.json').write_text(json.dumps(ref))
            tracks = root / '2026-12-09-hot100.json'
            tracks.write_text(json.dumps(ref[:-1]))
            with self.assertRaisesRegex(ValueError, 'complete weekly chart'):
                compare_weeks(root)
            tracks.write_text(json.dumps([[1, '歌手１'], [2, '歌手1'], *ref[2:]]))
            result = compare_weeks(root)['p=0.65'][0]
            self.assertEqual(result['inputCandidates'], 99)
            self.assertEqual(result['top20Hits'], 19)

    def test_balanced_rank_curve_is_monotonic_and_preserves_peak_and_cutoff(self):
        for depth in (10, 50, 100, 300):
            curve = [points(i, depth, 'balanced') for i in range(1, depth + 2)]
            self.assertEqual(curve[0], 1)
            self.assertEqual(curve[-1], 0)
            self.assertTrue(all(a > b for a, b in zip(curve, curve[1:])))
            self.assertGreater(curve[depth // 2], points(depth // 2 + 1, depth, 'cutoff'))

    def test_same_provider_family_cannot_add_votes(self):
        a = source('qq-hot', track())
        b = source('qq-mainland', track())
        c = source('netease-hot', track())
        observations = [(chart, chart['rows'][0]) for chart in (a, b, c)]
        self.assertEqual(score_sights(observations, 'balanced'), 2)
        self.assertEqual(score_sights(observations, 'cutoff'), 2)
        self.assertEqual(score_sights(observations[:2], 'cutoff'), 1)

    def test_equal_ranking_evidence_uses_the_same_visible_place(self):
        rows = [{'id': 'a', 'score': 1, 'support': 1, 'best': 1},
                {'id': 'b', 'score': 1, 'support': 1, 'best': 1},
                {'id': 'c', 'score': 0.5, 'support': 1, 'best': 2}]
        ranked = order(rows)
        self.assertEqual([r['rank'] for r in ranked], [1, 2, 3])
        self.assertEqual([r.get('tiedRank') for r in ranked], [1, 1, None])

    def test_ambiguous_versions_are_never_bridged_by_unknown_duration(self):
        a = source('qq-hot', track(duration=220))
        b = source('netease-hot', track(duration=244))
        c = source('apple-cn', track())
        grouped, collisions = group_recordings({x['source']: x for x in (a, b, c)}, {})
        self.assertEqual(sorted(map(len, grouped.values())), [1, 1, 1])
        self.assertEqual(len(collisions), 1)

    def test_same_names_remain_separate_for_distinct_artists(self):
        a = source('qq-hot', track(artist='甲'))
        b = source('netease-hot', track(artist='乙'))
        snapshot, audit = build_snapshot([a, b], WEEK)
        self.assertEqual(audit['counts']['mandarin'], 2)
        self.assertEqual(audit['counts']['artists'], 2)
        self.assertTrue(all(len(rows) == 1 for rows in snapshot['artistSongs'].values()))

    def test_reviewed_duet_is_indexed_under_both_singers(self):
        apple = source('apple-cn', track(title='合唱', artist='甲 & 乙', unresolvedArtistCredit=True),
                       track(2, 'band', '乐队歌曲', '同一支 & 乐队'),
                       track(3, 'solo', '独唱', '甲'))
        reviews = {'recordings': {'apple:one': {'credits': [person('甲'), person('乙')]}}}
        snapshot, _ = build_snapshot([apple], WEEK, reviews)
        artists = {row['title']: row['id'] for row in snapshot['charts']['artists']['rows']}
        self.assertEqual(set(artists), {'甲', '乙', '同一支 & 乐队'})
        self.assertEqual({row['title'] for row in snapshot['artistSongs'][artists['甲']]}, {'合唱', '独唱'})
        self.assertEqual([row['title'] for row in snapshot['artistSongs'][artists['乙']]], ['合唱'])

    def test_same_provider_new_edition_needs_matching_metadata(self):
        def row(key, year='2026', rank=1):
            return new_row(rank, key, '同一首', [person('歌手', '42')], duration=211,
                           release=f'{year}-12-01', language='mandarin')

        datasets = [source('apple-cn', row('single'), row('other-version', '2025', 2)),
                    source('apple-tw', row('region'))]
        snapshot, _ = build_snapshot(datasets, WEEK)
        rows = snapshot['charts']['mandarin']['rows']
        self.assertEqual(len(rows), 2)
        self.assertEqual([hit['sourceId'] for hit in rows[0]['evidence']], ['single', 'region'])
        self.assertEqual(rows[0]['score'], 1)

    def test_qq_single_and_album_tracks_need_shared_audio_evidence_to_merge(self):
        def recording(key, title, release, signature, version=None):
            return new_row(1, key, title, [person('歌手', '42')], duration=226,
                           release=release, mediaSignature=signature, version=version)
        first = source('qq-hk', recording('one', '無名歌', '2026-01-01', '120:240:360:480'))
        second = source('joox-hk', recording('two', '无名歌', '2026-12-01', '120:240:360:480'))
        records, _ = group_recordings({'first': first, 'second': second}, {})
        self.assertEqual(len(records), 1)
        second['rows'][0]['version'] = 'Live'
        records, _ = group_recordings({'first': first, 'second': second}, {})
        self.assertEqual(len(records), 2)

    def test_artist_top_merges_cross_provider_songs_with_mastering_duration_drift(self):
        qq = source('qq-hot',
                    track(1, 'qq1', '我知道', artist='BY2', duration=250.0),
                    track(2, 'qq2', '爱丫爱丫', artist='BY2', duration=231.0),
                    track(3, 'qq3', '长版本', artist='BY2', duration=240.0))
        netease = source('netease-hot',
                         track(1, 'ne1', '我知道', artist='By2', duration=245.952),
                         track(2, 'ne2', '爱丫爱丫', artist='By2', duration=234.024),
                         track(3, 'ne3', '长版本', artist='By2', duration=255.0))
        qq.update(listId='qq-artist-by2', listLabel='QQ')
        netease.update(listId='netease-artist-by2', listLabel='网易云')
        artist = digest('artist', 'by2')
        index = ArtistIndex({}, {})
        fused = fuse_artist(artist, [qq, netease], {}, index)
        titles = [row['title'] for row in fused['rows']]
        self.assertEqual(titles.count('我知道'), 1)
        self.assertEqual(titles.count('爱丫爱丫'), 1)
        # 15s drift must still stay separate as distinct editions.
        self.assertEqual(titles.count('长版本'), 2)

    def test_artist_top_fuses_direct_lists_and_attaches_weekly_as_evidence(self):
        qq = source('qq-hot', track(1, 'a', '測試歌曲', duration=210),
                    track(2, 'cover', '別首', artist='歌手乙', duration=235))
        netease = source('netease-hot', track(1, 'b', '测试歌曲', duration=210.4),
                         track(2, 'live', '测试歌曲 (Live)', duration=208))
        apple = source('apple-hk', track(1, 'week', '測試歌曲', duration=210.4),
                       track(2, 'week-only', '本週限定', duration=200))
        qq.update(listId='qq-artist-id', listLabel='QQ')
        netease.update(listId='netease-artist-id', listLabel='网易云')
        artist = digest('artist', '歌手')
        index = ArtistIndex({}, {})
        result = fuse_artist(artist, [qq, netease], {'apple-hk': apple}, index)
        self.assertEqual({source['family'] for source in result['sources']}, {'tme', 'netease'})
        self.assertEqual([row['title'] for row in result['rows']], ['测试歌曲', '测试歌曲 (Live)'])
        self.assertEqual({entry['source'] for entry in result['rows'][0]['evidence']},
                         {'qq-artist-id', 'netease-artist-id', 'apple-hk'})

    def test_artist_alias_requires_precise_corroboration_and_preserves_all_sightings(self):
        def hit(rank, identifier, title, artist_id, duration, **metadata):
            return new_row(rank, identifier, title, [person('歌手', artist_id)], duration=duration, **metadata)

        apple = source('apple-cn', hit(4, 'apple', 'かげ', 'apple-artist', 220.667), depth=50)
        netease = source('netease-hot', hit(2, 'net-a', 'かけ\u3099', 'net-artist', 220.666),
                         hit(7, 'net-b', 'かげ', 'net-artist', 220.666), depth=50)
        qq = source('qq-hot', hit(2, 'qq', 'かげ (影子)', 'qq-artist', 220),
                    hit(8, 'edit', 'かげ -Anime Edit- (影子)', 'qq-artist', 220),
                    hit(9, 'language', 'かげ (English Version)', 'qq-artist', 220), depth=50)
        frames = [apple, netease, qq]
        for frame in frames:
            frame.update(listId=frame['source'] + '-artist', listLabel=frame['source'], depth=50)
        artist = digest('artist', '歌手')
        index = ArtistIndex({}, {})
        audit = {}
        result = fuse_artist(artist, frames, {}, index, audit=audit)
        merged = next(row for row in result['rows'] if row['title'] == 'かげ')
        self.assertEqual({entry['sourceId'] for entry in merged['evidence']}, {'apple', 'net-a', 'net-b', 'qq'})
        self.assertAlmostEqual(audit['ranked'][0]['score'], score_sights([
            (apple, apple['rows'][0]), (netease, netease['rows'][0]), (qq, qq['rows'][0])], 'balanced'))
        self.assertEqual(len(result['rows']), 3)

        no_witness = fuse_artist(artist, [netease, qq], {}, index)
        self.assertEqual(len(no_witness['rows']), 5)
        netease['rows'][0]['isrc'] = 'USAAA2600001'
        netease['rows'][1]['isrc'] = 'USAAA2600002'
        conflict = fuse_artist(artist, frames, {}, index)
        for row in conflict['rows']:
            ids = {entry['sourceId'] for entry in row['evidence']}
            self.assertFalse({'net-a', 'net-b'} <= ids)
        self.assertEqual(len(conflict['rows']), 6)

    def test_artist_cutoff_keeps_all_rank_fifty_rows_and_exports_compatible_indices(self):
        frames = [
            source('qq-hot', *(track(i, str(i), f'歌曲 {i}') for i in range(1, 53)), depth=55),
            source('netease-hot', track(50, 'net', '第二首并列'), depth=55),
            source('apple-cn', track(50, 'apple', '第三首并列'), depth=55),
        ]
        for frame in frames:
            frame.update(listId=frame['source'] + '-artist', listLabel=frame['source'])
        artist = digest('artist', '歌手')
        audit = {}
        detail = fuse_artist(artist, frames, {}, ArtistIndex({}, {}), audit=audit)
        self.assertEqual([(row['rank'], row['tiedRank']) for row in detail['rows'][49:]],
                         [(50, 50), (51, 50), (52, 50)])
        self.assertEqual(audit['ranked'][52]['rank'], 53)
        self.assertNotIn('歌曲 51', {row['title'] for row in detail['rows']})
        with TemporaryDirectory() as directory:
            target = Path(directory)
            for version, length in [(2, 50), (3, 52)]:
                files = artist_paths(target, str(WEEK), {artist: detail}, {artist}, version)
                page = json.loads((target / 'pages' / files['featured'][artist]).read_bytes())
                self.assertEqual(len(page['rows']), length)
            invalid = {**detail, 'rows': detail['rows'] + [audit['ranked'][52]]}
            with self.assertRaisesRegex(ValueError, 'invalid artist rank'):
                artist_paths(target, str(WEEK), {artist: invalid}, {artist}, 3)

    def test_weekly_artist_fallback_is_separate_and_only_fills_missing_direct_charts(self):
        key, direct = 'artist-' + 'a' * 24, 'artist-' + 'b' * 24
        songs = [{'rank': 1, 'title': '本周单曲', 'evidence': []}]
        chart = {direct: {'sources': [], 'rows': songs}}
        with TemporaryDirectory() as directory:
            root = Path(directory)
            pages = root / 'pages'
            weekly = {key: songs, direct: songs}
            result = artist_paths(root, str(WEEK), chart, {direct}, 3, weekly)
            self.assertEqual(set(result['groups']), {'a'})
            group = json.loads((pages / result['groups']['a']).read_text())
            self.assertEqual(group['artists'], {})
            self.assertEqual(json.loads((pages / group['weekly'][key]).read_text())['rows'], songs)
            self.assertFalse(artist_paths(root, str(WEEK), chart, {direct}, 2, weekly)['groups'])

    def test_release_and_duration_outweigh_ambiguous_runtime_only_matches(self):
        datasets = [source('apple-hk', track(id='a', duration=210, release='2026-12-01')),
                    source('qq-hk', track(id='q', duration=210, release='2026-12-01')),
                    source('joox-hk', track(id='j', duration=210, release='2026-11-01'))]
        groups, _ = group_recordings({chart['source']: chart for chart in datasets}, {})
        self.assertIn({'a', 'q'}, [{row['id'] for _, row in sights} for sights in groups.values()])

    def test_different_named_editions_do_not_merge_without_exact_identity(self):
        for left, right in [('2011 Remaster', '2020 Remaster'), ('Re-recorded', 'Original Version'),
                            ('Live at Home', 'Live at the Arena')]:
            a = source('qq-hot', track(version=left, duration=200))
            b = source('netease-hot', track(version=right, duration=200))
            _, audit = build_snapshot([a, b], WEEK)
            self.assertEqual(audit['recordings'], 2)

    def test_conflicting_isrcs_from_one_platform_id_are_partitioned(self):
        a = source('apple-cn', track(isrc='US-AAA-26-00001'))
        b = source('apple-hk', track(isrc='USAAA2600002'))
        c = source('qq-hot', track(isrc='USAAA2600001'))
        groups, _ = group_recordings({chart['source']: chart for chart in (a, b, c)}, {})
        chart_groups = [{chart['source'] for chart, _ in sights} for sights in groups.values()]
        self.assertCountEqual(chart_groups, [{'apple-cn', 'qq-hot'}, {'apple-hk'}])

    def test_reviewed_id_propagates_across_exact_isrc(self):
        a = source('apple-cn', track(isrc='USAAA2600001'))
        b = source('qq-hot', track(isrc='USAAA2600001'))
        reviews = {'recordings': {'apple:one': {'recording': 'verified-id'}}}
        snapshot, audit = build_snapshot([a, b], WEEK, reviews)
        self.assertEqual(audit['recordings'], 1)
        self.assertEqual(snapshot['charts']['mandarin']['rows'][0]['id'], 'verified-id')
        self.assertEqual(snapshot['charts']['artists']['rows'][0]['score'], 2)

    def test_lexicon_profiles_resolve_localized_names_and_preserve_collisions(self):
        with TemporaryDirectory() as directory:
            lexicon = Path(directory) / 'lexicon.json'
            lexicon.write_text(json.dumps({'schemaVersion': 1, 'artists': ['周歌手', 'Nova'],
                                           'aliases': {'josinger': '周歌手', 'A-B': 'Nova'}}))
            profile = Path(directory) / 'artist.json'
            profile.write_text(json.dumps({'name': '孫歌手', 'aliases': [
                {'name': 'Taylor Sun', 'type': 'Artist name'}]}))
            aliases = load_artist_profiles([profile], load_artist_aliases(lexicon))
        apple = source('apple-cn', new_row(1, 'a', '楽曲', [person('Jo Singer', '7'), person('孫歌手')],
                                          duration=215, language='mandarin'))
        qq = source('qq-hot', new_row(1, 'q', '楽曲', [person('周歌手', '4'), person('Taylor 孫歌手', '9')],
                                    duration=215, language='mandarin'))
        snapshots, audit = build_snapshot([apple, qq], WEEK, {'artistAliases': aliases})
        self.assertEqual(audit['recordings'], 1)
        self.assertEqual({r['title'] for r in snapshots['charts']['artists']['rows']}, {'周歌手', '孫歌手'})
        self.assertNotIn('ab', aliases)
        homonyms = source('qq-hot',
                          new_row(1, 'two', '歌一', [person('Jo Singer', 'a')], language='mandarin'),
                          new_row(2, 'three', '歌二', [person('周歌手', 'b')], language='mandarin'))
        _, audit = build_snapshot([homonyms], WEEK, {'artistAliases': aliases})
        self.assertEqual(audit['counts']['artists'], 2)

    def test_apple_exact_song_credits_exclude_recommendations_and_album_links(self):
        artist = '<a href="https://music.apple.com/cn/artist/name/300">Nova &amp; Trio</a>'
        page = (
            '<script type="application/ld+json">{"@type":"MusicComposition","name":"Orbit",'
            '"url":"https://music.apple.com/cn/song/orbit/42"}</script>'
            f'<main><div data-testid="product-subtitles">{artist}</div>'
            '<a href="https://music.apple.com/cn/artist/related/12">Unrelated</a></main>'
        )
        self.assertEqual(track_page_credits(page, '42', 'Orbit'), [person('Nova & Trio', '300')])
        self.assertEqual(track_page_credits(page, '43', 'Orbit'), [])
        row = track(artist='Nova & Trio', unresolvedArtistCredit=True)
        resolve_credits(row, {'artistId': 300, 'artistName': 'Nova'}, {})
        self.assertEqual(row['artists'], [person('Nova', 300)])

    def test_musicbrainz_can_resolve_duet_when_title_credits_and_duration_agree(self):
        row = track(title='Orbit', artist='Nova & Lyra', duration=200)
        recording = {'id': '79943016-2bbb-4126-8f15-b546d5d1ec47', 'title': 'Orbit', 'length': 200100,
                     'artist-credit': [{'name': name, 'artist': {'name': name}} for name in ('Nova', 'Lyra')]}
        result = match_recording(row, {'count': 1, 'recordings': [recording]})
        self.assertEqual(result['artists'], [person('Nova'), person('Lyra')])
        self.assertIsNone(match_recording(row, {'count': 1, 'recordings': [{**recording, 'video': True}]}))
        self.assertIsNone(match_recording(row, {'count': 2, 'recordings': [recording]}))
        self.assertIsNone(match_recording({**row, 'duration': 208}, {'count': 1, 'recordings': [recording]}))

    def test_all_eligible_recordings_appear_once_and_unclassified_are_reviewed(self):
        t = track(title='簡單愛')
        a = source('qq-hot', t, track(2, 'different', '未知语种', language=None))
        b = source('apple-cn', track(title='简单爱', language=None))
        c = source('joox-hk', track(id='cant', title='某支歌', language='cantonese'))
        snapshot, audit = build_snapshot([a, b, c], WEEK)
        self.assertEqual(audit['counts']['mandarin'], 2)
        self.assertEqual(audit['counts']['cantonese'], 1)
        self.assertEqual(len(snapshot['charts']['mandarin']['rows'][0]['evidence']), 2)
        self.assertIn('未知语种', [row['title'] for row in audit['unknown']])
        self.assertEqual(audit['recordings'], 3)
        self.assertEqual(recording_key(a, t), 'qq:one')

    def test_unknown_rights_have_no_effect_on_score(self):
        a = source('qq-hot', track())
        b = source('netease-hot', track(title='另一首'))
        charts = [(a, a['rows'][0])]
        self.assertEqual(catalog_status('song', 'netease-hot', b, charts, {}, WEEK)['state'], 'unresolved')
        grant = {'state': 'available', 'checked': '2026-12-11', 'evidence': 'regional catalog lookup'}
        self.assertEqual(catalog_status('song', 'netease-hot', b, charts, {'song': {'netease-hot': grant}}, WEEK)['state'], 'unresolved')
        b['depthConfirmed'] = True
        self.assertEqual(catalog_status('song', 'netease-hot', b, charts, {'song': {'netease-hot': grant}}, WEEK)['state'], 'outside_chart')
        grant['state'] = 'restricted'
        self.assertEqual(catalog_status('song', 'netease-hot', b, charts, {'song': {'netease-hot': grant}}, WEEK)['state'], 'restricted')
        self.assertEqual(catalog_status('song', 'netease-hot', None, charts, {}, WEEK)['state'], 'source_unavailable')

    def test_partial_official_source_cannot_fill_official_chart(self):
        a = source('billboard-hot-100', track(), depth=100)
        snapshot, _ = build_snapshot([a], WEEK)
        self.assertEqual(snapshot['charts']['billboard-hot-100']['rows'], [])

    def test_an_older_issue_cannot_silently_replace_a_missing_source(self):
        a = source('qq-hot', track(), issue='2026-12-05')
        snapshot, _ = build_snapshot([a], WEEK)
        self.assertEqual(snapshot['sourceIssues'], {})

    def test_incomplete_latest_issue_cannot_replace_complete_issue_or_score(self):
        earlier = source('qq-hot', track(title='完整榜'), issue='2026-12-10')
        incomplete = source('qq-hot', track(title='不完整榜'), depth=300)
        only_incomplete = source('netease-original', track(title='另一张残缺榜'), depth=100)
        snapshot, _ = build_snapshot([earlier, incomplete, only_incomplete], WEEK)
        self.assertEqual(snapshot['sourceIssues']['qq-hot']['issue'], earlier['issue'])
        self.assertNotIn('netease-original', snapshot['sourceIssues'])
        self.assertEqual([row['title'] for row in snapshot['charts']['mandarin']['rows']], ['完整榜'])
        self.assertEqual(snapshot['charts']['original']['rows'], [])

    def test_japan_recording_key_survives_link_changes_between_charts(self):
        def page(link, titles):
            return '<div class="date">2026/12/09</div><table>' + ''.join(
                f'<tr><td class="rank_td"><span>{rank}</span></td><td class="name_td">'
                f'<a {link}><img src="/scale/rankinfo/00000123/202x_image123456.jpg"></a>'
                f'<p class="musuc_title">{title}</p><p class="artist_name">'
                '<a href="/artists/detail/42">ヨルシカ</a></p></td></tr>'
                for rank, title in enumerate(titles, 1)
            ) + '</table>'

        hot = parse_japan(page('href="/goods/detail/456"', ['曲目一', '曲目二']), SOURCES['japan-hot-100'], '')
        anime = parse_japan(page('class="no-pointer"', ['曲目一']), SOURCES['japan-anime'], '')
        self.assertEqual(hot['rows'][0]['id'], anime['rows'][0]['id'])
        self.assertNotEqual(hot['rows'][0]['id'], hot['rows'][1]['id'])
        self.assertEqual(anime['rows'][0]['artworkUrl'],
                         'https://www.billboard-japan.com/scale/rankinfo/00000123/202x_image123456.jpg')

    def test_japan_artist_id_is_unified_by_publisher_redirect(self):
        def chart(source_id, profile, track_id):
            return source(source_id, new_row(1, track_id, '同一首',
                                              [person('同名艺人', profile)], language='japanese'))

        hot = chart('japan-hot-100', '/artists/detail/11', 'same-track')
        anime = chart('japan-anime', '/artists/detail/12', 'same-track')
        host = 'https://www.billboard-japan.com'
        responses = [MagicMock(), MagicMock()]
        for response in responses:
            response.__enter__.return_value.geturl.return_value = host + '/artists/detail/11'
        with patch('chart_data.sources.open_url', side_effect=responses):
            canonicalize_japan_artists([hot, anime])
        self.assertEqual(anime['rows'][0]['artists'], hot['rows'][0]['artists'])
        self.assertEqual(anime['identityRevision'], 2)
        snapshot, audit = build_snapshot([hot, anime], WEEK)
        self.assertEqual(audit['counts']['artists'], 1)
        self.assertEqual(snapshot['charts']['artists']['rows'][0]['count'], 1)

    def test_provider_depth_and_issue_selection_include_every_qq_page(self):
        def page(_, offset, period):
            self.assertEqual(period, '2026-12-11' if offset else None)
            ranks = range(offset + 1, min(offset + 100, 201) + 1)
            return {
                'data': {'period': '2026-12-11', 'updateTime': '2026-12-11', 'totalNum': 201,
                         'song': [{'rank': i, 'songId': i} for i in ranks]},
                'songInfoList': [{'id': i, 'mid': str(i), 'name': f'歌曲 {i}', 'singer': [{'name': '歌手'}],
                                  'album': {'mid': 'abc123'} if i == 1 else None}
                                 for i in ranks],
            }

        with patch('chart_data.sources.qq_page', side_effect=page) as pages:
            issue = qq(SOURCES['qq-hot'], None)
        self.assertEqual(pages.call_count, 3)
        self.assertTrue(validate('qq-hot', issue))
        self.assertEqual(issue['rows'][-1]['rank'], 201)
        self.assertEqual(issue['rows'][0]['artworkUrl'],
                         'https://y.gtimg.cn/music/photo_new/T002R300x300M000abc123.jpg')
        self.assertNotIn('artworkUrl', issue['rows'][1])
        full = source('qq-hot', *issue['rows'])
        full['depthConfirmed'] = issue['depthConfirmed']
        prefix = source('qq-hot', *issue['rows'][:100])
        prefix['captured'] = '2026-12-11T23:30:00Z'
        self.assertEqual(select_issues([full, prefix], WEEK)['qq-hot']['depth'], 201)

    def test_qualified_song_with_other_chart_evidence_remains_in_list(self):
        genre_hit = source('qq-game', track(title='补录歌曲', language='japanese'))
        japan_main = source('qq-japan', track(id='main', title='日语榜歌曲', language='japanese'))
        snapshot, audit = build_snapshot([genre_hit, japan_main], WEEK)
        rows = snapshot['charts']['japanese']['rows']
        self.assertEqual([row['title'] for row in rows], ['日语榜歌曲', '补录歌曲'])
        self.assertTrue(rows[1]['supplemental'])
        self.assertEqual(rows[1]['evidence'][0]['source'], 'qq-game')
        self.assertEqual(audit['supplementalCounts']['japanese'], 1)
        self.assertEqual(len(next(iter(snapshot['artistSongs'].values()))), 2)

    def test_enriched_exact_snapshot_is_selected_even_if_raw_was_read_first(self):
        raw = source('apple-cn', track())
        enriched = dict(raw, enriched=1, rows=[dict(raw['rows'][0], duration=220)])
        self.assertEqual(select_issues([raw, enriched], WEEK)['apple-cn'], enriched)
        self.assertEqual(select_issues([enriched, raw], WEEK)['apple-cn'], enriched)

    def test_specific_catalog_genre_can_fill_a_missing_language(self):
        apple = source('apple-hk', track(title='明确粤语', language=None, genreHint='廣東歌/香港流行樂'),
                       track(2, 'unknown', '地域流行曲', language=None, genreHint='華語流行樂'))
        snapshot, audit = build_snapshot([apple], WEEK)
        self.assertEqual([r['title'] for r in snapshot['charts']['cantonese']['rows']], ['明确粤语'])
        self.assertIn('地域流行曲', [row['title'] for row in audit['unknown']])

        direct = source('qq-hot', track(title='明确粤语', language='mandarin'))
        snapshot, _ = build_snapshot([apple, direct], WEEK)
        self.assertEqual(snapshot['charts']['cantonese']['rows'], [])

    def test_netease_fills_missing_metadata_past_rank_one_hundred(self):
        def song(identifier):
            return {'id': identifier, 'name': f'歌曲 {identifier}', 'ar': [{'name': '歌手'}], 'dt': 200_000,
                    'al': {'picUrl': NETEASE_COVER.replace('https:', 'http:', 1)}}

        def get(url, **options):
            if 'playlist/detail' in url:
                return {'playlist': {'trackIds': [{'id': i} for i in range(1, 202)], 'trackCount': 201,
                                     'trackUpdateTime': 1796956800000, 'tracks': [song(1)]}}
            identifiers = json.loads(parse_qs(urlparse(url).query)['c'][0])
            self.assertEqual(len(identifiers), 100)
            return {'songs': [song(item['id']) for item in reversed(identifiers)]}

        with patch('chart_data.sources.get_json', side_effect=get) as requests:
            issue = netease(SOURCES['netease-hot'], None)
        self.assertEqual(requests.call_count, 3)
        self.assertTrue(validate('netease-hot', issue))
        self.assertEqual(issue['rows'][-1]['id'], '201')
        self.assertEqual(issue['rows'][-1]['artworkUrl'], NETEASE_COVER)

    def test_artwork_accepts_provider_paths_and_rejects_malformed_variants(self):
        single_padding = 'https://p1.music.126.net/abc_12-=/109951160000000000.jpg'
        for url in (NETEASE_COVER, single_padding, KUGOU_COVER):
            with self.subTest(url=url):
                self.assertEqual(artwork_url(url), url)
        for url in (
            NETEASE_COVER.replace('==/', '===/'),
            NETEASE_COVER.replace('pvkt', 'pv=kt'),
            KUGOU_COVER.replace('stdmusic', 'album'),
            KUGOU_COVER.replace('/20230413/', '/20230413/../'),
            KUGOU_COVER.replace('imgessl.kugou.com', 'images.example.org'),
        ):
            with self.subTest(url=url):
                self.assertIsNone(artwork_url(url))

    def test_kugou_uses_published_eids_and_keeps_issue_when_individual_covers_fail(self):
        def item(rank, eid):
            return (f'<li data-eid="{eid}"><span class="pc_temp_num">{rank}</span>'
                    f'<div class="pc_temp_songname">曲目 {rank}<span>- 歌手</span></div>'
                    '<span class="pc_temp_time">03:00</span></li>')

        track_ids = ('8bvimc19', 'missing', 'invalidcover', 'wrongalbum')
        listing = ('<div class="pc_temp_title"><h3>酷狗音乐人原创榜</h3></div>'
                   '<div class="rank_update">2026-12-11</div><ul class="pc_temp_songlist">'
                   + ''.join(item(rank, eid) for rank, eid in enumerate(track_ids, 1))
                   + "</ul><script>info = {total: '4'}</script>")
        origin = 'https://www.kugou.com'

        def get(url):
            if url == f'{origin}/yy/rank/home/1-30972.html':
                return listing.encode()
            if url == f'{origin}/mixsong/8bvimc19.html':
                return (f'<img src="{NETEASE_COVER}"><div class="albumImg"><img src="{KUGOU_COVER[6:]}">'
                        '</div>').encode()
            if url == f'{origin}/mixsong/missing.html':
                raise TimeoutError('fixture timeout')
            cover = KUGOU_COVER.replace('stdmusic', 'album') if 'invalidcover' in url else NETEASE_COVER
            return f'<div class="albumImg"><img src="{cover}"></div>'.encode()

        with patch('chart_data.sources.read_url', side_effect=get) as requests, \
                patch('chart_data.sources.ThreadPoolExecutor', wraps=ThreadPoolExecutor) as pool:
            chart = fetch('kugou-original')
        pool.assert_called_once_with(max_workers=4)
        self.assertEqual({call.args[0] for call in requests.call_args_list}, {
            f'{origin}/yy/rank/home/1-30972.html', *(f'{origin}/mixsong/{eid}.html' for eid in track_ids),
        })
        self.assertEqual(chart['issue'], '2026-12-11')
        self.assertTrue(chart['complete'])
        self.assertEqual([row['id'] for row in chart['rows']], list(track_ids))
        self.assertEqual([row.get('artworkUrl') for row in chart['rows']], [KUGOU_COVER, None, None, None])

    def test_kugou_reuses_local_cover_and_ignores_an_invalid_eid(self):
        rows = [track(id='cached', artworkUrl=KUGOU_COVER), track(2, '../wrong')]
        with patch('chart_data.sources.read_url') as requests:
            enrich_kugou_artwork(rows)
        requests.assert_not_called()
        snapshot, _ = build_snapshot([source('kugou-original', *rows)], WEEK)
        self.assertEqual(snapshot['charts']['original']['rows'][0]['artworkUrl'], KUGOU_COVER)

    def test_recording_artwork_prefers_image_size_then_chart_rank(self):
        apple_100 = 'https://is1-ssl.mzstatic.com/image/thumb/Music/1/100x100bb.jpg'
        qq_300 = 'https://y.gtimg.cn/music/photo_new/T002R300x300M000abc123.jpg'
        netease_300 = NETEASE_COVER.replace('480y480', '300y300')
        for source_name, cover in (('qq-hot', qq_300), ('netease-hot', NETEASE_COVER),
                                   ('kugou-original', KUGOU_COVER)):
            with self.subTest(source=source_name):
                apple_sight = ({'source': 'apple-cn'}, track(1, artworkUrl=apple_100))
                other_sight = ({'source': source_name}, track(2, artworkUrl=cover))
                self.assertEqual(recording_artwork([apple_sight, other_sight]), cover)
        qq_sight = ({'source': 'qq-hot'}, track(1, artworkUrl=qq_300))
        netease_sight = ({'source': 'netease-hot'}, track(2, artworkUrl=netease_300))
        self.assertEqual(recording_artwork([netease_sight, qq_sight]), qq_300)

    def test_apple_rss_and_exact_lookup_keep_track_artwork(self):
        rss = 'https://is1-ssl.mzstatic.com/image/thumb/Music/1/100x100bb.jpg'
        exact = 'https://is5-ssl.mzstatic.com/image/thumb/Music/2/100x100bb.jpg'
        feed = {'updated': 'Fri, 11 Dec 2026 00:00:00 GMT',
                'results': [{'id': '1', 'name': '歌曲', 'artistName': '歌手', 'artworkUrl100': rss},
                            {'id': '2', 'name': '另一首', 'artistName': '歌手'}]}
        with patch('chart_data.sources.get_json', return_value={'feed': feed}):
            chart = apple(SOURCES['apple-cn'], None)
        self.assertEqual(chart['rows'][0]['artworkUrl'], rss)
        chart['source'] = 'apple-cn'
        with patch('scripts.enrich_apple.get_json', return_value={'results': [
            {'kind': 'song', 'trackId': 1, 'artistId': 7, 'artworkUrl100': exact},
            {'kind': 'album', 'trackId': 2, 'artistId': 7, 'artworkUrl100': exact},
        ]}):
            enrich(chart)
        self.assertEqual(chart['rows'][0]['artworkUrl'], exact)
        self.assertNotIn('artworkUrl', chart['rows'][1])

    def test_same_recording_cover_reaches_artist_songs_but_not_the_artist_row(self):
        cover = 'https://is1-ssl.mzstatic.com/image/thumb/Music/1/100x100bb.jpg'
        qq_chart = source('qq-hot', track(duration=200), track(2, 'live', duration=240))
        apple_chart = source('apple-cn', track(duration=200, artworkUrl=cover))
        snapshot, _ = build_snapshot([qq_chart, apple_chart], WEEK)
        public_snapshot(snapshot)
        rows = snapshot['charts']['mandarin']['rows']
        self.assertEqual([row.get('artworkUrl') for row in rows], [cover, None])
        singer = snapshot['charts']['artists']['rows'][0]
        self.assertNotIn('artworkUrl', singer)
        self.assertEqual([row.get('artworkUrl') for row in snapshot['artistSongs'][singer['id']]], [cover, None])

    def test_general_chart_corroborates_without_assigning_original_category(self):
        original = source('netease-original', track(duration=230))
        hot = source('qq-hot', track(duration=230), track(2, 'other', '另一个录音'))
        snapshot, _ = build_snapshot([original, hot], WEEK)
        rows = snapshot['charts']['original']['rows']
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['support'], 2)

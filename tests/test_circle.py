from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from chart_data.circle import DEPTH, KEY, PARAMETERS, attach, collect, issue_parameters, parse, verify_release
from chart_data.rankings import ALL_CATEGORIES
from chart_data.sources import OFFICIAL_URLS, artwork_url
from scripts.export_feed import PART_BYTES, export


def archive():
    dates = {'List': {'0': {'TimeKey': '202649', 'strTimes': '2026.11.29~2026.12.05'}}, 'ResultStatus': 'OK'}
    chart = {'ResultStatus': 'OK', 'FormToMap': issue_parameters('202649'), 'List': {
        str(index): {'SEQ_MOM': str(index + 1), 'SERVICE_RANKING': str(index + 1),
                     'SONG_NAME': f'곡 {index}', 'ARTIST_NAME': '가수', 'ALBUM_NAME': '음반',
                     'ALBUMIMG': '/uploadDir/albumImg/thumb/' + 'A' * 32 + '.jpg'}
        for index in reversed(range(DEPTH))}}
    return {'captured': '2026-12-11T00:00:00+00:00', 'timeKey': '202649', 'dates': dates, 'chart': chart}


def base():
    issue = '2026-12-12'
    key = 'billboard-hot-100'
    return {'week': issue, 'preview': False, 'artistSongs': {},
            'charts': {category: {
                'kind': 'artists' if category == 'artists' else 'official' if category == key else 'composite',
                'title': category, 'rows': [{'rank': 1, 'id': category, 'title': category}]}
                for category in ALL_CATEGORIES} | {key: {'kind': 'official', 'title': 'Billboard', 'issue': issue,
                                                         'rows': [{'rank': rank, 'id': str(rank), 'title': str(rank),
                                                                   'artists': [{'name': '歌手'}]}
                                                                  for rank in range(1, 101)]}},
            'sourceIssues': {key: {'issue': issue, 'complete': True, 'url': OFFICIAL_URLS[key]}}}


class CircleTests(TestCase):
    def test_collect_follows_public_date_selector_and_replays_rank_order(self):
        frame = archive()
        with patch('chart_data.circle.post', side_effect=[frame['dates'], frame['chart']]) as post:
            result = parse(collect('2026-12-05'))
        self.assertEqual(post.call_args_list[0].args[:2], ('/data/api/chart_func/onoff/datelist', PARAMETERS))
        self.assertEqual(post.call_args_list[1].args[1]['targetTime'], '49')
        self.assertEqual(result['periodBegin'], '2026-11-29')
        self.assertEqual([row['rank'] for row in result['rows']], list(range(1, DEPTH + 1)))
        self.assertEqual(result['rows'][0]['artworkUrl'], 'https://circlechart.kr/uploadDir/albumImg/thumb/' + 'A' * 32 + '.jpg')
        self.assertIsNone(artwork_url('https://circlechart.kr/uploadDir/albumImg/other/' + 'A' * 32 + '.jpg'))

    def test_rejects_incomplete_wrong_week_and_duplicate_source_responses(self):
        incomplete, wrong, duplicate, future = (archive() for _ in range(4))
        del incomplete['chart']['List']['199']
        wrong['chart']['FormToMap']['targetTime'] = '48'
        duplicate['chart']['List']['5']['SEQ_MOM'] = '2'
        future['captured'] = '2026-12-05T03:00:00+00:00'
        for frame in (incomplete, wrong, duplicate, future):
            with self.subTest(frame=frame['chart']['FormToMap']):
                with self.assertRaises(ValueError):
                    parse(frame)

    def test_filters_reviewed_versions_and_preserves_original_ranks(self):
        snapshot, raw = base(), archive()
        raw['chart']['List']['3']['SONG_NAME'] = raw['chart']['List']['0']['SONG_NAME']
        audit = attach(snapshot, raw, {
            '2': {'language': 'english', 'evidence': 'https://example.org/song'},
            '5': {'duplicateOf': '3', 'evidence': 'https://example.org/reissue'},
            '6': {'duplicateOf': '400', 'evidence': 'https://example.org/reissue'},
        })
        self.assertEqual(audit['count'], 197)
        self.assertEqual([row['rank'] for row in audit['excluded']], [2, 4, 5])
        self.assertEqual([row['evidence'][0]['rank'] for row in snapshot['charts'][KEY]['rows'][:3]], [1, 3, 6])
        verify_release(snapshot)
        snapshot['week'] = '2026-12-19'
        with self.assertRaisesRegex(ValueError, 'publication cycle'):
            attach(snapshot, raw, {})
        with self.assertRaisesRegex(ValueError, 'current Circle issue'):
            verify_release(snapshot)

    def test_exports_compatibility_feeds_and_verified_v3_pages(self):
        snapshot = base()
        attach(snapshot, archive(), {})
        with TemporaryDirectory() as directory:
            target = Path(directory)
            snapshot['sourceOnly'] = [{'id': 'unclassified', 'title': '新录音', 'rank': 2, 'sourceLabel': '来源榜'}]
            v3 = export(snapshot, target)
            songs = [row for path in v3['search'] for row in json.loads((target / 'pages' / path).read_text())['songs']]
            self.assertEqual([r['chartLabel'] for r in songs if r['id'] == 'unclassified'], ['来源榜 #2'])
            v2 = json.loads((target / 'latest-v2.json').read_text())
            legacy = json.loads((target / 'latest.json').read_text())
            self.assertNotIn('cantonese', v3['charts'])
            for previous in (v2, legacy):
                self.assertNotIn('sourceOnly', previous)
                self.assertIn('cantonese', previous['charts'])
                self.assertNotIn(KEY, previous['charts'])
                self.assertNotIn(KEY, previous['sourceIssues'])
            self.assertEqual(v2['charts']['mandarin'], v3['charts']['mandarin'])
            self.assertEqual(len(v3['charts'][KEY]['rows']), 40)
            first = (target / 'pages' / v3['charts'][KEY]['pages'][0]).read_bytes()
            self.assertEqual(json.loads(first)['offset'], 40)
            self.assertEqual(sha256(first).hexdigest() + '.json', v3['charts'][KEY]['pages'][0])
            self.assertTrue(all(path.stat().st_size < PART_BYTES for path in target.rglob('*.json')))
            corrupt = deepcopy(snapshot)
            corrupt['charts'][KEY]['rows'][40]['evidence'][0]['rank'] = 40
            with self.assertRaisesRegex(ValueError, 'source order'):
                export(corrupt, target)

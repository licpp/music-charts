"""Collect and fuse independent artist hot songs for verified artist identities."""
from argparse import ArgumentParser
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
import json
import sys
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

from chart_data.identity import ArtistIndex, compatibility, has_resolved_credits, recording_key
from chart_data.rankings import evidence, group_recordings, order, recording_artwork, score_sights
from chart_data.sources import (SOURCES, artwork_url, get_json, person, qq_artwork,
                                qq_media_signature, qq_musicu, qq_request, read_url)
from scripts.enrich_artwork import artist_sources
from scripts.generate import read, write

ADAPTERS = {
    # Reuse the same canonical namespaces and independent family IDs as weekly issues.
    'qq': ('qq-hot', 'QQ 音乐热门歌曲'),
    'netease': ('netease-hot', '网易云音乐热门歌曲'),
    'apple': ('apple-cn', 'Apple Music 中国大陆热门歌曲'),
}


def apple_top(identifier):
    lookup = get_json(f'https://itunes.apple.com/lookup?country=cn&id={identifier}')
    artist = next(row for row in lookup['results'] if str(row.get('artistId')) == identifier)
    link = urlsplit(artist['artistLinkUrl'])
    if link.scheme != 'https' or link.netloc != 'music.apple.com' or not link.path.startswith('/cn/artist/'):
        raise ValueError('unexpected Apple artist URL')
    url = 'https://music.apple.com' + link.path + '/top-songs'
    document = BeautifulSoup(read_url(url), 'html.parser')
    data = next(item for item in json.loads(document.select_one('#serialized-server-data').text)['data']
                if item.get('intent', {}).get('artistId') == identifier
                and item['intent'].get('sectionId') == 'top-songs'
                and item['intent'].get('storefront') == 'cn')['data']
    # The public page gives the first ordered section. Further pages use a
    # different API, so use the observed positions from this section only.
    songs = []
    for rank, item in enumerate(data['sections'][0]['items'][:50], 1):
        descriptor = item.get('contentDescriptor', {})
        if descriptor.get('kind') != 'song':
            raise ValueError('unexpected Apple hot-songs row')
        credits = []
        for credit in item.get('subtitleLinks', []):
            target = credit.get('segue', {}).get('destination', {}).get('contentDescriptor', {})
            if target.get('kind') == 'artist':
                credits.append(person(credit['title'], target['identifiers']['storeAdamID']))
        art = item.get('artwork', {}).get('dictionary', {}).get('url', '')
        songs.append({'id': descriptor['identifiers']['storeAdamID'], 'rank': rank,
                      'title': item['title'], 'artists': credits, 'duration': item['duration'] / 1000,
                      'artworkUrl': artwork_url(art.replace('{w}', '160').replace('{h}', '160').replace('{f}', 'jpg'))})
    return url, songs


def provider_rows(provider, identifier):
    if provider == 'apple':
        return apple_top(identifier)
    if provider == 'qq':
        request = qq_request('musichall.song_list_server', 'GetSingerSongList',
                             {'singerMid': identifier, 'order': 1, 'begin': 0, 'num': 50})
        result = qq_musicu({'hot': request})['hot']
        data = result.get('data', {})
        if result['code'] != 0 or data.get('singerMid') != identifier:
            raise ValueError('QQ artist identity mismatch')
        return f'https://y.qq.com/n/ryqq/singer/{identifier}', [
            {'id': item['mid'], 'rank': rank, 'title': item['title'],
             'artists': [person(credit['name'], credit['mid']) for credit in item['singer']],
             'artworkUrl': qq_artwork(item), 'mediaSignature': qq_media_signature(item),
             'duration': item.get('interval'), 'version': item.get('subtitle'), 'release': item.get('time_public')}
            for rank, row in enumerate(data['songList'][:50], 1) for item in [row['songInfo']]
        ]
    base = 'https://music.163.com'
    data = get_json(f'{base}/api/artist/{identifier}', referer=base)
    if data.get('code') != 200 or str(data.get('artist', {}).get('id')) != identifier:
        raise ValueError('NetEase artist identity mismatch')
    return f'{base}/artist?id={identifier}', [
        {'id': str(item['id']), 'rank': rank, 'title': item['name'],
         'artists': [person(credit['name'], credit['id']) for credit in item['artists']],
         'artworkUrl': artwork_url(item.get('album', {}).get('picUrl')), 'duration': item['duration'] / 1000}
        for rank, item in enumerate(data['hotSongs'][:50], 1)
    ]


def collect_artist(artist, identities, issue, index):
    frames = []
    for provider, identifier in identities:
        try:
            url, raw = provider_rows(provider, identifier)
            rows = [row for row in raw if row['title'] and
                    any(credit.get('id') == identifier and index.credit(provider, credit)['id'] == artist
                        for credit in row['artists'])]
            if rows:
                source, label = ADAPTERS[provider]
                frames.append({'source': source, 'listId': f'{provider}-artist-{identifier}', 'listLabel': label,
                               'url': url, 'issue': issue, 'depth': len(raw), 'rows': rows})
        except (OSError, ValueError, KeyError, TypeError, StopIteration, AttributeError) as error:
            print(f'{provider} {identifier}: {error}', file=sys.stderr)
    return frames


def artist_history(charts, index):
    result = defaultdict(dict)
    for key, chart in charts.items():
        # Only Apple regional observations supplement the direct artist lists.
        if SOURCES[chart['source']].family != 'apple':
            continue
        by_artist = defaultdict(list)
        for row in chart['rows']:
            if has_resolved_credits(chart, row, index.reviews):
                for credit in index.credits(chart, row):
                    by_artist[credit['id']].append(row)
        for artist, rows in by_artist.items():
            result[artist][key] = {**chart, 'rows': rows}
    return result


def fuse_artist(artist, frames, weekly, index):
    sources = [
        {'source': frame['listId'], 'label': frame['listLabel'], 'url': frame['url'],
         'issue': frame['issue'], 'family': SOURCES[frame['source']].family}
        for frame in frames
    ]
    records, _ = group_recordings({frame['listId']: frame for frame in frames}, index.reviews,
                                 index, minimum_strength=2)
    by_key = defaultdict(set)
    by_title = defaultdict(set)
    for key, hot in records.items():
        for frame, row in hot:
            by_key[recording_key(frame, row)].add(key)
            by_title[index.key(frame, row)].add(key)

    supplement = defaultdict(list)
    for frame in weekly.values():
        for row in frame['rows']:
            provider_key = recording_key(frame, row)
            candidates = by_key.get(provider_key) or {
                key for key in by_title[index.key(frame, row)]
                if any(compatibility((provider_key, [(frame, row)]),
                                     (recording_key(other, song), [(other, song)]), index) >= 2
                       for other, song in records[key])
            }
            if len(candidates) == 1:
                supplement[next(iter(candidates))].append((frame, row))
    candidates = []
    for key, hot in records.items():
        sightings = hot + supplement[key]
        lead, song = min(hot, key=lambda pair: (pair[1]['rank'], pair[0]['listId'], pair[1]['id']))
        credits = index.credits(lead, song)
        if not any(credit['id'] == artist for credit in credits):
            continue
        observations = {}
        for frame, row in sorted(sightings, key=lambda pair: (pair[1]['rank'], pair[0]['source'], pair[1]['id'])):
            seen = evidence(frame, row)
            if 'listId' in frame:
                seen.update(source=frame['listId'], label=frame['listLabel'])
            observations.setdefault(seen['source'], seen)
        # Each direct family contributes at most its strongest positive rank.
        # Weekly storefront charts corroborate identity and context without
        # becoming additional artist-list votes.
        artwork = recording_artwork(sightings)
        candidates.append({'id': key, 'title': song['title'], 'artists': credits,
                           'score': score_sights(hot, 'cutoff'),
                           'support': len({SOURCES[frame['source']].family for frame, _ in hot}),
                           'best': song['rank'], 'evidence': list(observations.values()),
                           **({'durationMs': round(song['duration'] * 1000)} if song.get('duration') else {}),
                           **({'artworkUrl': artwork} if artwork else {})})
    rows = [{key: value for key, value in row.items() if key not in ('score', 'support', 'best')}
            for row in order(candidates)[:50]]
    return {'sources': sources, 'rows': rows} if rows else None


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('issues', type=Path)
    parser.add_argument('reviews', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--date', type=date.fromisoformat, default=date.today())
    parser.add_argument('--limit', type=int, help='Collect only the highest-ranked mapped artists')
    parser.add_argument('--source-archive', type=Path, help='Read an existing dated collection or save the new responses')
    parser.add_argument('--extend-archive', action='store_true', help='Collect additional verified identities into the dated archive')
    args = parser.parse_args()
    charts = {chart['source']: chart for chart in map(json.loads, args.issues.read_text().splitlines())}
    index = ArtistIndex(charts, read(args.reviews))
    identities = artist_sources(charts, index, ADAPTERS)
    issue = args.date.isoformat()
    frames = {}
    archived = args.source_archive and args.source_archive.exists()
    if archived:
        archive = read(args.source_archive)
        if archive['date'] != issue:
            parser.error('artist source archive date does not match --date')
        frames = archive['artists']
    if not archived or args.extend_archive:
        snapshot = read(args.snapshot)
        selected = [row['id'] for row in snapshot['charts']['artists']['rows'] if identities.get(row['id'])][:args.limit]
        missing = [artist for artist in selected if artist not in frames]
        with ThreadPoolExecutor(max_workers=4) as pool:
            frames.update(zip(missing, pool.map(lambda artist: collect_artist(artist, identities[artist], issue, index), missing)))
        if args.source_archive:
            write(args.source_archive, {'date': issue, 'artists': frames})


    history = artist_history(charts, index)
    top = {artist: result for artist, sources in frames.items()
           if sources and (result := fuse_artist(artist, sources, history.get(artist, {}), index))}
    write(args.output, top)
    complete = sum(len(detail['rows']) == 50 and len(detail['sources']) >= 2 for detail in top.values())
    print(f'{len(top)} artist lists, {complete} multi-source Top 50')


if __name__ == '__main__':
    main()

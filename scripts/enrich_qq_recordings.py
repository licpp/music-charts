"""Attach official QQ audio-size evidence to ambiguous rows in archived issues."""
from argparse import ArgumentParser
from collections import defaultdict
from pathlib import Path
import json
import re

from chart_data.identity import ArtistIndex, recording_key
from chart_data.sources import qq_media_signature, qq_musicu, qq_request
from scripts.generate import read, write


def enrich(charts, reviews, cache):
    index = ArtistIndex(charts, reviews)
    groups = defaultdict(lambda: defaultdict(list))
    for chart in charts.values():
        for row in chart['rows']:
            key = recording_key(chart, row)
            if key.startswith('qq:') and re.fullmatch(r'[A-Za-z0-9]{14}', row['id']):
                groups[index.key(chart, row)][row['id']].append(row)
    candidates = {mid: rows for group in groups.values() if len(group) > 1 for mid, rows in group.items()}
    missing = sorted(mid for mid, rows in candidates.items()
                     if mid not in cache and not any(row.get('mediaSignature') for row in rows))
    for offset in range(0, len(missing), 8):
        batch = missing[offset:offset + 8]
        request = {mid: qq_request('music.pf_song_detail_svr', 'get_song_detail_yqq', {'song_mid': mid})
                   for mid in batch}
        result = qq_musicu(request)
        for mid in batch:
            info = result.get(mid, {}).get('data', {}).get('track_info', {})
            if info.get('mid') == mid:
                cache[mid] = qq_media_signature(info)
    for mid, rows in candidates.items():
        signature = cache.get(mid) or next((row['mediaSignature'] for row in rows if row.get('mediaSignature')), None)
        if signature:
            for row in rows:
                if not row.get('mediaSignature'):
                    row['mediaSignature'] = signature
    return len(candidates)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('issues', type=Path)
    parser.add_argument('reviews', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--cache', type=Path, required=True)
    args = parser.parse_args()
    charts = {chart['source']: chart for chart in map(json.loads, args.issues.read_text().splitlines())}
    cache = read(args.cache) if args.cache.exists() else {}
    try:
        count = enrich(charts, read(args.reviews), cache)
    finally:
        write(args.cache, cache)
    args.output.write_text(''.join(json.dumps(chart, ensure_ascii=False) + '\n' for chart in charts.values()))
    print(f'{count} ambiguous QQ track IDs checked')


if __name__ == '__main__':
    main()

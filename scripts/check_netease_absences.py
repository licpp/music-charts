"""Check suspicious high rankings against exact recordings in NetEase's catalog."""
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
from urllib.parse import urlencode

from chart_data.identity import load_artist_aliases, load_artist_profiles, normalized
from chart_data.rankings import build_snapshot, group_recordings, select_issues
from chart_data.sources import get_json, person

HOST = 'https://music.163.com'


def name_key(row):
    return normalized(row['title']), tuple(sorted(normalized(artist['name']) for artist in row['artists']))


def catalog_match(row):
    try:
        name, credits = name_key(row)
        query = urlencode({'s': f'{name} {" ".join(credits)}', 'type': 1, 'limit': 15, 'offset': 0})
        result = get_json(f'{HOST}/api/search/get/web?{query}', referer=HOST)
        if result['code'] != 200:
            return 'lookup_failed', []
        matches = []
        for hit in result.get('result', {}).get('songs', []):
            candidate = {'title': hit['name'], 'artists': [person(credit['name']) for credit in hit['artists']]}
            if name_key(candidate) == (name, credits) and abs(hit['duration'] / 1000 - row['duration']) <= 3:
                matches.append(hit['id'])
        return ('catalog_match', matches) if len(matches) == 1 else ('unresolved', matches)
    except (OSError, TypeError, KeyError, ValueError):
        return 'lookup_failed', []


def entitlements(matches):
    if not matches:
        return {}
    query = urlencode({'c': json.dumps([{'id': value} for value in sorted(matches)])})
    data = get_json(f'{HOST}/api/v3/song/detail?{query}', referer=HOST)
    return {item['id']: item for item in data.get('privileges', [])}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--week', required=True, type=date.fromisoformat)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--reviews', type=Path)
    parser.add_argument('--artist-lexicon', type=Path, help='BiliMusic schema-v1 JSON or JSON.gz')
    parser.add_argument('--artist-profiles', type=Path, action='append', default=[], help='MusicBrainz artist JSON')
    parser.add_argument('--limit', default=24, type=int)
    parser.add_argument('archives', nargs='+', type=Path)
    args = parser.parse_args()
    all_data = [json.loads(line) for path in args.archives for line in path.read_text().splitlines() if line.strip()]
    reviews = json.loads(args.reviews.read_text()) if args.reviews else {}
    if args.artist_lexicon or args.artist_profiles:
        local_aliases = load_artist_aliases(args.artist_lexicon) if args.artist_lexicon else {}
        reviews['artistAliases'] = load_artist_profiles(args.artist_profiles, local_aliases)
    snapshot, stats = build_snapshot(all_data, args.week, reviews)
    sources = select_issues(all_data, args.week)
    target = sources.get('netease-hot', {})
    if not target.get('complete') or not target.get('depthConfirmed'):
        parser.error('target NetEase issue must include every published rank')
    already_ranked = {int(row['id']) for row in target['rows']}
    records, _ = group_recordings(sources, reviews)
    candidates = {}
    for item in sorted(stats['missing'], key=lambda item: item['best']):
        if item['source'] != 'netease-hot' or item['state'] != 'unresolved':
            continue
        views = [row for _, row in records[item['song']] if row.get('duration')]
        if views:
            candidates.setdefault(item['song'], views[0])
        if len(candidates) == args.limit:
            break

    with ThreadPoolExecutor(max_workers=3) as workers:
        results = list(workers.map(catalog_match, candidates.values()))
    proof = entitlements({matches[0] for state, matches in results if state == 'catalog_match'})
    completed = {}
    checked = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
    check_report = {}
    for (identifier, row), (state, matches) in zip(candidates.items(), results):
        if state == 'catalog_match':
            hit = matches[0]
            entitlement = proof.get(hit, {})
            if hit in already_ranked:
                state = 'already_ranked_identity_review'
            elif entitlement.get('st') == 0 and isinstance(entitlement.get('pl'), int) and entitlement['pl'] > 0:
                state = 'outside_chart'
                completed[identifier] = {'netease-hot': {
                    'state': 'available', 'checked': checked,
                    'evidence': f'NetEase track {hit}, exact normalized title, artist and duration, positive playback entitlement',
                }}
            else:
                state = 'catalogued_without_clear_entitlement'
        check_report[identifier] = {'title': row['title'], 'artists': row['artists'],
                                    'state': state, 'providerMatches': matches}
    payload = {'week': snapshot['week'], 'checked': checked, 'checks': check_report, 'catalog': completed}
    args.output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')


if __name__ == '__main__':
    main()

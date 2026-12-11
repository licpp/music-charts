"""Generate an all-category snapshot and an audit from archived provider issues."""
from argparse import ArgumentParser
from datetime import date
import json
from pathlib import Path

from chart_data.circle import attach
from chart_data.identity import load_artist_aliases, load_artist_profiles
from chart_data.rankings import build_snapshot, COMPOSITES
from chart_data.sources import OFFICIAL


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    staging = path.with_name(path.name + '.tmp')
    staging.write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
    staging.replace(path)


def public_snapshot(snapshot):
    for rows in [*(chart['rows'] for chart in snapshot['charts'].values()), *snapshot['artistSongs'].values()]:
        for item in rows:
            for field in ('score', 'support', 'best'):
                item.pop(field, None)
    return snapshot


def publication_failures(snapshot, audit, release):
    issues = snapshot['sourceIssues']
    failures = []
    for category in COMPOSITES:
        rows = snapshot['charts'][category]['rows']
        uses = {e['family'] for row in rows if not row.get('supplemental')
                for e in row['evidence'] if issues[e['source']]['complete']}
        if len(uses) < 2:
            failures.append(f'{category}: fewer than two complete independent source families')
    if not all(count for category, count in audit['counts'].items() if category not in OFFICIAL):
        failures.append('all chart categories and artist results must be present')
    if not release.get('review', {}).get('identityAndEligibility'):
        failures.append('current issue identity and classification review required')
    if release.get('review', {}).get('issue') != snapshot['week']:
        failures.append('review must identify the same publication issue')
    for category in COMPOSITES:
        if not release.get('review', {}).get('crossSourceOrder', {}).get(category):
            failures.append(f'{category}: a cross-source ranking review reference is required')
    return failures


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--week', type=date.fromisoformat)
    parser.add_argument('--base-snapshot', type=Path, help='Reuse the verified weekly charts and legacy artist rollups')
    parser.add_argument('--circle-archive', type=Path)
    parser.add_argument('--circle-reviews', type=Path, default=Path('reviews/circle-recordings.json'))
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--audit', required=True, type=Path)
    parser.add_argument('--reviews', type=Path)
    parser.add_argument('--artist-lexicon', type=Path, help='BiliMusic schema-v1 JSON or JSON.gz')
    parser.add_argument('--artist-profiles', type=Path, action='append', default=[], help='MusicBrainz artist JSON')
    parser.add_argument('--previous', type=Path)
    parser.add_argument('--catalog-audit', type=Path)
    parser.add_argument('--release', type=Path)
    parser.add_argument('archives', nargs='*', type=Path)
    args = parser.parse_args()
    if args.base_snapshot:
        if not args.circle_archive or args.week or args.archives or args.release:
            parser.error('--base-snapshot requires --circle-archive and reuses the existing publication week and review')
        snapshot = read(args.base_snapshot)
        if snapshot['preview'] is not False:
            parser.error('--base-snapshot requires a verified weekly snapshot')
        chronicle = attach(snapshot, read(args.circle_archive), read(args.circle_reviews))
        write(args.audit, chronicle)
        write(args.output, snapshot)
        print(f'Circle {chronicle["issue"]}: {chronicle["count"]} / {chronicle["depth"]}')
        return
    if not args.week or not args.archives or (args.release and not args.circle_archive):
        parser.error('generation requires --week and weekly archives; publication also requires --circle-archive')
    snapshots = [json.loads(line) for path in args.archives for line in path.read_text().splitlines() if line.strip()]
    reviews = read(args.reviews) if args.reviews else {}
    if args.artist_lexicon or args.artist_profiles:
        local_aliases = load_artist_aliases(args.artist_lexicon) if args.artist_lexicon else {}
        reviews['artistAliases'] = load_artist_profiles(args.artist_profiles, local_aliases)
    if args.catalog_audit:
        catalog_audit = read(args.catalog_audit)
        if catalog_audit['week'] != args.week.isoformat():
            parser.error('catalog audit must match the publication issue')
        for key, observations in catalog_audit['catalog'].items():
            reviews.setdefault('catalog', {}).setdefault(key, {}).update(observations)
    snapshot, audit = build_snapshot(snapshots, args.week, reviews,
                                    previous=read(args.previous) if args.previous else None)
    if args.circle_archive:
        audit['circle'] = attach(snapshot, read(args.circle_archive), read(args.circle_reviews))
        audit['counts']['korean'] = audit['circle']['count']
    official_failures = [f'{snapshot["charts"][key]["title"]}: a complete {depth}-row issue is required'
                         for key, depth in OFFICIAL.items() if audit['counts'][key] != depth]
    failures = official_failures + publication_failures(snapshot, audit, read(args.release) if args.release else {})
    audit['publicationFailures'] = failures
    write(args.audit, audit)
    blocking = failures if args.release else official_failures
    if blocking:
        parser.error('\n'.join(blocking))
    snapshot['preview'] = args.release is None
    write(args.output, public_snapshot(snapshot))
    print(' · '.join(f'{key} {count}' for key, count in audit['counts'].items()))


if __name__ == '__main__':
    main()

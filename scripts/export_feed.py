"""Write the browsable feed as an atomic index of immutable, bounded parts."""
from argparse import ArgumentParser
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path

from chart_data.rankings import ALL_CATEGORIES
from chart_data.sources import OFFICIAL, OFFICIAL_URLS, validate
from scripts.generate import write

PART_BYTES = 512 * 1024
PAGE_ROWS = 40


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def parts_of(snapshot):
    entries = {
        'charts': [(key, chart['rows']) for key, chart in snapshot['charts'].items()],
        'artistSongs': list(snapshot['artistSongs'].items()),
    }
    for field, pairs in entries.items():
        current = {}
        current_bytes = 100
        for key, rows in pairs:
            row_group = []
            for row in rows:
                size = len(encoded(row)) + len(key) + 8
                if size + 100 > PART_BYTES:
                    raise ValueError(f'{key}: single row exceeds host response limit')
                if current_bytes + size >= PART_BYTES:
                    if row_group:
                        current[key] = row_group
                    yield {'week': snapshot['week'], field: current}
                    current, row_group, current_bytes = {}, [], 100
                row_group.append(row)
                current_bytes += size
            if row_group:
                current[key] = row_group
        if current:
            yield {'week': snapshot['week'], field: current}


def write_part(target, directory, part):
    contents = encoded(part) + b'\n'
    if len(contents) > PART_BYTES:
        raise ValueError('part exceeds preset host response limit')
    name = sha256(contents).hexdigest() + '.json'
    write(target / directory / name, part)
    return name


def pack_artist(detail):
    sources = {entry['source']: entry for entry in detail['sources']}
    rows = []
    for row in detail['rows']:
        sightings = []
        for entry in row['evidence']:
            source = entry['source']
            sources.setdefault(source, {key: entry[key] for key in ('source', 'label', 'url', 'issue', 'family')})
            sightings.append([source, entry['rank'], entry['depth'], entry['sourceId']])
        rows.append({**{key: value for key, value in row.items() if key != 'evidence'}, 'sightings': sightings})
    return {'sources': [entry['source'] for entry in detail['sources']], 'evidenceSources': sources, 'rows': rows}


def export_paged(snapshot, target, artist_top=None):
    week = snapshot['week']
    charts = {}
    for key, chart in snapshot['charts'].items():
        rows = chart['rows']
        pages = [
            write_part(target, 'pages', {'week': week, 'key': key, 'offset': offset,
                                          'rows': rows[offset:offset + PAGE_ROWS]})
            for offset in range(PAGE_ROWS if key == 'artists' else 0, len(rows), PAGE_ROWS)
        ]
        charts[key] = {**chart, 'rows': rows[:PAGE_ROWS] if key == 'artists' else [],
                       'count': len(rows), 'pages': pages}
    featured_ids = {row['id'] for row in charts['artists']['rows']}
    featured, groups = {}, defaultdict(dict)
    for key, detail in (artist_top or {}).items():
        file = write_part(target, 'pages', {'week': week, 'key': key, **pack_artist(detail)})
        if key in featured_ids:
            featured[key] = file
        else:
            groups[key.removeprefix('artist-')[0]][key] = file
    directory = {prefix: write_part(target, 'pages', {'week': week, 'prefix': prefix, 'artists': artists})
                 for prefix, artists in groups.items()}
    index = {'version': 2, 'week': week, 'preview': False, 'charts': charts,
             'artistTop': {'featured': featured, 'groups': directory},
             'sourceIssues': snapshot['sourceIssues'], 'artworkRevision': snapshot.get('artworkRevision', 0)}
    if len(encoded(index)) + 1 > PART_BYTES:
        raise ValueError('paged feed index exceeds preset host response limit')
    write(target / 'latest-v2.json', index)


def export(snapshot, target, artist_top=None):
    if snapshot['preview'] is not False or set(snapshot['charts']) != set(ALL_CATEGORIES):
        raise ValueError('export requires a verified complete snapshot')
    for key, depth in OFFICIAL.items():
        chart = snapshot['charts'][key]
        issue = snapshot['sourceIssues'].get(key)
        issue_date = chart.get('issue')
        url = OFFICIAL_URLS[key]
        if (chart['kind'] != 'official' or not issue or issue['complete'] is not True
                or issue_date != issue['issue'] or issue['url'] not in (url, f'{url}{issue_date}/')
                or not validate(key, {**chart, 'depth': depth})):
            raise ValueError(f'{key}: export requires a complete {depth}-row issue')
    paths = []
    for part in parts_of(snapshot):
        paths.append(write_part(target, 'parts', part))
    if not paths or len(paths) > 32:
        raise ValueError('unexpected feed part count')
    index = {**snapshot, 'artistSongs': {}, 'parts': paths,
             'charts': {key: {**chart, 'expectedRows': len(chart['rows']), 'rows': []}
                        for key, chart in snapshot['charts'].items()}}
    write(target / 'latest.json', index)
    export_paged(snapshot, target, artist_top)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('output_directory', type=Path)
    parser.add_argument('--artist-top', type=Path)
    args = parser.parse_args()
    artist_top = json.loads(args.artist_top.read_text(encoding='utf-8')) if args.artist_top else None
    export(json.loads(args.snapshot.read_text(encoding='utf-8')), args.output_directory, artist_top)


if __name__ == '__main__':
    main()

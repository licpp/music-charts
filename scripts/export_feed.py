"""Write the browsable feed as an atomic index of immutable, bounded parts."""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path

from chart_data.rankings import ALL_CATEGORIES
from chart_data.sources import OFFICIAL, OFFICIAL_URLS, validate
from scripts.generate import write

PART_BYTES = 512 * 1024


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


def export(snapshot, target):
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
        contents = encoded(part) + b'\n'
        if len(contents) > PART_BYTES:
            raise ValueError('part exceeds preset host response limit')
        name = sha256(contents).hexdigest() + '.json'
        write(target / 'parts' / name, part)
        paths.append(name)
    if not paths or len(paths) > 32:
        raise ValueError('unexpected feed part count')
    index = {**snapshot, 'artistSongs': {}, 'parts': paths,
             'charts': {key: {**chart, 'expectedRows': len(chart['rows']), 'rows': []}
                        for key, chart in snapshot['charts'].items()}}
    write(target / 'latest.json', index)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('output_directory', type=Path)
    args = parser.parse_args()
    export(json.loads(args.snapshot.read_text(encoding='utf-8')), args.output_directory)


if __name__ == '__main__':
    main()

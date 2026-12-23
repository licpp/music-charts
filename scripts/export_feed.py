"""Write the browsable feed as an atomic index of immutable, bounded parts."""
from argparse import ArgumentParser
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path

from chart_data.circle import KEY as KOREAN, verify_release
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
    if len(contents) >= PART_BYTES:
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


def artist_paths(target, week, artist_top, featured_ids, version, weekly=None):
    featured, groups = {}, defaultdict(dict)
    for key, detail in artist_top.items():
        rows = detail['rows']
        if not rows:
            raise ValueError(f'{key}: empty artist page')
        if version == 2:
            detail = {**detail, 'rows': rows[:50]}
        else:
            for position, row in enumerate(rows, 1):
                rank = row.get('tiedRank', position)
                if (row['rank'] != position or not 1 <= rank <= min(position, 50)
                        or (rank < position and rows[rank - 1].get('tiedRank') != rank)
                        or (row.get('tiedRank') == position and
                            (position == len(rows) or rows[position].get('tiedRank') != position))
                        or (rank < position and rows[position - 2].get('tiedRank') != rank)):
                    raise ValueError(f'{key}: invalid artist rank at row {position}')
        file = write_part(target, 'pages', {'week': week, 'key': key, **pack_artist(detail)})
        if key in featured_ids:
            featured[key] = file
        else:
            groups[key.removeprefix('artist-')[0]][key] = file
    # A weekly recording is not an independent artist chart. Keep it in a
    # separate lookup that older readers can safely ignore.
    fallback = defaultdict(dict)
    if version == 3:
        for key, songs in (weekly or {}).items():
            if key not in artist_top and songs:
                rows = [row for row in songs if row.get('tiedRank', row['rank']) <= 50]
                fallback[key.removeprefix('artist-')[0]][key] = write_part(
                    target, 'pages', {'week': week, 'key': key, 'rows': rows})
    directory = {}
    for prefix in sorted(groups.keys() | fallback.keys()):
        group = {'week': week, 'prefix': prefix, 'artists': groups[prefix]}
        if prefix in fallback:
            group['weekly'] = fallback[prefix]
        directory[prefix] = write_part(target, 'pages', group)
    return {'featured': featured, 'groups': directory}


def compact_artist_row(row):
    item = {'id': row['id'], 'title': row['title'], 'rank': row['rank']}
    for key in ('tiedRank', 'count', 'leadTitle', 'artworkUrl', 'artworkFallbacks'):
        if row.get(key) is not None:
            item[key] = row[key]
    return item


def compact_song_row(row, chart_titles):
    item = {
        'id': row['id'],
        'title': row['title'],
        'rank': row['rank'],
        'chartLabel': ' · '.join(chart_titles),
    }
    for key in ('artists', 'durationMs', 'artworkUrl', 'artworkFallbacks'):
        if row.get(key) is not None:
            item[key] = row[key]
    return item


def search_parts(target, week, charts, source_only=()):
    artists = [compact_artist_row(row) for row in charts['artists']['rows']]
    songs_by_id = {}
    song_charts = defaultdict(list)
    for key, chart in charts.items():
        if key == 'artists':
            continue
        title = chart['title']
        for row in chart['rows']:
            song_id = row['id']
            label = f"{title} #{row.get('tiedRank', row['rank'])}"
            if label not in song_charts[song_id]:
                song_charts[song_id].append(label)
            existing = songs_by_id.get(song_id)
            if existing is None or row['rank'] < existing['rank']:
                songs_by_id[song_id] = row
    songs = [
        compact_song_row(row, song_charts[song_id])
        for song_id, row in sorted(songs_by_id.items(), key=lambda pair: (pair[1]['rank'], pair[1]['title']))
    ]
    for row in source_only:
        if row['id'] in songs_by_id:
            continue
        label = f"{row['sourceLabel']} #{row['rank']}"
        songs.append(compact_song_row(row, [label]))
        songs_by_id[row['id']] = row
    files = []
    search_limit = 260 * 1024
    part = {'week': week, 'kind': 'search', 'artists': [], 'songs': []}
    size = len(encoded(part)) + 32
    for field, items in (('artists', artists), ('songs', songs)):
        for item in items:
            item_size = len(encoded(item)) + 2
            if size + item_size >= search_limit and (part['artists'] or part['songs']):
                files.append(write_part(target, 'pages', part))
                part = {'week': week, 'kind': 'search', 'artists': [], 'songs': []}
                size = len(encoded(part)) + 32
            part[field].append(item)
            size += item_size
    if part['artists'] or part['songs']:
        files.append(write_part(target, 'pages', part))
    if len(files) > 16:
        raise ValueError("search exceeds the client shard limit")
    return files


def export_paged(snapshot, target, artist_top=None):
    week = snapshot['week']
    charts = {}
    for key, chart in snapshot['charts'].items():
        rows = chart['rows']
        embedded = PAGE_ROWS if key in ('artists', KOREAN) else 0
        pages = [
            write_part(target, 'pages', {'week': week, 'key': key, 'offset': offset,
                                          'rows': rows[offset:offset + PAGE_ROWS]})
            for offset in range(embedded, len(rows), PAGE_ROWS)
        ]
        charts[key] = {**chart, 'rows': rows[:embedded],
                       'count': len(rows), 'pages': pages}
    featured_ids = {row['id'] for row in charts['artists']['rows']}
    # Search coverage is independent of which categories have visible tabs.
    v3_search = search_parts(target, week, snapshot['charts'], snapshot.get('sourceOnly', ()))
    indices = {}
    for version in (2, 3):
        excluded = KOREAN if version == 2 else 'cantonese'
        index = {'version': version, 'week': week, 'preview': False,
                 'charts': {key: chart for key, chart in charts.items() if key != excluded},
                 'artistTop': artist_paths(target, week, artist_top or {}, featured_ids, version, snapshot['artistSongs']),
                 'sourceIssues': {key: issue for key, issue in snapshot['sourceIssues'].items()
                                  if key != KOREAN or version == 3},
                 'artworkRevision': snapshot.get('artworkRevision', 0)}
        if version == 3 and v3_search:
            index['search'] = v3_search
        if len(encoded(index)) + 1 >= PART_BYTES:
            raise ValueError('paged feed index exceeds preset host response limit')
        indices[version] = index
    for version, index in indices.items():
        write(target / f'latest-v{version}.json', index)
    return indices[3]


def export(snapshot, target, artist_top=None):
    if snapshot['preview'] is not False or set(snapshot['charts']) != set(ALL_CATEGORIES) | {KOREAN}:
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
    verify_release(snapshot)
    legacy = {**snapshot, 'charts': {key: chart for key, chart in snapshot['charts'].items() if key != KOREAN},
              'sourceIssues': {key: issue for key, issue in snapshot['sourceIssues'].items() if key != KOREAN}}
    legacy.pop('sourceOnly', None)
    paths = []
    for part in parts_of(legacy):
        paths.append(write_part(target, 'parts', part))
    if not paths or len(paths) > 32:
        raise ValueError('unexpected feed part count')
    index = {**legacy, 'artistSongs': {}, 'parts': paths,
             'charts': {key: {**chart, 'expectedRows': len(chart['rows']), 'rows': []}
                        for key, chart in legacy['charts'].items()}}
    if len(encoded(index)) + 1 >= PART_BYTES:
        raise ValueError('legacy feed index exceeds preset host response limit')
    write(target / 'latest.json', index)
    return export_paged(snapshot, target, artist_top)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('output_directory', type=Path)
    parser.add_argument('--artist-top', type=Path)
    parser.add_argument('--seed', type=Path, help='Also write the verified paged index for the plugin bundle')
    args = parser.parse_args()
    artist_top = json.loads(args.artist_top.read_text(encoding='utf-8')) if args.artist_top else None
    index = export(json.loads(args.snapshot.read_text(encoding='utf-8')), args.output_directory, artist_top)
    if args.seed:
        write(args.seed, index)


if __name__ == '__main__':
    main()

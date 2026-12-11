"""Add exact-track duration, artwork and catalog tags to observed Apple chart rows."""
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
import json
import re
from urllib.parse import urlencode, urlsplit

from bs4 import BeautifulSoup

from chart_data.identity import CREDIT_SEPARATOR, normalized
from chart_data.sources import artwork_url, get_json, person, read_url


def lookup(ids, country, kind):
    data = {}
    id_field = 'trackId' if kind == 'song' else 'artistId'
    type_field = 'kind' if kind == 'song' else 'wrapperType'
    entity_type = 'song' if kind == 'song' else 'artist'
    for start in range(0, len(ids), 50):
        query = urlencode({'id': ','.join(ids[start:start + 50]), 'country': country, 'entity': kind})
        response = get_json(f'https://itunes.apple.com/lookup?{query}')
        data.update((str(entry[id_field]), entry) for entry in response['results']
                    if entry.get(type_field) == entity_type and entry.get(id_field))
    return data


def apple_path(url):
    parsed = urlsplit(url)
    return parsed.path if parsed.scheme == 'https' and parsed.netloc == 'music.apple.com' else ''


def track_page_credits(raw, track_id, title):
    soup = BeautifulSoup(raw, 'html.parser')
    for script in soup.select('script[type="application/ld+json"]'):
        try:
            entry = json.loads(script.string or '')
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get('@type') != 'MusicComposition':
            continue
        if re.fullmatch(r'/[a-z]{2}/song/[^/]+/' + re.escape(track_id), apple_path(entry.get('url', ''))) and (
                normalized(entry.get('name', '')) == normalized(title)):
            break
    else:
        return []
    credits = {}
    for link in soup.select('main [data-testid="product-subtitles"] a[href]'):
        match = re.fullmatch(r'/[a-z]{2}/artist/[^/]+/(\d+)', apple_path(link['href']))
        if match and link.get_text(strip=True):
            credits[match[1]] = person(link.get_text(' ', strip=True), match[1])
    return list(credits.values())


def resolve_credits(row, entry, artist):
    full = entry.get('artistName') or row['artists'][0]['name']
    parts = CREDIT_SEPARATOR.split(full)
    artist_id = str(entry['artistId']) if entry.get('artistId') else ''
    if len(parts) == 1:
        row['artists'] = [person(full, artist_id)]
        return
    primary = artist.get('artistName')
    if primary and normalized(primary) == normalized(full):
        row['artists'] = [person(full, artist_id)]
        return
    url = entry.get('trackViewUrl') or ''
    if apple_path(url):
        try:
            credits = track_page_credits(read_url(url), row['id'], entry.get('trackName') or row['title'])
        except (OSError, ValueError):
            credits = []
        if credits and any(credit.get('id') == artist_id for credit in credits) and (
                len(credits) > 1 or normalized(credits[0]['name']) == normalized(full)):
            row['artists'] = credits
            row['creditEvidence'] = url
            return
    if (primary and len(parts) == 2 and parts[1].strip() and
            normalized(primary) == normalized(parts[0]) and normalized(primary) != normalized(parts[1])):
        row['artists'] = [person(parts[0].strip(), artist_id), person(parts[1].strip())]
        row['creditEvidence'] = f'https://itunes.apple.com/lookup?id={artist_id}&country={entry["countryCode"]}'
    else:
        # A compound display string carries no usable artist ID of its own.
        row['artists'] = [person(full)]
        row['unresolvedArtistCredit'] = True


def enrich(chart):
    key = chart['source']
    if 'rows' not in chart or not key.startswith('apple-'):
        return chart
    country = key.removeprefix('apple-')
    ids = [row['id'] for row in chart['rows']]
    data = lookup(ids, country, 'song')
    artist_ids = sorted({str(entry['artistId']) for entry in data.values()
                         if entry.get('artistId') and CREDIT_SEPARATOR.search(entry.get('artistName', ''))})
    try:
        artists = lookup(artist_ids, country, 'musicArtist')
    except (OSError, ValueError):
        artists = {}
    for row in chart['rows']:
        entry = data.get(row['id'])
        if not entry:
            continue
        if cover := artwork_url(entry.get('artworkUrl100')):
            row['artworkUrl'] = cover
        if entry.get('trackTimeMillis'):
            row['duration'] = entry['trackTimeMillis'] / 1000
        if entry.get('primaryGenreName'):
            row['genreHint'] = entry['primaryGenreName']
        if entry.get('isrc'):
            row['isrc'] = entry['isrc']
        if entry.get('releaseDate'):
            row['release'] = entry['releaseDate'][:10]
        row.pop('unresolvedArtistCredit', None)
        resolve_credits(row, {**entry, 'countryCode': country}, artists.get(str(entry.get('artistId')), {}))
    chart['enriched'] = len(data)
    chart['identityRevision'] = 1
    return chart


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('output')
    parser.add_argument('inputs', nargs='+')
    args = parser.parse_args()
    apple = {}
    for name in args.inputs:
        with open(name, encoding='utf-8') as input_file:
            for line in input_file:
                chart = json.loads(line)
                key = chart['source']
                if key.startswith('apple-') and chart.get('complete'):
                    prior = apple.get(key)
                    if prior is None or (chart['issue'], chart['captured']) >= (prior['issue'], prior['captured']):
                        apple[key] = chart
    with open(args.output, 'x', encoding='utf-8') as file, ThreadPoolExecutor(max_workers=3) as pool:
        for key, result in zip(apple, pool.map(enrich, apple.values())):
            file.write(json.dumps(result, ensure_ascii=False) + '\n')
            file.flush()
            print(key, result['enriched'], '/', len(result['rows']), flush=True)


if __name__ == '__main__':
    main()

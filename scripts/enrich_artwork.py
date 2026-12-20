"""Verify chart artwork and resolve portraits from the archived provider artist IDs."""
from argparse import ArgumentParser
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from PIL import Image, UnidentifiedImageError

from chart_data.identity import ArtistIndex, credited_artists, digest, has_resolved_credits, recording_key
from chart_data.rankings import group_recordings, select_issues, sight_order
from chart_data.sources import OFFICIAL, artwork_size, artwork_url
from scripts.generate import read, write

IMAGE_LIMIT = 512 * 1024
DETAIL_LIMIT = 256 * 1024
QQ_PORTRAIT = 'https://y.gtimg.cn/music/photo_new/T001R300x300M000{}.jpg'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def fetch(url, limit):
    request = Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Accept': '*/*'})
    with build_opener(NoRedirect()).open(request, timeout=6) as response:
        data = response.read(limit + 1)
        return response.headers.get_content_type(), data if len(data) <= limit else b''


def probe(url):
    try:
        mime, data = fetch(url, IMAGE_LIMIT)
        if mime == 'image/jpg':
            mime = 'image/jpeg'
        if mime not in {'image/jpeg', 'image/png', 'image/webp'} or not data:
            return ''
        with Image.open(BytesIO(data)) as image:
            if (image.format not in {'JPEG', 'PNG', 'WEBP'} or min(image.size) < 64
                    or max(image.size) > 512 or getattr(image, 'is_animated', False)):
                return ''
            image.load()
        return sha256(data).hexdigest()
    except HTTPError as error:
        return '' if error.code in (301, 302, 307, 308, 404, 410) else None
    except (UnidentifiedImageError, ValueError, Image.DecompressionBombError):
        return ''
    except OSError:
        return None


def netease_portrait(identifier):
    try:
        _, data = fetch(f'https://music.163.com/api/artist/{identifier}', DETAIL_LIMIT)
        artist = json.loads(data).get('artist') or {}
        if str(artist.get('id')) != identifier:
            return ''
        url = artwork_url(artist.get('picUrl'))
        if url and re.fullmatch(r'p[1-4]\.music\.126\.net', urlsplit(url).netloc):
            return url.split('?')[0] + '?param=300y300'
        return ''
    except HTTPError as error:
        return '' if error.code in (404, 410) else None
    except (OSError, ValueError):
        return None


def artist_sources(charts, index, namespaces=('netease', 'qq')):
    providers = defaultdict(lambda: defaultdict(set))
    for chart in charts.values():
        if chart['source'] in OFFICIAL:
            continue
        for row in chart['rows']:
            if not has_resolved_credits(chart, row, index.reviews):
                continue
            namespace = recording_key(chart, row).split(':', 1)[0]
            if namespace not in namespaces:
                continue
            # Canonicalize each original credit with the same rules used by the rankings.
            # Never interpret an ID introduced by a review as belonging to the source.
            originals = {(credit.get('id'), credit['name']) for credit in row['artists']}
            for credit in credited_artists(chart, row, index.reviews):
                identifier = credit.get('id') or ''
                pattern = r'[A-Za-z0-9]{14}' if namespace == 'qq' else r'[1-9][0-9]{0,15}'
                if (identifier, credit['name']) in originals and re.fullmatch(pattern, identifier):
                    person = index.credit(namespace, credit)
                    providers[person['id']][namespace].add(identifier)
    # Skip a namespace when it maps one canonical person to multiple source IDs.
    return {person: [(source, next(iter(ids))) for source, ids in sorted(sources.items()) if len(ids) == 1]
            for person, sources in providers.items()}


def recording_candidates(charts, reviews, extra):
    records, _ = group_recordings(charts, reviews)
    for source in OFFICIAL.keys() & charts.keys():
        chart = charts[source]
        records.update({digest(source, row['id']): [(chart, row)] for row in chart['rows']})
    candidates = {}
    for identifier, sights in records.items():
        ordered = sorted(
            (-artwork_size(url), sight_order((chart, row)), url)
            for chart, row in sights
            for candidate in [row.get('artworkUrl'), extra.get(recording_key(chart, row))]
            if (url := artwork_url(candidate))
        )
        candidates[identifier] = list(dict.fromkeys(url for _, _, url in ordered))
    return candidates


def update_cached(cache, keys, lookup, path):
    missing = sorted(set(keys) - cache.keys())
    with ThreadPoolExecutor(max_workers=16) as workers:
        for index, (key, value) in enumerate(zip(missing, workers.map(lookup, missing)), 1):
            if value is not None:
                cache[key] = value
            if index % 100 == 0:
                print(f'{path.name}: {index}/{len(missing)}', flush=True)
                write(path, cache)
    write(path, cache)


def enrich(snapshot, charts, reviews, extra, cache_dir, *, portraits_only=False):
    detail_path = cache_dir / 'netease-artist-urls.json'
    probe_path = cache_dir / 'image-sha256.json'
    details = read(detail_path) if detail_path.exists() else {}
    probes = read(probe_path) if probe_path.exists() else {}
    artists = artist_sources(charts, ArtistIndex(charts, reviews))
    artist_rows = snapshot['charts']['artists']['rows']
    sources = {row['id']: artists.get(row['id'], []) for row in artist_rows}
    update_cached(details, (key for items in sources.values() for platform, key in items
                            if platform == 'netease'), netease_portrait, detail_path)

    portraits = {artist: list(filter(None, (details.get(key) if platform == 'netease' else QQ_PORTRAIT.format(key)
                                             for platform, key in items))) for artist, items in sources.items()}
    groups = {} if portraits_only else recording_candidates(charts, reviews, extra)
    playlists = [chart['rows'] for chart in snapshot['charts'].values() if chart['kind'] != 'artists']
    playlists.extend(snapshot['artistSongs'].values())
    recordings = {}
    for row in (row for rows in playlists for row in rows):
        # Preserve the release's preferred cover when it still works.
        recordings.setdefault(row['id'], list(dict.fromkeys(filter(None, [
            artwork_url(row.get('artworkUrl')), *groups.get(row['id'], [])
        ]))))
    qq_default = QQ_PORTRAIT.format('00000000000000')
    candidates = list(portraits.values())
    if not portraits_only:
        candidates.extend(recordings.values())
    update_cached(probes, {url for items in candidates for url in items}
                  | {qq_default}, probe, probe_path)

    # Default portraits and responses shared by distinct canonical artists are not proof of identity.
    occurrences = Counter(checksum for urls in portraits.values()
                          for checksum in {probes.get(url) for url in urls} if checksum)
    rejected = {checksum for checksum, count in occurrences.items() if count > 1}
    rejected.add(probes.get(qq_default))
    rejected.update(probes.get(url) for candidates in recordings.values() for url in candidates)
    song_assets = {url.split('?')[0] for candidates in recordings.values() for url in candidates}
    for row in artist_rows:
        row.pop('artworkUrl', None)
        for url in portraits[row['id']]:
            if probes.get(url) and probes[url] not in rejected and url.split('?')[0] not in song_assets:
                row['artworkUrl'] = url
                break

    if portraits_only:
        return snapshot

    # Re-request the same NetEase image at a smaller size when the original does not fit
    # the native proxy's body or dimension limit. No recording or album IDs change.
    smaller = {
        url: url.split('?')[0] + '?param=320y320'
        for urls in recordings.values() for url in urls
        if not probes.get(url) and urlsplit(url).netloc.endswith('.music.126.net')
    }
    update_cached(probes, smaller.values(), probe, probe_path)
    choices = {identifier: list(dict.fromkeys(
        candidate for url in urls if (candidate := url if probes.get(url) else smaller.get(url))
        and probes.get(candidate)
    ))[:3] for identifier, urls in recordings.items()}
    for rows in playlists:
        for row in rows:
            row.pop('artworkUrl', None)
            row.pop('artworkFallbacks', None)
            if urls := choices[row['id']]:
                row['artworkUrl'] = urls[0]
                if len(urls) > 1:
                    row['artworkFallbacks'] = urls[1:]
    return snapshot


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('selected_inputs', type=Path)
    parser.add_argument('recording_inputs', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--recording-artwork', type=Path, help='Same-recording cover URLs keyed by source recording ID')
    parser.add_argument('--reviewed-artwork', type=Path, help='Explicit publisher cross-references keyed by source recording ID')
    parser.add_argument('--cache', type=Path, required=True, help='Local probe cache. Use a new directory to recheck URLs.')
    args = parser.parse_args()
    snapshot = read(args.snapshot)
    selected = select_issues([json.loads(line) for line in args.selected_inputs.read_text().splitlines() if line.strip()],
                             date.fromisoformat(snapshot['week']))
    if set(snapshot['sourceIssues']) != selected.keys() or any(
        snapshot['sourceIssues'][key]['issue'] != value['issue'] for key, value in selected.items()
    ):
        parser.error('selected inputs do not match the snapshot issues')
    extra = read(args.recording_artwork) if args.recording_artwork else {}
    if args.reviewed_artwork:
        extra.update({key: value['artworkUrl'] for key, value in read(args.reviewed_artwork).items()})
    output = enrich(snapshot, selected, read(args.recording_inputs), extra, args.cache)
    output['artworkRevision'] = 1
    write(args.output, output)
    for name, chart in output['charts'].items():
        rows = chart['rows']
        print(name, sum('artworkUrl' in row for row in rows), '/', len(rows),
              'with fallback:', sum('artworkFallbacks' in row for row in rows))
    rows = [row for songs in output['artistSongs'].values() for row in songs]
    print('artistSongs', sum('artworkUrl' in row for row in rows), '/', len(rows))


if __name__ == '__main__':
    main()

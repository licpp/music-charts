"""Resolve ambiguous chart credits with a cached, optional MusicBrainz lookup."""
from argparse import ArgumentParser
from datetime import date
import json
from pathlib import Path
import re
from time import monotonic, sleep
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import UUID

from chart_data.identity import CREDIT_SEPARATOR, normalized, recording_isrc, variants
from chart_data.rankings import select_issues
from chart_data.sources import OFFICIAL, person


ROOT = 'https://musicbrainz.org'
PAGE_SIZE = 50


def credit_names(credit):
    artist = credit['artist']
    return {normalized(name) for name in (
        credit['name'], artist['name'],
        *(alias['name'] for alias in artist.get('aliases', []) if alias.get('type') == 'Artist name'),
    )}


def matches_credits(display, credits):
    remaining = {normalized(display)}
    for i, credit in enumerate(credits):
        after = set()
        for tail in remaining:
            for name in credit_names(credit):
                if not tail.startswith(name):
                    continue
                rest = tail[len(name):]
                if i == len(credits) - 1 and not rest:
                    after.add('')
                elif i < len(credits) - 1 and (join := CREDIT_SEPARATOR.match(rest)):
                    after.add(rest[join.end():])
        remaining = after
    return '' in remaining


def match_recording(row, response):
    if response['count'] > len(response['recordings']):
        return None
    code = recording_isrc(row)
    duration = row.get('duration')
    matching = {}
    for candidate in response['recordings']:
        if candidate.get('video') or not candidate.get('artist-credit'):
            continue
        if code and code not in candidate.get('isrcs', []):
            continue
        if variants(row) != variants({'title': candidate['title'], 'version': candidate.get('disambiguation')}):
            continue
        if normalized(row['title']) != normalized(candidate['title']):
            continue
        length = candidate.get('length')
        if not code and (not duration or not length or abs(duration - length / 1000) > 2):
            continue
        credits = candidate['artist-credit']
        display = row['artists'][0]['name']
        if not matches_credits(display, credits):
            continue
        matching[str(UUID(candidate['id']))] = credits
    if len(matching) != 1:
        return None
    identifier, credits = matching.popitem()
    return {
        'artists': [person(credit['name']) for credit in credits],
        'creditEvidence': f'{ROOT}/recording/{identifier}',
    }


class MusicBrainzSearch:
    def __init__(self, path):
        self.path = path
        self.cache = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
        self.next_request = 0

    def lookup(self, row):
        code = recording_isrc(row)
        duration = row.get('duration')
        if not code and not duration:
            return None
        if code:
            query = f'isrc:{code}'
        else:
            title = re.sub(r'([\\"])', r'\\\1', row['title'])
            ms = round(duration * 1000)
            query = f'recording:"{title}" AND dur:[{max(0, ms - 2000)} TO {ms + 2000}]'
        if query not in self.cache:
            sleep(max(0, self.next_request - monotonic()))
            params = urlencode({'query': query, 'fmt': 'json', 'limit': PAGE_SIZE})
            request = Request(f'{ROOT}/ws/2/recording/?{params}', headers={
                'User-Agent': 'MusicCharts/0.1 (https://github.com/licpp)', 'Accept': 'application/json',
            })
            self.next_request = monotonic() + 1.1
            with urlopen(request, timeout=10) as response:
                self.cache[query] = json.load(response)
        return match_recording(row, self.cache[query])

    def save(self):
        temporary = self.path.with_suffix(self.path.suffix + '.tmp')
        temporary.write_text(json.dumps(self.cache, ensure_ascii=False), encoding='utf-8')
        temporary.replace(self.path)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--week', required=True, type=date.fromisoformat)
    parser.add_argument('--cache', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('archives', nargs='+', type=Path)
    args = parser.parse_args()
    selected = select_issues((json.loads(line) for file in args.archives
                              for line in file.read_text(encoding='utf-8').splitlines() if line.strip()), args.week)
    search = MusicBrainzSearch(args.cache)
    with args.output.open('x', encoding='utf-8') as output:
        for source, chart in selected.items():
            if source in OFFICIAL:
                continue
            count = 0
            for row in chart['rows']:
                if not row.get('unresolvedArtistCredit'):
                    continue
                try:
                    match = search.lookup(row)
                except (OSError, ValueError) as error:
                    print(f'{source} {row["id"]}: {error}', flush=True)
                    continue
                if match:
                    row.update(match)
                    row.pop('unresolvedArtistCredit')
                    count += 1
            if count:
                chart['identityRevision'] = chart.get('identityRevision', 0) + 1
                output.write(json.dumps(chart, ensure_ascii=False) + '\n')
                print(f'{source}: {count} resolved credit(s)', flush=True)
    search.save()


if __name__ == '__main__':
    main()

"""Collect the public Circle Digital weekly chart and replay reviewed releases."""
from datetime import date, datetime, timedelta, timezone
from html import unescape
import json
import re
import unicodedata
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .identity import digest
from .sources import artwork_url, new_row, person, validate

KEY = 'korean'
DEPTH = 200
ORIGIN = 'https://circlechart.kr'
PAGE = ORIGIN + '/page_chart/onoff.circle'
WEEKLY = PAGE + '?serviceGbn=ALL&termGbn=week'
PARAMETERS = {'termGbn': 'week', 'yearTime': '3'}


def issue_parameters(time_key):
    if not isinstance(time_key, str) or not re.fullmatch(r'[0-9]{4}(?:0[1-9]|[1-4][0-9]|5[0-3])', time_key):
        raise ValueError('invalid Circle week key')
    return {'nationGbn': 'T', 'serviceGbn': 'ALL', 'targetTime': time_key[4:],
            'hitYear': time_key[:4], **PARAMETERS}


def issue_url(time_key):
    return PAGE + '?' + urlencode(issue_parameters(time_key))


def post(path, parameters, referer):
    request = Request(ORIGIN + path, data=urlencode(parameters).encode('ascii'), headers={
        'Referer': referer, 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0',
    })
    with urlopen(request, timeout=20) as response:
        body = response.read(1_000_001)
    if len(body) > 1_000_000:
        raise ValueError('Circle response exceeds size limit')
    return json.loads(body)


def entries(response):
    if response['ResultStatus'] != 'OK':
        raise ValueError('Circle request failed')
    rows = response['List']
    if isinstance(rows, dict):
        if rows.keys() != {str(index) for index in range(len(rows))}:
            raise ValueError('unexpected Circle response indices')
        return [rows[str(index)] for index in range(len(rows))]
    if not isinstance(rows, list):
        raise ValueError('unexpected Circle response format')
    return rows


def period(entry):
    end_points = entry['strTimes'].replace(' ', '').split('~')
    if len(end_points) != 2 or not all(re.fullmatch(r'[0-9]{4}\.[0-9]{2}\.[0-9]{2}', x) for x in end_points):
        raise ValueError('invalid Circle date range')
    begin, end = (date.fromisoformat(value.replace('.', '-')) for value in end_points)
    if begin.weekday() != 6 or end - begin != timedelta(days=6):
        raise ValueError('invalid Circle weekly period')
    return begin, end


def collect(requested=None):
    dates = post('/data/api/chart_func/onoff/datelist', PARAMETERS, WEEKLY)
    date_list = entries(dates)
    selected = next((entry for entry in date_list if not requested or requested in
                     (entry['TimeKey'], period(entry)[1].isoformat())), None)
    if selected is None:
        raise ValueError(f'Circle week {requested} unavailable')
    time_key = selected['TimeKey']
    url = issue_url(time_key)
    chart = post('/data/api/chart/onoff', {**issue_parameters(time_key), 'curUrl': url.removeprefix('https://')}, url)
    archive = {'captured': datetime.now(timezone.utc).isoformat(), 'timeKey': time_key,
               'dates': dates, 'chart': chart}
    parse(archive)
    return archive


def parse(archive):
    time_key = archive['timeKey']
    parameters = issue_parameters(time_key)
    dates = entries(archive['dates'])
    matches = [entry for entry in dates if entry['TimeKey'] == time_key]
    if len(matches) != 1:
        raise ValueError('Circle week missing or repeated in date list')
    begin, end = period(matches[0])
    captured = datetime.fromisoformat(archive['captured'])
    if captured.utcoffset() is None or end >= captured.astimezone(timezone(timedelta(hours=9))).date():
        raise ValueError('Circle week had not ended at collection')
    chart = archive['chart']
    if any(chart['FormToMap'].get(key) != value for key, value in parameters.items()):
        raise ValueError('Circle response returned a different chart')
    rows = []
    for entry in entries(chart):
        cover = entry['ALBUMIMG']
        image = artwork_url(ORIGIN + cover) if cover.startswith('/uploadDir/albumImg/thumb/') else None
        identifier = str(entry['SEQ_MOM'])
        if not re.fullmatch(r'[1-9][0-9]*', identifier):
            raise ValueError('invalid Circle track ID')
        # Preserve the displayed credit as supplied. Circle does not provide separate credit IDs.
        credit = unescape(entry['ARTIST_NAME']).strip()
        rows.append(new_row(int(entry['SERVICE_RANKING']), identifier, unescape(entry['SONG_NAME']).strip(),
                            [person(credit)], album=unescape(entry['ALBUM_NAME']).strip(),
                            **({'artworkUrl': image} if image else {})))
    data = {'issue': end.isoformat(), 'periodBegin': begin.isoformat(), 'timeKey': time_key,
            'depth': DEPTH, 'url': issue_url(time_key), 'rows': rows}
    if not validate(KEY, data):
        raise ValueError(f'Circle requires all {DEPTH} published ranks')
    return data


def row_identity(row):
    # Only merge exact title and credit matches automatically. Reissues with a changed
    # title need a reviewed source-ID mapping.
    return tuple(unicodedata.normalize('NFKC', text).casefold()
                 for text in (row['title'], row['artists'][0]['name']))


def attach(snapshot, archive, reviews):
    chart = parse(archive)
    age = date.fromisoformat(snapshot['week']) - date.fromisoformat(chart['issue'])
    if not timedelta() <= age <= timedelta(days=7):
        raise ValueError('Circle week is outside the current publication cycle')
    rows, excluded = [], []
    seen, editions = {}, {}
    for row in chart['rows']:
        key = row_identity(row)
        review = reviews.get(row['id'], {})
        canonical = review.get('duplicateOf', row['id'])
        duplicate = editions.get(canonical) or seen.get(key)
        if review and not review.get('evidence'):
            raise ValueError(f'Circle review for {row["id"]} needs source evidence')
        language = review.get('language')
        if (language and language not in ('korean', 'mixed-korean')) or duplicate:
            excluded.append({'sourceId': row['id'], 'rank': row['rank'], 'title': row['title'],
                             **{field: value for field, value in review.items() if field != 'duplicateOf'},
                             **({'duplicateOf': duplicate} if duplicate else {})})
            continue
        seen[key] = editions[canonical] = row['id']
        rows.append({'id': digest('circle-digital', row['id']), 'rank': len(rows) + 1, 'title': row['title'],
                     'artists': [{'id': digest('official-credit', artist['name']), 'name': artist['name']}
                                 for artist in row['artists']],
                     'evidence': [{'source': KEY, 'label': 'Circle Digital Chart', 'family': 'circle',
                                   'rank': row['rank'], 'sourceId': row['id'],
                                   **{field: chart[field] for field in ('issue', 'url', 'depth')}}],
                     **({'artworkUrl': row['artworkUrl']} if row.get('artworkUrl') else {})})
    if not rows:
        raise ValueError('no eligible Circle rows')
    source = {field: chart[field] for field in ('issue', 'periodBegin', 'timeKey', 'depth', 'url')}
    snapshot['sourceIssues'][KEY] = {**source, 'complete': True, 'observed': DEPTH, 'count': len(rows)}
    snapshot['charts'][KEY] = {'title': '韩语榜', 'kind': 'official', 'issue': chart['issue'], 'rows': rows}
    return {**source, 'captured': archive['captured'], 'count': len(rows),
            'covers': sum('artworkUrl' in row for row in rows), 'excluded': excluded}


def verify_release(snapshot):
    chart = snapshot['charts'][KEY]
    issue = snapshot['sourceIssues'][KEY]
    rows = chart['rows']
    end = date.fromisoformat(issue['issue'])
    begin = date.fromisoformat(issue['periodBegin'])
    age = date.fromisoformat(snapshot['week']) - end
    if (chart['kind'] != 'official' or issue['complete'] is not True or chart['issue'] != issue['issue']
            or end - begin != timedelta(days=6) or begin.weekday() != 6 or not timedelta() <= age <= timedelta(days=7)
            or issue['url'] != issue_url(issue['timeKey']) or issue['depth'] != DEPTH or issue['observed'] != DEPTH
            or not 1 <= len(rows) == issue['count'] <= DEPTH):
        raise ValueError('export requires the complete current Circle issue')
    source_ranks, source_ids, keys = [], set(), set()
    for position, row in enumerate(rows, 1):
        [entry] = row['evidence']
        key = row_identity(row)
        if (row['rank'] != position or key in keys or entry['sourceId'] in source_ids or
                entry['source'] != KEY or entry['family'] != 'circle' or
                row['id'] != digest('circle-digital', entry['sourceId']) or
                any(entry[field] != issue[field] for field in ('issue', 'url', 'depth'))):
            raise ValueError('invalid or repeated Circle row')
        source_ids.add(entry['sourceId'])
        source_ranks.append(entry['rank'])
        keys.add(key)
    if source_ranks != sorted(set(source_ranks)) or not 1 <= source_ranks[0] <= source_ranks[-1] <= DEPTH:
        raise ValueError('invalid Circle source order')

"""Source adapters. Every fetch retains the provider's rank and issue date."""
from __future__ import annotations
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from hashlib import sha256
from http.client import HTTPException
import json
import re
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen

from bs4 import BeautifulSoup


@dataclass(frozen=True)
class Source:
    label: str
    family: str
    adapter: str
    key: str | int
    categories: tuple[str, ...] = ()
    # Regional new releases are a separate cohort and never prove a catalog miss.
    eligible_days: int | None = None
    general_chart: bool = False


LANGUAGES = ('mandarin', 'cantonese', 'english', 'japanese')
QQ_LANGUAGES = {0: 'mandarin', 1: 'cantonese', 3: 'japanese', 5: 'english'}
SOURCES = {
    'qq-hot': Source('QQ 音乐热歌榜', 'tme', 'qq', 26, LANGUAGES, general_chart=True),
    'qq-mainland': Source('QQ 内地榜', 'tme', 'qq', 5, ('mandarin',), 90),
    'qq-hk': Source('QQ 香港地区榜', 'tme', 'qq', 59, ('mandarin', 'cantonese'), 180),
    'qq-tw': Source('QQ 台湾地区榜', 'tme', 'qq', 61, ('mandarin',), 90),
    'qq-western': Source('QQ 欧美榜', 'tme', 'qq', 3, ('english',), 30),
    'qq-japan': Source('QQ 日本榜', 'tme', 'qq', 17, ('japanese',), 180),
    'qq-anime': Source('QQ 动漫音乐榜', 'tme', 'qq', 72, ('acg',)),
    'qq-game': Source('QQ 游戏音乐榜', 'tme', 'qq', 73, ('acg',)),
    'joox-hk': Source('JOOX 本地热播榜', 'tme', 'qq', 126, ('mandarin', 'cantonese')),
    'netease-hot': Source('网易云音乐热歌榜', 'netease', 'netease', 3778678, LANGUAGES, general_chart=True),
    'netease-japanese': Source('网易云日语榜', 'netease', 'netease', 5059644681, ('japanese',)),
    'netease-western': Source('网易云欧美热歌榜', 'netease', 'netease', 2809513713, ('english',)),
    'netease-original': Source('网易云音乐原创榜', 'netease', 'netease', 2884035, ('original',)),
    'kugou-original': Source('酷狗音乐人原创榜', 'tme', 'kugou', 30972, ('original',)),
    'bili-original': Source('哔哩哔哩原创音乐榜', 'bilibili', 'bilibili', 2, ('original',)),
    'netease-acg': Source('网易云音乐 ACG 榜', 'netease', 'netease', 71385702, ('acg',)),
    'netease-vocaloid': Source('网易云音乐 VOCALOID 榜', 'netease', 'netease', 3001890046, ('acg',)),
    'apple-cn': Source('Apple Music 中国大陆', 'apple', 'apple', 'cn', LANGUAGES[:2], general_chart=True),
    'apple-hk': Source('Apple Music 香港', 'apple', 'apple', 'hk', LANGUAGES[:2], general_chart=True),
    'apple-tw': Source('Apple Music 台湾', 'apple', 'apple', 'tw', LANGUAGES[:2], general_chart=True),
    'apple-us': Source('Apple Music 美国', 'apple', 'apple', 'us', ('english',), general_chart=True),
    'apple-gb': Source('Apple Music 英国', 'apple', 'apple', 'gb', ('english',), general_chart=True),
    'apple-jp': Source('Apple Music 日本', 'apple', 'apple', 'jp', ('japanese',), general_chart=True),
    'japan-hot-100': Source('Billboard Japan Hot 100', 'japan-chart', 'japan', 'hot100', ('japanese',), general_chart=True),
    'japan-anime': Source('Billboard Japan Hot Animation', 'japan-chart', 'japan', 'anime', ('acg',)),
    'japan-vocaloid': Source('Billboard Japan VOCALOID TOP20', 'japan-chart', 'japan', 'niconico', ('acg',)),
    'uk-singles': Source('英国官方单曲榜', 'uk-chart', 'uk', 'singles-chart', ('english',), general_chart=True),
    'rthk-hk': Source('香港电台中文歌曲龙虎榜', 'rthk', 'rthk', 'chinesepopchart', LANGUAGES[:2]),
    'rthk-chinese': Source('全球华语流行歌曲榜', 'rthk', 'rthk', 'globalchinesepopchart', LANGUAGES[:2]),
    'billboard-hot-100': Source('Billboard Hot 100', 'billboard-us', 'billboard', 'hot-100'),
}
OFFICIAL = {'billboard-hot-100': 100}
OFFICIAL_URLS = {
    'billboard-hot-100': 'https://www.billboard.com/charts/hot-100/',
}


def open_url(url, *, referer=None):
    headers = {'User-Agent': 'Mozilla/5.0', 'Accept': '*/*'}
    if referer:
        headers['Referer'] = referer
    return urlopen(Request(url, headers=headers), timeout=20)


def read_url(url, *, referer=None):
    with open_url(url, referer=referer) as response:
        body = response.read(8_000_001)
    if len(body) > 8_000_000:
        raise ValueError('response exceeds size limit')
    return body


def get_json(url, *, referer=None):
    return json.loads(read_url(url, referer=referer))


ARTWORK_PATHS = {
    'circlechart.kr': r'/uploadDir/albumImg/thumb/(?:[0-9]{8}_)?[A-F0-9]{32}\.(?:jpg|png)',
    **{f'is{i}-ssl.mzstatic.com': r'/image/thumb/.+' for i in range(1, 6)},
    **{f'p{i}.music.126.net': r'/[A-Za-z0-9_-]+={0,2}/[0-9]+\.(?:jpg|jpeg|png|webp)' for i in range(1, 5)},
    'y.gtimg.cn': r'/music/photo_new/(?:T002R\d+x\d+M000[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)|T001R(?:150x150|300x300)M000[A-Za-z0-9]{14}\.jpg)',
    'imgessl.kugou.com': r'/stdmusic/[1-9][0-9]*/[0-9]{8}/[0-9]+\.(?:jpg|jpeg|png|webp)',
    'www.billboard-japan.com': r'/scale/rankinfo/\d+/[^/]+\.(?:jpg|jpeg|png|webp)',
    'charts-static.billboard.com': r'/img/[0-9]{4}/[0-9]{2}/[A-Za-z0-9.-]+-180x180\.jpg',
}


def artwork_url(value):
    """Keep only the recording image routes available to the plugin."""
    if not isinstance(value, str) or not value.isascii() or len(value) > 2048 or re.search(r'[\s\\#]|[\x00-\x1f\x7f]', value):
        return None
    value = value.replace('http://', 'https://', 1) if value.startswith('http://') else value
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    pattern = ARTWORK_PATHS.get(parsed.netloc)
    if (parsed.scheme == 'https' and pattern and re.fullmatch(pattern, parsed.path)
            and not re.search(r'(?:^|/)\.{1,2}(?:/|$)|%(?:2e|2f|5c|25)', parsed.path, re.I)):
        return value
    return None


def artwork_size(url):
    """Use the requested short side where available and a default for original assets."""
    parsed = urlsplit(url)
    if parsed.netloc == 'y.gtimg.cn':
        size = re.match(r'/music/photo_new/T002R([0-9]+)x([0-9]+)M000', parsed.path)
    elif parsed.netloc == 'imgessl.kugou.com':
        return int(parsed.path.split('/')[2])
    elif parsed.netloc.endswith('.music.126.net'):
        size = re.search(r'(?:^|&)param=([0-9]+)y([0-9]+)(?:&|$)', parsed.query)
        if not size:
            # The album API usually returns the unscaled original.
            return 300
    else:
        size = re.match(r'([0-9]+)x([0-9]+)', parsed.path.rsplit('/', 1)[-1])
    return min(map(int, size.groups())) if size else 100


def qq_artwork(item):
    album = item.get('album')
    album_mid = album.get('mid') if isinstance(album, dict) else None
    if isinstance(album_mid, str) and re.fullmatch(r'[A-Za-z0-9]+', album_mid):
        return f'https://y.gtimg.cn/music/photo_new/T002R300x300M000{album_mid}.jpg'
    return None


def qq_media_signature(item):
    # QQ reissues can get a new track ID and release date while keeping the
    # same encoded audio. Require multiple independent format sizes.
    media = item.get('file')
    if not isinstance(media, dict):
        return None
    sizes = [media.get(f'size_{codec}') or 0 for codec in ('48aac', '96aac', '192aac', 'flac')]
    if all(type(size) is int and size >= 0 for size in sizes) and sum(size > 0 for size in sizes) >= 3:
        return ':'.join(map(str, sizes))
    return None


def qq_request(module, method, params):
    return {'module': module, 'method': method, 'param': params}


def qq_musicu(request):
    url = 'https://u.y.qq.com/cgi-bin/musicu.fcg?' + urlencode({'data': json.dumps(request, separators=(',', ':'))})
    return get_json(url, referer='https://y.qq.com/')


def new_row(rank, identifier, title, artists, **extra):
    cover = artwork_url(extra.pop('artworkUrl', None))
    return dict(rank=int(rank), id=str(identifier), title=title, artists=artists,
                **({'artworkUrl': cover} if cover else {}), **extra)


def person(name, identifier=None):
    return {'name': name, **({'id': str(identifier)} if identifier else {})}


def qq_page(chart_id, offset, period):
    params = {'topid': chart_id, 'offset': offset, 'num': 100}
    if period:
        params['period'] = period
    result = qq_musicu({'req': qq_request('musicToplist.ToplistInfoServer', 'GetDetail', params)})['req']
    if result['code']:
        raise ValueError(f'QQ status {result["code"]}')
    return result['data']


def qq(spec, requested):
    first = qq_page(spec.key, 0, requested)
    chart = first['data']
    period = chart['period']
    if requested and period != requested:
        raise ValueError(f'expected {requested}, got {period}')
    depth = chart['totalNum']
    if type(depth) is not int or depth < 1:
        raise ValueError('QQ did not publish a usable chart size')
    revision = (period, chart['updateTime'], depth)
    rows = []
    for offset in range(0, depth, 100):
        page = qq_page(spec.key, offset, period) if offset else first
        info = page['data']
        if (info['period'], info['updateTime'], info['totalNum']) != revision:
            raise ValueError('QQ chart changed during pagination')
        songs = {entry['id']: entry for entry in page['songInfoList']}
        for row in info['song']:
            item = songs[row['songId']]
            language = item.get('language')
            rows.append(new_row(row['rank'], item['mid'], item['name'],
                                [person(x['name'], x.get('mid')) for x in item['singer']],
                                language=QQ_LANGUAGES.get(language, 'other' if language in {2, 4, 6, 7, 8, 9, 11, 12, 16, 18, 24, 25} else None),
                                duration=item.get('interval'), release=item.get('time_public'),
                                version=item.get('subtitle') or None, artworkUrl=qq_artwork(item),
                                **({'mediaSignature': signature} if (signature := qq_media_signature(item)) else {})))
    return {'rows': rows, 'depth': depth, 'depthConfirmed': True, 'issue': chart['updateTime'][:10], 'period': period,
            'url': f'https://y.qq.com/n/ryqq/toplist/{spec.key}',
            'description': chart.get('intro')}


def netease(spec, requested):
    if requested:
        raise ValueError('historical issues require archived snapshots')
    host = 'https://music.163.com'
    chart = get_json(f'{host}/api/v6/playlist/detail?id={spec.key}', referer=host)['playlist']
    ids = [x['id'] for x in chart['trackIds']]
    songs = {x['id']: x for x in chart['tracks']}
    missing = [{'id': track_id} for track_id in ids if track_id not in songs]
    for start in range(0, len(missing), 100):
        query = urlencode({'c': json.dumps(missing[start:start + 100], separators=(',', ':'))})
        response = get_json(f'{host}/api/v3/song/detail?{query}', referer=host)
        songs.update((song['id'], song) for song in response['songs'])
    def cover(item):
        album = item.get('al')
        return album.get('picUrl') if isinstance(album, dict) else None

    rows = [new_row(rank, item['id'], item['name'], [person(x['name'], x.get('id')) for x in item['ar']],
                    duration=item['dt'] / 1000,
                    version=' '.join(item.get('alia') or []) or None, artworkUrl=cover(item))
            for rank, track_id in enumerate(ids, 1) for item in [songs[track_id]]]
    expected = chart['trackCount']
    issue = datetime.fromtimestamp(chart['trackUpdateTime'] / 1000, timezone(timedelta(hours=8))).date().isoformat()
    return {'rows': rows, 'depth': expected, 'depthConfirmed': True, 'issue': issue,
            'url': f'{host}/discover/toplist?id={spec.key}', 'description': chart.get('description')}


def apple(spec, requested):
    if requested:
        raise ValueError('historical issues require archived snapshots')
    url = f'https://rss.marketingtools.apple.com/api/v2/{spec.key}/music/most-played/100/songs.json'
    feed = get_json(url)['feed']
    rows = [new_row(rank, x['id'], x['name'], [person(x['artistName'], x.get('artistId'))],
                    release=x.get('releaseDate'), tags=[t['name'] for t in x.get('genres', [])],
                    artworkUrl=x.get('artworkUrl100'))
            for rank, x in enumerate(feed['results'], 1)]
    return {'rows': rows, 'depth': 100, 'issue': parsedate_to_datetime(feed['updated']).date().isoformat(),
            'url': f'https://music.apple.com/{spec.key}/browse/top-charts', 'periodKind': 'snapshot'}


def bilibili(spec, requested):
    prefix = 'https://api.bilibili.com/x/copyright-music-publicity/toplist/'
    referer = 'https://music.bilibili.com/pc/rank'
    periods = get_json(prefix + f'all_period?list_type={spec.key}', referer=referer)['data']['list']
    tz = timezone(timedelta(hours=8))
    dated = sorted(((datetime.fromtimestamp(x['publish_time'], tz).date().isoformat(), x['ID'])
                    for year in periods.values() for x in year), reverse=True)
    issue, list_id = next((x for x in dated if not requested or x[0] == requested), (None, None))
    if not list_id:
        raise ValueError('requested Bilibili issue is unavailable')
    entries = get_json(prefix + f'music_list?list_id={list_id}', referer=referer)['data']['list']
    rows = [new_row(x['rank'], x['music_id'], x['music_title'], [person(x['singer'])])
            for x in sorted(entries, key=lambda x: x['rank'])]
    return {'rows': rows, 'depth': 100, 'issue': issue,
            'url': f'{referer}?list_id={list_id}'}


KUGOU_ORIGIN = 'https://www.kugou.com'
KUGOU_ARTWORK_ORIGIN = 'https://imgessl.kugou.com/'


def kugou_artwork_url(value):
    url = artwork_url(value)
    return url if url and url.startswith(KUGOU_ARTWORK_ORIGIN) else None


def fetch_kugou_artwork(eid):
    if not re.fullmatch(r'[A-Za-z0-9]{1,32}', eid):
        return None
    url = f'{KUGOU_ORIGIN}/mixsong/{eid}.html'
    try:
        soup = BeautifulSoup(read_url(url), 'html.parser')
        image = soup.select_one('.albumImg > img[src]')
        if image:
            return kugou_artwork_url(urljoin(url, image['src']))
    except (OSError, HTTPException, ValueError):
        return None
    return None


def enrich_kugou_artwork(rows):
    missing = []
    for row in rows:
        if cover := kugou_artwork_url(row.get('artworkUrl')):
            row['artworkUrl'] = cover
        else:
            row.pop('artworkUrl', None)
            missing.append(row)
    if missing:
        with ThreadPoolExecutor(max_workers=4) as pool:
            for row, cover in zip(missing, pool.map(fetch_kugou_artwork, (row['id'] for row in missing))):
                if cover:
                    row['artworkUrl'] = cover


def kugou(spec, requested):
    if requested:
        raise ValueError('historical issues require an archived Kugou snapshot')
    base = f'{KUGOU_ORIGIN}/yy/rank/home/'
    issue = None
    rows = []
    depth = 0
    page = 1
    while page <= 5 and (page == 1 or len(rows) < depth):
        html = read_url(f'{base}{page}-{spec.key}.html').decode('utf-8')
        soup = BeautifulSoup(html, 'html.parser')
        if text(soup, '.pc_temp_title h3') != spec.label:
            raise ValueError('unexpected Kugou chart')
        snapshot_date = re.search(r'\d{4}-\d{2}-\d{2}', text(soup, '.rank_update')).group()
        count = int(re.search(r"\btotal: '(\d+)'", html).group(1))
        if page > 1 and (snapshot_date != issue or count != depth):
            raise ValueError('Kugou chart changed during pagination')
        issue, depth = snapshot_date, count
        for item in soup.select('.pc_temp_songlist li[data-eid]'):
            song = item.select_one('.pc_temp_songname')
            song_credit = text(song, 'span').removeprefix('- ').strip()
            credit = [person(name.strip()) for name in song_credit.split('、') if name.strip()]
            title = ''.join(piece for piece in song.find_all(string=True, recursive=False)).strip()
            minutes, seconds = map(int, text(item, '.pc_temp_time').split(':'))
            rows.append(new_row(text(item, '.pc_temp_num'), item['data-eid'], title, credit,
                                duration=60 * minutes + seconds))
        page += 1
    enrich_kugou_artwork(rows)
    return {'rows': rows, 'issue': issue, 'depth': depth, 'url': f'{base}1-{spec.key}.html'}


def text(tag, selector):
    node = tag.select_one(selector)
    if not node:
        raise ValueError(f'missing HTML element {selector}')
    return node.get_text(' ', strip=True)


def parse_billboard(raw, requested=None):
    source = 'billboard-hot-100'
    soup = BeautifulSoup(raw, 'html.parser')
    calendar = soup.select_one('#chart-date-picker[data-chart-code="HSI"][data-date]')
    if calendar is None or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', calendar['data-date']):
        raise ValueError('missing Billboard Hot 100 issue date')
    issue = date.fromisoformat(calendar['data-date']).isoformat()
    if requested and requested != issue:
        raise ValueError(f'requested {requested}, got {issue}')

    depth = OFFICIAL[source]
    rows = []
    for item in soup.select('.o-chart-results-list-row'):
        rank = int(text(item, ':scope > li:first-child > .c-label'))
        title = text(item, 'h3.c-title')
        credit = text(item, 'h3.c-title + span.c-label')
        identifier = sha256(f'{title}\0{credit}'.encode()).hexdigest()[:24]
        image = item.select_one('img.c-lazy-image__img')
        cover = (image.get('data-lazy-src') or image.get('src')) if image else None

        previous_ranks = set()
        for label in item.select('span.c-span'):
            if label.get_text(strip=True) == 'LW':
                stat = label.find_next_sibling()
                value = stat.select_one('li > .c-label') if stat and stat.name == 'ul' else None
                if value:
                    previous_ranks.add(value.get_text(strip=True))
        extra = {}
        if len(previous_ranks) == 1:
            previous = previous_ranks.pop()
            if re.fullmatch(r'[0-9]{1,3}', previous) and 1 <= int(previous) <= depth:
                extra['delta'] = int(previous) - rank
        rows.append(new_row(rank, identifier, title, [person(credit)], artworkUrl=cover, **extra))

    data = {'rows': rows, 'depth': depth, 'issue': issue, 'url': f'{OFFICIAL_URLS[source]}{issue}/'}
    if not validate(source, data):
        raise ValueError(f'incomplete Billboard Hot 100 issue: {len(rows)} of {depth} rows')
    return data


def billboard(spec, requested):
    url = f'https://www.billboard.com/charts/{spec.key}/'
    if requested:
        url = f'{url}{date.fromisoformat(requested).isoformat()}/'
    return parse_billboard(read_url(url), requested)


def parse_japan(raw, spec, url):
    soup = BeautifulSoup(raw, 'html.parser')
    issue = date.fromisoformat(re.search(r'\d{4}/\d{2}/\d{2}', text(soup, '.date')).group().replace('/', '-'))
    rows = []
    for rank_cell in soup.select('td.rank_td'):
        row = rank_cell.parent
        title = text(row, '.musuc_title')
        credit = text(row, '.artist_name')
        track_link = row.select_one('td.name_td > a')
        artist_link = row.select_one('.artist_name a')
        rank = int(text(rank_cell, 'span:first-child'))
        link = track_link.get('href', '') if track_link else ''
        image = track_link.find('img') if track_link else None
        rank_art = image.get('src', '') if image else ''
        # Prefer the shared chart asset when purchase links differ by chart.
        # Keep title and artist in the key because artwork can cover several tracks.
        if re.fullmatch(r'/scale/rankinfo/\d+/[^/?]+', rank_art):
            link = rank_art
        identifier = sha256(f'{link}\0{title}\0{credit}'.encode()).hexdigest()[:24]
        cover = 'https://www.billboard-japan.com' + rank_art if rank_art.startswith('/') else rank_art
        rows.append(new_row(rank, identifier, title, [person(credit, artist_link.get('href') if artist_link else None)],
                            artworkUrl=cover))
    return {'rows': rows, 'depth': 100 if spec.key == 'hot100' else 20, 'issue': issue.isoformat(), 'url': url}


def enrich_japan_credits(rows):
    credit_lists = {}
    host = 'https://www.billboard-japan.com'
    for row in rows:
        credit = row['artists'][0]
        path = credit.get('id', '')
        if not re.fullmatch(r'/artists/list/\d+', path):
            continue
        if path not in credit_lists:
            try:
                soup = BeautifulSoup(read_url(host + path), 'html.parser')
                credit_lists[path] = [
                    person(link.get_text(' ', strip=True), link['href'])
                    for link in soup.select('.artist_list h2 > a[href^="/artists/detail/"]')
                    if re.fullmatch(r'/artists/detail/\d+', link['href']) and link.get_text(strip=True)
                ]
            except (OSError, ValueError):
                credit_lists[path] = []
        credits = credit_lists[path]
        if len({artist['id'] for artist in credits}) > 1:
            row['artists'] = credits
            row['creditEvidence'] = host + path
        else:
            row['unresolvedArtistCredit'] = True


def canonicalize_japan_artists(charts):
    """Resolve duplicate publisher profile links using the publisher's redirects."""
    by_name = defaultdict(lambda: defaultdict(list))
    for chart in charts:
        if SOURCES[chart['source']].adapter != 'japan' or 'rows' not in chart:
            continue
        for row in chart['rows']:
            for artist in row['artists']:
                path = artist.get('id', '')
                if re.fullmatch(r'/artists/detail/\d+', path):
                    by_name[artist['name']][path].append((chart, artist))
    for profiles in by_name.values():
        if len(profiles) < 2:
            continue
        for path, sightings in profiles.items():
            try:
                with open_url('https://www.billboard-japan.com' + path) as response:
                    url = urlsplit(response.geturl())
            except (OSError, ValueError):
                continue
            if (url.scheme != 'https' or url.netloc != 'www.billboard-japan.com'
                    or not re.fullmatch(r'/artists/detail/\d+', url.path) or url.path == path):
                continue
            for chart, artist in sightings:
                artist['id'] = url.path
                chart['identityRevision'] = 2


def parse_uk(raw, url, requested=None):
    soup = BeautifulSoup(raw, 'html.parser')
    heading = text(soup, 'main h1')
    if 'Official Singles Chart' not in heading:
        raise ValueError('page is not the UK Singles Chart')
    date_range = text(soup, 'main h1 + p')
    if not date_range:
        first = soup.select_one('link[rel=canonical]')
        match = re.search(r'/singles-chart/(\d{8})/', first['href'] if first else '')
        if match:
            date_range = datetime.strptime(match.group(1), '%Y%m%d').strftime('%d %B %Y')
    match = re.search(r'\d{1,2} [A-Za-z]+ \d{4}', date_range)
    if not match:
        raise ValueError('missing UK chart period')
    issue = datetime.strptime(match.group(), '%d %B %Y').date().isoformat()
    if requested and issue != requested:
        raise ValueError(f'expected {requested}, got {issue}')
    rows = []
    for row in soup.select('.chart-item'):
        title_link = row.select_one('a.chart-name')
        if not title_link:
            continue
        rank = int(re.search(r'\d+', text(row, '.position')).group())
        artist_link = row.select_one('a.chart-artist')
        rows.append(new_row(rank, title_link['href'], title_link.get_text(' ', strip=True),
                            [person(artist_link.get_text(' ', strip=True), artist_link['href'])]))
    date_matches = re.findall(r'\d{1,2} [A-Za-z]+ \d{4}', date_range)
    close = datetime.strptime(date_matches[-1], '%d %B %Y').date().isoformat()
    return {'rows': rows, 'depth': 100, 'issue': close, 'periodBegin': issue, 'url': url}


def rthk(spec, requested):
    if requested:
        raise ValueError('historical issues require archived snapshots')
    url = f'https://www.rthk.hk/radio/radio2/programme/{spec.key}'
    soup = BeautifulSoup(read_url(url), 'html.parser')
    chart = next((block for block in soup.select('.gistBlock') if block.select_one('h2 a')), None)
    if not chart:
        raise ValueError('missing RTHK chart')
    heading = chart.select_one('h2 a')
    period = re.fullmatch(r'(\d{1,2}/\d{1,2}/\d{4})\s*-\s*(\d{1,2}/\d{1,2}/\d{4})', heading.get_text(strip=True))
    if not period:
        raise ValueError('missing RTHK chart period')
    began, ended = (datetime.strptime(value, '%d/%m/%Y').date().isoformat() for value in period.groups())
    rows = []
    heading.extract()
    for line in chart.stripped_strings:
        entry = re.fullmatch(r'(\d+)\.\s+(.+?)\s*-\s+(.+)', line.replace('\u2060', ''))
        if not entry:
            continue
        rank, title, credit = entry.groups()
        names = [name.strip() for name in re.split(r'、|,\s+', credit)]
        identifier = sha256(f'{title}\0{credit}'.encode()).hexdigest()[:24]
        rows.append(new_row(rank, identifier, title.strip(), [person(name) for name in names]))
    return {'rows': rows, 'depth': 20 if spec.key == 'chinesepopchart' else 10,
            'issue': ended, 'periodBegin': began, 'url': heading['href']}


def webpage(spec, requested):
    if spec.adapter == 'japan':
        parameters = {'a': spec.key}
        if requested:
            # The date selector uses the chart-week Monday, while headings use release day.
            monday = date.fromisoformat(requested) + timedelta(days=5)
            parameters['year'], parameters['month'], parameters['day'] = monday.isoformat().split('-')
        url = 'https://www.billboard-japan.com/charts/detail?' + urlencode(parameters)
        data = parse_japan(read_url(url), spec, url)
        enrich_japan_credits(data['rows'])
        data['identityRevision'] = 1
    else:
        url = f'https://www.officialcharts.com/charts/{spec.key}/'
        if requested:
            url = urljoin(url, f'{requested.replace("-", "")}/7501/')
        data = parse_uk(read_url(url), url, requested)
    if requested and requested != data.get('periodBegin', data['issue']):
        raise ValueError(f'requested {requested}, got {data["issue"]}')
    return data


def validate(source, data):
    date.fromisoformat(data['issue'])
    depth = data['depth']
    if type(depth) is not int or depth < 1:
        raise ValueError('invalid published depth')
    ranks = [row['rank'] for row in data['rows']]
    ids = [row['id'] for row in data['rows']]
    if not ranks or ranks != sorted(set(ranks)) or ranks[0] < 1 or ranks[-1] > depth:
        raise ValueError('non-unique, out-of-order or out-of-range ranks')
    if len(set(ids)) != len(ids) or any(not identifier for identifier in ids):
        raise ValueError('missing or repeated source track IDs')
    if any(not row['title'] or not row['artists'] or any(not a['name'] for a in row['artists']) for row in data['rows']):
        raise ValueError('missing title or credited artist')
    if source in OFFICIAL and depth != OFFICIAL[source]:
        raise ValueError('unexpected official chart size')
    return ranks == list(range(1, depth + 1))


def fetch(source, requested=None):
    spec = SOURCES[source]
    captured = datetime.now(timezone.utc).isoformat()
    try:
        adapter = {'kugou': kugou, 'qq': qq, 'netease': netease, 'apple': apple,
                   'bilibili': bilibili, 'rthk': rthk, 'billboard': billboard}.get(spec.adapter, webpage)
        data = adapter(spec, requested)
        data['complete'] = validate(source, data)
        return {'source': source, 'captured': captured, **data}
    except (OSError, ValueError, AttributeError, KeyError, TypeError) as error:
        return {'source': source, 'captured': captured, 'requested': requested, 'error': str(error)}

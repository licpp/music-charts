"""Identity rules shared by feed generation and ranking evaluation."""
from collections import Counter, defaultdict
from functools import lru_cache
import gzip
from hashlib import sha256
import json
import re
import unicodedata

from opencc import OpenCC

from .sources import OFFICIAL, SOURCES


CONVERTER = OpenCC('t2s')
PUNCTUATION = str.maketrans({'’': "'", '‘': "'", '–': '-', '—': '-', '・': '·', ' ': ' '})
VERSION = re.compile(
    r'(?<![a-z])(?:live|remix|acoustic|instrumental|remaster(?:ed)?|sped up|slowed|demo|'
    r'radio edit|extended(?: mix| edit| version)?|cover version|original version|'
    r're[- ]?record(?:ed|ing)?|伴奏|现场(?:版)?|演唱会|重录(?:版)?|原版|'
    r'纯音乐版|翻唱版|粤语版|国语版)(?![a-z])', re.I)
ISRC = re.compile(r'[A-Z]{2}[A-Z0-9]{3}[0-9]{7}')
CREDIT_SEPARATOR = re.compile(r'\s+(?:&|×|x|and|with|feat\.?|ft\.?)\s+|,\s+|、', re.I)


@lru_cache(maxsize=32768)
def normalized(value):
    value = unicodedata.normalize('NFKC', value).translate(PUNCTUATION)
    return ' '.join(CONVERTER.convert(value).casefold().split())


def lexicon_key(value):
    return ''.join(char for char in normalized(value) if char.isalnum())


def load_artist_aliases(path):
    data = path.read_bytes()
    lexicon = json.loads(gzip.decompress(data) if data.startswith(b'\x1f\x8b') else data)
    if lexicon.get('schemaVersion') != 1 or not isinstance(lexicon.get('artists'), list):
        raise ValueError('expected a BiliMusic schema-v1 artist lexicon')
    keys = defaultdict(set)
    for alias, name in lexicon['aliases'].items():
        keys[normalized(alias)].add(name)
    for name in lexicon['artists']:
        key = lexicon_key(name)
        if key in keys:
            keys[key].add(name)
    return {key: sorted(names)[0] for key, names in keys.items()
            if len({normalized(name) for name in names}) == 1}


def load_artist_profiles(paths, aliases):
    """Read MusicBrainz artist profiles independently of the weekly chart cache."""
    names_by_alias = defaultdict(set)
    for path in paths:
        entries = json.loads(path.read_bytes())
        for artist in entries if isinstance(entries, list) else [entries]:
            primary = artist['name']
            canonical = aliases.get(normalized(primary), aliases.get(lexicon_key(primary), primary))
            names = {primary, *(item['name'] for item in artist.get('aliases', [])
                                if item.get('type') == 'Artist name')}
            han = {name for name in names if re.fullmatch(r'[\u3400-\u9fff]+', name)}
            western = {name for name in names if re.fullmatch(r'[A-Za-z]+(?: [A-Za-z]+)+', name)}
            # Some catalogs display a given name followed by the full Han-script name.
            bilingual = {f'{name.split()[0]} {native}' for name in western for native in han}
            for name in names | bilingual:
                names_by_alias[normalized(name)].add(canonical)
    combined = dict(aliases)
    for name, candidates in names_by_alias.items():
        old = combined.get(name, combined.get(lexicon_key(name)))
        if old:
            candidates.add(old)
        if len({normalized(candidate) for candidate in candidates}) == 1:
            combined[name] = old or min(candidates)
    return combined


def digest(kind, *parts):
    return f'{kind}-{sha256(chr(0).join(parts).encode()).hexdigest()[:24]}'


def recording_key(chart, row):
    adapter = SOURCES[chart['source']].adapter
    namespace = {'japan': 'bbjapan', 'bilibili': 'bili'}.get(adapter, adapter)
    return f'{namespace}:{row["id"]}'


def recording_isrc(row):
    code = re.sub(r'[-\s]', '', row.get('isrc') or '').upper()
    return code if ISRC.fullmatch(code) else None


def variants(row, pattern=VERSION, *, trailing=False):
    # Inspect title qualifiers as well as provider version/subtitle fields.
    title = normalized(row['title'])
    if trailing:
        edition_title = re.sub(r'\s*\([^()]*\)$', '', title)
    else:
        edition_title = title
    suffixes = re.findall(r'\(([^()]*)\)|\[([^\[\]]*)\]|【([^【】]*)】', title)
    fields = [normalized(row.get('version') or ''), *(x for parts in suffixes for x in parts),
              edition_title.rpartition(' - ')[2] if ' - ' in edition_title else '',
              trailing_title_marker(edition_title) if trailing else '']
    markers = set()
    for field in fields:
        kinds = pattern.findall(field)
        if not kinds:
            continue
        markers.update('remaster' if kind == 'remastered' else kind for kind in kinds)
        qualifier = re.sub(r'\b(?:at|in|version|mix|edit)\b|[()\[\]:_-]', ' ', pattern.sub(' ', field))
        if qualifier := ' '.join(qualifier.split()):
            markers.add(qualifier)
    return frozenset(markers)


ARTIST_VERSION = re.compile(
    VERSION.pattern + r'|(?<![a-z])(?:(?:anime|tv|single|album|short|clean|explicit) (?:edit|size|mix|version)|'
    r'(?:from )?the first take|(?:english|japanese|korean|chinese|mandarin|cantonese|french|spanish|'
    r'german|italian|portuguese|thai|indonesian) (?:version|ver\.?)|'
    r'\d{4} (?:remastering|ver\.?|version)|remastering|karaoke|explicit|clean)(?![a-z])|'
    r'(?:英语|英文|日语|日文|韩语|韩文|中文|普通话|法语|西班牙语|伴唱|电视|动画|剪辑|现场|演奏|消音)版'
    r'|(?:日本語|英語|韓国語|中国語)版|(?:TV|Anime)サイズ', re.I)
LANGUAGE_QUALIFIER = re.compile(
    r'\((english|japanese|korean|chinese|mandarin|cantonese|french|spanish|german|italian|'
    r'portuguese|thai|indonesian)\)', re.I)
TRAILING_VERSION = re.compile(r'(?:\s*[-–—]\s*|\s+)(' + ARTIST_VERSION.pattern + r')[- ]*$', re.I)


def trailing_title_marker(title):
    match = TRAILING_VERSION.search(title)
    return match[1] if match else ''


def artist_variants(row):
    # Providers may put a language marker at the end of an OST description.
    subtitle = normalized(row.get('version') or '')
    language = re.search(r'(?:英语|英文|日语|日文|韩语|韩文|中文|普通话|国语|粤语)版$', subtitle)
    if language and ('曲' in subtitle or 'ost' in subtitle):
        row = {**row, 'version': language[0]}
    title = normalized(row['title'])
    if LANGUAGE_QUALIFIER.search(title):
        row = {**row, 'title': LANGUAGE_QUALIFIER.sub(r'(\1 version)', title)}
    markers = variants(row, ARTIST_VERSION, trailing=True)
    aliases = {'from the first take': 'the first take', '英语版': 'english version',
               '英文版': 'english version', '日语版': 'japanese version', '日文版': 'japanese version',
               '韩语版': 'korean version', '韩文版': 'korean version',
               '国语版': 'mandarin version', '普通话版': 'mandarin version', '粤语版': 'cantonese version'}
    return frozenset(aliases.get(marker, marker) for marker in markers)


def credited_artists(chart, row, reviews):
    card = reviews.get('recordings', {}).get(recording_key(chart, row), {})
    return card.get('credits') or row['artists']


def has_resolved_credits(chart, row, reviews):
    return not row.get('unresolvedArtistCredit') or bool(
        reviews.get('recordings', {}).get(recording_key(chart, row), {}).get('credits'))


class ArtistIndex:
    def __init__(self, charts, reviews):
        self.reviews = reviews
        self.aliases = reviews.get('artistAliases', {})
        self.by_id = defaultdict(Counter)
        isrcs = defaultdict(set)
        for chart in charts.values():
            if chart['source'] in OFFICIAL:
                continue
            for row in chart['rows']:
                key = recording_key(chart, row)
                if code := recording_isrc(row):
                    isrcs[key].add(code)
                namespace = key.split(':', 1)[0]
                for artist in credited_artists(chart, row, reviews):
                    if artist.get('id'):
                        self.by_id[namespace, artist['id']][artist['name']] += 1
        self.recording_isrcs = {key: next(iter(codes)) for key, codes in isrcs.items() if len(codes) == 1}
        self.names = {identity: min(names, key=lambda name: (-names[name], normalized(name), name))
                      for identity, names in self.by_id.items()}
        identities = defaultdict(set)
        for (namespace, identifier), names in self.by_id.items():
            for name in names:
                identities[namespace, normalized(self.alias(name))].add(identifier)
        self.ambiguous = {name for (_, name), identifiers in identities.items() if len(identifiers) > 1}

    def alias(self, name):
        exact = normalized(name)
        return self.aliases.get(exact, self.aliases.get(lexicon_key(name), name))

    def credit(self, namespace, artist):
        source_id = artist.get('id')
        name = self.names.get((namespace, source_id), artist['name'])
        canonical = self.alias(name)
        key = normalized(canonical)
        reviewed = self.reviews.get('artists', {}).get(f'{namespace}:{source_id}')
        if reviewed:
            return {'name': reviewed.get('name', canonical), 'id': reviewed['id']}
        if key in self.ambiguous:
            return {'name': name, 'id': digest('artist', key, namespace, source_id or 'unverified')}
        return {'name': canonical, 'id': digest('artist', key)}

    def credits(self, chart, row):
        namespace = recording_key(chart, row).split(':', 1)[0]
        people = (self.credit(namespace, artist) for artist in credited_artists(chart, row, self.reviews))
        return list({person['id']: person for person in people}.values())

    def key(self, chart, row):
        credits = self.credits(chart, row)
        names = (normalized(artist['name']) for artist in credits)
        return normalized(row['title']), tuple(sorted(
            name if person['id'] == digest('artist', name) else person['id']
            for name, person in zip(names, credits)))


def matching_provider_credits(left, right, reviews):
    a = {normalized(credit['name']): credit.get('id') for credit in credited_artists(*left, reviews)}
    b = {normalized(credit['name']): credit.get('id') for credit in credited_artists(*right, reviews)}
    if a.keys() != b.keys():
        return False
    pairs = [(identifier, b[name]) for name, identifier in a.items() if identifier and b[name]]
    return bool(pairs) and all(one == two for one, two in pairs)


def cross_provider_duration_tolerance(one, two):
    return min(8.0, max(6.0, min(one, two) * 0.03))


def compatibility(left, right, artists):
    left_key, left_sights = left
    right_key, right_sights = right
    same_provider = left_key.split(':', 1)[0] == right_key.split(':', 1)[0]
    same_chart = bool({chart['source'] for chart, _ in left_sights} & {chart['source'] for chart, _ in right_sights})
    strength = 4
    for chart, row in left_sights:
        for other_chart, other in right_sights:
            if artists.key(chart, row) != artists.key(other_chart, other) or variants(row) != variants(other):
                return 0
            isrc, other_isrc = recording_isrc(row), recording_isrc(other)
            if isrc and other_isrc and isrc != other_isrc:
                return 0
            duration, other_duration = row.get('duration'), other.get('duration')
            measured = duration and other_duration
            max_delta = 3.0 if same_provider else (cross_provider_duration_tolerance(duration, other_duration) if measured else 3.0)
            if measured and abs(duration - other_duration) > max_delta:
                return 0
            same_release = (row.get('release') == other.get('release') and
                            re.fullmatch(r'(?!0000)\d{4}-\d{2}-\d{2}', row.get('release') or ''))
            exact_timing = measured and abs(duration - other_duration) <= 1
            matching_media = False
            if same_provider:
                if not matching_provider_credits((chart, row), (other_chart, other), artists.reviews) or not exact_timing:
                    return 0
                matching_media = (left_key.startswith('qq:') and bool(row.get('mediaSignature'))
                                  and row['mediaSignature'] == other.get('mediaSignature'))
                if not matching_media and (same_chart or not same_release):
                    return 0
            # Match same-provider audio aliases before considering weaker cross-platform neighbors.
            strength = min(strength, 4 if matching_media else 3 if same_release and exact_timing else 2 if measured else 1)
    return strength

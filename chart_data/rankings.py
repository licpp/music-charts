"""Build one auditable snapshot from provider observations and published issues."""
from collections import Counter, defaultdict
from datetime import date, timedelta
from itertools import groupby
import math

from .identity import (ArtistIndex, compatibility, digest, has_resolved_credits, normalized,
                       recording_isrc, recording_key)
from .sources import LANGUAGES, OFFICIAL, SOURCES, artwork_size, artwork_url, validate


TITLES = {
    'mandarin': '华语榜', 'cantonese': '粤语榜', 'english': '英语榜', 'japanese': '日语榜',
    'acg': 'ACG 榜', 'original': '原创榜', 'billboard-hot-100': 'Billboard', 'artists': '歌手榜',
}
ALL_CATEGORIES = tuple(TITLES)
COMPOSITES = (*LANGUAGES, 'acg', 'original')
APPLE_LANGUAGE_GENRES = {
    '国语流行': 'mandarin', '国语流行乐': 'mandarin', 'mandopop': 'mandarin',
    '粤语流行': 'cantonese', '广东歌/香港流行乐': 'cantonese', 'cantopop/hk-pop': 'cantonese',
}


def select_issues(snapshots, cutoff):
    """Use each source's latest complete issue in the publication cycle."""
    def priority(chart):
        return (chart['issue'], chart.get('depthConfirmed', False),
                chart['captured'], chart['depth'], chart.get('enriched', 0), chart.get('identityRevision', 0))

    chosen = {}
    for chart in snapshots:
        source = chart['source']
        if source not in SOURCES or 'error' in chart:
            continue
        issue = date.fromisoformat(chart['issue'])
        if not cutoff - timedelta(days=6) <= issue <= cutoff:
            continue
        if validate(source, chart) != chart['complete']:
            raise ValueError(f'completeness mismatch for {source}')
        if not chart['complete']:
            continue
        prior = chosen.get(source)
        if prior is None or priority(chart) > priority(prior):
            chosen[source] = chart
    return dict(sorted(chosen.items()))


def group_recordings(charts, reviews, artists=None, *, minimum_strength=1, identity_key=None, compare=None, anchor_compatible=None):
    """Cluster exact identifiers first, then use compatible recording metadata."""
    artists = artists if artists is not None else ArtistIndex(charts, reviews)
    identity_key = identity_key or artists.key
    compare = compare or (lambda left, right: compatibility(left, right, artists))
    by_provider = defaultdict(list)
    for chart in charts.values():
        if chart['source'] in OFFICIAL:
            continue
        for row in chart['rows']:
            by_provider[recording_key(chart, row)].append((chart, row))

    buckets = defaultdict(list)
    identities = defaultdict(list)
    cards = reviews.get('recordings', {})
    reviewed_isrcs = defaultdict(set)
    partitions = []
    for key, sights in sorted(by_provider.items()):
        isrcs = {code for _, row in sights if (code := recording_isrc(row))}
        if len(isrcs) > 1:
            editions = defaultdict(list)
            for chart, row in sights:
                editions[recording_isrc(row) or 'unverified'].append((chart, row))
            partitions.extend((f'{key}#{code}', edition, code if code in isrcs else None, None)
                              for code, edition in sorted(editions.items()))
            continue
        code = next(iter(isrcs), None)
        anchor = cards.get(key, {}).get('recording')
        if code and anchor:
            reviewed_isrcs[code].add(anchor)
        partitions.append((key, sights, code, anchor))
    for key, sights, code, anchor in partitions:
        if code:
            link = reviewed_isrcs[code]
            anchor = next(iter(link)) if len(link) == 1 else digest('isrc', code)
        identities[(anchor, '' if anchor else key)].append((key, sights))

    for (anchor, _), entries in identities.items():
        if anchor_compatible and anchor and not all(
                anchor_compatible(left, right) for i, left in enumerate(entries) for right in entries[:i]):
            # Conflicting catalog metadata must not be bridged by a shared review or code.
            entries_by_anchor = [(digest('edition', anchor, key), [(key, sights)]) for key, sights in entries]
        else:
            entries_by_anchor = [(anchor, entries)]
        for identifier, group in entries_by_anchor:
            choices = Counter(identity_key(chart, row) for _, sights in group for chart, row in sights)
            key = min(choices, key=lambda item: (-choices[item], item))
            buckets[key].append((identifier, group))

    records = {}
    collisions = []
    for (title, credits), clusters in sorted(buckets.items()):
        for strength in range(4, minimum_strength - 1, -1):
            clusters = merge_compatible(clusters, strength, compare)
        if len(clusters) > 1:
            collisions.append({'title': title, 'artists': credits,
                               'clusters': [[key for key, _ in entries] for _, entries in clusters]})
        for anchor, entries in clusters:
            identifier = anchor or digest('song', title, *credits,
                                          *([min(key for key, _ in entries)] if len(clusters) > 1 else []))
            records[identifier] = [sight for _, sights in entries for sight in sights]
    return records, collisions


def merge_compatible(clusters, strength, compare):
    # Ambiguous neighbors must not join two versions through a shared intermediate row.
    neighbors = [{i} for i in range(len(clusters))]
    for i, (anchor, entries) in enumerate(clusters):
        for j in range(i):
            other_anchor, others = clusters[j]
            if anchor and other_anchor:
                continue
            if all(compare(left, right) >= strength for left in entries for right in others):
                neighbors[i].add(j)
                neighbors[j].add(i)
    merged = []
    for i, adjacent in enumerate(neighbors):
        indices = sorted(adjacent) if all(neighbors[j] == adjacent for j in adjacent) else [i]
        if indices[0] != i:
            continue
        anchor = next((clusters[j][0] for j in indices if clusters[j][0]), None)
        merged.append((anchor, [entry for j in indices for entry in clusters[j][1]]))
    return merged


def sight_order(sight):
    chart, row = sight
    return row['rank'], chart['source'], row['id']


def sights_best(sights):
    return min(sights, key=sight_order)


def recording_artwork(sights):
    candidates = (
        (-artwork_size(cover), sight_order(sight), cover)
        for sight in sights if (cover := artwork_url(sight[1].get('artworkUrl')))
    )
    best = min(candidates, default=None)
    return best[2] if best else None


def record_attributes(sights, reviews):
    cards = reviews.get('recordings', {})
    curated = set()
    languages = set()
    catalog_languages = set()
    for chart, row in sights:
        card = cards.get(recording_key(chart, row), {})
        language = card.get('language') or row.get('language')
        if language:
            languages.add(language)
        if chart['source'].startswith('apple-') and row.get('genreHint'):
            if catalog_language := APPLE_LANGUAGE_GENRES.get(normalized(row['genreHint'])):
                catalog_languages.add(catalog_language)
        curated.update(set(SOURCES[chart['source']].categories) & {'acg', 'original'})
        curated.update(set(card.get('categories', ())) & {'acg', 'original'})
    # Exact-track locale-specific catalog genres are a fallback for direct language labels.
    languages = languages or catalog_languages
    # Conflicting language evidence is recorded for review.
    if len(languages) == 1:
        curated.update(languages & set(LANGUAGES))
        if 'cantonese' in languages:
            curated.add('mandarin')
    return curated, languages


def eligible_source(category, source, *, general=True):
    spec = SOURCES[source]
    return category in spec.categories or (
        general and category in {'acg', 'original'} and spec.general_chart
    )


def ranking_sightings(sights, category, *, general=True):
    """Count observed general-chart positions only after category eligibility is known."""
    return [(chart, row) for chart, row in sights
            if eligible_source(category, chart['source'], general=general)]


def evidence(chart, row):
    source = chart['source']
    return {'source': source, 'label': SOURCES[source].label, 'rank': row['rank'],
            'url': chart['url'], 'issue': chart['issue'], 'depth': chart['depth'],
            'sourceId': row['id'], 'family': SOURCES[source].family,
            **({'creditEvidence': row['creditEvidence']} if row.get('creditEvidence') else {})}


def points(rank, depth, method):
    if method == 'linear':
        return (depth + 1 - rank) / depth
    if method in ('rrf', 'rrf60'):
        k = 60 if method == 'rrf60' else 20
        return (k + 1) / (k + rank)
    # Remove the value at the chart cutoff, then scale the top observation to 1.
    # A lower eligible rank contributes positive evidence; missing contributes none.
    normalized = ((1 / (rank + 20)) - (1 / (depth + 21))) / ((1 / 21) - (1 / (depth + 21)))

    # Preserve #1 and the cutoff while giving independent mid-chart positions
    # more influence than the steep reciprocal curve.
    return normalized ** (2 / 3) if method == 'balanced' else normalized


def artist_score(songs):
    # One recording per artist across categories. Each contributor shares its
    # points. All positive observations count, with diminishing marginal weight.
    return discounted_heat(row['score'] / len(row['artists']) for row in songs)


def discounted_heat(scores, persistence=0.65):
    # Geometric position discount (RBP without its common scale factor).
    # Even an unlimited tail after position 3 supplies at most 0.65**3
    # of the total. Never renormalize by the number of observed songs.
    return math.fsum(value * persistence**i for i, value in enumerate(sorted(scores, reverse=True)))


def catalog_status(rec_id, source, chart, sights, catalog, cutoff):
    hit = next((row for observed_chart, row in sights if observed_chart['source'] == source), None)
    if hit:
        return {'state': 'ranked', 'rank': hit['rank']}
    if chart is None or not chart['complete']:
        return {'state': 'source_unavailable'}
    decision = catalog.get(rec_id, {}).get(source)
    if decision:
        try:
            age = (cutoff - date.fromisoformat(decision['checked'])).days
        except (KeyError, ValueError):
            age = -1
        if 0 <= age <= 7 and decision.get('evidence'):
            if decision.get('state') == 'restricted':
                return {'state': 'restricted', 'evidence': decision['evidence']}
            spec = SOURCES[source]
            complete_depth = spec.adapter not in {'qq', 'netease'} or chart.get('depthConfirmed')
            if decision.get('state') == 'available' and complete_depth and not spec.eligible_days:
                return {'state': 'outside_chart', 'limit': chart['depth'], 'evidence': decision['evidence']}
    return {'state': 'unresolved'}


def score_sights(sights, method):
    contributions = defaultdict(float)
    for chart, row in sights:
        spec = SOURCES[chart['source']]
        # Family may supply several storefronts or subcharts but never several votes.
        # We keep the strongest observed position in the eligible cohort.
        contributions[spec.family] = max(contributions[spec.family], points(row['rank'], chart['depth'], method))
    return sum(contributions.values())


def rank_key(row):
    return row.get('supplemental', False), -round(row['score'], 12), -row['support'], row['best']


def order(rows):
    ordered = []
    ranked = sorted(rows, key=lambda row: (*rank_key(row), row['id']))
    for _, group in groupby(ranked, key=rank_key):
        tied = list(group)
        first = len(ordered) + 1
        for index, row in enumerate(tied, first):
            ordered.append({**row, 'rank': index, **({'tiedRank': first} if len(tied) > 1 else {})})
    return ordered


def build_snapshot(snapshots, cutoff, reviews=None, method='balanced', previous=None):
    reviews = reviews or {}
    sources = select_issues(snapshots, cutoff)
    artists = ArtistIndex(sources, reviews)
    records, collisions = group_recordings(sources, reviews, artists)
    charts = {category: {'title': title, 'kind': 'official' if category in OFFICIAL else
                         'artists' if category == 'artists' else 'composite', 'rows': []}
              for category, title in TITLES.items()}
    genres = defaultdict(list)
    artist_songs = defaultdict(list)
    candidate_counts = Counter()
    unknown = []
    source_only = []
    missing = []
    rollups = []
    unresolved_credits = []
    supplemental_counts = Counter()
    for rec_id, sights in sorted(records.items()):
        associated, languages = record_attributes(sights, reviews)
        best = sights_best(sights)
        _, track = best
        # Prefer split credits, using the highest-ranked observation as the display fallback.
        credit_sights = [best, *(sight for sight in sights if sight != best)]
        resolved_sights = [(chart, row) for chart, row in credit_sights if has_resolved_credits(chart, row, reviews)]
        credits = max((artists.credits(chart, row) for chart, row in resolved_sights or credit_sights), key=len)
        if not resolved_sights:
            unresolved_credits.append({'id': rec_id, 'title': track['title'], 'observation': evidence(*credit_sights[0])})
        display = {'id': rec_id, 'title': track['title'], 'artists': credits}
        if cover := recording_artwork(sights):
            display['artworkUrl'] = cover
        for category in COMPOSITES:
            eligible = ranking_sightings(sights, category)
            if category not in associated:
                if eligible and category in LANGUAGES and (not languages or len(languages) > 1):
                    best_chart, best_row = sights_best(eligible)
                    unknown.append({'id': rec_id, 'title': track['title'], 'credits': credits,
                                    'category': category, 'languageEvidence': sorted(languages),
                                    'observation': evidence(best_chart, best_row)})
                continue
            supplemental = not eligible
            eligible = eligible or sights
            supplemental_counts[category] += supplemental
            candidate_counts[category] += 1
            observed = sorted((evidence(item, row) for item, row in eligible),
                              key=lambda item: (item['rank'], item['source']))
            best = observed[0]['rank']
            availability = []
            if not supplemental and best <= 20:
                viewed = {item['source'] for item in observed}
                for source in sorted(CATALOG_SOURCES):
                    if not eligible_source(category, source):
                        continue
                    if source in viewed:
                        continue
                    status = catalog_status(rec_id, source, sources.get(source), sights,
                                            reviews.get('catalog', {}), cutoff)
                    availability.append({'source': source, 'label': SOURCES[source].label, **status})
                    missing.append({'song': rec_id, 'title': track['title'], 'category': category,
                                    'best': best, **availability[-1]})
            genres[category].append({
                **display, 'score': score_sights(eligible, method),
                'support': len({item['family'] for item in observed}), 'best': best,
                'evidence': observed, 'availability': availability,
                **({'supplemental': True} if supplemental else {}),
            })
        relevant = [x for cat in sorted(associated) for x in genres[cat][-1:] if x['id'] == rec_id]
        if not relevant:
            # Preserve a verified source placement for discovery, without
            # guessing a language or granting composite/artist points.
            complete = [sight for sight in sights if sight[0]['complete']]
            if complete:
                chart, source_row = sights_best(complete)
                source_only.append({**display, 'rank': source_row['rank'],
                                    'sourceLabel': SOURCES[chart['source']].label})
            continue
        # A song eligible for several lists contributes only once to the artist.
        row = max(relevant, key=lambda item: (not item.get('supplemental'), item['score'], item['support']))
        if not resolved_sights:
            continue
        rollups.append(row)
        for artist in row['artists']:
            artist_songs[artist['id']].append(row)

    for category, candidates in genres.items():
        charts[category]['rows'] = order(candidates)

    artist_ranks = []
    for artist_id, songs in artist_songs.items():
        artist_songs[artist_id] = order(songs)
        first = artist_songs[artist_id][0]
        artist = next(item for item in first['artists'] if item['id'] == artist_id)
        score = artist_score(songs)
        artist_ranks.append({'id': artist_id, 'title': artist['name'], 'count': len(songs), 'leadTitle': first['title'],
                             'score': score, 'support': first['support'], 'best': first['best']})
    charts['artists']['rows'] = order(artist_ranks)

    for source, depth in OFFICIAL.items():
        chart = sources.get(source)
        if not chart or not chart['complete']:
            continue
        charts[source]['issue'] = chart['issue']
        charts[source]['rows'] = [
            {'id': digest(source, row['id']), 'rank': row['rank'], 'title': row['title'],
             'artists': [dict(credit, id=digest('official-credit', credit['name'])) for credit in row['artists']],
             'evidence': [evidence(chart, row)],
             **({'artworkUrl': row['artworkUrl']} if 'artworkUrl' in row else {}),
             **({'delta': row['delta']} if 'delta' in row else {})}
            for row in chart['rows']
        ]
        assert len(charts[source]['rows']) == depth

    if previous and date.fromisoformat(previous['week']) == cutoff - timedelta(days=7):
        prior_ids = {key: {row['id']: row.get('tiedRank', row['rank']) for row in value['rows']}
                     for key, value in previous['charts'].items() if key in charts and value['kind'] != 'official'}
        for key, prior in prior_ids.items():
            for row in charts[key]['rows']:
                if row['id'] in prior:
                    row['delta'] = prior[row['id']] - row.get('tiedRank', row['rank'])

    eligible_counts = {key: len(value['rows']) for key, value in charts.items()}
    for key in COMPOSITES:
        assert eligible_counts[key] == candidate_counts[key]
    assert len({item['id'] for item in rollups}) == len(rollups)
    assert {item['id'] for item in rollups} == {item['id'] for rows in artist_songs.values() for item in rows}
    return {
        'week': cutoff.isoformat(), 'preview': True, 'charts': charts,
        'artistSongs': dict(artist_songs), 'sourceOnly': source_only,
        'sourceIssues': {key: {'issue': chart['issue'], 'complete': chart['complete'],
                               'depth': chart['depth'], 'observed': len(chart['rows']),
                               'url': chart['url']}
                         for key, chart in sources.items()},
    }, {'counts': eligible_counts, 'supplementalCounts': dict(supplemental_counts),
        'recordings': len(records), 'identityCollisions': collisions,
        'unknown': unknown, 'missing': missing, 'ambiguousArtistNames': sorted(artists.ambiguous), 'unresolvedCredits': unresolved_credits}


CATALOG_SOURCES = {'qq-hot', 'netease-hot', 'apple-cn', 'apple-hk', 'apple-us', 'apple-gb', 'apple-jp'}

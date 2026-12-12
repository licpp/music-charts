"""Leave one source family out and compare on aligned archived issues."""
from argparse import ArgumentParser
from collections import defaultdict
from datetime import date
from itertools import combinations
import json
from math import log2
from pathlib import Path

from chart_data.identity import load_artist_aliases, load_artist_profiles
from chart_data.rankings import COMPOSITES, group_recordings, ranking_sightings, record_attributes, select_issues, score_sights
from chart_data.sources import SOURCES


def dcg(values):
    return sum(value / log2(index + 2) for index, value in enumerate(values))


def compare(predicted, ground):
    ground = list(dict.fromkeys(ground))
    known = set(predicted) & set(ground)
    actual20 = ground[:20]
    predicted20 = predicted[:20]
    predicted_rank = {key: rank for rank, key in enumerate(predicted)}
    ranked_overlap = [key for key in ground if key in known]
    pairs = list(combinations(ranked_overlap, 2))
    gain = {key: 1 / (index + 1) for index, key in enumerate(actual20)}
    good_pairs = sum(predicted_rank[a] < predicted_rank[b] for a, b in pairs)
    reachable_depth = min(20, len(known))
    predicted_shared = [key for key in predicted if key in known][:reachable_depth]
    actual_shared = ranked_overlap[:reachable_depth]
    return {'heldoutCandidates': len(ground), 'inputCandidates': len(predicted),
            'overlap': len(known), 'top20Hits': len(set(predicted20) & set(actual20)),
            'top20Denominator': len(actual20),
            'reachableTop20': sum(key in predicted_rank for key in actual20),
            'concordantPairs': good_pairs, 'pairs': len(pairs),
            'sharedTop20Hits': len(set(predicted_shared) & set(actual_shared)),
            'sharedTop20Denominator': reachable_depth,
            'ndcg20': round(dcg(gain.get(key, 0) for key in predicted20) / dcg(gain.values()), 6)}


def evaluate(charts, reviews, *, general=True):
    records, _ = group_recordings(charts, reviews)
    measurements = []
    for category in COMPOSITES:
        observations = {}
        available = defaultdict(set)
        for rec_id, sightings in records.items():
            labels, _ = record_attributes(sightings, reviews)
            if category not in labels:
                continue
            matching = [(chart, row) for chart, row in ranking_sightings(sightings, category, general=general)
                        if chart['complete']]
            if matching:
                observations[rec_id] = matching
                for chart, _ in matching:
                    available[SOURCES[chart['source']].family].add(chart['source'])
        for family in sorted(available):
            known_source = sorted(available[family])
            for source in known_source:
                out = sorted((row['rank'], rec_id) for rec_id, sightings in observations.items()
                             for chart, row in sightings if chart['source'] == source)
                ground = [rec_id for _, rec_id in out]
                if not ground:
                    continue
                training = {rec_id: source_sights for rec_id, sightings in observations.items()
                            if (source_sights := [(chart, row) for chart, row in sightings
                                                  if SOURCES[chart['source']].family != family])}
                methods = {}
                for method in ('balanced', 'cutoff', 'linear', 'rrf', 'rrf60'):
                    def key_for(key):
                        evidence = training[key]
                        families = {SOURCES[chart['source']].family for chart, _ in evidence}
                        best = min(row['rank'] for _, row in evidence)
                        return -round(score_sights(evidence, method), 12), -len(families), best, key

                    trained = sorted(training, key=key_for)
                    methods[method] = compare(trained, ground)
                measurements.append({'category': category, 'source': source, 'family': family, 'methods': methods})
    return measurements


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--week', required=True, nargs='+', type=date.fromisoformat)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--reviews', type=Path)
    parser.add_argument('--artist-lexicon', type=Path, help='BiliMusic schema-v1 JSON or JSON.gz')
    parser.add_argument('--artist-profiles', type=Path, action='append', default=[], help='MusicBrainz artist JSON')
    parser.add_argument('--specialist-only', action='store_true')
    parser.add_argument('archives', nargs='+', type=Path)
    args = parser.parse_args()
    all_data = [json.loads(line) for path in args.archives for line in path.read_text().splitlines() if line.strip()]
    reviews = json.loads(args.reviews.read_text()) if args.reviews else {}
    if args.artist_lexicon or args.artist_profiles:
        local_aliases = load_artist_aliases(args.artist_lexicon) if args.artist_lexicon else {}
        reviews['artistAliases'] = load_artist_profiles(args.artist_profiles, local_aliases)
    observations = {}
    for cutoff in args.week:
        measurements = evaluate(select_issues(all_data, cutoff), reviews, general=not args.specialist_only)
        observations[cutoff.isoformat()] = measurements
    args.output.write_text(json.dumps(observations, indent=2, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()

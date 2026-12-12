"""Replay artist discount curves on the same recordings and resolved credits."""
from argparse import ArgumentParser
from collections import defaultdict
from datetime import date
import json
from math import log2, sqrt
from pathlib import Path
from statistics import mean
import unicodedata

from chart_data.rankings import build_snapshot, discounted_heat, points
from scripts.evaluate import compare, dcg


def discounts():
    return {
        'peak': max,
        'sum': sum,
        'L2': lambda xs: sqrt(sum(x * x for x in xs)),
        'dcg': lambda xs: sum(v / log2(i + 2) for i, v in enumerate(sorted(xs, reverse=True))),
        **{f'p={p}': lambda xs, p=p: discounted_heat(xs, p)
           for p in (.5, .6, .65, 2 / 3, .7, .75, .8, .9, .95)},
        'three': lambda xs: sum(v / log2(i + 2) for i, v in enumerate(sorted(xs, reverse=True)[:3])),
        'sqrt': lambda xs: sum(v / sqrt(i + 1) for i, v in enumerate(sorted(xs, reverse=True))),
        **{f'bounded-{k}': lambda xs, k=k: sum(x * k * (k + 1) / ((k + i) * (k + i + 1)) for i, x in enumerate(sorted(xs, reverse=True)))
           for k in (1, 1.5, 2, 2.5, 3, 4, 6)},
    }


def compare_artists(snapshot):
    # Freeze identity and the representative evidence for each recording.
    # Hold out all storefronts and subcharts of one family together.
    observations = {}
    for artist, rows in snapshot['artistSongs'].items():
        songs = []
        for row in rows:
            scores = defaultdict(float)
            for item in row['evidence']:
                score = points(item['rank'], item['depth'], 'balanced') / len(row['artists'])
                family = item['family']
                scores[family] = max(scores[family], score)
            songs.append(scores)
        observations[artist] = songs
    curves = discounts()

    def ranking(held_out=None):
        train, reference = {}, {}
        for artist, songs in observations.items():
            other = [sum(v for family, v in song.items() if family != held_out) for song in songs]
            if max(other):
                train[artist] = other
            reserved = [song[held_out] for song in songs if held_out in song]
            if reserved:
                reference[artist] = reserved
        predicted = {key: sorted(train, key=lambda a: (-round(f(train[a]), 12), a))[:20] for key, f in curves.items()}
        return predicted, reference

    full, _ = ranking()
    metrics = defaultdict(list)
    for family in sorted({f for songs in observations.values() for song in songs for f in song}):
        predicted, reference = ranking(family)
        gains = {}
        for measure in (max, sum):
            labels = {artist: measure(xs) for artist, xs in reference.items()}
            ideal = dcg(sorted(labels.values(), reverse=True)[:20])
            gains[measure] = {key: dcg(labels.get(a, 0) for a in order) / ideal for key, order in predicted.items()}
        for key, order in predicted.items():
            metrics[key].append((gains[max][key], gains[sum][key], len(set(order) & set(full[key]))))
    return {name: [round(mean(column), 4) for column in zip(*rows)] for name, rows in metrics.items()}


def compare_weeks(folder):
    # YYYY-MM-DD-hot100.json and YYYY-MM-DD-artist.json, each a list of
    # [1-based rank, displayed credit]. Never match by partial artist names.

    def read(path):
        rows = json.loads(path.read_text())
        if [rank for rank, _ in rows] != list(range(1, 101)):
            raise ValueError(f'{path} is not a complete weekly chart')
        return [unicodedata.normalize('NFKC', name).strip().casefold() for _, name in rows]

    metrics = defaultdict(list)
    for path in sorted(folder.glob('*-hot100.json')):
        week = date.fromisoformat(path.name.removesuffix('-hot100.json'))
        reference = read(folder / f'{week}-artist.json')
        songs = defaultdict(list)
        for rank, name in enumerate(read(path), 1):
            songs[name].append(points(rank, 100, 'balanced'))
        for key, score in discounts().items():
            ordered = sorted(songs, key=lambda a: (-score(songs[a]), a))
            metrics[key].append(compare(ordered, reference))
    if not metrics:
        raise ValueError('No weekly pairs found')
    return metrics


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--week', type=date.fromisoformat, required=True)
    parser.add_argument('--reviews', type=Path, required=True)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--weekly-pairs', type=Path)
    args = parser.parse_args()
    frames = [json.loads(line) for line in args.archive.read_text().splitlines() if line.strip()]
    data, _ = build_snapshot(frames, args.week, json.loads(args.reviews.read_text()))
    print('curve    NDCG@20 peak / total / retained artists per top 20')
    for key, result in compare_artists(data).items():
        print(key.ljust(8), *result)

    if args.weekly_pairs:
        print('curve    mean NDCG@20 / top 20 hits / concordant pairs (first weeks, last four weeks)')
        for key, rows in compare_weeks(args.weekly_pairs).items():
            print(key.ljust(12), end=' ')
            for group in (rows[:-4], rows[-4:]):
                if group:
                    pairs = sum(r['pairs'] for r in group)
                    concordance = round(sum(r['concordantPairs'] for r in group) / pairs, 4) if pairs else 'n/a'
                    print(round(mean(r['ndcg20'] for r in group), 4), sum(r['top20Hits'] for r in group),
                          concordance, end='    ')
            print()

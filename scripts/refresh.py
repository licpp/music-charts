"""Publish only complete chart sets. Keep observations separate from the weekly feed key."""
import hashlib
import json
import re
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

from chart_data.circle import parse, attach
from chart_data.identity import load_artist_aliases, load_artist_profiles
from chart_data.rankings import build_snapshot, select_issues, COMPOSITES
from scripts.export_feed import export
from scripts.enrich_artwork import enrich
from scripts.generate import read, write, public_snapshot


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def refresh(work, target, lexicon, today):
    previous = read(target / 'latest-v3.json')
    frames = list(map(json.loads, (work / 'issues.jsonl').read_text().splitlines()))
    cache = work / 'cache/selected.jsonl'
    if cache.exists():
        frames.extend(map(json.loads, cache.read_text().splitlines()))
    selected = select_issues(frames, today)
    cache.parent.mkdir(exist_ok=True)
    cache.write_text(''.join(json.dumps(i) + '\n' for i in selected.values()))
    reviews = read(Path('reviews/reference-recordings.json'))
    reviews['artistAliases'] = load_artist_profiles([], load_artist_aliases(lexicon))
    write(work / 'reviews.json', reviews)
    snapshot, audit = build_snapshot(list(selected.values()), today, reviews)
    circle = read(work / 'circle.json')
    end = date.fromisoformat(parse(circle)['issue'])
    require(0 <= (today - end).days <= 13, 'stale Circle archive')
    # v2/v3 readers require a weekly anchor within seven days of the Korean issue.
    snapshot['week'] = min(today, end + timedelta(days=7)).isoformat()
    attach(snapshot, circle, read(Path('reviews/circle-recordings.json')))
    issues = snapshot['sourceIssues']
    require(snapshot['week'] >= previous['week'], 'week regression')
    for key, old in previous['sourceIssues'].items():
        if key in issues or key in ('korean', 'billboard-hot-100'):
            require(issues[key]['issue'] >= old['issue'], 'issue regression: ' + key)
    for key in (*COMPOSITES, 'artists', 'billboard-hot-100', 'korean'):
        rows = snapshot['charts'][key]['rows']
        require(len(rows) >= 50 and len(set(r['id'] for r in rows)) == len(rows), key + ': depth or duplicates')
        ranks = [r['rank'] for r in rows]
        require(ranks == sorted(ranks) and min(ranks) >= 1, key + ': order')
        if key in COMPOSITES:
            families = {e['family'] for r in rows if not r.get('supplemental')
                        for e in r['evidence'] if issues[e['source']]['complete']}
            require(len(families) >= 2, key + ': missing independent evidence')
    print(audit['counts'], 'identity review candidates:', len(audit['identityCollisions']))
    # A source may correct credits or ranks without changing its issue date.
    signature = {k: [v['issue'], [[r['rank'], r['id'], r['title'], r.get('artists')] for r in v['rows']]]
                 for k, v in selected.items()}
    signature['searchSchema'] = 3
    signature['portraitSchema'] = 1
    signature['circle'] = [end.isoformat(), [r['id'] for r in snapshot['charts']['korean']['rows']]]
    digest = hashlib.sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()
    marker = target / 'refresh.json'
    if marker.exists() and read(marker)['digest'] == digest:
        print('No changed issues or ranking order')
        return
    snapshot['preview'] = False
    snapshot['artworkRevision'] = previous.get('artworkRevision', 0) + 1
    enrich(snapshot, selected, reviews, {}, cache.parent, portraits_only=True)
    require(any(row.get('artworkUrl') for row in snapshot['charts']['artists']['rows'][:40]),
            'artist portraits unavailable, retaining the published feed')
    write(work / 'weekly.json', public_snapshot(snapshot))
    top = work / 'top.json'
    if not top.exists():
        subprocess.run([sys.executable, '-m', 'scripts.collect_artist_top', work / 'weekly.json',
                        cache, work / 'reviews.json', top, '--limit', '150', '--date', today.isoformat()], check=True)
    details = read(top)
    require(len(details) >= 100 and sum(len(d['sources']) >= 2 for d in details.values()) >= 40,
            'artist charts incomplete')
    # Keep ten days of immutable parts for devices with an older cached index.
    staging = work / 'generated'
    export(snapshot, staging, details)
    inventory = target / 'retention.json'
    seen = read(inventory) if inventory.exists() else {}
    # Never age out files already shipped with prior plugin seed indexes.
    # Only this job's own newly generated objects participate in retention.
    for path in staging.rglob('*.json'):
        name = path.relative_to(staging)
        if len(name.parts) > 1 and (str(name) in seen or not (target / name).exists()):
            seen[str(name)] = today.isoformat()
        (target / name).write_bytes(path.read_bytes())
    # Files in a published seed remain reachable even after the rolling
    # cache expires. Remove them from expiry tracking, including artist shards.
    seed = Path('src/generated/artist-index.json')
    pending = [seed]
    pinned = set()
    while pending:
        for file in re.findall(r'"([0-9a-f]{64}\.json)"', pending.pop().read_text()):
            if file in pinned:
                continue
            pinned.add(file)
            seen.pop('pages/' + file, None)
            pending.append(target / 'pages' / file)
    for name, stamp in list(seen.items()):
        if (today - date.fromisoformat(stamp)).days > 10:
            path = target / name
            require(path.parent in (target / 'parts', target / 'pages') and len(path.stem) == 64, 'invalid part')
            path.unlink(missing_ok=True)
            del seen[name]
    write(inventory, seen)
    write(marker, {'digest': digest, 'asOf': today.isoformat()})


if __name__ == '__main__':
    refresh(*map(Path, sys.argv[1:]), date.today())

"""Archive raw chart metadata locally. Supply source=issue for historical requests."""
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
import json

from chart_data.sources import SOURCES, canonicalize_japan_artists, fetch


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('output')
    parser.add_argument('sources', nargs='*')
    args = parser.parse_args()
    jobs = [tuple((value + '=').split('=')[:2]) for value in (args.sources or SOURCES)]
    for source, _ in jobs:
        if source not in SOURCES:
            parser.error(f'unknown source {source}')
    with open(args.output, 'x', encoding='utf-8') as output, ThreadPoolExecutor(max_workers=4) as pool:
        japan = []
        for result in pool.map(lambda job: fetch(job[0], job[1] or None), jobs):
            if SOURCES[result['source']].adapter == 'japan' and 'rows' in result:
                japan.append(result)
            else:
                output.write(json.dumps(result, ensure_ascii=False) + '\n')
                output.flush()
            if 'error' in result:
                print(result['source'], result['error'], flush=True)
            else:
                print(result['source'], result['issue'], len(result['rows']), '/', result['depth'], flush=True)
        canonicalize_japan_artists(japan)
        for result in japan:
            output.write(json.dumps(result, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()

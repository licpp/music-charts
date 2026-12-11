"""Archive the official Circle Digital weekly chart and its published date list."""
from argparse import ArgumentParser
from pathlib import Path

from chart_data.circle import collect
from scripts.generate import write


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--issue', help='Circle week key or period ending date (default: latest published)')
    args = parser.parse_args()
    if args.archive.exists():
        parser.error('choose a new path to preserve the existing archive')
    write(args.archive, collect(args.issue))


if __name__ == '__main__':
    main()

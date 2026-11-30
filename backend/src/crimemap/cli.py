"""Command line entry point: `crimemap load ...`."""

from __future__ import annotations

import argparse
import os
import sys
import time as time_module
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from pathlib import Path

from . import changes as changelog
from .arcgis import DEFAULT_LAYER_URL, ArcGISError, Layer, range_where, utc_literal
from .historical import LAYERS as HISTORICAL_LAYERS
from .historical import load_historical
from .records import ATLANTA, SANE_EARLIEST, normalize
from .site import build_site
from .store import Archive, write_source_snapshot

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DATA_DIR = REPO_ROOT / "data"
DATASET = "nibrs"

# Refuse to commit a refresh that loses this much of what is already archived;
# it far more likely means the source is broken than that crime fell.
SHRINK_LIMIT = 0.9

# APD republishes the whole layer roughly hourly, and for a minute or so it is
# empty or partly loaded. A fetch only counts if every response came from the
# same publication and the record count is unchanged after a pause; otherwise
# the fetch is repeated.
FETCH_ATTEMPTS = 6
RETRY_WAIT_SECONDS = 120
EXIT_SHRINK = 3
EXIT_UNSTABLE = 4


def local_midnight(d: date) -> datetime:
    return datetime.combine(d, time(0), tzinfo=ATLANTA)


def parse_date(text: str) -> date:
    try:
        return date.fromisoformat(text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD, got {text!r}") from exc


def _env_path(name: str) -> Path | None:
    value = os.environ.get(name)
    return Path(value) if value else None


def add_data_dir(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=_env_path("CRIMEMAP_DATA_DIR") or DEFAULT_DATA_DIR,
        help="the archive's data/ directory (default: $CRIMEMAP_DATA_DIR, else the repo's data/)",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="crimemap")
    sub = parser.add_subparsers(dest="command", required=True)
    load = sub.add_parser("load", help="refresh the archive from the APD open data layer")
    load.add_argument("--start", type=parse_date, help="first report date (Atlanta time)")
    load.add_argument("--end", type=parse_date, help="last report date, inclusive (default today)")
    load.add_argument(
        "--days",
        type=int,
        default=90,
        help="without --start, refresh this many days back (default 90)",
    )
    load.add_argument(
        "--all", action="store_true", help="re-fetch the entire layer and replace the archive"
    )
    load.add_argument(
        "--force",
        action="store_true",
        help="write even if the refresh would drop many archived records",
    )
    add_data_dir(load)
    load.add_argument("--layer-url", default=DEFAULT_LAYER_URL)
    load.add_argument(
        "--settle-seconds",
        type=int,
        default=90,
        help="pause before re-checking that the source did not change mid-fetch (default 90)",
    )
    load.add_argument(
        "--summary-file",
        type=Path,
        help="write a one-line description of the change (for commit messages)",
    )
    load.add_argument(
        "--step-summary",
        type=Path,
        default=_env_path("GITHUB_STEP_SUMMARY"),
        help="append a Markdown table of the change here (default: $GITHUB_STEP_SUMMARY)",
    )
    site = sub.add_parser("build-site", help="derive the web map's data files from the archive")
    add_data_dir(site)
    site.add_argument(
        "--out",
        type=Path,
        default=REPO_ROOT / "frontend" / "public" / "data",
        help="output directory (default frontend/public/data)",
    )
    historical = sub.add_parser(
        "load-historical",
        help="fetch APD's 1997-2020 layers into data/historical/ (one-off)",
    )
    add_data_dir(historical)
    return parser


LayerFactory = Callable[[str], Layer]


def main(
    argv: list[str] | None = None,
    *,
    make_layer: LayerFactory = Layer,
    now: datetime | None = None,
    sleep: Callable[[float], None] = time_module.sleep,
) -> int:
    """Run one command. The keyword arguments are the program's only ways to
    reach the network and the clock; tests replace them."""
    args = build_parser().parse_args(argv)
    if args.command == "build-site":
        manifest = build_site(args.data_dir, args.out)
        size = sum(p.stat().st_size for p in args.out.rglob("*") if p.is_file())
        print(
            f"Built site data for {manifest['count']} incidents through {manifest['through']} "
            f"({size / 1e6:.1f} MB in {args.out})"
        )
        return 0
    if args.command == "load-historical":
        layers = {name: make_layer(url) for name, url in HISTORICAL_LAYERS.items()}
        counts = load_historical(args.data_dir, layers)
        print(
            f"Loaded {counts['rows']} historical records into {counts['months']} files "
            f"({counts['duplicates']} duplicates dropped, {counts['unmapped']} without an offense)"
        )
        return 0
    return load(args, layer=make_layer(args.layer_url), now=now, sleep=sleep)


@dataclass(frozen=True)
class Window:
    """The report dates a run refreshes, and how to ask the source for them."""

    label: str
    start: datetime
    end: datetime
    # Extra query for records outside every date range (--all only).
    unusual: str | None
    # What to count when re-checking that the source held still.
    count_where: str


class UsageError(ValueError):
    pass


class FetchFailed(Exception):
    def __init__(self, exit_code: int):
        super().__init__(exit_code)
        self.exit_code = exit_code


def refresh_window(args: argparse.Namespace, now: datetime) -> Window:
    if args.all:
        if args.start or args.end:
            raise UsageError("--all cannot be combined with --start/--end")
        start, end = SANE_EARLIEST, now + timedelta(days=2)
        unusual = (
            f"ReportDate IS NULL OR ReportDate < {utc_literal(start)} "
            f"OR ReportDate >= {utc_literal(end)}"
        )
        return Window("all records", start, end, unusual, "1=1")
    end_day = args.end or now.date()
    start_day = args.start or (end_day - timedelta(days=args.days - 1))
    if start_day > end_day:
        raise UsageError("--start is after --end")
    start, end = local_midnight(start_day), local_midnight(end_day + timedelta(days=1))
    return Window(f"{start_day} .. {end_day}", start, end, None, range_where(start, end))


def fetch_stable(
    layer: Layer,
    window: Window,
    before: int,
    *,
    force: bool,
    settle_seconds: int,
    sleep: Callable[[float], None],
) -> list[dict]:
    """Fetch until one fetch is complete and consistent; raise FetchFailed if none is."""

    def fetch() -> list[dict]:
        raw = layer.query_range(window.start, window.end)
        if window.unusual:
            raw += layer.query_all(window.unusual)
        return raw

    raw: list[dict] = []
    failure = EXIT_UNSTABLE
    for attempt in range(1, FETCH_ATTEMPTS + 1):
        problem = None
        layer.versions.clear()
        try:
            raw = fetch()
            sleep(settle_seconds)
            recount = layer.count(window.count_where)
        except ArcGISError as exc:
            problem, failure = str(exc), EXIT_UNSTABLE
        else:
            if len(layer.versions) > 1:
                problem = "the layer was republished during the fetch"
                failure = EXIT_UNSTABLE
            elif recount != len(raw):
                problem = f"fetched {len(raw)} records but the source now reports {recount}"
                failure = EXIT_UNSTABLE
            elif before >= 200 and len(raw) < before * SHRINK_LIMIT and not force:
                problem = (
                    f"the source has {len(raw)} records where the archive has {before}; "
                    "it looks incomplete"
                )
                failure = EXIT_SHRINK
        if problem is None:
            return raw
        print(f"Attempt {attempt}/{FETCH_ATTEMPTS}: {problem}", file=sys.stderr)
        if attempt == FETCH_ATTEMPTS:
            if failure == EXIT_SHRINK:
                print(
                    f"Refusing to replace {before} archived records with {len(raw)}. "
                    "Re-run with --force if this drop is real.",
                    file=sys.stderr,
                )
            else:
                print("The source never settled; nothing was written.", file=sys.stderr)
            raise FetchFailed(failure)
        sleep(RETRY_WAIT_SECONDS)
    raise AssertionError("unreachable")


def load(
    args: argparse.Namespace,
    layer: Layer | None = None,
    now: datetime | None = None,
    sleep: Callable[[float], None] = time_module.sleep,
) -> int:
    now = now or datetime.now(ATLANTA)
    layer = layer or Layer(args.layer_url)
    dataset_dir = args.data_dir / DATASET
    archive = Archive.load(dataset_dir)
    try:
        window = refresh_window(args, now)
    except UsageError as exc:
        print(exc, file=sys.stderr)
        return 2
    if args.all:
        before = len(archive.all_rows())
    else:
        before = archive.rows_in_window(window.start, window.end)

    print(f"Fetching {window.label} from {layer.url}", file=sys.stderr)
    try:
        raw = fetch_stable(
            layer,
            window,
            before,
            force=args.force,
            settle_seconds=args.settle_seconds,
            sleep=sleep,
        )
    except FetchFailed as exc:
        return exc.exit_code

    field_types = layer.field_types
    fresh = [normalize(attrs, field_types) for attrs in raw]
    print(f"Fetched {len(fresh)} records (archive had {before} in that range)", file=sys.stderr)

    source_columns = [f["name"] for f in layer.fields if f["name"] != layer.oid_field]
    old_columns = list(archive.columns)
    archive.set_columns(source_columns)
    if args.all:
        replaced = archive.replace_all(fresh, now)
    else:
        replaced = archive.replace_window(fresh, window.start, window.end, now)
    # Before the archive is rewritten, keep every row APD removed or edited.
    # The log is written first: after a crash a re-run may log a row twice,
    # which is recoverable, but it can never lose one.
    shared_columns = [c for c in old_columns if c in source_columns]
    entries = changelog.diff_rows(replaced, fresh, shared_columns)
    logged = changelog.append_changes(args.data_dir / changelog.DATASET, entries, old_columns, now)
    changes = archive.save()
    write_source_snapshot(dataset_dir, layer.url, layer.fields)
    report(window.label, changes, entries, logged, args.summary_file, args.step_summary)
    return 0


def report(
    label: str,
    changes: dict[str, tuple[int, int]],
    entries: list[changelog.Entry],
    logged: int,
    summary_file: Path | None,
    step_summary: Path | None = None,
) -> None:
    """Describe a refresh on stdout, in the summary file, and in the Actions step summary."""
    added = sum(a for a, _ in changes.values())
    removed = sum(r for _, r in changes.values())
    summary = (
        f"Refresh NIBRS incidents, {label}: {len(changes)} files changed, +{added} -{removed} rows"
    )
    kinds = Counter(kind for kind, _, _ in entries)
    if logged:
        summary += f"; {logged} prior versions logged"
    print(summary)
    for kind, n in sorted(kinds.items()):
        print(f"  logged {kind}: {n}")
    for part, (a, r) in sorted(changes.items()):
        print(f"  {part}: +{a} -{r}")
    if summary_file:
        summary_file.write_text(summary + "\n", encoding="utf-8")
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as fh:
            fh.write(f"### {summary}\n\n| File | Added | Removed |\n|---|---|---|\n")
            for part, (a, r) in sorted(changes.items()):
                fh.write(f"| {part} | {a} | {r} |\n")
            if kinds:
                fh.write("\n| Logged to nibrs-changes | Rows |\n|---|---|\n")
                for kind, n in sorted(kinds.items()):
                    fh.write(f"| {kind} | {n} |\n")


if __name__ == "__main__":
    sys.exit(main())

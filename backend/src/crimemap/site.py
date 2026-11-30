"""Build the static data files the web map loads (`crimemap build-site`).

GitHub Pages can only serve files, so everything the browser needs is derived
here from the CSV archive:

    manifest.json        dictionaries, per-month row counts, coverage dates
    points-YYYY.bin      one compact, gzip-compressed table per year
    detail/YYYY-MM.json  per-month text fields, fetched when an incident is opened
    search.json          streets, addresses and intersections, for the map's search

Row N of a month is the same incident in the points table and the detail file.

Two datasets feed it: `nibrs/` (APD's live layer, 2021 on) and `historical/`
(APD's pre-NIBRS layers, 1997-2020). Historical records carry a report date
but no report time, so their report minute is "unknown"; their occurrence
times are known.
Nothing written here is committed; it is rebuilt from data/ on every deploy.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import struct
import sys
from array import array
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

from .hull import outlines
from .search_index import AddressIds, build_search_index, clean_address
from .store import read_csv

# 3: the report minute can be UNKNOWN_MINUTE (historical rows have no time).
FORMAT_VERSION = 3
MAGIC = b"CMAP"

# The live source's coverage starts in 2021; the few earlier report dates in
# `nibrs/` are stray records, not history, and would only blur the gap before
# it. Everything earlier on the map comes from `historical/`.
NIBRS_FIRST_YEAR = 2021
EPOCH = date(1997, 1, 1)

# Coordinates are stored as 16-bit steps across this box (about 0.85 m each).
# It comfortably contains the city and the airport; anything outside it is a
# geocoding error in the source and is published without a map position.
BBOX = {"west": -84.75, "south": 33.50, "east": -84.15, "north": 34.00}
COORD_STEPS = 65534
NO_COORD = 0xFFFF

# Colour groups on the map: NIBRS's own top-level classification.
GROUPS = ["Person", "Property", "Society"]
UNCLASSIFIED_GROUP = len(GROUPS)
UNCLASSIFIED_NAME = "Unclassified"

FLAG_FIREARM = 1
FLAG_FAMILY_VIOLENCE = 2
# UCR "Part I" (the FBI's traditional index crimes). It follows from the offense,
# but is stored per row so the browser can filter on it like any other flag.
FLAG_PART_ONE = 4
# Set on a row that belongs to the same report as the row before it: same
# incident number and report time. APD publishes one row per offense, and the
# archive's sort order keeps the rows of one report together, so a run of rows
# joined by this flag is one incident with all its offenses.
FLAG_SAME_INCIDENT = 8
UNKNOWN_U8 = 255
UNKNOWN_MINUTE = 0xFFFF

DATASETS = ("historical", "nibrs")


class Dictionary:
    """Assigns small integer ids to strings in first-seen order."""

    def __init__(self, first: str | None = None):
        self.ids: dict[str, int] = {}
        if first is not None:
            self.ids[first] = 0

    def id(self, value: str) -> int:
        try:
            return self.ids[value]
        except KeyError:
            self.ids[value] = len(self.ids)
            return self.ids[value]

    @property
    def values(self) -> list[str]:
        return list(self.ids)


def quantize(value: str, low: float, high: float) -> int | None:
    try:
        number = float(value)
    except ValueError:
        return None
    if not (low <= number <= high):
        return None
    return round((number - low) / (high - low) * COORD_STEPS)


def local_parts(iso: str) -> datetime | None:
    """Wall-clock time in Atlanta, as archived (the UTC offset is dropped)."""
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso).replace(tzinfo=None)
    except ValueError:
        return None


def title_case_code(value: str) -> str:
    """GROCERY_SUPERMARKET -> Grocery supermarket."""
    return value.replace("_", " ").strip().capitalize()


def source_label(row: dict[str, str]) -> str:
    """How APD recorded a historical offense: its crime type, or category and code."""
    if row.get("Source") == "2009-2020":
        code = row.get("SourceOffense", "")
        return (
            f"{row.get('SourceCategory', '')} ({code})" if code else row.get("SourceCategory", "")
        )
    return row.get("SourceOffense", "") or row.get("SourceCategory", "")


def encode_points(columns16: list[array], columns8: list[array], count: int) -> bytes:
    body = bytearray(MAGIC + struct.pack("<HHI", FORMAT_VERSION, 0, count))
    for col in columns16:
        if sys.byteorder != "little":
            col = array("H", col)
            col.byteswap()
        body += col.tobytes()
    for col in columns8:
        body += col.tobytes()
    return gzip.compress(bytes(body), compresslevel=9, mtime=0)


AREA_KINDS = ("nhood", "npu", "zone")
DETAIL_FIELDS = ("inc", "rep", "addr", "from", "to", "loc", "beat", "vic")

# area kind -> area id -> every position recorded in that area
AreaPositions = dict[str, dict[int, set[tuple[int, int]]]]


class Dictionaries:
    """The id tables the manifest publishes, filled in the order rows are read."""

    def __init__(self) -> None:
        self.offenses = Dictionary()
        self.offense_info: list[dict] = []
        self.areas = {kind: Dictionary("") for kind in AREA_KINDS}
        self.location_types = Dictionary("")

    def offense_id(self, row: dict[str, str]) -> int:
        name = row.get("NIBRS_Offense", "") or UNCLASSIFIED_NAME
        if name not in self.offenses.ids:
            against = row.get("Crime_Against", "")
            self.offense_info.append(
                {
                    "name": name,
                    "code": row.get("NibrsUcrCode", ""),
                    "bucket": row.get("NIBRS_Bucket", "") or name,
                    "part1": row.get("Part") == "Part I",
                    "group": GROUPS.index(against) if against in GROUPS else UNCLASSIFIED_GROUP,
                }
            )
        return self.offenses.id(name)

    def area_ids(self, row: dict[str, str]) -> dict[str, int]:
        return {
            "nhood": self.areas["nhood"].id(row.get("NhoodName", "")),
            "npu": self.areas["npu"].id(row.get("NPU", "")),
            "zone": self.areas["zone"].id(row.get("Zone", "")),
        }

    def check_widths(self) -> None:
        """Every id must fit the column the points file stores it in."""
        if (
            len(self.offenses.ids) > 255
            or max(len(self.areas[k].ids) for k in ("npu", "zone")) > 255
        ):
            raise SystemExit("a dictionary outgrew its 8-bit column; widen the format")
        if len(self.areas["nhood"].ids) > 65535:
            raise SystemExit("neighborhood dictionary outgrew its 16-bit column")


class YearTable:
    """One year's points file, as columns (in file order) filled a row at a time."""

    U16 = ("day", "minute", "x", "y", "nhood", "addr_lo")
    U8 = ("offense", "npu", "zone", "flags", "occ_hour", "occ_dow", "addr_hi")

    def __init__(self) -> None:
        self.columns = {name: array("H") for name in self.U16}
        self.columns.update({name: array("B") for name in self.U8})

    def __len__(self) -> int:
        return len(self.columns["day"])

    def append(self, **values: int) -> None:
        for name, value in values.items():
            self.columns[name].append(value)

    def encode(self) -> bytes:
        return encode_points(
            [self.columns[n] for n in self.U16], [self.columns[n] for n in self.U8], len(self)
        )


@dataclass
class Collected:
    """What the whole build gathers across months, beside the tables themselves."""

    # address -> (id, x, y) at its most recently reported position (for search)
    places: dict[str, tuple[int, int, int]] = field(default_factory=dict)
    # Per dataset, so that an area's outline follows its current incidents:
    # boundaries have moved since 1997, and historical positions only outline
    # areas (old neighborhood names, mostly) that nothing later uses.
    area_positions: dict[str, AreaPositions] = field(
        default_factory=lambda: {name: {kind: {} for kind in AREA_KINDS} for name in DATASETS}
    )
    # dataset -> [first, last] report date, ISO
    coverage: dict[str, list[str]] = field(default_factory=dict)
    unmapped: int = 0
    last_report: datetime | None = None

    def saw_report(self, dataset: str, reported: datetime) -> None:
        if self.last_report is None or reported > self.last_report:
            self.last_report = reported
        day = reported.date().isoformat()
        span = self.coverage.setdefault(dataset, [day, day])
        span[0] = min(span[0], day)
        span[1] = max(span[1], day)

    def outline_positions(self) -> AreaPositions:
        """Later datasets win: an area seen in nibrs/ is outlined from nibrs/ alone."""
        merged: AreaPositions = {kind: {} for kind in AREA_KINDS}
        for name in DATASETS:
            for kind, positions in self.area_positions[name].items():
                merged[kind].update(positions)
        return merged


def month_sources(data_dir: Path) -> dict[Path, str]:
    """Each archived month file to publish, in month order, with its dataset.

    The datasets cover different years, so sorting by file name interleaves nothing.
    """
    sources: dict[Path, str] = {}
    for name in DATASETS:
        for p in (data_dir / name).glob("[0-9][0-9][0-9][0-9]/*.csv"):
            year = int(p.parent.name)
            if name == "nibrs" and year < NIBRS_FIRST_YEAR:
                continue
            if year < EPOCH.year:
                continue
            sources[p] = name
    if not sources:
        raise SystemExit(f"no archived months found under {data_dir}")
    if len({p.stem for p in sources}) != len(sources):
        raise SystemExit("historical/ and nibrs/ both have a file for the same month")
    return {p: sources[p] for p in sorted(sources, key=lambda p: p.stem)}


def content_hash(data: bytes) -> str:
    """Cache key for one published file: changes exactly when its content does."""
    return hashlib.sha256(data).hexdigest()[:12]


def report_suffix(row: dict[str, str], incident: str) -> str:
    """Report numbers are "<incident>-<n>": n is 1 for the original report and counts
    up with each supplement. Only n is stored."""
    report_number = row.get("ReportNumber", "")
    prefix = incident + "-"
    return report_number[len(prefix) :] if report_number.startswith(prefix) else ""


def encode_month(
    rows: list[dict[str, str]],
    dataset: str,
    table: YearTable,
    dicts: Dictionaries,
    addresses: AddressIds,
    collected: Collected,
) -> tuple[dict[str, list], int]:
    """Append a month's rows to the year's table; return its detail columns and row count.

    Row N of the month is the same incident in the table and the detail columns.
    """
    historical = dataset == "historical"
    detail: dict[str, list] = {k: [] for k in DETAIL_FIELDS}
    if historical:
        detail["type"] = []  # APD's original crime type or code
    kept = 0
    previous_report = None
    for row in rows:
        reported = local_parts(row.get("ReportDate", ""))
        if reported is None:
            continue
        kept += 1
        collected.saw_report(dataset, reported)

        x = quantize(row.get("Longitude", ""), BBOX["west"], BBOX["east"])
        y = quantize(row.get("Latitude", ""), BBOX["south"], BBOX["north"])
        address = clean_address(row.get("StreetAddress", ""))
        address_id = addresses.id(address)
        if x is None or y is None:
            x = y = NO_COORD
            collected.unmapped += 1
        elif address_id:
            # Rows arrive oldest first, so the last position kept is the current one.
            collected.places[address] = (address_id, x, y)

        offense = dicts.offense_id(row)
        area_ids = dicts.area_ids(row)
        if x != NO_COORD:
            # Every position ever recorded in an area, to outline it (id 0 is "none").
            for kind, area_id in area_ids.items():
                if area_id:
                    positions = collected.area_positions[dataset][kind]
                    positions.setdefault(area_id, set()).add((x, y))

        incident = row.get("IncidentNumber", "")
        this_report = (row.get("ReportDate", ""), incident)
        flags = (
            (FLAG_FIREARM if row.get("FireArmInvolved") == "yes" else 0)
            | (FLAG_FAMILY_VIOLENCE if row.get("GAFamilyViolenceIndicator") == "YES" else 0)
            | (FLAG_PART_ONE if row.get("Part") == "Part I" else 0)
            | (FLAG_SAME_INCIDENT if incident and this_report == previous_report else 0)
        )
        previous_report = this_report

        # A bare date (historical rows whose time was not recorded) is
        # not midnight: leave it out of the time-of-week counts.
        occurred_text = row.get("OccurredFromDate", "")
        occurred = local_parts(occurred_text) if "T" in occurred_text else None

        table.append(
            day=(reported.date() - EPOCH).days,
            minute=UNKNOWN_MINUTE if historical else reported.hour * 60 + reported.minute,
            x=x,
            y=y,
            nhood=area_ids["nhood"],
            # 24 bits, split across a 16-bit and an 8-bit column.
            addr_lo=address_id & 0xFFFF,
            addr_hi=address_id >> 16,
            offense=offense,
            npu=area_ids["npu"],
            zone=area_ids["zone"],
            flags=flags,
            occ_hour=UNKNOWN_U8 if occurred is None else occurred.hour,
            occ_dow=UNKNOWN_U8 if occurred is None else (occurred.weekday() + 1) % 7,  # Sun = 0
        )

        detail["inc"].append(incident)
        detail["rep"].append(report_suffix(row, incident))
        detail["addr"].append(row.get("StreetAddress", ""))
        detail["from"].append(row.get("OccurredFromDate", "")[:16])
        detail["to"].append(row.get("OccurredToDate", "")[:16])
        detail["loc"].append(dicts.location_types.id(row.get("LocationType", "")))
        detail["beat"].append(row.get("BEAT", ""))
        detail["vic"].append(row.get("Vic_Count", ""))
        if historical:
            detail["type"].append(source_label(row))
    return detail, kept


def compact_json(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def build_site(data_dir: Path, out_dir: Path) -> dict:
    sources = month_sources(data_dir)
    month_files = list(sources)

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "detail").mkdir(exist_ok=True)
    for stale in [*out_dir.glob("points-*.bin"), *(out_dir / "detail").glob("*.json")]:
        stale.unlink()

    # Every row carries the id of its address, so the browser can gather the
    # incidents at an address exactly. Map positions cannot do that: APD has
    # re-geocoded addresses over time, so one address has several positions.
    addresses = AddressIds()

    dicts = Dictionaries()
    collected = Collected()
    years: dict[int, dict] = {}
    total = 0
    # Content hash over every file written: lets the browser cache them until they change.
    digest = hashlib.sha256()

    by_year: dict[int, list[Path]] = {}
    for path in month_files:
        by_year.setdefault(int(path.parent.name), []).append(path)

    for year, paths in by_year.items():
        table = YearTable()
        months = []
        for path in paths:
            detail, kept = encode_month(
                read_csv(path)[1], sources[path], table, dicts, addresses, collected
            )
            if kept == 0:
                continue
            text = compact_json(detail).encode("utf-8")
            (out_dir / "detail" / f"{path.stem}.json").write_bytes(text)
            digest.update(text)
            months.append({"month": path.stem, "count": kept, "hash": content_hash(text)})

        if len(table) == 0:
            continue
        dicts.check_widths()
        blob = table.encode()
        (out_dir / f"points-{year}.bin").write_bytes(blob)
        digest.update(blob)
        years[year] = {
            "year": year,
            "count": len(table),
            "hash": content_hash(blob),
            "months": months,
        }
        total += len(table)

    search_index = build_search_index(collected.places, addresses.counts)
    search_text = compact_json(search_index).encode("utf-8")
    (out_dir / "search.json").write_bytes(search_text)
    digest.update(search_text)

    manifest = build_manifest(
        dicts, collected, years, total, digest.hexdigest()[:12], content_hash(search_text)
    )
    (out_dir / "manifest.json").write_text(compact_json(manifest), encoding="utf-8")
    return manifest


def build_manifest(
    dicts: Dictionaries,
    collected: Collected,
    years: dict[int, dict],
    total: int,
    build: str,
    search_hash: str,
) -> dict:
    assert collected.last_report is not None
    outline_positions = collected.outline_positions()
    return {
        "version": FORMAT_VERSION,
        # Hash of everything; each file also has its own ("hash", "searchHash"),
        # which the browser uses as its cache key so unchanged files stay cached.
        "build": build,
        "searchHash": search_hash,
        "epoch": EPOCH.isoformat(),
        "through": collected.last_report.date().isoformat(),
        "count": total,
        "unmapped": collected.unmapped,
        "bbox": BBOX,
        "coordSteps": COORD_STEPS,
        "groups": [*GROUPS, UNCLASSIFIED_NAME],
        "offenses": dicts.offense_info,
        "nhoods": dicts.areas["nhood"].values,
        "npus": dicts.areas["npu"].values,
        "zones": dicts.areas["zone"].values,
        # Per area, an outline around every incident position recorded in it.
        "outlines": {
            kind: outlines(outline_positions[kind], len(dicts.areas[kind].values))
            for kind in AREA_KINDS
        },
        # Report-date spans each dataset covers; the days between them have no
        # data at all (not zero incidents).
        "coverage": [
            {"source": name, "from": collected.coverage[name][0], "to": collected.coverage[name][1]}
            for name in DATASETS
            if name in collected.coverage
        ],
        "locationTypes": [title_case_code(v) for v in dicts.location_types.values],
        "years": [years[y] for y in sorted(years)],
    }

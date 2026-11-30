"""The golden site: a small, fully deterministic build of the web map's data files.

It is the contract between the two halves of the project. `test_golden.py`
checks that the Python builder still writes exactly these bytes, and the
frontend's tests and end-to-end suite read them (from testdata/site/), so a
change to the file format shows up on both sides in the same commit.

The incidents are synthetic, made from a seeded generator, and shaped like the
real layer: several offenses per incident, firearm and family-violence flags,
an address re-geocoded over time, intersections, placeholder addresses, a
record with no position, and one with an impossible report date. The two
historical layers' fixtures add 1999 and 2016, so the data has coverage gaps.

Regenerate after an intended format change with:

    uv run python tests/golden.py
"""

from __future__ import annotations

import random
import shutil
import sys
import tempfile
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path

TESTS = Path(__file__).resolve().parent
if str(TESTS) not in sys.path:  # run as a script
    sys.path.insert(0, str(TESTS))

from support import NOW, FakeServer, fake_layer_for, fixture_meta, historical_layers, no_sleep  # noqa: E402

from crimemap.cli import build_parser, load  # noqa: E402
from crimemap.historical import load_historical  # noqa: E402
from crimemap.records import ATLANTA  # noqa: E402
from crimemap.site import build_site  # noqa: E402

GOLDEN_DIR = TESTS.parents[1] / "testdata" / "site"
SEED = 20261122
FIRST_DAY = date(2025, 1, 1)
# The last 120 days are busier, so the short presets have something to show.
BUSY_FROM = NOW.date() - timedelta(days=120)

# (code, offense, bucket, crime against, part, can involve a firearm, can be family violence)
OFFENSES = [
    ("90Z", "All Other Offenses", "All Other Offenses", "Society", "Part II", False, False),
    (
        "35A",
        "Drug/Narcotic Violations",
        "Drug/Narcotic Offenses",
        "Society",
        "Part II",
        False,
        False,
    ),
    ("13B", "Simple Assault", "Assault Offenses", "Person", "Part II", False, True),
    ("23H", "All Other Larceny", "All Other Larceny", "Property", "Part I", False, False),
    (
        "290",
        "Destruction/Damage/Vandalism of Property",
        "Damage to Property",
        "Property",
        "Part II",
        False,
        True,
    ),
    ("23F", "Theft From Motor Vehicle", "Theft From Auto", "Property", "Part I", False, False),
    ("23C", "Shoplifting", "Shoplifting", "Property", "Part I", False, False),
    ("13A", "Aggravated Assault", "Aggravated Assault", "Person", "Part I", True, True),
    ("240", "Motor Vehicle Theft", "Auto Theft", "Property", "Part I", False, False),
    ("220", "Burglary/Breaking & Entering", "Burglary", "Property", "Part I", False, False),
    ("520", "Weapon Law Violations", "Weapon Law Violations", "Society", "Part II", True, False),
    ("120", "Robbery", "Robbery", "Property", "Part I", True, False),
    ("09A", "Murder & Nonnegligent Manslaughter", "Homicide", "Person", "Part I", True, True),
]

# (street address, neighborhood, NPU, zone number, beat, longitude, latitude)
PLACES = [
    ("100 MARIETTA ST NW", "Downtown", "M", 5, "505", -84.3905, 33.7566),
    ("50 PEACHTREE ST NW", "Downtown", "M", 5, "505", -84.3893, 33.7548),
    ("1000 PEACHTREE ST NE", "Midtown", "E", 5, "506", -84.3838, 33.7811),
    ("1100 PEACHTREE ST NE", "Midtown", "E", 5, "506", -84.3836, 33.7839),
    ("950 W PEACHTREE ST NW", "Midtown", "E", 5, "506", -84.3878, 33.7795),
    ("10TH ST NE/PEACHTREE ST NE", "Midtown", "E", 5, "506", -84.3840, 33.7815),
    ("45 13TH ST NE", "Midtown", "E", 5, "506", -84.3852, 33.7864),
    ("650 PONCE DE LEON AVE NE", "Old Fourth Ward", "M", 6, "605", -84.3657, 33.7726),
    ("500 EDGEWOOD AVE SE", "Old Fourth Ward", "M", 6, "605", -84.3700, 33.7545),
    ("600 JOSEPH E LOWERY BLVD NW", "English Avenue", "L", 1, "104", -84.4140, 33.7700),
    ("2424 PIEDMONT RD NE", "Lindbergh/Morosgo", "B", 2, "210", -84.3667, 33.8235),
    ("500 MCDANIEL ST SW", "Mechanicsville", "V", 3, "301", -84.4010, 33.7370),
    ("N/A", "", "", 0, "", -84.3950, 33.7600),
]
# APD re-geocoded this address partway through: later incidents sit a little apart.
REGEOCODED = "1000 PEACHTREE ST NE"
REGEOCODED_FROM = date(2026, 6, 1)
REGEOCODED_AT = (-84.3842, 33.7808)

LOCATION_TYPES = [
    "RESIDENCE_HOME",
    "HIGHWAY_ROAD_ALLEY_STREET_SIDEWALK",
    "APARTMENT",
    "PARKING_DROP_LOT_GARAGE",
    "CONVENIENCE_STORE",
]


class Draw:
    """Seeded choices built only on random(), whose output is stable across Python versions."""

    def __init__(self, seed: int):
        self._rng = random.Random(seed)

    def chance(self, p: float) -> bool:
        return self._rng.random() < p

    def below(self, n: int) -> int:
        return min(int(self._rng.random() * n), n - 1)

    def pick(self, items):
        return items[self.below(len(items))]


def epoch_ms(dt: datetime) -> int:
    return int(dt.astimezone(UTC).timestamp() * 1000)


def watch(hour: int) -> str:
    return "Morning Watch" if hour < 7 else "Day Watch" if hour < 15 else "Evening Watch"


def incident_records(draw: Draw, day: date, seq: int, next_oid: int) -> list[dict]:
    """One incident's rows: one per offense, sharing the incident's place and times."""
    address, nhood, npu, zone, beat, lng, lat = draw.pick(PLACES)
    if address == REGEOCODED and day >= REGEOCODED_FROM:
        lng, lat = REGEOCODED_AT
    reported = datetime.combine(day, time(draw.below(24), draw.below(60)), tzinfo=ATLANTA)
    occurred_from = reported - timedelta(minutes=10 + draw.below(600))
    occurred_to = occurred_from + timedelta(minutes=draw.below(120))
    number = f"{day:%y}{day.timetuple().tm_yday:03d}{seq:04d}"
    first = draw.below(len(OFFENSES))
    codes = [first]
    if draw.chance(0.2):  # a second offense in the same incident
        codes.append((first + 1 + draw.below(len(OFFENSES) - 1)) % len(OFFENSES))
    family = draw.chance(0.25)
    rows = []
    for n, which in enumerate(codes, start=1):
        code, offense, bucket, against, part, armed, domestic = OFFENSES[which]
        rows.append(
            {
                "OBJECTID": next_oid + n,
                "ChargeId_First": None,
                "IncidentNumber": number,
                "ReportNumber": f"{number}-{n}",
                "FireArmInvolved": "yes" if armed and draw.chance(0.6) else "no",
                "ReportDate": epoch_ms(reported),
                "OccurredFromDate": epoch_ms(occurred_from),
                "OccurredToDate": epoch_ms(occurred_to),
                "Day_of_the_week": f"{occurred_from:%A}",
                "Day_Number": occurred_from.isoweekday() % 7 + 1,
                "Part": part,
                "Crime_Against": against,
                "NibrsUcrCode": code,
                "NIBRS_Offense": offense,
                "Vic_Count": 1 if against == "Person" else None,
                "StreetAddress": address,
                "LocationType": draw.pick(LOCATION_TYPES),
                "Longitude": lng,
                "Latitude": lat,
                "IsBiasMotivationInvolved": "false",
                "event_watch": watch(reported.hour),
                "Zone": f"Zone {zone}" if zone else "",
                "Zone_int": zone or None,
                "BEAT": beat,
                "BEAT_Text": beat,
                "DISTRICT": None,
                "NPU": npu,
                "NhoodName": nhood,
                "CriminalGangActivityInvolved": None,
                "GAFamilyViolenceIndicator": "YES" if family and domestic else "NO",
                "NIBRS_Bucket": bucket,
            }
        )
    return rows


def generate_records(seed: int = SEED) -> list[dict]:
    draw = Draw(seed)
    records: list[dict] = []
    day = FIRST_DAY
    while day <= NOW.date():
        busy = day >= BUSY_FROM
        incidents = (1 if busy else 0) + (draw.chance(0.6) if busy else draw.chance(0.45))
        for seq in range(incidents):
            records += incident_records(draw, day, seq, len(records) * 10)
        day += timedelta(days=1)
    unmapped = dict(records[-1], OBJECTID=9_000_001, IncidentNumber="269990001")
    unmapped.update(ReportNumber="269990001-1", StreetAddress="N/A", Longitude=None, Latitude=None)
    impossible = dict(records[0], OBJECTID=9_000_002, IncidentNumber="249990002")
    impossible.update(
        ReportNumber="249990002-1",
        ReportDate=epoch_ms(datetime(2124, 5, 1, 12, tzinfo=ATLANTA)),
    )
    return [*records, unmapped, impossible]


def build_golden(out_dir: Path) -> dict:
    """Run the real load and build pipeline over the synthetic layer into `out_dir`."""
    server = FakeServer(generate_records(), {**fixture_meta(), "maxRecordCount": 500})
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "data"
        args = build_parser().parse_args(["load", "--all", "--data-dir", str(data_dir)])
        code = load(args, layer=fake_layer_for(server), now=NOW, sleep=no_sleep)
        if code != 0:
            raise RuntimeError(f"loading the synthetic layer failed with exit code {code}")
        load_historical(data_dir, historical_layers())
        if out_dir.exists():
            shutil.rmtree(out_dir)
        return build_site(data_dir, out_dir)


def files(directory: Path) -> dict[str, bytes]:
    return {
        p.relative_to(directory).as_posix(): p.read_bytes()
        for p in sorted(directory.rglob("*"))
        if p.is_file()
    }


if __name__ == "__main__":
    manifest = build_golden(GOLDEN_DIR)
    print(f"Wrote {manifest['count']} incidents through {manifest['through']} to {GOLDEN_DIR}")

"""Test doubles and helpers shared by the test modules and the golden-site builder.

Everything here is deterministic: a fixed clock (NOW), a fake FeatureServer that
answers only the queries the loader really makes, and no real sleeping.
"""

from __future__ import annotations

import copy
import gzip
import json
import re
import struct
from array import array
from datetime import UTC, datetime
from pathlib import Path

from crimemap.arcgis import Layer
from crimemap.cli import build_parser, load
from crimemap.records import ATLANTA

FIXTURES = Path(__file__).parent / "fixtures"
NOW = datetime(2026, 11, 22, 17, 0, tzinfo=ATLANTA)
LAYER_URL = "https://example.invalid/FeatureServer/0"


def no_sleep(seconds: float) -> None:
    """Stands in for time.sleep: every wait in the code under test is injected."""


def fixture_records() -> list[dict]:
    return json.loads((FIXTURES / "records.json").read_text(encoding="utf-8"))


def fixture_meta() -> dict:
    return json.loads((FIXTURES / "layer.json").read_text(encoding="utf-8"))


TS = r"TIMESTAMP '([^']+)'"


def _utc_ms(literal: str) -> int:
    dt = datetime.strptime(literal, "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC)
    return int(dt.timestamp() * 1000)


def _matcher(where: str):
    if where == "1=1":
        return lambda r: True
    if m := re.fullmatch(rf"ReportDate >= {TS} AND ReportDate < {TS}", where):
        lo, hi = _utc_ms(m[1]), _utc_ms(m[2])
        return lambda r: r["ReportDate"] is not None and lo <= r["ReportDate"] < hi
    if m := re.fullmatch(rf"ReportDate IS NULL OR ReportDate < {TS} OR ReportDate >= {TS}", where):
        lo, hi = _utc_ms(m[1]), _utc_ms(m[2])
        return lambda r: r["ReportDate"] is None or r["ReportDate"] < lo or r["ReportDate"] >= hi
    raise AssertionError(f"fake server cannot parse where clause: {where}")


class FakeServer:
    """Imitates the FeatureServer endpoints the loader uses."""

    def __init__(self, records: list[dict], meta: dict):
        self.records = copy.deepcopy(records)
        self.meta = meta
        self.calls = 0
        self.on_page = None  # hook to simulate a republish mid-fetch
        self.on_call = None  # hook run before every request
        self.version = "v1"  # stands in for the Last-Modified header

    def __call__(self, url: str, params: dict[str, str]) -> dict:
        self.calls += 1
        if self.on_call:
            self.on_call(self)
        return {**self._respond(url, params), "_layer_version": self.version}

    def _respond(self, url: str, params: dict[str, str]) -> dict:
        if not url.endswith("/query"):
            return self.meta
        match = _matcher(params["where"])
        hits = sorted((r for r in self.records if match(r)), key=lambda r: r["OBJECTID"])
        if params.get("returnCountOnly") == "true":
            return {"count": len(hits)}
        if self.on_page:
            self.on_page(self, int(params["resultOffset"]))
            hits = sorted((r for r in self.records if match(r)), key=lambda r: r["OBJECTID"])
        off, n = int(params["resultOffset"]), int(params["resultRecordCount"])
        page = hits[off : off + n]
        return {
            "features": [{"attributes": copy.deepcopy(r)} for r in page],
            "exceededTransferLimit": off + n < len(hits),
        }


def fake_layer_for(server: FakeServer) -> Layer:
    return Layer(LAYER_URL, fetch=server, sleep=no_sleep)


def ms(text: str) -> int:
    return int(datetime.fromisoformat(text).astimezone(UTC).timestamp() * 1000)


def fake_layer(rows: list[dict], fields: list[str]) -> Layer:
    """A static layer answering the object-id range queries the loader makes."""
    for i, row in enumerate(rows, start=1):
        row.setdefault("ObjectId", i)

    def fetch(url: str, params: dict[str, str]) -> dict:
        if not url.endswith("/query"):
            return {
                "objectIdField": "ObjectId",
                "maxRecordCount": 2,
                "fields": [{"name": f, "type": "esriFieldTypeString"} for f in fields],
            }
        where = params["where"]
        if where == "1=1":
            hits = rows
        else:
            low, high = map(
                int, re.fullmatch(r"ObjectId > (\d+) AND ObjectId <= (\d+)", where).groups()
            )
            hits = [r for r in rows if low < r["ObjectId"] <= high]
        if params.get("returnCountOnly") == "true":
            return {"count": len(hits)}
        off, n = int(params["resultOffset"]), int(params["resultRecordCount"])
        return {
            "features": [{"attributes": dict(r)} for r in hits[off : off + n]],
            "exceededTransferLimit": off + n < len(hits),
        }

    return Layer(LAYER_URL, fetch=fetch, sleep=no_sleep)


def old_record(**fields) -> dict:
    base = {
        "Incident__": "990400571",
        "Offense_Description": "ROB-STREET-GUN",
        "UC2literal": "ROBBERY-PEDESTRIAN",
        "Report_date1": ms("1999-02-09T00:00:00-05:00"),
        "Date_From1": ms("1999-02-08T00:00:00-05:00"),
        "Time_From": ms("2023-01-07T20:00:00-05:00"),
        "Date_To1": ms("1999-02-09T00:00:00-05:00"),
        "Time_To": ms("2023-01-07T08:30:00-05:00"),
        "Address": "3636 HABERSHAM RD NW",
        "CJIS_beat": 202,
        "CJIS_zone": 2,
        "NPU": "A",
        "NHood": "Tuxedo Park",
        "Longitude": -84.384,
        "Latitude": 33.8528,
    }
    return {**base, **fields}


def new_record(**fields) -> dict:
    base = {
        "Report_Number": "160641209",
        "Report_Date": ms("2016-03-04T00:00:00+00:00"),  # this layer stores UTC midnight
        "Occur_Date": "3/3/2016",
        "Occur_Time": "18:00",
        "Possible_Date": "3/4/2016",
        "Possible_Time": "05:40",
        "Crime_Type": "ROBBERY",
        "NIBRS_Code": "1204",
        "Location": "207 13TH ST NE @CORNER STORE",
        "Apartment_Number": "NULL",
        "Beat": 503,
        "Zone": 5,
        "NPU": "E",
        "Neighborhood": "Midtown",
        "Longitude": -84.38053,
        "Latitude": 33.78518,
    }
    return {**base, **fields}


def historical_layers() -> dict[str, Layer]:
    old = [
        old_record(),
        old_record(),  # an exact repeat, dropped
        old_record(
            Incident__="990400572",
            Offense_Description="SHOPLIFTING",
            UC2literal="LARCENY-NON VEHICLE",
            Longitude=0,
            Latitude=0,
        ),
    ]
    new = [new_record(), new_record(Report_Number="160641210", Occur_Time="NULL")]
    return {
        "1997-2008": fake_layer(old, sorted(old[0])),
        "2009-2020": fake_layer(new, sorted(new[0])),
    }


def archive(tmp_path: Path, layer: Layer, now: datetime = NOW) -> Path:
    args = build_parser().parse_args(
        [
            "load",
            "--data-dir",
            str(tmp_path / "data"),
            "--start",
            "2026-09-01",
            "--end",
            "2026-11-22",
        ]
    )
    assert load(args, layer=layer, now=now, sleep=no_sleep) == 0
    return tmp_path / "data"


def read_points(path):
    raw = path.read_bytes()
    assert raw[:2] == b"\x1f\x8b"  # stored gzip-compressed
    body = gzip.decompress(raw)
    magic, version, _, count = struct.unpack_from("<4sHHI", body)
    assert (magic, version) == (b"CMAP", 3)
    assert len(body) == 12 + count * 19
    cols, offset = {}, 12
    for name in ("day", "minute", "x", "y", "nhood", "addr_lo"):
        col = array("H")
        col.frombytes(body[offset : offset + count * 2])
        cols[name], offset = list(col), offset + count * 2
    for name in ("offense", "npu", "zone", "flags", "occ_hour", "occ_dow", "addr_hi"):
        cols[name], offset = list(body[offset : offset + count]), offset + count
    cols["address"] = [
        lo | (hi << 16) for lo, hi in zip(cols["addr_lo"], cols["addr_hi"], strict=True)
    ]
    return count, cols

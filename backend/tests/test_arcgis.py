"""The HTTP client's retry policy and the Layer's paging, driven without a network or clock."""

from __future__ import annotations

import http.client
import io
import json
import urllib.error

import pytest
from support import NOW, FakeServer, fake_layer_for, fixture_meta

from crimemap import arcgis
from crimemap.arcgis import VERSION_KEY, ArcGISError, Layer, http_get_json, range_where

VERSION = "Sun, 22 Nov 2026 23:19:05 GMT"


class Response:
    """Just enough of http.client.HTTPResponse for http_get_json."""

    def __init__(self, body: bytes, last_modified: str | None = VERSION):
        self._body = io.BytesIO(body)
        self.headers = {"Last-Modified": last_modified} if last_modified else {}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, *args):
        return self._body.read(*args)


class Script:
    """A urlopen that plays back a list of outcomes: a Response, or an exception to raise."""

    def __init__(self, *outcomes):
        self.outcomes = list(outcomes)
        self.requests = []

    def __call__(self, request, timeout):
        self.requests.append((request, timeout))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


def http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://example.invalid/q", code, "error", {}, None)


def ok(payload: dict | None = None, **kwargs) -> Response:
    return Response(json.dumps(payload or {"count": 7}).encode(), **kwargs)


def get(script: Script, sleeps: list[float], **kwargs) -> dict:
    return http_get_json(
        "https://example.invalid/q",
        {"where": "1=1"},
        urlopen=script,
        sleep=sleeps.append,
        **kwargs,
    )


def test_request_asks_for_json_and_identifies_itself():
    script, sleeps = Script(ok()), []
    assert get(script, sleeps) == {"count": 7, VERSION_KEY: VERSION}
    ((request, timeout),) = script.requests
    assert request.full_url == "https://example.invalid/q?where=1%3D1&f=json"
    assert request.get_header("User-agent") == arcgis.USER_AGENT
    assert timeout == 90
    assert sleeps == []


def test_missing_last_modified_adds_no_version():
    assert get(Script(ok(last_modified=None)), []) == {"count": 7}


@pytest.mark.parametrize(
    "failure",
    [
        ConnectionResetError("reset mid-body"),
        http.client.IncompleteRead(b""),
        TimeoutError("timed out"),
        http_error(500),
        http_error(503),
        http_error(429),
    ],
    ids=["reset", "incomplete-read", "timeout", "500", "503", "429"],
)
def test_transient_failures_are_retried(failure):
    script, sleeps = Script(failure, ok()), []
    assert get(script, sleeps)["count"] == 7
    assert len(script.requests) == 2
    assert sleeps == [2.0]


def test_errors_reported_in_a_200_body_are_retried():
    # ArcGIS reports overload as HTTP 200 with an "error" member.
    script = Script(ok({"error": {"code": 503, "message": "busy"}}), ok())
    assert get(script, [])["count"] == 7


def test_truncated_json_is_retried():
    script = Script(Response(b'{"count": '), ok())
    assert get(script, [])["count"] == 7


@pytest.mark.parametrize("code", [400, 403, 404])
def test_client_errors_are_not_retried(code):
    script, sleeps = Script(http_error(code)), []
    with pytest.raises(urllib.error.HTTPError) as caught:
        get(script, sleeps)
    assert caught.value.code == code
    assert len(script.requests) == 1
    assert sleeps == []


def test_backoff_doubles_and_gives_up_after_the_last_attempt():
    failures = [ConnectionResetError(f"#{i}") for i in range(4)]
    script, sleeps = Script(*failures), []
    with pytest.raises(ConnectionResetError, match="#3"):
        get(script, sleeps, attempts=4)
    assert sleeps == [2.0, 4.0, 8.0]


def test_persistent_arcgis_errors_surface_as_arcgis_error():
    bodies = [ok({"error": {"code": 500}}) for _ in range(3)]
    with pytest.raises(ArcGISError, match="ArcGIS error"):
        get(Script(*bodies), [], attempts=3)


def test_layer_reads_its_settings_from_metadata(layer):
    meta = fixture_meta()
    assert layer.page_size == int(meta["maxRecordCount"])
    assert layer.oid_field == meta["objectIdField"]
    assert layer.field_types["IncidentNumber"] == "esriFieldTypeString"


def test_layer_defaults_when_metadata_is_sparse():
    layer = Layer("https://example.invalid/FeatureServer/0/", fetch=lambda url, params: {})
    assert layer.url == "https://example.invalid/FeatureServer/0"
    assert layer.page_size == 1000
    assert layer.oid_field == "OBJECTID"


def test_metadata_is_fetched_once(layer, server):
    assert layer.fields == layer.fields == layer.metadata["fields"]
    assert server.calls == 1


def test_layer_records_every_version_it_saw(layer, server):
    layer.count("1=1")
    server.version = "v2"
    layer.count("1=1")
    assert layer.versions == {"v1", "v2"}


def test_paging_follows_exceeded_transfer_limit(records):
    meta = {**fixture_meta(), "maxRecordCount": 3}
    server = FakeServer(records, meta)
    got = fake_layer_for(server).query_all("1=1")
    assert sorted(r["OBJECTID"] for r in got) == sorted(r["OBJECTID"] for r in records)
    # metadata, count, ceil(n / 3) pages, count again
    assert server.calls == 1 + 1 + -(-len(records) // 3) + 1


def test_empty_result_skips_paging(layer, server):
    server.records.clear()
    assert layer.query_range(NOW, NOW) == []


def test_query_all_gives_up_when_the_layer_never_holds_still(server):
    sleeps: list[float] = []
    layer = Layer("https://example.invalid/FeatureServer/0", fetch=server, sleep=sleeps.append)

    def grow(srv, offset):
        srv.records.append(dict(srv.records[0], OBJECTID=10_000 + len(srv.records)))

    server.on_page = grow
    with pytest.raises(ArcGISError, match="consistent"):
        layer.query_all("1=1", attempts=3)
    assert sleeps == [5, 10, 15]


def test_range_where_uses_utc_literals():
    start = NOW.replace(hour=0)  # midnight in Atlanta is 05:00 UTC in November
    assert range_where(start, NOW) == (
        "ReportDate >= TIMESTAMP '2026-11-22 05:00:00' "
        "AND ReportDate < TIMESTAMP '2026-11-22 22:00:00'"
    )

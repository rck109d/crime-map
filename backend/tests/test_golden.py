"""The committed golden site (testdata/site/) is exactly what the builder writes today.

The frontend's contract tests and end-to-end suite read those files, so if
this fails after an intended format change, regenerate them with
`uv run python tests/golden.py` and commit the result alongside the change.
"""

from __future__ import annotations

import gzip
import json

from golden import GOLDEN_DIR, build_golden, files, generate_records

REGENERATE = "regenerate with `uv run python tests/golden.py` (from backend/)"


def test_generator_is_deterministic():
    assert generate_records() == generate_records()
    assert generate_records(1) != generate_records(2)


def comparable(name: str, data: bytes) -> object:
    """A file's content, minus what only the zlib build decides.

    Compressed bytes can differ between zlib implementations (CPython builds
    ship zlib or zlib-ng) while decompressing to the same table, and the
    manifest's build id and per-year hashes are taken over those bytes. The
    format contract is the decompressed table, so that is what is compared.
    """
    if name.endswith(".bin"):
        return gzip.decompress(data)
    if name == "manifest.json":
        manifest = json.loads(data)
        del manifest["build"]
        for year in manifest["years"]:
            del year["hash"]
        return manifest
    return data


def test_golden_site_is_current(tmp_path):
    assert GOLDEN_DIR.is_dir(), f"{GOLDEN_DIR} is missing; {REGENERATE}"
    build_golden(tmp_path / "site")
    built = files(tmp_path / "site")
    committed = files(GOLDEN_DIR)
    assert sorted(built) == sorted(committed), f"golden file list differs; {REGENERATE}"
    stale = [n for n in built if comparable(n, built[n]) != comparable(n, committed[n])]
    assert not stale, f"golden files differ: {stale}; {REGENERATE}"


def test_comparison_still_catches_a_changed_table(tmp_path):
    build_golden(tmp_path / "site")
    path = tmp_path / "site" / "points-2026.bin"
    body = bytearray(gzip.decompress(path.read_bytes()))
    body[-1] ^= 1
    changed = gzip.compress(bytes(body), mtime=0)
    assert comparable(path.name, changed) != comparable(path.name, path.read_bytes())


def test_golden_site_exercises_the_awkward_cases():
    manifest = json.loads((GOLDEN_DIR / "manifest.json").read_text(encoding="utf-8"))
    assert [y["year"] for y in manifest["years"]] == [1999, 2016, 2025, 2026]
    assert manifest["unmapped"] >= 1
    assert manifest["through"] == "2026-11-22"
    assert len(manifest["coverage"]) == 2  # historical and nibrs: a gap between
    assert manifest["count"] > 500

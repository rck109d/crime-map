"""The `crimemap` command as a whole: argument handling, dispatch, and reporting."""

from __future__ import annotations

import json

import pytest
from support import NOW, historical_layers, no_sleep

from crimemap import cli
from crimemap.historical import LAYERS as HISTORICAL_URLS

WINDOW = ["--start", "2026-09-01", "--end", "2026-11-22"]


@pytest.fixture
def run(tmp_path, layer):
    """Run `crimemap ...` against the fake layer, with the fixed clock."""
    made: list[str] = []

    def make_layer(url):
        made.append(url)
        return layer

    def invoke(*argv: str, now=NOW) -> int:
        return cli.main(list(argv), make_layer=make_layer, now=now, sleep=no_sleep)

    invoke.made = made
    return invoke


def test_load_goes_through_the_layer_factory(tmp_path, run):
    assert run("load", "--data-dir", str(tmp_path), *WINDOW, "--layer-url", "https://x/0") == 0
    assert run.made == ["https://x/0"]
    assert (tmp_path / "nibrs" / "2026" / "2026-10.csv").exists()


def test_build_site_reports_what_it_built(tmp_path, run, capsys):
    run("load", "--data-dir", str(tmp_path / "data"), *WINDOW)
    capsys.readouterr()
    out = tmp_path / "site"
    assert run("build-site", "--data-dir", str(tmp_path / "data"), "--out", str(out)) == 0
    manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    assert f"Built site data for {manifest['count']} incidents" in capsys.readouterr().out


def test_load_historical_asks_the_factory_for_both_eras(tmp_path, capsys):
    fakes = historical_layers()
    by_url = {HISTORICAL_URLS[name]: layer for name, layer in fakes.items()}
    argv = ["load-historical", "--data-dir", str(tmp_path)]
    assert cli.main(argv, make_layer=by_url.__getitem__) == 0
    out = capsys.readouterr().out
    assert "Loaded 4 historical records into 2 files (1 duplicates dropped" in out
    assert (tmp_path / "historical" / "2016" / "2016-03.csv").exists()


@pytest.mark.parametrize(
    "argv",
    [["--all", "--start", "2026-09-01"], ["--start", "2026-11-02", "--end", "2026-11-01"]],
    ids=["all-with-dates", "start-after-end"],
)
def test_contradictory_dates_are_a_usage_error(tmp_path, run, argv, capsys):
    assert run("load", "--data-dir", str(tmp_path), *argv) == 2
    assert capsys.readouterr().err.strip()
    assert not (tmp_path / "nibrs").exists()


def test_days_counts_back_from_today(tmp_path, run, capsys):
    run("load", "--data-dir", str(tmp_path), "--days", "3")
    assert "Fetching 2026-11-20 .. 2026-11-22" in capsys.readouterr().err


def test_end_defaults_to_today_in_atlanta(tmp_path, run, capsys):
    # 01:30 UTC on the 23rd is still the 22nd in Atlanta.
    late = NOW.replace(hour=20, minute=30)
    run("load", "--data-dir", str(tmp_path), "--start", "2026-11-22", now=late)
    assert "2026-11-22 .. 2026-11-22" in capsys.readouterr().err


def test_summary_file_and_step_summary(tmp_path, run):
    summary, step = tmp_path / "summary.txt", tmp_path / "step.md"
    step.write_text("earlier step\n", encoding="utf-8")
    data = ["--data-dir", str(tmp_path / "data")]
    run("load", *data, *WINDOW, "--summary-file", str(summary), "--step-summary", str(step))
    line = summary.read_text(encoding="utf-8")
    assert line.startswith("Refresh NIBRS incidents, 2026-09-01 .. 2026-11-22: 2 files changed")
    table = step.read_text(encoding="utf-8")
    assert table.startswith("earlier step\n### Refresh NIBRS incidents")  # appended, not replaced
    assert "| 2026-10 |" in table


def test_step_summary_defaults_to_the_actions_variable(tmp_path, monkeypatch):
    step = tmp_path / "step.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(step))
    monkeypatch.setenv("CRIMEMAP_DATA_DIR", str(tmp_path / "elsewhere"))
    args = cli.build_parser().parse_args(["load"])
    assert args.step_summary == step
    assert args.data_dir == tmp_path / "elsewhere"


def test_no_step_summary_outside_actions():
    args = cli.build_parser().parse_args(["load"])
    assert args.step_summary is None
    assert args.data_dir == cli.DEFAULT_DATA_DIR


def test_logged_changes_are_summarized(tmp_path, run, server, capsys):
    data = ["--data-dir", str(tmp_path)]
    run("load", *data, *WINDOW)
    server.records.pop()
    capsys.readouterr()
    run("load", *data, *WINDOW, "--step-summary", str(tmp_path / "step.md"))
    out = capsys.readouterr().out
    assert "prior versions logged" in out
    assert "logged " in out
    step = (tmp_path / "step.md").read_text(encoding="utf-8")
    assert "| Logged to nibrs-changes | Rows |" in step

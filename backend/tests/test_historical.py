from __future__ import annotations

import json

from support import archive, fake_layer, historical_layers, read_points

from crimemap.historical import classify_code, classify_type, load_historical
from crimemap.site import UNKNOWN_MINUTE, build_site
from crimemap.store import read_csv


def test_crime_types_map_to_nibrs_offenses():
    assert classify_type("LARCENY-FROM VEHICLE", "LAR-PARTS FROM VEHICLE").code == "23G"
    assert classify_type("LARCENY-NON VEHICLE", "LAR-BICYCLE").code == "23H"
    assert classify_type("LARCENY-NON VEHICLE", "SHOPLIFTING").code == "23C"
    assert classify_type("BURGLARY-NONRES", "BURG-FORCD ENTRY-NONRESID").code == "220"
    assert classify_type("RAPE", "ATTEMPT RAPE-STRONGARM").code == "11A"
    assert classify_type("MANSLAUGHTER", "NEGL MANSLAUG-GUN/OTH WEP").code == "09B"
    assert classify_type("Homicide", "Willful killing-Gun").code == "09A"
    assert classify_type("AUTO THEFT", "NON-CRIMINAL REPORT").code == ""
    # Names match the NIBRS archive's, so the site merges the eras.
    assert classify_type("AGG ASSAULT", "AGGR ASLT/BATTERY-GUN").name == "Aggravated Assault"


def test_offense_codes_map_to_nibrs_offenses_and_weapons():
    assert classify_code("ROBBERY", "1204") == (classify_type("ROBBERY", ""), "yes")
    assert classify_code("ROBBERY", "1299G")[1] == "yes"
    assert classify_code("ROBBERY", "1206")[1] == "no"  # strongarm
    assert classify_code("ROBBERY", "1205K")[1] == "no"  # knife
    assert classify_code("ROBBERY", "NULL")[1] == ""  # nothing said about the weapon
    assert classify_code("AGG ASSAULT", "1314")[1] == "yes"
    assert classify_code("AGG ASSAULT", "1315K")[1] == "no"
    assert classify_code("AGG ASSAULT", "1399")[1] == ""
    assert classify_code("HOMICIDE", "911")[1] == "yes"
    assert classify_code("HOMICIDE", "912")[1] == "no"
    assert classify_code("LARCENY-FROM VEHICLE", "2304")[0].code == "23G"
    assert classify_code("LARCENY-FROM VEHICLE", "2305")[0].code == "23F"
    assert classify_code("LARCENY-NON VEHICLE", "2308")[0].code == "23D"
    assert classify_code("LARCENY-NON VEHICLE", "23C")[0].code == "23C"
    # A stray code from another category does not override the category.
    assert classify_code("LARCENY-NON VEHICLE", "2404")[0].code == "23H"
    assert classify_code("AUTO THEFT", "2424A") == (classify_type("AUTO THEFT", ""), "no")
    assert classify_code("BURGLARY", "2202A")[0].code == "220"


def test_load_writes_months_with_mapped_and_source_columns(tmp_path):
    counts = load_historical(tmp_path, historical_layers())
    assert counts["rows"] == 4
    assert counts["duplicates"] == 1
    assert counts["unmapped"] == 0

    columns, rows = read_csv(tmp_path / "historical" / "1999" / "1999-02.csv")
    assert columns[:3] == ["Source", "IncidentNumber", "ReportDate"]
    robbery, shoplifting = rows
    assert robbery["ReportDate"] == "1999-02-09"  # Atlanta date, not the UTC one
    assert robbery["OccurredFromDate"] == "1999-02-08T20:00:00-05:00"
    assert robbery["OccurredToDate"] == "1999-02-09T08:30:00-05:00"
    assert robbery["NibrsUcrCode"] == "120"
    assert robbery["FireArmInvolved"] == "yes"
    assert robbery["Zone"] == "Zone 2"
    assert robbery["SourceOffense"] == "ROB-STREET-GUN"
    assert "src_Offense_Description" not in robbery  # carried by SourceOffense
    assert shoplifting["NibrsUcrCode"] == "23C"
    assert shoplifting["Latitude"] == ""  # 0,0 means no position

    _, rows = read_csv(tmp_path / "historical" / "2016" / "2016-03.csv")
    first, second = rows
    assert first["ReportDate"] == "2016-03-04"  # stored as UTC midnight
    assert first["OccurredFromDate"] == "2016-03-03T18:00:00-05:00"
    assert first["StreetAddress"] == "207 13TH ST NE"  # place name after "@" dropped
    assert first["src_Location"] == "207 13TH ST NE @CORNER STORE"
    assert first["src_Apartment_Number"] == ""  # the text "NULL"
    assert first["FireArmInvolved"] == "yes"
    assert second["OccurredFromDate"] == "2016-03-03"  # date known, time not

    # Re-running with fewer months removes the ones that are gone.
    only_new = historical_layers()
    only_new["1997-2008"] = fake_layer([], ["Incident__"])
    load_historical(tmp_path, only_new)
    assert not (tmp_path / "historical" / "1999" / "1999-02.csv").exists()


def test_site_combines_historical_and_nibrs(tmp_path, layer):
    data = archive(tmp_path, layer)
    load_historical(data, historical_layers())
    out = tmp_path / "site"
    manifest = build_site(data, out)

    assert [y["year"] for y in manifest["years"]] == [1999, 2016, 2026]
    assert manifest["epoch"] == "1997-01-01"
    assert manifest["coverage"] == [
        {"source": "historical", "from": "1999-02-09", "to": "2016-03-04"},
        {"source": "nibrs", "from": "2026-09-30", "to": "2026-10-31"},
    ]
    _, cols = read_points(out / "points-2016.bin")
    assert cols["minute"] == [UNKNOWN_MINUTE] * 2  # no report time
    assert cols["occ_hour"] == [18, 255]  # but the occurrence time is known
    assert cols["occ_dow"][0] == 4  # Thursday, 3 March 2016
    assert cols["flags"][0] & 1 and cols["flags"][0] & 4  # firearm, Part I

    robbery = [o for o in manifest["offenses"] if o["name"] == "Robbery"]
    assert len(robbery) == 1 and robbery[0]["code"] == "120"

    detail = json.loads((out / "detail" / "2016-03.json").read_text())
    assert detail["type"] == ["ROBBERY (1204)", "ROBBERY (1204)"]
    assert detail["from"][0] == "2016-03-03T18:00"
    old = json.loads((out / "detail" / "1999-02.json").read_text())
    assert old["type"] == ["ROB-STREET-GUN", "SHOPLIFTING"]
    assert "type" not in json.loads((out / "detail" / "2026-10.json").read_text())

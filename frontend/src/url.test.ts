import { describe, expect, it } from "vitest";
import { makeCalendar } from "./data/dates";
import type { Manifest } from "./data/types";
import { MAX_POLYGON_POINTS, MAX_STREET_LENGTH, formatLink, parseLink, parseView, type LinkState } from "./url";

const manifest = {
  epoch: "2021-01-01",
  offenses: [
    { name: "Simple Assault", code: "13B", bucket: "Assault Offenses", group: 0, part1: false },
    { name: "Shoplifting", code: "23C", bucket: "Shoplifting", group: 1, part1: true },
  ],
  nhoods: ["", "Midtown", "Old Fourth Ward"],
  npus: ["", "E", "M"],
  zones: ["", "Zone 5"],
} as unknown as Manifest;
const cal = makeCalendar(manifest.epoch);

const plain: LinkState = {
  range: { preset: "90d", d0: 0, d1: 0 },
  groups: [true, true, true, true],
  offenses: [],
  area: null,
  polygon: null,
  street: null,
  firearm: false,
  family: false,
  part1: false,
  mode: "points",
  tab: "overview",
  view: null,
};

const everything: LinkState = {
  range: { preset: "custom", d0: cal.dayOf("2024-03-01"), d1: cal.dayOf("2024-03-31") },
  groups: [true, false, true, true],
  offenses: [0, 1],
  area: { kind: "nhood", id: 2 },
  polygon: [
    [-84.4, 33.75],
    [-84.38, 33.75],
    [-84.39, 33.77],
  ],
  street: "PEACHTREE ST NE",
  firearm: true,
  family: true,
  part1: true,
  mode: "density",
  tab: "trends",
  view: { lat: 33.7756, lng: -84.3963, zoom: 14.5 },
};

describe("shareable link", () => {
  it("leaves defaults out", () => {
    expect(formatLink(plain, manifest, cal)).toBe("r=90d");
  });

  it("keeps the format links were shared in", () => {
    expect(formatLink(everything, manifest, cal)).toBe(
      "r=2024-03-01_2024-03-31&g=1011&o=13B,23C&a=nhood:Old+Fourth+Ward" +
        "&p=-84.40000,33.75000;-84.38000,33.75000;-84.39000,33.77000" +
        "&s=PEACHTREE+ST+NE&f=1&fv=1&p1=1&m=density&t=trends&v=33.7756,-84.3963,14.50",
    );
  });

  it("reads back what it writes", () => {
    const link = parseLink(`#${formatLink(everything, manifest, cal)}`, manifest, cal);
    expect(link).toEqual({
      range: { d0: everything.range.d0, d1: everything.range.d1 },
      groups: everything.groups,
      offenses: everything.offenses,
      area: everything.area,
      polygon: everything.polygon,
      street: everything.street,
      firearm: true,
      family: true,
      part1: true,
      mode: "density",
      tab: "trends",
      view: everything.view,
    });
    expect(parseLink(formatLink(plain, manifest, cal), manifest, cal)).toEqual({ range: "90d" });
  });

  it("ignores what it cannot use", () => {
    const link = parseLink(
      "r=soon&g=10&a=county:Fulton&p=1,2;3,4&f=yes&m=heat&t=map&v=1,2",
      manifest,
      cal,
    );
    expect(link).toEqual({});
    // An area that is not in the data, and offense codes that are not, match nothing.
    expect(parseLink("a=npu:Z&o=99X", manifest, cal)).toEqual({ offenses: [] });
  });

  it("drops a polygon or street too large to be real", () => {
    const ring = (n: number) => Array.from({ length: n }, (_, i) => `${-84.4 + i * 1e-5},33.7`).join(";");
    expect(parseLink(`p=${ring(MAX_POLYGON_POINTS)}`, manifest, cal).polygon).toHaveLength(MAX_POLYGON_POINTS);
    expect(parseLink(`p=${ring(MAX_POLYGON_POINTS + 1)}`, manifest, cal)).toEqual({});
    expect(parseLink(`s=${"A".repeat(MAX_STREET_LENGTH)}`, manifest, cal).street).toHaveLength(MAX_STREET_LENGTH);
    expect(parseLink(`s=${"A".repeat(MAX_STREET_LENGTH + 1)}`, manifest, cal)).toEqual({});
  });

  it("finds an area whose name has a colon in it", () => {
    const m = { ...manifest, zones: ["", "Zone 5: Midtown"] } as Manifest;
    const hash = formatLink({ ...plain, area: { kind: "zone", id: 1 } }, m, cal);
    expect(parseLink(hash, m, cal).area).toEqual({ kind: "zone", id: 1 });
  });

  it("reads the map position without any data", () => {
    expect(parseView("#v=33.7,-84.4,12")).toEqual({ lat: 33.7, lng: -84.4, zoom: 12 });
    expect(parseView("")).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import type { Selection } from "../appState";
import { summarize, type Filters } from "../data/filter";
import { combineYears } from "../data/format";
import { makeGeo, mercatorX, mercatorY, metersPerPixel } from "../data/geo";
import { NO_COORD } from "../data/types";
import { table, testManifest } from "../test/fixtures";
import {
  areaRing,
  draftFeatures,
  EMPTY,
  frameMargins,
  hexFeatures,
  hiddenByChrome,
  mercatorPositions,
  OFF_MAP,
  polygonFeatures,
  regionFeatures,
  ringBounds,
  selectionFeatures,
  spotAt,
  visibleCentre,
} from "./features";

const manifest = testManifest({
  years: [{ year: 2021, count: 3, months: [{ month: "2021-01", count: 3 }] }],
  outlines: { nhood: [null, [100, 100, 200, 100, 150, 200], [5]], npu: [], zone: [] },
});
const g = makeGeo(manifest);
const points = combineYears(
  manifest,
  new Map([
    [
      2021,
      table([
        [0, 30000, 30000, 0, 1, 1, 1, 0, 0, 0],
        [0, 30040, 30000, 1, 1, 1, 1, 0, 0, 0], // about 37 m east
        [0, NO_COORD, NO_COORD, 1, 0, 0, 0, 0, 0, 0],
      ]),
    ],
  ]),
);
const all: Filters = { d0: 0, d1: 10, groups: [true, true, true, true], offenses: null, area: null, polygon: null, requireFlags: 0 };
const summary = summarize(points, all, { offenses: 3, nhoods: 3, npus: 3, zones: 2 });
const square: [number, number][] = [
  [0, 0],
  [1, 0],
  [1, 1],
];

describe("overlay features", () => {
  it("draws an area's outline from the manifest, if it has one", () => {
    const ring = areaRing(manifest, g, "nhood", 1)!;
    expect(ring).toEqual([
      [g.lng(100), g.lat(100)],
      [g.lng(200), g.lat(100)],
      [g.lng(150), g.lat(200)],
    ]);
    expect(areaRing(manifest, g, "nhood", 0)).toBeNull();
    expect(areaRing(manifest, g, "nhood", 2)).toBeNull(); // too short to be a point
    expect(areaRing(null, g, "nhood", 1)).toBeNull();
  });

  it("closes rings, and skips ones with no shape", () => {
    const fc = regionFeatures([square, [[0, 0]], [[0, 0], [1, 1]]]);
    expect(fc.features.length).toBe(1);
    expect(fc.features[0].geometry).toEqual({ type: "Polygon", coordinates: [[...square, square[0]]] });
    expect(polygonFeatures(square).features[0].geometry).toEqual(fc.features[0].geometry);
    expect(polygonFeatures(null)).toBe(EMPTY);
  });

  it("draws a draft's corners, and its outline from two corners on", () => {
    expect(draftFeatures(null)).toBe(EMPTY);
    expect(draftFeatures([[0, 0]]).features.map((f) => f.geometry.type)).toEqual(["Point"]);
    const two = draftFeatures(square.slice(0, 2)).features.at(-1)!.geometry;
    expect(two).toEqual({ type: "LineString", coordinates: square.slice(0, 2) });
    const three = draftFeatures(square).features.at(-1)!.geometry;
    expect(three).toEqual({ type: "LineString", coordinates: [...square, square[0]] });
  });

  it("gives a selection circle its radius at zoom 0", () => {
    const sel: Selection = { rows: [], kind: "spot", circle: { center: [-84.4, 33.75], meters: 100 }, at: [-84.4, 33.75] };
    const [circle] = selectionFeatures(sel).features;
    expect(circle.properties!.r0).toBeCloseTo(100 / metersPerPixel(0, 33.75));
    const cell: Selection = { rows: [], kind: "cell", ring: square, at: [0, 0] };
    expect(selectionFeatures(cell).features[0].geometry.type).toBe("Polygon");
    expect(selectionFeatures(null).features).toEqual([]);
  });

  it("gives each density cell its class and count", () => {
    // Class k is the first break the count does not exceed.
    const fc = hexFeatures([{ q: 0, r: 0, count: 7 }], [1, 5, 10], 100, g);
    expect(fc.features[0].properties).toEqual({ k: 2, n: 7 });
    expect((fc.features[0].geometry as { coordinates: unknown[][] }).coordinates[0].length).toBe(7);
  });
});

describe("positions", () => {
  it("are relative to the origin, with unmapped incidents put off the map", () => {
    const origin: [number, number] = [-84.39, 33.765];
    const out = mercatorPositions(points, g, origin);
    expect(out[0]).toBeCloseTo(mercatorX(g.lng(30000)) - mercatorX(origin[0]), 6);
    expect(out[1]).toBeCloseTo(mercatorY(g.lat(30000)) - mercatorY(origin[1]), 6);
    expect([out[4], out[5]]).toEqual([OFF_MAP, OFF_MAP]);
  });
});

describe("taps", () => {
  it("pick the visible incidents within reach, and the circle that bounds them", () => {
    const at: [number, number] = [g.lng(30000), g.lat(30000)];
    const near = spotAt(points, summary, g, at, 5);
    expect(near.rows).toEqual([0]);
    expect(near.circle).toEqual({ center: at, meters: 5 });
    expect(spotAt(points, summary, g, at, 500).rows.sort()).toEqual([0, 1]);
  });
});

describe("framing", () => {
  const insets = { top: 100, bottom: 300, left: 0, right: 0 };

  it("bounds a ring", () => {
    expect(ringBounds(square)).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it("keeps fitted views clear of the chrome and the map buttons", () => {
    expect(frameMargins(insets)).toEqual({ top: 164, bottom: 324, left: 24, right: 24 });
  });

  it("centres in the part of the map left visible", () => {
    expect(visibleCentre(insets)).toEqual([0, -100]);
    expect(visibleCentre(insets, 500)).toEqual([0, -200]);
  });

  it("tells when a spot is under the chrome", () => {
    const box = { width: 400, height: 800 };
    expect(hiddenByChrome({ x: 200, y: 300 }, box, insets)).toBe(false);
    expect(hiddenByChrome({ x: 200, y: 700 }, box, insets)).toBe(true); // under the sheet
    expect(hiddenByChrome({ x: 200, y: 110 }, box, insets)).toBe(true); // under the top bar
    expect(hiddenByChrome({ x: 5, y: 300 }, box, insets)).toBe(true);
  });
});

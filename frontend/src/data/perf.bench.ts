/**
 * Timings for the work the browser redoes on every filter change, measured on
 * the real site data. Build it first (`crimemap build-site`, which writes
 * frontend/public/data), then run `npm run bench`. Without the data every
 * benchmark is skipped.
 */
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, it } from "vitest";
import { incidentsByAddress, nearby, summarize, type Filters } from "./filter";
import { combineYears, decodePoints } from "./format";
import { makeGeo } from "./geo";
import { binHex } from "./hexbin";
import { decodeSearchIndex, searchPlaces, type SearchIndex } from "./search";
import { gaussianSmooth } from "./smooth";
import { GROUP_COUNT, type Manifest, type PointColumns } from "./types";

const DATA = new URL("../../public/data/", import.meta.url);
const present = existsSync(new URL("manifest.json", DATA));
const read = (name: string) => readFileSync(new URL(name, DATA));

function loadAll() {
  const manifest: Manifest = JSON.parse(read("manifest.json").toString("utf8"));
  const years = new Map<number, PointColumns>();
  for (const { year } of manifest.years) {
    const bytes = gunzipSync(read(`points-${year}.bin`));
    years.set(year, decodePoints(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
  }
  return { manifest, years };
}

const { manifest, years } = present ? loadAll() : { manifest: null!, years: new Map() };
const points = present ? combineYears(manifest, years) : null!;
const geo = present ? makeGeo(manifest) : null!;
const sizes = present
  ? {
      offenses: manifest.offenses.length,
      nhoods: manifest.nhoods.length,
      npus: manifest.npus.length,
      zones: manifest.zones.length,
    }
  : null!;
const last = present ? points.day[points.count - 1] : 0;
const all: Filters = {
  d0: 0,
  d1: last,
  groups: [true, true, true, true],
  offenses: null,
  area: null,
  polygon: null,
  requireFlags: 0,
};
const recent: Filters = { ...all, d0: last - 89 };
const narrowed: Filters = { ...all, area: { kind: "nhood", id: 5 }, offenses: new Set([1, 2, 3]) };
const oneGroupOff: Filters = { ...all, groups: [true, false, true, true] };
const summary = present ? summarize(points, all, sizes) : null!;

const results: string[] = [];

/** Median wall time of `fn` over repeated runs (after one warm-up run), reported at the end. */
function bench(name: string, fn: () => unknown) {
  it.skipIf(!present)(name, () => {
    fn();
    const times: number[] = [];
    const until = performance.now() + 400;
    while (times.length < 5 || (performance.now() < until && times.length < 200)) {
      const t0 = performance.now();
      fn();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    results.push(`${times[times.length >> 1].toFixed(2).padStart(9)} ms  ${name}`);
  });
}

afterAll(() => {
  if (results.length) console.log(["", `median per run (${points.count.toLocaleString()} rows)`, ...results].join("\n"));
});

describe("load", () => {
  bench("decode every year", () => {
    for (const { year } of manifest.years) {
      const bytes = gunzipSync(read(`points-${year}.bin`));
      decodePoints(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    }
  });
  bench("combineYears, every year", () => combineYears(manifest, years));
});

describe("summarize", () => {
  bench("all data, no filters", () => summarize(points, all, sizes));
  bench("all data, one category off", () => summarize(points, oneGroupOff, sizes));
  bench("all data, area + offenses", () => summarize(points, narrowed, sizes));
  bench("last 90 days", () => summarize(points, recent, sizes));
});

describe("map", () => {
  bench("binHex, all data, 400 m", () => binHex(points, summary, geo, 400));
  bench("binHex, all data, 100 m", () => binHex(points, summary, geo, 100));
  bench("nearby, all data", () => nearby(points, summary, 30_000, 30_000, 300, 300));
  bench("incidentsByAddress, all data", () => incidentsByAddress(points, summary));
});

describe("trend chart", () => {
  const days = last + 1;
  const series = Array.from({ length: GROUP_COUNT }, (_, g) =>
    present ? Float64Array.from({ length: days }, (_, d) => summary.daily[d * GROUP_COUNT + g]) : new Float64Array(0),
  );
  // The archive has years with no data at all, so the chart passes a coverage mask.
  const covered = new Uint8Array(days).fill(1);
  covered.fill(0, Math.floor(days * 0.3), Math.floor(days * 0.32));
  for (const radius of [30, 90, 365]) {
    bench(`gaussianSmooth, all days, 4 series, radius ${radius}`, () => {
      for (const s of series) gaussianSmooth(s, radius, covered);
    });
  }
});

describe("search", () => {
  const parse = () => decodeSearchIndex(JSON.parse(read("search.json").toString("utf8")));
  const index: SearchIndex = present ? parse() : null!;
  bench("parse and decode search.json", parse);
  for (const query of ["peach", "123 peachtree", "10th st"]) bench(`searchPlaces '${query}'`, () => searchPlaces(index, query));
});

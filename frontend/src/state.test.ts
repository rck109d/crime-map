import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest, PointColumns } from "./data/types";

// state.ts reads the page URL as it loads; give it an empty one.
vi.stubGlobal("location", { hash: "" });
vi.stubGlobal("history", { replaceState() {} });

/** Year files resolve only when a test says so, to stage overlapping requests. */
const waiting = new Map<number, { resolve: (c: PointColumns) => void; reject: (e: Error) => void }>();
vi.mock("./data/load", () => ({
  loadManifest: vi.fn(),
  loadSearchIndex: vi.fn(),
  loadYear: (_m: Manifest, year: number) =>
    new Promise<PointColumns>((resolve, reject) => waiting.set(year, { resolve, reject })),
}));

const manifest: Manifest = {
  version: 1,
  build: "test",
  epoch: "2021-01-01",
  through: "2022-01-03",
  count: 2,
  unmapped: 0,
  bbox: { west: -84.75, south: 33.5, east: -84.15, north: 34.0 },
  coordSteps: 65534,
  groups: ["Person", "Property", "Society", "Unclassified"],
  offenses: [{ name: "Simple Assault", code: "13B", bucket: "Assault Offenses", group: 0, part1: false }],
  nhoods: [""],
  npus: [""],
  zones: [""],
  locationTypes: [""],
  years: [
    { year: 2021, count: 1, months: [{ month: "2021-01", count: 1 }] },
    { year: 2022, count: 1, months: [{ month: "2022-01", count: 1 }] },
  ],
};

/** One incident on the given day. */
function oneRow(day: number): PointColumns {
  const u16 = () => new Uint16Array(1);
  const u8 = () => new Uint8Array(1);
  return {
    count: 1,
    day: Uint16Array.of(day),
    minute: u16(),
    x: Uint16Array.of(100),
    y: Uint16Array.of(100),
    nhood: u16(),
    addrLo: u16(),
    offense: u8(),
    npu: u8(),
    zone: u8(),
    flags: u8(),
    occHour: u8(),
    occDow: u8(),
    addrHi: u8(),
  };
}

let state: typeof import("./state");

beforeAll(async () => {
  state = await import("./state");
  state.manifest.value = manifest;
});

describe("date range loading", () => {
  // 2022-01-01 is day 365; the data runs through day 367.
  const recent = { preset: "custom" as const, d0: 366, d1: 367 };
  const everything = { preset: "custom" as const, d0: 0, d1: 367 };

  it("shows years a superseded request downloaded once they are asked for again", async () => {
    const first = state.setRange(recent);
    expect(state.loadStatus.value).toEqual({ phase: "loading", range: recent });
    expect(state.requested.value).toEqual(recent);
    waiting.get(2022)!.resolve(oneRow(366));
    await first;
    expect(state.points.value?.years).toEqual([2022]);

    // Ask for everything, then change course before 2021 arrives.
    const superseded = state.setRange(everything);
    await state.setRange(recent);
    expect(state.loadStatus.value).toEqual({ phase: "ready" });
    waiting.get(2021)!.resolve(oneRow(10));
    await superseded;
    expect(state.applied.value).toEqual(recent);

    // 2021 is cached now, so nothing downloads, but the table must still gain it.
    await state.setRange(everything);
    expect(state.points.value?.years).toEqual([2021, 2022]);
    expect(state.summary.value?.total).toBe(2);
  });

  it("can retry or dismiss a failed load, keeping the dates already shown", async () => {
    // Forget the cached years so the next range has to download.
    vi.resetModules();
    state = await import("./state");
    state.manifest.value = manifest;
    const first = state.setRange(recent);
    waiting.get(2022)!.resolve(oneRow(366));
    await first;

    const failing = state.setRange(everything);
    waiting.get(2021)!.reject(new Error("offline"));
    await failing;
    expect(state.loadStatus.value).toEqual({ phase: "failed", message: "offline", retry: everything });
    // The date chip names what is on screen, not the range that failed.
    expect(state.requested.value).toEqual(recent);
    expect(state.busy.value).toBe(false);

    state.dismissLoadFailure();
    expect(state.loadStatus.value).toEqual({ phase: "ready" });
  });
});

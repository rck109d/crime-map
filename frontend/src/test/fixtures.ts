/**
 * Small, hand-made data for unit tests: tables written row by row, the binary
 * points layout they would be stored in, and manifests to go with them.
 */
import type { Manifest, PointColumns } from "../data/types";

/** One row: [day, x, y, offense, nhood, npu, zone, flags, occHour, occDow, address id (optional)]. */
export type Row = number[];

/** A points table from rows (see Row). Report minutes are all 0. */
export function table(rows: Row[]): PointColumns {
  const n = rows.length;
  const col = (k: number) => rows.map((r) => r[k]);
  return {
    count: n,
    day: Uint16Array.from(col(0)),
    minute: new Uint16Array(n),
    x: Uint16Array.from(col(1)),
    y: Uint16Array.from(col(2)),
    offense: Uint8Array.from(col(3)),
    nhood: Uint16Array.from(col(4)),
    npu: Uint8Array.from(col(5)),
    zone: Uint8Array.from(col(6)),
    flags: Uint8Array.from(col(7)),
    occHour: Uint8Array.from(col(8)),
    occDow: Uint8Array.from(col(9)),
    addrLo: Uint16Array.from(col(10).map((id) => (id ?? 0) & 0xffff)),
    addrHi: Uint8Array.from(col(10).map((id) => (id ?? 0) >> 16)),
  };
}

/** One incident on the given day, at quantized position (100, 100). */
export function oneRow(day: number): PointColumns {
  return table([[day, 100, 100, 0, 0, 0, 0, 0, 0, 0]]);
}

/** A table in the binary points layout (version 3), uncompressed, as the Python builder writes it. */
export function encodePoints(cols: PointColumns): ArrayBuffer {
  const n = cols.count;
  const buf = new ArrayBuffer(12 + n * 19);
  const view = new DataView(buf);
  [0x43, 0x4d, 0x41, 0x50].forEach((b, i) => view.setUint8(i, b));
  view.setUint16(4, 3, true);
  view.setUint32(8, n, true);
  let o = 12;
  for (const c of [cols.day, cols.minute, cols.x, cols.y, cols.nhood, cols.addrLo]) {
    for (let i = 0; i < n; i++, o += 2) view.setUint16(o, c[i], true);
  }
  for (const c of [cols.offense, cols.npu, cols.zone, cols.flags, cols.occHour, cols.occDow, cols.addrHi]) {
    for (let i = 0; i < n; i++, o++) view.setUint8(o, c[i]);
  }
  return buf;
}

/**
 * A manifest over 2021-01-01 .. 2022-01-03, with a year each for 2021 and 2022.
 * Day 365 is 2022-01-01; the data runs through day 367.
 */
export function testManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    version: 1,
    build: "test",
    epoch: "2021-01-01",
    through: "2022-01-03",
    count: 6,
    unmapped: 1,
    bbox: { west: -84.75, south: 33.5, east: -84.15, north: 34.0 },
    coordSteps: 65534,
    groups: ["Person", "Property", "Society", "Unclassified"],
    offenses: [
      { name: "Simple Assault", code: "13B", bucket: "Assault Offenses", group: 0, part1: false },
      { name: "Shoplifting", code: "23C", bucket: "Shoplifting", group: 1, part1: true },
      { name: "Unclassified", code: "NOT_APPL", bucket: "Unclassified", group: 3, part1: false },
    ],
    nhoods: ["", "Midtown", "Downtown"],
    npus: ["", "E", "M"],
    zones: ["", "Zone 5"],
    locationTypes: [""],
    years: [
      { year: 2021, count: 4, months: [{ month: "2021-01", count: 3 }, { month: "2021-02", count: 1 }] },
      { year: 2022, count: 2, months: [{ month: "2022-01", count: 2 }] },
    ],
    ...overrides,
  };
}

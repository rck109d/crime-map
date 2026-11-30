import { HIDDEN, type Summary } from "./filter";
import type { Geo } from "./geo";
import { NO_COORD, type Points } from "./types";

const SQRT3 = Math.sqrt(3);
const OFFSET = 32_768;
const BIAS = 1 << 20;

export interface HexCell {
  q: number;
  r: number;
  count: number;
}

/**
 * The pointy-top hexagon (circumradius `radius` m) containing a point, as one
 * number: (q + OFFSET) * 65536 + (r + OFFSET) in axial coordinates. A number
 * rather than a [q, r] pair, so the per-row loops below allocate nothing.
 */
function hexKeyAt(mx: number, my: number, radius: number): number {
  // Keep this arithmetic identical to the inlined copy in binHex, so a row is
  // always counted in the hexagon that rowsInHex and hexAt place it in.
  const qf = (SQRT3 / 3 / radius) * mx + (-1 / 3 / radius) * my;
  const rf = (2 / 3 / radius) * my;
  // Cube rounding.
  const sf = -qf - rf;
  let q = round(qf);
  let r = round(rf);
  const s = round(sf);
  const dq = Math.abs(q - qf);
  const dr = Math.abs(r - rf);
  const ds = Math.abs(s - sf);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  return (q + OFFSET) * 65_536 + (r + OFFSET);
}

/** Math.round for values above -BIAS, through integer truncation, which is quicker in a hot loop. */
const round = (v: number) => ((v + BIAS + 0.5) | 0) - BIAS;

const qOfKey = (key: number) => Math.floor(key / 65_536) - OFFSET;
const rOfKey = (key: number) => (key % 65_536) - OFFSET;

/** Axial coordinates of the pointy-top hexagon (circumradius `radius` m) containing a point. */
export function hexAt(mx: number, my: number, radius: number): [number, number] {
  const key = hexKeyAt(mx, my, radius);
  return [qOfKey(key), rOfKey(key)];
}

/** Above this many hexagons over the mapped extent, count in a Map instead of an array. */
const MAX_GRID_CELLS = 1 << 21;

/** Quantized bounds of every mapped row in a table; worked out once per table. */
const extents = new WeakMap<Points, { minX: number; maxX: number; minY: number; maxY: number }>();
function extentOf(points: Points) {
  let e = extents.get(points);
  if (!e) {
    e = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const { x, y } = points;
    for (let i = 0; i < points.count; i++) {
      const px = x[i];
      if (px === NO_COORD) continue;
      const py = y[i];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    if (minX !== Infinity) e = { minX, maxX, minY, maxY };
    extents.set(points, e);
  }
  return e;
}

/** Count visible, mapped rows per hexagon. */
export function binHex(points: Points, s: Summary, geo: Geo, radius: number): HexCell[] {
  const { x, y } = points;
  const { style } = s;
  const { mPerX, mPerY } = geo;
  // Axial coordinates are linear in position, so the corners of the mapped
  // extent bound every hexagon a row can fall in (with a cell of slack for rounding).
  const e = extentOf(points);
  let qMin = Infinity;
  let qMax = -Infinity;
  let rMin = Infinity;
  let rMax = -Infinity;
  for (const cx of [e.minX, e.maxX]) {
    for (const cy of [e.minY, e.maxY]) {
      const key = hexKeyAt(cx * mPerX, cy * mPerY, radius);
      qMin = Math.min(qMin, qOfKey(key) - 1);
      qMax = Math.max(qMax, qOfKey(key) + 1);
      rMin = Math.min(rMin, rOfKey(key) - 1);
      rMax = Math.max(rMax, rOfKey(key) + 1);
    }
  }
  const height = rMax - rMin + 1;
  const gridCells = (qMax - qMin + 1) * height;

  const cells: HexCell[] = [];
  if (gridCells <= MAX_GRID_CELLS) {
    // Zoomed out far enough that a flat array covers the whole map: no hashing per row.
    const counts = new Uint32Array(gridCells);
    const touched: number[] = [];
    // hexKeyAt, inlined (same arithmetic): this loop runs over every visible row.
    const ax = SQRT3 / 3 / radius;
    const ay = -1 / 3 / radius;
    const by = 2 / 3 / radius;
    for (let i = s.i0; i < s.i1; i++) {
      if (style[i] === HIDDEN) continue;
      const px = x[i];
      if (px === NO_COORD) continue;
      const mx = px * mPerX;
      const my = y[i] * mPerY;
      const qf = ax * mx + ay * my;
      const rf = by * my;
      const sf = -qf - rf;
      // round(), inlined.
      let q = ((qf + BIAS + 0.5) | 0) - BIAS;
      let r = ((rf + BIAS + 0.5) | 0) - BIAS;
      const sr = ((sf + BIAS + 0.5) | 0) - BIAS;
      const dq = Math.abs(q - qf);
      const dr = Math.abs(r - rf);
      const ds = Math.abs(sr - sf);
      if (dq > dr && dq > ds) q = -r - sr;
      else if (dr > ds) r = -q - sr;
      const cell = (q - qMin) * height + (r - rMin);
      if (counts[cell]++ === 0) touched.push(cell);
    }
    for (const cell of touched) {
      cells.push({ q: Math.floor(cell / height) + qMin, r: (cell % height) + rMin, count: counts[cell] });
    }
    return cells;
  }
  const counts = new Map<number, number>();
  for (let i = s.i0; i < s.i1; i++) {
    if (style[i] === HIDDEN || x[i] === NO_COORD) continue;
    const key = hexKeyAt(x[i] * mPerX, y[i] * mPerY, radius);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) cells.push({ q: qOfKey(key), r: rOfKey(key), count });
  return cells;
}

/** Visible rows inside one hexagon, newest first. */
export function rowsInHex(
  points: Points,
  s: Summary,
  geo: Geo,
  radius: number,
  q: number,
  r: number,
  limit = 500,
): number[] {
  const out: number[] = [];
  const { x, y } = points;
  const { mPerX, mPerY } = geo;
  const want = (q + OFFSET) * 65_536 + (r + OFFSET);
  for (let i = s.i1 - 1; i >= s.i0 && out.length < limit; i--) {
    if (s.style[i] === HIDDEN || x[i] === NO_COORD) continue;
    if (hexKeyAt(x[i] * mPerX, y[i] * mPerY, radius) === want) out.push(i);
  }
  return out;
}

const CORNER_ANGLES = [0, 1, 2, 3, 4, 5].map((k) => (Math.PI / 180) * (30 + 60 * k));
const CORNER_COS = CORNER_ANGLES.map(Math.cos);
const CORNER_SIN = CORNER_ANGLES.map(Math.sin);

/** Closed lng/lat ring for a hexagon, shrunk slightly so neighbours show a gap. */
export function hexRing(q: number, r: number, radius: number, geo: Geo, inset = 0.94) {
  const cx = radius * SQRT3 * (q + r / 2);
  const cy = radius * 1.5 * r;
  const ring: [number, number][] = [];
  for (let k = 0; k < 6; k++) {
    const mx = cx + radius * inset * CORNER_COS[k];
    const my = cy + radius * inset * CORNER_SIN[k];
    ring.push([geo.lng(mx / geo.mPerX), geo.lat(my / geo.mPerY)]);
  }
  ring.push(ring[0]);
  return ring;
}

/**
 * Upper bounds of each colour class for counts 1..max, on a square-root scale
 * (so busy downtown cells do not flatten everything else into one colour).
 */
export function hexBreaks(max: number, classes: number): number[] {
  const breaks: number[] = [];
  for (let k = 1; k <= classes; k++) {
    const upper = Math.max(1, Math.round(max * (k / classes) ** 2));
    if (breaks.length === 0 || upper > breaks[breaks.length - 1]) breaks.push(upper);
  }
  return breaks;
}

export function classOf(count: number, breaks: number[]): number {
  for (let k = 0; k < breaks.length; k++) if (count <= breaks[k]) return k;
  return breaks.length - 1;
}

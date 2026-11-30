/**
 * The map's geometry, worked out without a map: the GeoJSON each overlay is
 * drawn from, the incident positions handed to the points layer, what a tap
 * picks, and where fitted views land. MapView.tsx only hands these to MapLibre,
 * so everything here can be tested in plain Node.
 */
import type { Feature, FeatureCollection } from "geojson";
import type { AreaKind, Summary } from "../data/filter";
import { nearby } from "../data/filter";
import { mercatorX, mercatorY, metersPerPixel, type Geo } from "../data/geo";
import { classOf, hexRing, type HexCell } from "../data/hexbin";
import { NO_COORD, type Manifest, type Points } from "../data/types";
import type { LngLat, Selection } from "../appState";

export type FC = FeatureCollection;
export const EMPTY: FC = { type: "FeatureCollection", features: [] };

export interface Insets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const closed = (ring: LngLat[]): LngLat[] => [...ring, ring[0]];

/** Outline of an area as lng/lat corners, or null if it has none. */
export function areaRing(manifest: Manifest | null, g: Geo | null, kind: AreaKind, id: number): LngLat[] | null {
  const flat = manifest?.outlines?.[kind]?.[id];
  if (!g || !flat || flat.length < 2) return null;
  const ring: LngLat[] = [];
  for (let i = 0; i < flat.length; i += 2) ring.push([g.lng(flat[i]), g.lat(flat[i + 1])]);
  return ring;
}

/** The filtered-to area's and street's outlines. One spot, or points all on one line, have no shape to draw. */
export function regionFeatures(rings: LngLat[][]): FC {
  return {
    type: "FeatureCollection",
    features: rings
      .filter((ring) => ring.length >= 3)
      .map((ring) => ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [closed(ring)] } })),
  };
}

/** A drawn area, closed. */
export function polygonFeatures(ring: LngLat[] | null): FC {
  if (!ring || ring.length === 0) return EMPTY;
  return {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [closed(ring)] } }],
  };
}

/** An area being drawn: its corners, and the outline through them once there are two. */
export function draftFeatures(pts: LngLat[] | null): FC {
  if (!pts || pts.length === 0) return EMPTY;
  const features: Feature[] = pts.map((c) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } }));
  if (pts.length >= 2) {
    features.push({
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates: pts.length >= 3 ? closed(pts) : pts },
    });
  }
  return { type: "FeatureCollection", features };
}

/**
 * The outline of what a selection was taken from. A circle is drawn by the map
 * as a true circle, so it is smooth at any size: its radius is given as pixels
 * at zoom 0 (`r0`), and the layer doubles it per zoom level, which keeps it the
 * same size on the ground as the map zooms.
 */
export function selectionFeatures(sel: Selection | null): FC {
  const features: Feature[] = [];
  if (sel?.ring) {
    features.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [sel.ring] } });
  }
  if (sel?.circle) {
    const { center, meters } = sel.circle;
    features.push({
      type: "Feature",
      properties: { r0: meters / metersPerPixel(0, center[1]) },
      geometry: { type: "Point", coordinates: center },
    });
  }
  return { type: "FeatureCollection", features };
}

/** Density cells as hexagons, each with its colour class `k` and count `n`. */
export function hexFeatures(cells: HexCell[], breaks: number[], radius: number, g: Geo): FC {
  return {
    type: "FeatureCollection",
    features: cells.map((c) => ({
      type: "Feature",
      properties: { k: classOf(c.count, breaks), n: c.count },
      geometry: { type: "Polygon", coordinates: [hexRing(c.q, c.r, radius, g)] },
    })),
  };
}

/** Where incidents without a map position are put: far outside the world square, so never drawn. */
export const OFF_MAP = 10;

/**
 * Every incident's position in mercator units relative to `origin`, as x,y
 * pairs for the points layer (float32 loses too much precision on absolute
 * coordinates). Latitude to mercator is not linear, so each distinct
 * quantized step is converted once.
 */
export function mercatorPositions(p: Points, g: Geo, origin: LngLat): Float32Array {
  const ox = mercatorX(origin[0]);
  const oy = mercatorY(origin[1]);
  const out = new Float32Array(p.count * 2);
  const yLookup = new Float32Array(65_536);
  for (let q = 0; q < 65_535; q++) yLookup[q] = mercatorY(g.lat(q)) - oy;
  const x0 = mercatorX(g.lng(0)) - ox;
  const xStep = mercatorX(g.lng(1)) - mercatorX(g.lng(0));
  for (let i = 0; i < p.count; i++) {
    if (p.x[i] === NO_COORD) {
      out[i * 2] = out[i * 2 + 1] = OFF_MAP;
    } else {
      out[i * 2] = x0 + p.x[i] * xStep;
      out[i * 2 + 1] = yLookup[p.y[i]];
    }
  }
  return out;
}

/** The visible incidents within `reach` metres of a position, with the circle that bounds them. */
export function spotAt(p: Points, s: Summary, g: Geo, lngLat: LngLat, reach: number): Selection {
  const cx = g.x(lngLat[0]);
  const cy = g.y(lngLat[1]);
  return {
    rows: nearby(p, s, cx, cy, reach / g.mPerX, reach / g.mPerY),
    kind: "spot",
    circle: { center: lngLat, meters: reach },
    at: lngLat,
  };
}

/** The lng/lat box around a ring. */
export function ringBounds(ring: LngLat[]): [LngLat, LngLat] {
  const lngs = ring.map((c) => c[0]);
  const lats = ring.map((c) => c[1]);
  return [
    [Math.min(...lngs), Math.min(...lats)],
    [Math.max(...lngs), Math.max(...lats)],
  ];
}

/** Margins that keep a fitted view clear of the page chrome, with extra room at the top for the map buttons. */
export function frameMargins(i: Insets): Insets {
  return { top: i.top + 64, bottom: i.bottom + 24, left: i.left + 24, right: i.right + 24 };
}

/**
 * Where a spot should sit, relative to the middle of the map, to be centred
 * in the part the page chrome leaves visible. `bottom` overrides the measured
 * bottom inset, for when the panel is about to change height.
 */
export function visibleCentre(i: Insets, bottom = i.bottom): [number, number] {
  return [(i.left - i.right) / 2, (i.top - bottom) / 2];
}

/** Whether a point on screen is hidden by, or too close to, the page chrome. */
export function hiddenByChrome(
  at: { x: number; y: number },
  box: { width: number; height: number },
  i: Insets,
): boolean {
  return at.y > box.height - i.bottom - 40 || at.y < i.top + 20 || at.x < i.left + 20 || at.x > box.width - i.right - 20;
}

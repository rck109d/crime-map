/**
 * The shareable link: every view is written to the URL's #fragment, so a copied
 * address reopens the same dates, filters, tab and map position.
 *
 *   r   range: a preset id ("90d") or "YYYY-MM-DD_YYYY-MM-DD"
 *   g   categories shown, one 0/1 digit per group (left out when all are on)
 *   o   offense codes, comma-separated
 *   a   area, "kind:name" (nhood, npu or zone)
 *   p   drawn area, "lng,lat;lng,lat;..."
 *   s   street name
 *   f / fv / p1   firearm / family violence / Part I only, as "1"
 *   m   "density" (points is the default)
 *   t   "trends" or "areas" (overview is the default)
 *   v   map position, "lat,lng,zoom"
 *
 * Defaults are left out, and links already shared must keep working, so the
 * keys and their formats never change; new state gets new keys.
 */
import { areaNames } from "./data/areas";
import type { Calendar } from "./data/dates";
import type { AreaKind } from "./data/filter";
import type { Manifest } from "./data/types";
import type { DayRange, LngLat, MapMode, Preset, Tab } from "./appState";

export interface MapPosition {
  lng: number;
  lat: number;
  zoom: number;
}

/** Everything a link carries. */
export interface LinkState {
  range: DayRange;
  groups: boolean[];
  offenses: number[];
  area: { kind: AreaKind; id: number } | null;
  polygon: LngLat[] | null;
  /** A street, by name: turning it back into addresses needs the search index. */
  street: string | null;
  firearm: boolean;
  family: boolean;
  part1: boolean;
  mode: MapMode;
  tab: Tab;
  view: MapPosition | null;
}

/**
 * What a link asks for. Only what it validly sets is present; everything else
 * keeps its default. A range is a preset still to be resolved against the
 * data's last day, or custom day indexes (NaN for a date that does not parse).
 */
export interface ParsedLink {
  range?: Exclude<Preset, "custom"> | { d0: number; d1: number };
  groups?: boolean[];
  offenses?: number[];
  area?: { kind: AreaKind; id: number };
  polygon?: LngLat[];
  street?: string;
  firearm?: true;
  family?: true;
  part1?: true;
  mode?: "density";
  tab?: "trends" | "areas";
  view?: MapPosition;
}

const PRESET_IDS: readonly string[] = ["7d", "30d", "90d", "ytd", "1y", "all"];
const AREA_KINDS: readonly string[] = ["nhood", "npu", "zone"];

function params(hash: string): URLSearchParams {
  return new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
}

/** The map position in a link. Needs no data, so the map can open there straight away. */
export function parseView(hash: string): MapPosition | null {
  const v = params(hash).get("v")?.split(",").map(Number);
  return v && v.length === 3 && v.every(Number.isFinite) ? { lat: v[0], lng: v[1], zoom: v[2] } : null;
}

/**
 * Limits on what a link may carry. Drawing takes a tap per vertex, so no real
 * area comes near these; they stop a crafted link from freezing the page,
 * since every incident is tested against the polygon.
 */
export const MAX_POLYGON_POINTS = 500;
export const MAX_STREET_LENGTH = 200;

export function parseLink(hash: string, m: Manifest, cal: Calendar): ParsedLink {
  const q = params(hash);
  const link: ParsedLink = {};
  const g = q.get("g");
  if (g && /^[01]{4}$/.test(g)) link.groups = [...g].map((c) => c === "1");
  const o = q.get("o");
  if (o) {
    const codes = new Set(o.split(","));
    link.offenses = m.offenses.flatMap((info, i) => (codes.has(info.code) ? [i] : []));
  }
  const a = q.get("a");
  if (a) {
    const [kind, ...rest] = a.split(":");
    if (AREA_KINDS.includes(kind)) {
      const id = areaNames(m, kind as AreaKind).indexOf(rest.join(":"));
      if (id >= 0) link.area = { kind: kind as AreaKind, id };
    }
  }
  const p = q.get("p");
  if (p && p.split(";", MAX_POLYGON_POINTS + 1).length <= MAX_POLYGON_POINTS) {
    const ring = p.split(";").map((pair) => pair.split(",").map(Number) as LngLat);
    if (ring.length >= 3 && ring.every((c) => c.length === 2 && c.every(Number.isFinite))) link.polygon = ring;
  }
  const s = q.get("s");
  if (s && s.length <= MAX_STREET_LENGTH) link.street = s;
  if (q.get("f") === "1") link.firearm = true;
  if (q.get("fv") === "1") link.family = true;
  if (q.get("p1") === "1") link.part1 = true;
  if (q.get("m") === "density") link.mode = "density";
  const t = q.get("t");
  if (t === "trends" || t === "areas") link.tab = t;
  const view = parseView(hash);
  if (view) link.view = view;
  const r = q.get("r");
  if (r) {
    if (PRESET_IDS.includes(r)) link.range = r as Exclude<Preset, "custom">;
    const custom = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/.exec(r);
    if (custom) link.range = { d0: cal.dayOf(custom[1]), d1: cal.dayOf(custom[2]) };
  }
  return link;
}

/** The fragment (without "#") for a view. */
export function formatLink(state: LinkState, m: Manifest, cal: Calendar): string {
  const q = new URLSearchParams();
  const r = state.range;
  q.set("r", r.preset === "custom" ? `${cal.iso(r.d0)}_${cal.iso(r.d1)}` : r.preset);
  if (!state.groups.every(Boolean)) q.set("g", state.groups.map((b) => (b ? "1" : "0")).join(""));
  if (state.offenses.length) q.set("o", state.offenses.map((i) => m.offenses[i].code).join(","));
  if (state.area) q.set("a", `${state.area.kind}:${areaNames(m, state.area.kind)[state.area.id]}`);
  if (state.polygon) q.set("p", state.polygon.map(([x, y]) => `${x.toFixed(5)},${y.toFixed(5)}`).join(";"));
  if (state.street) q.set("s", state.street);
  if (state.firearm) q.set("f", "1");
  if (state.family) q.set("fv", "1");
  if (state.part1) q.set("p1", "1");
  if (state.mode !== "points") q.set("m", state.mode);
  if (state.tab !== "overview") q.set("t", state.tab);
  if (state.view) {
    q.set("v", `${state.view.lat.toFixed(4)},${state.view.lng.toFixed(4)},${state.view.zoom.toFixed(2)}`);
  }
  // Keep the link readable: these characters are safe unescaped in a fragment.
  return q.toString().replace(/%2C/g, ",").replace(/%3A/g, ":").replace(/%3B/g, ";");
}

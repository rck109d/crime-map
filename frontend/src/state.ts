import { batch, computed, effect, signal } from "@preact/signals";
import { coverageSpans, type Span } from "./data/coverage";
import { makeCalendar, type Calendar } from "./data/dates";
import { summarizeAsync, shareWithWorker } from "./data/compute";
import { incidentsByAddress, summarize, type AreaKind, type Filters, type Summary } from "./data/filter";
import { combineYears } from "./data/format";
import { makeGeo, type Geo } from "./data/geo";
import { loadManifest, loadSearchIndex, loadYear } from "./data/load";
import { streetFilter, type StreetFilter } from "./data/search";
import {
  FLAG_FAMILY,
  FLAG_FIREARM,
  FLAG_PART1,
  GROUP_COUNT,
  type Manifest,
  type PointColumns,
  type Points,
} from "./data/types";
import type { ThemeName } from "./theme";
import { formatLink, parseLink, parseView, type LinkState, type MapPosition, type ParsedLink } from "./url";

export type Preset = "7d" | "30d" | "90d" | "ytd" | "1y" | "all" | "custom";
export interface DayRange {
  preset: Preset;
  d0: number;
  d1: number;
}
export type MapMode = "points" | "density";
export type Tab = "overview" | "trends" | "areas";
export type ThemePref = "auto" | ThemeName;
export type LngLat = [number, number];

export interface Selection {
  rows: number[];
  /**
   * "spot": everything within reach of a tap. "cell": one density hexagon.
   * "address": one searched address. "place": around a place found by an outside search.
   */
  kind: "spot" | "cell" | "address" | "place";
  /** For a density cell: the hexagon the rows were taken from. */
  ring?: LngLat[];
  /** For everything else: the circle the rows were taken from, or that marks the spot. */
  circle?: { center: LngLat; meters: number };
  /** A point inside it, for keeping it in view. */
  at: LngLat;
  /** For an address or place: its name. For an address: its id. */
  label?: string;
  address?: number;
  /** Incidents ever recorded at that address, to explain an empty result. */
  known?: number;
  /** The list this one was opened from, for the back arrow to return to. */
  previous?: Selection;
}

export const PRESETS: { id: Exclude<Preset, "custom">; label: string }[] = [
  { id: "7d", label: "Last 7 days" },
  { id: "30d", label: "Last 30 days" },
  { id: "90d", label: "Last 90 days" },
  { id: "ytd", label: "This year" },
  { id: "1y", label: "Last 12 months" },
  { id: "all", label: "All data" },
];

// --- loaded data -----------------------------------------------------------
export const manifest = signal<Manifest | null>(null);
export const points = signal<Points | null>(null);

/**
 * Where loading stands. Every change goes through `start`, `setRange` and
 * `dismissLoadFailure`, so each state below is the only one the UI can be in:
 *
 *   starting ─▶ loading ─▶ ready ◀─▶ loading
 *      │           │         ▲
 *      ▼           ▼         │ dismissLoadFailure (data from before is still shown)
 *   failed ◀───────┴─────────┘
 *
 * "failed" with `retry: null` means the manifest itself did not load, so only a
 * page reload can help; otherwise `retry` is the range to ask for again.
 */
export type LoadStatus =
  | { phase: "starting" }
  | { phase: "ready" }
  | { phase: "loading"; range: DayRange }
  | { phase: "failed"; message: string; retry: DayRange | null };
export const loadStatus = signal<LoadStatus>({ phase: "starting" });
/** True while the files for a newly requested date range are downloading. */
export const busy = computed(() => loadStatus.value.phase === "loading");

export const calendar = computed<Calendar | null>(() =>
  manifest.value ? makeCalendar(manifest.value.epoch) : null,
);
export const geo = computed<Geo | null>(() => (manifest.value ? makeGeo(manifest.value) : null));
/** Report-date spans the data covers, as day indexes. */
export const spans = computed<Span[]>(() =>
  manifest.value && calendar.value ? coverageSpans(manifest.value, calendar.value) : [],
);
export const lastDay = computed(() =>
  manifest.value && calendar.value ? calendar.value.dayOf(manifest.value.through) : 0,
);

// --- filters ---------------------------------------------------------------
/** The range the data on screen covers. */
export const applied = signal<DayRange>({ preset: "90d", d0: 0, d1: 0 });
/** The range being loaded, or else the one shown: what the date chip names. */
export const requested = computed<DayRange>(() => {
  const s = loadStatus.value;
  return s.phase === "loading" ? s.range : applied.value;
});
export const groupsOn = signal<boolean[]>(Array(GROUP_COUNT).fill(true));
export const offenseSel = signal<number[]>([]);
export const area = signal<{ kind: AreaKind; id: number } | null>(null);
export const polygon = signal<LngLat[] | null>(null);
/** Limit to one street, picked in search. */
export const street = signal<StreetFilter | null>(null);
export const firearmOnly = signal(false);
export const familyOnly = signal(false);
/** UCR Part I offenses only: one switch standing in for a fixed list of serious offenses. */
export const part1Only = signal(false);

// --- view ------------------------------------------------------------------
export const mode = signal<MapMode>("points");
export const tab = signal<Tab>("overview");
export const areaKind = signal<AreaKind>("nhood");
/** Smoothing radius in days; -1 picks one to suit the range length. */
export const smoothing = signal(-1);
export const selection = signal<Selection | null>(null);
/** Vertices of an area being drawn, or null when not drawing. */
export const drawing = signal<LngLat[] | null>(null);
export const themePref = signal<ThemePref>(readPref());
const systemDark = signal(matchDark()?.matches ?? false);
export const theme = computed<ThemeName>(() =>
  themePref.value === "auto" ? (systemDark.value ? "dark" : "light") : themePref.value,
);
/** Map position; the starting value comes straight from the URL so the map can open there. */
export const mapView = signal<MapPosition | null>(parseView(location.hash));

function matchDark() {
  return typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
}
matchDark()?.addEventListener("change", (e) => (systemDark.value = e.matches));

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem("theme");
    return v === "light" || v === "dark" ? v : "auto";
  } catch {
    return "auto";
  }
}
export function setThemePref(pref: ThemePref) {
  themePref.value = pref;
  try {
    if (pref === "auto") localStorage.removeItem("theme");
    else localStorage.setItem("theme", pref);
  } catch {
    // Storage can be unavailable (private mode); the choice then lasts for this visit.
  }
}

// --- derived ---------------------------------------------------------------
export const filters = computed<Filters | null>(() => {
  const g = geo.value;
  if (!g) return null;
  const sel = offenseSel.value;
  const poly = polygon.value;
  const st = street.value;
  let addresses: Uint8Array | null = null;
  if (st) {
    addresses = new Uint8Array(st.ids.reduce((max, id) => Math.max(max, id), 0) + 1);
    for (const id of st.ids) addresses[id] = 1;
  }
  return {
    d0: applied.value.d0,
    d1: applied.value.d1,
    groups: groupsOn.value,
    offenses: sel.length ? new Set(sel) : null,
    area: area.value,
    polygon: poly ? poly.map(([lng, lat]) => [g.x(lng), g.y(lat)] as const) : null,
    addresses,
    requireFlags:
      (firearmOnly.value ? FLAG_FIREARM : 0) |
      (familyOnly.value ? FLAG_FAMILY : 0) |
      (part1Only.value ? FLAG_PART1 : 0),
  };
});

/** The latest summary, with the table its row indexes refer to. */
const counted = signal<{ points: Points; summary: Summary } | null>(null);

/**
 * Counts under the current filters. A new table (another date range) is
 * counted at once, here, so the summary never refers to rows of a table that
 * is no longer shown. Filter changes on the same table are counted in a worker
 * when there is one: until its answer comes, the previous summary stays up.
 */
export const summary = computed<Summary | null>(() => {
  const c = counted.value;
  return c && c.points === points.value ? c.summary : null;
});

let countToken = 0;
effect(() => {
  const m = manifest.value;
  const p = points.value;
  const f = filters.value;
  const token = ++countToken;
  if (!m || !p || !f) {
    counted.value = null;
    return;
  }
  const sizes = { offenses: m.offenses.length, nhoods: m.nhoods.length, npus: m.npus.length, zones: m.zones.length };
  const previous = counted.peek();
  if (!shareWithWorker(p) || !previous || previous.points !== p) {
    counted.value = { points: p, summary: summarize(p, f, sizes) };
    return;
  }
  void summarizeAsync(p, f, sizes).then((s) => {
    // Only the newest request's answer is shown.
    if (token === countToken) counted.value = { points: p, summary: s };
  });
});

/** Visible incidents per address id, for the "other incidents at this address" links. */
export const addressCounts = computed<Uint32Array | null>(() => {
  const p = points.value;
  const s = summary.value;
  return p && s ? incidentsByAddress(p, s) : null;
});

export const activeFilterCount = computed(
  () =>
    (offenseSel.value.length ? 1 : 0) +
    (area.value ? 1 : 0) +
    (polygon.value ? 1 : 0) +
    (street.value ? 1 : 0) +
    (firearmOnly.value ? 1 : 0) +
    (familyOnly.value ? 1 : 0) +
    (part1Only.value ? 1 : 0) +
    (groupsOn.value.every(Boolean) ? 0 : 1),
);

/** Add an offense to the offense filter, or take it out if it is already there. */
export function toggleOffense(id: number) {
  const next = new Set(offenseSel.value);
  if (!next.delete(id)) next.add(id);
  offenseSel.value = [...next].sort((a, b) => a - b);
}

export function clearFilters() {
  offenseSel.value = [];
  area.value = null;
  polygon.value = null;
  street.value = null;
  firearmOnly.value = false;
  familyOnly.value = false;
  part1Only.value = false;
  groupsOn.value = Array(GROUP_COUNT).fill(true);
}

// A selection points at rows of the current table under the current filters.
effect(() => {
  summary.value;
  selection.value = null;
});

// --- date range ------------------------------------------------------------
export function resolvePreset(preset: Exclude<Preset, "custom">): DayRange {
  const end = lastDay.value;
  const cal = calendar.value!;
  switch (preset) {
    case "7d":
      return { preset, d0: end - 6, d1: end };
    case "30d":
      return { preset, d0: end - 29, d1: end };
    case "90d":
      return { preset, d0: end - 89, d1: end };
    case "ytd":
      return { preset, d0: cal.dayOf(`${cal.year(end)}-01-01`), d1: end };
    case "1y":
      return { preset, d0: end - 364, d1: end };
    case "all":
      return { preset, d0: 0, d1: end };
  }
}

const yearCache = new Map<number, PointColumns>();
let loadToken = 0;

export async function setRange(range: DayRange) {
  const m = manifest.value;
  const cal = calendar.value;
  if (!m || !cal || !Number.isFinite(range.d0) || !Number.isFinite(range.d1)) return;
  const d1 = Math.min(Math.max(range.d1, 0), lastDay.value);
  const d0 = Math.min(Math.max(range.d0, 0), d1);
  const next = { preset: range.preset, d0, d1 };

  const available = new Set(m.years.map((y) => y.year));
  const needed: number[] = [];
  for (let y = cal.year(d0); y <= cal.year(d1); y++) if (available.has(y)) needed.push(y);
  const missing = needed.filter((y) => !yearCache.has(y));
  const token = ++loadToken;
  if (missing.length) {
    loadStatus.value = { phase: "loading", range: next };
    try {
      const loaded = await Promise.all(missing.map((y) => loadYear(m, y)));
      missing.forEach((y, i) => yearCache.set(y, loaded[i]));
    } catch (err) {
      if (token === loadToken) loadStatus.value = { phase: "failed", message: errorText(err), retry: next };
      return;
    }
    if (token !== loadToken) return; // a newer request superseded this one
  }
  batch(() => {
    // A superseded request can leave years in the cache that never reached the
    // table, so check the table itself rather than whether anything downloaded.
    const shown = points.value;
    if (!shown || needed.some((y) => !shown.years.includes(y))) points.value = combineYears(m, yearCache);
    loadStatus.value = { phase: "ready" };
    applied.value = next;
  });
}

/** Close a failed range load and carry on with the data already shown. */
export function dismissLoadFailure() {
  if (loadStatus.value.phase === "failed" && points.value) loadStatus.value = { phase: "ready" };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function start() {
  try {
    manifest.value = await loadManifest();
  } catch (err) {
    loadStatus.value = { phase: "failed", message: errorText(err), retry: null };
    return;
  }
  const link = parseLink(location.hash, manifest.value, calendar.value!);
  applyLink(link);
  const r = link.range;
  const fromLink: DayRange | null = !r ? null : typeof r === "string" ? resolvePreset(r) : { preset: "custom", ...r };
  const valid = fromLink && Number.isFinite(fromLink.d0) && Number.isFinite(fromLink.d1);
  await setRange(valid ? fromLink : resolvePreset("90d"));
  // A street in the link needs the search index to turn its name into addresses.
  if (link.street) {
    try {
      street.value = streetFilter(await loadSearchIndex(manifest.value), link.street);
    } catch {
      // Without the index the link still opens, just without its street filter.
    }
  }
  urlReady = true;
}

// --- shareable URL (format in url.ts) --------------------------------------
let urlReady = false;

/** Set the filters and view a link asks for. The range and street are loaded by `start`. */
function applyLink(link: ParsedLink) {
  if (link.groups) groupsOn.value = link.groups;
  if (link.offenses) offenseSel.value = link.offenses;
  if (link.area) {
    area.value = link.area;
    areaKind.value = link.area.kind;
  }
  if (link.polygon) polygon.value = link.polygon;
  if (link.firearm) firearmOnly.value = true;
  if (link.family) familyOnly.value = true;
  if (link.part1) part1Only.value = true;
  if (link.mode) mode.value = link.mode;
  if (link.tab) tab.value = link.tab;
}

effect(() => {
  const m = manifest.value;
  const cal = calendar.value;
  // Read every signal the URL reflects, so changes to any of them re-run this.
  const state: LinkState = {
    range: applied.value,
    groups: groupsOn.value,
    offenses: offenseSel.value,
    area: area.value,
    polygon: polygon.value,
    street: street.value?.name ?? null,
    firearm: firearmOnly.value,
    family: familyOnly.value,
    part1: part1Only.value,
    mode: mode.value,
    tab: tab.value,
    view: mapView.value,
  };
  if (!urlReady || !m || !cal) return;
  history.replaceState(null, "", `#${formatLink(state, m, cal)}`);
});

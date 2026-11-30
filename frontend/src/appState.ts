/**
 * The app's state, as a factory: every signal, derived value, and action the
 * UI uses, built from the services it is given. Nothing here touches a browser
 * global, so a test can make as many independent instances as it likes, each
 * with its own fake data, URL, storage, and clock-free compute.
 *
 * state.ts makes the one instance the page uses, from the browser's services.
 */
import { batch, computed, effect, signal } from "@preact/signals";
import type { Compute } from "./data/compute";
import { coverageSpans, type Span } from "./data/coverage";
import { makeCalendar, type Calendar } from "./data/dates";
import { incidentsByAddress, summarize, type AreaKind, type Filters, type Summary } from "./data/filter";
import { combineYears } from "./data/format";
import { makeGeo, type Geo } from "./data/geo";
import type { Loader } from "./data/load";
import { streetFilter, type SearchIndex, type StreetFilter } from "./data/search";
import {
  FLAG_FAMILY,
  FLAG_FIREARM,
  FLAG_PART1,
  GROUP_COUNT,
  type Manifest,
  type MonthDetail,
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

/** A string store that may be missing or refuse writes (private browsing); errors are swallowed. */
export interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
}

/** The URL fragment the shareable link lives in, without its leading "#". */
export interface LinkLocation {
  read(): string;
  replace(fragment: string): void;
}

/** A media query to follow, such as the system's colour scheme. */
export interface MediaQueryLike {
  readonly matches: boolean;
  addEventListener(type: "change", listener: (e: { matches: boolean }) => void): void;
  removeEventListener(type: "change", listener: (e: { matches: boolean }) => void): void;
}

/** Everything the app state needs from outside itself. */
export interface AppDeps {
  loader: Loader;
  compute: Compute;
  link: LinkLocation;
  storage: KeyValueStore;
  /** "(prefers-color-scheme: dark)", or null where there is no such query. */
  darkScheme: MediaQueryLike | null;
}

const THEME_KEY = "theme";

/** A store that remembers nothing, for where there is no storage. */
export const NO_STORAGE: KeyValueStore = { get: () => null, set: () => {} };

/** A Storage (localStorage) that never throws: it may be unavailable, full, or blocked. */
export function safeStorage(open: () => Storage | null | undefined): KeyValueStore {
  return {
    get(key) {
      try {
        return open()?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        const s = open();
        if (value === null) s?.removeItem(key);
        else s?.setItem(key, value);
      } catch {
        // The choice then lasts for this visit only.
      }
    },
  };
}

export function createAppState(deps: AppDeps) {
  const { loader, compute, link, storage, darkScheme } = deps;
  const disposers: (() => void)[] = [];

  // --- loaded data ---------------------------------------------------------
  const manifest = signal<Manifest | null>(null);
  const points = signal<Points | null>(null);
  const loadStatus = signal<LoadStatus>({ phase: "starting" });
  /** True while the files for a newly requested date range are downloading. */
  const busy = computed(() => loadStatus.value.phase === "loading");

  const calendar = computed<Calendar | null>(() => (manifest.value ? makeCalendar(manifest.value.epoch) : null));
  const geo = computed<Geo | null>(() => (manifest.value ? makeGeo(manifest.value) : null));
  /** Report-date spans the data covers, as day indexes. */
  const spans = computed<Span[]>(() =>
    manifest.value && calendar.value ? coverageSpans(manifest.value, calendar.value) : [],
  );
  const lastDay = computed(() =>
    manifest.value && calendar.value ? calendar.value.dayOf(manifest.value.through) : 0,
  );

  // --- filters -------------------------------------------------------------
  /** The range the data on screen covers. */
  const applied = signal<DayRange>({ preset: "90d", d0: 0, d1: 0 });
  /** The range being loaded, or else the one shown: what the date chip names. */
  const requested = computed<DayRange>(() => {
    const s = loadStatus.value;
    return s.phase === "loading" ? s.range : applied.value;
  });
  const groupsOn = signal<boolean[]>(Array(GROUP_COUNT).fill(true));
  const offenseSel = signal<number[]>([]);
  const area = signal<{ kind: AreaKind; id: number } | null>(null);
  const polygon = signal<LngLat[] | null>(null);
  /** Limit to one street, picked in search. */
  const street = signal<StreetFilter | null>(null);
  const firearmOnly = signal(false);
  const familyOnly = signal(false);
  /** UCR Part I offenses only: one switch standing in for a fixed list of serious offenses. */
  const part1Only = signal(false);

  // --- view ----------------------------------------------------------------
  const mode = signal<MapMode>("points");
  const tab = signal<Tab>("overview");
  const areaKind = signal<AreaKind>("nhood");
  /** Smoothing radius in days; -1 picks one to suit the range length. */
  const smoothing = signal(-1);
  const selection = signal<Selection | null>(null);
  /** Vertices of an area being drawn, or null when not drawing. */
  const drawing = signal<LngLat[] | null>(null);

  const savedTheme = storage.get(THEME_KEY);
  const themePref = signal<ThemePref>(savedTheme === "light" || savedTheme === "dark" ? savedTheme : "auto");
  const systemDark = signal(darkScheme?.matches ?? false);
  if (darkScheme) {
    const follow = (e: { matches: boolean }) => (systemDark.value = e.matches);
    darkScheme.addEventListener("change", follow);
    disposers.push(() => darkScheme.removeEventListener("change", follow));
  }
  const theme = computed<ThemeName>(() =>
    themePref.value === "auto" ? (systemDark.value ? "dark" : "light") : themePref.value,
  );
  /** Map position; the starting value comes straight from the URL so the map can open there. */
  const mapView = signal<MapPosition | null>(parseView(`#${link.read()}`));

  function setThemePref(pref: ThemePref) {
    themePref.value = pref;
    storage.set(THEME_KEY, pref === "auto" ? null : pref);
  }

  // --- derived -------------------------------------------------------------
  const filters = computed<Filters | null>(() => {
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
        (firearmOnly.value ? FLAG_FIREARM : 0) | (familyOnly.value ? FLAG_FAMILY : 0) | (part1Only.value ? FLAG_PART1 : 0),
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
  const summary = computed<Summary | null>(() => {
    const c = counted.value;
    return c && c.points === points.value ? c.summary : null;
  });

  let countToken = 0;
  disposers.push(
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
      if (!compute.shareWithWorker(p) || !previous || previous.points !== p) {
        counted.value = { points: p, summary: summarize(p, f, sizes) };
        return;
      }
      void compute.summarizeAsync(p, f, sizes).then((s) => {
        // Only the newest request's answer is shown.
        if (token === countToken) counted.value = { points: p, summary: s };
      });
    }),
  );

  /** Visible incidents per address id, for the "other incidents at this address" links. */
  const addressCounts = computed<Uint32Array | null>(() => {
    const p = points.value;
    const s = summary.value;
    return p && s ? incidentsByAddress(p, s) : null;
  });

  const activeFilterCount = computed(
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
  function toggleOffense(id: number) {
    const next = new Set(offenseSel.value);
    if (!next.delete(id)) next.add(id);
    offenseSel.value = [...next].sort((a, b) => a - b);
  }

  function clearFilters() {
    batch(() => {
      offenseSel.value = [];
      area.value = null;
      polygon.value = null;
      street.value = null;
      firearmOnly.value = false;
      familyOnly.value = false;
      part1Only.value = false;
      groupsOn.value = Array(GROUP_COUNT).fill(true);
    });
  }

  // A selection points at rows of the current table under the current filters.
  disposers.push(
    effect(() => {
      summary.value;
      selection.value = null;
    }),
  );

  // --- date range ----------------------------------------------------------
  function resolvePreset(preset: Exclude<Preset, "custom">): DayRange {
    const end = lastDay.value;
    const cal = calendar.value;
    if (!cal) throw new Error("resolvePreset needs the manifest to be loaded");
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

  async function setRange(range: DayRange) {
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
        const loaded = await Promise.all(missing.map((y) => loader.loadYear(m, y)));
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
  function dismissLoadFailure() {
    if (loadStatus.value.phase === "failed" && points.value) loadStatus.value = { phase: "ready" };
  }

  // --- other files ---------------------------------------------------------
  function requireManifest(): Manifest {
    const m = manifest.value;
    if (!m) throw new Error("the manifest has not loaded");
    return m;
  }

  /** The street and address index, fetched the first time it is needed. */
  function searchIndex(): Promise<SearchIndex> {
    return loader.loadSearchIndex(requireManifest());
  }

  /** One month's addresses, times and report numbers, fetched the first time they are needed. */
  function monthDetail(month: string): Promise<MonthDetail> {
    return loader.loadDetail(requireManifest(), month);
  }

  // --- start-up and the shareable URL (format in url.ts) --------------------
  let urlReady = false;

  async function start() {
    try {
      manifest.value = await loader.loadManifest();
    } catch (err) {
      loadStatus.value = { phase: "failed", message: errorText(err), retry: null };
      return;
    }
    const parsed = parseLink(`#${link.read()}`, manifest.value, calendar.value!);
    applyLink(parsed);
    const r = parsed.range;
    const fromLink: DayRange | null = !r ? null : typeof r === "string" ? resolvePreset(r) : { preset: "custom", ...r };
    const valid = fromLink && Number.isFinite(fromLink.d0) && Number.isFinite(fromLink.d1);
    await setRange(valid ? fromLink : resolvePreset("90d"));
    // A street in the link needs the search index to turn its name into addresses.
    if (parsed.street) {
      try {
        street.value = streetFilter(await searchIndex(), parsed.street);
      } catch {
        // Without the index the link still opens, just without its street filter.
      }
    }
    // From here on, every change is written back to the URL.
    urlReady = true;
  }

  /** Set the filters and view a link asks for. The range and street are loaded by `start`. */
  function applyLink(parsed: ParsedLink) {
    batch(() => {
      if (parsed.groups) groupsOn.value = parsed.groups;
      if (parsed.offenses) offenseSel.value = parsed.offenses;
      if (parsed.area) {
        area.value = parsed.area;
        areaKind.value = parsed.area.kind;
      }
      if (parsed.polygon) polygon.value = parsed.polygon;
      if (parsed.firearm) firearmOnly.value = true;
      if (parsed.family) familyOnly.value = true;
      if (parsed.part1) part1Only.value = true;
      if (parsed.mode) mode.value = parsed.mode;
      if (parsed.tab) tab.value = parsed.tab;
    });
  }

  const linkState = computed<LinkState>(() => ({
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
  }));

  function writeLink() {
    const m = manifest.peek();
    const cal = calendar.peek();
    if (!urlReady || !m || !cal) return;
    const next = formatLink(linkState.peek(), m, cal);
    if (next !== link.read()) link.replace(next);
  }

  disposers.push(
    effect(() => {
      // Read everything the URL reflects, so a change to any of it re-runs this.
      linkState.value;
      writeLink();
    }),
  );

  /** Stop following the system theme and the state's effects. For tests and hot reload. */
  function dispose() {
    while (disposers.length) disposers.pop()!();
  }

  return {
    // loaded data
    manifest,
    points,
    loadStatus,
    busy,
    calendar,
    geo,
    spans,
    lastDay,
    // filters
    applied,
    requested,
    groupsOn,
    offenseSel,
    area,
    polygon,
    street,
    firearmOnly,
    familyOnly,
    part1Only,
    // view
    mode,
    tab,
    areaKind,
    smoothing,
    selection,
    drawing,
    themePref,
    theme,
    mapView,
    // derived
    filters,
    summary,
    addressCounts,
    activeFilterCount,
    // actions
    setThemePref,
    toggleOffense,
    clearFilters,
    resolvePreset,
    setRange,
    dismissLoadFailure,
    start,
    searchIndex,
    monthDetail,
    binHexAsync: compute.binHexAsync,
    storage,
    dispose,
  };
}

export type AppState = ReturnType<typeof createAppState>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

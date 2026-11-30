/**
 * The page's one app state, built from the browser's services (see
 * appState.ts for what each part means). Components import from here; tests
 * build their own instances with createAppState and fake services instead.
 */
import { createAppState, safeStorage, type LinkLocation, type MediaQueryLike } from "./appState";
import { compute } from "./data/compute";
import { loader } from "./data/load";

const browserLink: LinkLocation = {
  read: () => (typeof location === "undefined" ? "" : location.hash.replace(/^#/, "")),
  replace: (fragment) => history.replaceState(null, "", `#${fragment}`),
};

function darkScheme(): MediaQueryLike | null {
  return typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
}

export const app = createAppState({
  loader,
  compute,
  link: browserLink,
  storage: safeStorage(() => (typeof localStorage === "undefined" ? null : localStorage)),
  darkScheme: darkScheme(),
});

export const {
  manifest,
  points,
  loadStatus,
  busy,
  calendar,
  geo,
  spans,
  lastDay,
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
  mode,
  tab,
  areaKind,
  smoothing,
  selection,
  drawing,
  themePref,
  theme,
  mapView,
  filters,
  summary,
  addressCounts,
  activeFilterCount,
  setThemePref,
  toggleOffense,
  clearFilters,
  resolvePreset,
  setRange,
  dismissLoadFailure,
  start,
  searchIndex,
  monthDetail,
  binHexAsync,
  storage,
} = app;

export { PRESETS } from "./appState";
export type { DayRange, LngLat, LoadStatus, MapMode, Preset, Selection, Tab, ThemePref } from "./appState";

/**
 * A stand-in for the state.ts module in component tests, built on the golden
 * site so components render real-shaped data:
 *
 *   vi.mock("../state", () => import("../test/stateModule").then((m) => m.stateModule()));
 *
 * Each test file gets its own instance (Vitest isolates modules per file);
 * import `app` from "../state" to drive it, and `goldenApp.reset()` between tests.
 */
import { batch } from "@preact/signals";
import { PRESETS } from "../appState";
import type { Loader } from "../data/load";
import { GROUP_COUNT } from "../data/types";
import { inPlaceCompute, memoryLink, memoryStorage, testApp, type TestApp } from "./fakes";
import { diskLoader, GOLDEN_SITE } from "./site";

export interface GoldenApp extends TestApp {
  /** Every file the app asked for, with its cache-busting version. */
  fetched: string[];
  /** While true, every request fails as it would with no connection. */
  offline: boolean;
  /** Back to the starting filters and view, keeping the loaded data, and back online. */
  reset(): void;
}

export function goldenApp(): GoldenApp {
  const fetched: string[] = [];
  const disk = diskLoader(GOLDEN_SITE, fetched);
  const state = { offline: false };
  const online =
    <A extends unknown[], R>(load: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      state.offline ? Promise.reject(new TypeError("Failed to fetch")) : load(...args);
  const loader: Loader = {
    loadManifest: online(disk.loadManifest),
    loadYear: online(disk.loadYear),
    loadDetail: online(disk.loadDetail),
    loadSearchIndex: online(disk.loadSearchIndex),
  };
  const app = testApp({
    loader: loader as never,
    compute: inPlaceCompute(),
    link: memoryLink(),
    storage: memoryStorage(),
  });
  // Defined, not assigned: Object.assign would copy the getter's value, not the accessor.
  Object.defineProperty(app, "offline", {
    get: () => state.offline,
    set: (value: boolean) => (state.offline = value),
  });
  return Object.assign(app as TestApp & { offline: boolean }, {
    fetched,
    reset() {
      state.offline = false;
      batch(() => {
        app.clearFilters();
        app.selection.value = null;
        app.drawing.value = null;
        app.tab.value = "overview";
        app.mode.value = "points";
        app.groupsOn.value = Array(GROUP_COUNT).fill(true);
      });
    },
  });
}

/** Everything state.ts exports, from one golden-site app. */
export function stateModule() {
  const app = goldenApp();
  return { ...app, app, PRESETS };
}

/**
 * What every end-to-end test runs inside:
 *
 * - The site's data comes from the golden build (testdata/site/), whatever the
 *   preview server would serve, so counts never change from one day to the next.
 * - The basemap is a one-layer style served here, and the place-search services
 *   answer from canned JSON. Any other outside request fails the test: the
 *   suite never touches the network.
 * - Any uncaught page error, or console error, fails the test.
 *
 * `golden` is the app's own state, run in Node over the same files, to say
 * what the page should show for a given link.
 */
import { test as base, expect, type Page, type Route } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createAppState } from "../src/appState";
import { createCompute } from "../src/data/compute";
import { memoryLink, memoryStorage } from "../src/test/fakes";
import { diskLoader, GOLDEN_SITE } from "../src/test/site";

/** A basemap with nothing to fetch: just a background. */
const BASEMAP_STYLE = {
  version: 8,
  name: "e2e",
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#e8e6e1" } }],
};

export const PIEDMONT_PARK = { name: "Piedmont Park", lng: -84.3733, lat: 33.7851 };
const PHOTON = {
  features: [
    {
      geometry: { coordinates: [PIEDMONT_PARK.lng, PIEDMONT_PARK.lat] },
      properties: { name: PIEDMONT_PARK.name, city: "Atlanta", osm_value: "park" },
    },
  ],
};
const NOMINATIM = [
  {
    lat: String(PIEDMONT_PARK.lat),
    lon: String(PIEDMONT_PARK.lng),
    name: PIEDMONT_PARK.name,
    display_name: `${PIEDMONT_PARK.name}, Atlanta, Georgia`,
  },
];

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });

export interface Network {
  /** Outside requests made, by host. */
  outside: string[];
  /** Data files requested, by path under data/ (without the version). */
  data: string[];
  /** Make the next requests for this data file fail with HTTP 503. */
  failData(path: string, times?: number): void;
}

/** What the app's state, given this link, computes over the golden data. */
export async function golden(fragment = "") {
  const app = createAppState({
    loader: diskLoader(GOLDEN_SITE),
    compute: createCompute({ createWorker: () => null }),
    link: memoryLink(fragment),
    storage: memoryStorage(),
    darkScheme: null,
  });
  await app.start();
  return app;
}

/** The big number at the top of the panel, as the page formats it. */
export const headline = (page: Page) => page.locator(".headline-count strong");

export const fmt = (n: number) => n.toLocaleString("en-US");

export interface Errors {
  /** Errors logged so far. */
  readonly logged: string[];
  /** Expect console errors matching this in this test (a failed request the test staged, say). */
  allow(pattern: RegExp): void;
}

export const test = base.extend<{ network: Network; errors: Errors }>({
  errors: [
    async ({ page }, use) => {
      const logged: string[] = [];
      const allowed: RegExp[] = [];
      page.on("pageerror", (err) => logged.push(`page error: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error") logged.push(`console error: ${msg.text()}`);
      });
      await use({ logged, allow: (pattern) => void allowed.push(pattern) });
      // Uncaught exceptions are never allowed; only console errors a test expects.
      const unexpected = logged.filter((e) => e.startsWith("page error") || !allowed.some((p) => p.test(e)));
      expect(unexpected, "the page logged errors").toEqual([]);
    },
    { auto: true },
  ],

  network: [
    async ({ context }, use) => {
      const network: Network & { failing: Map<string, number> } = {
        outside: [],
        data: [],
        failing: new Map(),
        failData(path, times = 1) {
          network.failing.set(path, times);
        },
      };
      await context.route(
        (url) => url.hostname !== "localhost",
        async (route) => {
          const url = new URL(route.request().url());
          network.outside.push(url.hostname);
          if (url.hostname === "tiles.openfreemap.org") return json(route, BASEMAP_STYLE);
          if (url.hostname === "photon.komoot.io") return json(route, PHOTON);
          if (url.hostname === "nominatim.openstreetmap.org") return json(route, NOMINATIM);
          return route.abort("blockedbyclient");
        },
      );
      await context.route(/\/data\/[^?]+/, async (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname.replace(/^.*\/data\//, "");
        network.data.push(path);
        const failures = network.failing.get(path) ?? 0;
        if (failures > 0) {
          network.failing.set(path, failures - 1);
          return route.fulfill({ status: 503, body: "unavailable" });
        }
        try {
          const body = await readFile(GOLDEN_SITE + path);
          // The golden points files are gzipped bytes, served as is (no Content-Encoding), as GitHub Pages does.
          const contentType = path.endsWith(".json") ? "application/json" : "application/octet-stream";
          return route.fulfill({ status: 200, contentType, body });
        } catch {
          return route.fulfill({ status: 404, body: "not found" });
        }
      });
      await use(network);
      const unexpected = network.outside.filter(
        (host) => !["tiles.openfreemap.org", "photon.komoot.io", "nominatim.openstreetmap.org"].includes(host),
      );
      expect(unexpected, "requests to unexpected outside hosts").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Open the app at a link and wait until it has counted. */
export async function openAt(page: Page, fragment = "") {
  await page.goto(fragment ? `./#${fragment}` : "./");
  await expect(headline(page)).not.toHaveText("–");
  await expect(page.locator(".headline.stale")).toHaveCount(0);
}

/** On a phone the panel is a sheet that opens peeking; raise it so its contents are laid out. */
export async function showPanel(page: Page) {
  const expand = page.getByRole("button", { name: "Expand panel" });
  if ((page.viewportSize()?.width ?? 1280) < 880) await expand.click();
}

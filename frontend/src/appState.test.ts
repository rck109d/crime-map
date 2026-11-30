import { afterEach, describe, expect, it } from "vitest";
import { NO_STORAGE, safeStorage, type DayRange } from "./appState";
import { createCompute } from "./data/compute";
import type { SearchIndex } from "./data/search";
import { FLAG_FIREARM } from "./data/types";
import { fakeMediaQuery, inProcessWorker, memoryLink, memoryStorage, settle, testApp, type TestApp } from "./test/fakes";
import { oneRow, table, testManifest } from "./test/fixtures";

const manifest = testManifest({
  count: 4,
  years: [
    { year: 2021, count: 2, months: [{ month: "2021-01", count: 2 }] },
    { year: 2022, count: 2, months: [{ month: "2022-01", count: 2 }] },
  ],
});
/** For staged loads, whose years hold one row each. */
const oneEach = testManifest({
  count: 2,
  years: [
    { year: 2021, count: 1, months: [{ month: "2021-01", count: 1 }] },
    { year: 2022, count: 1, months: [{ month: "2022-01", count: 1 }] },
  ],
});
// 2022-01-01 is day 365; the data runs through day 367.
const y2021 = table([
  [0, 100, 100, 0, 1, 1, 1, FLAG_FIREARM, 13, 5, 7],
  [3, 5000, 5000, 1, 2, 2, 1, 0, 9, 1, 8],
]);
const y2022 = table([
  [366, 120, 110, 0, 1, 1, 1, 0, 22, 0, 7],
  [367, 9000, 9000, 1, 2, 2, 1, 0, 23, 0, 9],
]);
const years = new Map([
  [2021, y2021],
  [2022, y2022],
]);

const apps: TestApp[] = [];
function make(...args: Parameters<typeof testApp>): TestApp {
  const app = testApp(...args);
  apps.push(app);
  return app;
}
afterEach(() => {
  while (apps.length) apps.pop()!.dispose();
});

async function started(link = "", extra: Parameters<typeof testApp>[0] = {}) {
  const app = make({ content: { manifest, years }, link: memoryLink(link), ...extra });
  await app.start();
  return app;
}

describe("start-up", () => {
  it("loads the manifest, then the last 90 days", async () => {
    const app = await started();
    expect(app.loadStatus.value).toEqual({ phase: "ready" });
    expect(app.applied.value).toEqual({ preset: "90d", d0: 367 - 89, d1: 367 });
    expect(app.deps.loader.calls).toEqual(["manifest", "year:2021", "year:2022"]);
    expect(app.summary.value?.total).toBe(2); // only 2022's rows fall in the last 90 days
  });

  it("reports a manifest that will not load, with nothing to retry", async () => {
    const app = make({ content: { manifest, years } });
    app.deps.loader.failNext("manifest", "offline");
    await app.start();
    expect(app.loadStatus.value).toEqual({ phase: "failed", message: "offline", retry: null });
    expect(app.points.value).toBeNull();
  });

  it("opens the dates, filters and view a link names", async () => {
    const app = await started("r=2021-01-01_2021-01-04&g=1101&o=23C&a=nhood:Midtown&f=1&m=density&t=trends");
    expect(app.applied.value).toEqual({ preset: "custom", d0: 0, d1: 3 });
    expect(app.groupsOn.value).toEqual([true, true, false, true]);
    expect(app.offenseSel.value).toEqual([1]);
    expect(app.area.value).toEqual({ kind: "nhood", id: 1 });
    expect(app.areaKind.value).toBe("nhood");
    expect(app.firearmOnly.value).toBe(true);
    expect(app.mode.value).toBe("density");
    expect(app.tab.value).toBe("trends");
    expect(app.activeFilterCount.value).toBe(4);
  });

  it("falls back to 90 days when a link's dates do not parse", async () => {
    const app = await started("r=2021-02-30_nonsense");
    expect(app.applied.value.preset).toBe("90d");
  });

  it("resolves a street in a link through the search index", async () => {
    // Rows of [house number, x, y, count, address id].
    const index: SearchIndex = {
      streets: [{ n: "PEACHTREE ST NE", c: 3, a: [1000, 100, 100, 2, 7, 1100, 120, 110, 1, 8] }],
      crossings: [],
    };
    const app = await started("s=PEACHTREE ST NE", { content: { manifest, years, searchIndex: index } });
    expect(app.street.value?.name).toBe("PEACHTREE ST NE");
    expect(app.street.value?.ids).toEqual([7, 8]);
  });

  it("still opens a street link when the search index will not load", async () => {
    const app = make({ content: { manifest, years }, link: memoryLink("s=PEACHTREE ST NE") });
    app.deps.loader.failNext("search");
    await app.start();
    expect(app.loadStatus.value).toEqual({ phase: "ready" });
    expect(app.street.value).toBeNull();
  });

  it("reads the starting map position before anything loads", () => {
    const app = make({ link: memoryLink("v=33.78,-84.38,15") });
    expect(app.mapView.value).toEqual({ lat: 33.78, lng: -84.38, zoom: 15 });
  });
});

describe("shareable link", () => {
  it("is not written until start-up has applied the link it opened with", async () => {
    const app = make({ content: { manifest, years }, link: memoryLink("t=areas") });
    app.tab.value = "trends"; // before start: must not overwrite the incoming link
    expect(app.deps.link.writes).toEqual([]);
    await app.start();
    expect(app.deps.link.writes).toEqual([]);
    expect(app.tab.value).toBe("areas");
  });

  it("follows every change afterwards, and reads back to the same state", async () => {
    const app = await started();
    app.firearmOnly.value = true;
    app.toggleOffense(1);
    app.mapView.value = { lat: 33.7, lng: -84.4, zoom: 12 };
    const written = app.deps.link.read();
    expect(written).toContain("f=1");
    expect(written).toContain("o=23C");

    const reopened = await started(written);
    expect(reopened.firearmOnly.value).toBe(true);
    expect(reopened.offenseSel.value).toEqual([1]);
    expect(reopened.applied.value).toEqual(app.applied.value);
    expect(reopened.mapView.value).toEqual({ lat: 33.7, lng: -84.4, zoom: 12 });
  });

  it("does not rewrite the URL when nothing it carries changed", async () => {
    const app = await started();
    app.firearmOnly.value = true;
    const count = app.deps.link.writes.length;
    app.selection.value = { rows: [0], kind: "spot", at: [0, 0] }; // not part of the link
    expect(app.deps.link.writes.length).toBe(count);
  });
});

describe("presets", () => {
  it("count back from the last day with data, not from today", async () => {
    const app = await started();
    const ranges = (["7d", "30d", "90d", "ytd", "1y", "all"] as const).map((p) => app.resolvePreset(p));
    expect(ranges.map(({ d0, d1 }) => [d0, d1])).toEqual([
      [361, 367],
      [338, 367],
      [278, 367],
      [365, 367], // 2022-01-01
      [3, 367],
      [0, 367],
    ]);
  });

  it("need the manifest", () => {
    expect(() => make().resolvePreset("7d")).toThrow(/manifest/);
  });
});

describe("date range loading", () => {
  const recent: DayRange = { preset: "custom", d0: 366, d1: 367 };
  const everything: DayRange = { preset: "custom", d0: 0, d1: 367 };

  async function holding() {
    const app = make({ content: { manifest: oneEach } });
    app.manifest.value = oneEach;
    app.deps.loader.holdYears = true;
    return app;
  }

  it("clamps a range to the data", async () => {
    const app = await started();
    await app.setRange({ preset: "custom", d0: -50, d1: 9999 });
    expect(app.applied.value).toEqual({ preset: "custom", d0: 0, d1: 367 });
    await app.setRange({ preset: "custom", d0: 400, d1: 300 });
    expect(app.applied.value).toEqual({ preset: "custom", d0: 300, d1: 300 });
  });

  it("ignores a range that is not a number", async () => {
    const app = await started();
    const before = app.applied.value;
    await app.setRange({ preset: "custom", d0: Number.NaN, d1: 3 });
    expect(app.applied.value).toBe(before);
  });

  it("downloads each year once", async () => {
    const app = await started();
    await app.setRange(everything);
    await app.setRange(recent);
    await app.setRange(everything);
    expect(app.deps.loader.calls.filter((c) => c.startsWith("year:"))).toEqual(["year:2021", "year:2022"]);
  });

  it("shows years a superseded request downloaded once they are asked for again", async () => {
    const app = await holding();
    const first = app.setRange(recent);
    expect(app.loadStatus.value).toEqual({ phase: "loading", range: recent });
    expect(app.requested.value).toEqual(recent);
    expect(app.busy.value).toBe(true);
    app.deps.loader.year(2022).resolve(oneRow(366));
    await first;
    expect(app.points.value?.years).toEqual([2022]);

    // Ask for everything, then change course before 2021 arrives.
    const superseded = app.setRange(everything);
    await app.setRange(recent);
    expect(app.loadStatus.value).toEqual({ phase: "ready" });
    app.deps.loader.year(2021).resolve(oneRow(10));
    await superseded;
    expect(app.applied.value).toEqual(recent);

    // 2021 is cached now, so nothing downloads, but the table must still gain it.
    await app.setRange(everything);
    expect(app.points.value?.years).toEqual([2021, 2022]);
    expect(app.summary.value?.total).toBe(2);
  });

  it("can retry or dismiss a failed load, keeping the dates already shown", async () => {
    const app = await holding();
    const first = app.setRange(recent);
    app.deps.loader.year(2022).resolve(oneRow(366));
    await first;

    const failing = app.setRange(everything);
    app.deps.loader.year(2021).reject(new Error("offline"));
    await failing;
    expect(app.loadStatus.value).toEqual({ phase: "failed", message: "offline", retry: everything });
    // The date chip names what is on screen, not the range that failed.
    expect(app.requested.value).toEqual(recent);
    expect(app.busy.value).toBe(false);

    app.dismissLoadFailure();
    expect(app.loadStatus.value).toEqual({ phase: "ready" });

    const retry = app.setRange(everything);
    app.deps.loader.year(2021).resolve(oneRow(10));
    await retry;
    expect(app.applied.value).toEqual(everything);
  });

  it("keeps a failure from a superseded request off the screen", async () => {
    const app = await holding();
    const stale = app.setRange(everything);
    const fresh = app.setRange(recent);
    app.deps.loader.year(2021).reject(new Error("too late to matter"));
    app.deps.loader.year(2022).resolve(oneRow(366));
    await Promise.all([stale, fresh]);
    expect(app.loadStatus.value).toEqual({ phase: "ready" });
    expect(app.applied.value).toEqual(recent);
  });

  it("cannot dismiss a failure when nothing is shown yet", async () => {
    const app = await holding();
    const failing = app.setRange(recent);
    app.deps.loader.year(2022).reject(new Error("offline"));
    await failing;
    app.dismissLoadFailure();
    expect(app.loadStatus.value.phase).toBe("failed");
  });
});

describe("filters and counts", () => {
  it("narrow the summary and count as active filters", async () => {
    const app = await started();
    await app.setRange(app.resolvePreset("all"));
    expect(app.summary.value?.total).toBe(4);
    app.firearmOnly.value = true;
    expect(app.summary.value?.total).toBe(1);
    expect(app.activeFilterCount.value).toBe(1);
    app.groupsOn.value = [false, true, true, true];
    expect(app.activeFilterCount.value).toBe(2);
    app.clearFilters();
    expect(app.activeFilterCount.value).toBe(0);
    expect(app.summary.value?.total).toBe(4);
  });

  it("toggles offenses in and out, kept in order", async () => {
    const app = await started();
    app.toggleOffense(2);
    app.toggleOffense(0);
    expect(app.offenseSel.value).toEqual([0, 2]);
    app.toggleOffense(2);
    expect(app.offenseSel.value).toEqual([0]);
  });

  it("limits a street filter to its addresses", async () => {
    const app = await started();
    await app.setRange(app.resolvePreset("all"));
    app.street.value = { name: "X", ids: [7], ring: [], box: [0, 0, 0, 0] };
    expect(app.summary.value?.total).toBe(2);
    expect(app.addressCounts.value?.[7]).toBe(2);
  });

  it("clears the selection whenever the counts change", async () => {
    const app = await started();
    app.selection.value = { rows: [0], kind: "spot", at: [0, 0] };
    app.firearmOnly.value = true;
    expect(app.selection.value).toBeNull();
  });
});

describe("counting in a worker", () => {
  async function withWorker() {
    const worker = inProcessWorker();
    const app = make({ content: { manifest, years }, compute: createCompute({ createWorker: () => worker }) });
    await app.start();
    await app.setRange(app.resolvePreset("all"));
    await settle();
    return { app, worker };
  }

  it("counts a new table at once, and filter changes in the worker", async () => {
    const worker = inProcessWorker();
    const app = make({ content: { manifest, years }, compute: createCompute({ createWorker: () => worker }) });
    await app.start();
    // A new table is counted in place, so the summary never lags the table on screen.
    expect(app.summary.value?.total).toBe(2);
    expect(worker.sent.map((m) => m.type)).toEqual(["points"]);

    await app.setRange(app.resolvePreset("all")); // same table, other dates: a filter change
    expect(app.summary.value?.total).toBe(2); // the previous summary stays up meanwhile
    await settle();
    expect(app.summary.value?.total).toBe(4);
    expect(worker.sent.at(-1)?.type).toBe("summarize");
  });

  it("shows only the newest answer when replies arrive out of order", async () => {
    const { app, worker } = await withWorker();
    worker.hold = true;
    app.firearmOnly.value = true; // asks for 1
    app.firearmOnly.value = false; // then for 4
    expect(worker.held.length).toBe(2);
    worker.flush([1, 0]); // the newest answer first, then the stale one
    await settle();
    expect(app.summary.value?.total).toBe(4);
  });

  it("carries on in place when the worker crashes", async () => {
    const { app, worker } = await withWorker();
    worker.hold = true;
    app.firearmOnly.value = true;
    worker.crash();
    await settle();
    expect(worker.terminated).toBe(true);
    expect(app.summary.value?.total).toBe(1);
  });
});

describe("theme", () => {
  it("follows the system until a choice is made, and remembers the choice", () => {
    const scheme = fakeMediaQuery(false);
    const storage = memoryStorage();
    const app = make({ darkScheme: scheme, storage });
    expect(app.theme.value).toBe("light");
    scheme.set(true);
    expect(app.theme.value).toBe("dark");

    app.setThemePref("light");
    expect(app.theme.value).toBe("light");
    expect(storage.data.get("theme")).toBe("light");
    expect(make({ darkScheme: scheme, storage }).theme.value).toBe("light");

    app.setThemePref("auto");
    expect(storage.data.has("theme")).toBe(false);
    expect(app.theme.value).toBe("dark");
  });

  it("ignores a stored value it does not know", () => {
    expect(make({ storage: memoryStorage({ theme: "sepia" }) }).themePref.value).toBe("auto");
  });

  it("stops listening to the system when disposed", () => {
    const scheme = fakeMediaQuery();
    const app = testApp({ darkScheme: scheme });
    expect(scheme.listeners).toBe(1);
    app.dispose();
    expect(scheme.listeners).toBe(0);
  });
});

describe("other files", () => {
  it("need the manifest first", () => {
    const app = make();
    expect(() => app.searchIndex()).toThrow(/manifest/);
    expect(() => app.monthDetail("2021-01")).toThrow(/manifest/);
  });

  it("are fetched through the loader", async () => {
    const detail = { inc: ["1"], rep: ["1"], addr: ["A"], from: [""], to: [""], loc: [0], beat: [""], vic: [""] };
    const app = await started("", { content: { manifest, years, details: new Map([["2021-01", detail]]) } });
    await expect(app.monthDetail("2021-01")).resolves.toBe(detail);
    await expect(app.monthDetail("2021-02")).rejects.toThrow(/404/);
  });
});

describe("storage", () => {
  it("never throws, whatever the browser's storage does", () => {
    const broken = safeStorage(() => {
      throw new Error("SecurityError");
    });
    expect(broken.get("x")).toBeNull();
    expect(() => broken.set("x", "1")).not.toThrow();
    const full = safeStorage(
      () =>
        ({
          getItem: () => "kept",
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
          removeItem: () => {},
        }) as unknown as Storage,
    );
    expect(full.get("x")).toBe("kept");
    expect(() => full.set("x", "1")).not.toThrow();
    expect(NO_STORAGE.get("x")).toBeNull();
  });
});

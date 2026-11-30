import { describe, expect, it, vi } from "vitest";
import { inProcessWorker, settle } from "../test/fakes";
import { table, testManifest } from "../test/fixtures";
import { createCompute } from "./compute";
import { createWorkerHandler, type Response } from "./computeProtocol";
import { summarize, type Filters } from "./filter";
import { combineYears } from "./format";
import { makeGeo } from "./geo";
import { binHex } from "./hexbin";

const manifest = testManifest({
  years: [{ year: 2021, count: 3, months: [{ month: "2021-01", count: 3 }] }],
});
const points = combineYears(
  manifest,
  new Map([
    [
      2021,
      table([
        [0, 100, 100, 0, 1, 1, 1, 1, 13, 5],
        [1, 120, 100, 1, 1, 1, 1, 0, 9, 1],
        [2, 9000, 9000, 1, 2, 2, 1, 0, 9, 1],
      ]),
    ],
  ]),
);
const sizes = { offenses: 3, nhoods: 3, npus: 3, zones: 2 };
const all: Filters = { d0: 0, d1: 10, groups: [true, true, true, true], offenses: null, area: null, polygon: null, requireFlags: 0 };
const firearm: Filters = { ...all, requireFlags: 1 };

describe("worker protocol", () => {
  it("answers only about the table version it holds", () => {
    const replies: Response[] = [];
    const handle = createWorkerHandler((r) => replies.push(r));
    handle({ type: "summarize", id: 1, version: 1, filters: all, sizes });
    handle({ type: "points", version: 1, points });
    handle({ type: "summarize", id: 2, version: 1, filters: all, sizes });
    handle({ type: "summarize", id: 3, version: 0, filters: all, sizes });
    expect(replies.map((r) => [r.id, r.result === null])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    expect((replies[1].result as { total: number }).total).toBe(3);
  });

  it("transfers the summary's buffers instead of copying them", () => {
    const transfers: Transferable[][] = [];
    const handle = createWorkerHandler((_r, t) => transfers.push(t));
    handle({ type: "points", version: 1, points });
    handle({ type: "summarize", id: 1, version: 1, filters: all, sizes });
    expect(transfers[0].length).toBe(8);
    expect(transfers[0].every((b) => b instanceof ArrayBuffer)).toBe(true);
  });
});

describe("compute", () => {
  it("counts in place when there is no worker", async () => {
    const compute = createCompute({ createWorker: () => null });
    expect(compute.shareWithWorker(points)).toBe(false);
    expect((await compute.summarizeAsync(points, firearm, sizes)).total).toBe(1);
  });

  it("counts in place when the worker cannot start", async () => {
    const warn = vi.fn();
    const createWorker = vi.fn(() => {
      throw new Error("blocked by CSP");
    });
    const compute = createCompute({ createWorker, warn });
    expect((await compute.summarizeAsync(points, all, sizes)).total).toBe(3);
    expect(compute.shareWithWorker(points)).toBe(false);
    expect(createWorker).toHaveBeenCalledTimes(1); // not retried on every call
    expect(warn).toHaveBeenCalledOnce();
  });

  it("gives the worker each table once, and answers as counting in place would", async () => {
    const worker = inProcessWorker();
    const compute = createCompute({ createWorker: () => worker });
    expect(compute.shareWithWorker(points)).toBe(true);
    const a = await compute.summarizeAsync(points, all, sizes);
    const b = await compute.summarizeAsync(points, firearm, sizes);
    expect(worker.sent.map((m) => m.type)).toEqual(["points", "summarize", "summarize"]);
    expect(a).toEqual(summarize(points, all, sizes));
    expect(b.total).toBe(1);
  });

  it("bins hexagons in the worker the same way as in place", async () => {
    const worker = inProcessWorker();
    const compute = createCompute({ createWorker: () => worker });
    const s = summarize(points, all, sizes);
    const cells = await compute.binHexAsync(points, s, manifest, 200);
    expect(cells).toEqual(binHex(points, s, makeGeo(manifest), 200));
    expect(worker.sent.at(-1)?.type).toBe("hex");
  });

  it("sends a new table under a new version, so answers about the old one are refused", async () => {
    const worker = inProcessWorker();
    const compute = createCompute({ createWorker: () => worker });
    const other = combineYears(manifest, new Map([[2021, table([[0, 1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 1, 1, 0, 0, 0, 0, 0, 0, 0]])]]));
    await compute.summarizeAsync(points, all, sizes);
    await compute.summarizeAsync(other, all, sizes);
    const versions = worker.sent.filter((m) => m.type === "points").map((m) => m.version);
    expect(versions).toEqual([1, 2]);
  });

  it("falls back to counting in place for requests the worker answers null", async () => {
    const worker = inProcessWorker();
    worker.hold = true;
    const compute = createCompute({ createWorker: () => worker });
    const pending = compute.summarizeAsync(points, firearm, sizes);
    worker.held[0] = { id: worker.held[0].id, result: null };
    worker.flush();
    expect((await pending).total).toBe(1);
  });

  it("finishes pending requests in place when the worker crashes, and stops using it", async () => {
    const warn = vi.fn();
    const worker = inProcessWorker();
    worker.hold = true;
    const compute = createCompute({ createWorker: () => worker, warn });
    const pending = compute.summarizeAsync(points, firearm, sizes);
    worker.crash("out of memory");
    expect((await pending).total).toBe(1);
    expect(worker.terminated).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("failed"), "out of memory");
    expect(compute.shareWithWorker(points)).toBe(false);
  });

  it("can be stopped", async () => {
    const worker = inProcessWorker();
    const compute = createCompute({ createWorker: () => worker });
    compute.shareWithWorker(points);
    compute.stop();
    expect(worker.terminated).toBe(true);
    expect((await compute.summarizeAsync(points, all, sizes)).total).toBe(3);
    await settle();
  });
});

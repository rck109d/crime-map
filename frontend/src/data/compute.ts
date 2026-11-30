/**
 * summarize and binHex, run in a worker (compute.worker.ts) when the browser
 * has one, else in place. Counting every row of a long range takes tens of
 * milliseconds on a desktop and several times that on a phone; in a worker the
 * page stays responsive meanwhile, and only the latest request's answer is used.
 */
import { summarize, type Filters, type Sizes, type Summary } from "./filter";
import { makeGeo } from "./geo";
import { binHex, type HexCell } from "./hexbin";
import type { Manifest, Points } from "./types";
import type { Request, Response } from "./compute.worker";

type Pending = (result: unknown) => void;

let worker: Worker | null = null;
let workerFailed = false;
const pending = new Map<number, Pending>();
let nextId = 1;
/** The table the worker holds, and its version number. */
let shared: Points | null = null;
let version = 0;

function getWorker(): Worker | null {
  if (worker || workerFailed) return worker;
  if (typeof Worker !== "function") {
    workerFailed = true;
    return null;
  }
  try {
    worker = new Worker(new URL("./compute.worker.ts", import.meta.url), { type: "module" });
  } catch {
    workerFailed = true;
    return null;
  }
  worker.onmessage = (event: MessageEvent<Response>) => {
    const resolve = pending.get(event.data.id);
    pending.delete(event.data.id);
    resolve?.(event.data.result);
  };
  worker.onerror = (event) => {
    // Carry on without it: everything it does can be done in place.
    console.warn("compute worker failed; counting on the main thread", event.message);
    event.preventDefault();
    stopWorker();
  };
  return worker;
}

function stopWorker() {
  worker?.terminate();
  worker = null;
  workerFailed = true;
  shared = null;
  // Anyone still waiting gets null and falls back to computing in place.
  for (const resolve of pending.values()) resolve(null);
  pending.clear();
}

function send(w: Worker, msg: Request): Promise<unknown> {
  return new Promise((resolve) => {
    if ("id" in msg) pending.set(msg.id, resolve);
    w.postMessage(msg);
    if (!("id" in msg)) resolve(null);
  });
}

/** Make sure the worker holds this table. */
function share(w: Worker, points: Points): void {
  if (shared === points) return;
  shared = points;
  version++;
  // Copied, not transferred: the page keeps its own table for drawing and taps.
  void send(w, { type: "points", version, points });
}

/**
 * Whether there is a worker to count in; if so, also hand it the table now, so
 * the copy is made while a new date range is loading rather than on the next
 * filter change.
 */
export function shareWithWorker(points: Points): boolean {
  const w = getWorker();
  if (w) share(w, points);
  return w !== null;
}

/** summarize, in the worker if there is one. Resolves to the summary. */
export async function summarizeAsync(points: Points, filters: Filters, sizes: Sizes): Promise<Summary> {
  const w = getWorker();
  if (w) {
    share(w, points);
    const result = await send(w, { type: "summarize", id: nextId++, version, filters, sizes });
    if (result) return result as Summary;
  }
  return summarize(points, filters, sizes);
}

/** binHex, in the worker if there is one. */
export async function binHexAsync(
  points: Points,
  s: Summary,
  map: Pick<Manifest, "bbox" | "coordSteps">,
  radius: number,
): Promise<HexCell[]> {
  const w = getWorker();
  if (w) {
    share(w, points);
    // The style column is copied over: the page keeps using its own.
    const msg: Request = { type: "hex", id: nextId++, version, i0: s.i0, i1: s.i1, style: s.style, map, radius };
    const result = await send(w, msg);
    if (result) return result as HexCell[];
  }
  return binHex(points, s, makeGeo(map), radius);
}

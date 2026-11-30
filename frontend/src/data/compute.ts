/**
 * summarize and binHex, run in a worker (compute.worker.ts) when the browser
 * has one, else in place. Counting every row of a long range takes tens of
 * milliseconds on a desktop and several times that on a phone; in a worker the
 * page stays responsive meanwhile, and only the latest request's answer is used.
 */
import type { Request, Response } from "./computeProtocol";
import { summarize, type Filters, type Sizes, type Summary } from "./filter";
import { makeGeo } from "./geo";
import { binHex, type HexCell } from "./hexbin";
import type { Manifest, Points } from "./types";

/** The part of the Worker interface used here, so tests can supply an in-process stand-in. */
export interface WorkerLike {
  postMessage(message: Request): void;
  terminate(): void;
  onmessage: ((event: { data: Response }) => void) | null;
  onerror: ((event: { message: string; preventDefault(): void }) => void) | null;
}

export interface ComputeDeps {
  /** A new worker, or null when none can be had (everything then runs in place). Called at most once. */
  createWorker: () => WorkerLike | null;
  warn?: (message: string, detail: unknown) => void;
}

export interface Compute {
  /**
   * Whether there is a worker to count in; if so, also hand it the table now, so
   * the copy is made while a new date range is loading rather than on the next
   * filter change.
   */
  shareWithWorker(points: Points): boolean;
  /** summarize, in the worker if there is one. */
  summarizeAsync(points: Points, filters: Filters, sizes: Sizes): Promise<Summary>;
  /** binHex, in the worker if there is one. */
  binHexAsync(
    points: Points,
    s: Summary,
    map: Pick<Manifest, "bbox" | "coordSteps">,
    radius: number,
  ): Promise<HexCell[]>;
  /** Stop the worker for good; later calls run in place, and pending ones fall back to it. */
  stop(): void;
}

export function createCompute({ createWorker, warn = console.warn }: ComputeDeps): Compute {
  let worker: WorkerLike | null = null;
  let workerFailed = false;
  const pending = new Map<number, (result: unknown) => void>();
  let nextId = 1;
  /** The table the worker holds, and its version number. */
  let shared: Points | null = null;
  let version = 0;

  function getWorker(): WorkerLike | null {
    if (worker || workerFailed) return worker;
    try {
      worker = createWorker();
    } catch (err) {
      warn("compute worker could not start; counting on the main thread", err);
      worker = null;
    }
    if (!worker) {
      workerFailed = true;
      return null;
    }
    worker.onmessage = (event) => {
      const resolve = pending.get(event.data.id);
      pending.delete(event.data.id);
      resolve?.(event.data.result);
    };
    worker.onerror = (event) => {
      // Carry on without it: everything it does can be done in place.
      warn("compute worker failed; counting on the main thread", event.message);
      event.preventDefault();
      stop();
    };
    return worker;
  }

  function stop() {
    worker?.terminate();
    worker = null;
    workerFailed = true;
    shared = null;
    // Anyone still waiting gets null and falls back to computing in place.
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
  }

  function send(w: WorkerLike, msg: Extract<Request, { id: number }>): Promise<unknown> {
    return new Promise((resolve) => {
      pending.set(msg.id, resolve);
      w.postMessage(msg);
    });
  }

  /** Make sure the worker holds this table. */
  function share(w: WorkerLike, points: Points): void {
    if (shared === points) return;
    shared = points;
    version++;
    // Copied, not transferred: the page keeps its own table for drawing and taps.
    w.postMessage({ type: "points", version, points });
  }

  return {
    shareWithWorker(points) {
      const w = getWorker();
      if (w) share(w, points);
      return w !== null;
    },

    async summarizeAsync(points, filters, sizes) {
      const w = getWorker();
      if (w) {
        share(w, points);
        const result = await send(w, { type: "summarize", id: nextId++, version, filters, sizes });
        if (result) return result as Summary;
      }
      return summarize(points, filters, sizes);
    },

    async binHexAsync(points, s, map, radius) {
      const w = getWorker();
      if (w) {
        share(w, points);
        // The style column is copied over: the page keeps using its own.
        const result = await send(w, {
          type: "hex",
          id: nextId++,
          version,
          i0: s.i0,
          i1: s.i1,
          style: s.style,
          map,
          radius,
        });
        if (result) return result as HexCell[];
      }
      return binHex(points, s, makeGeo(map), radius);
    },

    stop,
  };
}

/** The page's compute: a module worker when the browser can start one. */
export const compute: Compute = createCompute({
  createWorker: () =>
    typeof Worker === "function"
      ? (new Worker(new URL("./compute.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike)
      : null,
});

/**
 * The messages between the page and the compute worker, and the worker's side
 * of the conversation as a plain function, so it can be tested (and run)
 * without a real Worker. compute.worker.ts only wires it to the worker scope.
 */
import { summarize, type Filters, type Sizes, type Summary } from "./filter";
import { makeGeo } from "./geo";
import { binHex } from "./hexbin";
import type { Manifest, Points } from "./types";

export type Request =
  | { type: "points"; version: number; points: Points }
  | { type: "summarize"; id: number; version: number; filters: Filters; sizes: Sizes }
  | {
      type: "hex";
      id: number;
      version: number;
      i0: number;
      i1: number;
      style: Uint8Array;
      map: Pick<Manifest, "bbox" | "coordSteps">;
      radius: number;
    };

/** `result` is null when the request was for a table this worker no longer holds. */
export type Response = { id: number; result: unknown };

export type Reply = (response: Response, transfer: Transferable[]) => void;

/**
 * The worker's state: it holds one table and its version, answers requests
 * about that version, and answers null for any other, so the page falls back
 * to counting in place rather than using a stale table.
 */
export function createWorkerHandler(reply: Reply): (msg: Request) => void {
  let points: Points | null = null;
  let version = -1;
  return (msg) => {
    if (msg.type === "points") {
      points = msg.points;
      version = msg.version;
      return;
    }
    if (!points || msg.version !== version) return reply({ id: msg.id, result: null }, []);
    if (msg.type === "summarize") {
      const s: Summary = summarize(points, msg.filters, msg.sizes);
      const { style, byGroup, byOffense, byArea, daily, hourDow } = s;
      const buffers = [style, byGroup, byOffense, byArea.nhood, byArea.npu, byArea.zone, daily, hourDow];
      // Transferred, not copied: the worker has no further use for them.
      return reply(
        { id: msg.id, result: s },
        buffers.map((b) => b.buffer as ArrayBuffer),
      );
    }
    const s = { i0: msg.i0, i1: msg.i1, style: msg.style } as Summary;
    reply({ id: msg.id, result: binHex(points, s, makeGeo(msg.map), msg.radius) }, []);
  };
}

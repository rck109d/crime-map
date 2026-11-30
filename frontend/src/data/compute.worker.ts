/**
 * Runs the per-filter-change work (summarize, binHex) off the page's main
 * thread, so the map and controls stay responsive while a long date range is
 * counted. Holds its own copy of the incident table; see compute.ts.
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

let points: Points | null = null;
let version = -1;

function reply(id: number, result: unknown, transfer: Transferable[] = []) {
  postMessage({ id, result } satisfies Response, { transfer });
}

onmessage = (event: MessageEvent<Request>) => {
  const msg = event.data;
  if (msg.type === "points") {
    points = msg.points;
    version = msg.version;
    return;
  }
  if (!points || msg.version !== version) return reply(msg.id, null);
  if (msg.type === "summarize") {
    const s: Summary = summarize(points, msg.filters, msg.sizes);
    const { style, byGroup, byOffense, byArea, daily, hourDow } = s;
    const buffers = [style, byGroup, byOffense, byArea.nhood, byArea.npu, byArea.zone, daily, hourDow];
    return reply(msg.id, s, buffers.map((b) => b.buffer));
  }
  const s = { i0: msg.i0, i1: msg.i1, style: msg.style } as Summary;
  reply(msg.id, binHex(points, s, makeGeo(msg.map), msg.radius));
};

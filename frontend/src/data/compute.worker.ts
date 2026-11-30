/**
 * Runs the per-filter-change work (summarize, binHex) off the page's main
 * thread, so the map and controls stay responsive while a long date range is
 * counted. Holds its own copy of the incident table; the logic is in
 * computeProtocol.ts, and compute.ts is the page's side.
 */
import { createWorkerHandler, type Request } from "./computeProtocol";

const handle = createWorkerHandler((response, transfer) => postMessage(response, { transfer }));

onmessage = (event: MessageEvent<Request>) => handle(event.data);

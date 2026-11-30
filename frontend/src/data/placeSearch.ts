/**
 * Asking the outside place-search services (Photon as you type, Nominatim on
 * request), kept apart from the search panel so its timing rules can be tested
 * with a fake clock and a fake network:
 *
 * - Photon is asked only after a pause in typing, never once per keystroke.
 * - Nominatim's usage policy allows one request a second, however often Search is pressed.
 * - Only the latest question's answer is ever shown; earlier ones are aborted.
 */
import { nominatimUrl, parseNominatim, parsePhoton, photonUrl, type PlaceHit } from "./places";
import type { Manifest } from "./types";

type Bbox = Manifest["bbox"];

/** Shortest text worth sending to an outside service. */
export const MIN_REMOTE_LENGTH = 3;
/** Pause in typing before Photon is asked, so it is not sent every keystroke. */
export const TYPING_PAUSE_MS = 350;
/** Nominatim's usage policy allows at most one request a second. */
export const NOMINATIM_INTERVAL_MS = 1100;

export type Service = "photon" | "nominatim";

/** Results from an outside service. Earlier hits stay on screen while newer ones load. */
export interface Remote {
  state: "idle" | "loading" | "done" | "error";
  /** The text the hits answer. */
  query: string;
  hits: PlaceHit[];
}
export const NOTHING: Remote = { state: "idle", query: "", hits: [] };

export interface PlaceSearchDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Milliseconds, for the Nominatim rate limit. */
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
}

export interface PlaceSearch {
  /** Photon, after a pause in typing. `fresh` drops the hits on screen (as on switching service). */
  typeAhead(text: string, bbox: Bbox, options?: { fresh?: boolean }): void;
  /** Nominatim, now or as soon as its rate limit allows. Ignored while a request is loading. */
  submit(text: string, bbox: Bbox): void;
  /** Drop any request in flight or waiting its turn, so its answer never lands. */
  cancel(): void;
  /** Cancel, and clear the results. */
  clear(): void;
  readonly current: Remote;
}

export const browserPlaceSearchDeps = (): PlaceSearchDeps => ({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});

export function createPlaceSearch(deps: PlaceSearchDeps, onChange: (remote: Remote) => void): PlaceSearch {
  let current: Remote = NOTHING;
  let controller: AbortController | null = null;
  let timer: unknown = undefined;
  let lastNominatim = Number.NEGATIVE_INFINITY;

  const publish = (next: Remote) => {
    current = next;
    onChange(next);
  };

  function cancel() {
    controller?.abort();
    controller = null;
    if (timer !== undefined) deps.clearTimer(timer);
    timer = undefined;
  }

  async function ask(service: Service, wanted: string, bbox: Bbox) {
    cancel();
    const mine = new AbortController();
    controller = mine;
    publish({ ...current, state: "loading" });
    try {
      const url = service === "photon" ? photonUrl(wanted, bbox) : nominatimUrl(wanted, bbox);
      const response = await deps.fetch(url, { signal: mine.signal, headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (mine.signal.aborted) return;
      const hits = service === "photon" ? parsePhoton(body, bbox) : parseNominatim(body, bbox);
      publish({ state: "done", query: wanted, hits });
    } catch {
      if (!mine.signal.aborted) publish({ state: "error", query: wanted, hits: [] });
    } finally {
      if (controller === mine) controller = null;
    }
  }

  function later(ms: number, run: () => void) {
    timer = deps.setTimer(() => {
      timer = undefined;
      run();
    }, ms);
  }

  return {
    typeAhead(text, bbox, { fresh = false } = {}) {
      cancel();
      const wanted = text.trim();
      if (wanted.length < MIN_REMOTE_LENGTH) return publish(NOTHING);
      // Results never carry over from one service to another, but while typing
      // within Photon the previous ones stay up until the next arrive.
      if (fresh && current !== NOTHING) publish(NOTHING);
      later(TYPING_PAUSE_MS, () => void ask("photon", wanted, bbox));
    },

    submit(text, bbox) {
      const wanted = text.trim();
      if (wanted.length < MIN_REMOTE_LENGTH || current.state === "loading") return;
      cancel();
      const now = deps.now();
      const wait = Math.max(0, lastNominatim + NOMINATIM_INTERVAL_MS - now);
      lastNominatim = now + wait;
      publish({ ...current, state: "loading" });
      later(wait, () => void ask("nominatim", wanted, bbox));
    },

    cancel,

    clear() {
      cancel();
      if (current !== NOTHING) publish(NOTHING);
    },

    get current() {
      return current;
    },
  };
}

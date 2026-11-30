import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testManifest } from "../test/fixtures";
import {
  createPlaceSearch,
  MIN_REMOTE_LENGTH,
  NOMINATIM_INTERVAL_MS,
  NOTHING,
  TYPING_PAUSE_MS,
  type PlaceSearchDeps,
  type Remote,
} from "./placeSearch";

const { bbox } = testManifest();

const photonBody = (name: string) => ({
  features: [{ geometry: { coordinates: [-84.37, 33.78] }, properties: { name, city: "Atlanta" } }],
});
const nominatimBody = (name: string) => [{ lat: "33.78", lon: "-84.37", name, display_name: `${name}, Atlanta` }];

/** A fake network that answers when the test says, and records each request. */
function network() {
  const requests: { url: string; signal: AbortSignal; answer(body: unknown, status?: number): void; fail(): void }[] = [];
  const fetch: PlaceSearchDeps["fetch"] = (url, init) =>
    new Promise((resolve, reject) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      requests.push({
        url,
        signal,
        answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
        fail: () => reject(new TypeError("Failed to fetch")),
      });
    });
  return { fetch, requests };
}

let net: ReturnType<typeof network>;
let seen: Remote[];
let search: ReturnType<typeof createPlaceSearch>;

beforeEach(() => {
  vi.useFakeTimers();
  net = network();
  seen = [];
  search = createPlaceSearch(
    {
      fetch: net.fetch,
      now: () => Date.now(),
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    },
    (r) => seen.push(r),
  );
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("Photon, as you type", () => {
  it("waits for a pause in typing, then asks once", async () => {
    search.typeAhead("Pie", bbox);
    search.typeAhead("Pied", bbox);
    search.typeAhead("Piedmont", bbox);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS - 1);
    expect(net.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(net.requests.length).toBe(1);
    expect(net.requests[0].url).toContain("photon.komoot.io");
    expect(net.requests[0].url).toContain("q=Piedmont");
    expect(search.current.state).toBe("loading");

    net.requests[0].answer(photonBody("Piedmont Park"));
    await flush();
    expect(search.current).toMatchObject({ state: "done", query: "Piedmont" });
    expect(search.current.hits.map((h) => h.label)).toEqual(["Piedmont Park"]);
  });

  it("sends nothing for text too short to be worth it", async () => {
    search.typeAhead("a".repeat(MIN_REMOTE_LENGTH - 1), bbox);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS * 2);
    expect(net.requests).toEqual([]);
    expect(search.current).toBe(NOTHING);
  });

  it("keeps earlier hits up while the next ones load, unless asked for a fresh start", async () => {
    search.typeAhead("Piedmont", bbox);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    net.requests[0].answer(photonBody("Piedmont Park"));
    await flush();

    search.typeAhead("Piedmont P", bbox);
    expect(search.current.hits.length).toBe(1);
    search.typeAhead("Piedmont Pa", bbox, { fresh: true });
    expect(search.current).toBe(NOTHING);
  });

  it("never shows an answer to an earlier question", async () => {
    search.typeAhead("Lenox", bbox);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    search.typeAhead("Lenox Square", bbox);
    expect(net.requests[0].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    net.requests[1].answer(photonBody("Lenox Square"));
    await flush();
    expect(search.current.hits.map((h) => h.label)).toEqual(["Lenox Square"]);
    expect(seen.some((r) => r.state === "error")).toBe(false);
  });

  it("reports a service that cannot be reached, or answers with an error", async () => {
    search.typeAhead("Piedmont", bbox);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    net.requests[0].fail();
    await flush();
    expect(search.current).toEqual({ state: "error", query: "Piedmont", hits: [] });

    search.typeAhead("Piedmont Park", bbox);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    net.requests[1].answer({}, 502);
    await flush();
    expect(search.current.state).toBe("error");
  });
});

describe("Nominatim, on request", () => {
  it("asks at once the first time", async () => {
    search.submit("Piedmont Park", bbox);
    expect(search.current.state).toBe("loading");
    await flush();
    expect(net.requests.length).toBe(1);
    expect(net.requests[0].url).toContain("nominatim.openstreetmap.org");
    net.requests[0].answer(nominatimBody("Piedmont Park"));
    await flush();
    expect(search.current.state).toBe("done");
    expect(search.current.hits[0].label).toBe("Piedmont Park");
  });

  it("keeps to one request a second, however often Search is pressed", async () => {
    search.submit("Piedmont Park", bbox);
    await flush();
    net.requests[0].answer(nominatimBody("Piedmont Park"));
    await flush();

    search.submit("Lenox Square", bbox);
    search.submit("Lenox Square", bbox); // ignored: already waiting
    await vi.advanceTimersByTimeAsync(NOMINATIM_INTERVAL_MS - 1);
    expect(net.requests.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(net.requests.length).toBe(2);
  });

  it("drops a request still waiting its turn when cancelled", async () => {
    search.submit("Piedmont Park", bbox);
    await flush();
    net.requests[0].answer(nominatimBody("Piedmont Park"));
    await flush();
    search.submit("Lenox Square", bbox);
    search.clear();
    await vi.advanceTimersByTimeAsync(NOMINATIM_INTERVAL_MS * 2);
    expect(net.requests.length).toBe(1);
    expect(search.current).toBe(NOTHING);
  });

  it("ignores text too short to search", async () => {
    search.submit("ab", bbox);
    await vi.advanceTimersByTimeAsync(NOMINATIM_INTERVAL_MS);
    expect(net.requests).toEqual([]);
    expect(seen).toEqual([]);
  });
});

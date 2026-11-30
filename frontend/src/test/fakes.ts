/**
 * Stand-ins for everything the app reaches outside itself: the data server,
 * the compute worker, the URL, storage, and the system colour scheme. Each is
 * in-memory and deterministic, and the ones that answer asynchronously let a
 * test decide when (and whether) they answer, to stage races.
 */
import { createAppState, type AppDeps, type KeyValueStore, type LinkLocation, type MediaQueryLike } from "../appState";
import { createCompute, type Compute, type WorkerLike } from "../data/compute";
import { createWorkerHandler, type Request, type Response } from "../data/computeProtocol";
import type { Loader } from "../data/load";
import type { SearchIndex } from "../data/search";
import type { Manifest, MonthDetail, PointColumns } from "../data/types";

export interface MemoryStorage extends KeyValueStore {
  readonly data: Map<string, string>;
}

export function memoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key) => data.get(key) ?? null,
    set(key, value) {
      if (value === null) data.delete(key);
      else data.set(key, value);
    },
  };
}

export interface MemoryLink extends LinkLocation {
  /** Every fragment written, oldest first. */
  readonly writes: string[];
}

export function memoryLink(initial = ""): MemoryLink {
  let current = initial.replace(/^#/, "");
  const writes: string[] = [];
  return {
    writes,
    read: () => current,
    replace(fragment) {
      current = fragment;
      writes.push(fragment);
    },
  };
}

export interface FakeMediaQuery extends MediaQueryLike {
  set(matches: boolean): void;
  readonly listeners: number;
}

export function fakeMediaQuery(initial = false): FakeMediaQuery {
  let matches = initial;
  const listeners = new Set<(e: { matches: boolean }) => void>();
  return {
    get matches() {
      return matches;
    },
    get listeners() {
      return listeners.size;
    },
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    set(next) {
      matches = next;
      for (const listener of listeners) listener({ matches: next });
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** What a FakeLoader answers with; anything missing rejects as a 404 would. */
export interface LoaderContent {
  manifest?: Manifest;
  years?: Map<number, PointColumns>;
  details?: Map<string, MonthDetail>;
  searchIndex?: SearchIndex;
}

export interface FakeLoader extends Loader {
  /** Every call made, as "manifest", "year:2021", "detail:2021-01" or "search". */
  readonly calls: string[];
  /**
   * When true, year requests wait until the test settles them with `year(y)`,
   * so overlapping requests can be staged; otherwise they answer at once.
   */
  holdYears: boolean;
  /** The pending request for a year (with holdYears), to resolve or reject. */
  year(y: number): Deferred<PointColumns>;
  /** Make the next request of this kind fail. */
  failNext(kind: "manifest" | "year" | "detail" | "search", message?: string): void;
}

export function fakeLoader(content: LoaderContent = {}): FakeLoader {
  const calls: string[] = [];
  const pendingYears = new Map<number, Deferred<PointColumns>>();
  const failures = new Map<string, string>();
  const missing = (what: string) => Promise.reject(new Error(`Could not load ${what} (HTTP 404)`));
  const failing = (kind: string) => {
    const message = failures.get(kind);
    failures.delete(kind);
    return message === undefined ? null : Promise.reject(new Error(message));
  };

  const loader: FakeLoader = {
    calls,
    holdYears: false,
    year(y) {
      const found = pendingYears.get(y);
      if (!found) throw new Error(`no request for ${y} is waiting`);
      return found;
    },
    failNext(kind, message = `${kind} failed`) {
      failures.set(kind, message);
    },
    loadManifest() {
      calls.push("manifest");
      return failing("manifest") ?? (content.manifest ? Promise.resolve(content.manifest) : missing("manifest.json"));
    },
    loadYear(_manifest, y) {
      calls.push(`year:${y}`);
      const failed = failing("year");
      if (failed) return failed;
      if (loader.holdYears) {
        const d = deferred<PointColumns>();
        pendingYears.set(y, d);
        return d.promise;
      }
      const cols = content.years?.get(y);
      return cols ? Promise.resolve(cols) : missing(`points-${y}.bin`);
    },
    loadDetail(_manifest, month) {
      calls.push(`detail:${month}`);
      const d = content.details?.get(month);
      return failing("detail") ?? (d ? Promise.resolve(d) : missing(`detail/${month}.json`));
    },
    loadSearchIndex() {
      calls.push("search");
      return failing("search") ?? (content.searchIndex ? Promise.resolve(content.searchIndex) : missing("search.json"));
    },
  };
  return loader;
}

export interface InProcessWorker extends WorkerLike {
  /** Messages the page sent, in order. */
  readonly sent: Request[];
  /** Replies held back (when `hold` is true), in order. */
  readonly held: Response[];
  /** When true, replies wait for `flush()`; otherwise they arrive on the next microtask. */
  hold: boolean;
  /** Deliver held replies: all of them, or the ones at the given positions, in that order. */
  flush(order?: number[]): void;
  /** Fail as a crashed worker would. */
  crash(message?: string): void;
  terminated: boolean;
}

/**
 * The real worker logic (computeProtocol.ts) behind the Worker interface, in
 * this thread. Messages are structured-cloned both ways, as postMessage would.
 */
export function inProcessWorker(): InProcessWorker {
  const handle = createWorkerHandler((response) => {
    const copy = structuredClone(response);
    if (worker.hold) worker.held.push(copy);
    else queueMicrotask(() => worker.onmessage?.({ data: copy }));
  });
  const worker: InProcessWorker = {
    sent: [],
    held: [],
    hold: false,
    terminated: false,
    onmessage: null,
    onerror: null,
    postMessage(message) {
      if (worker.terminated) return;
      worker.sent.push(message);
      handle(structuredClone(message));
    },
    terminate() {
      worker.terminated = true;
    },
    flush(order) {
      const replies = order ? order.map((i) => worker.held[i]) : [...worker.held];
      worker.held.length = 0;
      for (const reply of replies) if (!worker.terminated) worker.onmessage?.({ data: reply });
    },
    crash(message = "worker crashed") {
      worker.onerror?.({ message, preventDefault() {} });
    },
  };
  return worker;
}

/** Compute that always runs in place, as on a browser without workers. */
export function inPlaceCompute(): Compute {
  return createCompute({ createWorker: () => null });
}

export interface TestApp extends ReturnType<typeof createAppState> {
  deps: AppDeps & { loader: FakeLoader; link: MemoryLink; storage: MemoryStorage };
}

/** An app state with in-memory services; override any of them. */
export function testApp(
  overrides: Partial<AppDeps> & { content?: LoaderContent } = {},
): TestApp {
  const { content, ...rest } = overrides;
  const deps = {
    loader: fakeLoader(content),
    compute: inPlaceCompute(),
    link: memoryLink(),
    storage: memoryStorage(),
    darkScheme: null,
    ...rest,
  } as TestApp["deps"];
  return Object.assign(createAppState(deps), { deps });
}

/** Wait for every pending promise callback (and the microtasks they queue) to run. */
export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

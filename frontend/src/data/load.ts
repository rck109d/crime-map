import { decodePoints, isGzip } from "./format";
import { decodeSearchIndex, type SearchIndex } from "./search";
import type { Manifest, MonthDetail, PointColumns } from "./types";

/** What the loader needs from its surroundings; tests pass their own. */
export interface LoaderDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Where the site's data files are served, ending in a slash. */
  baseUrl: string;
  /** Inflate a gzip stream; points files arrive compressed when the server does not decode them. */
  gunzip?: (bytes: Uint8Array) => Promise<ArrayBuffer>;
}

/** Fetches and decodes the data files the Python builder writes (see backend/src/crimemap/site.py). */
export interface Loader {
  loadManifest(): Promise<Manifest>;
  loadYear(manifest: Manifest, year: number): Promise<PointColumns>;
  /** One month's detail, fetched once; a failed fetch is forgotten so the next call retries. */
  loadDetail(manifest: Manifest, month: string): Promise<MonthDetail>;
  /** The street and address index, fetched once; a failed fetch is forgotten so the next call retries. */
  loadSearchIndex(manifest: Manifest): Promise<SearchIndex>;
}

export async function gunzipStream(bytes: Uint8Array): Promise<ArrayBuffer> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/**
 * Each file is fetched with its own content hash as the cache key, so a daily
 * refresh, which changes only the latest months, leaves the other years cached.
 */
function version(manifest: Manifest, hash: string | undefined): string {
  return `v=${hash ?? manifest.build}`;
}

export function createLoader({ fetch, baseUrl, gunzip = gunzipStream }: LoaderDeps): Loader {
  async function get(path: string, init?: RequestInit): Promise<Response> {
    const response = await fetch(baseUrl + path, init);
    if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status})`);
    return response;
  }

  /** Remember a pending result, and forget it again if it fails, so a later call can retry. */
  function once<T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
    let pending = cache.get(key);
    if (!pending) {
      pending = make();
      cache.set(key, pending);
      pending.catch(() => {
        if (cache.get(key) === pending) cache.delete(key);
      });
    }
    return pending;
  }

  const details = new Map<string, Promise<MonthDetail>>();
  const searchIndexes = new Map<string, Promise<SearchIndex>>();

  return {
    async loadManifest() {
      // Always revalidate: the manifest names the build that the other files belong to.
      return (await get("manifest.json", { cache: "no-cache" })).json();
    },

    async loadYear(manifest, year) {
      const info = manifest.years.find((y) => y.year === year);
      const response = await get(`points-${year}.bin?${version(manifest, info?.hash)}`);
      let buffer = await response.arrayBuffer();
      if (isGzip(new Uint8Array(buffer))) buffer = await gunzip(new Uint8Array(buffer));
      return decodePoints(buffer);
    },

    loadDetail(manifest, month) {
      const info = manifest.years
        .find((y) => month.startsWith(`${y.year}-`))
        ?.months.find((m) => m.month === month);
      const path = `detail/${month}.json?${version(manifest, info?.hash)}`;
      return once(details, path, () => get(path).then((r) => r.json()));
    },

    loadSearchIndex(manifest) {
      const path = `search.json?${version(manifest, manifest.searchHash)}`;
      return once(searchIndexes, path, () =>
        get(path)
          .then((r) => r.json())
          .then(decodeSearchIndex),
      );
    },
  };
}

/**
 * The page's loader: same-origin files under the app's base path. (Outside
 * Vite, as when Node tools import this module, there is no import.meta.env.)
 */
export const loader: Loader = createLoader({
  fetch: (url, init) => fetch(url, init),
  baseUrl: `${import.meta.env?.BASE_URL ?? "/"}data/`,
});

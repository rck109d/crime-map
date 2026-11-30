import { decodePoints, isGzip } from "./format";
import { decodeSearchIndex, type SearchIndex } from "./search";
import type { Manifest, MonthDetail, PointColumns } from "./types";

const DATA_URL = `${import.meta.env.BASE_URL}data/`;

async function gunzip(bytes: Uint8Array): Promise<ArrayBuffer> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function get(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(DATA_URL + path, init);
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status})`);
  return response;
}

export async function loadManifest(): Promise<Manifest> {
  // Always revalidate: the manifest names the build that the other files belong to.
  return (await get("manifest.json", { cache: "no-cache" })).json();
}

/**
 * Each file is fetched with its own content hash as the cache key, so a daily
 * refresh, which changes only the latest months, leaves the other years cached.
 */
function version(manifest: Manifest, hash: string | undefined): string {
  return `v=${hash ?? manifest.build}`;
}

export async function loadYear(manifest: Manifest, year: number): Promise<PointColumns> {
  const info = manifest.years.find((y) => y.year === year);
  const response = await get(`points-${year}.bin?${version(manifest, info?.hash)}`);
  let buffer = await response.arrayBuffer();
  if (isGzip(new Uint8Array(buffer))) buffer = await gunzip(new Uint8Array(buffer));
  return decodePoints(buffer);
}

const details = new Map<string, Promise<MonthDetail>>();

export function loadDetail(manifest: Manifest, month: string): Promise<MonthDetail> {
  let pending = details.get(month);
  if (!pending) {
    const info = manifest.years.find((y) => month.startsWith(`${y.year}-`))?.months.find((m) => m.month === month);
    pending = get(`detail/${month}.json?${version(manifest, info?.hash)}`).then((r) => r.json());
    pending.catch(() => details.delete(month));
    details.set(month, pending);
  }
  return pending;
}

let searchIndex: Promise<SearchIndex> | null = null;

/** The street and address index, a couple of megabytes compressed, fetched the first time search is used. */
export function loadSearchIndex(manifest: Manifest): Promise<SearchIndex> {
  if (!searchIndex) {
    searchIndex = get(`search.json?${version(manifest, manifest.searchHash)}`)
      .then((r) => r.json())
      .then(decodeSearchIndex);
    searchIndex.catch(() => (searchIndex = null));
  }
  return searchIndex;
}

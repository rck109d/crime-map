import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { encodePoints, oneRow, testManifest } from "../test/fixtures";
import { createLoader } from "./load";

const manifest = testManifest({
  build: "b1",
  searchHash: "s1",
  years: [{ year: 2021, count: 1, hash: "y1", months: [{ month: "2021-01", count: 1, hash: "m1" }] }],
});

/** A fake server: answers from `files`, records every request, fails what `failing` names. */
function server(files: Record<string, BodyInit>) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const failing = new Set<string>();
  const fetch = async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    const path = url.replace("/base/", "").split("?")[0];
    if (failing.has(path)) {
      failing.delete(path);
      return new Response(null, { status: 503 });
    }
    return path in files ? new Response(files[path]) : new Response(null, { status: 404 });
  };
  return { fetch, requests, failing, loader: createLoader({ fetch, baseUrl: "/base/" }) };
}

const detail = { inc: ["1"], rep: ["1"], addr: [""], from: [""], to: [""], loc: [0], beat: [""], vic: [""] };

describe("loader", () => {
  it("always revalidates the manifest", async () => {
    const s = server({ "manifest.json": JSON.stringify(manifest) });
    expect(await s.loader.loadManifest()).toEqual(manifest);
    expect(s.requests[0]).toEqual({ url: "/base/manifest.json", init: { cache: "no-cache" } });
  });

  it("names the file and status when a request fails", async () => {
    const s = server({});
    await expect(s.loader.loadManifest()).rejects.toThrow("Could not load manifest.json (HTTP 404)");
  });

  it("keys each file on its own content hash", async () => {
    const s = server({ "points-2021.bin": encodePoints(oneRow(3)), "detail/2021-01.json": JSON.stringify(detail) });
    await s.loader.loadYear(manifest, 2021);
    await s.loader.loadDetail(manifest, "2021-01");
    expect(s.requests.map((r) => r.url)).toEqual(["/base/points-2021.bin?v=y1", "/base/detail/2021-01.json?v=m1"]);
  });

  it("falls back to the build hash for files an older manifest gave none", async () => {
    const old = testManifest({ build: "b9" });
    const s = server({ "points-2022.bin": encodePoints(oneRow(366)) });
    await s.loader.loadYear(old, 2022);
    expect(s.requests[0].url).toBe("/base/points-2022.bin?v=b9");
  });

  it("decodes points files, compressed or not", async () => {
    const raw = encodePoints(oneRow(3));
    const plain = server({ "points-2021.bin": raw });
    const zipped = server({ "points-2021.bin": gzipSync(new Uint8Array(raw)) });
    for (const s of [plain, zipped]) {
      const cols = await s.loader.loadYear(manifest, 2021);
      expect(cols.count).toBe(1);
      expect([...cols.day]).toEqual([3]);
    }
  });

  it("fetches a month's detail once, and again only after a failure", async () => {
    const s = server({ "detail/2021-01.json": JSON.stringify(detail) });
    s.failing.add("detail/2021-01.json");
    await expect(s.loader.loadDetail(manifest, "2021-01")).rejects.toThrow(/503/);
    const [a, b] = await Promise.all([s.loader.loadDetail(manifest, "2021-01"), s.loader.loadDetail(manifest, "2021-01")]);
    expect(a).toEqual(detail);
    expect(b).toBe(a);
    expect(s.requests.length).toBe(2);
  });

  it("fetches the search index once, and again only after a failure", async () => {
    const stored = { version: 2, streets: [], crossings: { t: [], x: [], y: [], k: [], i: [] } };
    const s = server({ "search.json": JSON.stringify(stored) });
    s.failing.add("search.json");
    await expect(s.loader.loadSearchIndex(manifest)).rejects.toThrow(/503/);
    const index = await s.loader.loadSearchIndex(manifest);
    expect(index).toEqual({ streets: [], crossings: [] });
    expect(await s.loader.loadSearchIndex(manifest)).toBe(index);
    expect(s.requests.map((r) => r.url)).toEqual(["/base/search.json?v=s1", "/base/search.json?v=s1"]);
  });

  it("keeps separate loaders' caches apart", async () => {
    const a = server({ "detail/2021-01.json": JSON.stringify(detail) });
    const b = server({ "detail/2021-01.json": JSON.stringify(detail) });
    await a.loader.loadDetail(manifest, "2021-01");
    await b.loader.loadDetail(manifest, "2021-01");
    expect([a.requests.length, b.requests.length]).toEqual([1, 1]);
  });
});

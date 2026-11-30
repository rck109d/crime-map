/**
 * Built site data on disk, read through the app's real loader.
 *
 * The golden site (testdata/site/, written by backend/tests/golden.py) is
 * always available. A real build can be named with CRIMEMAP_SITE_DIR, as CI
 * does after `crimemap build-site`, to check the live archive too.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoader, type Loader } from "../data/load";

// Resolved from a path string, not with new URL(): a test DOM replaces URL with its own.
export const GOLDEN_SITE = `${resolve(dirname(fileURLToPath(import.meta.url)), "../../../testdata/site")}/`;

/** The site named by CRIMEMAP_SITE_DIR, or null when none is. */
export function realSiteDir(): string | null {
  const dir = process.env.CRIMEMAP_SITE_DIR;
  return dir ? dir.replace(/[\\/]?$/, "/") : null;
}

/**
 * A loader that reads `dir` instead of fetching over HTTP. Query strings (the
 * cache-busting versions) are dropped; a missing file answers 404.
 */
export function diskLoader(dir: string, requested: string[] = []): Loader {
  return createLoader({
    baseUrl: "",
    fetch: async (url) => {
      const path = url.split("?")[0];
      requested.push(url);
      try {
        return new Response(await readFile(dir + path));
      } catch {
        return new Response(null, { status: 404 });
      }
    },
  });
}

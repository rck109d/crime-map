import { createHash } from "node:crypto";
import preact from "@preact/preset-vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** Every outside origin the page talks to: the basemap and the two place-search services. */
const BASEMAP = "https://tiles.openfreemap.org";
const PLACE_SEARCH = ["https://photon.komoot.io", "https://nominatim.openstreetmap.org"];

/**
 * A Content-Security-Policy for the built page. GitHub Pages cannot send
 * headers, so it goes in a <meta> tag (which cannot set frame-ancestors).
 * Inline scripts are allowed by hash, worked out here, so editing one can
 * never leave a stale hash behind. Build only: the dev server injects its own scripts.
 */
function contentSecurityPolicy(): Plugin {
  return {
    name: "content-security-policy",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        // Hashed as the browser sees the script: HTML parsing turns CRLF and CR
        // into LF first, so a Windows checkout would otherwise get a wrong hash.
        const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => {
          const parsed = code.replace(/\r\n?/g, "\n");
          return `'sha256-${createHash("sha256").update(parsed).digest("base64")}'`;
        });
        const policy = [
          "default-src 'self'",
          `script-src 'self' ${inline.join(" ")}`,
          // Inline style attributes position the bottom sheet, chart bars and legend dots.
          "style-src 'self' 'unsafe-inline'",
          `img-src 'self' data: blob: ${BASEMAP}`,
          `connect-src 'self' ${BASEMAP} ${PLACE_SEARCH.join(" ")}`,
          "worker-src 'self' blob:",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
        ].join("; ");
        const charset = '<meta charset="utf-8" />';
        if (!html.includes(charset)) throw new Error("index.html lost its charset meta; place the CSP by hand");
        return html.replace(charset, `${charset}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  // Relative asset paths, so the build works under /crime-map/ on GitHub
  // Pages, on a custom domain, or from any other sub-path.
  base: "./",
  plugins: [preact(), contentSecurityPolicy()],
  build: { target: "es2022", sourcemap: true },
  test: {
    environment: "node",
    // `npm run bench` (mode "bench") runs the timings on real data instead of the tests.
    include: mode === "bench" ? ["src/**/*.bench.ts"] : ["src/**/*.test.ts"],
    ...(mode === "bench" && { testTimeout: 600_000, fileParallelism: false, silent: false }),
  },
}));

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // exifr lazy-loads node:zlib for compressed PNG metadata; bundled, that import fails silently.
  // PGlite (DATABASE_URL=pglite: under next dev) loads its WASM and data files from its own folder.
  // axe-core's injected source is its own module text (axe.source), which a bundler would rewrite.
  serverExternalPackages: ["exifr", "@electric-sql/pglite", "axe-core"],
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;

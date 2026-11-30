import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Server-only modules are tested in Node: load the marker's no-op build (its react-server export).
      "server-only": fileURLToPath(new URL("./node_modules/server-only/empty.js", import.meta.url)),
    },
  },
  // RENDER_JS=0: no test launches a real browser; render tests inject their own.
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 20_000, env: { RENDER_JS: "0" } },
});

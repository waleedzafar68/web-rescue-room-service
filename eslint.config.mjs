import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Rooms make no network calls of their own: the audited site only through ctx.fetcher (passive
// policy, caps, safeFetch), fixed public APIs only through fetchPublicJson.
const NETWORK_MODULES = ["http", "https", "net", "tls", "dns", "dns/promises", "undici", "child_process"];
const ROOM_NETWORK_MESSAGE =
  "Rooms make no network calls of their own: use ctx.fetcher for the audited site, or fetchPublicJson from @/lib/collect/publicApi.";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/lib/rooms/**/*.ts", "src/lib/rooms/**/*.tsx"],
    rules: {
      "no-restricted-globals": ["error", { name: "fetch", message: ROOM_NETWORK_MESSAGE }],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            ...NETWORK_MODULES.flatMap((m) => [m, `node:${m}`]).map((name) => ({ name, message: ROOM_NETWORK_MESSAGE })),
            { name: "@/lib/safeFetch", importNames: ["safeFetch", "createSafeFetch"], message: ROOM_NETWORK_MESSAGE },
            // A browser opens its own connections; the pipeline renders once and hands rooms ctx.renderedHtml.
            ...["playwright", "playwright-core"].map((name) => ({ name, message: ROOM_NETWORK_MESSAGE })),
            { name: "@/lib/collect/render", importNames: ["renderPage", "createRouteHandler"], message: ROOM_NETWORK_MESSAGE },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;

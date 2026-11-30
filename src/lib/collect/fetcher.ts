// ctx.fetcher: the shared, memoised, capped fetcher for extra resources (PLAN step 4, "The passive
// boundary"). It only fetches what a browser or crawler visiting the page would also request, and
// never a guessed path: well-known files on the site (robots.txt, sitemap.xml, security.txt,
// llms.txt, favicon.ico), the home page on the http/https and apex/www variants, and URLs that the
// page, its stylesheets, robots.txt or a fetched sitemap link to. Everything goes through safeFetch.

import type { FetchOutcome, PageResources, ResourceKind, SafeResponse, SiteFetcher } from "../contracts";
import { sameSite } from "../guard";
import { createLimiter } from "../limit";
import { safeFetch, SafeFetchError, type SafeFetchOptions } from "../safeFetch";

type FetchImpl = (url: string, opts: SafeFetchOptions) => Promise<SafeResponse>;

// Per kind: how many requests per run, bytes per response, time per request, Accept header.
// The caps are the app's own (KAYAK alone links 51 stylesheets).
const KIND: Record<ResourceKind, { count: number; maxBytes: number; timeoutMs: number; accept: string; rangeRead?: boolean }> = {
  robots: { count: 2, maxBytes: 512_000, timeoutMs: 8_000, accept: "text/plain,*/*;q=0.8" },
  sitemap: { count: 6, maxBytes: 5_000_000, timeoutMs: 15_000, accept: "application/xml,text/xml,*/*;q=0.8" },
  security_txt: { count: 1, maxBytes: 32_000, timeoutMs: 8_000, accept: "text/plain,*/*;q=0.8" },
  llms_txt: { count: 1, maxBytes: 256_000, timeoutMs: 8_000, accept: "text/plain,text/markdown,*/*;q=0.8" },
  favicon: { count: 2, maxBytes: 128_000, timeoutMs: 8_000, accept: "image/*,*/*;q=0.8" },
  stylesheet: { count: 20, maxBytes: 1_000_000, timeoutMs: 10_000, accept: "text/css,*/*;q=0.1" },
  script: { count: 20, maxBytes: 2_000_000, timeoutMs: 10_000, accept: "*/*" },
  image: { count: 10, maxBytes: 65_536, timeoutMs: 8_000, accept: "image/avif,image/webp,image/*,*/*;q=0.8", rangeRead: true },
  page: {
    // Searchability's link sample (20 HEAD), child page, host variant, sitemap sample (5, plus GET retries) and canonical
    // target, Shield's one page and Text slop's five-page sample run at once; 30 starved whichever room asked last.
    count: 40,
    maxBytes: 2_000_000,
    timeoutMs: 12_000,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  },
  other: { count: 5, maxBytes: 1_000_000, timeoutMs: 10_000, accept: "*/*" },
};
export const TOTAL_BYTES_PER_RUN = 30_000_000; // also the renderer's byte cap (render.ts)
const CONCURRENCY = 4;
const MAX_DISCOVERED = 5_000;

const WELL_KNOWN = new Set(["/robots.txt", "/sitemap.xml", "/.well-known/security.txt", "/llms.txt", "/favicon.ico"]);

function keyOf(u: URL): string {
  const c = new URL(u.href);
  c.hash = "";
  return c.href;
}

// url(...) targets. The unquoted form cannot contain "(" so each match attempt stops at the next
// "url(": the old pattern backtracked quadratically on "url(url(url(...", freezing the instance.
export const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'"()\s]+))\s*\)/gi;

// url(...) and @import targets in CSS text.
export function cssUrls(css: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(CSS_URL_RE)) out.push((m[1] ?? m[2] ?? m[3]).trim());
  for (const m of css.matchAll(/@import\s+(['"])([^'"]+)\1/gi)) out.push(m[2].trim());
  return out.filter((u) => !u.startsWith("data:"));
}

export function createSiteFetcher(opts: {
  pageUrl: string;
  resources: PageResources;
  // Extra URLs referenced by the page (inline styles, preloads, iframes) that a browser fetches.
  extraDiscovered?: string[];
  signal?: AbortSignal;
  fetchImpl?: FetchImpl;
}): SiteFetcher {
  const fetchImpl: FetchImpl = opts.fetchImpl ?? safeFetch;
  const page = new URL(opts.pageUrl);
  const discovered = new Set<string>();
  const counts = new Map<ResourceKind, number>();
  const memo = new Map<string, Promise<FetchOutcome>>();
  const limiter = createLimiter(CONCURRENCY);
  let totalBytes = 0;

  const discover = (raw: string, base: string) => {
    if (discovered.size >= MAX_DISCOVERED) return;
    try {
      const u = new URL(raw, base);
      if (u.protocol === "http:" || u.protocol === "https:") discovered.add(keyOf(u));
    } catch {
      /* ignore malformed */
    }
  };
  const r = opts.resources;
  for (const u of [opts.pageUrl, ...r.stylesheets, ...r.scripts, ...r.images, ...r.icons, ...r.links, ...(opts.extraDiscovered ?? [])])
    discover(u, opts.pageUrl);

  const allowed = (u: URL): boolean => {
    if (sameSite(u, page) && !u.search && (WELL_KNOWN.has(u.pathname) || u.pathname === "/")) return true;
    return discovered.has(keyOf(u));
  };

  // Learn new links from what was fetched, so a stylesheet's fonts or a sitemap's pages become fetchable.
  const learn = (kind: ResourceKind, res: SafeResponse) => {
    if (res.status >= 400 || !res.body.length) return;
    if (kind === "stylesheet") for (const u of cssUrls(res.text())) discover(u, res.url);
    else if (kind === "robots") for (const m of res.text().matchAll(/^\s*sitemap:\s*(\S+)/gim)) discover(m[1], res.url);
    else if (kind === "sitemap") {
      let n = 0;
      for (const m of res.text().matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
        discover(m[1].replace(/&amp;/g, "&"), res.url);
        if (++n >= 1000) break;
      }
    }
  };

  return {
    get(url, { kind = "other", method = "GET" } = {}) {
      let u: URL;
      try {
        u = new URL(url, opts.pageUrl);
      } catch {
        return Promise.resolve({ ok: false, error: "blocked_url", detail: "That is not a valid address." });
      }
      const key = `${method} ${keyOf(u)}`;
      const hit = memo.get(key);
      if (hit) return hit;
      if (!allowed(u)) {
        return Promise.resolve({
          ok: false,
          error: "not_discovered",
          detail: "Not linked from the page: passive checks only fetch what a browser visit would.",
        });
      }
      const spec = KIND[kind];
      const used = counts.get(kind) ?? 0;
      if (used >= spec.count || totalBytes >= TOTAL_BYTES_PER_RUN) {
        return Promise.resolve({ ok: false, error: "cap_reached", detail: `The per-run limit for ${kind} requests was reached.` });
      }
      counts.set(kind, used + 1);
      const p: Promise<FetchOutcome> = limiter
        .run(() =>
          fetchImpl(u.href, {
            method,
            accept: spec.accept,
            maxBytes: spec.maxBytes,
            rangeRead: spec.rangeRead,
            timeoutMs: spec.timeoutMs,
            signal: opts.signal,
          }),
        )
        .then((res): FetchOutcome => {
          totalBytes += res.body.length;
          learn(kind, res);
          return { ok: true, res };
        })
        .catch((err): FetchOutcome => {
          if (err instanceof SafeFetchError) return { ok: false, error: err.code, detail: err.message };
          return { ok: false, error: "network", detail: "The request failed." };
        });
      memo.set(key, p);
      return p;
    },
    discover(urls) {
      for (const u of urls) discover(u, opts.pageUrl);
    },
  };
}

// JavaScript rendering for pages whose server HTML is an empty app shell (docs/ARCHITECTURE.md,
// "Rendering client-side pages"). One shared headless Chromium renders the page so the rooms that
// judge what a visitor reads see what a browser shows. Chromium opens no connection of its own:
// every request it makes is intercepted and either served through safeFetch (the SSRF guard:
// public addresses only, DNS checked, ports 80 and 443) or aborted. GET and HEAD only; images,
// media, fonts, websockets, service workers, downloads, popups and every document but the page
// itself are refused. Time, requests, bytes and concurrency are capped. Never throws.

import { load, type CheerioAPI } from "cheerio";
import type { Browser, BrowserContext, Page, Route, WebSocketRoute } from "playwright";
import type { Fact, RenderOutcome, SafeResponse } from "../contracts";
import { createLimiter } from "../limit";
import { safeFetch, USER_AGENT, type SafeFetchOptions } from "../safeFetch";
import { TOTAL_BYTES_PER_RUN } from "./fetcher";
import { loadCapped, PageTooComplexError } from "./page";

type FetchImpl = (url: string, opts: SafeFetchOptions) => Promise<SafeResponse>;

export const RENDERER_UNAVAILABLE = "renderer unavailable";
const RENDER_MS = 15_000; // one render, from the browser to the rendered HTML
const QUEUE_MS = 15_000; // longest wait for a free render slot
// Playwright calls can outlive their own timeouts on a starved host: the caller stops waiting this
// long after RENDER_MS, and the shared browser is closed so the stuck render frees its slot.
const GRACE_MS = 3_000;
const TIMED_OUT = `the page did not finish within ${RENDER_MS / 1000} seconds`;
const BUSY = "the renderer was busy with other pages";
const SLOTS = createLimiter(2); // renders at once per process
const MAX_REQUESTS = 150; // per render
const REQUEST_MAX_BYTES = 5_000_000; // one script bundle; the render as a whole stops at TOTAL_BYTES_PER_RUN
const REQUEST_TIMEOUT_MS = 10_000;
const REQUEST_CONCURRENCY = 6; // what a browser opens per host
const MAX_HTML_CHARS = 3_000_000; // the page fetch's own cap
const STEADY_MS = 750; // body text unchanged this long counts as finished
const THIN_WORDS = 50; // fewer words than this is not yet a page to judge (seo.app_shell's threshold)
const SKIPPED_TYPES = new Set(["image", "media", "font"]); // not needed to read text
// The body handed to Chromium is already decoded and whole.
const DROPPED_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

// Behind the route handler, in case a connection ever skips it (a preconnect, a DNS prefetch,
// WebRTC): no name resolves, and everything else would go to a proxy whose name cannot exist
// (.invalid, RFC 6761). No JIT and a heap cap shrink what a hostile page's scripts can do.
const ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--js-flags=--jitless --max-old-space-size=512"];
const PROXY = { server: "http://proxy.invalid:9" };
// The browser gets no server environment variables (keys stay with the app).
const BROWSER_ENV = Object.fromEntries(["HOME", "TMPDIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const firstLine = (err: unknown) => String((err as Error)?.message ?? err).split("\n")[0].slice(0, 200);

// The text a crawler reads in the server HTML, and the empty app shell test: under 50 words and an
// empty framework root. Searchability reports it as seo.app_shell; the renderer runs only when it holds.
export function serverText($: CheerioAPI): { text: string; words: number; appShell: boolean } {
  const body = $("body").clone();
  body.find("script, style, noscript, template, svg, iframe").remove();
  const text = clean(body.text());
  const words = text ? text.split(" ").length : 0;
  const rootEmpty = $("#root, #__next, #app, #__nuxt, [data-reactroot], app-root").toArray().some((el) => !clean($(el).text()));
  return { text, words, appShell: words < THIN_WORDS && rootEmpty };
}

// The one decision: render only an empty app shell. A page with real server text is never rendered.
export function needsRender(html: string): boolean {
  return serverText(load(html)).appShell;
}

// Room wording names the server HTML; a room that read the rendered page says so instead.
export function renderedWording(s: string): string {
  return s
    .replace(/this page's server HTML/g, "the rendered page")
    .replace(/server HTML/g, "rendered page")
    .replace(/ \(before (?:JavaScript|scripts run)\)/g, "")
    .replace(/before (?:JavaScript runs|any script runs)/g, "after JavaScript ran");
}
// A fact a crawler-facing room read from the rendered page: "html" becomes "rendered", its label reworded.
export const renderedFact = (f: Fact): Fact => ({ ...f, ...(f.source === "html" ? { source: "rendered" as const } : {}), ...(f.label ? { label: renderedWording(f.label) } : {}) });
export const renderedNote = (ms: number) =>
  `The server sent an empty app shell, so this room read the page after its JavaScript ran (${(ms / 1000).toFixed(1)} s), as a visitor's browser shows it.`;
export const renderFailedNote = (reason: string) =>
  `The server sent an empty app shell, and running its JavaScript failed (${reason}), so this room read the server HTML only.`;

export interface Rendered {
  outcome: RenderOutcome;
  html?: string; // only when rendered
}
const failed = (reason: string, ms: number): Rendered => ({ outcome: { status: "failed", reason, ms } });

type RouteLike = Pick<Route, "request" | "fulfill" | "abort">;

// Every request Chromium makes lands here. The page itself is served once from the server HTML
// already fetched; any other document (a navigation, a frame, a popup) is refused; everything else
// goes through safeFetch or is aborted.
export function createRouteHandler(opts: { url: string; html: string; fetch: FetchImpl; signal: AbortSignal; deadline: number }) {
  const page = withoutHash(opts.url);
  const limiter = createLimiter(REQUEST_CONCURRENCY);
  let documentServed = false;
  let requests = 0;
  let bytes = 0;
  return async (route: RouteLike): Promise<void> => {
    const req = route.request();
    const method = req.method();
    const type = req.resourceType();
    const url = withoutHash(req.url());
    try {
      if (!url || (method !== "GET" && method !== "HEAD") || opts.signal.aborted) return await route.abort("blockedbyclient");
      if (type === "document") {
        // 204 No Content: the browser stays where it is. An abort would replace the page with Chromium's error page.
        if (documentServed || url !== page || !req.isNavigationRequest()) return await route.fulfill({ status: 204 });
        documentServed = true;
        return await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: opts.html });
      }
      if (SKIPPED_TYPES.has(type) || requests >= MAX_REQUESTS || bytes >= TOTAL_BYTES_PER_RUN) return await route.abort("blockedbyclient");
      requests++;
      const res = await limiter.run(() =>
        opts.fetch(url, {
          method,
          accept: req.headers().accept || "*/*",
          maxBytes: Math.max(1, Math.min(REQUEST_MAX_BYTES, TOTAL_BYTES_PER_RUN - bytes)),
          timeoutMs: Math.max(1, Math.min(REQUEST_TIMEOUT_MS, opts.deadline - Date.now())),
          signal: opts.signal,
        }),
      );
      bytes += res.body.length;
      const headers = Object.fromEntries(Object.entries(res.headers).filter(([k]) => !DROPPED_HEADERS.has(k)));
      await route.fulfill({ status: res.status, headers, body: res.body });
    } catch {
      // safeFetch refused it (private address, bad port, IP literal...) or it failed: the page sees a network error.
      await route.abort("failed").catch(() => undefined);
    }
  };
}

// http(s) only, fragment removed; null for any other scheme.
function withoutHash(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

const originOf = (raw: string) => {
  const u = withoutHash(raw);
  return u ? new URL(u).origin : null;
};

// WebSockets are closed before they connect (no connectToServer).
export function blockWebSocket(ws: Pick<WebSocketRoute, "close">): Promise<void> {
  return ws.close({ code: 1008, reason: "Blocked by a passive audit" }).catch(() => undefined);
}

let shared: Promise<Browser> | null = null;

// One browser per process, launched on first use and again after it crashed or closed.
function sharedBrowser(): Promise<Browser> {
  if (shared) return shared;
  const p = (async () => {
    const { chromium } = await import("playwright");
    const opts = { args: ARGS, proxy: PROXY, env: BROWSER_ENV, timeout: RENDER_MS };
    // The OS sandbox where the host allows it; a container without user namespaces needs it off.
    return chromium.launch({ ...opts, chromiumSandbox: true }).catch((err) => {
      console.warn(`[render] Chromium sandbox unavailable, launching without it: ${firstLine(err)}`);
      return chromium.launch({ ...opts, chromiumSandbox: false });
    });
  })();
  shared = p;
  const forget = () => {
    if (shared === p) shared = null;
  };
  p.then((b) => b.on("disconnected", forget), forget);
  return p;
}

export interface RenderDeps {
  fetch: FetchImpl;
  browser: () => Promise<Browser>;
}

// Renders the page when its server HTML is an empty app shell. Waits at most QUEUE_MS for a slot.
export async function renderPage(input: { url: string; html: string; signal: AbortSignal }, deps: Partial<RenderDeps> = {}): Promise<Rendered> {
  if (!needsRender(input.html)) return { outcome: { status: "not-needed" } };
  if (process.env.RENDER_JS === "0") return failed(RENDERER_UNAVAILABLE, 0);
  const d: RenderDeps = { fetch: safeFetch, browser: sharedBrowser, ...deps };
  let gaveUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStart: () => void = () => undefined;
  // Settles as busy when no slot frees up in QUEUE_MS, or as timed out when a started render overruns.
  const fallback = new Promise<Rendered>((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve(failed(BUSY, QUEUE_MS));
    }, QUEUE_MS);
    onStart = () => {
      clearTimeout(timer);
      timer = setTimeout(() => resolve(failed(TIMED_OUT, RENDER_MS + GRACE_MS)), RENDER_MS + GRACE_MS);
    };
  });
  const job = SLOTS.run(async () => {
    if (gaveUp) return failed(BUSY, QUEUE_MS);
    onStart();
    return renderNow(input, d);
  }).catch(() => failed("the browser failed", 0));
  try {
    return await Promise.race([job, fallback]);
  } finally {
    clearTimeout(timer);
  }
}

async function renderNow(input: { url: string; html: string; signal: AbortSignal }, d: RenderDeps): Promise<Rendered> {
  const started = Date.now();
  const deadline = started + RENDER_MS;
  const elapsed = () => Date.now() - started;
  if (input.signal.aborted) return failed("the audit was cancelled", 0);
  let context: BrowserContext | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    void context?.close().catch(() => undefined);
  };
  let browser: Browser | undefined;
  const timer = setTimeout(stop, RENDER_MS);
  const kill = setTimeout(() => void browser?.close().catch(() => undefined), RENDER_MS + GRACE_MS);
  input.signal.addEventListener("abort", stop, { once: true });
  try {
    try {
      browser = await d.browser();
    } catch (err) {
      console.error(`[render] ${RENDERER_UNAVAILABLE}: ${firstLine(err)}`);
      return failed(RENDERER_UNAVAILABLE, elapsed());
    }
    context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
      permissions: [],
      userAgent: USER_AGENT,
      viewport: { width: 1280, height: 800 },
    });
    if (stopped) throw new Error("stopped");
    await context.route("**/*", createRouteHandler({ ...input, fetch: d.fetch, deadline }));
    await context.routeWebSocket(() => true, blockWebSocket);
    const page = await context.newPage();
    context.on("page", (popup) => void popup.close().catch(() => undefined));
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
    // A load event that never comes is not fatal: read whatever the page shows by then.
    await page.goto(input.url, { waitUntil: "load", timeout: Math.max(1, deadline - Date.now()) }).catch((err) => {
      if ((err as Error)?.name !== "TimeoutError") throw err;
    });
    await settle(page, deadline);
    if (stopped) throw new Error("stopped");
    // A script may change the path or query (history.pushState); a new origin or scheme means it left.
    if (originOf(page.url()) !== originOf(input.url)) return failed("the page left its own address", elapsed());
    const html = await page.evaluate((max) => {
      const h = document.documentElement.outerHTML;
      return typeof h === "string" && h.length <= max ? h : null;
    }, MAX_HTML_CHARS);
    if (typeof html !== "string" || html.length > MAX_HTML_CHARS) return failed("the page grew past 3 MB after its scripts ran", elapsed());
    try {
      loadCapped(html);
    } catch (err) {
      if (err instanceof PageTooComplexError) return failed("the page's markup grew too large to read after its scripts ran", elapsed());
      throw err;
    }
    return { outcome: { status: "rendered", ms: elapsed() }, html };
  } catch (err) {
    if (input.signal.aborted) return failed("the audit was cancelled", elapsed());
    if (stopped) return failed(TIMED_OUT, elapsed());
    console.error(`[render] ${firstLine(err)}`);
    return failed("the browser could not load the page", elapsed());
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", stop);
    await context?.close().catch(() => undefined);
    clearTimeout(kill);
  }
}

// After load: until the network is idle or the body text stops growing, whichever comes first,
// once the page shows real text. A loading screen (a name or a spinner for a few seconds before
// the content) keeps it waiting, up to a second before the deadline, which is kept to read the page.
async function settle(page: Page, deadline: number): Promise<void> {
  const until = deadline - 1_000;
  let idle = false;
  void page.waitForLoadState("networkidle", { timeout: Math.max(1, until - Date.now()) }).then(
    () => (idle = true),
    () => undefined,
  );
  let last = -1;
  let since = Date.now();
  while (Date.now() < until) {
    const words = await page.evaluate(() => (document.body?.innerText ?? "").split(/\s+/).filter(Boolean).length).catch(() => -1);
    if (words !== last) [last, since] = [words, Date.now()];
    const unchanged = Date.now() - since;
    if (words >= THIN_WORDS && (unchanged >= STEADY_MS || (idle && unchanged > 0))) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

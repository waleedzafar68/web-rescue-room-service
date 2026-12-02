// JavaScript rendering for pages whose server HTML is an empty app shell (docs/ARCHITECTURE.md,
// "Rendering client-side pages"). One shared headless Chromium renders the page so the rooms that
// judge what a visitor reads see what a browser shows. Chromium opens no connection of its own:
// every request it makes is intercepted and either served through safeFetch (the SSRF guard:
// public addresses only, DNS checked, ports 80 and 443) or aborted. GET and HEAD only; images,
// media, fonts, websockets, service workers, downloads, popups and every document but the page
// itself are refused. Time, requests, bytes and concurrency are capped. Never throws.
// Once the page settled, axe-core checks it for accessibility in the same browser.

import { load, type CheerioAPI } from "cheerio";
import type { Browser, BrowserContext, Page, Route, WebSocketRoute } from "playwright";
import { z } from "zod";
import type { AxeSummary, AxeViolation, Fact, RenderOutcome, SafeResponse } from "../contracts";
import { createLimiter, type Limiter } from "../limit";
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
// The renderer's process state lives on globalThis, as the db handle does: the build gives this module a
// separate instance per entry (the audit routes, and the deep audit runner loaded from instrumentation),
// and each would otherwise get its own two slots and its own Chromium.
const gRender = globalThis as { __wrrRender?: { slots: Limiter; shared: Promise<Browser> | null } };
const state = (gRender.__wrrRender ??= { slots: createLimiter(2), shared: null }); // 2 renders at once per process
const SLOTS = state.slots;
// The same two slots, for the deep audit's PDF export: renders and PDFs together never pass 2 at once.
export const RENDER_SLOTS: Limiter = SLOTS;
const MAX_REQUESTS = 150; // per render
const REQUEST_MAX_BYTES = 5_000_000; // one script bundle; the render as a whole stops at TOTAL_BYTES_PER_RUN
const REQUEST_TIMEOUT_MS = 10_000;
const REQUEST_CONCURRENCY = 6; // what a browser opens per host
const MAX_HTML_CHARS = 3_000_000; // the page fetch's own cap
const STEADY_MS = 750; // body text unchanged this long counts as finished
const THIN_WORDS = 50; // fewer words than this is not yet a page to judge (seo.app_shell's threshold)
const SKIPPED_TYPES = new Set(["image", "media", "font"]); // not needed to read text
const SCROLL_MS = 2_000; // down the page and back once settled, so sections shown on scroll are there
const SCROLL_STEPS = 6;
const SCROLL_PAUSE_MS = 250;
const AXE_MIN_MS = 1_000; // less time than this left before the deadline: axe is skipped
// Lighthouse 13.6.0's own axe.run choice (core/gather/gatherers/accessibility.js, Apache-2.0): WCAG 2 A
// and AA, plus the rules it switches on or off by id, so the same checks run as in Google's test.
const AXE_TAGS = ["wcag2a", "wcag2aa"];
const AXE_RULES = Object.fromEntries([
  ...["accesskeys", "aria-allowed-role", "aria-conditional-attr", "aria-deprecated-role", "aria-dialog-name", "aria-prohibited-attr", "aria-treeitem-name", "aria-text",
    "autocomplete-valid", "empty-heading", "heading-order", "html-xml-lang-mismatch", "identical-links-same-purpose", "image-redundant-alt", "input-button-name",
    "label-content-name-mismatch", "landmark-one-main", "link-in-text-block", "meta-viewport", "presentation-role-conflict", "select-name", "skip-link", "svg-img-alt",
    "tabindex", "table-duplicate-name", "table-fake-caption", "target-size", "td-has-header"].map((id) => [id, { enabled: true }]),
  ...["area-alt", "aria-braille-equivalent", "aria-roledescription", "audio-caption", "blink", "duplicate-id", "frame-focusable-content", "frame-title-unique", "marquee",
    "nested-interactive", "no-autoplay-audio", "role-img-alt", "scrollable-region-focusable", "server-side-image-map", "summary-name", "aria-tab-name"].map((id) => [id, { enabled: false }]),
]);
const AXE_MAX_CHARS = 200_000; // the compact result as JSON, checked again here
const AXE_MAX_RULES = 200;
const AXE_SNIPPETS = 3;
const AXE_SNIPPET_CHARS = 200;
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

// One browser per process, launched on first use and again after it crashed or closed.
export function sharedBrowser(): Promise<Browser> {
  if (state.shared) return state.shared;
  const p = (async () => {
    const { chromium } = await import("playwright");
    const opts = { args: ARGS, proxy: PROXY, env: BROWSER_ENV, timeout: RENDER_MS };
    // The OS sandbox where the host allows it; a container without user namespaces needs it off.
    return chromium.launch({ ...opts, chromiumSandbox: true }).catch((err) => {
      console.warn(`[render] Chromium sandbox unavailable, launching without it: ${firstLine(err)}`);
      return chromium.launch({ ...opts, chromiumSandbox: false });
    });
  })();
  state.shared = p;
  const forget = () => {
    if (state.shared === p) state.shared = null;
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
      // Animation libraries that honour it show content at once instead of fading it in.
      reducedMotion: "reduce",
    });
    if (stopped) throw new Error("stopped");
    await context.route("**/*", createRouteHandler({ ...input, fetch: d.fetch, deadline }));
    await context.routeWebSocket(() => true, blockWebSocket);
    const page = await context.newPage();
    context.on("page", (popup) => void popup.close().catch(() => undefined));
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
    const navStart = Date.now();
    // Only until the server's answer arrives: settle watches for the text while the rest loads.
    await page.goto(input.url, { waitUntil: "commit", timeout: Math.max(1, deadline - Date.now()) });
    const contentVisibleMs = await settle(page, deadline, navStart);
    await scrollThrough(page, Math.min(SCROLL_MS, deadline - 1_000 - Date.now()));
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
    const ms = elapsed();
    // Never past the deadline, when the context closes: the HTML is already read, so the render stands either way.
    const axe = await runAxe(page, context, deadline - 500 - Date.now());
    return { outcome: { status: "rendered", ms, ...(contentVisibleMs !== undefined ? { contentVisibleMs } : {}), axe }, html };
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
// the content) keeps it waiting, up to a second before the deadline, which is kept to read the page;
// a load event that never comes is not fatal. Watching starts before load, so the time from navStart
// until the page first showed real text, returned when it did, does not wait on slow files.
async function settle(page: Page, deadline: number, navStart: number): Promise<number | undefined> {
  const until = deadline - 1_000;
  let loaded = false;
  let idle = false;
  void page.waitForLoadState("load", { timeout: Math.max(1, until - Date.now()) }).then(
    () => (loaded = true),
    () => undefined,
  );
  void page.waitForLoadState("networkidle", { timeout: Math.max(1, until - Date.now()) }).then(
    () => (idle = true),
    () => undefined,
  );
  let last = -1;
  let since = Date.now();
  let visible: number | undefined;
  while (Date.now() < until) {
    const words = await page.evaluate(() => (document.body?.innerText ?? "").split(/\s+/).filter(Boolean).length).catch(() => -1);
    if (words >= THIN_WORDS) visible ??= Date.now() - navStart;
    if (!loaded) {
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    if (words !== last) [last, since] = [words, Date.now()];
    const unchanged = Date.now() - since;
    if (words >= THIN_WORDS && (unchanged >= STEADY_MS || (idle && unchanged > 0))) return visible;
    await new Promise((r) => setTimeout(r, 250));
  }
  return visible;
}

// Settles with p, or with null after ms or when p fails.
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, ms))))]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Down to the bottom in steps and back to the top, so content revealed on scroll is in the page.
// One call in the page, cut off after ms whatever the page does to its own timers.
async function scrollThrough(page: Page, ms: number): Promise<void> {
  if (ms <= 0) return;
  await within(
    page.evaluate(
      async ({ steps, pause }) => {
        const wait = () => new Promise((r) => setTimeout(r, pause));
        for (let i = 1; i <= steps; i++) {
          window.scrollTo(0, (document.documentElement.scrollHeight * i) / steps);
          await wait();
        }
        window.scrollTo(0, 0);
        await wait();
      },
      { steps: SCROLL_STEPS, pause: SCROLL_PAUSE_MS },
    ),
    ms,
  );
}

// The server's own copy of axe-core: its source to inject, and its rule summaries by id. A failed
// import is forgotten, so the next render tries again.
let axeLib: Promise<{ source: string; help: ReadonlyMap<string, string> }> | null = null;
const axeLibrary = () =>
  (axeLib ??= import("axe-core").then(
    ({ default: axe }) => ({ source: axe.source, help: new Map(axe.getRules().map((r) => [r.ruleId, r.help])) }),
    (err) => {
      axeLib = null;
      throw err;
    },
  ));

// Runs in the isolated world, after axe-core's source: the compact result as JSON text, or null when too long.
const axeInPage = async ({ tags, rules, snippets, chars, max }: { tags: string[]; rules: object; snippets: number; chars: number; max: number }) => {
  type Rule = { id: string; impact?: string | null; error?: unknown; nodes: { html: string }[] };
  const axe = (window as unknown as { axe: { run: (c: Document, o: object) => Promise<{ violations: Rule[]; passes: Rule[]; incomplete: Rule[] }> } }).axe;
  const r = await axe.run(document, { runOnly: { type: "tag", values: tags }, rules, resultTypes: ["violations"], selectors: false, iframes: false, preload: false });
  const s = JSON.stringify({
    violations: r.violations.map((v) => ({ id: v.id, impact: v.impact ?? null, nodes: v.nodes.length, snippets: v.nodes.slice(0, snippets).map((n) => String(n.html).slice(0, chars)) })),
    passes: r.passes.map((p) => p.id),
    // A rule that threw is left out, as Lighthouse leaves it unscored.
    incomplete: r.incomplete.filter((p) => !p.error).map((p) => p.id),
  });
  return s.length <= max ? s : null;
};

// axe-core in the page with Lighthouse's rule choice. It runs in an isolated world (the page's DOM,
// its own JavaScript globals), as Lighthouse runs it, so the page's scripts cannot replace axe or the
// built-ins it uses, and the page's Content-Security-Policy does not block it. Null when it fails,
// overruns ms or returns anything but the compact shape.
async function runAxe(page: Page, context: BrowserContext, ms: number): Promise<AxeSummary | null> {
  if (ms < AXE_MIN_MS) return null;
  const started = Date.now();
  try {
    const lib = await axeLibrary();
    const raw = await within(
      (async () => {
        const cdp = await context.newCDPSession(page);
        const { frameTree } = await cdp.send("Page.getFrameTree");
        const { executionContextId: contextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "audit-axe" });
        const loaded = await cdp.send("Runtime.evaluate", { expression: lib.source, contextId });
        if (loaded.exceptionDetails) return null;
        const args = { tags: AXE_TAGS, rules: AXE_RULES, snippets: AXE_SNIPPETS, chars: AXE_SNIPPET_CHARS, max: AXE_MAX_CHARS };
        const res = await cdp.send("Runtime.evaluate", { expression: `(${axeInPage.toString()})(${JSON.stringify(args)})`, contextId, awaitPromise: true, returnByValue: true });
        return res.exceptionDetails ? null : (res.result.value as unknown);
      })(),
      ms - (Date.now() - started),
    );
    if (raw === null) console.warn("[render] axe-core failed or did not finish in time");
    return parseAxe(raw, lib.help);
  } catch (err) {
    console.warn(`[render] axe-core did not run: ${firstLine(err)}`);
    return null;
  }
}

const RULE_ID = z.string().regex(/^[a-z0-9-]{1,80}$/);
const AXE_SHAPE = z.object({
  violations: z
    .array(
      z.object({
        id: RULE_ID,
        impact: z.enum(["minor", "moderate", "serious", "critical"]).nullable(),
        nodes: z.number().int().min(1).max(1_000_000),
        snippets: z.array(z.string().max(AXE_SNIPPET_CHARS)).max(AXE_SNIPPETS),
      }),
    )
    .max(AXE_MAX_RULES),
  passes: z.array(RULE_ID).max(AXE_MAX_RULES),
  incomplete: z.array(RULE_ID).max(AXE_MAX_RULES),
});

// axe-core's answer as untrusted page data: the JSON text, capped, in the compact shape, with rule
// ids the server's copy of axe-core knows (help maps each to its summary). Null otherwise; never throws.
export function parseAxe(raw: unknown, help: ReadonlyMap<string, string>): AxeSummary | null {
  if (typeof raw !== "string" || raw.length > AXE_MAX_CHARS) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const r = AXE_SHAPE.safeParse(json);
  if (!r.success) return null;
  const violations: AxeViolation[] = [];
  for (const v of r.data.violations) if (help.has(v.id) && !violations.some((x) => x.id === v.id)) violations.push({ ...v, help: help.get(v.id)! });
  // A rule with one failing element is a violation, whatever its other elements did.
  const failed = new Set(violations.map((v) => v.id));
  const ids = (list: string[]) => [...new Set(list)].filter((id) => help.has(id) && !failed.has(id));
  return { violations, passes: ids(r.data.passes), incomplete: ids(r.data.incomplete) };
}

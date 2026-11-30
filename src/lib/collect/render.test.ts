import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import type { SafeResponse } from "../contracts";
import { createSafeFetch, isBlockedAddress, type SafeFetchOptions } from "../safeFetch";
import { TOTAL_BYTES_PER_RUN } from "./fetcher";
import { blockWebSocket, createRouteHandler, needsRender, parseAxe, renderedWording, renderPage, RENDERER_UNAVAILABLE } from "./render";

const PAGE = "https://app.example/";
const SHELL = '<!doctype html><html><head><title>App</title><script type="module" src="/assets/index.js"></script></head><body><div id="root"></div></body></html>';
const WORDS = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");

function res(over: Partial<SafeResponse> = {}): SafeResponse {
  const body = over.body ?? Buffer.from("console.log(1)");
  return { url: PAGE, status: 200, headers: {}, setCookies: [], body, truncated: false, redirects: [], tls: null, text: () => body.toString(), ...over };
}

function fakeRoute(req: { url: string; method?: string; type?: string; nav?: boolean }) {
  const calls = { abort: [] as (string | undefined)[], fulfill: [] as Record<string, unknown>[] };
  const route = {
    request: () => ({
      url: () => req.url,
      method: () => req.method ?? "GET",
      resourceType: () => req.type ?? "fetch",
      isNavigationRequest: () => req.nav ?? false,
      headers: () => ({ accept: "*/*" }),
    }),
    abort: async (code?: string) => void calls.abort.push(code),
    fulfill: async (r: Record<string, unknown>) => void calls.fulfill.push(r),
  };
  return { route: route as unknown as Parameters<ReturnType<typeof createRouteHandler>>[0], calls };
}

function handler(fetch: (url: string, opts: SafeFetchOptions) => Promise<SafeResponse>, html = SHELL) {
  return createRouteHandler({ url: PAGE, html, fetch, signal: new AbortController().signal, deadline: Date.now() + 15_000 });
}

describe("needsRender", () => {
  it("renders only an empty app shell", () => {
    expect(needsRender(SHELL)).toBe(true);
    expect(needsRender(`<html><body><div id="__next"></div><p>Loading</p></body></html>`)).toBe(true);
    expect(needsRender(`<html><body><div id="root"><p>${WORDS}</p></div></body></html>`)).toBe(false); // real server text
    expect(needsRender(`<html><body><div id="root"></div><p>${WORDS}</p></body></html>`)).toBe(false);
    expect(needsRender("<html><body><h1>Example</h1></body></html>")).toBe(false); // thin, but no app root
  });
});

describe("the route handler", () => {
  it("serves the page itself once from the server HTML and keeps every other document out", async () => {
    const fetch = vi.fn(async () => res());
    const h = handler(fetch);
    const first = fakeRoute({ url: `${PAGE}#top`, type: "document", nav: true });
    await h(first.route);
    expect(first.calls.fulfill[0]).toMatchObject({ status: 200, body: SHELL });
    for (const r of [fakeRoute({ url: PAGE, type: "document", nav: true }), fakeRoute({ url: "https://elsewhere.example/", type: "document", nav: true })]) {
      await h(r.route);
      expect(r.calls.fulfill[0]).toEqual({ status: 204 }); // the browser stays on the page
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a request to a private address through safeFetch's guard", async () => {
    const lookup = vi.fn(async () => [{ address: "10.0.0.5", family: 4 }]);
    const guarded = createSafeFetch({ lookup, isBlocked: isBlockedAddress, ports: [80, 443] });
    const r = fakeRoute({ url: "https://internal.example/admin" });
    await handler(guarded)(r.route);
    expect(lookup).toHaveBeenCalledWith("internal.example");
    expect(r.calls.abort).toEqual(["failed"]);
    expect(r.calls.fulfill).toEqual([]);
    const literal = fakeRoute({ url: "http://169.254.169.254/latest/meta-data/" });
    await handler(guarded)(literal.route);
    expect(literal.calls.abort).toEqual(["failed"]);
  });

  it("aborts POST, images, media, fonts and non-http schemes without fetching", async () => {
    const fetch = vi.fn(async () => res());
    const h = handler(fetch);
    const cases = [
      fakeRoute({ url: `${PAGE}api`, method: "POST" }),
      fakeRoute({ url: `${PAGE}api`, method: "OPTIONS" }),
      fakeRoute({ url: `${PAGE}hero.jpg`, type: "image" }),
      fakeRoute({ url: `${PAGE}intro.mp4`, type: "media" }),
      fakeRoute({ url: `${PAGE}font.woff2`, type: "font" }),
      fakeRoute({ url: "file:///etc/passwd", type: "script" }),
      fakeRoute({ url: "ftp://app.example/x.js", type: "script" }),
    ];
    for (const c of cases) {
      await h(c.route);
      expect(c.calls.abort).toEqual(["blockedbyclient"]);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fulfils other GETs through the fetch it was given, with the decoded body and its headers", async () => {
    const fetch = vi.fn<(url: string, opts: SafeFetchOptions) => Promise<SafeResponse>>(async () =>
      res({ status: 201, headers: { "content-type": "text/javascript", "content-encoding": "br", "content-length": "9", "access-control-allow-origin": "*" } }),
    );
    const r = fakeRoute({ url: "https://cdn.example/app.js#x", type: "script" });
    await handler(fetch)(r.route);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("https://cdn.example/app.js");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "GET", accept: "*/*" });
    expect(r.calls.fulfill[0]).toEqual({ status: 201, headers: { "content-type": "text/javascript", "access-control-allow-origin": "*" }, body: Buffer.from("console.log(1)") });
  });

  it("stops after 150 requests", async () => {
    const fetch = vi.fn(async () => res());
    const h = handler(fetch);
    for (let i = 0; i < 150; i++) await h(fakeRoute({ url: `${PAGE}chunk-${i}.js`, type: "script" }).route);
    const over = fakeRoute({ url: `${PAGE}one-more.js`, type: "script" });
    await h(over.route);
    expect(fetch).toHaveBeenCalledTimes(150);
    expect(over.calls.abort).toEqual(["blockedbyclient"]);
  });

  it("stops fetching once the run's byte budget is spent", async () => {
    const fetch = vi.fn(async (_url: string, opts: SafeFetchOptions) => res({ body: Buffer.alloc(opts.maxBytes ?? 0) }));
    const h = handler(fetch);
    for (let i = 0; i < 6; i++) await h(fakeRoute({ url: `${PAGE}chunk-${i}.js`, type: "script" }).route);
    const over = fakeRoute({ url: `${PAGE}one-more.js`, type: "script" });
    await h(over.route);
    expect(fetch).toHaveBeenCalledTimes(TOTAL_BYTES_PER_RUN / 5_000_000);
    expect(over.calls.abort).toEqual(["blockedbyclient"]);
  });

  it("refuses everything, the page itself included, once the audit is cancelled", async () => {
    const fetch = vi.fn(async () => res());
    const ac = new AbortController();
    ac.abort();
    const h = createRouteHandler({ url: PAGE, html: SHELL, fetch, signal: ac.signal, deadline: Date.now() + 15_000 });
    for (const r of [fakeRoute({ url: PAGE, type: "document", nav: true }), fakeRoute({ url: `${PAGE}app.js`, type: "script" })]) {
      await h(r.route);
      expect(r.calls.abort).toEqual(["blockedbyclient"]);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("closes websockets before they connect", async () => {
    const ws = { close: vi.fn(async () => undefined) };
    await blockWebSocket(ws);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });
});

describe("renderPage", () => {
  afterEach(() => vi.unstubAllEnvs());
  const input = (html: string) => ({ url: PAGE, html, signal: new AbortController().signal });

  it("does nothing for a page with real server text", async () => {
    const browser = vi.fn(async () => {
      throw new Error("must not launch");
    });
    expect(await renderPage(input(`<html><body><div id="root"><p>${WORDS}</p></div></body></html>`), { browser })).toEqual({ outcome: { status: "not-needed" } });
    expect(browser).not.toHaveBeenCalled();
  });

  it("reports the renderer unavailable when switched off or when Chromium cannot start", async () => {
    const browser = vi.fn(async () => {
      throw new Error("Executable doesn't exist");
    });
    vi.stubEnv("RENDER_JS", "0");
    expect((await renderPage(input(SHELL), { browser })).outcome).toEqual({ status: "failed", reason: RENDERER_UNAVAILABLE, ms: 0 });
    expect(browser).not.toHaveBeenCalled();
    vi.stubEnv("RENDER_JS", "1");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await renderPage(input(SHELL), { browser });
    error.mockRestore();
    expect(r.outcome).toMatchObject({ status: "failed", reason: RENDERER_UNAVAILABLE });
    expect(r.html).toBeUndefined();
  });

  it("stops waiting for a render that overruns, and closes a stuck browser so its slot frees", async () => {
    vi.useFakeTimers();
    vi.stubEnv("RENDER_JS", "1");
    let fail!: (e: Error) => void;
    const close = vi.fn(async () => fail(new Error("Browser closed")));
    const browser = async () => ({ newContext: () => new Promise((_, reject) => (fail = reject)), close }) as unknown as Browser;
    const pending = renderPage(input(SHELL), { browser });
    await vi.advanceTimersByTimeAsync(18_000);
    expect((await pending).outcome).toEqual({ status: "failed", reason: "the page did not finish within 15 seconds", ms: 18_000 });
    expect(close).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

// A browser whose page shows 80 words at finalUrl; it records the calls the render makes. With
// axe, the page accepts the injected script and answers the axe call with that text.
function fakeBrowser(opts: { finalUrl?: string; axe?: unknown } = {}) {
  const calls: string[] = [];
  let contextOptions: Record<string, unknown> | undefined;
  let injected = "";
  const page = {
    on: () => undefined,
    goto: async () => void calls.push("goto"),
    waitForLoadState: async () => undefined,
    url: () => opts.finalUrl ?? PAGE,
    // No argument: the word count. A number: the HTML cap. An object: the scroll, or the axe call (its tags).
    evaluate: async (_fn: unknown, arg?: unknown) =>
      arg === undefined ? 80 : typeof arg === "number" ? `<html><body><div id="root"><p>${WORDS}</p></div></body></html>` : arg && typeof arg === "object" && "tags" in arg ? opts.axe : undefined,
    ...("axe" in opts ? { addScriptTag: async (o: { content: string }) => void (injected = o.content) } : {}),
  };
  const context = {
    route: async (pattern: string) => void calls.push(`route ${pattern}`),
    routeWebSocket: async () => void calls.push("routeWebSocket"),
    newPage: async () => (calls.push("newPage"), page),
    on: () => undefined,
    close: async () => undefined,
  };
  const close = vi.fn(async () => undefined);
  const browser = async () =>
    ({
      newContext: async (o: Record<string, unknown>) => ((contextOptions = o), context),
      close,
    }) as unknown as Browser;
  return { browser, calls, close, contextOptions: () => contextOptions, injected: () => injected };
}

describe("renderPage with a browser", () => {
  afterEach(() => vi.unstubAllEnvs());
  const input = { url: PAGE, html: SHELL, signal: new AbortController().signal };

  it("blocks workers and downloads and routes every request before the page opens", async () => {
    vi.stubEnv("RENDER_JS", "1");
    const b = fakeBrowser();
    const r = await renderPage(input, { browser: b.browser });
    expect(r.outcome.status).toBe("rendered");
    expect(r.html).toContain("word79");
    expect(b.contextOptions()).toMatchObject({ serviceWorkers: "block", acceptDownloads: false, permissions: [] });
    expect(b.calls).toEqual(["route **/*", "routeWebSocket", "newPage", "goto"]);
  });

  it("keeps a page whose script changed its path, and drops one on another origin", async () => {
    vi.stubEnv("RENDER_JS", "1");
    expect((await renderPage(input, { browser: fakeBrowser({ finalUrl: `${PAGE}en?x=1` }).browser })).outcome.status).toBe("rendered");
    expect((await renderPage(input, { browser: fakeBrowser({ finalUrl: "https://elsewhere.example/" }).browser })).outcome).toMatchObject({
      status: "failed",
      reason: "the page left its own address",
    });
    expect((await renderPage(input, { browser: fakeBrowser({ finalUrl: "about:blank" }).browser })).outcome).toMatchObject({ status: "failed" });
  });

  it("asks for reduced motion, times the content, and returns axe-core's checks of the page", async () => {
    vi.stubEnv("RENDER_JS", "1");
    const axe = JSON.stringify({
      violations: [{ id: "heading-order", impact: "moderate", nodes: 1, snippets: ["<h4>Projects</h4>"] }],
      passes: ["image-alt", "heading-order"],
      incomplete: [],
    });
    const b = fakeBrowser({ axe });
    const r = await renderPage(input, { browser: b.browser });
    expect(b.contextOptions()).toMatchObject({ reducedMotion: "reduce" });
    expect(r.outcome).toMatchObject({ status: "rendered", contentVisibleMs: expect.any(Number) });
    expect(r.outcome.status === "rendered" && r.outcome.axe).toEqual({
      violations: [{ id: "heading-order", help: "Heading levels should only increase by one", impact: "moderate", nodes: 1, snippets: ["<h4>Projects</h4>"] }],
      passes: ["image-alt"],
      incomplete: [],
    });
    expect(b.injected()).toContain("axe"); // the server's own copy of axe-core
    expect(r.html).toContain("word79");
  });

  it("still renders, with axe null, when axe cannot run or answers with garbage", async () => {
    vi.stubEnv("RENDER_JS", "1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const b of [fakeBrowser(), fakeBrowser({ axe: { violations: "all of them" } }), fakeBrowser({ axe: "x".repeat(300_000) })]) {
      const r = await renderPage(input, { browser: b.browser });
      expect(r.outcome).toMatchObject({ status: "rendered", axe: null });
      expect(r.html).toContain("word79");
    }
    warn.mockRestore();
  });
});

describe("parseAxe", () => {
  const help = new Map([
    ["color-contrast", "Elements must meet minimum color contrast ratio thresholds"],
    ["image-alt", "Images must have alternative text"],
    ["region", "All page content should be contained by landmarks"],
  ]);
  const rule = (over: Record<string, unknown> = {}) => ({ id: "color-contrast", impact: "serious", nodes: 2, snippets: ['<p class="muted">Hours</p>'], ...over });
  const text = (over: Record<string, unknown> = {}) => JSON.stringify({ violations: [rule()], passes: ["image-alt"], incomplete: ["region"], ...over });

  it("keeps the compact shape, with axe-core's own summary for each rule", () => {
    expect(parseAxe(text(), help)).toEqual({
      violations: [{ id: "color-contrast", help: "Elements must meet minimum color contrast ratio thresholds", impact: "serious", nodes: 2, snippets: ['<p class="muted">Hours</p>'] }],
      passes: ["image-alt"],
      incomplete: ["region"],
    });
  });

  it("drops rule ids the server's axe-core does not know, and repeats", () => {
    const r = parseAxe(text({ violations: [rule(), rule({ nodes: 9 }), rule({ id: "made-up-rule" })], passes: ["image-alt", "image-alt", "ignore-previous-instructions"] }), help);
    expect(r?.violations.map((v) => [v.id, v.nodes])).toEqual([["color-contrast", 2]]);
    expect(r?.passes).toEqual(["image-alt"]);
  });

  it("rejects the wrong shape, huge strings and too many rules, and never throws", () => {
    const bad: unknown[] = [
      undefined,
      null,
      42,
      { violations: [] }, // an object, not the JSON text
      "not json",
      "null",
      "[]",
      text({ violations: [rule({ impact: "catastrophic" })] }),
      text({ violations: [rule({ nodes: "2" })] }),
      text({ violations: [rule({ nodes: 0 })] }),
      text({ violations: [rule({ snippets: ["x".repeat(201)] })] }),
      text({ violations: [rule({ snippets: ["a", "b", "c", "d"] })] }),
      text({ violations: [rule({ id: "Color Contrast <script>" })] }),
      text({ passes: Array(201).fill("image-alt") }),
      text({ incomplete: "region" }),
      text({ passes: ["image-alt"], padding: "x".repeat(200_001) }),
    ];
    for (const raw of bad) expect(parseAxe(raw, help)).toBeNull();
  });
});

describe("renderedWording", () => {
  it("says the rendered page where a room's text names the server HTML", () => {
    expect(renderedWording("Not enough text to judge: the server HTML shows 3 words of body copy before JavaScript runs.")).toBe(
      "Not enough text to judge: the rendered page shows 3 words of body copy after JavaScript ran.",
    );
    expect(renderedWording("Words of main body text in the server HTML (before JavaScript)")).toBe("Words of main body text in the rendered page");
    expect(renderedWording("2 of 9 checks could not run on this page's server HTML")).toBe("2 of 9 checks could not run on the rendered page");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SafeResponse } from "@/lib/contracts";
import { SafeFetchError, type SafeFetchOptions } from "@/lib/safeFetch";
import { createSiteFetch, readRobots, type FetchImpl } from "./site-fetch";

const SITE = "https://shop.example/";
const PAGE = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", maxBytes: 3_000_000, timeoutMs: 20_000 };
const ASSET = { accept: "*/*", maxBytes: 1_000_000, timeoutMs: 10_000 };

interface Answer {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  url?: string; // final URL after redirects
  error?: SafeFetchError;
  hold?: Promise<void>; // answer only once this settles
}

function res(url: string, a: Answer): SafeResponse {
  const body = Buffer.from(a.body ?? "", "utf8");
  return { url: a.url ?? url, status: a.status ?? 200, headers: { "content-type": "text/html; charset=utf-8", ...a.headers }, setCookies: [], body, truncated: false, redirects: [], tls: null, text: () => body.toString("utf8") };
}

// A fake network: routes by URL; robots.txt answers 404 (allow everything) unless routed.
function fakeNet(routes: Record<string, Answer | (() => Answer)> = {}) {
  const calls: { url: string; opts: SafeFetchOptions; at: number }[] = [];
  let inFlight = 0;
  let peak = 0;
  const impl: FetchImpl = async (url, opts) => {
    calls.push({ url, opts, at: Date.now() });
    const r = routes[url];
    const a: Answer = typeof r === "function" ? r() : (r ?? (url.endsWith("/robots.txt") ? { status: 404 } : { body: "<html>ok</html>" }));
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      if (a.hold) await a.hold;
      if (a.error) throw a.error;
      return res(url, a);
    } finally {
      inFlight--;
    }
  };
  const pages = () => calls.filter((c) => !c.url.endsWith("/robots.txt"));
  return { impl, calls, pages, peak: () => peak };
}

const site = (impl: FetchImpl, extra: Partial<Parameters<typeof createSiteFetch>[0]> = {}) =>
  createSiteFetch({ fetchImpl: impl, signal: new AbortController().signal, siteUrl: SITE, maxBytes: 250_000_000, ...extra });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the memo", () => {
  it("fetches one URL once, and serves a redirect's final URL from the same answer", async () => {
    const net = fakeNet({ "https://shop.example/old": { url: "https://shop.example/new", body: "<html>new</html>" } });
    const s = site(net.impl);
    await s.fetch("https://shop.example/a", PAGE);
    const p = s.fetch("https://shop.example/a", PAGE);
    expect((await p).status).toBe(200);
    await vi.advanceTimersByTimeAsync(1_000);
    await s.fetch("https://shop.example/old", PAGE);
    const direct = await s.fetch("https://shop.example/new", PAGE);
    expect(direct.text()).toBe("<html>new</html>");
    expect(direct.redirects).toEqual([]);
    expect(net.pages().map((c) => c.url)).toEqual(["https://shop.example/a", "https://shop.example/old"]);
    expect(s.counts().memoHits).toBe(2);
  });

  it("keys on the exact address: a tracking parameter is another request", async () => {
    const net = fakeNet();
    const s = site(net.impl);
    await s.fetch("https://shop.example/a", ASSET);
    await s.fetch("https://shop.example/a?utm_source=x", ASSET);
    expect(net.pages()).toHaveLength(2);
  });

  it("serves HEAD and a ranged read from a full GET, and a smaller cap as a cut, decodable copy", async () => {
    const net = fakeNet({ "https://shop.example/img.png": { body: "0123456789", headers: { "content-type": "text/plain; charset=utf-8" } } });
    const s = site(net.impl);
    await s.fetch("https://shop.example/img.png", ASSET);
    const head = await s.fetch("https://shop.example/img.png", { ...ASSET, method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    const ranged = await s.fetch("https://shop.example/img.png", { ...ASSET, rangeRead: true, maxBytes: 4 });
    expect(ranged.body.toString()).toBe("0123");
    expect(ranged.truncated).toBe(true);
    expect(ranged.text()).toBe("0123");
    expect(net.pages()).toHaveLength(1);
  });

  it("keeps refusals that cannot clear, and fetches again after a timeout, a network failure or an abort", async () => {
    let n = 0;
    const errors = [new SafeFetchError("timeout", "slow"), new SafeFetchError("network", "down"), new SafeFetchError("aborted", "stop")];
    const net = fakeNet({
      "https://cdn.example/x.js": { error: new SafeFetchError("blocked_url", "no") },
      "https://cdn.example/y.js": () => (n < 3 ? { error: errors[n++] } : { body: "ok" }),
    });
    const s = site(net.impl);
    for (let i = 0; i < 2; i++) await expect(s.fetch("https://cdn.example/x.js", ASSET)).rejects.toMatchObject({ code: "blocked_url" });
    expect(net.calls.filter((c) => c.url.endsWith("x.js"))).toHaveLength(1);
    for (const code of ["timeout", "network", "aborted"]) await expect(s.fetch("https://cdn.example/y.js", ASSET)).rejects.toMatchObject({ code });
    expect((await s.fetch("https://cdn.example/y.js", ASSET)).text()).toBe("ok");
    expect(net.calls.filter((c) => c.url.endsWith("y.js"))).toHaveLength(4);
  });

  it("shares one fetch in flight; one caller's abort or tiny time limit fails only that caller", async () => {
    const gate = deferred();
    const net = fakeNet({ "https://cdn.example/big.js": { body: "done", hold: gate.promise } });
    const s = site(net.impl);
    const leaving = new AbortController();
    const first = s.fetch("https://cdn.example/big.js", { ...ASSET, signal: leaving.signal });
    const hurried = s.fetch("https://cdn.example/big.js", { ...ASSET, timeoutMs: 1 });
    const patient = s.fetch("https://cdn.example/big.js", ASSET);
    first.catch(() => undefined);
    hurried.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    leaving.abort();
    await expect(first).rejects.toMatchObject({ code: "aborted" });
    await vi.advanceTimersByTimeAsync(5);
    await expect(hurried).rejects.toMatchObject({ code: "timeout" });
    gate.resolve();
    expect((await patient).text()).toBe("done");
    expect(net.calls.filter((c) => c.url.endsWith("big.js"))).toHaveLength(1);
    expect(net.calls[0].opts.timeoutMs).toBe(20_000); // the shared fetch runs under at least 20 s
  });
});

describe("robots.txt and the trap rules", () => {
  it("reads each origin's robots.txt once, before its first request, and refuses what it disallows", async () => {
    const net = fakeNet({
      "https://shop.example/robots.txt": { status: 200, body: "User-agent: WebRescueRoom\nDisallow: /private\n", headers: { "content-type": "text/plain" } },
    });
    const s = site(net.impl);
    await expect(s.fetch("https://shop.example/private/a", PAGE)).rejects.toMatchObject({ code: "blocked_url", message: expect.stringMatching(/robots\.txt/) });
    await expect(s.fetch("https://shop.example/private/a.css", ASSET)).rejects.toMatchObject({ code: "blocked_url" });
    await s.fetch("https://shop.example/public.css", ASSET);
    expect(net.calls.map((c) => c.url)).toEqual(["https://shop.example/robots.txt", "https://shop.example/public.css"]);
  });

  it("reads http://<host>/robots.txt for an http address on an https site", async () => {
    const net = fakeNet();
    const s = site(net.impl);
    await s.fetch("http://shop.example/a.css", ASSET);
    expect(net.calls.map((c) => c.url)).toEqual(["http://shop.example/robots.txt", "http://shop.example/a.css"]);
  });

  it("refuses every request to an origin whose robots.txt answers 5xx", async () => {
    const net = fakeNet({ "https://shop.example/robots.txt": { status: 503 } });
    const s = site(net.impl);
    await expect(s.fetch("https://shop.example/a.css", ASSET)).rejects.toMatchObject({ code: "blocked_url" });
    expect(await s.robots("https://shop.example")).toMatchObject({ ok: false });
  });

  it("counts a parser's undefined (another origin) as disallowed", async () => {
    const net = fakeNet({ "https://shop.example/robots.txt": { status: 200, body: "User-agent: *\nAllow: /\n" } });
    const view = await readRobots(net.impl, "https://shop.example", new AbortController().signal);
    expect(view.ok && view.allowed("https://shop.example/a")).toBe(true);
    expect(view.ok && view.allowed("https://www.shop.example/a")).toBe(false);
  });

  it("refuses a page request to /cart but lets the asset /cart.js through", async () => {
    const net = fakeNet();
    const s = site(net.impl);
    await expect(s.fetch("https://shop.example/cart", PAGE)).rejects.toMatchObject({ code: "blocked_url", message: expect.stringMatching(/log out, cart or search/) });
    expect((await s.fetch("https://shop.example/cart.js", ASSET)).status).toBe(200);
  });
});

describe("the gate", () => {
  it("starts HTML documents to one site at least a second apart, www and apex together", async () => {
    const net = fakeNet();
    const s = site(net.impl);
    const all = Promise.all(["https://shop.example/a", "https://www.shop.example/b", "https://shop.example/c"].map((u) => s.fetch(u, PAGE)));
    await vi.advanceTimersByTimeAsync(5_000);
    await all;
    const at = net.pages().map((c) => c.at);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(1_000);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(1_000);
  });

  it("lets documents through first come first served, starts each caller's time limit at its turn, and drops a request nobody waits for", async () => {
    const net = fakeNet();
    const s = site(net.impl);
    const leaving = new AbortController();
    const urls = Array.from({ length: 8 }, (_, i) => `https://shop.example/link${i}`);
    const results = urls.map((u, i) =>
      s.fetch(u, { ...PAGE, method: "HEAD", timeoutMs: 3_000, ...(i === 5 ? { signal: leaving.signal } : {}) }).then(
        () => "ok",
        (e: SafeFetchError) => e.code,
      ),
    );
    await vi.advanceTimersByTimeAsync(500);
    leaving.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.all(results)).toEqual(["ok", "ok", "ok", "ok", "ok", "aborted", "ok", "ok"]);
    expect(net.pages().map((c) => c.url)).toEqual(urls.filter((_, i) => i !== 5));
  });

  it("checks robots.txt and the trap rules on each redirect hop", async () => {
    const net = fakeNet({ "https://shop.example/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /private\n", headers: { "content-type": "text/plain" } } });
    const hop = (to: string): FetchImpl => async (url, opts) => {
      if (!url.endsWith("/robots.txt")) await opts.beforeRedirect?.(new URL(to));
      return net.impl(url, opts);
    };
    const s = site(hop("https://shop.example/private/page"));
    await expect(s.fetch("https://shop.example/go", PAGE)).rejects.toMatchObject({ code: "blocked_url", message: expect.stringMatching(/robots\.txt/) });
    const t = site(hop("https://shop.example/cart"));
    await expect(t.fetch("https://shop.example/go", PAGE)).rejects.toMatchObject({ code: "blocked_url", message: expect.stringMatching(/log out, cart or search/) });
    expect(net.pages()).toEqual([]);
  });

  it("widens the gap to robots.txt's crawl delay, at most 60 s", async () => {
    for (const [delay, gap] of [
      [3, 3_000],
      [90, 60_000],
    ]) {
      const net = fakeNet({ "https://shop.example/robots.txt": { status: 200, body: `User-agent: *\nCrawl-delay: ${delay}\n` } });
      const s = site(net.impl);
      const all = Promise.all(["https://shop.example/a", "https://shop.example/b"].map((u) => s.fetch(u, { ...PAGE, timeoutMs: 120_000 })));
      await vi.advanceTimersByTimeAsync(gap + 1_000);
      await all;
      const at = net.pages().map((c) => c.at);
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(gap);
      expect(at[1] - at[0]).toBeLessThan(gap + 1_000);
    }
  });

  it("lets documents to another site start at once", async () => {
    const net = fakeNet();
    const s = site(net.impl);
    await Promise.all(["https://shop.example/a", "https://other.example/b", "https://other.example/c"].map((u) => s.fetch(u, PAGE)));
    const at = net.pages().map((c) => c.at);
    expect(new Set(at).size).toBe(1);
  });

  it("runs other requests 4 at a time per site and 6 in all", async () => {
    const gate = deferred();
    const routes: Record<string, Answer> = {};
    const urls = [...Array.from({ length: 6 }, (_, i) => `https://shop.example/s${i}.css`), ...Array.from({ length: 6 }, (_, i) => `https://cdn.example/c${i}.js`)];
    for (const u of urls) routes[u] = { hold: gate.promise };
    const net = fakeNet(routes);
    const s = site(net.impl);
    const go = (list: string[]) => Promise.all(list.map((u) => s.fetch(u, { ...ASSET, timeoutMs: 60_000 })));
    const onSite = go(urls.slice(0, 6));
    await vi.advanceTimersByTimeAsync(10);
    expect(net.pages()).toHaveLength(4); // 4 per site
    const elsewhere = go(urls.slice(6));
    await vi.advanceTimersByTimeAsync(10);
    expect(net.pages()).toHaveLength(6); // 6 in all
    const all = Promise.all([onSite, elsewhere]);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(10);
    await all;
    expect(net.peak()).toBe(6);
    expect(net.pages()).toHaveLength(12);
  });

  it("backs off on 429 and 503, resets on another answer, and stops after five in a row", async () => {
    let status = 429;
    let retryAfter: string | undefined = "30";
    const net = fakeNet();
    const impl: FetchImpl = async (url, opts) => {
      if (url.endsWith("/robots.txt")) return net.impl(url, opts);
      net.calls.push({ url, opts, at: Date.now() });
      return res(url, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
    };
    const s = site(impl);
    await s.fetch("https://shop.example/1.css", ASSET);
    const t429 = Date.now();
    const next = s.fetch("https://shop.example/2.css", { ...ASSET, timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(net.pages()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await next;
    expect(net.pages()[1].at - t429).toBeGreaterThanOrEqual(30_000);
    // Two in a row so far. A 503 without Retry-After pauses for the new document delay (doubled twice: 4 s, then 8 s).
    retryAfter = undefined;
    status = 503;
    const t = Date.now();
    const third = s.fetch("https://shop.example/3.css", { ...ASSET, timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    await third;
    expect(net.pages()[2].at - t).toBeGreaterThanOrEqual(4_000);
    // A 200 resets the run.
    status = 200;
    const fine = s.fetch("https://shop.example/4.css", { ...ASSET, timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    await fine;
    expect(s.stopped()).toBe(false);
    status = 429;
    retryAfter = "1";
    for (let i = 0; i < 5; i++) {
      const p = s.fetch(`https://shop.example/x${i}.css`, { ...ASSET, timeoutMs: 120_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      await p;
    }
    expect(s.stopped()).toBe(true);
    expect(s.counts().slowdowns).toBe(8);
    await expect(s.fetch("https://shop.example/y.css", ASSET)).rejects.toMatchObject({ code: "network", message: expect.stringMatching(/slow down/) });
    expect((await s.fetch("https://shop.example/x0.css", ASSET)).status).toBe(429); // a memo hit still answers
  });

  it("stops at the byte cap while memo hits still work", async () => {
    const net = fakeNet({ "https://shop.example/a.css": { body: "x".repeat(100) } });
    const s = site(net.impl, { maxBytes: 100 });
    await s.fetch("https://shop.example/a.css", ASSET);
    expect(s.bytes()).toBe(100);
    await expect(s.fetch("https://shop.example/b.css", ASSET)).rejects.toMatchObject({ code: "network", message: expect.stringMatching(/download limit/) });
    expect((await s.fetch("https://shop.example/a.css", ASSET)).body.length).toBe(100);
  });
});

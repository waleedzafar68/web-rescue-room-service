import { afterEach, describe, expect, it, vi } from "vitest";
import { runPsi, trimPsi } from "./psi";

const raw = {
  lighthouseResult: {
    lighthouseVersion: "13.0.1",
    finalDisplayedUrl: "https://shop.example/",
    fetchTime: "2026-11-28T12:00:00.000Z",
    runWarnings: [],
    categories: {
      performance: { score: 0.48, auditRefs: [{ id: "largest-contentful-paint", weight: 25, group: "metrics" }] },
      accessibility: { score: 0.815, auditRefs: [{ id: "color-contrast", weight: 7 }] },
    },
    audits: {
      "largest-contentful-paint": { id: "largest-contentful-paint", title: "LCP", score: 0.3, scoreDisplayMode: "numeric", numericValue: 4200, displayValue: "4.2 s" },
      "color-contrast": {
        id: "color-contrast",
        title: "Contrast",
        score: 0,
        scoreDisplayMode: "binary",
        details: {
          type: "table",
          items: Array.from({ length: 15 }, (_, i) => ({ node: { type: "node", snippet: `<p id="p${i}">`, selector: `#p${i}`, nodeLabel: "x".repeat(400) } })),
        },
      },
      "final-screenshot": { id: "final-screenshot", details: { type: "screenshot", data: "data:image/jpeg;base64,/9j/AAAA" } },
      "screenshot-thumbnails": { id: "screenshot-thumbnails", details: { type: "filmstrip", items: [{ data: "data:image/jpeg;base64,big" }] } },
    },
  },
};

describe("trimPsi", () => {
  it("keeps scores as 0-100, flattens node rows, caps rows and keeps only the first-screen screenshot", () => {
    const r = trimPsi(raw, "https://shop.example/");
    if (!r.ok) throw new Error("expected ok");
    expect(r.categories.performance?.score).toBe(48);
    expect(r.categories.accessibility?.score).toBe(82);
    expect(r.audits["largest-contentful-paint"]).toMatchObject({ numericValue: 4200, displayValue: "4.2 s", score: 0.3 });
    const rows = r.audits["color-contrast"].items ?? [];
    expect(rows).toHaveLength(10);
    expect(rows[0]["node.selector"]).toBe("#p0");
    expect(String(rows[0]["node.nodeLabel"]).length).toBeLessThanOrEqual(303);
    expect(r.screenshot).toBe("data:image/jpeg;base64,/9j/AAAA");
    expect(r.audits["final-screenshot"]).toBeUndefined();
    expect(r.audits["screenshot-thumbnails"]).toBeUndefined();
  });
  it("keeps the full-page capture with its size, and drops one that is too big, not a raster image or has no size", () => {
    const withFull = (screenshot: unknown) => trimPsi({ lighthouseResult: { ...raw.lighthouseResult, fullPageScreenshot: { screenshot, nodes: {} } } }, "https://shop.example/");
    const ok = withFull({ data: "data:image/webp;base64,UklGRg==", width: 412, height: 2400 });
    expect(ok.ok && ok.fullPageScreenshot).toEqual({ data: "data:image/webp;base64,UklGRg==", width: 412, height: 2400 });
    for (const bad of [
      { data: `data:image/webp;base64,${"A".repeat(2_000_001)}`, width: 412, height: 2400 },
      { data: "data:image/svg+xml;base64,PHN2Zz4=", width: 412, height: 2400 },
      { data: "data:image/jpeg;base64,/9j/", width: 0, height: 2400 },
      { data: "data:image/jpeg;base64,/9j/" },
    ]) {
      const r = withFull(bad);
      expect(r.ok && r.fullPageScreenshot).toBeNull();
    }
    const none = trimPsi(raw, "https://shop.example/");
    expect(none.ok && none.fullPageScreenshot).toBeNull();
  });
  it("keeps a checklist's parts (the document check) as rows", () => {
    const checklist = {
      noRedirects: { label: "Avoid 1 redirect", value: false },
      serverResponseIsFast: { label: "Server responds quickly", value: true },
      usesCompression: { label: "Applies text compression", value: true },
    };
    const doc = { id: "document-latency-insight", title: "Document request latency", score: 0, scoreDisplayMode: "metricSavings", details: { type: "checklist", items: checklist } };
    const r = trimPsi({ lighthouseResult: { ...raw.lighthouseResult, audits: { ...raw.lighthouseResult.audits, "document-latency-insight": doc } } }, "https://shop.example/");
    if (!r.ok) throw new Error("expected ok");
    expect(r.audits["document-latency-insight"].items).toEqual([
      { part: "noRedirects", label: "Avoid 1 redirect", passed: false },
      { part: "serverResponseIsFast", label: "Server responds quickly", passed: true },
      { part: "usesCompression", label: "Applies text compression", passed: true },
    ]);
  });
  it("reads the rows inside a Lighthouse list detail and never keeps a type name", () => {
    const audits = {
      "cls-culprits-insight": { score: 0, scoreDisplayMode: "numeric", details: { type: "list", items: [{ type: "table", headings: [], items: [{ node: { type: "node", snippet: '<img class="logo" src="/logo.png">', selector: "header > img" }, score: 0.31 }] }] } },
      "lcp-discovery-insight": { score: 0, scoreDisplayMode: "numeric", details: { type: "list", items: [{ type: "checklist", items: { priorityHinted: { label: "fetchpriority=high should be applied", value: false }, eagerlyLoaded: { label: "lazy load not applied", value: true } } }, { type: "node", snippet: '<img src="/loaves.jpg" alt="Loaves on a rack">' }] } },
    };
    const r = trimPsi({ lighthouseResult: { audits, categories: {} } }, "https://fernhill.example/");
    if (!r.ok) throw new Error("expected ok");
    expect(r.audits["cls-culprits-insight"].items).toEqual([{ "node.snippet": '<img class="logo" src="/logo.png">', "node.selector": "header > img", score: 0.31 }]);
    expect(r.audits["lcp-discovery-insight"].items).toContainEqual({ part: "priorityHinted", label: "fetchpriority=high should be applied", passed: false });
    expect(JSON.stringify(r.audits)).not.toMatch(/"type":/);
    const long = { "cls-culprits-insight": { score: 0, scoreDisplayMode: "numeric", details: { type: "list", items: [{ type: "table", headings: [], items: Array.from({ length: 12 }, (_, i) => ({ url: `/f${i}.css` })) }, { type: "node", snippet: '<h1 class="hero">' }] } } };
    const l = trimPsi({ lighthouseResult: { audits: long, categories: {} } }, "https://fernhill.example/");
    if (!l.ok) throw new Error("expected ok");
    expect(l.audits["cls-culprits-insight"].items).toHaveLength(11);
    expect(l.audits["cls-culprits-insight"].items).toContainEqual({ snippet: '<h1 class="hero">' });
  });

  it("reports a Lighthouse runtime error as blocked", () => {
    const r = trimPsi({ lighthouseResult: { runtimeError: { code: "FAILED_DOCUMENT_REQUEST" } } }, "https://shop.example/");
    expect(r).toMatchObject({ ok: false, reason: "blocked" });
  });
});

describe("runPsi", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
  });
  it("is degraded, not failing, without a key", async () => {
    delete process.env.PSI_API_KEY;
    expect(await runPsi("https://shop.example/", new AbortController().signal)).toMatchObject({ ok: false, reason: "no_key" });
  });
  it("trims the key, requests all four categories on mobile, and maps 429 to quota", async () => {
    process.env.PSI_API_KEY = "  key-123 \n";
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await runPsi("https://shop.example/", new AbortController().signal);
    expect(r).toMatchObject({ ok: false, reason: "quota" });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get("key")).toBe("key-123");
    expect(url.searchParams.getAll("category")).toEqual(["PERFORMANCE", "ACCESSIBILITY", "BEST_PRACTICES", "SEO"]);
    expect(url.searchParams.get("strategy")).toBe("MOBILE");
  });
});

import { describe, expect, it, vi } from "vitest";
import type { SafeResponse } from "../contracts";
import type { SafeFetchOptions } from "../safeFetch";
import { createSiteFetcher, cssUrls } from "./fetcher";
import { buildPageContext, extractResources, PageTooComplexError } from "./page";

function res(url: string, body = "", status = 200): SafeResponse {
  const buf = Buffer.from(body);
  return { url, status, headers: {}, setCookies: [], body: buf, truncated: false, redirects: [], tls: null, text: () => body };
}

const PAGE = "https://shop.example/";
const HTML = `<!doctype html><html><head>
  <link rel="stylesheet" href="/css/site.css"><script src="https://cdn.example.net/app.js"></script>
  <style>.hero{background:url(/img/hero.jpg)}</style></head>
  <body><a href="/about">About</a><img src="/img/logo.png" srcset="/img/logo@2x.png 2x"></body></html>`;

function setup(files: Record<string, string> = {}) {
  const calls: { url: string; opts: SafeFetchOptions }[] = [];
  const fetchImpl = vi.fn(async (url: string, opts: SafeFetchOptions) => {
    calls.push({ url, opts });
    return url in files ? res(url, files[url]) : res(url, "missing", 404);
  });
  const { extra, ...resources } = extractResources(HTML, PAGE);
  const fetcher = createSiteFetcher({ pageUrl: PAGE, resources, extraDiscovered: extra, fetchImpl });
  return { fetcher, calls, fetchImpl, resources };
}

describe("extractResources", () => {
  it("lists absolute URLs the page references", () => {
    const { resources } = setup();
    expect(resources.stylesheets).toEqual(["https://shop.example/css/site.css"]);
    expect(resources.scripts).toEqual(["https://cdn.example.net/app.js"]);
    expect(resources.images).toEqual(["https://shop.example/img/logo.png", "https://shop.example/img/logo@2x.png"]);
    expect(resources.links).toEqual(["https://shop.example/about"]);
  });

  it("reads CSS url() forms, and a crafted 1 MB style block in linear time", () => {
    expect(cssUrls(`a{background:url( "x.png" )} b{src:url('y.woff2'), url(z.svg#i)} c{x:url(data:image/png;base64,AA=)} d{x:url("a(b).png")}`)).toEqual([
      "x.png",
      "y.woff2",
      "z.svg#i",
      "a(b).png",
    ]);
    const started = Date.now();
    extractResources(`<style>${"url(".repeat(250_000)}</style><div style="${"url(".repeat(250_000)}"></div>`, PAGE);
    expect(Date.now() - started).toBeLessThan(1_500); // the old pattern took minutes
  });

  it("refuses markup past the depth or element cap, in either parser's tree", async () => {
    expect(() => extractResources(`<body>${"<div>".repeat(5_000)}`, PAGE)).toThrow(PageTooComplexError);
    expect(() => extractResources(`<body><p>${"<a href=/x>".repeat(5_000)}`, PAGE)).toThrow(PageTooComplexError); // deep for linkedom only
    expect(() => extractResources(`<body>${"<li></li>".repeat(40_000)}`, PAGE)).toThrow(PageTooComplexError); // wide: find() is quadratic
    for (const sloppy of [`<ul>${"<li>item".repeat(3_000)}</ul>`, `<table>${"<tr><td>a<td>b".repeat(3_000)}</table>`, "<p>para".repeat(3_000)])
      expect(() => extractResources(`<body>${sloppy}`, PAGE)).not.toThrow();
    let reopened = "";
    for (let r = 0, id = 0; r < 40; r++) {
      reopened += "<div>";
      for (let k = 0; k < 50; k++) reopened += `<b id=${id++}>`;
      reopened += "</div>x";
    }
    expect(() => extractResources(`<body>${reopened}`, PAGE)).toThrow(PageTooComplexError);
    expect(() => extractResources(`<body>${"<section><div><p>Text <b>bold</b><ul><li>a<li>b</ul></div></section>".repeat(4_000)}`, PAGE)).not.toThrow(); // 28,000 elements

    const deep = `<!doctype html><html><body>${"<span>".repeat(5_000)}</body></html>`;
    const fetchImpl = async (url: string) => ({ ...res(url, deep), headers: { "content-type": "text/html" } });
    const never = new Promise<never>(() => {});
    const out = await buildPageContext(PAGE, { psi: never, siteType: never, signal: new AbortController().signal }, fetchImpl);
    expect(out).toMatchObject({ ok: false, reason: "too_complex" });
  });
});

describe("site fetcher passive policy", () => {
  it("fetches well-known files and linked resources", async () => {
    const { fetcher } = setup({ "https://shop.example/robots.txt": "User-agent: *" });
    expect(await fetcher.get("/robots.txt", { kind: "robots" })).toMatchObject({ ok: true });
    expect(await fetcher.get("https://cdn.example.net/app.js", { kind: "script" })).toMatchObject({ ok: true });
    expect(await fetcher.get("https://shop.example/img/hero.jpg", { kind: "image" })).toMatchObject({ ok: true });
    expect(await fetcher.get("http://www.shop.example/", { kind: "page", method: "HEAD" })).toMatchObject({ ok: true });
  });

  it("refuses guessed paths", async () => {
    const { fetcher, fetchImpl } = setup();
    for (const p of ["/.env", "/wp-admin/", "/.git/config", "/api/users", "/robots.txt?x=1"]) {
      expect(await fetcher.get(p)).toMatchObject({ ok: false, error: "not_discovered" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches a link the rendered page shows only once it is discovered", async () => {
    const { fetcher } = setup();
    expect(await fetcher.get("/pricing", { kind: "page", method: "HEAD" })).toMatchObject({ ok: false, error: "not_discovered" });
    fetcher.discover!(["https://shop.example/pricing#plans"]);
    expect(await fetcher.get("/pricing", { kind: "page", method: "HEAD" })).toMatchObject({ ok: true });
  });

  it("learns URLs from robots.txt, sitemaps and stylesheets", async () => {
    const { fetcher } = setup({
      "https://shop.example/robots.txt": "Sitemap: https://shop.example/sm-index.xml",
      "https://shop.example/sm-index.xml": "<sitemapindex><sitemap><loc>https://shop.example/sm-1.xml</loc></sitemap></sitemapindex>",
      "https://shop.example/sm-1.xml": "<urlset><url><loc>https://shop.example/dentist-springfield</loc></url></urlset>",
      "https://shop.example/css/site.css": "@font-face{src:url('/fonts/brand.woff2')}",
    });
    expect(await fetcher.get("https://shop.example/sm-index.xml", { kind: "sitemap" })).toMatchObject({ error: "not_discovered" });
    await fetcher.get("/robots.txt", { kind: "robots" });
    await fetcher.get("https://shop.example/sm-index.xml", { kind: "sitemap" });
    await fetcher.get("https://shop.example/sm-1.xml", { kind: "sitemap" });
    expect(await fetcher.get("https://shop.example/dentist-springfield", { kind: "page" })).toMatchObject({ ok: true });
    await fetcher.get("https://shop.example/css/site.css", { kind: "stylesheet" });
    expect(await fetcher.get("https://shop.example/fonts/brand.woff2")).toMatchObject({ ok: true });
  });

  it("memoises: two rooms asking for robots.txt cause one request", async () => {
    const { fetcher, fetchImpl } = setup({ "https://shop.example/robots.txt": "" });
    await Promise.all([fetcher.get("/robots.txt", { kind: "robots" }), fetcher.get("https://shop.example/robots.txt", { kind: "robots" })]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("applies the kind's caps and the ranged image read", async () => {
    const { fetcher, calls } = setup();
    await fetcher.get("https://shop.example/img/logo.png", { kind: "image" });
    expect(calls[0].opts).toMatchObject({ maxBytes: 65_536, rangeRead: true });
    await fetcher.get("/security.txt");
    await fetcher.get("/.well-known/security.txt", { kind: "security_txt" });
    expect(await fetcher.get("/llms.txt", { kind: "security_txt" })).toMatchObject({ ok: false, error: "cap_reached" });
  });

  it("gives pages room for every room's samples: 40 per run", async () => {
    const locs = Array.from({ length: 45 }, (_, i) => `${PAGE}p${i}`);
    const { fetcher } = setup({ [`${PAGE}sitemap.xml`]: `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join("")}</urlset>` });
    await fetcher.get("/sitemap.xml", { kind: "sitemap" });
    const out = await Promise.all(locs.slice(0, 41).map((l) => fetcher.get(l, { kind: "page", method: "HEAD" })));
    expect(out.slice(0, 40).every((r) => r.ok)).toBe(true);
    expect(out[40]).toMatchObject({ ok: false, error: "cap_reached" });
  });
});

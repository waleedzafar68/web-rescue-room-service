import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import type { SafeResponse } from "@/lib/contracts";
import { SafeFetchError } from "@/lib/safeFetch";
import type { DeepPageChoice } from "./contracts";
import { crawlSite } from "./crawl";
import { createSiteFetch, type FetchImpl } from "./site-fetch";

interface File {
  status?: number;
  type?: string;
  body?: string | Buffer;
  redirect?: string; // final URL
}

const html = (body: string, head = "") => ({ body: `<!doctype html><html><head>${head}</head><body>${body}</body></html>` });
const links = (...hrefs: string[]) => hrefs.map((h) => `<a href="${h}">${h}</a>`).join(" ");

// A fixture site behind a fake network; records every URL fetched and every HTML body served.
function fixture(files: Record<string, File>) {
  const fetched: string[] = [];
  const served: string[] = [];
  const impl: FetchImpl = async (url, opts) => {
    fetched.push(url);
    const f = files[url] ?? (url.endsWith("/robots.txt") ? { status: 404, body: "" } : { status: 404, body: "not found", type: "text/html" });
    if (f.redirect?.startsWith("error:")) throw new SafeFetchError("network", "The connection failed.");
    // As safeFetch does: the hop is checked before it is requested.
    if (f.redirect) await opts.beforeRedirect?.(new URL(f.redirect));
    const body = Buffer.isBuffer(f.body) ? f.body : Buffer.from(f.body ?? "", "utf8");
    if ((f.type ?? "text/html").includes("html")) served.push(body.toString("utf8"));
    return {
      url: f.redirect ?? url,
      status: f.status ?? 200,
      headers: { "content-type": f.type ?? "text/html; charset=utf-8" },
      setCookies: [],
      body,
      truncated: false,
      redirects: [],
      tls: null,
      text: () => body.toString("utf8"),
    } satisfies SafeResponse;
  };
  return { impl, fetched, served };
}

async function crawl(files: Record<string, File>, startUrl = "https://shop.example/", maxPages: DeepPageChoice = 25) {
  const fx = fixture(files);
  let t = 0;
  const now = () => t;
  const signal = new AbortController().signal;
  const site = createSiteFetch({ fetchImpl: fx.impl, signal, siteUrl: startUrl, maxBytes: 250_000_000, now, sleep: async (ms) => void (t += ms) });
  const result = await crawlSite({ startUrl, maxPages, fetch: site.fetch, site, signal, now });
  return { ...fx, result, paths: result.pages.map((p) => new URL(p.url).pathname), skip: (r: string) => result.skipped.find((s) => s.reason === r) };
}

const S = "https://shop.example";
const SITEMAP_INDEX = `<?xml version="1.0"?><sitemapindex><sitemap><loc>${S}/sitemap-pages.xml</loc></sitemap><sitemap><loc>${S}/sitemap-posts.xml.gz</loc></sitemap><sitemap><loc>https://other.example/x.xml</loc></sitemap></sitemapindex>`;
const urlset = (...entries: [string, number?][]) =>
  `<?xml version="1.0"?><urlset>${entries.map(([u, p]) => `<url><loc>${u}</loc>${p !== undefined ? `<priority>${p}</priority>` : ""}</url>`).join("")}</urlset>`;

const SHOP: Record<string, File> = {
  [`${S}/robots.txt`]: { type: "text/plain", body: `User-agent: *\nDisallow: /star-blocked\n\nSitemap: ${S}/sitemap_index.xml\nSitemap: https://other.example/sitemap.xml\n` },
  [`${S}/sitemap_index.xml`]: { type: "application/xml", body: SITEMAP_INDEX },
  [`${S}/sitemap-pages.xml`]: { type: "application/xml", body: urlset([`${S}/from-sitemap`, 0.9], [`${S}/nofollow-page`, 0.5], [`${S}/menu.pdf`]) },
  [`${S}/sitemap-posts.xml.gz`]: { type: "application/gzip", body: zlib.gzipSync(urlset([`${S}/from-gz`, 0.3])) },
  [`${S}/`]: html(
    `<nav>${links("/about", "/services")}</nav>` +
      links("/blog/", "/about/", "/logout", "/menu.pdf", "/old", "/gone", "/data", "/offsite", "/canon", "/star-blocked", "#top", "mailto:x@shop.example") +
      `<a href="/hidden" rel="nofollow">x</a>`,
    "<title>  Shop   home </title>",
  ),
  [`${S}/about`]: html(links("/deep/1", "/")),
  [`${S}/services`]: html(links("/")),
  [`${S}/blog/`]: html(links("/")),
  [`${S}/old`]: { ...html(""), redirect: `${S}/about` },
  [`${S}/gone`]: { status: 404, ...html("gone") },
  [`${S}/data`]: { type: "application/pdf", body: "%PDF-1.4" },
  [`${S}/offsite`]: { ...html(""), redirect: "https://other.example/landing" },
  [`${S}/canon`]: html("same as about", `<link rel="canonical" href="${S}/about">`),
  [`${S}/from-sitemap`]: html("hello"),
  [`${S}/from-gz`]: html("hello"),
  [`${S}/nofollow-page`]: html(links("/never"), '<meta name="robots" content="index, nofollow">'),
  [`${S}/deep/1`]: html(links("/deep/2")),
  [`${S}/deep/2`]: html(links("/deep/3")),
  [`${S}/deep/3`]: html(links("/deep/4")),
  [`${S}/deep/4`]: html(links("/deep/5")),
  [`${S}/deep/5`]: html(links("/deep/6")),
  [`${S}/deep/6`]: html("too deep"),
};

describe("crawlSite", () => {
  it("follows links breadth first, nav links first, then the sitemaps, and records why others were left out", async () => {
    const { result, paths, skip } = await crawl(SHOP);
    expect(result.ok).toBe(true);
    expect(paths.slice(0, 4)).toEqual(["/", "/about", "/services", "/blog/"]);
    expect(paths).toContain("/from-sitemap");
    expect(paths).toContain("/from-gz");
    expect(paths.indexOf("/from-sitemap")).toBeLessThan(paths.indexOf("/deep/1"));
    expect(paths.filter((p) => p.startsWith("/about"))).toEqual(["/about"]); // /about and /about/ are one page
    expect(paths).not.toContain("/hidden");
    expect(paths).not.toContain("/never"); // meta robots nofollow
    expect(paths).toContain("/deep/4"); // five link steps from the start page
    expect(paths).not.toContain("/deep/5");
    expect(skip("depth")?.examples).toEqual([{ url: `${S}/deep/5` }]);
    expect(skip("trap")?.examples.map((e) => e.url)).toEqual([`${S}/logout`]);
    expect(skip("file_type")?.examples).toEqual([{ url: `${S}/menu.pdf` }]); // in the sitemap and linked: counted once
    expect(skip("robots")?.examples).toEqual([{ url: `${S}/star-blocked` }]);
    expect(skip("duplicate")?.examples).toEqual([{ url: `${S}/old` }, { url: `${S}/canon`, detail: "canonical names another page" }]);
    expect(skip("http_error")?.examples).toEqual([{ url: `${S}/gone`, status: 404 }]);
    expect(skip("not_html")?.examples).toEqual([{ url: `${S}/data` }]);
    expect(skip("redirect_off_site")?.examples).toEqual([{ url: `${S}/offsite` }]);
    expect(result.pages[0]).toMatchObject({ title: "Shop home", depth: 0, source: "start", navFromHome: null });
    expect(result.pages.find((p) => p.url.endsWith("/about"))).toMatchObject({ navFromHome: 0, depth: 1, source: "link" });
    expect(result.pages.find((p) => p.url.endsWith("/from-sitemap"))).toMatchObject({ source: "sitemap", sitemapPriority: 0.9 });
    expect(result.note).toBeNull();
  });

  it("fetches only the start page, the root, robots.txt, the sitemaps and links found on fetched pages", async () => {
    const { fetched, served } = await crawl(SHOP, `${S}/about`);
    const found = new Set(served.flatMap((h) => [...h.matchAll(/href="([^"]+)"/g)].map((m) => new URL(m[1], S).href.replace(/#.*$/, ""))));
    const allowed = new Set([`${S}/about`, `${S}/`, `${S}/robots.txt`, `${S}/sitemap_index.xml`, `${S}/sitemap-pages.xml`, `${S}/sitemap-posts.xml.gz`, `${S}/from-sitemap`, `${S}/nofollow-page`, `${S}/from-gz`, ...found]);
    expect(fetched.filter((u) => !allowed.has(u))).toEqual([]);
    expect(fetched).not.toContain(`${S}/sitemap.xml`); // robots.txt named its sitemaps
    expect(fetched).not.toContain("https://other.example/x.xml");
    expect(fetched).not.toContain("https://other.example/sitemap.xml");
  });

  it("honours a Disallow written for WebRescueRoom", async () => {
    const { paths, skip } = await crawl({
      [`${S}/robots.txt`]: { type: "text/plain", body: "User-agent: WebRescueRoom\nDisallow: /wrr\n\nUser-agent: *\nAllow: /\n" },
      [`${S}/`]: html(links("/wrr/page", "/ok")),
      [`${S}/ok`]: html(""),
    });
    expect(paths).toEqual(["/", "/ok"]);
    expect(skip("robots")?.count).toBe(1);
  });

  it("stops when robots.txt cannot be read, and allows everything when it is missing", async () => {
    const down = await crawl({ [`${S}/robots.txt`]: { status: 500, body: "" }, [`${S}/`]: html("") });
    expect(down.result).toMatchObject({ ok: false, message: "robots.txt could not be read, so the site was not crawled.", pages: [] });
    const missing = await crawl({ [`${S}/`]: html(links("/a")), [`${S}/a`]: html("") });
    expect(missing.paths).toEqual(["/", "/a"]);
    expect(missing.fetched).toContain(`${S}/sitemap.xml`); // none named, so the default one
  });

  it("stops at the page cap and counts what it found but did not visit", async () => {
    const many = Array.from({ length: 15 }, (_, i) => `/p${i}`);
    const files: Record<string, File> = { [`${S}/`]: html(links(...many)) };
    for (const p of many) files[`${S}${p}`] = html("");
    const { result, skip } = await crawl(files, `${S}/`, 10);
    expect(result.pages).toHaveLength(10);
    expect(skip("page_cap")).toMatchObject({ count: 6 });
    expect(skip("page_cap")?.examples[0]).toEqual({ url: `${S}/p9` });
  });

  it("refuses a redirect into an address robots.txt disallows or a trap, before fetching it", async () => {
    const { result, paths, fetched, skip } = await crawl({
      [`${S}/robots.txt`]: { type: "text/plain", body: "User-agent: *\nDisallow: /private\n" },
      [`${S}/`]: html(links("/go", "/leave")),
      [`${S}/go`]: { ...html("secret area"), redirect: `${S}/private/page` },
      [`${S}/leave`]: { ...html("bye"), redirect: `${S}/logout` },
    });
    expect(paths).toEqual(["/"]);
    expect(fetched).not.toContain(`${S}/private/page`);
    expect(skip("robots")?.examples).toEqual([{ url: `${S}/go` }]);
    expect(skip("trap")?.examples).toContainEqual({ url: `${S}/leave` });
    expect(result.pages.some((p) => p.url.includes("private"))).toBe(false);
  });

  it("records what the time limit left unvisited", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `/p${i}`);
    const files: Record<string, File> = { [`${S}/robots.txt`]: { type: "text/plain", body: "User-agent: *\nCrawl-delay: 60\n" }, [`${S}/`]: html(links(...many)) };
    for (const p of many) files[`${S}${p}`] = html("");
    const { result, skip } = await crawl(files, `${S}/`, 100);
    expect(result.pages.length).toBeLessThan(31);
    expect(skip("time_limit")?.count).toBe(31 - result.pages.length);
    expect(skip("page_cap")).toBeUndefined();
  });

  it("redacts a secret-shaped page title", async () => {
    const { result } = await crawl({ [`${S}/`]: html("", "<title>Key AKIAABCDEFGHIJKLMNOP</title>") });
    expect(result.pages[0].title).toBe("Key [redacted AWS access key id]");
  });

  it("finds one page of an app shell with no sitemap and says why", async () => {
    const { result } = await crawl({ [`${S}/`]: html('<div id="root"></div><script src="/app.js"></script>') });
    expect(result.pages).toHaveLength(1);
    expect(result.note).toBe("Only 1 page was found. This site draws its links with JavaScript, and a deep audit follows only links written in the page's HTML and in its sitemap.");
  });

  it("stops at a start page that robots.txt disallows", async () => {
    const { result } = await crawl({ [`${S}/robots.txt`]: { type: "text/plain", body: "User-agent: *\nDisallow: /\n" }, [`${S}/`]: html("") });
    expect(result).toMatchObject({ ok: false, message: "robots.txt asks crawlers like this one not to visit this page.", pages: [] });
  });
});

// The shared first fetch: one guarded GET of the submitted page and its redirect chain, parsed
// once into the page context every room collects from. A page that answers anything but 200
// HTML, or that redirects off the submitted site, is unreachable and is not scored (PLAN
// "Request forgery"): scoring an error page or a parked domain produces confident nonsense.

import { load } from "cheerio";
import { Parser } from "htmlparser2";
import { adapter as domAdapter } from "parse5-htmlparser2-tree-adapter";
import type { PageContext, PageResources, PsiResult, SafeResponse, SiteTypeGuess } from "../contracts";
import { sameSite } from "../guard";
import { safeFetch, SafeFetchError, type SafeFetchOptions } from "../safeFetch";
import { createSiteFetcher, cssUrls } from "./fetcher";

const PAGE_MAX_BYTES = 3_000_000;
const PAGE_TIMEOUT_MS = 20_000;
const LIST_CAPS = { stylesheets: 100, scripts: 100, images: 200, icons: 20, links: 500 };

// Tree building and the rooms' selectors (cheerio's find() on a wide node, Defuddle) cost about
// size x depth or elements squared, so a few hundred KB of crafted markup ("<div><div>...",
// formatting tags the parser keeps re-opening, 60,000 sibling items) froze the instance for
// minutes. Such pages are not scored: browsers flatten past 512 levels anyway, and real pages
// stay far below both caps. Rooms parse only pages that passed.
const MAX_DEPTH = 1_000;
const MAX_ELEMENTS = 30_000;
export class PageTooComplexError extends Error {}

// Counts elements and caps depth in one linear pass. Defuddle's linkedom builds its tree with
// htmlparser2, which keeps tags such as an unclosed <a> open where parse5 closes them.
function capHtmlparser2(html: string) {
  let depth = 0;
  let elements = 0;
  new Parser({
    onopentagname() {
      if (++depth > MAX_DEPTH || ++elements > MAX_ELEMENTS) throw new PageTooComplexError();
    },
    onclosetag() {
      depth--;
    },
  }).end(html);
}
// The same depth cap on parse5's own tree, which can grow deeper than htmlparser2's.
type DomParent = Parameters<typeof domAdapter.appendChild>[0];
function capDepth(parent: DomParent) {
  let d = 0;
  for (let p: DomParent | null = parent; p; p = p.parent) if (++d > MAX_DEPTH) throw new PageTooComplexError();
}
const depthCapped: typeof domAdapter = {
  ...domAdapter,
  appendChild(parent, node) {
    capDepth(parent);
    domAdapter.appendChild(parent, node);
  },
  insertBefore(parent, node, ref) {
    capDepth(parent);
    domAdapter.insertBefore(parent, node, ref);
  },
};

export type PageOutcome =
  | { ok: true; ctx: PageContext }
  | {
      ok: false;
      reason: "fetch_failed" | "status" | "off_site_redirect" | "not_html" | "too_complex";
      // Plain language, safe to show.
      message: string;
      status?: number;
      finalUrl?: string;
    };

function absolute(raw: string | undefined, base: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim(), base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

function srcsetUrls(srcset: string | undefined): string[] {
  return (srcset ?? "")
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0])
    .filter(Boolean);
}

// Parses HTML under both caps. Throws PageTooComplexError past MAX_DEPTH or MAX_ELEMENTS.
export function loadCapped(html: string) {
  capHtmlparser2(html);
  return load(html, { treeAdapter: depthCapped });
}

// Every resource URL the server HTML references, resolved against <base href> when present.
// `extra` holds URLs a browser also fetches that rooms do not need as lists (inline-style url(),
// preloads, iframes), so the fetcher may request them.
// Throws PageTooComplexError past MAX_DEPTH or MAX_ELEMENTS.
export function extractResources(html: string, pageUrl: string): PageResources & { extra: string[] } {
  const $ = loadCapped(html);
  const base = absolute($("base[href]").first().attr("href"), pageUrl) ?? pageUrl;
  const lists: Record<keyof PageResources | "extra", Set<string>> = {
    stylesheets: new Set(),
    scripts: new Set(),
    images: new Set(),
    icons: new Set(),
    links: new Set(),
    extra: new Set(),
  };
  const add = (list: keyof typeof lists, raw: string | undefined) => {
    const u = absolute(raw, base);
    if (u && (list === "extra" || lists[list].size < LIST_CAPS[list])) lists[list].add(u);
  };
  $('link[rel~="stylesheet"][href], link[rel="preload"][as="style"][href]').each((_, el) => add("stylesheets", $(el).attr("href")));
  $("script[src]").each((_, el) => add("scripts", $(el).attr("src")));
  $("img").each((_, el) => {
    const img = $(el);
    add("images", img.attr("src"));
    add("images", img.attr("data-src"));
    for (const u of srcsetUrls(img.attr("srcset"))) add("images", u);
  });
  $("picture source, video source").each((_, el) => {
    for (const u of srcsetUrls($(el).attr("srcset"))) add("images", u);
    add("extra", $(el).attr("src"));
  });
  $("video[poster]").each((_, el) => add("images", $(el).attr("poster")));
  $('link[rel~="icon"][href], link[rel="apple-touch-icon"][href]').each((_, el) => add("icons", $(el).attr("href")));
  $("a[href], area[href]").each((_, el) => add("links", $(el).attr("href")));
  $("link[href]").each((_, el) => add("extra", $(el).attr("href")));
  $("iframe[src], embed[src], video[src], audio[src]").each((_, el) => add("extra", $(el).attr("src")));
  $('meta[property="og:image"], meta[name="twitter:image"]').each((_, el) => add("extra", $(el).attr("content")));
  $("style").each((_, el) => {
    const css = $(el).text();
    for (const m of css.matchAll(/@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1/gi)) add("stylesheets", m[2]);
    for (const u of cssUrls(css)) add("extra", u);
  });
  $("[style]").each((_, el) => {
    for (const u of cssUrls($(el).attr("style") ?? "")) add("extra", u);
  });
  return {
    stylesheets: [...lists.stylesheets],
    scripts: [...lists.scripts],
    images: [...lists.images],
    icons: [...lists.icons],
    links: [...lists.links],
    extra: [...lists.extra],
  };
}

export function isHtml(res: SafeResponse): boolean {
  const ct = res.headers["content-type"]?.toLowerCase();
  if (ct) return ct.includes("html");
  return /^\s*(<!doctype html|<html)/i.test(res.body.subarray(0, 512).toString("latin1"));
}

export async function buildPageContext(
  url: string,
  extras: { psi: Promise<PsiResult>; siteType: Promise<SiteTypeGuess>; signal: AbortSignal },
  fetchImpl: (url: string, opts: SafeFetchOptions) => Promise<SafeResponse> = safeFetch,
): Promise<PageOutcome> {
  let res: SafeResponse;
  try {
    res = await fetchImpl(url, {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      maxBytes: PAGE_MAX_BYTES,
      timeoutMs: PAGE_TIMEOUT_MS,
      signal: extras.signal,
    });
  } catch (err) {
    return {
      ok: false,
      reason: "fetch_failed",
      message: err instanceof SafeFetchError ? err.message : "The page could not be fetched.",
    };
  }
  if (!sameSite(res.url, url)) {
    return {
      ok: false,
      reason: "off_site_redirect",
      message: `The site redirected to ${new URL(res.url).hostname}, a different site, so it was not scored. Audit that address directly if it is the one you meant.`,
      finalUrl: res.url,
    };
  }
  if (res.status !== 200) {
    return {
      ok: false,
      reason: "status",
      message: `The page answered with HTTP ${res.status} instead of a normal page, so it was not scored.`,
      status: res.status,
      finalUrl: res.url,
    };
  }
  if (!isHtml(res)) {
    return {
      ok: false,
      reason: "not_html",
      message: `The address returned ${res.headers["content-type"] ?? "something"} rather than a web page, so it was not scored.`,
      finalUrl: res.url,
    };
  }
  const html = res.text();
  let found: ReturnType<typeof extractResources>;
  try {
    found = extractResources(html, res.url);
  } catch (err) {
    if (!(err instanceof PageTooComplexError)) throw err;
    return {
      ok: false,
      reason: "too_complex",
      message: `The page's markup has more than ${MAX_ELEMENTS.toLocaleString("en-US")} elements or nests more than ${MAX_DEPTH.toLocaleString("en-US")} levels deep, so it was not scored.`,
      finalUrl: res.url,
    };
  }
  const { extra, ...resources } = found;
  return {
    ok: true,
    ctx: {
      url,
      finalUrl: res.url,
      status: res.status,
      headers: res.headers,
      setCookies: res.setCookies,
      redirects: res.redirects,
      html,
      htmlTruncated: res.truncated,
      tls: res.tls,
      fetchedAt: new Date().toISOString(),
      resources,
      fetcher: createSiteFetcher({ pageUrl: res.url, resources, extraDiscovered: extra, signal: extras.signal, fetchImpl }),
      psi: extras.psi,
      siteType: extras.siteType,
      signal: extras.signal,
    },
  };
}

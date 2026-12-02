// The deep audit's crawl (docs/ARCHITECTURE.md "Deep audits", crawl rules): pages only from the start
// address, the site root, the sitemaps robots.txt names (else /sitemap.xml) and links written in fetched
// pages' HTML, breadth first, same site only, robots.txt honoured. No guessed paths. Every request goes
// through the deep audit's SiteFetch, which also spaces and memoises them.

import zlib from "node:zlib";
import type { CheerioAPI } from "cheerio";
import type { SafeResponse } from "@/lib/contracts";
import { isHtml, loadCapped, PageTooComplexError } from "@/lib/collect/page";
import { needsRender } from "@/lib/collect/render";
import { sameSite } from "@/lib/guard";
import { SafeFetchError } from "@/lib/safeFetch";
import { redactSecrets } from "@/lib/secrets";
import type { DeepPageChoice, SkipReason, SkippedUrl, SkipSummary } from "./contracts";
import { CRAWL_DELAY_MAX_MS, DEEP_MAX_BYTES, ROBOTS_BLOCKED, ROBOTS_UNREADABLE, TRAP_BLOCKED, type FetchImpl, type SiteFetch } from "./site-fetch";
import { checkCandidate, dedupeKey, normalisePageUrl } from "./url-rules";

export const MAX_DEPTH = 5;
export const MAX_QUEUE = 5_000;
export const MAX_SITEMAP_FILES = 10;
export const MAX_SITEMAP_LOCS = 50_000;
export const CRAWL_MS = 10 * 60_000;
const SITEMAP_MAX_BYTES = 5_000_000;
const TITLE_CHARS = 200;
const EXAMPLES = 10;
// The same options as buildPageContext's fetch, so the audit of a crawled page is a memo hit.
export const PAGE_FETCH = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", maxBytes: 3_000_000, timeoutMs: 20_000 } as const;
const SITEMAP_FETCH = { accept: "application/xml,text/xml,*/*;q=0.8", maxBytes: SITEMAP_MAX_BYTES, timeoutMs: 15_000 } as const;

export interface CrawlInput {
  startUrl: string;
  maxPages: DeepPageChoice;
  fetch: FetchImpl;
  site: SiteFetch;
  signal: AbortSignal;
  now: () => number;
  onFound?: (pages: number) => void; // progress: pages kept so far
}
export interface CrawledPage {
  url: string;
  title: string | null;
  depth: number;
  source: "start" | "sitemap" | "link";
  navFromHome: number | null;
  inbound: number;
  sitemapPriority: number | null;
}
export interface CrawlResult {
  ok: boolean;
  message: string | null;
  pages: CrawledPage[];
  skipped: SkipSummary[];
  crawlDelayMs: number;
  note: string | null;
}

interface Queued {
  url: string;
  depth: number;
  source: CrawledPage["source"];
}
interface SitemapLoc {
  url: string;
  priority: number | null;
  lastmod: string | null;
}

const NAV = "header a[href], nav a[href], [role=navigation] a[href]";

function noFollow($: CheerioAPI): boolean {
  return $('meta[name="robots" i], meta[name="webrescueroom" i]')
    .toArray()
    .some((el) => /nofollow/i.test($(el).attr("content") ?? ""));
}

function baseOf($: CheerioAPI, pageUrl: string): string {
  const href = $("base[href]").first().attr("href");
  if (!href) return pageUrl;
  try {
    return new URL(href, pageUrl).href;
  } catch {
    return pageUrl;
  }
}

const tag = (block: string, name: string) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, "i").exec(block)?.[1] ?? null;
const unescape = (s: string) => s.replace(/&amp;/g, "&").trim();

export async function crawlSite(input: CrawlInput): Promise<CrawlResult> {
  const started = input.now();
  const start = normalisePageUrl(input.startUrl, input.startUrl) ?? input.startUrl;
  const origin = new URL(start).origin;
  const root = `${origin}/`;
  const skips = new Map<SkipReason, { count: number; examples: SkippedUrl[] }>();
  const skip = (reason: SkipReason, ex: SkippedUrl) => {
    const s = skips.get(reason) ?? { count: 0, examples: [] };
    s.count++;
    if (s.examples.length < EXAMPLES) s.examples.push(ex);
    skips.set(reason, s);
  };
  const summaries = () => [...skips].map(([reason, s]): SkipSummary => ({ reason, count: s.count, examples: s.examples }));
  let crawlDelayMs = 1_000;
  const end = (ok: boolean, message: string | null, pages: CrawledPage[], note: string | null = null): CrawlResult => ({
    ok,
    message,
    pages,
    skipped: summaries(),
    crawlDelayMs,
    note,
  });

  // 1. robots.txt of the start origin; unreadable stops the crawl.
  const robots = await input.site.robots(origin);
  if (!robots.ok) return end(false, ROBOTS_UNREADABLE, []);
  crawlDelayMs = Math.min(CRAWL_DELAY_MAX_MS, Math.max(1_000, robots.delayMs));
  if (!robots.allowed(start)) return end(false, "robots.txt asks crawlers like this one not to visit this page.", []);

  const seen = new Set<string>();
  const variants = new Map<string, number>();
  const queue: Queued[] = [];
  let overflow = 0;
  const enqueue = (q: Queued) => {
    if (queue.length >= MAX_QUEUE) overflow++;
    else queue.push(q);
  };
  // A link or sitemap address: queued once, or recorded under the rule that refused it.
  const offer = (raw: string, base: string, depth: number, source: Queued["source"], checked = false) => {
    const url = normalisePageUrl(raw, base);
    if (!url) return;
    const key = dedupeKey(url);
    if (seen.has(key)) return;
    seen.add(key);
    if (!checked) {
      const v = checkCandidate(url, url, start, variants);
      if (!v.ok) {
        if (v.reason !== "off_site") skip(v.reason, { url });
        return;
      }
    }
    if (depth > MAX_DEPTH) return skip("depth", { url });
    enqueue({ url, depth, source });
  };

  // 2. Seeds.
  seen.add(dedupeKey(start));
  queue.push({ url: start, depth: 0, source: "start" });
  if (dedupeKey(root) !== dedupeKey(start)) {
    seen.add(dedupeKey(root));
    queue.push({ url: root, depth: 0, source: "start" });
  }

  // 3. Sitemaps named in robots.txt (same site), else /sitemap.xml; index children one level down.
  const locs: SitemapLoc[] = [];
  const priority = new Map<string, number | null>();
  {
    const named = robots.sitemaps.filter((s) => sameSite(s, start));
    const files: { url: string; depth: number }[] = (named.length ? named : [`${origin}/sitemap.xml`]).map((url) => ({ url, depth: 1 }));
    const read = new Set<string>();
    let fetched = 0;
    let locCount = 0;
    while (files.length && fetched < MAX_SITEMAP_FILES && locCount < MAX_SITEMAP_LOCS && !input.signal.aborted) {
      const f = files.shift()!;
      if (read.has(f.url)) continue;
      read.add(f.url);
      fetched++;
      let res: SafeResponse;
      try {
        res = await input.fetch(f.url, { ...SITEMAP_FETCH, signal: input.signal });
      } catch {
        continue;
      }
      if (res.status !== 200) continue;
      let text: string;
      if (res.body[0] === 0x1f && res.body[1] === 0x8b) {
        try {
          text = zlib.gunzipSync(res.body, { maxOutputLength: SITEMAP_MAX_BYTES }).toString("utf8");
        } catch {
          continue;
        }
      } else text = res.text();
      if (/<sitemapindex[\s>]/i.test(text)) {
        for (const m of text.matchAll(/<sitemap>([\s\S]*?)<\/sitemap>/gi)) {
          if (++locCount > MAX_SITEMAP_LOCS) break;
          const loc = tag(m[1], "loc");
          if (!loc) continue;
          const child = unescape(loc);
          if (f.depth < 2 && sameSite(child, start)) files.push({ url: child, depth: f.depth + 1 });
        }
        continue;
      }
      for (const m of text.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
        if (++locCount > MAX_SITEMAP_LOCS || locs.length >= MAX_QUEUE) break;
        const loc = tag(m[1], "loc");
        if (!loc) continue;
        const v = checkCandidate(unescape(loc), f.url, start, variants);
        if (!v.ok) {
          const u = normalisePageUrl(unescape(loc), f.url);
          if (v.reason !== "off_site" && u && !seen.has(dedupeKey(u))) skip(v.reason, { url: u });
          if (u) seen.add(dedupeKey(u)); // recorded once, however often it is linked
          continue;
        }
        const p = Number(tag(m[1], "priority"));
        const pr = tag(m[1], "priority") !== null && Number.isFinite(p) ? p : null;
        locs.push({ url: v.url, priority: pr, lastmod: tag(m[1], "lastmod") });
        if (!priority.has(dedupeKey(v.url))) priority.set(dedupeKey(v.url), pr);
      }
    }
    // Priority (absent counts as the protocol's 0.5), then the newest lastmod.
    locs.sort((a, b) => (b.priority ?? 0.5) - (a.priority ?? 0.5) || (b.lastmod ?? "").localeCompare(a.lastmod ?? ""));
  }

  // 5. One page at a time, breadth first.
  const pages: CrawledPage[] = [];
  const keys: string[] = []; // dedupeKey of each kept page's final address
  const inbound = new Map<string, number>();
  const nav = new Map<string, string[]>(); // page key -> its navigation links' keys, document order
  let startHtml: string | null = null;
  let fetches = 0;
  let sitemapQueued = false;
  const maxFetches = input.maxPages * 2 + 10;
  let capped = false;

  while (queue.length && !input.signal.aborted && !input.site.stopped() && input.site.bytes() < DEEP_MAX_BYTES && input.now() - started < CRAWL_MS) {
    if (pages.length >= input.maxPages || fetches >= maxFetches) {
      capped = true;
      break;
    }
    const item = queue.shift()!;
    const isStart = item.url === start;
    try {
      const r = await input.site.robots(new URL(item.url).origin);
      if (!r.ok || !r.allowed(item.url)) {
        skip("robots", { url: item.url });
        continue;
      }
      fetches++;
      let res: SafeResponse;
      try {
        res = await input.fetch(item.url, { ...PAGE_FETCH, signal: input.signal });
      } catch (err) {
        if (input.signal.aborted) break;
        // A redirect hop that robots.txt or the trap rules refuse.
        if (err instanceof SafeFetchError && err.message === ROBOTS_BLOCKED) skip("robots", { url: item.url });
        else if (err instanceof SafeFetchError && err.message === TRAP_BLOCKED) skip("trap", { url: item.url });
        else skip("fetch_failed", { url: item.url, detail: err instanceof SafeFetchError ? err.message : "The page could not be fetched." });
        continue;
      }
      if (!sameSite(res.url, start)) {
        skip("redirect_off_site", { url: item.url });
        continue;
      }
      const final = normalisePageUrl(res.url, res.url) ?? res.url;
      const key = dedupeKey(final);
      if (key !== dedupeKey(item.url) && seen.has(key)) {
        skip("duplicate", { url: item.url });
        continue;
      }
      seen.add(key);
      if (res.status !== 200) {
        skip("http_error", { url: item.url, status: res.status });
        continue;
      }
      if (!isHtml(res)) {
        skip("not_html", { url: item.url });
        continue;
      }
      const html = res.text();
      if (isStart) startHtml = html;
      let $: CheerioAPI;
      try {
        $ = loadCapped(html);
      } catch (err) {
        if (err instanceof PageTooComplexError) {
          skip("too_complex", { url: item.url });
          continue;
        }
        throw err;
      }
      const canonical = $('link[rel~="canonical" i][href]').first().attr("href");
      const canon = canonical ? normalisePageUrl(canonical, final) : null;
      if (canon && sameSite(canon, start) && dedupeKey(canon) !== key && keys.includes(dedupeKey(canon))) {
        skip("duplicate", { url: item.url, detail: "canonical names another page" });
        continue;
      }
      const title = redactSecrets($("title").first().text().replace(/\s+/g, " ").trim()).slice(0, TITLE_CHARS) || null;
      pages.push({ url: final, title, depth: item.depth, source: item.source, navFromHome: null, inbound: 0, sitemapPriority: priority.get(key) ?? null });
      keys.push(key);
      input.onFound?.(pages.length);

      const base = baseOf($, final);
      const linkKey = (href: string) => {
        const u = normalisePageUrl(href, base);
        return u ? dedupeKey(u) : null;
      };
      if (key === dedupeKey(root) || isStart)
        nav.set(
          key,
          $(NAV)
            .toArray()
            .map((el) => linkKey($(el).attr("href") ?? ""))
            .filter((k): k is string => !!k),
        );
      if (!noFollow($)) {
        const links = $("a[href], area[href]")
          .toArray()
          .filter((el) => !/(^|\s)nofollow(\s|$)/i.test($(el).attr("rel") ?? ""));
        const counted = new Set<string>();
        for (const el of links) {
          const k = linkKey($(el).attr("href") ?? "");
          if (k && !counted.has(k)) {
            counted.add(k);
            inbound.set(k, (inbound.get(k) ?? 0) + 1);
          }
        }
        // The start page's navigation links go first, in document order.
        const ordered = isStart ? [...links.filter((el) => $(el).is(NAV)), ...links.filter((el) => !$(el).is(NAV))] : links;
        for (const el of ordered) offer($(el).attr("href") ?? "", base, item.depth + 1, "link");
      }
    } finally {
      // Sitemap addresses go right after the start page's own links, whatever became of the start page.
      if (isStart && !sitemapQueued) {
        sitemapQueued = true;
        for (const l of locs) offer(l.url, l.url, 1, "sitemap", true);
      }
    }
  }
  if (!sitemapQueued) for (const l of locs) offer(l.url, l.url, 1, "sitemap", true);

  // 6. What the page limit, the time limit, the site's slow-downs or the byte cap left unvisited.
  const left = queue.length + overflow;
  const why: SkipReason | null =
    capped || pages.length >= input.maxPages
      ? "page_cap"
      : input.signal.aborted
        ? null
        : input.site.stopped()
          ? "site_busy"
          : input.site.bytes() >= DEEP_MAX_BYTES
            ? "byte_limit"
            : input.now() - started >= CRAWL_MS
              ? "time_limit"
              : null;
  if (why && left > 0) skips.set(why, { count: left, examples: queue.slice(0, EXAMPLES).map((q) => ({ url: q.url })) });

  // The home page: the root when kept, else the start page. Its navigation links rank pages.
  const homeKey = keys.includes(dedupeKey(root)) ? dedupeKey(root) : dedupeKey(start);
  const homeNav = nav.get(homeKey) ?? nav.get(keys[0] ?? "") ?? [];
  pages.forEach((p, i) => {
    const at = homeNav.indexOf(keys[i]);
    p.navFromHome = at >= 0 && keys[i] !== homeKey ? at : null;
    p.inbound = inbound.get(keys[i]) ?? 0;
  });

  // 8. A start page drawn by JavaScript with almost no links in its HTML.
  const note =
    pages.length < 3 && startHtml !== null && needsRender(startHtml)
      ? `Only ${pages.length} page${pages.length === 1 ? " was" : "s were"} found. This site draws its links with JavaScript, and a deep audit follows only links written in the page's HTML and in its sitemap.`
      : null;
  return end(true, null, pages, note);
}

// Which pages of a Standard deep audit get the AI pipeline and Google's lab test (docs/ARCHITECTURE.md
// "Deep audits", key pages): the home page, then pages the home page's navigation links to, the
// sitemap ranks high, or whose path names a page owners care about, never legal or archive pages.
// Full mode chooses them too, for audit order and the report's tags. Pure.

import type { CrawledPage } from "./crawl";
import { KEY_PAGE_LIMIT } from "./estimate";

const KEY_PATH = /(^|\/)(about|contact|pricing|plans|services?|products?|shop|store|menu|book(ing)?|donate|features|solutions|apply|admissions|courses|careers|team|faq|support|help)(\/|\.|$)/i;
const LOW_VALUE = /(^|\/)(privacy|cookies?|terms|legal|imprint|impressum|disclaimer|sitemap|accessibility-statement|tags?|categor(y|ies)|author|archive|page\/\d+)(\/|\.|$)/i;
const SAME_SECTION_MAX = 2;

function score(p: CrawledPage, total: number): number {
  const u = new URL(p.url);
  let s = 0;
  if (p.navFromHome !== null) s += 4;
  if (p.sitemapPriority !== null && p.sitemapPriority >= 0.8) s += 2;
  else if (p.sitemapPriority !== null && p.sitemapPriority >= 0.6) s += 1;
  if (KEY_PATH.test(u.pathname)) s += 2;
  if (p.inbound * 2 >= total) s += 1;
  if (LOW_VALUE.test(u.pathname) || u.search) s -= 5;
  return s;
}

// Page indexes in rank order, home first, at most KEY_PAGE_LIMIT.
export function chooseKeyPages(pages: CrawledPage[], homeIdx: number, total: number): number[] {
  if (!pages[homeIdx]) return [];
  const ranked = pages
    .map((p, i) => ({ i, p, s: score(p, total), len: new URL(p.url).pathname.length }))
    .filter((x) => x.i !== homeIdx && x.s >= 0)
    .sort((a, b) => b.s - a.s || (a.p.navFromHome ?? Infinity) - (b.p.navFromHome ?? Infinity) || a.p.depth - b.p.depth || a.len - b.len || a.i - b.i);
  const out = [homeIdx];
  const sections = new Map<string, number>();
  for (const x of ranked) {
    if (out.length >= KEY_PAGE_LIMIT) break;
    const first = new URL(x.p.url).pathname.split("/").filter(Boolean)[0] ?? "";
    if ((sections.get(first) ?? 0) >= SAME_SECTION_MAX) continue;
    sections.set(first, (sections.get(first) ?? 0) + 1);
    out.push(x.i);
  }
  return out;
}

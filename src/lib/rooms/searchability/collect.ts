// Searchability collect step (PLAN step 2): the cheerio checks Lighthouse skips, robots.txt via
// robots-parser, one capped sitemap read, a bounded HEAD sample of internal links, one child page,
// the apex/www variant, and the Lighthouse SEO score as one line. Code only, never the LLM.
// Thresholds and traps: claude-seo quality gates and seo-geo crawler rules (MIT), seo-audit
// on-page list, competitive-website-audit false-positive traps (see PLAN "Step 2 (SEO)").

import { load, type CheerioAPI } from "cheerio";
import robotsParser from "robots-parser";
import { gunzipSync } from "node:zlib";
import type { Fact, FactSource, FactValue, PageContext, PsiAudit, PsiResult } from "@/lib/contracts";
import { blankAlt } from "@/lib/collect/alt";
import { pageH1s } from "@/lib/collect/headline";
import { sameSite } from "@/lib/guard";
import { emptyStateLine, mainImageInHtml } from "../content/signals";
import { bodyText as pageText } from "../scout/text";
import { lcpSnippet } from "../speed";

export function fact(id: string, value: FactValue, source: FactSource, label: string, evidence?: string | null): Fact {
  const f: Fact = { id, value, source, label };
  if (evidence) f.evidence = evidence.length > 300 ? evidence.slice(0, 297) + "..." : evidence;
  return f;
}

const clean = (s: string | undefined | null) => (s ?? "").replace(/\s+/g, " ").trim();
const chars = (s: string) => [...s].length;

function abs(raw: string | undefined, base: string): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim(), base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

// Same page, ignoring the fragment and a trailing slash.
export function pageKey(u: string): string {
  const x = new URL(u);
  x.hash = "";
  const path = x.pathname.length > 1 ? x.pathname.replace(/\/+$/, "") : x.pathname;
  return `${x.protocol}//${x.host.toLowerCase()}${path}${x.search}`;
}

const stripWww = (h: string) => h.toLowerCase().replace(/^www\./, "");

// self: the page itself. variant: same page on another protocol, www/apex or trailing slash.
// other_page: a different page on this site. other_site: a different site.
export function canonicalStatus(canonical: string, pageUrl: string): "self" | "variant" | "other_page" | "other_site" {
  if (pageKey(canonical) === pageKey(pageUrl)) return "self";
  const c = new URL(canonical);
  const p = new URL(pageUrl);
  if (stripWww(c.hostname) !== stripWww(p.hostname)) return "other_site";
  const path = (u: URL) => (u.pathname.replace(/\/+$/, "") || "/") + u.search;
  return path(c) === path(p) ? "variant" : "other_page";
}

// The home page under another address: the root, a language or region home (/fr, /en-gb, /us/en,
// /eng), or a home or index file under either (/home, /Home.aspx, /index.html, /en/default.aspx).
// One test for the canonical, hreflang and inner-page checks. A three-letter page such as /faq also
// matches; that only ever makes a check quieter.
const HOME_FILE = /\/(?:home|index|default|welcome|main|start)(?:\.[a-z0-9]{2,5})?$/i;
export function homeLike(u: string): boolean {
  const path = new URL(u).pathname.replace(/\/+$/, "").replace(HOME_FILE, "");
  return /^(?:\/[a-z]{2,3}(?:[-_][a-z]{2,4})?){0,2}$/i.test(path);
}

// Host without www and path without trailing slashes or a home file name; protocol, query and
// fragment ignored. /en/index.html and /en/ are one address.
const loose = (u: string) => {
  const x = new URL(u);
  return `${stripWww(x.hostname)}${x.pathname.replace(/\/+$/, "").replace(HOME_FILE, "") || "/"}`;
};

// Where the language alternates point: one is this page (see loose), all are home pages (this
// site's root or a language-code root such as /fr), or other pages. Null with fewer than two
// alternates that have an address.
export function hreflangPointsTo(alternates: { lang: string; href: string | null }[], pageUrl: string): "this_page" | "home_pages" | "other_pages" | null {
  const hrefs = alternates.flatMap((a) => (a.href ? [a.href] : []));
  if (hrefs.length < 2) return null;
  if (hrefs.some((h) => loose(h) === loose(pageUrl))) return "this_page";
  const codes = new Set(alternates.flatMap((a) => [a.lang.toLowerCase(), a.lang.toLowerCase().split("-")[0]]));
  const host = stripWww(new URL(pageUrl).hostname);
  const home = (u: string) => {
    const x = new URL(u);
    const segs = x.pathname.split("/").filter(Boolean);
    return stripWww(x.hostname) === host && (segs.length === 0 || (segs.length === 1 && codes.has(segs[0].toLowerCase())));
  };
  // On a home page, language homes are the right alternates; they only leave this one out.
  return hrefs.every(home) && !homeLike(pageUrl) ? "home_pages" : "other_pages";
}

// Robots directives that take a value after a colon; the word before the colon is not a crawler name.
const PARAM_DIRECTIVE = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after)$/i;
const HREFLANG = /^(x-default|[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?)$/i;
const LANG = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;

// Lighthouse's link-text audit list of non-descriptive anchors (lighthouse core/audits/seo/link-text.js, Apache-2.0).
const VAGUE_LINK_TEXT = new Set([
  "click here", "click this", "go", "here", "information", "learn more", "more", "more info",
  "more information", "right here", "read more", "see more", "start", "this",
]);

// Hand-written analytics markers (2026-11), script src or inline text. Review by 2027-06.
const ANALYTICS: [string, RegExp][] = [
  ["Google Analytics", /googletagmanager\.com\/gtag\/js|google-analytics\.com\/(analytics|ga|gtag)\.js|gtag\(\s*['"]config['"]\s*,\s*['"](G|UA)-/i],
  ["Google Tag Manager", /googletagmanager\.com\/gtm\.js|['"]GTM-[A-Z0-9]{4,}['"]/i],
  ["Meta Pixel", /connect\.facebook\.net\/[^"']*fbevents\.js|fbq\(\s*['"]init['"]/i],
  ["Microsoft Clarity", /clarity\.ms\/tag/i],
  ["Hotjar", /static\.hotjar\.com/i],
  ["Plausible", /plausible\.io\/js/i],
  ["Fathom", /usefathom\.com\/script/i],
  ["Cloudflare Web Analytics", /static\.cloudflareinsights\.com\/beacon/i],
  ["Matomo", /matomo\.js|piwik\.js|_paq\.push/i],
  ["Segment", /cdn\.segment\.com\/analytics/i],
  ["Adobe Analytics", /assets\.adobedtm\.com|AppMeasurement/i],
  ["Vercel Web Analytics", /\/_vercel\/insights\/script\.js/i],
];

function visibleText($: CheerioAPI): string {
  const body = $("body").clone();
  body.find("script, style, noscript, template, svg, iframe").remove();
  return clean(body.text());
}

function jsonLdTypes(node: unknown, out: Set<string>): boolean {
  if (Array.isArray(node)) return node.map((n) => jsonLdTypes(n, out)).some(Boolean);
  if (!node || typeof node !== "object") return false;
  const o = node as Record<string, unknown>;
  let typed = false;
  const t = o["@type"];
  for (const x of Array.isArray(t) ? t : [t]) {
    if (typeof x === "string" && x.trim()) {
      out.add(x.replace(/^https?:\/\/schema\.org\//i, "").trim());
      typed = true;
    }
  }
  if (o["@graph"]) typed = jsonLdTypes(o["@graph"], out) || typed;
  return typed;
}

// Everything readable from the server HTML and the response headers. Pure, so tests feed it HTML.
export function htmlFacts(html: string, pageUrl: string, headers: Record<string, string>, scripts: string[] = []): Fact[] {
  const $ = load(html);
  const base = abs($("base[href]").first().attr("href"), pageUrl) ?? pageUrl;
  const facts: Fact[] = [];
  const add = (id: string, value: FactValue, label: string, evidence?: string | null, source: FactSource = "html") =>
    facts.push(fact(id, value, source, label, evidence));

  // Title: SVG <title> elements are icon labels, not the page title.
  const titles = $("title").filter((_, el) => $(el).parents("svg").length === 0);
  const title = titles.length ? clean(titles.first().text()) : "";
  add("seo.title", title || null, "Page title", title);
  add("seo.title_length", chars(title), "Title length (characters)");
  add("seo.title_count", titles.length, "Number of <title> tags");

  const metaNamed = (name: string) =>
    $("meta[name]").filter((_, el) => ($(el).attr("name") ?? "").trim().toLowerCase() === name);
  const desc = clean(metaNamed("description").first().attr("content"));
  add("seo.meta_description", desc || null, "Meta description", desc);
  add("seo.meta_description_length", chars(desc), "Meta description length (characters)");
  add(
    "seo.description_repeats_title",
    title.length >= 10 && desc.toLowerCase().startsWith(title.toLowerCase()),
    "Meta description opens by repeating the title",
  );

  // Robots directives: meta robots/googlebot and X-Robots-Tag.
  const robotsMeta = [...metaNamed("robots").toArray(), ...metaNamed("googlebot").toArray()]
    .map((el) => clean($(el).attr("content")))
    .filter(Boolean)
    .join(", ");
  const xrt = headers["x-robots-tag"] ?? "";
  // shortcut: an X-Robots-Tag scoped to another crawler ("bingbot: noindex") is ignored whole; split per directive if mixed scopes matter.
  const scoped = xrt.match(/^\s*([a-z][a-z0-9_-]*)\s*:/i);
  const xrtForGoogle = scoped && !/^googlebot$/i.test(scoped[1]) && !PARAM_DIRECTIVE.test(scoped[1]) ? "" : xrt;
  add("seo.robots_meta", robotsMeta || null, "Robots meta tag", robotsMeta ? `<meta name="robots" content="${robotsMeta}">` : null);
  add("seo.x_robots_tag", xrt || null, "X-Robots-Tag header", xrt ? `X-Robots-Tag: ${xrt}` : null, "headers");
  // "max-image-preview:none" is a preview setting, not "none"; "googlebot: noindex" keeps its directive.
  const directiveWords = `${robotsMeta},${xrtForGoogle}`.toLowerCase().split(",").flatMap((t) => {
    const m = t.trim().match(/^([a-z0-9_-]+)\s*:\s*(.*)$/);
    return m && PARAM_DIRECTIVE.test(m[1]) ? [] : (m ? m[2] : t).trim().split(/\s+/);
  });
  add("seo.noindex", directiveWords.includes("noindex") || directiveWords.includes("none"), "Page asks search engines not to list it", null, "derived");
  add("seo.nofollow", directiveWords.includes("nofollow") || directiveWords.includes("none"), "Page asks search engines not to follow its links", null, "derived");

  // Canonical, read only from this page's own HTML (competitive-website-audit trap).
  const canonEls = $("link[rel]").filter((_, el) => ($(el).attr("rel") ?? "").toLowerCase().split(/\s+/).includes("canonical"));
  const canonHrefs = [...new Set(canonEls.toArray().map((el) => abs($(el).attr("href"), base) ?? "invalid"))];
  const canonical = canonHrefs[0] ?? null;
  add("seo.canonical", canonical, "Canonical URL", canonEls.length ? $.html(canonEls.first()) : null);
  add("seo.canonical_count", canonEls.length, "Number of canonical tags");
  const canonStatus = !canonical ? "missing" : canonHrefs.length > 1 ? "multiple" : canonical === "invalid" ? "invalid" : canonicalStatus(canonical, pageUrl);
  add("seo.canonical_status", canonStatus, "Where the canonical tag points", null, "derived");

  // hreflang alternates.
  const altEls = $('link[rel="alternate"][hreflang]').toArray();
  const alternates = altEls.map((el) => ({
    lang: clean($(el).attr("hreflang")),
    href: abs($(el).attr("href"), base),
  }));
  add("seo.hreflang", alternates.slice(0, 20).map((a) => `${a.lang} ${a.href ?? "(no address)"}`), "Language alternates (hreflang)");
  add(
    "seo.hreflang_invalid",
    alternates.filter((a) => !HREFLANG.test(a.lang) || !a.href).map((a) => a.lang || "(empty)").slice(0, 10),
    "hreflang tags with an invalid code or address",
  );
  add("seo.hreflang_points_to", hreflangPointsTo(alternates, pageUrl), "Where the language alternates point", altEls[0] ? $.html(altEls[0]) : null, "derived");

  // Open Graph and Twitter.
  const prop = (p: string) => clean($("meta[property], meta[name]").filter((_, el) => ($(el).attr("property") ?? $(el).attr("name") ?? "").toLowerCase() === p).first().attr("content")) || null;
  const og = { title: prop("og:title"), description: prop("og:description"), image: prop("og:image"), url: prop("og:url"), type: prop("og:type") };
  add("seo.open_graph", og, "Open Graph tags");
  add("seo.og_image", og.image ? abs(og.image, base) : null, "Share image (og:image)", og.image ? `<meta property="og:image" content="${og.image}">` : null);
  add("seo.twitter_card", prop("twitter:card"), "Twitter card type");

  // A canonical to the home page on a page that names its own inner address elsewhere (og:url or a
  // language tag): shown to be an inner page, not the home page under another address.
  const ogHref = og.url ? abs(og.url, base) : null;
  const altSelf = altEls.find((_, i) => !!alternates[i].href && loose(alternates[i].href!) === loose(pageUrl));
  const ownTag = ogHref && loose(ogHref) === loose(pageUrl) ? `<meta property="og:url" content="${og.url}">` : altSelf ? $.html(altSelf) : null;
  const toRoot = canonStatus === "other_page" && new URL(canonical!).pathname.replace(/\/+$/, "") === "";
  add("seo.canonical_to_home", toRoot && !homeLike(pageUrl) && !!ownTag, "The canonical tag points at the home page, while the page's og:url or a language tag names its own inner address", ownTag, "derived");

  // Headings.
  // The page's own H1s: one inside a cookie or consent pop-up is not the page's heading.
  const h1s = pageH1s($).map((el) => clean($(el).text()));
  add("seo.h1_count", h1s.length, "Number of H1 headings");
  add("seo.h1_texts", h1s.filter(Boolean).slice(0, 3).map((t) => t.slice(0, 120)), "H1 text", h1s.find(Boolean));
  add("seo.h1_empty_count", h1s.filter((t) => !t).length, "Empty H1 headings in the server HTML");
  const levels = $("h1, h2, h3, h4, h5, h6").toArray().map((el) => Number(el.tagName.slice(1)));
  const skips: string[] = [];
  for (let i = 1; i < levels.length; i++) if (levels[i] > levels[i - 1] + 1) skips.push(`H${levels[i - 1]} to H${levels[i]}`);
  add("seo.heading_count", levels.length, "Number of headings");
  add("seo.heading_skips", [...new Set(skips)].slice(0, 5), "Skipped heading levels");

  const lang = clean($("html").attr("lang"));
  add("seo.html_lang", lang || null, "Page language (html lang)", lang ? `<html lang="${lang}">` : null);
  add("seo.html_lang_valid", !!lang && LANG.test(lang), "Page language code is valid", null, "derived");
  const viewport = clean(metaNamed("viewport").first().attr("content"));
  add("seo.viewport", viewport || null, "Viewport meta tag", viewport ? `<meta name="viewport" content="${viewport}">` : null);

  // Images: alt="" is decorative and fine; tracking pixels and hidden images are skipped.
  const imgs = $("img")
    .toArray()
    .filter((el) => {
      const i = $(el);
      return !(i.attr("width") === "1" && i.attr("height") === "1") && i.attr("aria-hidden") !== "true" && i.attr("role") !== "presentation";
    });
  const missing = imgs.filter((el) => $(el).attr("alt") === undefined);
  // claude-seo gate: alt text at most 125 characters and not a filename. A short alt is often right (a logo's name).
  const poor = imgs.filter((el) => {
    const alt = clean($(el).attr("alt"));
    return !!alt && (/\.(jpe?g|png|gif|webp|svg|avif)$/i.test(alt) || /^(img|image|dsc|photo|screenshot)[-_ ]?\d+$/i.test(alt) || chars(alt) > 125);
  });
  add("seo.image_count", imgs.length, "Images in the server HTML");
  add("seo.images_missing_alt", missing.length, "Images with no alt attribute", missing[0] ? $.html(missing[0]).slice(0, 300) : null);
  add("seo.images_poor_alt", poor.length, "Images whose alt text is a filename or over 125 characters", poor[0] ? $.html(poor[0]).slice(0, 300) : null);
  const blank = blankAlt($, imgs);
  add("seo.images_described", blank.described, "Images with alt text that describes them");
  add("seo.images_empty_alt", blank.blank.length, "Images marked as decoration (alt=\"\")", blank.blank[0] ? $.html(blank.blank[0]).slice(0, 300) : null);
  add("seo.images_all_empty_alt", blank.allBlank, "Every image is marked as decoration and none has alt text", null, "derived");

  // Structured data: JSON-LD blocks that parse and carry a schema.org @type, plus microdata types.
  const types = new Set<string>();
  let invalid = 0;
  let untyped = 0;
  const blocks = $('script[type="application/ld+json"]').toArray();
  let badSample: string | null = null;
  for (const el of blocks) {
    const raw = $(el).text().replace(/^\s*(<!--|\/\/\s*<!\[CDATA\[)|(-->|\/\/\s*\]\]>)\s*$/g, "").trim();
    try {
      const parsed: unknown = JSON.parse(raw || "{}");
      if (parsed && typeof parsed === "object" && !Object.keys(parsed).length) continue; // empty {} or [] says nothing and harms nothing
      if (!jsonLdTypes(parsed, types)) untyped++;
    } catch {
      invalid++;
      badSample ??= raw.slice(0, 200);
    }
  }
  const micro = new Set(
    $("[itemtype]").toArray().map((el) => ($(el).attr("itemtype") ?? "").split(/\s+/)[0].replace(/^https?:\/\/schema\.org\//i, "")).filter(Boolean),
  );
  add("seo.jsonld_blocks", blocks.length, "JSON-LD structured data blocks");
  add("seo.jsonld_invalid", invalid, "JSON-LD blocks that do not parse", badSample);
  add("seo.jsonld_untyped", untyped, "JSON-LD blocks without a schema.org @type");
  add("seo.jsonld_types", [...types].slice(0, 15), "Structured data types (JSON-LD)");
  add("seo.microdata_types", [...micro].slice(0, 10), "Structured data types (microdata)");

  // Links and their text.
  let internal = 0;
  let external = 0;
  const vague: string[] = [];
  $("a[href]").each((_, el) => {
    const a = $(el);
    const u = abs(a.attr("href"), base);
    if (!u) return;
    if (sameSite(u, pageUrl)) internal++;
    else external++;
    const text = clean(a.text()).toLowerCase().replace(/[.!…»›→]+$/, "").trim();
    if (!a.attr("aria-label") && VAGUE_LINK_TEXT.has(text)) vague.push(clean(a.text()));
  });
  add("seo.internal_link_count", internal, "Links to other pages on this site");
  add("seo.external_link_count", external, "Links to other sites");
  add("seo.vague_link_count", vague.length, "Links whose text does not say where they go", vague[0]);
  add("seo.vague_link_texts", [...new Set(vague)].slice(0, 5), "Examples of vague link text");

  // Text a crawler receives without running JavaScript.
  const text = visibleText($);
  const words = text ? text.split(" ").length : 0;
  add("seo.word_count", words, "Words of text in the server HTML", null, "derived");
  add("seo.text_excerpt", text.slice(0, 1200), "Opening text of the page (server HTML)");
  const rootEmpty = $("#root, #__next, #app, #__nuxt, [data-reactroot], app-root").toArray().some((el) => !clean($(el).text()));
  add("seo.app_shell", words < 50 && rootEmpty, "Page is an empty JavaScript app shell before scripts run", null, "derived");

  // Counters that read 0 until JavaScript animates them (competitive-website-audit trap).
  const zeros = $("[data-count], [data-target], [data-to], [data-countup], [class*='counter'], [class*='count-up']")
    .toArray()
    .filter((el) => /^0[+%kKmM]?$/.test(clean($(el).text())));
  add("seo.zero_counters", zeros.length, "Counters that read 0 in the server HTML", zeros[0] ? $.html(zeros[0]).slice(0, 300) : null);

  // Analytics tags in script src or inline script text.
  const inline = $("script:not([src])").toArray().map((el) => $(el).text()).join("\n").slice(0, 500_000);
  const haystack = `${scripts.join("\n")}\n${$("script[src]").toArray().map((el) => $(el).attr("src")).join("\n")}\n${inline}`;
  add("seo.analytics_tags", ANALYTICS.filter(([, re]) => re.test(haystack)).map(([name]) => name), "Analytics and measurement tags found");

  return facts;
}

// RFC 9309 group selection (a named group replaces *, nothing inherits) as robots-parser does it.
// Bot names from claude-seo seo-geo (MIT); the vendors' crawler pages were not re-checked (PLAN).
export const AI_TRAINING_BOTS = ["GPTBot", "Google-Extended", "ClaudeBot", "CCBot"];
export const AI_SEARCH_BOTS = ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot"];

export function robotsFacts(text: string, robotsUrl: string, pageUrl: string, ogImage: string | null): Fact[] {
  const r = robotsParser(robotsUrl, text);
  const origin = new URL(robotsUrl).origin;
  const root = `${origin}/`;
  const page = new URL(pageUrl);
  const pageOnHost = `${origin}${page.pathname}${page.search}`;
  const blocked = (url: string, ua: string) => r.isDisallowed(url, ua) === true;
  const ogOnHost = ogImage && new URL(ogImage).origin === origin ? ogImage : null;
  const line = (url: string, ua: string) => {
    const n = r.getMatchingLineNumber(url, ua);
    return n > 0 ? clean(text.split(/\r\n|\r|\n/)[n - 1]) : null;
  };
  return [
    fact("robots.page_blocked", blocked(pageOnHost, "Googlebot"), "derived", "robots.txt blocks Google from this page", blocked(pageOnHost, "Googlebot") ? line(pageOnHost, "Googlebot") : null),
    fact("robots.blocks_all", blocked(root, "*"), "derived", "robots.txt blocks every crawler from the whole site"),
    fact("robots.ai_training_blocked", AI_TRAINING_BOTS.filter((b) => blocked(root, b)), "derived", "AI training crawlers blocked"),
    fact("robots.ai_search_blocked", AI_SEARCH_BOTS.filter((b) => blocked(root, b)), "derived", "AI search crawlers blocked", AI_SEARCH_BOTS.map((b) => (blocked(root, b) ? line(root, b) : null)).find(Boolean)),
    fact("robots.sitemaps", r.getSitemaps().slice(0, 10), "robots", "Sitemaps listed in robots.txt"),
    fact(
      "robots.og_image_blocked",
      ogOnHost ? ["Googlebot", "facebookexternalhit", "Twitterbot"].some((ua) => blocked(ogOnHost, ua)) : null,
      "derived",
      "robots.txt blocks the share image",
      ogOnHost ? line(ogOnHost, "facebookexternalhit") ?? line(ogOnHost, "Googlebot") : null,
    ),
  ];
}

const LOCATION_PATH = /\/(locations?|areas?(-we-serve|-served)?|service-areas?|cities|near-me)(\/|$)|-near-me(\/|$)/i;
const MAX_LOCS = 50_000;

export function parseSitemap(xml: string): { format: "urlset" | "index" | "invalid"; locs: string[]; lastmods: string[] } {
  const head = xml.slice(0, 5000);
  const format = /<sitemapindex[\s>]/i.test(head) ? "index" : /<urlset[\s>]/i.test(head) ? "urlset" : "invalid";
  const locs: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/gi)) {
    locs.push(m[1].replace(/&amp;/g, "&"));
    if (locs.length >= MAX_LOCS) break;
  }
  const lastmods = [...xml.matchAll(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/gi)].slice(0, MAX_LOCS).map((m) => m[1]);
  return { format, locs, lastmods };
}

function bodyText(body: Buffer, text: () => string): string {
  if (body[0] === 0x1f && body[1] === 0x8b) {
    try {
      return gunzipSync(body, { maxOutputLength: 20_000_000 }).toString("utf8");
    } catch {
      return "";
    }
  }
  return text();
}

const looksHtml = (s: string) => /^\s*(<!doctype html|<html|<head|<body)/i.test(s);

// Links whose plain GET could change state are never requested, even by HEAD.
const UNSAFE_LINK = /[?&](add-to-cart|add_to_cart|action|logout|delete|remove)=|\/(logout|log-out|signout|sign-out|cart\/add)(\/|$)/i;
const FILE_LINK = /\.(pdf|zip|jpe?g|png|gif|webp|svg|mp4|mp3|docx?|xlsx?|pptx?)$/i;
export const LINK_SAMPLE = 20;

// This page under any of its addresses: host without www, path without a trailing slash, query.
const selfKey = (u: string) => {
  const x = new URL(u);
  return `${stripWww(x.hostname)}${x.pathname.replace(/\/+$/, "")}${x.search}`;
};

// alsoThisPage: other addresses of this page (the submitted one, its canonical, its og:url), so the
// inner page sampled is never this page again.
export function sampleLinks(links: string[], pageUrl: string, alsoThisPage: string[] = []): string[] {
  const self = new Set([pageUrl, ...alsoThisPage].map(selfKey));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of links) {
    if (out.length >= LINK_SAMPLE) break;
    if (!sameSite(l, pageUrl) || UNSAFE_LINK.test(l)) continue;
    const k = pageKey(l);
    if (self.has(selfKey(l)) || seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}

function otherHostVariant(pageUrl: string): string {
  const u = new URL(pageUrl);
  const host = u.hostname.startsWith("www.") ? u.hostname.slice(4) : `www.${u.hostname}`;
  return `${u.protocol}//${host}/`;
}

async function robotsAndSitemap(ctx: PageContext, ogImage: string | null): Promise<Fact[]> {
  const facts: Fact[] = [];
  const origin = new URL(ctx.finalUrl).origin;
  const robotsUrl = `${origin}/robots.txt`;
  const rb = await ctx.fetcher.get(robotsUrl, { kind: "robots" });
  let listed: string[] = [];
  if (!rb.ok) {
    facts.push(fact("robots.status", null, "robots", "robots.txt response"), fact("robots.fetch_error", rb.error, "robots", "Why robots.txt could not be read", rb.detail));
  } else {
    const text = rb.res.status === 200 ? rb.res.text() : "";
    const found = rb.res.status === 200 && !looksHtml(text);
    facts.push(fact("robots.status", rb.res.status, "robots", "robots.txt response (HTTP status)"), fact("robots.found", found, "robots", "robots.txt file found"));
    if (found) {
      const rf = robotsFacts(text, robotsUrl, ctx.finalUrl, ogImage);
      facts.push(...rf);
      listed = (rf.find((f) => f.id === "robots.sitemaps")?.value as string[]) ?? [];
    }
  }

  const sitemapUrl = listed[0] ?? `${origin}/sitemap.xml`;
  facts.push(fact("sitemap.url", sitemapUrl, "sitemap", "Sitemap address"), fact("sitemap.source", listed[0] ? "robots.txt" : "default location", "sitemap", "How the sitemap was found"));
  const sm = await ctx.fetcher.get(sitemapUrl, { kind: "sitemap" });
  if (!sm.ok) {
    facts.push(fact("sitemap.fetch_error", sm.error, "sitemap", "Why the sitemap could not be read", sm.detail));
    return facts;
  }
  facts.push(fact("sitemap.status", sm.res.status, "sitemap", "Sitemap response (HTTP status)"));
  if (sm.res.status !== 200) {
    facts.push(fact("sitemap.format", "not_found", "sitemap", "Sitemap format"));
    return facts;
  }
  const smText = bodyText(sm.res.body, sm.res.text);
  // A catch-all route that serves the home page at the default /sitemap.xml means there is no sitemap.
  if (!listed[0] && looksHtml(smText)) {
    facts.push(fact("sitemap.format", "not_found", "sitemap", "Sitemap format"));
    return facts;
  }
  let parsed = parseSitemap(smText);
  let truncated = sm.res.truncated;
  facts.push(fact("sitemap.format", parsed.format, "sitemap", "Sitemap format"));
  if (parsed.format === "index") {
    facts.push(fact("sitemap.child_count", parsed.locs.length, "sitemap", "Sitemaps listed in the sitemap index"));
    // One child sitemap only, so the per-run cap stays for other rooms.
    const child = parsed.locs[0] ? await ctx.fetcher.get(parsed.locs[0], { kind: "sitemap" }) : null;
    if (child?.ok && child.res.status === 200) {
      parsed = { ...parseSitemap(bodyText(child.res.body, child.res.text)), format: "index" };
      truncated ||= child.res.truncated;
      facts.push(fact("sitemap.child_url", child.res.url, "sitemap", "Child sitemap read"));
    } else {
      facts.push(fact("sitemap.child_error", child ? (child.ok ? `HTTP ${child.res.status}` : child.error) : "none listed", "sitemap", "Why the child sitemap could not be read"));
      return facts;
    }
  }
  if (parsed.format === "invalid") return facts;
  // Host without www, path without trailing slashes, and query; a tracking query on a listed page still counts.
  const keys = new Set(parsed.locs.map((l) => { try { return selfKey(l); } catch { return l; } }));
  const noQuery = (u: string) => selfKey(u.replace(/[?#].*$/, ""));
  const inSitemap = [ctx.finalUrl, ctx.url].some((u) => keys.has(selfKey(u)) || keys.has(noQuery(u)));
  const locations = parsed.locs.filter((l) => LOCATION_PATH.test(l));
  const latest = parsed.lastmods.filter((d) => !Number.isNaN(Date.parse(d))).sort().at(-1) ?? null;
  facts.push(
    fact("sitemap.url_count", parsed.locs.length, "sitemap", "Pages listed in the sitemap read"),
    fact("sitemap.truncated", truncated || parsed.locs.length >= MAX_LOCS, "sitemap", "Sitemap was cut at the size cap"),
    // An index child may hold only posts, so absence there is unknown, not false.
    fact("sitemap.includes_page", inSitemap ? true : parsed.format === "urlset" ? false : null, "derived", "Audited page is listed in the sitemap"),
    fact("sitemap.latest_lastmod", latest, "sitemap", "Most recent lastmod date in the sitemap"),
    fact("sitemap.location_urls", locations.length, "sitemap", "Location or service-area pages in the sitemap", locations.slice(0, 3).join(" ")),
  );
  return facts;
}

async function linkSample(ctx: PageContext, alsoThisPage: string[]): Promise<Fact[]> {
  const sample = sampleLinks(ctx.resources.links, ctx.finalUrl, alsoThisPage);
  // The inner page compared with this one: never a home-page address (/home, /index.html, /en/),
  // which is most often this page again.
  const child = sample.find((l) => !FILE_LINK.test(new URL(l).pathname) && !homeLike(l));
  const [results, childRes] = await Promise.all([
    Promise.all(sample.map((l) => ctx.fetcher.get(l, { kind: "page", method: "HEAD" }).then((r) => [l, r] as const))),
    child ? ctx.fetcher.get(child, { kind: "page" }) : Promise.resolve(null),
  ]);
  const broken: string[] = [];
  let redirected = 0;
  let unverified = 0;
  let capped = false;
  for (const [l, r] of results) {
    if (!r.ok) {
      unverified++;
      capped ||= r.error === "cap_reached";
    } else if (r.res.status === 404 || r.res.status === 410) broken.push(`${r.res.status} ${l}`);
    else if (r.res.status >= 400) unverified++; // 403/405/5xx to HEAD often differ from GET; never call them broken.
    else if (r.res.redirects.length) redirected++;
  }
  const facts = [
    fact("seo.links_sampled", sample.length, "linked-page", "Internal links checked (sample)"),
    fact("seo.links_broken", broken.slice(0, 10), "linked-page", "Broken internal links (404 or 410)", broken[0]),
    fact("seo.links_redirected", redirected, "linked-page", "Sampled links that redirect"),
    fact("seo.links_unverified", unverified, "linked-page", "Sampled links that could not be verified"),
    fact("seo.links_cap_reached", capped, "linked-page", "The per-run fetch limit cut the link sample short"),
  ];
  // A link that redirected back to this page is not an inner page: no comparison.
  const backHere = childRes?.ok && [ctx.finalUrl, ...alsoThisPage].some((u) => selfKey(u) === selfKey(childRes.res.url));
  if (childRes?.ok && !backHere && childRes.res.status === 200 && /html/i.test(childRes.res.headers["content-type"] ?? "html")) {
    const $c = load(childRes.res.text());
    const t = clean($c("title").filter((_, el) => $c(el).parents("svg").length === 0).first().text());
    const canon = $c('link[rel="canonical"]').first();
    const c = abs(canon.attr("href"), childRes.res.url);
    const d = clean($c("meta[name]").filter((_, el) => ($c(el).attr("name") ?? "").trim().toLowerCase() === "description").first().attr("content"));
    facts.push(
      fact(
        "seo.child_page",
        { url: childRes.res.url, title: t || null, description: d || null, canonical: c, canonical_status: c ? canonicalStatus(c, childRes.res.url) : "missing" },
        "linked-page",
        "One inner page: its title, description and canonical",
        canon.length ? $c.html(canon) : t,
      ),
    );
  }
  return facts;
}

async function hostVariant(ctx: PageContext): Promise<Fact[]> {
  const facts: Fact[] = [];
  if (ctx.redirects.length) {
    facts.push(fact("seo.redirect_chain", [...ctx.redirects.map((h) => `${h.status} ${h.url}`), `200 ${ctx.finalUrl}`], "headers", "Redirects before the page loaded"));
  }
  const other = otherHostVariant(ctx.finalUrl);
  const r = await ctx.fetcher.get(other, { kind: "page", method: "HEAD" });
  const outcome = !r.ok
    ? r.error === "dns" ? "no_answer" : "error"
    : r.res.status >= 300 ? "error" // a redirect safeFetch could not follow, or an error page
    : new URL(r.res.url).hostname === new URL(ctx.finalUrl).hostname ? "redirects"
    : new URL(r.res.url).hostname === new URL(other).hostname ? "duplicate"
    : "error";
  facts.push(
    fact("seo.host_variant", { url: other, outcome, status: r.ok ? r.res.status : null, final_url: r.ok ? r.res.url : null }, "linked-page", "The other www/apex address", r.ok ? `${other} answered ${r.res.status}${r.res.url !== other ? `, ended at ${r.res.url}` : ""}` : null),
  );
  return facts;
}

function psiFacts(psi: PsiResult, html: Fact[]): Fact[] {
  if (!psi.ok) return [fact("seo.psi_status", psi.reason, "psi", "Lighthouse (PageSpeed Insights) status", psi.detail)];
  const seo = psi.categories.seo;
  const failed = (seo?.auditRefs ?? [])
    .filter((ref) => ref.weight > 0)
    .map((ref) => psi.audits[ref.id])
    .filter((a) => a && a.score !== null && a.score < 1);
  const passes = (id: string) => psi.audits[id]?.score === 1;
  const val = (id: string) => html.find((f) => f.id === id)?.value;
  // Lighthouse sees the rendered page; a tag it finds that the server HTML lacks arrives by JavaScript.
  const clientOnly = [
    !val("seo.title") && passes("document-title") ? "title" : null,
    !val("seo.meta_description") && passes("meta-description") ? "meta description" : null,
  ].filter((x): x is string => !!x);
  return [
    fact("seo.psi_status", "ok", "psi", "Lighthouse (PageSpeed Insights) status"),
    fact("seo.lighthouse_seo_score", seo?.score ?? null, "psi", "Google Lighthouse SEO score (mobile, unmodified)"),
    fact("seo.lighthouse_failed", failed.map((a) => a.title).slice(0, 10), "psi", "Lighthouse SEO audits that did not pass"),
    fact("seo.client_rendered_tags", clientOnly, "derived", "Tags that appear only after JavaScript runs"),
    headingOrderFact(psi.audits["heading-order"]),
  ];
}

// Google's heading-order check runs on the finished page, after scripts have added their headings.
function headingOrderFact(a: PsiAudit | undefined): Fact {
  const score = typeof a?.score === "number" ? a.score : null;
  const value = score === null ? "not_applicable" : score < 1 ? "fail" : "pass";
  const snippet = value === "fail" ? Object.entries(a?.items?.[0] ?? {}).find(([k, v]) => /snippet$/.test(k) && typeof v === "string")?.[1] : null;
  return fact("seo.rendered_heading_order", value, "psi", "Heading order on the finished page (Google Lighthouse)", typeof snippet === "string" ? snippet : null);
}

export async function collectSearchability(ctx: PageContext): Promise<Fact[]> {
  const html = htmlFacts(ctx.html, ctx.finalUrl, ctx.headers, ctx.resources.scripts);
  const val = (id: string) => html.find((f) => f.id === id)?.value;
  const ogImage = (val("seo.og_image") as string | null) ?? null;
  const canonical = val("seo.canonical");
  const ogUrl = abs((val("seo.open_graph") as { url?: string | null } | undefined)?.url ?? undefined, ctx.finalUrl);
  const alsoThisPage = [ctx.url, ...(typeof canonical === "string" && canonical !== "invalid" ? [canonical] : []), ...(ogUrl ? [ogUrl] : [])];
  const [site, links, variant, psi] = await Promise.all([robotsAndSitemap(ctx, ogImage), linkSample(ctx, alsoThisPage), hostVariant(ctx), ctx.psi]);
  if (ctx.htmlTruncated) html.push(fact("seo.html_truncated", true, "html", "The page HTML was cut at 3 MB before parsing"));
  // The largest image Google's browser showed is missing from the HTML, and a line reads as an empty list.
  const imageInHtml = mainImageInHtml(ctx.html, psi.ok ? lcpSnippet(psi) : null);
  const emptyLine = imageInHtml === false ? emptyStateLine(pageText(load(ctx.html))) : null;
  html.push(fact("seo.partial_html", imageInHtml === null ? null : !imageInHtml && emptyLine !== null, "derived", "The server HTML is filled in by scripts after it loads", emptyLine));
  return [...html, ...site, ...links, ...variant, ...psiFacts(psi, html)];
}

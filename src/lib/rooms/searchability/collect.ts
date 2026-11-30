// Searchability collect step (PLAN step 2): the cheerio checks Lighthouse skips, robots.txt via
// robots-parser, the sitemaps it names (up to the sitemap fetch cap) with a five-page sample, a
// bounded HEAD sample of internal links, one child page, the apex/www variant, the canonical's
// target, llms.txt, and the Lighthouse SEO score as one line. Code only, never the LLM.
// Thresholds and traps: claude-seo quality gates and seo-geo crawler rules (MIT), seo-audit
// on-page list, competitive-website-audit false-positive traps (see PLAN "Step 2 (SEO)").

import { load } from "cheerio";
import robotsParser from "robots-parser";
import { gunzipSync } from "node:zlib";
import type { Fact, FactSource, FactValue, FetchOutcome, PageContext, PsiAudit, PsiResult } from "@/lib/contracts";
import { blankAlt } from "@/lib/collect/alt";
import { extractResources } from "@/lib/collect/page";
import { renderedFact, serverText } from "@/lib/collect/render";
import { pageH1s } from "@/lib/collect/headline";
import { sameSite } from "@/lib/guard";
import { emptyStateIn, mainImageInHtml } from "../content/signals";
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

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v);
const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
const typesOf = (n: Node) =>
  (Array.isArray(n["@type"]) ? n["@type"] : [n["@type"]]).filter((t): t is string => typeof t === "string").map((t) => t.replace(/^https?:\/\/schema\.org\//i, "").trim());
const textOf = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

// Top-level JSON-LD entities, as jsonLdTypes walks them: the block, array members and @graph members.
function jsonLdNodes(node: unknown, out: Node[]): void {
  if (Array.isArray(node)) return node.forEach((n) => jsonLdNodes(n, out));
  if (!isNode(node)) return;
  if (node["@type"]) out.push(node);
  if (node["@graph"]) jsonLdNodes(node["@graph"], out);
}

// Every string value in a parsed block, nested ones included.
function jsonStrings(node: unknown, out: string[], depth = 0): void {
  if (typeof node === "string") out.push(node);
  else if (node && typeof node === "object" && depth < 20) for (const v of Object.values(node)) jsonStrings(v, out, depth + 1);
}

// Template values left in JSON-LD (claude-seo hooks/validate-schema.py placeholder list, MIT). REPLACE_ stays case-sensitive, as there.
// A bracketed "[Your ...]" must close and not open a markdown link, so "[Your first visit](/visit)" and "[yourself]" pass.
const SCHEMA_PLACEHOLDERS = [/\[(?:business name|city|state|phone|address|url|email)\]|\[(?:your|insert)\b[^\]]{0,40}\](?!\()/i, /\bREPLACE(?:_[A-Z]+)+\b/];
// Types Google no longer shows a rich result for (claude-seo hooks/validate-schema.py, MIT). FAQPage is left out on purpose.
const DEPRECATED_SCHEMA = new Set(["HowTo", "SpecialAnnouncement", "CourseInfo", "EstimatedSalary", "LearningVideo", "ClaimReview", "VehicleListing"]);
// LocalBusiness and the subtypes Google supports (claude-seo skills/seo/references/local-schema-types.md, MIT), lower case.
// shortcut: a hand list, not the schema.org tree; an unlisted subtype is not judged, which only keeps the checks quiet.
const LOCAL_TYPES = new Set(
  ("localbusiness restaurant cafeorcoffeeshop barorpub bakery fastfoodrestaurant icecreamshop foodestablishment medicalclinic hospital dentist " +
    "physician optician pharmacy medicalbusiness legalservice attorney plumber electrician hvacbusiness roofingcontractor generalcontractor " +
    "housepainter locksmith movingcompany homeandconstructionbusiness realestateagent autodealer autorepair autopartsstore animalshelter " +
    "beautysalon hairsalon nailsalon healthandbeautybusiness childcare dayspa drycleaningorlaundry emergencyservice employmentagency " +
    "entertainmentbusiness financialservice accountingservice professionalservice firestation furniturestore gasstation golfcourse " +
    "governmentoffice healthclub hotel insuranceagency library lodgingbusiness nightclub petstore policestation postoffice recyclingcenter " +
    "shoppingcenter skiresort sportsactivitylocation store touristinformationcenter travelagency veterinarycare").split(" "),
);
const ORG_TYPES = new Set(["Organization", "Corporation", "NGO", "EducationalOrganization", "GovernmentOrganization", "MedicalOrganization", "NewsMediaOrganization", "OnlineBusiness", "OnlineStore"]);
const isLocal = (n: Node) => typesOf(n).some((t) => LOCAL_TYPES.has(t.toLowerCase()));

// Properties Google requires or recommends for the result of each type checked (claude-seo seo-local and schema_ecommerce_validate.py, MIT).
// Only Organization, LocalBusiness (and subtypes) and Product nodes are judged.
function missingProps(n: Node): string[] {
  const types = typesOf(n);
  const local = isLocal(n);
  const org = types.includes("Organization");
  const product = types.includes("Product");
  const filled = (k: string) => n[k] != null && n[k] !== "" && !(Array.isArray(n[k]) && !(n[k] as unknown[]).length);
  const miss: string[] = [];
  if ((local || org || product) && !filled("name")) miss.push("name");
  if (org) miss.push(...["url", "logo"].filter((k) => !filled(k)));
  if (local) {
    const addr = one(n.address);
    if (!isNode(addr) || (addr["@type"] && !typesOf(addr).includes("PostalAddress"))) miss.push(addr ? "address as a PostalAddress" : "address");
    if (!filled("telephone")) miss.push("telephone");
    const geo = one(n.geo);
    const places = (v: unknown) => /^\d*/.exec(textOf(v).split(".")[1] ?? "")![0].length;
    if (isNode(geo) && (places(geo.latitude) < 5 || places(geo.longitude) < 5)) miss.push("geo with 5 decimal places");
  }
  if (product) {
    if (!filled("image")) miss.push("image");
    if (!filled("offers")) miss.push("offers");
    // An AggregateOffer (a price range) is left alone: Google's product snippets accept it.
    const offers = (Array.isArray(n.offers) ? n.offers : [n.offers]).filter((o): o is Node => isNode(o) && !typesOf(o).includes("AggregateOffer"));
    for (const o of offers) {
      const spec = one(o.priceSpecification);
      const price = textOf(o.price ?? (isNode(spec) ? spec.price : undefined));
      const currency = textOf(o.priceCurrency ?? (isNode(spec) ? spec.priceCurrency : undefined));
      if (!/^\d+(\.\d+)?$/.test(price) || !(Number(price) > 0)) miss.push("offers price as a number above 0");
      if (!/^[A-Z]{3}$/.test(currency)) miss.push("offers priceCurrency as a 3-letter code such as GBP");
      if (!/^https?:\/\/schema\.org\/[A-Za-z]+$/.test(textOf(o.availability))) miss.push("offers availability as a schema.org address");
    }
  }
  return [...new Set(miss)];
}

// WHATWG encoding labels for one encoding, so "utf8" and "UTF-8" agree.
const CHARSET_ALIAS: Record<string, string> = { utf8: "utf-8", "unicode-1-1-utf-8": "utf-8", "iso-8859-1": "windows-1252", latin1: "windows-1252", "us-ascii": "windows-1252", ascii: "windows-1252" };
const charsetIn = (s: string | undefined) => {
  const v = (s?.match(/charset\s*=\s*['"]?([^;,'"\s]+)/i)?.[1] ?? "").toLowerCase();
  return v ? CHARSET_ALIAS[v] ?? v : null;
};

// Google Business Messages chat calls to action (claude-seo scripts/gbp_deprecation_lint.py, MIT).
const GBP_CHAT = /\bmessage\s+us\s+(?:on|via|through)\s+google\b|\bchat\s+(?:on|via|with)\s+google\s+(?:business|maps)\b|\bgoogle\s+business\s+chat\b|\bgoogle[-\s]?business[-\s]?messages?\b/i;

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
  // Snippet controls: the page stays listed, but no text may be quoted from it.
  const snippetOff = (s: string) => /(^|[\s,:])nosnippet\b/i.test(s) || /max-snippet\s*:\s*0(?![\d.])/i.test(s);
  const firstH1 = pageH1s($)[0];
  const wrapper = [$("main").first(), firstH1 ? $(firstH1).parent() : null].map((x) => x?.closest("[data-nosnippet]").first()).find((x) => x?.length);
  add(
    "seo.nosnippet",
    snippetOff(robotsMeta) || snippetOff(xrtForGoogle) || !!wrapper,
    "Page forbids search engines to quote its text (nosnippet, max-snippet:0 or data-nosnippet around the main content)",
    snippetOff(robotsMeta) ? `<meta name="robots" content="${robotsMeta}">` : snippetOff(xrtForGoogle) ? `X-Robots-Tag: ${xrt}` : wrapper ? `<${wrapper.prop("tagName")?.toLowerCase()} data-nosnippet>` : null,
    "derived",
  );

  // A meta refresh that forwards to another address.
  const refresh = $("meta[http-equiv]").filter((_, el) => ($(el).attr("http-equiv") ?? "").trim().toLowerCase() === "refresh").first();
  const refreshTo = /url\s*=/i.test(refresh.attr("content") ?? "") ? clean(refresh.attr("content")) : null;
  add("seo.meta_refresh", refreshTo, "Meta refresh that forwards to another address", refreshTo ? $.html(refresh) : null);

  // Character encoding named by the page and by the server.
  const charsetTag = $("meta[charset]").first();
  const ctTag = $("meta[http-equiv]").filter((_, el) => ($(el).attr("http-equiv") ?? "").trim().toLowerCase() === "content-type").first();
  const metaCharset = charsetTag.length ? charsetIn(`charset=${charsetTag.attr("charset")}`) : charsetIn(ctTag.attr("content"));
  add("seo.charset_meta", metaCharset, "Character encoding named in the page", charsetTag.length ? $.html(charsetTag) : ctTag.length ? $.html(ctTag) : null);
  add("seo.charset_header", charsetIn(headers["content-type"]), "Character encoding named in the Content-Type header", headers["content-type"] ? `Content-Type: ${headers["content-type"]}` : null, "headers");

  // Head tags that should appear once (claude-seo page_checks.py duplicate-meta-tags, MIT).
  const ogCount = (k: string) => $("meta[property], meta[name]").filter((_, el) => ($(el).attr("property") ?? $(el).attr("name") ?? "").trim().toLowerCase() === k).length;
  const dupes = [
    ...["description", "robots", "viewport"].map((k) => [`meta ${k}`, metaNamed(k).length] as const),
    // og:image is left out: Open Graph allows several images.
    ...["og:title", "og:description", "og:url"].map((k) => [k, ogCount(k)] as const),
  ].filter(([, n]) => n > 1).map(([k, n]) => `${k} x${n}`);
  add("seo.duplicate_head_tags", dupes, "Head tags that appear more than once", dupes.join(", "));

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
  const nodes: Node[] = [];
  const strings: string[] = [];
  for (const el of blocks) {
    const raw = $(el).text().replace(/^\s*(<!--|\/\/\s*<!\[CDATA\[)|(-->|\/\/\s*\]\]>)\s*$/g, "").trim();
    try {
      const parsed: unknown = JSON.parse(raw || "{}");
      if (parsed && typeof parsed === "object" && !Object.keys(parsed).length) continue; // empty {} or [] says nothing and harms nothing
      if (!jsonLdTypes(parsed, types)) untyped++;
      jsonLdNodes(parsed, nodes);
      jsonStrings(parsed, strings);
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
  const placeholders = [...new Set(strings.filter((s) => SCHEMA_PLACEHOLDERS.some((re) => re.test(s))))].map((s) => s.slice(0, 120));
  add("seo.jsonld_placeholders", placeholders.slice(0, 5), "Template placeholders left in the structured data", placeholders[0]);
  const incomplete = nodes.flatMap((n) => {
    const miss = missingProps(n);
    return miss.length ? [`${typesOf(n)[0]}: ${miss.join(", ")}`] : [];
  });
  add("seo.jsonld_incomplete", incomplete.slice(0, 5), "Structured data entities missing properties Google recommends", incomplete[0]);
  add("seo.jsonld_deprecated_types", [...types].filter((t) => DEPRECATED_SCHEMA.has(t)), "Structured data types Google no longer shows a rich result for");
  const orgs = nodes.filter((n) => isLocal(n) || typesOf(n).some((t) => ORG_TYPES.has(t)));
  const sameAs = [...new Set(orgs.flatMap((n) => (Array.isArray(n.sameAs) ? n.sameAs : [n.sameAs]).map(textOf).filter(Boolean)))];
  add("seo.same_as_count", orgs.length ? sameAs.length : null, "Profile links (sameAs) on the business's structured data", sameAs.slice(0, 3).join(" "));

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
  const { text, words, appShell } = serverText($); // the renderer runs exactly when appShell holds
  add("seo.word_count", words, "Words of text in the server HTML", null, "derived");
  add("seo.text_excerpt", text.slice(0, 1200), "Opening text of the page (server HTML)");
  add("seo.app_shell", appShell, "Page is an empty JavaScript app shell before scripts run", null, "derived");

  // Tap-to-call links, and whether the business's structured-data phone and postcode are on the page (claude-seo seo-local, MIT).
  const tels = $("a[href]").filter((_, el) => /^\s*tel:/i.test($(el).attr("href") ?? ""));
  add("seo.tel_links", tels.length, "Tap-to-call (tel:) links", tels.length ? $.html(tels.first()).slice(0, 300) : null);
  const local = nodes.filter(isLocal);
  const phone = local.map((n) => textOf(one(n.telephone))).find(Boolean) ?? "";
  // Digits only, compared on the last 8 so "+44 20 7946 0958" matches "020 7946 0958" with any separator (an en dash included): all non-digits are dropped from the page text too.
  const phoneKey = phone.replace(/\D/g, "").slice(-8);
  const pageDigits = [...tels.toArray().map((el) => $(el).attr("href") ?? ""), text].map((s) => s.replace(/\D/g, ""));
  add("seo.schema_phone_on_page", phoneKey.length >= 7 ? pageDigits.some((d) => d.includes(phoneKey)) : null, "The structured-data phone number appears on the page", phone, "derived");
  const postcode = local.map((n) => one(n.address)).map((a) => (isNode(a) ? textOf(a.postalCode) : "")).find(Boolean) ?? "";
  const squash = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  // A US ZIP+4 (90210-1234) also counts as shown by its five-digit ZIP.
  add("seo.schema_postcode_on_page", postcode ? [postcode, postcode.replace(/^(\d{5})-\d{4}$/, "$1")].some((p) => squash(text).includes(squash(p))) : null, "The structured-data postcode appears on the page", postcode, "derived");

  // Google services shut down in 2024: business.site websites and Business Messages chat (claude-seo gbp_deprecation_lint.py, MIT).
  const hostOf = (h: string) => {
    try {
      return new URL(h, base).hostname;
    } catch {
      return "";
    }
  };
  const deadGoogle = [
    ...$("a[href]").toArray().map((el) => $(el).attr("href") ?? "").filter((h) => /\.business\.site$/i.test(hostOf(h))),
    ...$("[src], [href]").toArray().map((el) => $(el).attr("src") ?? $(el).attr("href") ?? "").filter((u) => /businessmessages\.google\.com/i.test(u)),
    ...$("a, button").toArray().map((el) => clean($(el).text())).filter((t) => GBP_CHAT.test(t)),
  ].map((s) => s.slice(0, 120));
  add("seo.dead_google_links", [...new Set(deadGoogle)].slice(0, 5), "Links to Google services that shut down in 2024 (business.site, Business Messages)", deadGoogle[0]);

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

// On an empty app shell these checks of the page body read the rendered page, as Google does after rendering.
const BODY_FACTS = new Set([
  "seo.h1_count", "seo.h1_texts", "seo.h1_empty_count", "seo.heading_count", "seo.heading_skips",
  "seo.image_count", "seo.images_missing_alt", "seo.images_poor_alt", "seo.images_described", "seo.images_empty_alt", "seo.images_all_empty_alt",
  "seo.jsonld_blocks", "seo.jsonld_invalid", "seo.jsonld_untyped", "seo.jsonld_types", "seo.microdata_types", "seo.jsonld_placeholders",
  "seo.jsonld_incomplete", "seo.jsonld_deprecated_types", "seo.same_as_count",
  "seo.internal_link_count", "seo.external_link_count", "seo.vague_link_count", "seo.vague_link_texts", "seo.word_count", "seo.text_excerpt",
  "seo.tel_links", "seo.schema_phone_on_page", "seo.schema_postcode_on_page", "seo.dead_google_links", "seo.analytics_tags",
]);

// Head tag groups as seo.client_rendered_tags and seo.js_added_tags name them. Head tags stay the server's: AI crawlers and link previews read only that.
// Not here: a robots meta tag JavaScript adds is not a tag to move (a noindex is reported as one, below), and a
// charset tag JavaScript adds does nothing (the browser decoded the page before any script ran).
export const TAG = {
  title: "title",
  description: "meta description",
  canonical: "canonical tag",
  share: "share preview tags",
  hreflang: "hreflang language tags",
  viewport: "viewport tag",
  lang: "page language",
};
const HEAD_GROUPS: [string, string[]][] = [
  [TAG.title, ["seo.title"]],
  [TAG.description, ["seo.meta_description"]],
  [TAG.canonical, ["seo.canonical"]],
  [TAG.hreflang, ["seo.hreflang"]],
  [TAG.viewport, ["seo.viewport"]],
  [TAG.lang, ["seo.html_lang"]],
];
const filled = (v: FactValue | undefined): boolean => (Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.values(v).some(Boolean) : !!v);
const shareTags = (m: Map<string, Fact>): Record<string, FactValue | undefined> => {
  const og = (m.get("seo.open_graph")?.value ?? {}) as Record<string, FactValue>;
  return { "og:title": og.title, "og:description": og.description, "og:image": og.image, "twitter:card": m.get("seo.twitter_card")?.value };
};

// Body facts from the rendered page, head facts from the server HTML, the head tag groups and the
// share tags only the rendered page has. A noindex or nofollow the rendered page adds is Google's
// rule after rendering, so the robots facts come from the rendered page then.
function withRendered(server: Fact[], rendered: Fact[]): { facts: Fact[]; added: string[]; share: string[] } {
  const s = new Map(server.map((f) => [f.id, f]));
  const r = new Map(rendered.map((f) => [f.id, f]));
  const has = (m: Map<string, Fact>, ids: string[]) => ids.some((id) => filled(m.get(id)?.value));
  const robots = ["seo.noindex", "seo.nofollow"].some((id) => r.get(id)?.value === true && s.get(id)?.value !== true);
  const fromRendered = (id: string) => (BODY_FACTS.has(id) || (robots && ["seo.robots_meta", "seo.noindex", "seo.nofollow"].includes(id))) && r.has(id);
  const [ss, rs] = [shareTags(s), shareTags(r)];
  const share = Object.keys(rs).filter((k) => !ss[k] && rs[k]);
  return {
    facts: server.map((f) => (fromRendered(f.id) ? renderedFact(r.get(f.id)!) : f)),
    added: [...HEAD_GROUPS.filter(([, ids]) => !has(s, ids) && has(r, ids)).map(([name]) => name), ...(share.length ? [TAG.share] : [])],
    share,
  };
}

// RFC 9309 group selection (a named group replaces *, nothing inherits) as robots-parser does it.
// Bot names from claude-seo seo-geo (MIT); the vendors' crawler pages were not re-checked (PLAN).
// The extra training bots are from geo-seo-claude scripts/fetch_page.py (MIT); the user-triggered agents from claude-seo agentic_check.py.
export const AI_TRAINING_BOTS = ["GPTBot", "Google-Extended", "ClaudeBot", "CCBot", "Applebot-Extended", "Bytespider", "Amazonbot", "Meta-ExternalAgent", "cohere-ai"];
export const AI_SEARCH_BOTS = ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot"];
export const AI_USER_BOTS = ["ChatGPT-User", "Claude-User", "Perplexity-User"];

export function robotsFacts(text: string, robotsUrl: string, pageUrl: string, ogImage: string | null): Fact[] {
  const r = robotsParser(robotsUrl, text);
  const origin = new URL(robotsUrl).origin;
  const root = `${origin}/`;
  const page = new URL(pageUrl);
  const pageOnHost = `${origin}${page.pathname}${page.search}`;
  const blocked = (url: string, ua: string) => r.isDisallowed(url, ua) === true;
  const ogOnHost = ogImage && new URL(ogImage).origin === origin ? ogImage : null;
  const lines = text.split(/\r\n|\r|\n/);
  const line = (url: string, ua: string) => {
    const n = r.getMatchingLineNumber(url, ua);
    return n > 0 ? clean(lines[n - 1]) : null;
  };
  // Apple's Applebot page: with no Applebot group, Applebot follows the Googlebot group.
  const group = (ua: string) => new RegExp(`^\\s*user-agent\\s*:\\s*${ua}\\s*(#.*)?$`, "im").test(text);
  const apple = !group("applebot") && group("googlebot") ? "Googlebot" : "Applebot";
  // Cloudflare's managed robots.txt (a dashboard setting) sits between its BEGIN and END comments (geo-seo-claude fetch_page.py, MIT).
  const begin = lines.findIndex((l) => /#\s*BEGIN Cloudflare Managed content/i.test(l));
  const end = begin < 0 ? -1 : lines.findIndex((l, i) => i > begin && /#\s*END Cloudflare Managed content/i.test(l));
  const managed = (ua: string) => {
    const n = r.getMatchingLineNumber(root, ua) - 1;
    return blocked(root, ua) && n > begin && (end < 0 || n < end);
  };
  return [
    fact("robots.page_blocked", blocked(pageOnHost, "Googlebot"), "derived", "robots.txt blocks Google from this page", blocked(pageOnHost, "Googlebot") ? line(pageOnHost, "Googlebot") : null),
    fact("robots.page_blocked_bing", blocked(pageOnHost, "Bingbot"), "derived", "robots.txt blocks Bing from this page", blocked(pageOnHost, "Bingbot") ? line(pageOnHost, "Bingbot") : null),
    fact("robots.page_blocked_apple", blocked(pageOnHost, apple), "derived", "robots.txt blocks Applebot (Siri and Spotlight) from this page", blocked(pageOnHost, apple) ? line(pageOnHost, apple) : null),
    fact("robots.blocks_all", blocked(root, "*"), "derived", "robots.txt blocks every crawler from the whole site"),
    fact("robots.ai_training_blocked", AI_TRAINING_BOTS.filter((b) => blocked(root, b)), "derived", "AI training crawlers blocked"),
    fact("robots.ai_search_blocked", AI_SEARCH_BOTS.filter((b) => blocked(root, b)), "derived", "AI search crawlers blocked", AI_SEARCH_BOTS.map((b) => (blocked(root, b) ? line(root, b) : null)).find(Boolean)),
    fact("robots.ai_user_blocked", AI_USER_BOTS.filter((b) => blocked(root, b)), "derived", "AI assistants that fetch pages for a person, blocked", AI_USER_BOTS.map((b) => (blocked(root, b) ? line(root, b) : null)).find(Boolean)),
    fact(
      "robots.cloudflare_managed",
      begin < 0 ? null : [...AI_TRAINING_BOTS, ...AI_SEARCH_BOTS].filter(managed),
      "robots",
      "AI crawlers blocked by Cloudflare's managed robots.txt section",
      begin < 0 ? null : clean(lines[begin]),
    ),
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

// 401, 403 and 429 say "not for you" (often a bot wall), and a 5xx is often passing (rate limits after the
// audit's burst, maintenance): not "gone", so such an address stays unverified, as in the link sample.
const ACCESS_REFUSED = new Set([401, 403, 429]);
const notAnAnswer = (status: number) => ACCESS_REFUSED.has(status) || status >= 500;
const SITEMAP_SAMPLE = 5;

// HEAD first, like the link sample; an error other than 404 or 410 is asked again with GET, as many servers answer HEAD differently.
async function probe(ctx: PageContext, url: string): Promise<FetchOutcome> {
  const head = await ctx.fetcher.get(url, { kind: "page", method: "HEAD" });
  if (!head.ok || head.res.status < 400 || head.res.status === 404 || head.res.status === 410) return head;
  return ctx.fetcher.get(url, { kind: "page" });
}

// Up to five listed pages on this site, checked like the link sample, and listed addresses on another
// host or on http on an https site (claude-seo seo-sitemap and sitemap_discovery.py, MIT).
async function sitemapSample(ctx: PageContext, locs: string[], alsoThisPage: string[]): Promise<Fact[]> {
  const page = new URL(ctx.finalUrl);
  const mismatched: string[] = [];
  const own: string[] = [];
  for (const l of locs) {
    try {
      const u = new URL(l);
      // The www or apex twin is the same site: host_duplicate and the canonical checks own that split.
      (stripWww(u.hostname) !== stripWww(page.hostname) || (page.protocol === "https:" && u.protocol === "http:") ? mismatched : own).push(l);
    } catch {
      /* not an address: parseSitemap keeps whatever <loc> held */
    }
  }
  const sample = sampleLinks(own, ctx.finalUrl, alsoThisPage).slice(0, SITEMAP_SAMPLE);
  const results = await Promise.all(sample.map(async (l) => [l, await probe(ctx, l)] as const));
  const dead: string[] = [];
  const moved: string[] = [];
  let unverified = 0;
  for (const [l, r] of results) {
    if (!r.ok || notAnAnswer(r.res.status)) unverified++;
    else if (r.res.status >= 400) dead.push(`${r.res.status} ${l}`);
    else if (r.res.redirects.length || r.res.status >= 300) moved.push(`${l} redirects to ${r.res.url}`);
  }
  return [
    fact("sitemap.mismatched_locs", mismatched.length, "sitemap", "Sitemap addresses on another host, or on http on an https site", mismatched[0]),
    fact("sitemap.sampled", sample.length, "linked-page", "Sitemap pages checked (sample)"),
    fact("sitemap.dead_urls", dead, "linked-page", "Sampled sitemap pages that answer with an error", dead[0]),
    fact("sitemap.redirected_urls", moved, "linked-page", "Sampled sitemap pages that redirect", moved[0]),
    fact("sitemap.sample_unverified", unverified, "linked-page", "Sampled sitemap pages that could not be verified"),
  ];
}

// The canonical names another address: where it leads (claude-seo page_checks.py canonical probe, MIT).
async function canonicalTarget(ctx: PageContext, canonical: FactValue | undefined, status: FactValue | undefined): Promise<Fact[]> {
  if (typeof canonical !== "string" || (status !== "other_page" && status !== "variant")) return [];
  const r = await probe(ctx, canonical);
  if (!r.ok || notAnAnswer(r.res.status)) return [];
  const redirected = r.res.redirects.length > 0 || (r.res.status >= 300 && r.res.status < 400);
  const backHere = redirected && [ctx.finalUrl, ctx.url].some((u) => selfKey(u) === selfKey(r.res.url));
  return [
    fact(
      "seo.canonical_target",
      { status: r.res.status, final_url: r.res.url, redirected, back_to_page: backHere },
      "linked-page",
      "Where the canonical address leads",
      `${canonical} answered ${r.res.status}${r.res.url !== canonical ? `, ended at ${r.res.url}` : ""}`,
    ),
  ];
}

// llms.txt, reported only: no search engine is shown to rely on it. Format rules: geo-seo-claude llmstxt_generator.py (MIT).
async function llmsTxt(ctx: PageContext): Promise<Fact[]> {
  const r = await ctx.fetcher.get(`${new URL(ctx.finalUrl).origin}/llms.txt`, { kind: "llms_txt" });
  if (!r.ok) return [fact("seo.llms_txt_status", null, "linked-page", "llms.txt response (HTTP status)", r.detail)];
  const facts = [fact("seo.llms_txt_status", r.res.status, "linked-page", "llms.txt response (HTTP status)")];
  if (r.res.status !== 200) return facts;
  const text = r.res.text();
  const html = /html/i.test(r.res.headers["content-type"] ?? "") || /<html/i.test(text);
  facts.push(fact("seo.llms_txt_html", html, "linked-page", "llms.txt answers with a web page"));
  if (html) return facts;
  const lines = text.split(/\r\n|\r|\n/);
  const missing = [
    !lines.find((l) => l.trim())?.trimStart().startsWith("# ") && "a title on the first line starting with #",
    !lines.some((l) => l.startsWith("> ")) && "a one-line summary starting with >",
    !lines.some((l) => l.startsWith("## ")) && "at least one section heading starting with ##",
    !/- \[.+\]\(.+\)/.test(text) && "a list of links to your main pages, each written as - [name](address)",
  ].filter((x): x is string => !!x);
  facts.push(fact("seo.llms_txt_missing", missing, "linked-page", "Parts of the llms.txt format that are missing", lines.find((l) => l.trim())));
  return facts;
}

async function robotsAndSitemap(ctx: PageContext, ogImage: string | null, alsoThisPage: string[]): Promise<Fact[]> {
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

  // Every sitemap robots.txt names (else the default address), and the sitemaps an index lists, read in
  // order until the page is found or the sitemap fetch limit stops it; what was not read leaves absence unknown.
  let queue = listed.length ? [...listed] : [`${origin}/sitemap.xml`];
  const queued = new Set(queue);
  const children = new Set<string>();
  facts.push(fact("sitemap.url", queue[0], "sitemap", "Sitemap address"), fact("sitemap.source", listed[0] ? "robots.txt" : "default location", "sitemap", "How the sitemap was found"));
  const locs: string[] = [];
  const lastmods: string[] = [];
  let failure: Extract<FetchOutcome, { ok: false }> | null = null;
  let status: number | null = null;
  let format: string | null = null;
  let childCount: number | null = null;
  let childUrl: string | null = null;
  let childError: string | null = null;
  let read = 0;
  let unread = 0;
  let truncated = false;
  let found = false;
  // Host without www, path without trailing slashes, and query; a tracking query on a listed page still counts.
  const noQuery = (u: string) => selfKey(u.replace(/[?#].*$/, ""));
  for (let i = 0; i < queue.length && !found; i++) {
    const isChild = children.has(queue[i]);
    const sm = await ctx.fetcher.get(queue[i], { kind: "sitemap" });
    if (!sm.ok) {
      failure ??= sm;
      if (isChild) childError ??= sm.error;
      if (sm.error === "cap_reached") {
        unread += queue.length - i;
        break;
      }
      unread++;
      continue;
    }
    status ??= sm.res.status;
    if (sm.res.status !== 200) {
      if (isChild) childError ??= `HTTP ${sm.res.status}`;
      continue;
    }
    const smText = bodyText(sm.res.body, sm.res.text);
    // A catch-all route that serves the home page at the default /sitemap.xml means there is no sitemap.
    if (!listed[0] && looksHtml(smText)) continue;
    const parsed = parseSitemap(smText);
    // The first sitemap that parses sets the format: an RSS feed named first does not hide a valid sitemap after it.
    if (!format || format === "invalid") format = parsed.format;
    truncated ||= sm.res.truncated;
    if (parsed.format === "index") {
      childCount ??= parsed.locs.length;
      const next = parsed.locs.filter((u) => !queued.has(u));
      for (const u of next) {
        queued.add(u);
        children.add(u);
      }
      queue = [...queue.slice(0, i + 1), ...next, ...queue.slice(i + 1)];
      continue;
    }
    if (parsed.format !== "urlset") {
      unread++; // not parsed (RSS, text or a broken file), so it may still list the page
      continue;
    }
    read++;
    if (isChild) childUrl ??= sm.res.url;
    for (const l of parsed.locs) if (locs.length < MAX_LOCS) locs.push(l);
    for (const d of parsed.lastmods) if (lastmods.length < MAX_LOCS) lastmods.push(d);
    truncated ||= parsed.locs.length >= MAX_LOCS;
    const keys = new Set(parsed.locs.map((l) => { try { return selfKey(l); } catch { return l; } }));
    found = [ctx.finalUrl, ctx.url].some((u) => keys.has(selfKey(u)) || keys.has(noQuery(u)));
  }
  if (status === null) {
    facts.push(fact("sitemap.fetch_error", failure?.error ?? null, "sitemap", "Why the sitemap could not be read", failure?.detail));
    return facts;
  }
  facts.push(fact("sitemap.status", status, "sitemap", "Sitemap response (HTTP status)"), fact("sitemap.format", format ?? "not_found", "sitemap", "Sitemap format"));
  if (childCount !== null) facts.push(fact("sitemap.child_count", childCount, "sitemap", "Sitemaps listed in the sitemap index"));
  if (childUrl) facts.push(fact("sitemap.child_url", childUrl, "sitemap", "Child sitemap read"));
  if (childError) facts.push(fact("sitemap.child_error", childError, "sitemap", "Why a child sitemap could not be read"));
  if (unread) facts.push(fact("sitemap.unread", unread, "sitemap", "Sitemaps named that could not be read (fetch limit or error)"));
  if (!read) return facts;
  const locations = locs.filter((l) => LOCATION_PATH.test(l));
  const latest = lastmods.filter((d) => !Number.isNaN(Date.parse(d))).sort().at(-1) ?? null;
  facts.push(
    fact("sitemap.url_count", locs.length, "sitemap", "Pages listed in the sitemaps read"),
    fact("sitemap.sitemaps_read", read, "sitemap", "Sitemaps read"),
    fact("sitemap.truncated", truncated, "sitemap", "Sitemap was cut at the size cap"),
    // A sitemap the limit or an error kept from being read, or one cut at the size cap, may list the page.
    fact("sitemap.includes_page", found ? true : unread || truncated ? null : false, "derived", "Audited page is listed in the sitemap"),
    fact("sitemap.latest_lastmod", latest, "sitemap", "Most recent lastmod date in the sitemap"),
    fact("sitemap.location_urls", locations.length, "sitemap", "Location or service-area pages in the sitemap", locations.slice(0, 3).join(" ")),
    ...(await sitemapSample(ctx, locs, alsoThisPage)),
  );
  return facts;
}

// renderedLinks: an empty app shell's links, read from its rendered page.
async function linkSample(ctx: PageContext, alsoThisPage: string[], renderedLinks: string[] | null): Promise<Fact[]> {
  const sample = sampleLinks(renderedLinks ?? ctx.resources.links, ctx.finalUrl, alsoThisPage);
  if (renderedLinks) ctx.fetcher.discover?.(sample);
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
    // The shell's inner page is the same shell: its title and description repeat what client_rendered reports.
    if (renderedLinks && serverText($c).appShell) return facts;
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
    !val("seo.title") && passes("document-title") ? TAG.title : null,
    !val("seo.meta_description") && passes("meta-description") ? TAG.description : null,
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
  const server = htmlFacts(ctx.html, ctx.finalUrl, ctx.headers, ctx.resources.scripts);
  // Head facts, which these fetches use, are the server's either way.
  const val = (id: string) => server.find((f) => f.id === id)?.value;
  const ogImage = (val("seo.og_image") as string | null) ?? null;
  const canonical = val("seo.canonical");
  const ogUrl = abs((val("seo.open_graph") as { url?: string | null } | undefined)?.url ?? undefined, ctx.finalUrl);
  const alsoThisPage = [ctx.url, ...(typeof canonical === "string" && canonical !== "invalid" ? [canonical] : []), ...(ogUrl ? [ogUrl] : [])];
  // An empty app shell's rendered page, unless the render still shows an empty shell. Awaited only by the link sample, so the other fetches start at once.
  const rendered = (async () => {
    const { renderedHtml } = await (ctx.rendered ?? ctx);
    return renderedHtml !== undefined && !serverText(load(renderedHtml)).appShell ? renderedHtml : null;
  })();
  const [shown, site, links, variant, canon, llms, psi] = await Promise.all([
    rendered,
    robotsAndSitemap(ctx, ogImage, alsoThisPage),
    rendered.then((s) => linkSample(ctx, alsoThisPage, s ? extractResources(s, ctx.finalUrl).links : null)),
    hostVariant(ctx),
    canonicalTarget(ctx, canonical, val("seo.canonical_status")),
    llmsTxt(ctx),
    ctx.psi,
  ]);
  const { facts: html, added, share } = shown ? withRendered(server, htmlFacts(shown, ctx.finalUrl, ctx.headers, ctx.resources.scripts)) : { facts: server, added: [], share: [] };
  if (added.length) html.push(fact("seo.js_added_tags", added, "derived", "Head tags only the rendered page has (added by JavaScript)"));
  if (share.length) html.push(fact("seo.js_added_share", share, "derived", "Share preview tags only the rendered page has (added by JavaScript)"));
  if (ctx.htmlTruncated) html.push(fact("seo.html_truncated", true, "html", "The page HTML was cut at 3 MB before parsing"));
  // Googlebot reads the first 2 MB of an HTML file, measured before compression (claude-seo page_checks.py, MIT); measured as Speed does.
  html.push(fact("seo.html_bytes", Buffer.byteLength(ctx.html), "html", "Size of the page HTML before compression (bytes)"));
  // The largest image Google's browser showed is missing from the HTML, and a line reads as an empty list.
  const imageInHtml = mainImageInHtml(ctx.html, psi.ok ? lcpSnippet(psi) : null);
  const emptyLine = imageInHtml === false ? emptyStateIn(ctx.html) : null;
  html.push(fact("seo.partial_html", imageInHtml === null ? null : !imageInHtml && emptyLine !== null, "derived", "The server HTML is filled in by scripts after it loads", emptyLine));
  return [...html, ...site, ...links, ...variant, ...canon, ...llms, ...psiFacts(psi, html)];
}

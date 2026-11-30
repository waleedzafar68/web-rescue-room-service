// Content signals computed in code before any LLM call (PLAN step 7): main-text extraction,
// readability band, spelling rate, byline, dates, trust links, credential and first-hand terms.

import { load, type CheerioAPI } from "cheerio";
import { flesch } from "flesch";
import { syllable } from "syllable";
import { CHROME, visibleText, wordCount } from "../relevance/terms";
import { blockText, bodyText } from "../scout/text";


// Main text: Defuddle over linkedom (PLAN's first choice), with a strip-tags fallback when it is
// unavailable, throws, or clearly missed most of the page (common on homepages).
const CODE = "pre";
// shortcut: Defuddle is superlinear on crafted markup (5,000 bare images took 10 s, 20,000 took
// 86 s; a realistic 8,000-element page about 0.5 s), so pages with more elements use the
// fallback. Raise the cap if Defuddle can run off the request's thread.
const DEFUDDLE_MAX_ELEMENTS = 3_000;

function moreElementsThan(html: string, max: number): boolean {
  const tag = /<[a-z]/gi;
  for (let n = 0; tag.exec(html); ) if (++n > max) return true;
  return false;
}

export async function extractMain(
  html: string,
  url: string,
): Promise<{ text: string; contentHtml: string; method: "defuddle" | "strip-tags"; pageText: string }> {
  const fallback = visibleText(html, CHROME);
  if (moreElementsThan(html, DEFUDDLE_MAX_ELEMENTS)) return { text: fallback, contentHtml: html, method: "strip-tags", pageText: fallback };
  try {
    const [{ parseHTML }, { Defuddle }] = await Promise.all([import("linkedom"), import("defuddle/node")]);
    const { document } = parseHTML(html);
    const r = await Defuddle(document as unknown as Document, url, {});
    const text = visibleText(r.content ?? "", CODE);
    if (wordCount(text) >= 50 && wordCount(text) >= 0.3 * wordCount(fallback))
      return { text, contentHtml: r.content, method: "defuddle", pageText: fallback };
  } catch {
    // Extraction library missing or failed on this markup: the fallback below still works.
  }
  return { text: fallback, contentHtml: html, method: "strip-tags", pageText: fallback };
}

// Why a nearly empty page looks client-rendered.
export function jsShellSignals(html: string, $: CheerioAPI): string[] {
  const out: string[] = [];
  // [^<>] not [^>]: "<div<div<div..." made every start scan to the end (quadratic).
  if (/<div[^<>]+id=["'](?:root|app|__next|__nuxt|svelte|main-app)["'][^<>]*>\s*<\/div>/i.test(html)) out.push("an empty app container");
  if (/javascript/i.test($("noscript").text())) out.push("a message asking visitors to enable JavaScript");
  if ($("script[src]").length >= 3) out.push(`${$("script[src]").length} script files`);
  return out;
}

const COMMON = /\b(the|and|of|to|in|is|for|you|with|on|that|are|we|your|our)\b/gi;

// Share of the words that are common English words: about a quarter in English prose.
export function englishShare(text: string): number {
  const words = wordCount(text);
  return words ? (text.match(COMMON)?.length ?? 0) / words : 0;
}

export function looksEnglish(lang: string | null, text: string): boolean {
  if (lang && !/^en\b/i.test(lang)) return false;
  return englishShare(text) >= 0.08;
}

// Flesch Reading Ease over real sentences (three words or more); null under 100 words.
export function readability(text: string): { fre: number; avgSentenceWords: number } | null {
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => wordCount(s) >= 3);
  const words = sentences.flatMap((s) => s.match(/[A-Za-z]+(?:['’][A-Za-z]+)?/g) ?? []);
  if (words.length < 100) return null;
  const syllables = words.reduce((n, w) => n + syllable(w), 0);
  const fre = flesch({ sentence: sentences.length, word: words.length, syllable: syllables });
  return { fre: Math.round(fre * 10) / 10, avgSentenceWords: Math.round((words.length / sentences.length) * 10) / 10 };
}

// Bands from claude-seo (MIT): 60 to 70 suits a general audience.
export function readingBand(fre: number): "plain" | "fairly hard" | "hard" | "very hard" {
  return fre >= 60 ? "plain" : fre >= 50 ? "fairly hard" : fre >= 30 ? "hard" : "very hard";
}

type Speller = { correct(word: string): boolean; suggest(word: string): string[] };
let speller: Promise<Speller | null> | undefined;

// nspell + dictionary-en, loaded once per instance; null if either cannot load (the check then
// shows "not measured").
function getSpeller(): Promise<Speller | null> {
  speller ??= (async () => {
    try {
      const [{ default: nspell }, { default: dict }] = await Promise.all([import("nspell"), import("dictionary-en")]);
      return nspell({ aff: Buffer.from(dict.aff), dic: Buffer.from(dict.dic) });
    } catch {
      return null;
    }
  })();
  return speller;
}

// Web words the dictionary lacks; flagging them would be noise, not typos.
const ALLOW = new Set(
  "app apps blog blogs ebook ebooks email emails online offline login logout signup checkout dropdown homepage website websites webinar webinars podcast podcasts cookie cookies newsletter newsletters skincare haircare wellbeing workflow workflows dashboard dashboards onboarding chatbot chatbots smartphone smartphones startup startups ecommerce plugin plugins wifi livestream analytics".split(" "),
);

// British spellings the US dictionary lacks: licence, colour, organise, analyse, centre, catalogue, travelled.
const BRITISH: [RegExp, string][] = [
  [/our(s|ed|ing|ful)?$/, "or$1"],
  [/ence(s)?$/, "ense$1"],
  [/is(e|es|ed|ing|ation|ations)$/, "iz$1"],
  [/ys(e|es|ed|ing)$/, "yz$1"],
  [/tre(s)?$/, "ter$1"],
  [/ogue(s)?$/, "og$1"],
  [/ll(ed|ing|er|ers)$/, "l$1"],
];

// Only all-lowercase alphabetic words of 4 to 20 letters are checked, which leaves out names,
// brands, acronyms, URLs and code. A word counts as a likely typo only when it appears once, is
// not a British spelling, a plural or a compound of two dictionary words, and the dictionary has a
// close suggestion: repeated or suggestion-less words are usually jargon, not typos.
// shortcut: jargon used once (crypto, prebuilt) still slips through; hence "likely", low severity.
export async function spelling(text: string): Promise<{
  status: "checked" | "dictionary_unavailable" | "too_short";
  checked: number;
  rate: number | null;
  words: string[];
  suggestions: Record<string, string>;
}> {
  const tokens = text
    .split(/\s+/)
    .map((t) => t.replace(/^[("'“‘[]+|[)"'”’\].,;:!?]+$/g, ""))
    .filter((t) => /^[a-z]{4,20}$/.test(t))
    .slice(0, 4000);
  if (tokens.length < 100) return { status: "too_short", checked: tokens.length, rate: null, words: [], suggestions: {} };
  const sp = await getSpeller();
  if (!sp) return { status: "dictionary_unavailable", checked: 0, rate: null, words: [], suggestions: {} };
  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  const known = (w: string) => ALLOW.has(w) || sp.correct(w);
  const suggestions: Record<string, string> = {};
  let looked = 0;
  for (const [w, n] of counts) {
    if (n > 1 || known(w) || (w.endsWith("s") && known(w.slice(0, -1)))) continue;
    if (BRITISH.some(([re, to]) => re.test(w) && known(w.replace(re, to)))) continue;
    if ([...Array(Math.max(0, w.length - 5)).keys()].some((i) => known(w.slice(0, i + 3)) && known(w.slice(i + 3)))) continue;
    if (++looked > 25) break;
    const s = sp.suggest(w)[0];
    if (s && s.toLowerCase() !== w) suggestions[w] = s; // "linux" -> "Linux" is capitalisation, not a typo
  }
  const words = Object.keys(suggestions).slice(0, 10);
  return { status: "checked", checked: tokens.length, rate: Math.round((Object.keys(suggestions).length / tokens.length) * 10000) / 10000, words, suggestions };
}

// JSON-LD values for a key anywhere in the page's structured data (handles @graph and arrays).
export function jsonLdValues($: CheerioAPI, key: string): unknown[] {
  const out: unknown[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (key in obj) out.push(obj[key]);
      Object.values(obj).forEach(walk);
    }
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      walk(JSON.parse($(el).text()));
    } catch {
      // Broken JSON-LD is Searchability's finding; here it just yields no signal.
    }
  });
  return out;
}

function nameOf(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (Array.isArray(v)) return v.length ? nameOf(v[0]) : null;
  if (v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string") return nameOf((v as { name: string }).name);
  return null;
}

const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

// "© 2026 Example Ltd" or "Copyright Example Ltd" in the footer names the owner. Visible text only:
// inline scripts after the line would otherwise fill the last 2,000 characters.
export function copyrightOwner($: CheerioAPI): string | null {
  const text = clean(blockText($("footer").toArray()) || bodyText($).slice(-2000));
  const m = text.match(/(?:©|\(c\)|copyright)\s*(?:\d{4}(?:\s*[-–]\s*\d{4})?)?\s*[^.|]{2,60}/i);
  return m ? clean(m[0]).slice(0, 80) : null;
}

// Byline signals adapted from Agentic-SEO-Skill scripts/eeat_signal_checker.py, MIT.
export function byline($: CheerioAPI): { author: string | null; publisher: string | null } {
  const author =
    clean($('meta[name="author" i]').attr("content")) ||
    nameOf(jsonLdValues($, "author")) ||
    nameOf(jsonLdValues($, "reviewedBy")) ||
    clean($('a[rel~="author"]').first().text()) ||
    clean($('[class*="byline" i], [itemprop="author"], [class*="author-name" i], [rel~="author"]').first().text()).slice(0, 80) ||
    null;
  return { author, publisher: nameOf(jsonLdValues($, "publisher")) };
}

// The most specific date the page exposes. Last-Modified close to the fetch time only says the
// server built the page on request, so it is ignored. shortcut: no sitemap lastmod (Searchability
// fetches the sitemap); add it if freshness matters more.
export function pageDate(
  $: CheerioAPI,
  lastModified: string | undefined,
  fetchedAt: string,
): { date: string; source: string; ageDays: number } | null {
  const candidates: [string | undefined, string][] = [
    [nameOf(jsonLdValues($, "dateModified")) ?? undefined, "structured data dateModified"],
    [$('meta[property="article:modified_time"]').attr("content"), "article:modified_time tag"],
    [$('meta[property="og:updated_time"]').attr("content"), "og:updated_time tag"],
    [$('[itemprop="dateModified"]').attr("content") ?? $('[itemprop="dateModified"]').attr("datetime"), "dateModified markup"],
    [nameOf(jsonLdValues($, "datePublished")) ?? undefined, "structured data datePublished"],
    [$('meta[property="article:published_time"]').attr("content"), "article:published_time tag"],
    [$('[itemprop="datePublished"]').attr("content") ?? $('[itemprop="datePublished"]').attr("datetime"), "datePublished markup"],
    [$("time[datetime]").first().attr("datetime"), "a <time> element"],
  ];
  const now = Date.parse(fetchedAt);
  if (lastModified && now - Date.parse(lastModified) > 86_400_000) candidates.push([lastModified, "Last-Modified header"]);
  for (const [raw, source] of candidates) {
    const t = raw ? Date.parse(raw) : NaN;
    if (!Number.isNaN(t) && t <= now + 86_400_000) {
      return { date: new Date(t).toISOString().slice(0, 10), source, ageDays: Math.max(0, Math.floor((now - t) / 86_400_000)) };
    }
  }
  return null;
}

// Trust and policy links (claude-seo trust signals and Agentic-SEO-Skill's link check, MIT).
export const LINK_PATTERNS = {
  // Link text; the address has its own pattern (ABOUT_PATH), so "Tell us about a broken streetlight" is not an About link.
  about: /^about\b|\babout us\b|^(more |learn more |read more )?about (the|our) (company|team|firm|business|council|organisation)\b|who we are|our story/i,
  contact: /contact|get in touch/i,
  privacy: /privacy/i,
  terms: /\bterms\b|conditions|\blegal\b/i,
  team: /\b(?:our )?team\b|\bleadership\b|\bstaff\b|\bour people\b/i,
  editorial: /editorial|corrections|fact.?check|ethics policy|standards/i,
} as const;
const ABOUT_PATH = /\/about(-us|_us)?(\/|$|[.?#])|\/who-we-are|\/our-story/i;

export function trustLinks($: CheerioAPI): Record<keyof typeof LINK_PATTERNS, string | null> {
  const links = $("a[href]")
    .map((_, el) => ({ text: clean($(el).text()), href: $(el).attr("href") ?? "" }))
    .get();
  const out = {} as Record<keyof typeof LINK_PATTERNS, string | null>;
  for (const [k, re] of Object.entries(LINK_PATTERNS) as [keyof typeof LINK_PATTERNS, RegExp][]) {
    const path = k === "about" ? ABOUT_PATH : re;
    const hit = links.find((l) => l.text.length <= 60 && (re.test(l.text) || path.test(l.href.replace(/^https?:\/\/[^/]+/i, ""))));
    out[k] = hit ? hit.text || hit.href : null;
  }
  return out;
}

export function contactDetails($: CheerioAPI): string[] {
  const out: string[] = [];
  if ($('a[href^="tel:"]').length) out.push("phone link");
  if ($('a[href^="mailto:"]').length) out.push("email link");
  if ($("address").toArray().some((el) => clean($(el).text()))) out.push("street address");
  else if (jsonLdValues($, "streetAddress").length || jsonLdValues($, "address").length) out.push("address in structured data");
  return out;
}

// Term lists adapted from Agentic-SEO-Skill scripts/eeat_signal_checker.py, MIT.
const CREDENTIAL = ["phd", "m.d.", "doctor", "professor", "certified", "licensed", "editor", "reviewed by", "fact-checked", "years of experience", "award-winning", "expert", "specialist"];
const FIRST_HAND = ["we tested", "our testing", "hands-on", "first-hand", "firsthand", "case study", "in our experience", "we measured", "we reviewed", "original research", "surveyed"];

function termsFound(text: string, list: string[]): string[] {
  const low = text.toLowerCase();
  return list.filter((t) => new RegExp(`(?<![a-z])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`).test(low));
}
export const credentialTerms = (text: string) => termsFound(text, CREDENTIAL);
export const firstHandTerms = (text: string) => termsFound(text, FIRST_HAND);

const SOCIAL = /(^|\.)(facebook|fb|twitter|x|instagram|linkedin|youtube|youtu|tiktok|pinterest|threads|whatsapp|t)\.(com|me|be|net)$/i;

// Distinct other hosts linked from the main text (citations), social profiles excluded.
export function externalCitations(contentHtml: string, pageUrl: string): number {
  const own = new URL(pageUrl).hostname.replace(/^www\./, "");
  const $ = load(contentHtml);
  $(CHROME).remove();
  const hosts = new Set<string>();
  $("a[href]").each((_, el) => {
    try {
      const h = new URL($(el).attr("href") ?? "", pageUrl).hostname.replace(/^www\./, "");
      if (h && h !== own && !h.endsWith(`.${own}`) && !SOCIAL.test(h)) hosts.add(h);
    } catch {
      // Not a URL.
    }
  });
  return hosts.size;
}

// A letter opening part-way down the page ("Dear Neighbour"), outside quotes, testimonials,
// reviews, samples and templates, and outside links, list items and buttons (where "Dear ..." is
// a title, such as a book's). Lines from bodyText, which keeps each block on its own line, so a
// salutation is never glued to the button before it. It counts only with a letter's shape: prose
// of two sentences and 40 words or more, then a sign-off ("Best wishes,").
const QUOTED =
  "blockquote,q,pre,code,textarea,a,li,button,label,figcaption,summary,option,[class*=testimonial i],[class*=review i],[class*=template i],[class*=sample i],[class*=example i]";
const SALUTATION = /^dear\s+\p{L}[\p{L}'’-]*(?:\s+\p{L}[\p{L}'’-]*){0,2}\s*[,:]?$/iu;
const SIGN_OFF =
  /^(?:yours(?:\s+(?:sincerely|faithfully|truly|ever))?|sincerely|(?:with\s+)?(?:best|kind|warm|warmest)\s+(?:wishes|regards)|(?:kind\s+)?regards|many\s+thanks|thank\s+you|thanks|with\s+(?:love|thanks|gratitude))\s*[,.!]?$/iu;

export function letterOpening(html: string): { text: string; at: number; wordsBefore: number } | null {
  const $ = load(html);
  $(CHROME).remove();
  const full = bodyText($).split("\n");
  // below <body>: a body class such as "page-template-default" must not remove the whole page
  $("body").find(QUOTED).remove();
  const kept = new Set(bodyText($).split("\n"));
  const length = full.join("\n").length;
  const letterShaped = (from: number) => {
    const end = full.findIndex((l, i) => i > from && SIGN_OFF.test(l.trim()));
    if (end < 0 || end - from > 60) return false;
    const prose = full.slice(from + 1, end).join(" ");
    return wordCount(prose) >= 40 && (prose.match(/[.!?](?:\s|$)/g)?.length ?? 0) >= 2;
  };
  let offset = 0;
  let words = 0;
  for (const [i, line] of full.entries()) {
    if (SALUTATION.test(line) && kept.has(line) && offset / length >= 0.15 && words >= 150 && letterShaped(i))
      return { text: line, at: Math.round((offset / length) * 100) / 100, wordsBefore: words };
    offset += line.length + 1;
    words += wordCount(line);
  }
  return null;
}

// Whether the largest element Google's browser showed (an image, by its alt text) is in the server
// HTML. False means scripts added at least that image after the HTML arrived. Null when the element
// is not an image or its alt is too short to match. Lighthouse cuts long values with "…", so a
// prefix of the alt is enough. Alone it is a note; with an empty-list line (emptyStateLine) the
// HTML text is taken as incomplete and not judged.
export const PARTIAL_HTML =
  "The largest image Google's test browser showed is not in the server HTML, and that HTML reads as an empty list in places, so what visitors see was not judged from it.";
export const IMAGE_NOT_IN_HTML = "The largest image Google's test browser showed is not in the server HTML; the page was judged from its HTML text as sent.";

// A short line that reads as a list waiting for scripts to fill it: "0 cabins found", "No results",
// "Loading...". Null when there is none. Each arm needs a list noun, or a bare "Loading" line, so an
// ordinary heading ("Loading speed matters", "No hidden fees found") never matches.
const LIST_NOUN = String.raw`(?:results?|listings?|matches|items?|products?|entries)`;
const EMPTY_LINE = new RegExp(
  String.raw`^(?:0\s+(?:[\p{L}-]+\s+)?(?:${LIST_NOUN}|found)\b|no\s+(?:[\p{L}-]+\s+){0,2}${LIST_NOUN}(?:\s+(?:found|available))?\b|(?:loading|please wait)\s*(?:…|\.{1,3})?$|.*\b(?:showing|found)\s+0\b)`,
  "iu",
);
// Any language: a short line that opens with a count of zero and a word, and holds no other digit. Not a comment or like counter.
const ZERO_COUNT = /^[\s(\[（]*0\s+\p{L}[^\d]*$/u;
const COUNTER_WORD = /\b(comments?|replies|likes|shares|views|votes|reactions|followers)\b/i;
export function emptyStateLine(text: string): string | null {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => wordCount(l) <= 8 && (EMPTY_LINE.test(l) || (ZERO_COUNT.test(l) && !COUNTER_WORD.test(l)))) ?? null
  );
}
// The empty-list line of a page's visible text, leaving out the header, menus and buttons: they hold
// counters ("0 items" in a basket, "0 selected"), not the page's list. Shared so the rooms agree.
export const emptyStateIn = (html: string) => emptyStateLine(visibleText(html, `${CHROME},header,button,[role=button]`));

// The alt attribute read from the snippet's own text: the snippet can be cut inside a later
// attribute, where a parser finds no element at all.
const SNIPPET_ALT = /^\s*<img\b[^>]*?\salt\s*=\s*(["'])([\s\S]*?)\1/i;
export function mainImageInHtml(html: string, snippet: string | null): boolean | null {
  if (!snippet) return null;
  const m = SNIPPET_ALT.exec(snippet);
  if (!m) return null;
  // Decode entities as a parser would (&amp; is &).
  const raw = load(`<img alt=${m[1]}${m[2]}${m[1]}>`)("img").attr("alt") ?? "";
  // Lighthouse cuts long values with "…"; the PSI trim cuts a long snippet with "...".
  const alt = raw.replace(/\s+/g, " ").trim().replace(/(?:…|\.\.\.)$/, "").trim();
  if (alt.length < 3) return null;
  const $ = load(html);
  const lower = alt.toLowerCase();
  return $("[alt]").toArray().some((el) => ($(el).attr("alt") ?? "").replace(/\s+/g, " ").trim().toLowerCase().startsWith(lower)) || html.includes(alt);
}

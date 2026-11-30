// Text slop detector, collect step (PLAN step 8): checks A to C and E to G as code over the server
// HTML, up to five ranged image reads and up to five sitemap pages. No LLM. Every excerpt the
// interpret step or its prompt needs is stored in a fact here.

import { load } from "cheerio";
import exifr from "exifr";
import type { Fact, FactSource, FactValue, PageContext } from "@/lib/contracts";
import {
  AI_ALT_TEXT_RE,
  AI_SOURCE_TYPES,
  CHATBOT_LINK_TAGS,
  CHATBOT_PHRASES,
  CITATION_MARKUP,
  CLIENT_TEMPLATE_MARKERS,
  CODE_FENCE,
  CONSTRUCTIONS,
  ERA_VOCABULARY,
  GENERATOR_FILENAME_RE,
  GENERATOR_TOOLS,
  GENRE_PHRASES,
  MARKDOWN_PATTERNS,
  MUSTACHE_TOKEN,
  PLACEHOLDER_EXACT,
  PLACEHOLDER_PHRASES,
  REPEAT_MIN_PAGES,
  STOCK_PHRASES,
  THEME_CREDITS,
} from "./lists";
import { RE_NOT_DASH, STAGE1_REGEXES } from "./slopScoreStage1";
import {
  coefficientOfVariation,
  countBy,
  findSeeds,
  hasSpecifics,
  isEnglish,
  minhash,
  normalise,
  pageText,
  sampleParagraphs,
  sentences,
  similarity,
  words,
  type Hit,
} from "./text";

type Add = (id: string, value: FactValue, source: FactSource, label: string, evidence?: string) => void;

// C: "X, Y and Z" lists (Wikipedia "Rule of three"), counted per 1,000 words, advisory only.
// The lookbehinds here and in CLAIM_RES start a match only at the start of a word or number: \b
// also matched after every "-" or ",", so "a-a-a-..." or "1,1,1,..." backtracked quadratically.
const RULE_OF_THREE = /(?<![\w-])[A-Za-z][\w-]*(?: [A-Za-z][\w-]*)?, [A-Za-z][\w-]*(?: [A-Za-z][\w-]*)?,? (?:and|or) [A-Za-z][\w-]*/g;
// E: trust claims a visitor is asked to take on faith.
const CLAIM_RES = [
  /\b(?:trusted by|over|more than|join(?:ing)?)\s+\d[\d,.]*\s*(?:k|m|million|thousand)?\+?\s+(?:happy |satisfied |loyal )?(?:customers|clients|users|businesses|companies|people|patients|families|members|teams|brands)\b/i,
  /(?<![\w,.])\d[\d,.]*\s*(?:k|m)?\+\s+(?:happy |satisfied )?(?:customers|clients|users|patients|reviews|projects)\b/i,
  /\b\d{2,3}(?:\.\d+)?%\s+(?:of\s+)?(?:customer|client|patient)?\s*(?:satisfaction|success rate|retention|of (?:our )?(?:customers|clients|patients))\b/i,
  /\b(?:studies|research) (?:show|shows|have shown|has shown|prove|proves)\b|\bexperts (?:agree|say)\b|\bscientifically proven\b/i,
  /\baward[- ]winning\b|\b(?:voted|rated) (?:#1|no\.? ?1|number one|best)\b|\bthe #1\b/i,
];
const SOURCED_RE = /\b(?:source|according to|survey|as of|trustpilot|google reviews|g2|capterra|verified|awarded by)\b|\b20\d\d\b|[*†]/i;
const TESTIMONIAL_CLASS = /(?:^|[\s_-])(?:testimonials?|reviews?|quotes?)(?:$|[\s_-])/i;
const ATTRIBUTION_SEL =
  'cite, figcaption, footer, [itemprop="author"], [class*="author" i], [class*="name" i], [class*="client" i], [class*="role" i]';
const TEAM_HEADING = /^(?:meet )?(?:our|the) (?:team|staff|people|experts|dentists|doctors|lawyers|stylists|crew|founders)\b/i;
// A name at the start of the text, optionally titled and followed by a role ("Dr. Amira Patel, Dentist").
const PERSON_NAME = /^(?:(?:Dr|Mr|Mrs|Ms|Mx|Prof)\.?\s+)?[A-Z][a-z]+(?:[ -](?:[A-Z]\.|[A-Z][a-z'.-]+)){1,3}(?=$|\s*[,|–—(-])/;
const SOCIAL = /facebook|twitter|instagram|linkedin|youtube|tiktok|pinterest|x-twitter|threads/i;
const LOCATION_HINT = /locat|area|service|city|town|near|branch|office|clinic|store|suburb/i;
// Listings that share a template by design (jobs, posts, products, legal terms) are not mass-produced landing pages.
const LISTING_PATH =
  /\/(?:careers?|jobs?|vacanc\w*|blog|news|press|posts?|tags?|categor\w*|authors?|events?|products?|shop|collections?|legal|privacy|terms|polic(?:y|ies)|cookies?)(?:\/|$)/i;

function host(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const pick = (hits: Hit[]) => hits.slice(0, 10).map((h) => ({ label: h.label, quote: h.quote }));

export async function collect(ctx: PageContext): Promise<Fact[]> {
  const html = ctx.renderedHtml ?? ctx.html; // the page as a visitor's browser shows it, when a render ran
  const facts: Fact[] = [];
  const add: Add = (id, value, source, label, evidence) => {
    facts.push({ id: `tslop.${id}`, value, source, label, ...(evidence ? { evidence: evidence.slice(0, 300) } : {}) });
  };

  const t = pageText(html, ctx.finalUrl);
  const bodyText = t.body.join("\n");
  const bodyWords = words(bodyText);
  const english = isEnglish(t.lang, bodyWords);
  const per1000 = (n: number) => (bodyWords.length ? Math.round((n * 10000) / bodyWords.length) / 10 : 0);
  add("word_count", bodyWords.length, "html", "Words of main body text in the server HTML (before JavaScript)");
  add("is_english", english, "html", "Page text is English", t.lang ? `lang="${t.lang}"` : undefined);

  // A: chatbot text, citation markup, literal code fences.
  const visible = [...t.all, ...t.meta, ...t.alts];
  const chatbot = findSeeds(visible, CHATBOT_PHRASES);
  const citations = findSeeds(visible, CITATION_MARKUP);
  const fences = findSeeds([...t.noCode, ...t.meta], [{ label: "Triple backticks", re: CODE_FENCE }]);
  add("chatbot_phrases", pick(chatbot), "html", "Chatbot replies left in the page text, alt text or meta tags", chatbot[0]?.quote);
  add("citation_markup", pick(citations), "html", "Chatbot citation markup in the page text", citations[0]?.quote);
  add("code_fences", pick(fences), "html", "Literal ``` in the rendered text (outside code blocks)", fences[0]?.quote);

  // A2: template placeholders and default theme credits.
  const placeholderSeeds = CLIENT_TEMPLATE_MARKERS.test(html)
    ? PLACEHOLDER_PHRASES
    : [...PLACEHOLDER_PHRASES, { label: "Unfilled {{ token }}", re: MUSTACHE_TOKEN }];
  const placeholders = [
    ...findSeeds(visible, placeholderSeeds),
    ...t.exact.flatMap((text) => PLACEHOLDER_EXACT.filter((s) => s.re.test(text)).map((s) => ({ label: s.label, phrase: text, quote: text.slice(0, 200) }))),
  ];
  const credits = findSeeds(t.all, THEME_CREDITS);
  add("placeholders", pick(placeholders), "html", "Template placeholder text", placeholders[0]?.quote);
  add("theme_credits", pick(credits), "html", "Default theme credit lines", credits[0]?.quote);

  // A3: chatbot tracking tags on links.
  const tagged: { url: string; tag: string }[] = [];
  for (const href of ctx.resources.links) {
    try {
      const u = new URL(href);
      for (const { param, values } of CHATBOT_LINK_TAGS) {
        const v = u.searchParams.get(param);
        if (v && values.test(v)) tagged.push({ url: href.slice(0, 200), tag: `${param}=${v}` });
      }
    } catch {
      // not a URL
    }
  }
  add("chatbot_link_tags", tagged.slice(0, 20), "html", "Links carrying a chatbot's tracking tag", tagged[0] ? `${tagged[0].tag} on ${tagged[0].url}` : undefined);

  // A4: Markdown left in the rendered text.
  const markdown = findSeeds(t.noCode, MARKDOWN_PATTERNS);
  add("markdown_leftovers", pick(markdown), "html", "Markdown symbols visible in the text", markdown[0]?.quote);

  // B: stock phrases and dated vocabulary, per 1,000 words of body copy, the site's own name excluded.
  const stock = english ? findSeeds(t.body, STOCK_PHRASES, t.brand) : [];
  const vocab = english ? findSeeds(t.body, ERA_VOCABULARY, t.brand) : [];
  const genre = english ? findSeeds(t.body, GENRE_PHRASES, t.brand) : [];
  const eraOf = new Map(ERA_VOCABULARY.map((s) => [s.label, s.era]));
  add("stock_phrases", countBy(stock), "html", "Stock marketing phrases in the body copy", stock[0]?.quote);
  add("stock_phrase_examples", pick(stock), "html", "Where the stock phrases appear");
  add("stock_phrases_per_1000", per1000(stock.length), "derived", "Stock phrases per 1,000 words");
  add("era_vocabulary", countBy(vocab).map((v) => ({ ...v, era: eraOf.get(v.phrase) ?? "" })), "html", "Dated buzzwords in the body copy", vocab[0]?.quote);
  add("era_vocabulary_per_1000", per1000(vocab.length), "derived", "Dated buzzwords per 1,000 words");
  add("genre_phrases", countBy(genre), "html", "Promotional phrases normal for marketing pages (listed, not counted)");

  // C: constructions, em dashes and rhythm. Advisory only, never scored.
  const cText = bodyText.slice(0, 60_000);
  const constructions: { label: string; quote: string }[] = [];
  for (const [name, re] of Object.entries(STAGE1_REGEXES)) {
    if (name === "RE_NOT_DASH") continue; // filed under the em-dash signal
    for (const m of cText.matchAll(re)) constructions.push({ label: name, quote: m[0].trim().slice(0, 200) });
  }
  for (const h of findSeeds(t.body, CONSTRUCTIONS)) constructions.push({ label: h.label, quote: h.quote });
  add("constructions", constructions.slice(0, 10), "html", "Corrective 'not X, but Y' constructions", constructions[0]?.quote);
  add("construction_count", constructions.length, "derived", "Corrective constructions found");
  add("em_dashes", (cText.match(/—/g) ?? []).length, "html", "Em dashes in the body copy");
  add("em_dashes_spaced", (cText.match(/ — /g) ?? []).length, "html", "Em dashes with a space on each side");
  add("not_dash_constructions", [...cText.matchAll(RE_NOT_DASH)].length, "html", "'Not just X - it's Y' constructions (dash form)");
  add("body_chars", cText.length, "html", "Characters of body copy");
  const paras = t.body.filter((l) => words(l).length >= 12);
  const sentLens = paras.flatMap((p) => sentences(p).map((s) => words(s).length)).filter((n) => n >= 3);
  add("sentence_count", sentLens.length, "derived", "Sentences in the body paragraphs");
  add("sentence_length_cv", sentLens.length >= 8 ? coefficientOfVariation(sentLens) : null, "derived", "Variation in sentence length (standard deviation / mean)");
  add("paragraph_sentence_counts", paras.map((p) => sentences(p).length).filter((n) => n >= 2).slice(0, 30), "derived", "Sentences per paragraph");
  add("exclamation_marks", (cText.match(/!/g) ?? []).length, "html", "Exclamation marks in the body copy");
  add("parentheses", (cText.match(/\(/g) ?? []).length, "html", "Parentheses in the body copy");
  add("rule_of_three_lists", (cText.match(RULE_OF_THREE) ?? []).length, "derived", "'X, Y and Z' lists in the body copy");

  // D: paragraphs for the swap test, and the code proxy (paragraphs that name nothing specific).
  const sample = english ? sampleParagraphs(t.body) : [];
  add("sample_paragraphs", sample, "html", "Paragraphs sampled for the swap test");
  add(
    "paragraphs_without_specifics",
    sample.flatMap((p, i) => (hasSpecifics(p, t.brand) ? [] : [i])),
    "derived",
    "Sampled paragraphs (by position) that name no number, price, place or name",
  );

  // E: trust signals.
  trustFacts(html, t.body, add);

  // F and G need fetches; run them together.
  await Promise.all([imageFacts(ctx, t.alts, add), sitemapFacts(ctx, add)]);

  // The highlighter view: every flagged phrase with the line it sits in.
  const highlights = [
    ...chatbot.map((h) => ({ check: "A", ...h })),
    ...citations.map((h) => ({ check: "A", ...h })),
    ...fences.map((h) => ({ check: "A", ...h })),
    ...placeholders.map((h) => ({ check: "A2", ...h })),
    ...credits.map((h) => ({ check: "A2", ...h })),
    ...markdown.map((h) => ({ check: "A4", ...h })),
    ...stock.map((h) => ({ check: "B", ...h })),
    ...vocab.map((h) => ({ check: "B", ...h })),
  ].slice(0, 40);
  add("highlights", highlights, "derived", "Flagged phrases for the highlighter view");
  return facts;
}

function trustFacts(html: string, bodyLines: string[], add: Add): void {
  const $ = load(html);
  $("script,style,noscript,template,svg").remove();
  const clean = (s: string) => normalise(s).replace(/\s+/g, " ").trim();

  const blocks = $("blockquote, q, [class], [itemtype]").filter((_, el) => {
    const tag = (el as { tagName?: string }).tagName;
    return tag === "blockquote" || tag === "q" || TESTIMONIAL_CLASS.test($(el).attr("class") ?? "") || /schema\.org\/Review/i.test($(el).attr("itemtype") ?? "");
  });
  const testimonials: { quote: string; words: number; attributed: boolean }[] = [];
  const seen = new Set<string>();
  blocks.each((_, el) => {
    const block = $(el);
    // Innermost blocks only: a testimonials section is not itself a testimonial.
    if (block.find("blockquote, q").length || block.find("[class]").filter((_, c) => TESTIMONIAL_CLASS.test($(c).attr("class") ?? "")).length) return;
    const full = clean(block.text());
    // The name often sits beside the quote in the same card: climb while the ancestor stays small.
    let scope = block;
    for (let p = block.parent(), i = 0; i < 4 && p.length && clean(p.text()).length <= full.length * 2 + 400; p = p.parent(), i++) scope = p;
    const attributionText = clean(scope.find(ATTRIBUTION_SEL).text());
    const attributed = /[A-Za-z\u00C0-\u024F]{2}/.test(attributionText) || /(?:^|\s)[—–-]\s*[A-Z][a-z]+/.test(full);
    const copy = block.clone();
    copy.find(ATTRIBUTION_SEL).remove();
    const quote = clean(copy.text());
    const n = words(quote).length;
    if (n < 8 || n > 150 || seen.has(quote)) return;
    seen.add(quote);
    testimonials.push({ quote: quote.slice(0, 200), words: n, attributed });
  });
  add("testimonials", testimonials.slice(0, 12), "html", "Testimonial and review blocks", testimonials[0]?.quote);

  const claims: { quote: string; sourced: boolean }[] = [];
  for (const line of bodyLines) {
    if (CLAIM_RES.some((re) => re.test(line)) && !claims.some((c) => c.quote === line.slice(0, 200))) {
      claims.push({ quote: line.slice(0, 200), sourced: SOURCED_RE.test(line) });
    }
  }
  add("trust_claims", claims.slice(0, 10), "html", "Trust claims and numbers offered as proof", claims[0]?.quote);

  const heading = $("h2,h3")
    .filter((_, el) => TEAM_HEADING.test(clean($(el).text())))
    .first();
  if (heading.length) {
    const section = heading.closest("section").length ? heading.closest("section") : heading.parent();
    const names = section
      .find("h3,h4,h5,h6,strong,b,figcaption,p,span,[class*='name' i]")
      .filter((_, el) => el !== heading.get(0) && PERSON_NAME.test(clean($(el).text())))
      .length;
    add("team_section_names", names, "html", "Names shown in the team section", clean(heading.text()).slice(0, 200));
  } else {
    add("team_section_names", null, "html", "Names shown in the team section (no team section found)");
  }

  const dead = $("a").filter((_, el) => {
    const href = ($(el).attr("href") ?? "").trim();
    if (!(href === "" || href === "#" || href === "#!" || href.toLowerCase().startsWith("javascript:"))) return false;
    const hint = `${$(el).attr("class") ?? ""} ${$(el).attr("aria-label") ?? ""} ${$(el).attr("title") ?? ""} ${$(el).find("[class]").map((_, c) => $(c).attr("class")).get().join(" ")} ${$(el).text()}`;
    return SOCIAL.test(hint);
  }).length;
  add("dead_social_links", dead, "html", "Social icons that link to # or nowhere");
}

async function imageFacts(ctx: PageContext, alts: string[], add: Add): Promise<void> {
  const urls = [...new Set([...ctx.resources.images, ...ctx.resources.icons])];
  const path = (u: string) => {
    try {
      return safeDecode(new URL(u).pathname);
    } catch {
      return "";
    }
  };
  add("image_generator_filenames", urls.filter((u) => GENERATOR_FILENAME_RE.test(path(u))).slice(0, 10), "html", "Image or icon filenames in a generator's default style");
  add("image_ai_alt_text", alts.filter((a) => AI_ALT_TEXT_RE.test(a)).slice(0, 10), "html", "Alt text that labels an image as AI-generated");

  // shortcut: first five raster images in page order stand in for "the five largest"; sizes would
  // need a HEAD per image. Upgrade if the image cap allows it.
  const raster = urls.filter((u) => !/\.(?:svg|gif|ico)$/i.test(path(u)));
  const ranked = [...raster.filter((u) => /\.(?:jpe?g|png|webp|avif|heic|tiff?)$/i.test(path(u))), ...raster].filter((u, i, a) => a.indexOf(u) === i);
  const labels: { url: string; label: string }[] = [];
  const problems: string[] = [];
  let checked = 0;
  await Promise.all(
    ranked.slice(0, 5).map(async (u) => {
      const r = await ctx.fetcher.get(u, { kind: "image" });
      if (!r.ok) return void problems.push(r.error);
      if (r.res.status !== 200 && r.res.status !== 206) return void problems.push(`http_${r.res.status}`);
      checked++;
      const buf = r.res.body;
      const short = u.slice(0, 200);
      // C2PA presence only: a JUMBF box labelled c2pa. The manifest is not parsed or validated.
      if (buf.includes("jumb") && buf.includes("c2pa")) labels.push({ url: short, label: "C2PA content credentials present" });
      let meta: Record<string, unknown> | null = null;
      try {
        meta = await exifr.parse(buf, { tiff: true, xmp: true, iptc: true, exif: false, gps: false, icc: false, jfif: false, ihdr: false, mergeOutput: true });
      } catch {
        meta = null; // unknown format or a cut-off segment: no markers read
      }
      const source = meta ? String(meta.DigitalSourceType ?? "") : "";
      if (AI_SOURCE_TYPES.test(source)) labels.push({ url: short, label: `IPTC DigitalSourceType ${source.split("/").pop()}` });
      for (const key of ["CreatorTool", "Software"]) {
        const tool = meta ? String(meta[key] ?? "") : "";
        if (tool && GENERATOR_TOOLS.test(tool)) labels.push({ url: short, label: `${key} ${tool.slice(0, 60)}` });
      }
    }),
  );
  add("image_metadata_labels", labels, "image", "AI-generation labels found in image metadata", labels[0] ? `${labels[0].label}: ${labels[0].url}` : undefined);
  add("images_checked", checked, "image", "Images whose first 64 KB were read for metadata");
  add("image_fetch_problems", problems, "image", "Image reads that did not complete");
}

function locsOf(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
}

// Up to n pages that most likely share a template: the largest group of sibling URLs, location and
// service groups first.
export function chooseSample(urls: string[], n = 5): string[] {
  const groups = new Map<string, string[]>();
  for (const u of urls) {
    const p = new URL(u).pathname.replace(/\/+$/, "");
    const parent = p.slice(0, p.lastIndexOf("/")) || "/";
    groups.set(parent, [...(groups.get(parent) ?? []), u]);
  }
  const rank = ([key, members]: [string, string[]]) =>
    (LOCATION_HINT.test(key) ? 1e6 : 0) + members.filter((m) => LOCATION_HINT.test(new URL(m).pathname)).length * 1e3 + members.length;
  const best = [...groups.entries()].filter(([, m]) => m.length >= 2).sort((a, b) => rank(b) - rank(a))[0];
  return (best ? best[1] : urls).slice(0, n);
}

async function sitemapFacts(ctx: PageContext, add: Add): Promise<void> {
  const origin = new URL(ctx.finalUrl).origin;
  const siteHost = host(ctx.finalUrl);
  const candidates: string[] = [];
  const robots = await ctx.fetcher.get(`${origin}/robots.txt`, { kind: "robots" });
  if (robots.ok && robots.res.status === 200) {
    for (const m of robots.res.text().matchAll(/^\s*sitemap:\s*(\S+)/gim)) if (host(m[1]) === siteHost) candidates.push(m[1]);
  }
  if (!candidates.includes(`${origin}/sitemap.xml`)) candidates.push(`${origin}/sitemap.xml`);

  let status = "none";
  let locs: string[] = [];
  for (const sm of candidates.slice(0, 2)) {
    let r = await ctx.fetcher.get(sm, { kind: "sitemap" });
    if (!r.ok) {
      status = r.error;
      continue;
    }
    if (r.res.status !== 200) continue;
    let xml = r.res.text();
    if (/<sitemapindex/i.test(xml)) {
      const children = locsOf(xml).filter((u) => host(u) === siteHost);
      const child = children.find((u) => LOCATION_HINT.test(u)) ?? children.find((u) => /page/i.test(u)) ?? children[0];
      if (!child) continue;
      r = await ctx.fetcher.get(child, { kind: "sitemap" });
      if (!r.ok) {
        status = r.error;
        continue;
      }
      if (r.res.status !== 200) continue;
      xml = r.res.text();
    }
    locs = locsOf(xml);
    status = "ok";
    break;
  }
  const home = new URL(ctx.finalUrl).pathname.replace(/\/+$/, "");
  const pages = locs.filter((u) => {
    try {
      const p = new URL(u);
      const path = p.pathname.replace(/\/+$/, "");
      return (
        host(u) === siteHost &&
        path !== home &&
        !LISTING_PATH.test(path) &&
        !/\/\d+$/.test(path) &&
        !/\.(?:pdf|jpe?g|png|gif|webp|svg|xml|zip|docx?)$/i.test(path) &&
        // Signed-in areas and source-tree routes that leak into generated sitemaps are not landing pages
        !/\/(?:_[^/]*|dashboard|admin|account|login|signin|sign-in|register|cart|checkout)(?:\/|$)/i.test(path)
      );
    } catch {
      return false;
    }
  });
  add("sitemap_status", status, "sitemap", "Sitemap read for the near-duplicate check");
  add("sitemap_page_count", pages.length, "sitemap", "Pages listed in the sitemap read");

  const sample = pages.length >= 2 ? chooseSample(pages) : [];
  const problems: string[] = [];
  const all: { url: string; text: string; finalUrl: string; names: string }[] = [];
  await Promise.all(
    sample.map(async (u) => {
      const r = await ctx.fetcher.get(u, { kind: "page" });
      if (!r.ok) return void problems.push(r.error);
      if (r.res.status !== 200 || !/html/i.test(r.res.headers["content-type"] ?? "text/html")) return void problems.push(`http_${r.res.status}`);
      const t = pageText(r.res.text(), r.res.url);
      all.push({ url: u, text: t.body.join("\n"), finalUrl: r.res.url, names: t.exact.join("\n").toLowerCase() });
    }),
  );
  all.sort((a, b) => sample.indexOf(a.url) - sample.indexOf(b.url));
  // One page behind several addresses (a sign-in wall, an app shell, a soft 404): the same final
  // address, or the same title, headings, link texts and body. Templated pages differ at least in
  // their title or headline, so they are still compared.
  const seen = new Set<string>();
  const fetched = all.filter((f) => {
    const keys = [`url ${f.finalUrl}`, `text ${f.names}\n${words(f.text.toLowerCase()).join(" ")}`];
    if (keys.some((k) => seen.has(k))) return false;
    keys.forEach((k) => seen.add(k));
    return true;
  });
  add("pages_same_text", all.length - fetched.length, "derived", "Sampled sitemap addresses that returned the same page as another one (same final address, or same title, headings and text)");
  add("pages_sampled", fetched.map((f) => f.url.slice(0, 200)), "linked-page", "Sitemap pages fetched for the near-duplicate check");
  add("page_fetch_problems", problems, "linked-page", "Sitemap page fetches that did not complete");

  // The page's own slug words (often the town or service) are dropped before comparing.
  const sigs = fetched.map((f) => {
    const slug = new URL(f.url).pathname.split("/").filter(Boolean).pop() ?? "";
    return minhash(f.text, new Set(words(safeDecode(slug).toLowerCase().replace(/[-_]/g, " "))));
  });
  const pairs: { a: string; b: string; similarity: number }[] = [];
  for (let i = 0; i < fetched.length; i++) {
    for (let j = i + 1; j < fetched.length; j++) {
      const a = sigs[i];
      const b = sigs[j];
      if (a && b) pairs.push({ a: fetched[i].url.slice(0, 200), b: fetched[j].url.slice(0, 200), similarity: Math.round(similarity(a, b) * 100) });
    }
  }
  pairs.sort((x, y) => y.similarity - x.similarity);
  add("page_similarity", pairs.slice(0, 10), "derived", "Similarity of sampled sitemap pages (MinHash over 5-word shingles, %)");
  add("max_page_similarity", pairs.length ? pairs[0].similarity : null, "derived", "Highest similarity between two sampled pages (%)");

  // The same long paragraph on several sampled pages.
  const where = new Map<string, Set<number>>();
  fetched.forEach((f, i) => {
    for (const line of f.text.split("\n")) if (words(line).length >= 30) where.set(line, (where.get(line) ?? new Set()).add(i));
  });
  const need = Math.min(REPEAT_MIN_PAGES, fetched.length);
  const repeated = fetched.length >= 2 ? [...where.entries()].filter(([, s]) => s.size >= need).map(([line]) => line) : [];
  add("repeated_paragraphs", repeated.length, "linked-page", `Long paragraphs repeated word for word on ${need} or more sampled pages`, repeated[0]?.slice(0, 200));
}

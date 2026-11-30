// Coach collect: page measurements the playbook checks run over, as coach.* facts. Code only,
// from the raw server HTML plus up to three of the page's own stylesheets (for typefaces). The
// coach never fetches an exemplar site.

import { load, type CheerioAPI } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { inPopup, pageH1s } from "@/lib/collect/headline";
import type { Fact, PageContext } from "@/lib/contracts";
import { emptyStateIn, englishShare, looksEnglish, mainImageInHtml } from "../content/signals";
import { blockText, bodyText, clean, wordCount } from "../scout/text";
import { lcpSnippet } from "../speed";

const MAX_PAGE_TEXT = 20_000;
const MAX_STYLESHEETS = 5;

const fact = (id: string, value: Fact["value"], source: Fact["source"], label: string, evidence?: string | null): Fact => ({
  id,
  value,
  source,
  label,
  ...(evidence ? { evidence: evidence.slice(0, 300) } : {}),
});

// Some sites print the headline twice (mobile and desktop copies) or nest the subhead inside the
// H1 (both seen on the SaaS exemplars). Measure the headline, not the raw element text.
export function headlineOf($: CheerioAPI, h1: Element): { headline: string; rest: string } {
  const lines = blockText(h1).split("\n");
  let text = clean(lines.join(" "));
  let rest = "";
  if (wordCount(text) > 15) {
    const first = $(h1).children().first();
    const firstText = clean(first.text());
    if (first.length && wordCount(firstText) >= 3 && wordCount(firstText) <= 15) {
      rest = clean(text.slice(text.indexOf(firstText) + firstText.length));
      text = firstText;
    } else if (lines.length > 1 && wordCount(lines[0]) >= 2) {
      rest = clean(lines.slice(1).join(" "));
      text = clean(lines[0]);
    }
  }
  // Collapse an exact repeat, with or without a space between copies: "A B A B" -> "A B".
  const squashed = text.replace(/\s+/g, "");
  for (const k of [2, 3]) {
    const part = squashed.slice(0, squashed.length / k);
    if (squashed.length % k === 0 && part.repeat(k) === squashed) return { headline: text.slice(0, Math.floor(text.length / k)).trim(), rest };
  }
  return { headline: text, rest };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_RE = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";

// Newest date in visible text or <time datetime>, ignoring anything more than a year ahead.
export function newestDate(text: string, datetimes: string[], fetchedAt: Date): string | null {
  const found: Date[] = [];
  const add = (y: number, m: number, d: number) => {
    const t = new Date(Date.UTC(y, m, d));
    if (!Number.isNaN(t.getTime()) && y >= 1990) found.push(t);
  };
  for (const m of text.matchAll(/\b(19|20)(\d\d)-(\d\d)-(\d\d)\b/g)) add(Number(m[1] + m[2]), Number(m[3]) - 1, Number(m[4]));
  for (const m of text.matchAll(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(st|nd|rd|th)?,?\\s+((19|20)\\d\\d)\\b`, "gi"))) add(Number(m[4]), MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), Number(m[2]));
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(st|nd|rd|th)?\\s+${MONTH_RE},?\\s+((19|20)\\d\\d)\\b`, "gi"))) add(Number(m[4]), MONTHS.indexOf(m[3].slice(0, 3).toLowerCase()), Number(m[1]));
  for (const m of text.matchAll(new RegExp(`\\b${MONTH_RE}\\s+((19|20)\\d\\d)\\b`, "gi"))) add(Number(m[2]), MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), 1);
  for (const dt of datetimes) {
    const t = new Date(dt);
    if (!Number.isNaN(t.getTime())) found.push(t);
  }
  const limit = fetchedAt.getTime() + 366 * 86_400_000;
  const ok = found.filter((d) => d.getTime() <= limit).sort((a, b) => b.getTime() - a.getTime());
  return ok[0] ? ok[0].toISOString().slice(0, 10) : null;
}

const GENERIC_FONTS = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|-apple-system|blinkmacsystemfont|inherit|initial|unset|revert|revert-layer|emoji|math|fangsong|normal|bold|italic)$/i;
const ICON_FONTS = /icon|awesome|glyph|material symbols|katex|emoji|symbol|dashicons|swiper|slick|fontello|eicons|ionicons/i;
// Code and default fallbacks that are never a brand choice.
const FALLBACK_FONTS = /^(menlo|monaco|consolas|courier( new)?|sfmono-regular|liberation mono|times( new roman)?|segoe ui emoji|apple color emoji|noto color emoji)$/i;
const WEIGHT_SUFFIX = /[-_ ]?(thin|hairline|extralight|ultralight|light|book|regular|normal|medium|semibold|demibold|bold|extrabold|ultrabold|black|heavy|italic|oblique|roman|variable|vf)$/i;
const WEIGHT_ONLY = new RegExp(`^${WEIGHT_SUFFIX.source.replace("[-_ ]?", "")}`, "i");
const FOUNDRY_SUFFIX = /(?:\s+(?:LT|MT|Std|Pro|Com|W0\d|\d{2,3}))+$/i;
// Custom properties that hold a setting, not a family ("--font-weight: medium", "--font-selector: ...").
// "--font-display" is often the display typeface: skipped only when it holds a font-display keyword.
const NOT_A_FAMILY = /selector|size|weight|style|feature|variation/i;
const FONT_DISPLAY_VALUE = /^\s*(auto|block|swap|fallback|optional)\s*$/i;

// Distinct typefaces actually used: the first family of each font-family stack (and of font
// custom properties), counted, plus Google Fonts links. A family seen in a single declaration is
// ignored, as the publisher playbook's verifier required.
export function fontFamilies(css: string, googleHrefs: string[]): string[] {
  const counts = new Map<string, { name: string; n: number }>();
  const bump = (raw: string, weight: number) => {
    let name = raw.replace(/!important/i, "").trim().replace(/^['"]|['"]$/g, "").trim();
    if (FALLBACK_FONTS.test(name)) return;
    // One family, not one per weight file: "Fenomen-Sans-Bold" and "Fenomen-Sans-Light" are one.
    for (let i = 0; i < 3 && WEIGHT_SUFFIX.test(name) && name.replace(WEIGHT_SUFFIX, "").length > 2; i++) name = name.replace(WEIGHT_SUFFIX, "");
    // "Lumen Sans LT Std" is "Lumen Sans"; a name that is only a weight ("roman") is no family.
    name = name.replace(FOUNDRY_SUFFIX, "");
    if (WEIGHT_ONLY.test(name)) return;
    if (!/^[\p{L}]/u.test(name) || /^var\(/i.test(name) || GENERIC_FONTS.test(name) || FALLBACK_FONTS.test(name) || ICON_FONTS.test(name) || name.length > 40) return;
    const key = name.toLowerCase().replace(/[-_ ]/g, "");
    const cur = counts.get(key) ?? { name, n: 0 };
    cur.n += weight;
    counts.set(key, cur);
  };
  for (const m of css.matchAll(/(?:^|[;{\s])font-family\s*:\s*([^;}]+)/gi)) bump(m[1].split(",")[0], 1);
  // Custom properties are matched whole and the "font" test runs in code, and the shorthand scan is
  // bounded: the old patterns backtracked quadratically on crafted CSS ("-----...", " font: font: ...").
  for (const m of css.matchAll(/(?<![\w-])--([\w-]*)\s*:\s*([^;}]+)/gi))
    if (/font/i.test(m[1]) && !NOT_A_FAMILY.test(m[1]) && !(/display/i.test(m[1]) && FONT_DISPLAY_VALUE.test(m[2])) && /["'a-z]/i.test(m[2]) && !/^\s*\d/.test(m[2])) bump(m[2].split(",")[0], 2);
  for (const m of css.matchAll(/(?:^|[;{\s])font\s*:[^;}]{0,200}?\d(?:px|rem|em|%)(?:\/[\d.]+\w*)?\s+([^;},]+)/gi)) bump(m[1], 1);
  for (const href of googleHrefs) {
    for (const m of href.matchAll(/family=([^&:]+)/g)) for (const f of decodeURIComponent(m[1]).split("|")) bump(f.replace(/\+/g, " ").split(":")[0], 2);
  }
  return [...counts.values()].filter((c) => c.n >= 2).map((c) => c.name).slice(0, 12);
}

const NAME_RE = /\b[A-Z][a-zà-ÿ’'-]+(?:\s+(?:[A-Z][a-zà-ÿ’'-]+|[A-Z]\.?))+|^[-–—\s]*[A-Z][a-zà-ÿ’'-]+,\s*\S/;
const GENERIC_AUTHOR = /happy (customer|client)|satisfied (customer|client)|anonymous|verified (buyer|customer)|^\W*(guest|customer|client|parent|student)\W*$/i;

function testimonials($: CheerioAPI) {
  const nodes = $("blockquote, [class*='testimonial'], [class*='Testimonial'], [itemtype$='/Review']").toArray();
  const top = nodes.filter((el) => !nodes.some((o) => o !== el && $(o).find(el).length > 0));
  const seen = new Set<string>();
  let total = 0;
  let named = 0;
  let example: string | null = null;
  for (const el of top) {
    const $el = $(el);
    const attrEl = $el.find("cite, figcaption, footer, [class*='author'], [class*='name'], [itemprop='author']").first();
    let attribution = clean(attrEl.text());
    if (!attribution) attribution = clean($el.next().text()).slice(0, 120);
    if (!attribution && el.parent) attribution = clean($(el.parent).find("figcaption, cite").first().text());
    const body = clean($el.text().replace(attribution, ""));
    if (wordCount(body) < 8 || seen.has(body.slice(0, 80))) continue;
    seen.add(body.slice(0, 80));
    total++;
    if (attribution && NAME_RE.test(attribution) && !GENERIC_AUTHOR.test(attribution)) named++;
    else example ??= (attribution || body).slice(0, 80);
  }
  return { total, named, unnamed_example: example };
}

const UTILITY_LINK = /^(log ?in|sign ?in|sign ?up|log ?out|open app|my account|account|search|menu|cart|basket|bag|close|skip to .*|\W+)$/i;
const HEADER_CTA = /^(sign up|get started|start|try|book|join|request|contact sales|get a demo|book a demo|shop|donate|apply|get a quote)\b/i;

function topNav($: CheerioAPI): string[] {
  const navs = $("header nav, nav, [role='navigation']")
    .toArray()
    .filter((n) => !$(n).closest("footer").length && !/breadcrumb|pagination|footer/i.test(`${$(n).attr("aria-label") ?? ""} ${$(n).attr("class") ?? ""}`));
  // The main menu: a nav labelled main or primary, else the first nav in the header, else the
  // first nav. Top-level items are its links and buttons outside nested (dropdown) lists, minus
  // account and utility links; desktop and mobile copies of a label count once.
  const main = navs.find((n) => /main|primary/i.test($(n).attr("aria-label") ?? "")) ?? navs.find((n) => $(n).closest("header").length) ?? navs[0];
  if (main) {
    const seen = new Set<string>();
    const items = $(main)
      .find("a, button")
      .toArray()
      .map((el) => ({ label: clean($(el).text()).slice(0, 60), depth: $(el).parentsUntil(main, "ul").length }))
      .filter((x) => x.label && x.label.length <= 50);
    const top = Math.min(...items.map((x) => x.depth));
    const labels = items
      .filter((x) => x.depth === top && !UTILITY_LINK.test(x.label) && !seen.has(x.label.toLowerCase()) && seen.add(x.label.toLowerCase()))
      .map((x) => x.label);
    if (labels.length) return labels.slice(0, 30);
  }
  const header = $("header a").toArray().map((a) => clean($(a).text())).filter((l) => l && l.length <= 50 && !UTILITY_LINK.test(l));
  return [...new Set(header)].slice(0, 30);
}

const linkLine = ($: CheerioAPI, el: Element) => {
  const $el = $(el);
  // Block-aware, so two lines of one button ("<div>A</div><div>B</div>") read "A B", not "AB".
  const text = clean(blockText(el, true)) || clean($el.attr("aria-label")) || clean($el.attr("title"));
  const href = $el.attr("href") ?? (el.name === "input" ? "input" : "button");
  return `${text.slice(0, 80)} | ${href.slice(0, 120)}`;
};

export async function collectCoach(ctx: PageContext): Promise<Fact[]> {
  const html = ctx.renderedHtml ?? ctx.html; // the page as a visitor's browser shows it, when a render ran
  const $ = load(html);
  const fetchedAt = new Date(ctx.fetchedAt);
  const fetchedDay = Number.isNaN(fetchedAt.getTime()) ? new Date().toISOString().slice(0, 10) : fetchedAt.toISOString().slice(0, 10);
  const order = new Map<AnyNode, number>();
  $("*").each((i, el) => void order.set(el, i));
  const pos = (el: AnyNode | undefined) => (el ? (order.get(el) ?? -1) : -1);

  const title = clean($("title").first().text());
  const meta = clean($('meta[name="description" i]').attr("content"));
  const siteName = clean($('meta[property="og:site_name"]').attr("content"));
  const host = (() => {
    try {
      return new URL(ctx.finalUrl).hostname.replace(/^www\./, "").split(".")[0];
    } catch {
      return "";
    }
  })();
  const brandNames = [...new Set([siteName, ...title.split(/\s[|–—-]\s|\s·\s|:\s/).map(clean).filter((s) => s && wordCount(s) <= 4), host].filter(Boolean))].slice(0, 6);

  const h1s = pageH1s($).filter((el) => clean($(el).text()));
  const firstH1 = h1s[0];
  const { headline, rest } = firstH1 ? headlineOf($, firstH1) : { headline: "", rest: "" };
  const h1Pos = pos(firstH1);
  const h2El = $("h2").toArray().find((el) => clean($(el).text()) && !$(el).closest("footer, nav").length && !inPopup($, el));
  const h2First = h2El ? clean($(h2El).text()).slice(0, 200) : "";

  // The first text blocks after the H1 (the subhead).
  const subline: string[] = rest ? [rest.slice(0, 300)] : [];
  if (firstH1) {
    for (const el of $("p").toArray()) {
      if (subline.length >= 2) break;
      if (pos(el) <= h1Pos || $(el).closest("nav, footer").length) continue;
      const t = clean($(el).text());
      if (wordCount(t) >= 3) subline.push(t.slice(0, 300));
    }
  }

  // First button or link after the H1 that reads like a call to action.
  // The main call to action: in the hero (after the H1, before the next H2) a button-styled link,
  // then any link, then the header's sign-up or start link, then a <button>. Only visible text
  // counts (an icon button's aria-label is not a call to action), and "New: ..." badges are skipped.
  let primaryCta: string | null = null;
  if (firstH1) {
    const nextH2 = $("h2").toArray().find((el) => pos(el) > h1Pos);
    const picks: Record<"styled" | "link" | "button", string | null> = { styled: null, link: null, button: null };
    const controls = $("a, button, input[type='submit']")
      .toArray()
      .filter((el) => pos(el) > h1Pos && (!nextH2 || pos(el) < pos(nextH2)) && !$(el).closest("nav, footer, [aria-hidden='true'], [inert]").length)
      .slice(0, 40);
    for (const el of controls) {
      const t = clean($(el).text()) || (el.name === "input" ? clean($(el).attr("value")) : "");
      if (!t || /^(skip|new)\b/i.test(t) || /^New(?=[A-Z])/.test(t) || wordCount(t) > 8) continue;
      const kind = el.name === "button" ? "button" : el.name === "input" || /btn|button|cta/i.test(`${$(el).attr("class") ?? ""} ${$(el).attr("role") ?? ""}`) ? "styled" : "link";
      picks[kind] ??= t.slice(0, 80);
    }
    const headerCta = $("header a, nav a").toArray().map((el) => clean($(el).text())).find((t) => HEADER_CTA.test(t)) ?? null;
    primaryCta = picks.styled ?? picks.link ?? headerCta ?? picks.button;
  }

  // Media in the hero: from the top of the page to the second section heading after the H1.
  const media = { video: 0, picture: 0, product_image: 0, embed: 0 };
  let h2Seen = 0;
  for (const el of $("h2, video, picture, img, iframe").toArray()) {
    if (el.name === "h2" && pos(el) > h1Pos) {
      if (++h2Seen >= 2) break;
      continue;
    }
    if (el.name === "video") media.video++;
    else if (el.name === "picture") media.picture++;
    else if (el.name === "iframe" && /youtube|vimeo|wistia|loom|player/i.test($(el).attr("src") ?? "")) media.embed++;
    else if (el.name === "img" && /\b(ui|dashboard|screen(shot)?|app|interface|product|demo)\b/i.test(`${$(el).attr("alt") ?? ""} ${$(el).attr("src") ?? ""}`)) media.product_image++;
  }

  const linkIndex = $("a[href], button, input[placeholder], input[type=submit i][value], input[type=button i][value]")
    .toArray()
    .map((el) => (el.name === "input" ? `${clean($(el).attr("placeholder")) || clean($(el).attr("value"))} | input` : linkLine($, el)))
    .filter((l) => !l.startsWith(" |"))
    .slice(0, 400);
  const headerLinks = $("header a[href], header button, nav a[href]")
    .toArray()
    .filter((el) => !$(el).closest("footer").length)
    .map((el) => linkLine($, el))
    .slice(0, 80);
  const footerLinks = $("footer a[href]").length;
  const navLabels = topNav($);
  const alts = $("img[alt]")
    .toArray()
    .map((el) => clean($(el).attr("alt")))
    .filter(Boolean)
    .slice(0, 100);
  const headlines = [
    ...new Set(
      $("article h1, article h2, article h3, h2 > a, h3 > a")
        .toArray()
        .map((el) => clean($(el).text()))
        .filter((t) => wordCount(t) >= 2 && wordCount(t) <= 40),
    ),
  ].slice(0, 40);
  const hasByline =
    $('meta[name="author" i], [rel="author"], [class*="byline"], [class*="Byline"], [itemprop="author"]').length > 0 || /"author"\s*:\s*[[{"]/.test(html);
  const datetimes = $("time[datetime]").toArray().map((el) => $(el).attr("datetime") ?? "");

  const pageTextFull = bodyText($);
  const pageText = pageTextFull.slice(0, MAX_PAGE_TEXT);
  const words = wordCount(pageTextFull);
  // The lang attribute can be wrong: English text reads as English whatever it says (as Content's own guard does).
  const readsEnglish = looksEnglish($("html").attr("lang")?.trim() || null, pageTextFull) || englishShare(pageTextFull) >= 0.15;
  // Scripts fill the page in: the largest image Google's browser showed is missing from the HTML and a line reads as an empty list.
  const psi = await ctx.psi;
  const imageInHtml = mainImageInHtml(html, psi.ok ? lcpSnippet(psi) : null);
  const partialHtml = imageInHtml === null ? null : !imageInHtml && emptyStateIn(html) !== null;
  const copyright = pageTextFull.match(/(?:©|\(c\)|copyright)\s*(?:(?:19|20)\d\d\s*[-–—]\s*)?((?:19|20)\d\d)/i);

  // The first screen: title, description, headline and the next 150 words after it.
  const flat = pageText.replace(/\n/g, " ");
  const at = headline ? flat.indexOf(headline.slice(0, 40)) : -1;
  const after = (at >= 0 ? flat.slice(at + headline.length) : flat).split(/\s+/).slice(0, 150).join(" ");
  const heroText = [title, meta, headline, after].filter(Boolean).join("\n").slice(0, 2000);

  // Paragraph sentences for the sentence-length checks.
  const sentences = $("p")
    .toArray()
    .filter((el) => !$(el).closest("footer, nav").length)
    .flatMap((el) => clean($(el).text()).split(/(?<=[.!?])\s+(?=[A-Z"“‘'(\d])/))
    .map(wordCount)
    .filter((n) => n >= 3);
  const sentenceMean = sentences.length ? Math.round((sentences.reduce((a, b) => a + b, 0) / sentences.length) * 10) / 10 : null;

  const quotes = testimonials($);

  // Typefaces: inline CSS plus up to three stylesheets through the shared passive fetcher.
  const googleHrefs = $('link[href*="fonts.googleapis.com"]').toArray().map((el) => $(el).attr("href") ?? "");
  let css = $("style").text() + "\n" + $("[style]").toArray().map((el) => `;${$(el).attr("style")}`).join("\n");
  let sheetsRead = 0;
  const sheets = ctx.resources.stylesheets.filter((u) => !/fonts\.googleapis\.com/.test(u)).slice(0, MAX_STYLESHEETS);
  const fetched = await Promise.all(sheets.map((u) => ctx.fetcher.get(u, { kind: "stylesheet" })));
  for (const r of fetched) {
    if (r.ok && r.res.status === 200) {
      sheetsRead++;
      const t = r.res.text();
      css += "\n" + t;
      for (const m of t.matchAll(/fonts\.googleapis\.com\/css2?\?[^"')\s]+/g)) googleHrefs.push(m[0]);
    }
  }
  // Unknown (null) when nothing names a typeface although the page has stylesheets: the fonts may
  // live in a stylesheet this scan did not read. An empty list means the page uses default fonts.
  const families = fontFamilies(css, googleHrefs);
  const fonts = families.length || !ctx.resources.stylesheets.length ? families : null;

  // you/your against we/our/us, outside testimonials (customers say "we" about themselves).
  $("blockquote, [class*='testimonial'], [class*='Testimonial'], [itemtype$='/Review']").remove();
  // Customers' quoted words are not the page's own voice: spans of 40 to 1,200 characters in quotation
  // marks. Straight quotes pair in order (the first opens, the next closes), so text between two short quotes stays.
  const quoted = (t: string) => [
    ...(t.match(/“[^”]{40,1200}”/g) ?? []),
    ...(t.match(/"[^"]*"/g) ?? []).filter((q) => q.length - 2 >= 40 && q.length - 2 <= 1200),
  ];
  const body = bodyText($);
  const voiceText = quoted(body).reduce((t, q) => t.split(q).join(" "), body);
  const quotedShare = pageText.length ? Math.round((quoted(pageText).join("").length / pageText.length) * 100) / 100 : 0;
  const you = (voiceText.match(/\byou(?:r|rs|rself|'re|’re|'ll|’ll|'ve|’ve)?\b/gi) ?? []).length;
  const we = (voiceText.match(/\b(?:we|our|ours|us|we're|we’re|we've|we’ve)\b/gi) ?? []).filter((m) => m !== "US").length;

  return [
    fact("coach.fetched_at", fetchedDay, "derived", "Audit date"),
    fact("coach.brand_names", brandNames, "html", "Names the site goes by (title, site name, domain)"),
    fact("coach.title", title || null, "html", "Page title", title),
    fact("coach.h1_count", h1s.length, "html", "Number of main headings (H1)"),
    fact("coach.h1", headline || null, "html", "Main headline", headline),
    fact("coach.h2_first", h2First || null, "html", "First section heading", h2First),
    fact("coach.subline", subline, "html", "Text right after the headline", subline[0]),
    fact("coach.primary_cta", primaryCta, "html", "First button or link after the headline", primaryCta),
    fact("coach.hero_text", heroText, "html", "First screen: title, description, headline and the next 150 words"),
    fact("coach.page_text", pageText, "html", pageTextFull.length > MAX_PAGE_TEXT ? "Visible text of the page (cut at 20,000 characters)" : "Visible text of the page"),
    fact("coach.word_count", words, "derived", "Words of text in the server HTML"),
    fact("coach.reads_english", readsEnglish, "derived", "Text reads as English"),
    fact("coach.partial_html", partialHtml, "derived", "The server HTML is filled in by scripts after it loads"),
    fact("coach.link_index", linkIndex, "html", "Links and buttons (label | address)"),
    fact("coach.header_links", headerLinks, "html", "Header and menu links (label | address)"),
    fact("coach.footer_link_count", footerLinks, "html", "Links in the footer"),
    fact("coach.nav_labels", navLabels, "html", "Top-level menu labels"),
    fact("coach.alts", alts, "html", "Image descriptions (alt text)"),
    fact("coach.headlines", headlines, "html", "Story and card headlines"),
    fact("coach.has_byline", hasByline, "html", "Author names marked up on the page"),
    fact("coach.newest_date", newestDate(pageTextFull, datetimes, fetchedAt), "derived", "Newest date shown on the page"),
    fact("coach.copyright_year", copyright ? Number(copyright[1]) : null, "html", "Copyright year", copyright?.[0]),
    fact("coach.sentence_mean", sentenceMean, "derived", "Average words per sentence in paragraph text"),
    fact("coach.sentence_count", sentences.length, "derived", "Paragraph sentences measured"),
    fact("coach.you_count", you, "derived", "Times the page says you or your"),
    fact("coach.we_count", we, "derived", "Times the page says we, our or us (outside testimonials)"),
    fact("coach.quoted_share", quotedShare, "derived", "Share of the page text inside quotation marks"),
    fact("coach.testimonials", quotes, "html", "Testimonials found, and how many carry a name"),
    fact("coach.hero_media", media, "html", "Video, pictures or product images near the top"),
    fact("coach.fonts", fonts, "stylesheet", sheets.length ? `Typefaces in use (inline CSS and ${sheetsRead} of ${sheets.length} stylesheets read)` : "Typefaces in use (inline CSS)"),
  ];
}

// Scout (PLAN step 1: classifier). Rules first over the page's own evidence (schema.org types,
// platform signatures, links, wording), then at most one LLM call constrained to the closed list
// of SITE_TYPES, only when the rules are not confident. The model classifies from the supplied
// page content, never from memory of the domain. Scout never awaits ctx.siteType.

import { load } from "cheerio";
import { z } from "zod";
import {
  SITE_SUBTYPES,
  SITE_TYPES,
  type Fact,
  type Finding,
  type LlmClient,
  type PageContext,
  type Room,
  type RoomResult,
  type SiteSubtype,
  type SiteType,
  type SiteTypeGuess,
} from "@/lib/contracts";
import { isVerbatim } from "@/lib/llm";
import { SIGNALS, SUBTYPE_RULES, type SignalInput } from "./signals";
import { bodyText, clean, schemaTypes, wordCount } from "./text";

export const SITE_TYPE_LABELS: Record<SiteType, string> = {
  "saas-software": "SaaS or software product",
  "ecommerce-retail": "online shop",
  "marketplace-travel-hospitality": "marketplace, travel or hospitality",
  "enterprise-corporate": "large company",
  "local-services": "local service business",
  "publisher-media-blog": "publisher, news site or blog",
  "nonprofit-charity": "nonprofit or charity",
  "government-public-sector": "government or public service",
  "education-edtech": "school or learning platform",
  "portfolio-agency": "portfolio, studio or agency",
  other: "site of no listed type",
};

const SUBTYPE_LABELS: Record<SiteSubtype, string> = {
  clinic: "clinic",
  trades: "trades business",
  restaurant: "restaurant",
  "salon-spa": "salon or spa",
  "law-accounting": "law or accounting firm",
  platform: "learning platform",
  institution: "school or university",
};

// Hand-written platform signatures (PLAN step 1: a dozen, instead of the GPL fingerprint set).
const PLATFORMS: { name: string; test: (html: string, headers: Record<string, string>, generator: string) => boolean }[] = [
  { name: "Shopify", test: (h, hd) => /cdn\.shopify\.com|Shopify\.theme/.test(h) || "x-shopid" in hd || "x-shopify-stage" in hd },
  { name: "WooCommerce", test: (h) => /woocommerce/i.test(h) },
  { name: "BigCommerce", test: (h) => /cdn\d*\.bigcommerce\.com/.test(h) },
  { name: "Magento", test: (h) => /Magento_|mage\/cookies|text\/x-magento-init/.test(h) },
  { name: "WordPress", test: (h, _, g) => /\/wp-content\/|\/wp-includes\//.test(h) || /wordpress/i.test(g) },
  { name: "Wix", test: (h, hd, g) => /static\.wixstatic\.com/.test(h) || "x-wix-request-id" in hd || /wix\.com/i.test(g) },
  { name: "Squarespace", test: (h, _, g) => /static1\.squarespace\.com|squarespace-cdn\.com/.test(h) || /squarespace/i.test(g) },
  { name: "Webflow", test: (h, _, g) => /data-wf-site=/.test(h) || /webflow/i.test(g) },
  { name: "Ghost", test: (_, __, g) => /^ghost/i.test(g) },
  { name: "Substack", test: (h) => /substackcdn\.com/.test(h) },
  { name: "Drupal", test: (h, hd, g) => /drupal-settings-json/.test(h) || /drupal/i.test(g) || /drupal/i.test(hd["x-generator"] ?? "") },
  { name: "HubSpot CMS", test: (_, __, g) => /hubspot/i.test(g) },
];

const fact = (id: string, value: Fact["value"], source: Fact["source"], label: string, evidence?: string): Fact => ({
  id,
  value,
  source,
  label,
  ...(evidence ? { evidence: evidence.slice(0, 300) } : {}),
});

async function collect(ctx: PageContext): Promise<Fact[]> {
  const html = ctx.renderedHtml ?? ctx.html; // the page as a visitor's browser shows it, when a render ran
  const $ = load(html);
  const host = (() => {
    try {
      return new URL(ctx.finalUrl).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();
  const title = clean($("title").first().text());
  const meta = clean($('meta[name="description" i]').attr("content"));
  const generator = clean($('meta[name="generator" i]').attr("content"));
  const ogType = clean($('meta[property="og:type"]').attr("content")).toLowerCase();
  const h1 = clean($("h1").first().text()).slice(0, 200);
  const types = schemaTypes($);
  const platforms = PLATFORMS.filter((p) => p.test(html, ctx.headers, generator)).map((p) => p.name);
  const labels = $("a, button")
    .map((_, el) => clean($(el).text()).toLowerCase())
    .get()
    .filter((l) => l && l.length <= 80)
    .slice(0, 600);
  const navLabels = [
    ...new Set(
      $("header nav a, nav a")
        .map((_, el) => clean($(el).text()))
        .get()
        .filter((l) => l && l.length <= 40),
    ),
  ].slice(0, 20);
  const text = bodyText($);
  const words = wordCount(text);

  const input: SignalInput = {
    host,
    text: text.toLowerCase(),
    hrefs: ctx.resources.links.map((u) => u.toLowerCase()),
    linkLabels: labels,
    schemaTypes: types.map((t) => t.toLowerCase()),
    platforms,
    ogType,
    hasTel: $('a[href^="tel:" i]').length > 0,
    hasMapEmbed: $("iframe")
      .map((_, el) => $(el).attr("src") ?? "")
      .get()
      .some((s) => /google\.[a-z.]+\/maps|maps\.google|openstreetmap\.org|api\.mapbox\.com|bing\.com\/maps/.test(s)),
    hasRss: $('link[type="application/rss+xml"], link[type="application/atom+xml"]').length > 0,
    timeCount: $("time").length,
    hasAuthorMeta: $('meta[name="author" i], [rel="author"], [class*="byline" i]').length > 0,
  };
  const hits = SIGNALS.filter((s) => s.test(input)).map((s) => s.id);
  const subtypeScores: Record<string, number> = {};
  for (const r of SUBTYPE_RULES) {
    const score = (input.schemaTypes.some((t) => r.schema.test(t)) ? 3 : 0) + (r.words.test(input.text) || r.words.test(title.toLowerCase()) ? 1 : 0);
    if (score) subtypeScores[r.subtype] = score;
  }

  // The excerpt the optional LLM call classifies from: metadata, navigation and the opening text.
  const opening = text.split(/\s+/).slice(0, 250).join(" ");
  const excerpt = [`Title: ${title}`, `Description: ${meta}`, `Main heading: ${h1}`, `Menu: ${navLabels.join(" | ")}`, `Opening text: ${opening}`]
    .join("\n")
    .slice(0, 2400);

  return [
    fact("scout.host", host, "derived", "Host name"),
    fact("scout.title", title || null, "html", "Page title", title || undefined),
    fact("scout.meta_description", meta || null, "html", "Meta description", meta || undefined),
    fact("scout.h1", h1 || null, "html", "Main heading", h1 || undefined),
    fact("scout.og_type", ogType || null, "html", "Open Graph type"),
    fact("scout.schema_types", types, "html", "schema.org types on the page"),
    fact("scout.platforms", platforms, "derived", "Website platform signatures"),
    fact("scout.nav_labels", navLabels, "html", "Menu labels"),
    fact("scout.word_count", words, "derived", "Words of text in the server HTML"),
    fact("scout.signal_hits", hits, "derived", "Site-type signals found"),
    fact("scout.subtype_scores", subtypeScores, "derived", "Sub-type signals found"),
    fact("scout.excerpt", excerpt, "html", "Page excerpt used for classification"),
  ];
}

interface RuleGuess {
  guess: SiteTypeGuess;
  scores: [SiteType, number][];
}

// Code-only decision: sum signal weights per type; ambiguity rule after claude-seo (MIT): keep the
// top two with their signals and let the visitor switch.
export function ruleGuess(facts: Fact[]): RuleGuess {
  const get = (id: string) => facts.find((f) => f.id === id)?.value;
  const hits = new Set((get("scout.signal_hits") as string[] | undefined) ?? []);
  const fired = SIGNALS.filter((s) => hits.has(s.id));
  const totals = new Map<SiteType, number>();
  for (const s of fired) totals.set(s.type, (totals.get(s.type) ?? 0) + s.weight);
  const scores = [...totals].sort((a, b) => b[1] - a[1] || SITE_TYPES.indexOf(a[0]) - SITE_TYPES.indexOf(b[0]));
  const [top, second] = scores;
  if (!top || top[1] < 2) return { guess: { type: "other", confidence: "low", signals: [] }, scores };
  const gap = top[1] - (second?.[1] ?? 0);
  const confidence: SiteTypeGuess["confidence"] = top[1] >= 6 && gap >= 3 ? "high" : top[1] >= 3 && gap >= 2 ? "medium" : "low";
  const signals = fired
    .filter((s) => s.type === top[0])
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map((s) => s.label);
  const guess: SiteTypeGuess = { type: top[0], confidence, signals };
  if (second && second[1] >= 2) guess.runnerUp = second[0];
  return { guess: withDetails(guess, facts), scores };
}

function withDetails(guess: SiteTypeGuess, facts: Fact[]): SiteTypeGuess {
  const g: SiteTypeGuess = { ...guess };
  delete g.subtype;
  delete g.multiVendor;
  const subs = (SITE_SUBTYPES as Record<string, readonly SiteSubtype[]>)[g.type];
  if (subs) {
    const scores = (facts.find((f) => f.id === "scout.subtype_scores")?.value ?? {}) as Record<string, number>;
    const [best, second] = subs.map((s) => [s, scores[s] ?? 0] as const).sort((a, b) => b[1] - a[1]);
    // A tie is no evidence for either sub-type, so none is named.
    if (best && best[1] > 0 && best[1] !== second?.[1]) g.subtype = best[0];
  }
  if (g.type === "marketplace-travel-hospitality") {
    const hits = (facts.find((f) => f.id === "scout.signal_hits")?.value ?? []) as string[];
    g.multiVendor = hits.includes("mkt_supply_cta");
  }
  return g;
}

const ALL_SUBTYPES = [...new Set(Object.values(SITE_SUBTYPES).flat())] as [SiteSubtype, ...SiteSubtype[]];
const LlmAnswer = z.object({
  type: z.enum(SITE_TYPES),
  subtype: z.enum(ALL_SUBTYPES).nullable().optional(),
  confidence: z.enum(["high", "medium", "low"]),
  quotes: z.array(z.string()).max(3).default([]),
});

const SYSTEM = `You are Scout, the classifier in a website audit. Decide what kind of site this is from the page content supplied, not from anything you remember about the domain. Choose exactly one type from this closed list:
${SITE_TYPES.map((t) => `- ${t}: ${SITE_TYPE_LABELS[t]}`).join("\n")}
Sub-types exist only for education-edtech (platform, institution) and local-services (clinic, trades, restaurant, salon-spa, law-accounting); otherwise use null. Classify by the dominant pattern when signals are mixed. Use "other" when none fits. Support your choice with up to three short quotes copied exactly from the page evidence.`;

async function interpret({ facts }: { facts: Fact[] }, llm?: LlmClient): Promise<RoomResult> {
  const { guess: rules, scores } = ruleGuess(facts);
  let guess = rules;
  let usedLlm = false;
  let degraded: RoomResult["degraded"];
  const notes: string[] = [];
  const excerpt = String(facts.find((f) => f.id === "scout.excerpt")?.value ?? "");
  const words = Number(facts.find((f) => f.id === "scout.word_count")?.value ?? 0);
  let accepted: string[] = [];

  if (llm && rules.confidence !== "high") {
    const candidates = scores.slice(0, 3).map(([t, s]) => `${t} (rule score ${s})`).join(", ") || "none";
    const r = await llm.json({
      system: SYSTEM,
      task: `The rules found these candidates: ${candidates}. Pick the site type.
Answer with {"type":"<one id from the list>","subtype":"<sub-type id or null>","confidence":"high|medium|low","quotes":["<exact page quote>"]}.
Example: {"type":"local-services","subtype":"clinic","confidence":"medium","quotes":["Book your dental check-up in Leeds"]}`,
      // Page text (title, description, headline, menu, schema types) reaches the model only inside
      // the evidence block; <facts> holds code-derived values.
      facts: facts.filter((f) => f.source !== "html" && f.source !== "rendered"),
      evidence: excerpt,
      schema: LlmAnswer,
      maxTokens: 300,
    });
    if (r.ok) {
      const quotes = r.data.quotes.filter((q) => q.length <= 160 && isVerbatim(q, excerpt)).slice(0, 3);
      accepted = quotes;
      const quoted = quotes.map((q) => `Page says "${q}"`);
      if (r.data.type === rules.type) {
        usedLlm = true;
        guess = { ...rules, confidence: rules.confidence === "low" && quotes.length ? "medium" : rules.confidence, signals: [...rules.signals, ...quoted].slice(0, 3) };
      } else if (quotes.length) {
        // The model read the content and named a different type with page evidence: follow it, keep
        // the rules' pick as the runner-up so the visitor can switch back.
        usedLlm = true;
        const ruleSignals = SIGNALS.filter((s) => s.type === r.data.type && ((facts.find((f) => f.id === "scout.signal_hits")?.value ?? []) as string[]).includes(s.id)).map((s) => s.label);
        guess = withDetails(
          {
            type: r.data.type,
            confidence: r.data.confidence === "high" ? "medium" : r.data.confidence,
            signals: [...ruleSignals, ...quoted].slice(0, 3),
            ...(rules.type !== "other" ? { runnerUp: rules.type } : {}),
          },
          facts,
        );
        const sub = r.data.subtype ?? undefined;
        if (sub && (SITE_SUBTYPES as Record<string, readonly string[]>)[guess.type]?.includes(sub)) guess.subtype = sub;
      } else notes.push("The AI second opinion gave no quote from the page, so the rule-based guess stands.");
    } else {
      degraded = { reason: "llm_unavailable", detail: `The rule-based guess stands; the AI second opinion was unavailable (${r.detail}).` };
    }
  }

  if (words < 60) notes.push("The server HTML has very little text, so the guess leans on metadata and links. The page may build its content with JavaScript.");
  if (guess.runnerUp && guess.confidence !== "high") notes.push(`Close second: ${SITE_TYPE_LABELS[guess.runnerUp]}. If that fits better, switch the type and the benchmark re-renders.`);

  const label = guess.subtype ? `${SITE_TYPE_LABELS[guess.type]} (${SUBTYPE_LABELS[guess.subtype]})` : SITE_TYPE_LABELS[guess.type];
  const finding: Finding = {
    id: "scout.site_type",
    room: "scout",
    kind: "advisory",
    title: guess.type === "other" ? "No listed site type fits this page clearly" : `This looks like a ${label} site`.slice(0, 90),
    severity: "info",
    status: "measured",
    confidence: guess.confidence === "high" ? "confirmed" : guess.confidence === "medium" ? "likely" : "hypothesis",
    // Each quote the guess uses cites the fact it was found in, so its source can be checked.
    factIds: [
      ...new Set([
        "scout.signal_hits",
        "scout.schema_types",
        "scout.title",
        ...(guess.signals.some((g) => g.startsWith("Page says")) ? accepted.map((q) => quoteSource(facts, q)) : []),
      ]),
    ].filter((id) => facts.some((f) => f.id === id)),
    target: "site_type",
    action: "keep",
    effort: "hours",
    impact: "low",
    recommendation:
      guess.type === "other"
        ? "Check the site type shown and pick the closest category if one fits; the benchmark then uses that category's playbook."
        : `Deciding signals: ${guess.signals.join("; ") || "none"}. If this is not a ${label} site, switch the type so the benchmark compares you with the right sites.`,
  };

  return {
    room: "scout",
    score: null,
    outOf: 100,
    scoreLabel: "Site type",
    working: null,
    findings: finding.factIds.length ? [finding] : [],
    notes,
    ...(degraded ? { degraded } : {}),
    siteType: guess,
    usedLlm,
  };
}

// The most specific page-text fact holding the quote; the excerpt holds every accepted quote.
function quoteSource(facts: Fact[], quote: string): string {
  for (const id of ["scout.title", "scout.meta_description", "scout.h1", "scout.nav_labels"]) {
    const v = facts.find((f) => f.id === id)?.value;
    const text = typeof v === "string" ? v : Array.isArray(v) ? v.join(" | ") : "";
    if (text && isVerbatim(quote, text)) return id;
  }
  return "scout.excerpt";
}

export const room: Room = {
  id: "scout",
  collect,
  interpret,
};

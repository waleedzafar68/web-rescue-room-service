// Relevance (PLAN step 6). Three definitions of relevance the app can build without a query log:
// self-consistency (title, H1, description and body agree; overlap computed in code), intent fit
// (does the page deliver what its title promises; a code heuristic, refined by the LLM) and purpose
// fit (is the page on-topic for the site type; LLM only). Code turns the three answers into the
// 0 to 3 verdict; the model never returns a number. No donor scores page against purpose, so the
// scale and prompt are this app's own.

import { load, type CheerioAPI } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { z } from "zod";
import type { Fact, FactValue, Finding, LlmClient, Room, RoomResult, ScoreLine, SiteTypeGuess } from "@/lib/contracts";
import { isVerbatim } from "@/lib/llm";
import { isHomePage, pageH1s } from "@/lib/collect/headline";
import { emptyStateIn, extractMain, IMAGE_NOT_IN_HTML, looksEnglish, mainImageInHtml, PARTIAL_HTML } from "../content/signals";
import { headlineOf } from "../coach/extract";
import { blockText } from "../scout/text";
import { lcpSnippet } from "../speed";
import { ADDRESSES_AGENTS, LINK_LIKE, firstWords, shareIn, sharedTerms, terms, topTerms, wordCount } from "./terms";

type Answer = "yes" | "partly" | "no";
type Intent = "pricing" | "transactional" | "commercial" | "navigational" | "informational";

// Intent marker word sets adapted from Agentic-SEO-Skill scripts/content_intent_matcher.py, MIT.
// "pricing" is split out of commercial/transactional because it has a checkable deliverable.
const INTENT_MARKERS: [Intent, RegExp][] = [
  ["pricing", /\b(pricing|prices?|costs?|fees|coupon)\b/g],
  ["transactional", /\b(buy|order|download|demo|trial|quote|book|booking|subscribe|shop)\b/g],
  ["commercial", /\b(best|top|reviews?|compare|comparison|alternatives?|vs)\b/g],
  ["navigational", /\b(login|log in|sign in|support|docs|documentation|contact|about|portal|dashboard)\b/g],
  ["informational", /\b(what|how|why|guide|tutorial|learn|examples?|definition|checklist|tips)\b/g],
];

const PRICE = /(?:[$£€¥₹]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:usd|eur|gbp|aud|cad|dollars|euros|pounds)\b|\/\s?(?:mo|month|yr|year)\b|\bper (?:month|year|user|hour|night|person)\b)/i;
const CTA = /\b(buy|order|book|download|demo|trial|quote|subscribe|sign up|get started|start|add to (?:cart|bag|basket)|checkout|call|contact|enquire|reserve|donate|apply|register|shop)\b/i;

// Kinds of offer, and a sentence that says which one the customer gets (first-visit offer check).
const OFFER_KINDS = [/\b(software|apps?|platform|tools?|dashboard|plugin)\b/i, /\b(services?|consulting|consultancy|done[- ]for[- ]you|managed)\b/i, /\b(products?|equipment|hardware|devices?|kits?|machines?)\b/i, /\b(training|courses?|workshops?|coaching)\b/i];
// "For ..." openings that name no customer ("For more information", "For over 20 years").
const NOT_AUDIENCE = /^for\s+(?:more|over|a|an|the|example|instance|details|information|sale|free|our|years)\b/i;
const OFFER_STATED =/\b(?:is|are|it[’']s|we[’']re|we are)\s+(?:an?\s+|the\s+|your\s+)?(?:[\p{L}-]+\s+){0,4}(software|apps?|platform|tools?|services?|agency|consultancy|marketplace|shop|store|studio|firm)\b/iu;
// Site types that sell to a customer, where "who is it for" and "what do I buy" are fair questions.
// Not "other": it is also what a site gets when the classifier times out.
const FIRST_VISIT_TYPES = ["saas-software", "local-services", "portfolio-agency"];

const clean = (s: string | undefined | null) => (s ?? "").replace(/\s+/g, " ").trim();
const cut = (s: string, n = 300) => (s.length > n ? s.slice(0, n) : s);

// The text right under the headline: the rest of a long H1, then up to two text blocks after it of
// any kind (a subhead is often an h2, a div or a span, not a paragraph), stopping at the first link
// or button or at the next heading. Nav and footer are skipped.
const TEXT_BLOCK = "p, div, span, li, h2, h3, h4, h5, h6, strong, em, small, blockquote";
const HOLDS_BLOCKS = "p, div, ul, ol, li, h1, h2, h3, h4, h5, h6, section, article, header, footer, nav, form, table";
export function underHeadline($: CheerioAPI, h1: Element, rest: string): string[] {
  const out = rest ? [rest.slice(0, 300)] : [];
  const all = $("*").toArray();
  const inside = new Set<AnyNode>($(h1).find("*").toArray());
  const taken: AnyNode[] = [];
  for (const el of all.slice(all.indexOf(h1) + 1)) {
    if (out.length >= 2) break;
    const $el = $(el);
    if (inside.has(el) || $el.closest("nav, footer, script, style, noscript, template, [aria-hidden='true']").length) continue;
    if ($el.parents().toArray().some((p) => taken.includes(p))) continue;
    if ($el.is("a[href], button, input[type=submit i], input[type=button i]")) break;
    if ($el.is("h2, h3, h4, h5, h6") && out.length) break;
    if (!$el.is(TEXT_BLOCK) || $el.find(HOLDS_BLOCKS).length) continue;
    const t = clean($el.text());
    if (wordCount(t) < 2) continue;
    out.push(t.slice(0, 300));
    taken.push(el);
  }
  return out;
}

function fact(id: string, value: FactValue, label: string, source: Fact["source"] = "html", evidence?: string): Fact {
  return evidence ? { id, value, source, label, evidence: cut(evidence) } : { id, value, source, label };
}

export const room: Room = {
  id: "relevance",

  async collect(ctx): Promise<Fact[]> {
    const html = ctx.renderedHtml ?? ctx.html; // the page as a visitor's browser shows it, when a render ran
    const $ = load(html);
    const title = clean($("title").first().text());
    // The first H1 of the page itself with text (not one in a cookie pop-up), read as the coach reads
    // it (a <br> is a space, a repeated copy is dropped).
    const h1El = pageH1s($).find((el) => clean($(el).text()));
    const h1InDialogOnly = !h1El && $("h1").toArray().some((el) => clean($(el).text()));
    const head = h1El ? headlineOf($, h1El) : { headline: "", rest: "" };
    const h1 = head.headline || null;
    const subline = h1El ? underHeadline($, h1El, head.rest).join(" ") || null : null;
    const description = clean($('meta[name="description" i]').attr("content")) || null;
    const headings = $("h2,h3")
      .map((_, el) => clean($(el).text()))
      .get()
      .filter(Boolean)
      .slice(0, 8);
    // Main text (Defuddle, else strip-tags) without the headline, so the H1 cannot vouch for the title.
    const extracted = await extractMain(html, ctx.finalUrl);
    const main = extracted.text;
    const h1Lines = new Set(h1El ? [h1, clean($(h1El).text()), ...blockText(h1El).split("\n")] : []);
    const body = h1 ? main.split("\n").filter((l) => !h1Lines.has(l)).join("\n") : main;
    const words = wordCount(body);
    const top = topTerms(body, 8);

    const facts: Fact[] = [
      fact("rel.title", title || null, "Page title", "html", title),
      fact("rel.h1", h1, "Main headline (first H1)", "html", h1 ?? undefined),
      fact("rel.h1_in_dialog_only", h1InDialogOnly, "The page's only main heading (H1) is inside a pop-up"),
      fact("rel.meta_description", description, "Meta description", "html", description ?? undefined),
      fact("rel.headings", headings, "First subheadings (H2, H3)"),
      fact("rel.body_word_count", words, "Words of body text in the server HTML"),
      fact("rel.top_body_terms", top, "Words the page text uses most"),
      fact("rel.page_excerpt", cut(firstWords(body, 400), 3000), "Opening text of the page"),
      fact("rel.subline", subline, "Line under the headline", "html", subline ?? undefined),
      fact("rel.is_home_page", isHomePage(ctx), "Audited page is the home page", "derived"),
      fact("rel.reads_english", looksEnglish($("html").attr("lang")?.trim() || null, body), "Text reads as English", "derived"),
    ];
    const psi = await ctx.psi;
    const snippet = psi.ok ? lcpSnippet(psi) : null;
    facts.push(fact("rel.main_image_in_html", mainImageInHtml(html, snippet), "The largest image Google's test browser showed is in the server HTML", "derived", snippet ? /alt="([^"]*)"/i.exec(snippet)?.[1] : undefined));
    // The whole visible text: the extractor drops a short list line such as "( 0 cabins )".
    const empty = emptyStateIn(html);
    facts.push(fact("rel.empty_state", empty, "A line of the server HTML that reads as an empty list (\"0 results\", \"Loading\")", "html", empty ?? undefined));
    // The excerpt drops menus and link lists, so their labels go to the model separately.
    const labels: string[] = [];
    for (const el of $("a[href], button").toArray()) {
      if (labels.length >= 40) break;
      const t = clean(blockText(el, true));
      if (t && t.length <= 60 && !labels.includes(t)) labels.push(t);
    }
    facts.push(fact("rel.link_labels", labels, "Links and buttons on the page (first 40)"));

    const measurable = words >= 30;
    if (measurable) {
      const lead = top.slice(0, 5);
      facts.push(
        fact("rel.title_terms_in_body", title ? shareIn(title, body) : null, "Share of title words found in the page text", "derived"),
        fact("rel.h1_title_shared_terms", h1 ? sharedTerms(h1, `${title} ${lead.join(" ")}`) : [], "Words the headline shares with the title or main topic", "derived"),
        fact("rel.description_terms_in_body", description ? shareIn(description, body) : null, "Share of description words found in the page text", "derived"),
        fact("rel.title_has_top_term", lead.some((t) => terms(`${title} ${h1 ?? ""}`).includes(t)), "Title or headline uses one of the five most-used words", "derived"),
      );
    }

    // Intent: what the title and headline promise, and whether the page shows the deliverable.
    const promise = `${title} ${h1 ?? ""}`.toLowerCase();
    const hit = INTENT_MARKERS.map(([intent, re]) => [intent, [...new Set(promise.match(re) ?? [])]] as const).find(([, m]) => m.length);
    facts.push(fact("rel.title_intent", hit?.[0] ?? null, "What the title promises (intent)", "derived"));
    // A near-empty server page (often client-rendered) cannot show whether the promise is kept.
    if (hit && measurable) {
      const [intent, markers] = hit;
      const subheads = $("h2,h3").length;
      let delivered: Answer;
      let evidence: string | undefined;
      if (intent === "pricing") {
        const m = body.match(PRICE);
        delivered = m ? "yes" : "no";
        evidence = m ? body.split("\n").find((l) => PRICE.test(l)) : undefined;
      } else if (intent === "transactional") {
        const cta = $("a,button,input[type=submit]")
          .map((_, el) => clean($(el).text() || $(el).attr("value")))
          .get()
          .find((t) => t && t.length <= 60 && CTA.test(t));
        delivered = cta || $("form").length || $('a[href^="tel:"]').length ? "yes" : "no";
        evidence = cta;
      } else if (intent === "commercial") {
        delivered = $("table").length || subheads >= 3 ? "yes" : subheads >= 1 ? "partly" : "no";
      } else if (intent === "navigational") {
        const word = markers[0].split(" ")[0];
        const link = $("a,button")
          .map((_, el) => clean($(el).text()))
          .get()
          .find((t) => t && t.length <= 60 && t.toLowerCase().includes(word));
        delivered = link || $('input[type="password"],a[href^="tel:"],a[href^="mailto:"]').length ? "yes" : "no";
        evidence = link;
      } else {
        delivered = words >= 300 && subheads >= 2 ? "yes" : words >= 150 ? "partly" : "no";
      }
      facts.push(
        fact("rel.intent_markers", [...markers], "Promise words found in the title or headline", "derived", title || undefined),
        fact("rel.intent_delivered", delivered, "Page shows what the title promises (code check)", "derived", evidence),
      );
    }
    return facts;
  },

  async interpret({ facts, siteType }, llm): Promise<RoomResult> {
    const by = new Map(facts.map((f) => [f.id, f]));
    const val = (id: string) => by.get(id)?.value;
    const have = (...ids: string[]) => ids.filter((id) => by.has(id));
    const findings: Finding[] = [];
    const notes: string[] = [];
    const add = (f: Omit<Finding, "room" | "status"> & { status?: Finding["status"] }) =>
      findings.push({ room: "relevance", status: "measured", ...f, factIds: have(...f.factIds) });

    const title = String(val("rel.title") ?? "");
    const h1 = (val("rel.h1") as string | null) ?? null;
    const description = (val("rel.meta_description") as string | null) ?? null;
    const excerpt = String(val("rel.page_excerpt") ?? "");
    const subline = (val("rel.subline") as string | null) ?? null;
    const headings = Array.isArray(val("rel.headings")) ? (val("rel.headings") as string[]) : [];
    const labels = Array.isArray(val("rel.link_labels")) ? (val("rel.link_labels") as string[]) : [];
    // What a visitor sees: never the title or the description, which are not shown on the page.
    const visible = [h1, subline, ...headings, excerpt].filter(Boolean).join("\n");
    // Every text the prompt supplied, so a quote copied from any of it is on the page.
    const pageText = [title, description ?? "", visible].join("\n");
    // The largest image Google's browser showed is not in the server HTML. With a line that reads as
    // an empty list as well, the text is incomplete too, and the page is not judged from it;
    // otherwise it is judged as sent, with a note.
    const imageMissing = val("rel.main_image_in_html") === false;
    const partial = imageMissing && typeof val("rel.empty_state") === "string";
    const type = siteType?.type ?? "other";
    const gate = val("rel.reads_english") === true && FIRST_VISIT_TYPES.includes(type);
    if (imageMissing) notes.push(partial ? PARTIAL_HTML : IMAGE_NOT_IN_HTML);

    // 1. Self-consistency, from code overlap.
    let consistency: Answer | null = null;
    // The overlap verdict before a missing headline caps it: only a real overlap gap backs a purpose reading.
    let overlap: Answer | null = null;
    let allAgree = false;
    const titleShare = val("rel.title_terms_in_body") as number | null | undefined;
    if (titleShare !== undefined && titleShare !== null) {
      const descShare = val("rel.description_terms_in_body") as number | null;
      const h1Shared = (val("rel.h1_title_shared_terms") as string[]) ?? [];
      const signals = [titleShare >= 0.5, h1 !== null && h1Shared.length > 0, val("rel.title_has_top_term") === true];
      if (descShare !== null) signals.push(descShare >= 0.34);
      const ok = signals.filter(Boolean).length;
      // One disagreeing signal out of four still reads as consistent.
      consistency = ok / signals.length >= 0.75 ? "yes" : ok / signals.length >= 0.5 ? "partly" : "no";
      overlap = partial ? null : consistency;
      if (!h1 && consistency === "yes") consistency = "partly"; // no headline cannot be fully consistent
      allAgree = ok === signals.length;
      if (partial) consistency = null;

      if (titleShare < 0.5 && !partial)
        add({
          id: "relevance.title_body_mismatch",
          kind: "issue",
          title: "Most words in the page title do not appear in the page text",
          severity: titleShare < 0.25 ? "medium" : "low",
          confidence: "confirmed",
          factIds: ["rel.title", "rel.title_terms_in_body", "rel.top_body_terms"],
          target: "title_tag",
          action: "change",
          effort: "hours",
          impact: "medium",
          recommendation: `Rewrite the title around what the page is actually about; its text uses words like ${listTerms(val("rel.top_body_terms"))} most.`,
          evidence: title ? [cut(title, 200)] : undefined,
        });
      if (!h1) {
        const inPopup = val("rel.h1_in_dialog_only") === true;
        add({
          id: "relevance.h1_missing",
          kind: "issue",
          title: inPopup ? "The page's only main heading (H1) is inside a pop-up, not in the page itself" : "No main headline (H1) says what the page is about",
          severity: "medium",
          confidence: "confirmed",
          factIds: inPopup ? ["rel.h1", "rel.h1_in_dialog_only"] : ["rel.h1"],
          target: "headings",
          action: "add",
          effort: "hours",
          impact: "medium",
          recommendation: inPopup
            ? "Add one H1 headline in the page itself that names what the page offers, and give the pop-up's title a lower heading level."
            : "Add one H1 headline at the top that names what the page offers, using the same words as the title.",
        });
      }
      else if (!h1Shared.length)
        add({
          id: "relevance.headline_off_topic",
          kind: "issue",
          title: "The main headline shares no words with the title or the page's main topic",
          severity: "low",
          confidence: "likely",
          factIds: ["rel.h1", "rel.title", "rel.h1_title_shared_terms"],
          target: "headline",
          action: "change",
          effort: "hours",
          impact: "medium",
          recommendation: "Make the headline say plainly what the page offers, reusing the key words from the title.",
          evidence: [cut(h1, 200)],
        });
      if (descShare !== null && descShare < 0.34 && !partial)
        add({
          id: "relevance.description_mismatch",
          kind: "issue",
          title: "The meta description talks about things the page text does not cover",
          severity: "low",
          confidence: "likely",
          factIds: ["rel.meta_description", "rel.description_terms_in_body"],
          target: "meta_description",
          action: "change",
          effort: "hours",
          impact: "low",
          recommendation: "Rewrite the description as a one-sentence summary of what is on this page.",
          evidence: description ? [cut(description, 200)] : undefined,
        });
      // Praise only when every signal agrees, so it never sits beside a disagreement it ignored.
      if (consistency === "yes" && allAgree)
        add({
          id: "relevance.consistent",
          kind: "strength",
          title: "Title, headline, description and page text all talk about the same thing",
          severity: "info",
          confidence: "confirmed",
          factIds: ["rel.title_terms_in_body", "rel.h1_title_shared_terms", "rel.title_has_top_term"],
          target: "page_intent",
          action: "keep",
          effort: "hours",
          impact: "low",
          recommendation: "Keep the title, headline and text aligned when you edit the page.",
        });
    } else if (!title) {
      notes.push("The page has no title to compare with its text (Searchability reports the missing title).");
    } else {
      notes.push("The server HTML has too little text to compare with the title; the page may need JavaScript to show its content.");
    }

    // 2 and 3. Intent fit (code heuristic) and purpose fit, refined by one optional LLM call.
    let intent: Answer | null = partial ? null : ((val("rel.intent_delivered") as Answer | undefined) ?? null);
    let intentBy: "code" | "llm" = "code";
    let purpose: Answer | null = null;
    let intentQuote = "";
    let purposeQuote = "";
    let intentFix = "";
    let purposeFix = "";
    let usedLlm = false;
    // A near-empty server page (often client-rendered) gives the model nothing fair to judge; that is
    // the page's limit, reported as low coverage, not a missing model.
    const thin = !!llm && (Number(val("rel.body_word_count") ?? 0) < 30 || partial);
    let llmDetail = partial
      ? PARTIAL_HTML
      : thin
        ? "The page has too little text for a fair AI reading, so purpose fit was not judged and intent fit is a code check."
        : "No AI model was available, so purpose fit was not judged and intent fit is a code check.";
    let audienceQuote = "";
    const top = `${h1 ?? ""} ${subline ?? ""}`.trim();
    // The top already names someone: "for groomers", or a place ("in Leeds") the prompt counts as an audience.
    const named = /\bfor\s+\p{L}/iu.test(top) || /\b(?:in|near|across|around)\s+\p{Lu}/u.test(top);
    let offerQuotes: string[] = [];
    let confirmed = false; // the model found both who it is for (in the headline) and the offer

    if (llm && !thin) {
      const r = await askLlm(llm, facts, evidenceBlock({ title, description, h1, subline, excerpt, labels }), siteType);
      if (r.ok) {
        const okQuote = (a: { verdict: Answer; quote: string }) =>
          a.quote ? isVerbatim(a.quote, pageText) && !ADDRESSES_AGENTS.test(a.quote) : a.verdict === "no";
        // Every purpose verdict, "no" included, needs a quote.
        const purposeQuoted = !!r.data.purpose.quote && okQuote(r.data.purpose);
        // A "yes" rests on words the visitor sees, never the title or the search description alone.
        const purposeSeen = r.data.purpose.verdict !== "yes" || isVerbatim(r.data.purpose.quote, visible);
        if (purposeQuoted && purposeSeen) {
          purpose = r.data.purpose.verdict;
          purposeQuote = r.data.purpose.quote;
        }
        // Overriding a code-measured intent answer needs a quoted span. "none-promised" (a brand name
        // or slogan title) leaves intent unmeasured; partly or no needs the promise quoted from the
        // title or headline, so a "no" cannot rest on a promise the page never made.
        const ia = r.data.intent;
        // A promise that is the whole title, where code found no promise word, is a brand name or slogan.
        const whole = (t: unknown) => typeof t === "string" && t.trim().toLowerCase() === ia.promise.trim().toLowerCase();
        const promiseOk =
          !!ia.promise.trim() &&
          [val("rel.title"), val("rel.h1")].some((t) => typeof t === "string" && isVerbatim(ia.promise, t)) &&
          !(val("rel.title_intent") == null && whole(val("rel.title")));
        if (ia.verdict !== "none-promised" && (ia.verdict === "yes" || promiseOk) && okQuote({ verdict: ia.verdict, quote: ia.quote }) && (intent === null || ia.quote)) {
          intent = ia.verdict;
          intentQuote = ia.quote;
          intentBy = "llm";
        }
        const clean = (m: string) => (ADDRESSES_AGENTS.test(m.trim()) || LINK_LIKE.test(m) || m.trim().length > 200 ? "" : m.trim());
        intentFix = clean(ia.fix);
        purposeFix = clean(r.data.purpose.fix);
        // First visit: who the page is for and what is on offer, each held to code checks on the quotes.
        const fv = r.data.firstVisit;
        // The prompt shows the link labels too, so a quote copied from one is on the page.
        const seen = (q: string) => !!q && (isVerbatim(q, visible) || labels.some((l) => isVerbatim(q, l))) && !ADDRESSES_AGENTS.test(q);
        if (fv && gate) {
          const q = (fv.audience?.quote ?? "").trim();
          if (val("rel.is_home_page") === true && h1 && fv.audience?.where === "later" && wordCount(q) <= 12 && seen(q) && !isVerbatim(q, top) && !sharedTerms(q, top).length && !named)
            audienceQuote = q;
          const kept = (fv.offer?.quotes ?? []).slice(0, 2).map((x) => x.trim()).filter(seen);
          if (fv.offer?.verdict === "unclear" && kept.length && OFFER_KINDS.filter((re) => kept.some((x) => re.test(x))).length >= 2 && !OFFER_STATED.test(visible))
            offerQuotes = kept;
          confirmed = fv.audience?.where === "headline" && !!q && isVerbatim(q, top) && fv.offer?.verdict === "clear" && kept.length > 0;
        }
        usedLlm = purpose !== null || intentBy === "llm" || !!audienceQuote || offerQuotes.length > 0 || confirmed;
        if (!usedLlm)
          llmDetail = r.data.purpose.quote && !okQuote(r.data.purpose)
            ? "The AI quoted words about the page's purpose that are not on the page, so its answer was set aside."
            : purposeQuoted && !purposeSeen
              ? "The AI's proof that the page fits came from the title or search description, which visitors do not see, so its answer was set aside."
              : "The AI answer quoted text that is not on the page, so it was set aside.";
      } else llmDetail = r.detail;
    }
    // Code backstops for the first visit, on lines code can read itself: a "For ..." line soon after a
    // headline that names no one, and a short opening line that names two kinds of offer.
    let audienceByCode = false;
    let offerByCode = false;
    if (gate && !partial && !confirmed) {
      const head = excerpt.split("\n").slice(0, 15).map((l) => l.trim());
      // The excerpt keeps a banner above the headline, so only lines after the line under it count;
      // with no line under the headline to place it by, code does not guess.
      const start = subline ? head.findIndex((l) => !!l && isVerbatim(l, subline)) : -1;
      const line = start < 0 ? undefined : head.slice(start + 1).find(
        (l) => /^for\s+\p{L}/iu.test(l) && !NOT_AUDIENCE.test(l) && wordCount(l) <= 12 && !isVerbatim(l, top) && !sharedTerms(l, top).length && !ADDRESSES_AGENTS.test(l),
      );
      if (!audienceQuote && val("rel.is_home_page") === true && h1 && !named && line) {
        audienceQuote = line;
        audienceByCode = true;
      }
      // Software beside a service or training, the mix the advice names; "products and services" is ordinary wording.
      const mixed = head.filter((l) => wordCount(l) <= 14 && OFFER_KINDS[0].test(l) && (OFFER_KINDS[1].test(l) || OFFER_KINDS[3].test(l))).slice(0, 2);
      if (!offerQuotes.length && !OFFER_STATED.test(visible) && mixed.length) {
        offerQuotes = mixed;
        offerByCode = true;
      }
    }
    const byModel = confirmed || (!!audienceQuote && !audienceByCode) || (offerQuotes.length > 0 && !offerByCode);
    const fvBy = audienceByCode || offerByCode ?(byModel ? "AI and code reading with quotes" : "code reading of the wording") : "AI reading with quotes";
    const untested = (byCode: boolean) => (byCode ? "This is a code reading of the wording, not tested with visitors." : "This is an untested model judgement of the wording.");

    const intentFacts = ["rel.title_intent", "rel.intent_markers", "rel.intent_delivered", "rel.page_excerpt"];
    if (intent === "no" || intent === "partly") {
      const promised = val("rel.title_intent");
      add({
        id: "relevance.intent_unmet",
        kind: "issue",
        title: promised === "pricing" ? "The title mentions prices, but the page shows none" : "The page does not fully deliver what its title promises",
        severity: intent === "no" ? "medium" : "low",
        confidence: intentBy === "llm" ? "hypothesis" : "likely",
        factIds: intentFacts,
        target: "page_intent",
        action: "add",
        effort: "half-day",
        impact: "medium",
        recommendation: promised ? INTENT_FIX[promised as Intent] : intentFix || INTENT_FIX.informational,
        evidence: quotes(intentQuote),
      });
    }
    const firstVisitGaps = Number(!!audienceQuote) + Number(offerQuotes.length > 0);
    // A "partly" beside a first-visit finding would be a second row for the same charge.
    if (purpose === "no" || (purpose === "partly" && !firstVisitGaps)) {
      const backed = overlap === "no" || overlap === "partly";
      const fix = purposeFix || "Say in the headline and first paragraph what the site offers and who it is for.";
      add({
        id: "relevance.purpose_mismatch",
        kind: "issue",
        title: "The page's message does not clearly match what this kind of site is for",
        severity: purpose === "no" && backed ? "high" : "medium",
        confidence: backed ? "likely" : "hypothesis",
        factIds: ["rel.page_excerpt", "rel.title", "rel.h1", "rel.top_body_terms"],
        target: "page_purpose",
        action: "change",
        effort: "half-day",
        impact: "high",
        recommendation: backed ? fix : `${fix} This is an untested model judgement of the wording.`,
        evidence: quotes(purposeQuote),
      });
    }
    if (audienceQuote)
      add({
        id: "relevance.audience_below_headline",
        kind: "issue",
        title: "The headline and the line under it do not say who this is for",
        severity: "medium",
        confidence: "hypothesis", // the model's reading of where the customer is first named
        factIds: ["rel.h1", "rel.subline", "rel.page_excerpt", "rel.is_home_page", "rel.link_labels"],
        target: "headline",
        // add, not change: no add/keep pair opens a conflict with the coach's headline strengths.
        action: "add",
        effort: "hours",
        impact: "high",
        recommendation: `Your headline reads "${h1}". The first words that name your customer, "${audienceQuote}", come after the headline and the line under it. Say who it is for in the headline or the line right under it, for example "${h1} for [who it is for]". ${untested(audienceByCode)}`,
        evidence: quotes(h1 ?? "", audienceQuote),
      });
    if (offerQuotes.length)
      add({
        id: "relevance.offer_unclear",
        kind: "issue",
        title: "The opening does not make clear what a customer would actually buy",
        severity: "medium",
        confidence: "hypothesis",
        factIds: ["rel.page_excerpt", "rel.headings", "rel.title", "rel.link_labels"],
        target: "page_purpose",
        action: "change",
        effort: "hours",
        impact: "high",
        recommendation: `Near the top the page says "${offerQuotes[0]}"${offerQuotes[1] ? ` and "${offerQuotes[1]}"` : ""}, which names more than one kind of offer, and no sentence there says which one a customer gets. Add one line near the top that says what they buy: software they use themselves, a service you carry out for them, or both and how they fit together. ${untested(offerByCode)}`,
        evidence: quotes(...offerQuotes),
      });
    if (purpose === "yes" && !firstVisitGaps)
      add({
        id: "relevance.purpose_fit",
        kind: "strength",
        title: "The page clearly matches what this kind of site is for",
        severity: "info",
        confidence: "likely",
        factIds: ["rel.page_excerpt", "rel.title"],
        target: "page_purpose",
        action: "keep",
        effort: "hours",
        impact: "low",
        recommendation: "Keep the opening text focused on what the site offers.",
        evidence: quotes(purposeQuote),
      });

    // Code computes the verdict: each measured check earns an equal share of 3, partly earns half,
    // unmeasured checks leave the scale, and the total rounds down (the lower grade when unsure).
    const checks: [string, Answer | null, string[]][] = [
      ["Title, headline, description and text agree (code overlap)", consistency, ["rel.title_terms_in_body", "rel.h1_title_shared_terms", "rel.description_terms_in_body", "rel.title_has_top_term"]],
      [`Page delivers what its title promises (${intentBy === "llm" ? "AI judgement with quote" : "code check"})`, intent, intentFacts],
      ["Page fits what this kind of site is for (AI judgement with quote)", purpose, ["rel.page_excerpt", "rel.title"]],
      [
        `A first-time visitor can tell who it is for and what is on offer (${fvBy})`,
        firstVisitGaps === 2 ? "no" : firstVisitGaps === 1 ? "partly" : gate && confirmed ? "yes" : null,
        ["rel.h1", "rel.subline", "rel.page_excerpt"],
      ],
    ];
    const measured = checks.filter(([, a]) => a !== null).length;
    const share = measured ? 3 / measured : 0;
    const lines: ScoreLine[] = checks.map(([check, a, ids]) => ({
      check,
      result: a === null ? "not-measured" : a === "yes" ? "pass" : a === "partly" ? "partial" : "fail",
      points: a === null ? 0 : round2(share * VALUE[a]),
      outOf: a === null ? undefined : round2(share),
      factIds: have(...ids),
    }));
    // One measured check is not a verdict: it would scale a single line up to the whole 0 to 3.
    const one = measured === 1;
    const score = measured >= 2 ? Math.floor(lines.reduce((s, l) => s + l.points, 0) + 1e-9) : null;
    if (score !== null) notes.push(`Scale: ${LEVELS[score]}`);
    if (one) notes.push("Only one of four checks could run, so no verdict is shown.");
    const noVerdict = one ? "No verdict: only one of four checks could run" : "No verdict: none of the four checks could run";

    return {
      room: "relevance",
      score,
      outOf: 3,
      scoreLabel: score === null ? noVerdict : "Relevance verdict (0 to 3)",
      working: score === null
        ? null
        : {
            method: "Each measured check earns an equal share of 3 (yes full, partly half, no none); checks that could not run leave the scale, and the total rounds down.",
            lines,
          },
      findings: findings.filter((f) => f.factIds.length),
      notes,
      degraded: usedLlm ? undefined : { reason: thin || partial ? "low_coverage" : "llm_unavailable", detail: llmDetail },
      usedLlm,
    };
  },
};

const VALUE: Record<Answer, number> = { yes: 1, partly: 0.5, no: 0 };
const LEVELS = [
  "0 = the page is off-topic for the site or its own title.",
  "1 = related, but the page and its title or the site's purpose clearly disagree.",
  "2 = mostly fits, with a gap in what is promised, shown or made clear.",
  "3 = title, text, promise and site purpose all line up.",
];
const INTENT_FIX: Record<Intent, string> = {
  pricing: "Show prices or a starting price on the page, or remove the price wording from the title.",
  transactional: "Put one clear button for the action the title promises (book, buy, get a quote) near the top.",
  commercial: "Add the comparison the title promises: options side by side, with the differences spelled out.",
  navigational: "Make the link or form the title names (contact, sign in, support) visible near the top.",
  informational: "Answer the question the title asks in the first paragraph, then add the detail under subheadings.",
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const quotes = (...q: string[]) => {
  const out = q.filter(Boolean).map((s) => cut(s, 200));
  return out.length ? out : undefined;
};
function listTerms(v: FactValue | undefined): string {
  const t = Array.isArray(v) ? v.slice(0, 3).map((x) => `"${x}"`) : [];
  return t.length ? t.join(", ") : "its main topic";
}

// One fix per verdict, so the two findings never share one sentence.
const RelevanceAnswer = z.object({
  purpose: z.object({ verdict: z.enum(["yes", "partly", "no"]), quote: z.string().default(""), fix: z.string().default("") }),
  intent: z.object({ verdict: z.enum(["yes", "partly", "no", "none-promised"]), promise: z.string().default(""), quote: z.string().default(""), fix: z.string().default("") }),
  // Optional and lenient: an off-shape first-visit part is dropped, never the purpose and intent verdicts.
  firstVisit: z
    .object({
      audience: z.object({ where: z.enum(["headline", "later", "nowhere"]), quote: z.string().default("") }).optional().catch(undefined),
      offer: z.object({ verdict: z.enum(["clear", "unclear"]), quotes: z.array(z.string()).default([]) }).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

// The page evidence, labelled, so the model never takes the title or the description for visible text.
function evidenceBlock(p: { title: string; description: string | null; h1: string | null; subline: string | null; excerpt: string; labels: string[] }): string {
  return [
    `Title (browser tab and search results, not shown on the page): ${p.title || "(none)"}`,
    `Search description (not shown on the page): ${p.description || "(none)"}`,
    `Main headline: ${p.h1 || "(none)"}`,
    `Line under the headline: ${p.subline || "(none)"}`,
    `Visible text from the top of the page:\n${p.excerpt || "(none)"}`,
    `Links and buttons on the page: ${p.labels.join(" | ") || "(none)"}`,
  ].join("\n");
}

function askLlm(llm: LlmClient, facts: Fact[], evidence: string, siteType: SiteTypeGuess | null) {
  const st = siteType ?? { type: "other", confidence: "low", signals: [] };
  // Scout's signals can quote the page ('Page says "..."'); page text never goes in the system text.
  const signals = st.signals.filter((s) => !s.startsWith("Page says"));
  return llm.json({
    system: `You are the Relevance room. Judge two things about one web page, using a fixed scale: yes, partly or no.
purpose: does the page fit what this kind of site is for, and say so plainly to a first-time visitor? The site type from the classifier is "${st.type}"${st.subtype ? ` (${st.subtype})` : ""}, confidence ${st.confidence}${signals.length ? `, signals: ${signals.join("; ")}` : ""}.
intent: does the page deliver what its title and headline promise (a "pricing" title shows prices, a "book" title has a way to book, a "how to" title answers the question)? If the title and headline make no specific promise (a brand name, "Home", a slogan), answer "none-promised". Answer partly or no only when you can copy the promise exactly from the title or headline into "promise" and the page lacks it.
For purpose, when the evidence is thin or ambiguous, choose the lower answer. Quote the exact words from the page that show the fit or the mismatch.
Each "fix" is for the owner: one sentence telling them what to add or change for that verdict alone, starting with a verb, or empty when it is yes. It is not your reasoning.
${
      facts.some((f) => f.source === "rendered")
        ? "The text is the page after its scripts ran, as a visitor's browser shows it."
        : "The text is the HTML the server sent before any script ran. A list, count, price or result that looks empty or says zero may fill in later: never treat that alone as a mismatch."
    }
Then read the visible text as a first-time visitor who has never heard of this business and answer two more questions in "firstVisit". They are your reading of the wording, not test results. When unsure, give the answer that raises nothing.
audience: copy the first words in the visible text that name who the page is for (a trade, a kind of business, a place, a stage of life). "where" is "headline" when they are in the main headline or the line under it, "later" when they first appear further down, "nowhere" when the visible text never names the customer (leave the quote empty). "You", "everyone" and "teams" on their own name nobody.
offer: can the visitor tell what they would be buying: a product, software they use themselves, a service done for them, or a mix the page spells out? Answer "clear" with the words that say it, or "unclear" with one or two exact phrases that name different kinds of offer without saying which one the customer gets.
The title and the search description are not shown on the page. Quote them only as intent's "promise"; never in firstVisit, and never as the purpose quote for a yes.
The visible text leaves out menus and link lists; their labels are listed separately. Never say a link, service or contact route is missing when its label is listed.`,
    task: `Answer with {"purpose":{"verdict":"yes|partly|no","quote":"exact words from the page","fix":"one sentence starting with a verb, or empty"},"intent":{"verdict":"yes|partly|no|none-promised","promise":"exact words from the title or headline, or empty","quote":"exact words from the page","fix":"one sentence starting with a verb, or empty"},"firstVisit":{"audience":{"where":"headline|later|nowhere","quote":"exact words from the visible text, or empty"},"offer":{"verdict":"clear|unclear","quotes":["exact words from the visible text"]}}}.
Examples show the shape only; take every detail from this page. Example: {"purpose":{"verdict":"partly","quote":"Innovative solutions for tomorrow","fix":"Say in the headline what you make and who buys it."},"intent":{"verdict":"no","promise":"Prices","quote":"Call us for a quote","fix":"Show a starting price for each service, or take the word prices out of the title."},"firstVisit":{"audience":{"where":"later","quote":"For village pubs and cafes."},"offer":{"verdict":"clear","quotes":["A till app you set up yourself"]}}}`,
    facts: facts.filter((f) => f.id !== "rel.page_excerpt" && f.id !== "rel.link_labels"),
    evidence,
    schema: RelevanceAnswer,
    maxTokens: 600,
  });
}

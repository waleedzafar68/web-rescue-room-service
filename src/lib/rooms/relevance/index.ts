// Relevance (PLAN step 6). Three definitions of relevance the app can build without a query log:
// self-consistency (title, H1, description and body agree; overlap computed in code), intent fit
// (does the page deliver what its title promises; a code heuristic, refined by the LLM) and purpose
// fit (is the page on-topic for the site type; LLM only). Code turns the three answers into the
// 0 to 3 verdict; the model never returns a number. No donor scores page against purpose, so the
// scale and prompt are this app's own.

import { load } from "cheerio";
import { z } from "zod";
import type { Fact, FactValue, Finding, LlmClient, Room, RoomResult, ScoreLine, SiteTypeGuess } from "@/lib/contracts";
import { isVerbatim } from "@/lib/llm";
import { extractMain } from "../content/signals";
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

const clean = (s: string | undefined | null) => (s ?? "").replace(/\s+/g, " ").trim();
const cut = (s: string, n = 300) => (s.length > n ? s.slice(0, n) : s);

function fact(id: string, value: FactValue, label: string, source: Fact["source"] = "html", evidence?: string): Fact {
  return evidence ? { id, value, source, label, evidence: cut(evidence) } : { id, value, source, label };
}

export const room: Room = {
  id: "relevance",

  async collect(ctx): Promise<Fact[]> {
    const $ = load(ctx.html);
    const title = clean($("title").first().text());
    const h1 = clean($("h1").first().text()) || null;
    const description = clean($('meta[name="description" i]').attr("content")) || null;
    const headings = $("h2,h3")
      .map((_, el) => clean($(el).text()))
      .get()
      .filter(Boolean)
      .slice(0, 8);
    // Main text (Defuddle, else strip-tags) without the headline, so the H1 cannot vouch for the title.
    const main = (await extractMain(ctx.html, ctx.finalUrl)).text;
    const body = h1 ? main.split("\n").filter((l) => l !== h1).join("\n") : main;
    const words = wordCount(body);
    const top = topTerms(body, 8);

    const facts: Fact[] = [
      fact("rel.title", title || null, "Page title", "html", title),
      fact("rel.h1", h1, "Main headline (first H1)", "html", h1 ?? undefined),
      fact("rel.meta_description", description, "Meta description", "html", description ?? undefined),
      fact("rel.headings", headings, "First subheadings (H2, H3)"),
      fact("rel.body_word_count", words, "Words of body text in the server HTML"),
      fact("rel.top_body_terms", top, "Words the page text uses most"),
      fact("rel.page_excerpt", cut(firstWords(body, 400), 3000), "Opening text of the page"),
    ];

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
    const pageText = [title, h1 ?? "", description ?? "", excerpt].join("\n");

    // 1. Self-consistency, from code overlap.
    let consistency: Answer | null = null;
    const titleShare = val("rel.title_terms_in_body") as number | null | undefined;
    if (titleShare !== undefined && titleShare !== null) {
      const descShare = val("rel.description_terms_in_body") as number | null;
      const h1Shared = (val("rel.h1_title_shared_terms") as string[]) ?? [];
      const signals = [titleShare >= 0.5, h1 !== null && h1Shared.length > 0, val("rel.title_has_top_term") === true];
      if (descShare !== null) signals.push(descShare >= 0.34);
      const ok = signals.filter(Boolean).length;
      // One disagreeing signal out of four still reads as consistent.
      consistency = ok / signals.length >= 0.75 ? "yes" : ok / signals.length >= 0.5 ? "partly" : "no";
      if (!h1 && consistency === "yes") consistency = "partly"; // no headline cannot be fully consistent

      if (titleShare < 0.5)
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
      if (!h1)
        add({
          id: "relevance.h1_missing",
          kind: "issue",
          title: "No main headline (H1) says what the page is about",
          severity: "medium",
          confidence: "confirmed",
          factIds: ["rel.h1"],
          target: "headings",
          action: "add",
          effort: "hours",
          impact: "medium",
          recommendation: "Add one H1 headline at the top that names what the page offers, using the same words as the title.",
        });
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
      if (descShare !== null && descShare < 0.34)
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
      if (consistency === "yes")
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
    let intent: Answer | null = (val("rel.intent_delivered") as Answer | undefined) ?? null;
    let intentBy: "code" | "llm" = "code";
    let purpose: Answer | null = null;
    let intentQuote = "";
    let purposeQuote = "";
    let intentFix = "";
    let purposeFix = "";
    let usedLlm = false;
    // A near-empty server page (often client-rendered) gives the model nothing fair to judge; that is
    // the page's limit, reported as low coverage, not a missing model.
    const thin = !!llm && Number(val("rel.body_word_count") ?? 0) < 30;
    let llmDetail = thin
      ? "The page has too little text for a fair AI reading, so purpose fit was not judged and intent fit is a code check."
      : "No AI model was available, so purpose fit was not judged and intent fit is a code check.";

    if (llm && !thin) {
      const r = await askLlm(llm, facts, pageText, siteType);
      if (r.ok) {
        const okQuote = (a: { verdict: Answer; quote: string }) =>
          a.quote ? isVerbatim(a.quote, pageText) && !ADDRESSES_AGENTS.test(a.quote) : a.verdict === "no";
        if (okQuote(r.data.purpose)) {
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
        usedLlm = purpose !== null || intentBy === "llm";
        if (!usedLlm) llmDetail = "The AI answer quoted text that is not on the page, so it was set aside.";
      } else llmDetail = r.detail;
    }

    const intentFacts = ["rel.title_intent", "rel.intent_markers", "rel.intent_delivered", "rel.page_excerpt"];
    if (intent === "no" || intent === "partly") {
      const promised = val("rel.title_intent");
      add({
        id: "relevance.intent_unmet",
        kind: "issue",
        title: promised === "pricing" ? "The title mentions prices, but the page shows none" : "The page does not fully deliver what its title promises",
        severity: intent === "no" ? "medium" : "low",
        confidence: "likely",
        factIds: intentFacts,
        target: "page_intent",
        action: "add",
        effort: "half-day",
        impact: "medium",
        recommendation: promised ? INTENT_FIX[promised as Intent] : intentFix || INTENT_FIX.informational,
        evidence: quotes(intentQuote),
      });
    }
    if (purpose === "no" || purpose === "partly")
      add({
        id: "relevance.purpose_mismatch",
        kind: "issue",
        title: "The page's message does not clearly match what this kind of site is for",
        severity: purpose === "no" ? "high" : "medium",
        confidence: "likely",
        factIds: ["rel.page_excerpt", "rel.title", "rel.h1", "rel.top_body_terms"],
        target: "page_purpose",
        action: "change",
        effort: "half-day",
        impact: "high",
        recommendation: purposeFix || "Say in the headline and first paragraph what the site offers and who it is for.",
        evidence: quotes(purposeQuote),
      });
    else if (purpose === "yes")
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
    const score = measured ? Math.floor(lines.reduce((s, l) => s + l.points, 0) + 1e-9) : null;
    if (score !== null) notes.push(`Scale: ${LEVELS[score]}`);

    return {
      room: "relevance",
      score,
      outOf: 3,
      scoreLabel: "Relevance verdict (0 to 3)",
      working: score === null
        ? null
        : {
            method: "Each measured check earns an equal share of 3 (yes full, partly half, no none); checks that could not run leave the scale, and the total rounds down.",
            lines,
          },
      findings: findings.filter((f) => f.factIds.length),
      notes,
      degraded: usedLlm ? undefined : { reason: thin ? "low_coverage" : "llm_unavailable", detail: llmDetail },
      usedLlm,
    };
  },
};

const VALUE: Record<Answer, number> = { yes: 1, partly: 0.5, no: 0 };
const LEVELS = [
  "0 = the page is off-topic for the site or its own title.",
  "1 = related, but the page and its title or the site's purpose clearly disagree.",
  "2 = mostly fits, with a gap between what is promised and what is shown.",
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
});

function askLlm(llm: LlmClient, facts: Fact[], pageText: string, siteType: SiteTypeGuess | null) {
  const st = siteType ?? { type: "other", confidence: "low", signals: [] };
  // Scout's signals can quote the page ('Page says "..."'); page text never goes in the system text.
  const signals = st.signals.filter((s) => !s.startsWith("Page says"));
  return llm.json({
    system: `You are the Relevance room. Judge two things about one web page, using a fixed scale: yes, partly or no.
purpose: does the page fit what this kind of site is for, and say so plainly to a first-time visitor? The site type from the classifier is "${st.type}"${st.subtype ? ` (${st.subtype})` : ""}, confidence ${st.confidence}${signals.length ? `, signals: ${signals.join("; ")}` : ""}.
intent: does the page deliver what its title and headline promise (a "pricing" title shows prices, a "book" title has a way to book, a "how to" title answers the question)? If the title and headline make no specific promise (a brand name, "Home", a slogan), answer "none-promised". Answer partly or no only when you can copy the promise exactly from the title or headline into "promise" and the page lacks it.
For purpose, when the evidence is thin or ambiguous, choose the lower answer. Quote the exact words from the page that show the fit or the mismatch.
Each "fix" is for the owner: one sentence telling them what to add or change for that verdict alone, starting with a verb, or empty when it is yes. It is not your reasoning.`,
    task: `Answer with {"purpose":{"verdict":"yes|partly|no","quote":"exact words from the page","fix":"one sentence starting with a verb, or empty"},"intent":{"verdict":"yes|partly|no|none-promised","promise":"exact words from the title or headline, or empty","quote":"exact words from the page","fix":"one sentence starting with a verb, or empty"}}.
Examples show the shape only; take every detail from this page. Example: {"purpose":{"verdict":"partly","quote":"Innovative solutions for tomorrow","fix":"Say in the headline what you make and who buys it."},"intent":{"verdict":"no","promise":"Prices","quote":"Call us for a quote","fix":"Show a starting price for each service, or take the word prices out of the title."}}`,
    facts: facts.filter((f) => f.id !== "rel.page_excerpt"),
    evidence: pageText,
    schema: RelevanceAnswer,
    maxTokens: 300,
  });
}

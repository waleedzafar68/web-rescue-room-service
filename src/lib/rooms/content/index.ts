// Content (PLAN step 7). Code computes the signals (main text, readability band, spelling rate,
// byline, dates, about / contact / policy links, credential and first-hand terms) and answers the
// checklist questions those facts settle; one optional LLM call answers the rest yes / partly / no
// with a quoted span. The score is arithmetic in code (checklist.ts). Word floors, readability and
// freshness stay out of the score.

import { load } from "cheerio";
import { z } from "zod";
import type { Fact, FactValue, Finding, LlmClient, Room, RoomResult, ScoreLine, SiteTypeGuess } from "@/lib/contracts";
import { isHomePage } from "@/lib/collect/headline";
import { clipSentence } from "@/lib/findings";
import { isVerbatim } from "@/lib/llm";
import { finalScore } from "@/lib/score";
import { ADDRESSES_AGENTS, LINK_LIKE, shareIn, wordCount } from "../relevance/terms";
import { lcpSnippet } from "../speed";
import { CHECKLIST_METHOD, QUESTIONS, scoreChecklist, type Answer, type Judged, type QuestionId } from "./checklist";
import {
  byline,
  contactDetails,
  copyrightOwner,
  credentialTerms,
  externalCitations,
  extractMain,
  firstHandTerms,
  jsShellSignals,
  emptyStateIn,
  englishShare,
  IMAGE_NOT_IN_HTML,
  letterOpening,
  looksEnglish,
  mainImageInHtml,
  PARTIAL_HTML,
  pageDate,
  readability,
  readingBand,
  spelling,
  trustLinks,
} from "./signals";

const cut = (s: string, n = 300) => (s.length > n ? s.slice(0, n) : s);
// Words of the text, with a line of four or more words that repeats (a block printed several times) counted once.
function uniqueWordCount(text: string): number {
  const seen = new Set<string>();
  let n = 0;
  for (const line of text.split("\n")) {
    const w = wordCount(line);
    if (w >= 4 && seen.has(line)) continue;
    seen.add(line);
    n += w;
  }
  return n;
}
function fact(id: string, value: FactValue, label: string, source: Fact["source"] = "html", evidence?: string | null): Fact {
  return evidence ? { id, value, source, label, evidence: cut(evidence) } : { id, value, source, label };
}

const GOOGLE_GUIDE = "https://developers.google.com/search/docs/fundamentals/creating-helpful-content";

export const room: Room = {
  id: "content",

  async collect(ctx): Promise<Fact[]> {
    const html = ctx.renderedHtml ?? ctx.html; // the page as a visitor's browser shows it, when a render ran
    const $ = load(html);
    const main = await extractMain(html, ctx.finalUrl);
    const words = wordCount(main.text);
    const jsSignals = words < 50 ? jsShellSignals(html, $) : [];
    const lang = $("html").attr("lang")?.trim() || null;
    const english = looksEnglish(lang, main.text);
    const read = english ? readability(main.text) : null;
    const spell = english ? await spelling(main.text) : null;
    const { author, publisher } = byline($);
    const date = pageDate($, ctx.headers["last-modified"], ctx.fetchedAt);
    const links = trustLinks($);
    const title = $("title").first().text().replace(/\s+/g, " ").trim();
    const linkFact = (k: keyof typeof links, label: string) => fact(`content.link_${k}`, links[k] !== null, label, "html", links[k]);
    const letter = letterOpening(html);
    // The whole visible text: the extractor drops a short list line such as "( 0 cabins )".
    const empty = emptyStateIn(html);
    const psi = await ctx.psi;
    const snippet = psi.ok ? lcpSnippet(psi) : null;

    return [
      fact("content.extraction_method", main.method, "How the main text was extracted", "derived"),
      fact("content.word_count", uniqueWordCount(main.text), "Words of main text in the server HTML (a repeated block counted once)", "derived"),
      fact("content.main_text_excerpt", cut(main.text, 6000), "Main text of the page (start)"),
      fact("content.js_shell", words < 50 && jsSignals.length > 0, "Main text needs JavaScript to appear", "derived"),
      fact("content.js_signals", jsSignals, "Signs the page is built in the browser", "html"),
      fact("content.is_home_page", isHomePage(ctx), "Audited page is the home page", "derived"),
      fact("content.lang", lang, "Declared page language"),
      fact("content.is_english", english, "Text reads as English (readability and spelling need it)", "derived"),
      fact("content.flesch_reading_ease", read?.fre ?? null, "Flesch Reading Ease (higher is easier)", "derived"),
      fact("content.reading_band", read ? readingBand(read.fre) : null, "Reading difficulty band", "derived"),
      fact("content.avg_sentence_words", read?.avgSentenceWords ?? null, "Average words per sentence", "derived"),
      fact("content.spelling_status", spell?.status ?? "not_english", "Spelling check status", "derived"),
      fact("content.misspelling_rate", spell?.rate ?? null, "Share of checked words not in the English dictionary", "derived"),
      fact("content.misspelled_words", spell?.words ?? [], "Words that look like typos", "derived"),
      fact("content.spelling_suggestions", spell?.suggestions ?? {}, "Dictionary suggestion for each", "derived"),
      fact("content.byline", author, "Author or byline", "html", author),
      fact("content.publisher", publisher, "Publisher named in structured data", "html", publisher),
      fact("content.copyright_owner", copyrightOwner($), "Copyright line naming the owner", "html", copyrightOwner($)),
      fact("content.page_date", date?.date ?? null, `Date the page shows${date ? ` (${date.source})` : ""}`, date?.source === "Last-Modified header" ? "headers" : "html"),
      fact("content.page_date_age_days", date?.ageDays ?? null, "Days since that date", "derived"),
      linkFact("about", "Link to an About page"),
      linkFact("contact", "Link to a contact page"),
      linkFact("privacy", "Link to a privacy policy"),
      linkFact("terms", "Link to terms or legal page"),
      linkFact("team", "Link to a team or people page"),
      linkFact("editorial", "Link to an editorial or corrections policy"),
      fact("content.contact_details", contactDetails($), "Contact details in the page"),
      fact("content.credential_terms", credentialTerms(main.text), "Credential words in the text (doctor, certified, licensed...)", "derived"),
      fact("content.firsthand_terms", firstHandTerms(main.text), "First-hand experience words (we tested, case study...)", "derived"),
      fact("content.external_citations", externalCitations(main.contentHtml, ctx.finalUrl), "Other websites linked from the main text", "derived"),
      // Against the whole visible page text: Defuddle drops a headline that repeats the title.
      fact("content.title_body_overlap", words >= 30 && title ? shareIn(title, main.pageText) : null, "Share of title words found in the page text", "derived", title),
      fact("content.letter_opening", letter, "A letter opening part-way down the page", "html", letter?.text),
      fact("content.main_image_in_html", mainImageInHtml(html, snippet), "The largest image Google's test browser showed is in the server HTML", "derived", snippet ? /alt="([^"]*)"/i.exec(snippet)?.[1] : null),
      fact("content.empty_state", empty, "A line of the server HTML that reads as an empty list (\"0 results\", \"Loading\")", "html", empty),
      // A page with a wrong lang attribute can still be English. Only clearly English text overrules the
      // attribute: 15% common English words, where 8% is the floor when no attribute says otherwise
      // (short words such as "on" or "in" lift other languages over 8%).
      fact("content.text_reads_english", englishShare(main.text) >= 0.15, "Text reads clearly as English by its common words, whatever the lang attribute says", "derived"),
    ];
  },

  async interpret({ facts, siteType }, llm): Promise<RoomResult> {
    const by = new Map(facts.map((f) => [f.id, f]));
    const val = (id: string) => by.get(id)?.value;
    const have = (...ids: string[]) => ids.filter((id) => by.has(id));
    const list = (id: string) => (Array.isArray(val(id)) ? (val(id) as string[]) : []);
    const type = siteType?.type ?? "other";
    const findings: Finding[] = [];
    const notes: string[] = [];
    const add = (f: Omit<Finding, "room" | "status" | "learnMoreUrl"> & { learnMoreUrl?: string }) =>
      findings.push({ room: "content", status: "measured", learnMoreUrl: GOOGLE_GUIDE, ...f, factIds: have(...f.factIds) });

    const jsShell = val("content.js_shell") === true;
    const words = Number(val("content.word_count") ?? 0);
    // The largest image Google's browser showed is not in the server HTML. With a line that reads as an
    // empty list as well, the text is incomplete too and is not judged; otherwise only a note.
    const imageMissing = val("content.main_image_in_html") === false;
    const partial = imageMissing && typeof val("content.empty_state") === "string";
    const excerpt = String(val("content.main_text_excerpt") ?? "");

    // Code answers to the checklist.
    const judged = Object.fromEntries(QUESTIONS.map((q) => [q.id, { answer: null, by: "code", factIds: [] }])) as unknown as Record<QuestionId, Judged>;
    const set = (q: QuestionId, answer: Answer | null, ...ids: string[]) => (judged[q] = { answer: jsShell ? null : answer, by: "code", factIds: have(...ids) });
    const tier = (n: number, yes: number, partly: number, otherwise: Answer | null) => (n >= yes ? "yes" : n >= partly ? "partly" : otherwise);
    const contactOk = val("content.link_contact") === true || list("content.contact_details").length > 0;
    // The Contact, About, Privacy and Terms link checks match English words only. Another language
    // needs the text test too: an English page with a wrong lang attribute is still English.
    const lang = val("content.lang");
    const otherLanguage =
      val("content.is_english") === false && val("content.text_reads_english") !== true && ((typeof lang === "string" && !/^en\b/i.test(lang)) || words >= 100);
    const who = [val("content.byline"), val("content.publisher"), val("content.copyright_owner"), val("content.link_about") || null, val("content.link_team") || null].filter(Boolean).length;
    const rate = val("content.misspelling_rate") as number | null;
    const overlap = val("content.title_body_overlap") as number | null;
    // A home page is not an article: experience, original research and sources are not put to the model there.
    const notAsked = new Set<QuestionId>(val("content.is_home_page") === true && type !== "publisher-media-blog" ? ["Q1", "Q2", "Q6"] : []);

    set("Q1", tier(list("content.firsthand_terms").length, 2, 1, null), "content.firsthand_terms");
    set("Q2", null, "content.main_text_excerpt");
    set("Q3", null, "content.main_text_excerpt", "content.word_count");
    set("Q4", tier(list("content.credential_terms").length, 2, 1, null), "content.credential_terms");
    set("Q5", otherLanguage && who < 2 ? null : tier(who, 2, 1, "no"), "content.byline", "content.publisher", "content.copyright_owner", "content.link_about", "content.link_team");
    set("Q6", tier(Number(val("content.external_citations") ?? 0), 3, 1, null), "content.external_citations");
    const found = [contactOk, val("content.link_privacy") === true, val("content.link_terms") === true].filter(Boolean).length;
    set("Q7", otherLanguage && found < 3 ? null : tier(found, 3, 1, "no"), "content.link_contact", "content.contact_details", "content.link_privacy", "content.link_terms");
    set("Q8", rate === null ? null : rate <= 0.005 ? "yes" : rate <= 0.015 ? "partly" : "no", "content.misspelling_rate", "content.misspelled_words", "content.spelling_suggestions", "content.spelling_status");
    set("Q9", null, "content.main_text_excerpt");
    set("Q10", overlap === null ? null : overlap >= 0.5 ? "yes" : overlap >= 0.25 ? "partly" : "no", "content.title_body_overlap");

    // One optional LLM call for the questions code cannot settle.
    let usedLlm = false;
    const gapsSaid = new Map<QuestionId, string>(); // the model's plain sentence on what is missing
    // Too little text is the page's limit, not the model's: it is reported as low coverage.
    const thin = !!llm && !jsShell && (words < 50 || partial);
    let allUnknown = false; // the model answered "unknown" to every question: the page's limit too
    let llmDetail = partial
      ? PARTIAL_HTML
      : thin
        ? "The page has too little readable text for a fair AI reading, so questions only a reader can judge were not answered."
        : "No AI model was available, so questions only a reader can judge were not answered.";
    if (imageMissing) notes.push(partial ? PARTIAL_HTML : IMAGE_NOT_IN_HTML);
    if (otherLanguage)
      notes.push("This page is not in English, so the checks that look for Contact, About, Privacy and Terms links by their English names could not run. Links that were found still count.");
    if (llm && !jsShell && !partial && words >= 50) {
      const r = await askLlm(llm, facts, excerpt, siteType, notAsked);
      if (r.ok) {
        const answers = r.data.answers.slice(0, 12); // clipped in code: a thirteenth entry must not void the answer
        let badQuote = false;
        let noQuote = false;
        const asked = answers.filter((a) => QUESTIONS.find((x) => x.id === a.q)?.llm && !notAsked.has(a.q as QuestionId));
        allUnknown = asked.length > 0 && asked.every((a) => a.verdict === "unknown");
        for (const a of answers) {
          const q = QUESTIONS.find((x) => x.id === a.q);
          const quote = a.quote.trim();
          const quoteOk = quote !== "" && isVerbatim(quote, excerpt) && !ADDRESSES_AGENTS.test(quote);
          const missing = a.missing.trim();
          // "unknown" leaves the question unanswered; every verdict, "no" included, needs a quote. A code
          // answer stands, and a question not asked of this page is not answered.
          if (q?.llm && a.verdict !== "unknown" && !quoteOk) [badQuote, noQuote] = quote ? [true, noQuote] : [badQuote, true];
          if (!q?.llm || a.verdict === "unknown" || !quoteOk || judged[q.id].answer !== null || notAsked.has(q.id)) continue;
          judged[q.id] = { answer: a.verdict, by: "llm", factIds: have("content.main_text_excerpt", ...a.factIds), quote: quoteOk ? quote : undefined };
          if (missing && a.verdict !== "yes" && !ADDRESSES_AGENTS.test(missing) && !LINK_LIKE.test(missing)) gapsSaid.set(q.id, missing);
          usedLlm = true;
        }
        if (!usedLlm)
          llmDetail = allUnknown
            ? "The AI could not tell from this page's text, so questions only a reader can judge were not answered."
            : badQuote
              ? "The AI answers quoted text that is not on the page, so they were set aside."
              : noQuote
                ? "The AI gave no answer with a quote from the page, so its answers were set aside."
                : "The AI answered only questions the page's facts already settled, so its answers were set aside.";
      } else llmDetail = r.detail;
    }

    // Findings.
    if (jsShell)
      add({
        id: "content.js_required",
        kind: "issue",
        title: "The page's text only appears after JavaScript runs",
        severity: "high",
        // Script count alone on a short page is a weaker sign than an empty app container or noscript message.
        confidence: list("content.js_signals").some((s) => !s.endsWith("script files")) ? "confirmed" : "likely",
        factIds: ["content.js_shell", "content.js_signals", "content.word_count"],
        target: "client_rendering",
        action: "change",
        effort: "multi-day",
        impact: "high",
        recommendation: "Render the main text on the server (server-side rendering or pre-rendering), so visitors on slow phones, search engines and AI tools see it straight away.",
        learnMoreUrl: "https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics",
      });

    const j = judged;
    if (j.Q5.answer === "no")
      add({
        id: "content.who_unclear",
        kind: "issue",
        title: "Nothing on the page says who is behind the site",
        severity: "medium",
        confidence: "confirmed",
        factIds: j.Q5.factIds,
        target: "policy_pages",
        action: "add",
        effort: "half-day",
        impact: "high",
        recommendation: "No About link was found on this page. Link an About page from every page, naming the business and the people behind it.",
      });
    else if (j.Q5.answer === "yes")
      add({
        id: "content.who_clear",
        kind: "strength",
        title: "It is clear who is behind the site",
        severity: "info",
        confidence: "confirmed",
        factIds: j.Q5.factIds,
        target: "policy_pages",
        action: "keep",
        effort: "hours",
        impact: "low",
        // Only the signals the page shows: a missing team page is not "names visible".
        recommendation: `Keep ${joinAnd(
          [
            val("content.byline") || val("content.publisher") || val("content.copyright_owner") ? "the business or author name" : "",
            val("content.link_about") ? "the About link" : "",
            val("content.link_team") ? "the team page link" : "",
          ].filter(Boolean),
        )} visible.`,
      });
    if (!jsShell && type === "publisher-media-blog" && val("content.is_home_page") === false && !val("content.byline"))
      add({
        id: "content.byline_missing",
        kind: "issue",
        title: "Articles carry no author name",
        severity: "medium",
        confidence: "confirmed",
        factIds: ["content.byline"],
        target: "bylines",
        action: "add",
        effort: "half-day",
        impact: "medium",
        recommendation: "Show the author's name, a one-line bio and the publish date on every article.",
      });
    // Only what a visitor sees: an address in structured data alone is not on the page.
    const shown = list("content.contact_details").filter((d) => d !== "address in structured data");
    if (!jsShell && !contactOk && !otherLanguage)
      add({
        id: "content.contact_missing",
        kind: "issue",
        title: "No way to contact the business is visible on the page",
        severity: type === "local-services" || type === "ecommerce-retail" ? "high" : "medium",
        confidence: "confirmed",
        factIds: ["content.link_contact", "content.contact_details"],
        target: "contact_details",
        action: "add",
        effort: "hours",
        impact: "high",
        recommendation: "Put a Contact link in the header or footer, and a phone number or email address on the page.",
      });
    else if (!jsShell && shown.length)
      add({
        id: "content.contact_found",
        kind: "strength",
        title: "Visitors can see how to get in touch",
        severity: "info",
        confidence: "confirmed",
        factIds: ["content.contact_details", "content.link_contact"],
        target: "contact_details",
        action: "keep",
        effort: "hours",
        impact: "low",
        recommendation: `Keep the ${joinAnd(shown.map((d) => d.replace(/ link$/, "")))} visible on every page.`,
      });
    const missingPolicies = [val("content.link_privacy") !== true && "privacy policy", val("content.link_terms") !== true && "terms"].filter(Boolean);
    if (!jsShell && missingPolicies.length && !otherLanguage)
      add({
        id: "content.policies_missing",
        kind: "issue",
        title: `No link to a ${missingPolicies.join(" or ")} page`,
        severity: "low",
        confidence: "confirmed",
        factIds: ["content.link_privacy", "content.link_terms"],
        target: "policy_pages",
        action: "add",
        effort: "hours",
        impact: "medium",
        recommendation: `Link a ${missingPolicies.join(" and ")} page from the footer of every page.`,
      });
    if (j.Q8.answer === "no" || j.Q8.answer === "partly")
      add({
        id: "content.spelling",
        kind: "issue",
        title: "Some words on the page look misspelled",
        severity: j.Q8.answer === "no" ? "medium" : "low",
        confidence: "likely",
        factIds: j.Q8.factIds,
        target: "spelling",
        action: "change",
        effort: "hours",
        impact: "medium",
        recommendation: `Check these words and correct any typos (trade words may be fine): ${list("content.misspelled_words")
          .slice(0, 6)
          .map((w) => `${w} (${(val("content.spelling_suggestions") as Record<string, string> | undefined)?.[w] ?? "?"}?)`)
          .join(", ")}.`,
        evidence: list("content.misspelled_words").slice(0, 3),
      });
    const gaps = (["Q1", "Q2", "Q3", "Q9"] as const).filter((q) => j[q].by === "llm" && j[q].answer === "no");
    if (gaps.length)
      add({
        id: "content.helpful_gaps",
        kind: "issue",
        title: gaps.includes("Q1") || gaps.includes("Q2")
          ? "The text reads as generic: little original detail or first-hand experience"
          : gaps.includes("Q3")
            ? "The page does not cover its topic in much depth"
            : "The page reads as written for search engines more than for readers",
        severity: gaps.length >= 2 ? "medium" : "low",
        confidence: "hypothesis",
        factIds: ["content.main_text_excerpt", "content.firsthand_terms", "content.word_count"],
        target: "body_copy",
        action: "add",
        effort: "multi-day",
        impact: "high",
        recommendation: `Add what only you can say: real examples, numbers, photos and named people.${gaps.some((q) => gapsSaid.has(q)) ? ` Missing here: ${gaps.flatMap((q) => (gapsSaid.has(q) ? [clipSentence(gapsSaid.get(q)!, 200)] : [])).join(" ")}` : ""} This is the AI's reading of the text, not a measurement.`,
        evidence: gaps.flatMap((q) => (j[q].quote ? [cut(j[q].quote!, 200)] : [])).slice(0, 3),
      });
    else if (j.Q2.answer === "yes" && j.Q3.answer === "yes")
      add({
        id: "content.helpful_body",
        kind: "strength",
        title: "The text gives original, substantial information",
        severity: "info",
        confidence: "likely",
        factIds: ["content.main_text_excerpt"],
        target: "body_copy",
        action: "keep",
        effort: "hours",
        impact: "low",
        recommendation: "Keep this depth when you add or rewrite pages.",
        evidence: [j.Q2.quote, j.Q3.quote].filter((q): q is string => !!q).map((q) => cut(q, 200)),
      });
    if (j.Q6.by === "llm" && j.Q6.answer === "no")
      add({
        id: "content.no_sources",
        kind: "issue",
        title: "Claims on the page are not backed by sources",
        severity: "low",
        confidence: "hypothesis",
        factIds: ["content.external_citations", "content.main_text_excerpt"],
        target: "sources",
        action: "add",
        effort: "half-day",
        impact: "medium",
        recommendation: "Link to the source behind each number or claim, or say how you measured it.",
      });

    // Readability: a low-severity issue so it can meet Text slop's body_copy advice in the
    // conflict table, but kept out of the score (PLAN: readability is shown, not scored).
    const fre = val("content.flesch_reading_ease") as number | null;
    if (fre !== null && fre < 50)
      add({
        id: "content.hard_to_read",
        kind: "issue",
        title: `The main text is ${val("content.reading_band")} to read for a general audience`,
        severity: "low",
        confidence: "confirmed",
        factIds: ["content.flesch_reading_ease", "content.reading_band", "content.avg_sentence_words"],
        target: "body_copy",
        action: "change",
        effort: "half-day",
        impact: "medium",
        // Short sentences already: the difficulty is the words, so "shorten" would be backwards.
        recommendation:
          Number(val("content.avg_sentence_words") ?? 0) > 20
            ? `Shorten sentences to 15 to 20 words (now ${val("content.avg_sentence_words")} on average) and use everyday words.`
            : `Your sentences are already short (${val("content.avg_sentence_words")} words on average), so the difficulty comes from long or specialist words: swap them for everyday ones where you can, such as "use" for "utilise".`,
      });

    // A letter part-way down the home page: a second beginning after the offer has been made. Whether
    // it breaks the flow is a reading, not a measurement: a low issue, never scored.
    const letter = val("content.letter_opening") as { text: string; at: number } | null | undefined;
    if (letter && val("content.is_home_page") === true && !jsShell)
      add({
        id: "content.letter_mid_page",
        kind: "issue",
        title: "Part-way down, the page starts again as a letter",
        severity: "low",
        confidence: "hypothesis",
        factIds: ["content.letter_opening", "content.is_home_page"],
        target: "page_layout",
        action: "change",
        effort: "hours",
        impact: "low",
        recommendation: `Consider moving the letter to its own page, such as About, or folding its points into the sections above. About ${Math.round(letter.at * 100)}% of the way down, after the offer has been made, the page opens again with a letter greeting. A letter here breaks the flow: a visitor who has scrolled this far meets a second beginning. This is an untested reading of the page's flow, not a visitor test. Keep the letter's own voice; the question is only where it sits.`,
        evidence: [cut(letter.text, 200)],
      });

    // Word floor by page type (claude-seo quality gates, MIT): advisory only.
    const floor = val("content.is_home_page") === true ? 500 : type === "publisher-media-blog" ? 1500 : type === "ecommerce-retail" ? 400 : 600;
    if (!jsShell && !partial && words < floor)
      add({
        id: "content.below_word_floor",
        kind: "advisory",
        title: `About ${words} words of main text; pages like this usually cover their topic in ${floor} or more`,
        severity: "info",
        confidence: "confirmed",
        factIds: ["content.word_count", "content.is_home_page"],
        target: "body_copy",
        action: "add",
        effort: "half-day",
        impact: "low",
        recommendation: "Only add text that answers a visitor's real question; Google warns against writing to a word count.",
      });
    const age = val("content.page_date_age_days") as number | null;
    if (age !== null && age >= 365)
      add({
        id: "content.stale",
        kind: "advisory",
        title: `The page's own date is ${Math.floor(age / 30)} months old`,
        severity: "info",
        confidence: "confirmed",
        factIds: ["content.page_date", "content.page_date_age_days"],
        target: "freshness",
        action: "change",
        effort: "hours",
        impact: "low",
        recommendation: "Review the page, update anything out of date, and update the date only when the content changed.",
      });

    // Score: checklist arithmetic, capped by the worst scored issue.
    const { raw, lines } = scoreChecklist(judged, notAsked);
    // Readings never cap the score.
    const scored = findings.filter((f) => f.id !== "content.hard_to_read" && f.id !== "content.letter_mid_page");
    // A page scripts fill in was not judged: a total from the few code questions would read as a verdict.
    const final = raw === null || partial ? null : finalScore(raw, scored);
    const advisory = (check: string, ...ids: string[]): ScoreLine => ({ check, result: "advisory", points: 0, factIds: have(...ids) });
    if (final) {
      lines.push(
        advisory(`Reading level: ${val("content.reading_band") ?? "not measured"} (shown, not scored)`, "content.flesch_reading_ease"),
        advisory(`Word count: ${words} against a floor of ${floor} for this page type (shown, not scored)`, "content.word_count"),
        advisory(`Page date: ${val("content.page_date") ?? "unknown"} (shown, not scored)`, "content.page_date"),
      );
    }
    if (val("content.spelling_status") === "dictionary_unavailable") notes.push("The spelling dictionary could not load, so spelling was not checked.");
    notes.push("Reading level, word count and page date are shown for context and never change the score.");

    return {
      room: "content",
      score: final?.score ?? null,
      outOf: 100,
      scoreLabel: partial ? "No verdict: the page's HTML is filled in after it loads" : "Helpful-content checklist score",
      working: final ? { method: CHECKLIST_METHOD, lines, ...(final.cap ? { cap: final.cap } : {}) } : null,
      findings: findings.filter((f) => f.factIds.length),
      notes,
      degraded: jsShell
        ? { reason: "low_coverage", detail: "The server HTML has almost no text, so the content could not be judged." }
        : usedLlm
          ? undefined
          : { reason: thin || partial || (allUnknown && !usedLlm) ? "low_coverage" : "llm_unavailable", detail: llmDetail },
      usedLlm,
    };
  },
};

const ContentAnswers = z.object({
  answers: z
    .array(
      z.object({
        q: z.string(),
        verdict: z.enum(["yes", "partly", "no", "unknown"]),
        quote: z.string().default(""),
        missing: z.string().default(""), // clipped to 200 where used, so a long sentence does not void the answer
        factIds: z.array(z.string()).default([]),
      }),
    ),
});

function askLlm(llm: LlmClient, facts: Fact[], excerpt: string, siteType: SiteTypeGuess | null, notAsked: ReadonlySet<QuestionId>) {
  const asked = QUESTIONS.filter((q) => q.llm && !notAsked.has(q.id));
  return llm.json({
    system: `You are the Content room. Answer Google's helpful-content self-assessment questions about one page, each with yes, partly or no.
The site type is "${siteType?.type ?? "other"}"; judge depth relative to what that kind of page needs, never by word count alone.
For yes or partly, quote the exact words from the page that show it. For no or partly, quote the passage that shows the gap and say in "missing" what a reader would expect here and does not get, in one plain sentence about this page. If the excerpt is too short to tell, answer unknown.
Generic phrasing, no original insight and no author attribution are reasons for no. Never say whether a person or a tool wrote the text.`,
    task: `Questions:\n${asked.map((q) => `${q.id}: ${q.text}`).join("\n")}\n\nAnswer with {"answers":[{"q":"Q1","verdict":"yes|partly|no|unknown","quote":"exact words from the page","missing":"what is missing, or empty","factIds":["content.firsthand_terms"]}]}, one entry per question.
The example shows the shape only; take every detail from this page. Example: {"answers":[{"q":"Q2","verdict":"partly","quote":"We surveyed 40 local customers","missing":"The page never says what the survey found.","factIds":["content.main_text_excerpt"]}]}`,
    facts: facts.filter((f) => f.id !== "content.main_text_excerpt"),
    evidence: excerpt,
    schema: ContentAnswers,
    maxTokens: 800,
  });
}

const joinAnd = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

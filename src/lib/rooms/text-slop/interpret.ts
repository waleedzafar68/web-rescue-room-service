// Text slop detector, interpret step (PLAN step 8). Scores in code from A, A2, A4, B, D, E and G
// with the shared worst-severity cap; A3, C and F are shown but never scored. D (swap test) and
// E (claim support) share the room's one optional LLM call; without it, D uses a code proxy and
// unsourced claims become owner decisions. The card reads "generic or template", never "AI-written".

import { z } from "zod";
import type { Finding, InterpretInput, LlmClient, RoomResult, ScoreLine, SiteTypeGuess } from "@/lib/contracts";
import { isVerbatim } from "@/lib/llm";
import { byKindAndSeverity } from "@/lib/findings";
import { finalScore } from "@/lib/score";
import { REPEAT_MIN_PAGES } from "./lists";

type Quote = { label: string; quote: string };
type Claim = { quote: string; sourced: boolean };
type Testimonial = { quote: string; words: number; attributed: boolean };

const MIN_WORDS = 80; // below this the page is "not enough text to judge"
// Provisional display thresholds, set above the step-10 SaaS exemplars (at most about 1.5 buzzwords
// per 1,000 words). Replace with the pre-2022 human baseline once that run exists.
const STOCK_PASS = 3;
const STOCK_FAIL = 9;
const VOCAB_PASS = 2;
const VOCAB_FAIL = 6;
const NEAR_DUPLICATE = 80; // % MinHash similarity
// Impeccable's em-dash-overuse threshold (Apache-2.0, threshold only): at least 8 em dashes at a
// density near one per 500 characters of body text.
const EM_DASH_MIN = 8;
const EM_DASH_CHARS = 500;

const HELPFUL = "https://developers.google.com/search/docs/fundamentals/creating-helpful-content";
const GEN_AI = "https://developers.google.com/search/docs/fundamentals/using-gen-ai-content";
const SCALED = "https://developers.google.com/search/docs/essentials/spam-policies#scaled-content";

const NOUNS: Record<string, string> = {
  "saas-software": "software company",
  "ecommerce-retail": "online shop",
  "marketplace-travel-hospitality": "marketplace or travel site",
  "enterprise-corporate": "large company",
  "local-services": "local business",
  "publisher-media-blog": "publisher or blog",
  "nonprofit-charity": "charity",
  "government-public-sector": "public body",
  "education-edtech": "school or learning platform",
  "portfolio-agency": "agency or studio",
  other: "business",
};
const SUBTYPE_NOUNS: Record<string, string> = {
  clinic: "clinic",
  trades: "trades business",
  restaurant: "restaurant",
  "salon-spa": "salon or spa",
  "law-accounting": "law or accounting firm",
  platform: "learning platform",
  institution: "school or college",
};

export function businessNoun(s: SiteTypeGuess | null): string {
  if (!s) return "business";
  return (s.subtype && SUBTYPE_NOUNS[s.subtype]) || NOUNS[s.type] || "business";
}

const LlmAnswer = z.object({
  paragraphs: z
    .array(z.object({ id: z.string(), fitsAny: z.enum(["yes", "no"]), quote: z.string(), missing: z.string().optional(), specifics: z.array(z.string()).default([]) }))
    .default([]),
  claims: z.array(z.object({ id: z.string(), supported: z.enum(["yes", "no", "unknown"]), quote: z.string() })).default([]),
});
type LlmAnswer = z.infer<typeof LlmAnswer>;

// Public bodies, charities and schools do not compete for customers, so the strength says less.
const PUBLIC_TYPES = new Set(["government-public-sector", "nonprofit-charity", "education-edtech"]);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function interpret({ facts, siteType }: InterpretInput, llm?: LlmClient): Promise<RoomResult> {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const has = (id: string) => byId.has(`tslop.${id}`);
  function val<T>(id: string, fallback: T): T {
    const f = byId.get(`tslop.${id}`);
    return f === undefined || f.value === null ? fallback : (f.value as T);
  }
  const ids = (...names: string[]) => names.filter(has).map((n) => `tslop.${n}`);
  const quotes = (qs: { quote: string }[]) => [...new Set(qs.map((q) => q.quote))].slice(0, 3);

  const wordCount = val<number>("word_count", 0);
  const english = val<boolean>("is_english", true);
  const enough = wordCount >= MIN_WORDS;
  const noun = businessNoun(siteType);
  const findings: Finding[] = [];
  const lines: ScoreLine[] = [];
  const notes: string[] = [
    "Reads as generic or template: this card never says who or what wrote the page.",
    "No markers found proves nothing either way; it is not a sign of human writing.",
  ];
  const base = { room: "text-slop" as const, status: "measured" as const, effort: "hours" as const };

  // A: chatbot text, citation markup, code fences. Critical, weight 5.
  const chatbot = val<Quote[]>("chatbot_phrases", []);
  const citations = val<Quote[]>("citation_markup", []);
  const fences = val<Quote[]>("code_fences", []);
  if (chatbot.length) {
    findings.push({
      ...base,
      id: "text-slop.chatbot_text",
      kind: "issue",
      title: `Chatbot reply text is still on the page: "${chatbot[0].label}"`.slice(0, 90),
      severity: "critical",
      confidence: "confirmed",
      factIds: ids("chatbot_phrases"),
      target: "chatbot_text",
      action: "remove",
      impact: "high",
      recommendation: "Delete the quoted chatbot wording and write one sentence of your own in its place.",
      evidence: quotes(chatbot),
      learnMoreUrl: GEN_AI,
    });
  }
  if (citations.length) {
    findings.push({
      ...base,
      id: "text-slop.citation_markup",
      kind: "issue",
      title: "Chatbot citation markup is visible in the page text",
      severity: "critical",
      confidence: "confirmed",
      factIds: ids("citation_markup"),
      target: "chatbot_text",
      action: "remove",
      impact: "high",
      recommendation: `Remove the "${citations[0].label}" text, and check the sentence around it says what you mean.`,
      evidence: quotes(citations),
      learnMoreUrl: GEN_AI,
    });
  }
  if (fences.length) {
    findings.push({
      ...base,
      id: "text-slop.code_fences",
      kind: "issue",
      title: "Literal ``` marks show in the page text",
      severity: "critical",
      confidence: "confirmed",
      factIds: ids("code_fences"),
      target: "markdown_leftovers",
      action: "remove",
      impact: "high",
      recommendation: "Remove the ``` marks; they are Markdown formatting that was pasted in and never converted.",
      evidence: quotes(fences),
    });
  }
  const aHits = chatbot.length + citations.length + fences.length;
  lines.push({ check: "Leaked chatbot text and citation markup (A)", result: aHits ? "fail" : "pass", points: aHits ? 0 : 5, outOf: 5, factIds: ids("chatbot_phrases", "citation_markup", "code_fences") });

  // A2: placeholders (critical) and theme credits (medium). Weight 5.
  const placeholders = val<Quote[]>("placeholders", []);
  const credits = val<Quote[]>("theme_credits", []);
  if (placeholders.length) {
    findings.push({
      ...base,
      id: "text-slop.placeholders",
      kind: "issue",
      title: `Template placeholder text is still on the page: "${placeholders[0].label}"`.slice(0, 90),
      severity: "critical",
      confidence: "confirmed",
      factIds: ids("placeholders"),
      target: "placeholder_text",
      action: "change",
      impact: "high",
      recommendation: "Replace each quoted placeholder with your real business name, text or date.",
      evidence: quotes(placeholders),
    });
  }
  if (credits.length) {
    findings.push({
      ...base,
      id: "text-slop.theme_credit",
      kind: "issue",
      title: "The page still shows the theme's default credit line",
      severity: "medium",
      confidence: "confirmed",
      factIds: ids("theme_credits"),
      target: "placeholder_text",
      action: "change",
      impact: "low",
      recommendation: "Replace the default credit with your own footer line, such as your business name and year.",
      evidence: quotes(credits),
    });
  }
  lines.push({
    check: "Template placeholders and default text (A2)",
    result: placeholders.length ? "fail" : credits.length ? "partial" : "pass",
    points: placeholders.length ? 0 : credits.length ? 2.5 : 5,
    outOf: 5,
    factIds: ids("placeholders", "theme_credits"),
  });

  // A3: chatbot tracking tags on links. Low, advisory, unscored.
  const tagged = val<{ url: string; tag: string }[]>("chatbot_link_tags", []);
  if (tagged.length) {
    findings.push({
      ...base,
      id: "text-slop.chatbot_link_tags",
      kind: "advisory",
      title: `${plural(tagged.length, "link carries", "links carry")} a chatbot's tracking tag`,
      severity: "low",
      confidence: "confirmed",
      factIds: ids("chatbot_link_tags"),
      target: "link_tracking_tags",
      action: "remove",
      impact: "low",
      recommendation:
        "These links were usually copied from a chatbot answer. Check each still goes where you meant, and remove the tag from the address.",
      evidence: tagged.slice(0, 3).map((t) => t.tag),
    });
  }
  lines.push({ check: "Chatbot tracking tags on links (A3, shown, not scored)", result: "advisory", points: 0, factIds: ids("chatbot_link_tags") });

  // A4: Markdown leftovers. Medium, weight 4.
  const markdown = val<Quote[]>("markdown_leftovers", []);
  if (markdown.length) {
    findings.push({
      ...base,
      id: "text-slop.markdown",
      kind: "issue",
      title: `Markdown symbols show in the page text (${markdown[0].label})`.slice(0, 90),
      severity: "medium",
      confidence: "confirmed",
      factIds: ids("markdown_leftovers"),
      target: "markdown_leftovers",
      action: "remove",
      impact: "medium",
      recommendation: "Remove the visible Markdown symbols and apply the formatting with your site editor instead.",
      evidence: quotes(markdown),
    });
  }
  lines.push({
    check: "Markdown symbols left in the text (A4)",
    result: markdown.length >= 3 ? "fail" : markdown.length ? "partial" : "pass",
    points: markdown.length >= 3 ? 0 : markdown.length ? 2 : 4,
    outOf: 4,
    factIds: ids("markdown_leftovers"),
  });

  // B: stock phrases (weight 2) and dated vocabulary (weight 1), per 1,000 words.
  const bMeasured = english && enough;
  const stockRate = val<number>("stock_phrases_per_1000", 0);
  const vocabRate = val<number>("era_vocabulary_per_1000", 0);
  const stock = val<{ phrase: string; count: number }[]>("stock_phrases", []);
  const vocab = val<{ phrase: string; count: number }[]>("era_vocabulary", []);
  const stockHits = stock.reduce((a, s) => a + s.count, 0);
  const vocabHits = vocab.reduce((a, s) => a + s.count, 0);
  const share = (rate: number, hits: number, pass: number, fail: number) =>
    hits < 3 || rate <= pass ? 1 : rate >= fail ? 0 : (fail - rate) / (fail - pass);
  const stockShare = share(stockRate, stockHits, STOCK_PASS, STOCK_FAIL);
  const vocabShare = share(vocabRate, vocabHits, VOCAB_PASS, VOCAB_FAIL);
  const result = (s: number) => (s >= 1 ? "pass" : s <= 0 ? "fail" : "partial");
  if (bMeasured) {
    lines.push({ check: `Stock marketing phrases: ${stockRate} per 1,000 words (B)`, result: result(stockShare), points: round(stockShare * 2), outOf: 2, factIds: ids("stock_phrases", "stock_phrases_per_1000", "word_count") });
    lines.push({ check: `Dated buzzwords: ${vocabRate} per 1,000 words (B)`, result: result(vocabShare), points: round(vocabShare * 1), outOf: 1, factIds: ids("era_vocabulary", "era_vocabulary_per_1000", "word_count") });
    if (stockShare < 1 || vocabShare < 1) {
      const examples = val<Quote[]>("stock_phrase_examples", []);
      const top = [...stock, ...vocab].slice(0, 4).map((s) => `"${s.phrase}"`).join(", ");
      findings.push({
        ...base,
        id: "text-slop.stock_phrases",
        kind: "issue",
        title: `${round(stockRate + vocabRate)} stock phrases per 1,000 words, phrases visitors see on many sites`.slice(0, 90),
        severity: "low",
        confidence: "confirmed",
        factIds: ids("stock_phrases", "stock_phrases_per_1000", "era_vocabulary", "era_vocabulary_per_1000"),
        target: "stock_phrases",
        action: "change",
        impact: "medium",
        recommendation: `Replace each highlighted phrase (${top}) with a specific detail: what you do, for whom, where, at what price.`,
        evidence: quotes(examples),
        learnMoreUrl: HELPFUL,
      });
    }
  } else {
    const why = english ? "not enough text to judge" : "English only";
    lines.push({ check: `Stock marketing phrases (B): ${why}`, result: "not-measured", points: 0, outOf: 2, factIds: ids("is_english", "word_count") });
    lines.push({ check: `Dated buzzwords (B): ${why}`, result: "not-measured", points: 0, outOf: 1, factIds: ids("is_english", "word_count") });
  }

  // C: constructions, rhythm and em dashes. Advisory, never scored.
  if (bMeasured) adviseC(val, ids, quotes, findings, base);
  lines.push({ check: "Constructions, rhythm and em dashes (C, shown, not scored)", result: "advisory", points: 0, factIds: ids("construction_count", "em_dashes", "sentence_length_cv") });

  // D and E: one optional LLM call.
  const sample = val<string[]>("sample_paragraphs", []);
  const claims = val<Claim[]>("trust_claims", []);
  const testimonials = val<Testimonial[]>("testimonials", []);
  let answer: LlmAnswer | null = null;
  let llmDetail: string | null = llm ? null : "No AI gateway is configured, so the swap test used a code check for missing specifics.";
  const codeGeneric = val<number[]>("paragraphs_without_specifics", []);
  if (llm && bMeasured && (sample.length >= 2 || claims.length)) {
    const r = await llm.json({
      system:
        `You are the Text slop room. You judge whether website copy reads as generic or template, never who or what wrote it. ` +
        `Swap test: a paragraph "fits any" when it could be pasted unchanged onto the site of any other ${noun}, because it names nothing specific ` +
        `(no names, places, numbers, prices, dates, named clients or a concrete process). ` +
        `Claim check: a claim is "supported" only if the text gives what it measures and a source, date or named person; otherwise "no", or "unknown" if you cannot tell.`,
      task:
        `For each paragraph p1..p${sample.length} and each claim c1..c${claims.length} in <page_evidence>, answer once. ` +
        `Quote 3 to 20 words copied exactly from that item. For each paragraph, "specifics" lists up to three exact words from it that name a person, place, number, product or price. fitsAny "no" needs at least one entry in specifics; with none, answer "yes". ` +
        (codeGeneric.length ? `Code found no number, place or name in ${codeGeneric.map((i) => `p${i + 1}`).join(", ")}; if you disagree, your specifics must show it. ` : "") +
        `Shape: {"paragraphs":[{"id":"p1","fitsAny":"yes","quote":"exact words","missing":"no place, price or name","specifics":[]}],"claims":[{"id":"c1","supported":"no","quote":"exact words"}]}. ` +
        `Example (shape only): {"paragraphs":[{"id":"p1","fitsAny":"yes","quote":"committed to providing exceptional care","missing":"no names or prices","specifics":[]},{"id":"p2","fitsAny":"no","quote":"repairs in Hove since 2009","specifics":["Hove","2009"]}],"claims":[]}`,
      // Page text goes only in <page_evidence>; <facts> is the trusted, code-established block.
      facts: facts.filter((f) => f.id === "tslop.word_count"),
      evidence: [...sample.map((p, i) => `p${i + 1}: ${p}`), ...claims.map((c, i) => `c${i + 1}: ${c.quote}`)].join("\n\n"),
      schema: LlmAnswer,
      maxTokens: 900,
    });
    if (r.ok) answer = r.data;
    else llmDetail = `${r.detail} The swap test used a code check for missing specifics instead.`;
  }

  // D: swap test. Medium, weight 3. LLM verdicts when valid, else the code proxy.
  const verdicts = new Map<number, { fitsAny: boolean; quote: string; missing?: string; specifics: string[] }>();
  let overruled = 0;
  for (const p of answer?.paragraphs ?? []) {
    const i = Number(p.id.replace(/^p/i, "")) - 1;
    if (!Number.isInteger(i) || !sample[i] || verdicts.has(i) || !isVerbatim(p.quote, sample[i])) continue;
    // "Specific" must be shown: a "no" with no specific copied from that paragraph is set aside, so
    // the code proxy (or the under-three fallback) decides rather than a flipped verdict. On a
    // paragraph code found generic, only a word code's test cannot read counts: an acronym, a
    // mixed-case name or a digit.
    const flagged = codeGeneric.includes(i);
    // A capital after a letter (NHS, McDonald), not one that opens a sentence.
    const specifics = p.specifics.filter((x) => x.trim().length >= 2 && isVerbatim(x, sample[i]) && (!flagged || /\p{L}\p{Lu}|\d/u.test(x.trim()))).slice(0, 3);
    // A paragraph code found specific that carries a number is not generic on the model's word alone.
    if (p.fitsAny === "yes" && !flagged && /\d/.test(sample[i])) continue;
    if (p.fitsAny === "no" && !specifics.length) {
      if (flagged) overruled += 1;
      continue;
    }
    verdicts.set(i, { fitsAny: p.fitsAny === "yes", quote: p.quote, missing: p.missing, specifics });
  }
  // Three verdicts are the minimum D needs; fewer falls back to the code proxy instead of "not measured".
  // A "no" set aside on a paragraph code found generic means the code count stands: dropping it would hide that paragraph.
  const useLlmD = verdicts.size >= 3 && !overruled;
  const generic = useLlmD ? [...verdicts.entries()].filter(([, v]) => v.fitsAny).map(([i]) => i) : codeGeneric;
  const judged = useLlmD ? verdicts.size : sample.length;
  const dMeasured = bMeasured && judged >= 3;
  if (dMeasured) {
    const genericShare = generic.length / judged;
    lines.push({
      check: `Swap test: ${generic.length} of ${judged} paragraphs ${useLlmD ? `would fit any ${noun}` : "name nothing specific"} (D)`,
      result: genericShare === 0 ? "pass" : genericShare === 1 ? "fail" : "partial",
      points: round((1 - genericShare) * 3),
      outOf: 3,
      factIds: ids("sample_paragraphs", "paragraphs_without_specifics"),
    });
    const example = generic.length ? (useLlmD ? verdicts.get(generic[0])?.quote : sample[generic[0]]) : undefined;
    // The code proxy is cruder than the swap test, so it needs two thirds before it raises an issue.
    if (genericShare >= (useLlmD ? 0.5 : 2 / 3)) {
      findings.push({
        ...base,
        id: "text-slop.swap_test",
        kind: "issue",
        title: useLlmD
          ? `${generic.length} of ${judged} sampled paragraphs would fit any ${noun}`
          : `${generic.length} of ${judged} sampled paragraphs name no number, place or name`,
        severity: "medium",
        // The model's reading is likely only when code's own check backs at least half of it.
        confidence: useLlmD && generic.filter((i) => codeGeneric.includes(i)).length * 2 >= generic.length ? "likely" : "hypothesis",
        factIds: ids("sample_paragraphs", "paragraphs_without_specifics"),
        target: "body_copy",
        action: "change",
        effort: "half-day",
        impact: "high",
        recommendation:
          "Rewrite these paragraphs with details only you can give: names, the places you serve, prices, dates, named clients and how you actually do the work.",
        evidence: example ? [example.slice(0, 200)] : undefined,
        learnMoreUrl: HELPFUL,
      });
    } else if (useLlmD && genericShare <= 1 / 3) {
      findings.push({
        ...base,
        id: "text-slop.specific_copy",
        kind: "strength",
        title: `${judged - generic.length} of ${judged} sampled paragraphs name a person, place, number or product`,
        severity: "info",
        confidence: "likely",
        factIds: ids("sample_paragraphs", "paragraphs_without_specifics"),
        target: "body_copy",
        action: "keep",
        impact: "medium",
        recommendation: PUBLIC_TYPES.has(siteType?.type ?? "")
          ? "Keep writing with names, places and numbers."
          : "Keep writing with names, places and numbers; it is what sets the copy apart from competitors.",
        evidence: [...new Set([...verdicts.values()].flatMap((v) => (v.fitsAny ? [] : v.specifics)))].slice(0, 3).map((q) => q.slice(0, 200)),
      });
    }
  } else {
    lines.push({ check: "Swap test (D): not enough paragraphs to judge", result: "not-measured", points: 0, outOf: 3, factIds: ids("sample_paragraphs", "word_count") });
  }

  // E: trust signals. High, weight 4: one point per problem type.
  let eProblems = 0;
  const unattributed = testimonials.filter((t) => !t.attributed);
  const lengths = testimonials.map((t) => t.words);
  // The plan's "all 22 to 24 words long"; named reviews count as supported whatever their length.
  const sameShape = testimonials.length >= 3 && unattributed.length > 0 && Math.max(...lengths) - Math.min(...lengths) <= 2;
  if (unattributed.length >= 2 || sameShape) {
    eProblems += (unattributed.length >= 2 ? 1 : 0) + (sameShape ? 1 : 0);
    const parts = [
      unattributed.length >= 2 ? `${unattributed.length} of ${testimonials.length} testimonials have no name or role` : "",
      sameShape ? `all ${testimonials.length} are ${Math.min(...lengths)} to ${Math.max(...lengths)} words long` : "",
    ].filter(Boolean);
    findings.push({
      ...base,
      id: "text-slop.testimonials",
      kind: "issue",
      title: capitalise(parts.join(", and ")).slice(0, 90),
      severity: "high",
      confidence: "confirmed",
      factIds: ids("testimonials"),
      target: "testimonials",
      action: "change",
      impact: "high",
      recommendation: "Show each testimonial with the person's name and role or town, and use their own words, with permission.",
      evidence: quotes((unattributed.length ? unattributed : testimonials).slice(0, 3)),
      learnMoreUrl: HELPFUL,
    });
  }
  const claimVerdicts = new Map<number, string>();
  for (const c of answer?.claims ?? []) {
    const i = Number(c.id.replace(/^c/i, "")) - 1;
    if (Number.isInteger(i) && claims[i] && !claimVerdicts.has(i) && isVerbatim(c.quote, claims[i].quote)) claimVerdicts.set(i, c.supported);
  }
  // The model can reject a claim only when code found no source beside it.
  const judgedUnsupported = [...claimVerdicts.entries()].filter(([i, v]) => v === "no" && !claims[i].sourced).map(([i]) => claims[i]);
  // A claim the model gave no verdict on keeps code's reading: no source beside it.
  const unsourced = [...judgedUnsupported, ...claims.filter((c, i) => !claimVerdicts.has(i) && !c.sourced)];
  if (unsourced.length) {
    eProblems += 1;
    const llmJudged = judgedUnsupported.length > 0;
    findings.push({
      ...base,
      id: "text-slop.unsupported_claims",
      kind: llmJudged ? "issue" : "needs-input",
      title: `${plural(unsourced.length, "trust claim")} with no source, date or named person`,
      severity: "high",
      confidence: "likely",
      factIds: ids("trust_claims"),
      target: "proof_numbers",
      action: "change",
      impact: "high",
      recommendation: llmJudged
        ? "Next to each claim, say what it measures and where it comes from, with a date; remove any you cannot back up."
        : "Decide for each quoted claim whether you can show its source or date next to it; if you cannot, remove the number.",
      evidence: quotes(unsourced),
      learnMoreUrl: GEN_AI,
    });
  }
  const teamNames = val<number | null>("team_section_names", null);
  if (teamNames === 0) {
    eProblems += 1;
    findings.push({
      ...base,
      id: "text-slop.team_unnamed",
      kind: "issue",
      title: "The team section shows no names",
      severity: "high",
      confidence: "likely",
      factIds: ids("team_section_names"),
      target: "team_section",
      action: "add",
      impact: "medium",
      recommendation: "Add each person's name and role to the team section, with a real photo if you have one.",
      evidence: byId.get("tslop.team_section_names")?.evidence ? [byId.get("tslop.team_section_names")!.evidence!.slice(0, 200)] : undefined,
    });
  }
  const dead = val<number>("dead_social_links", 0);
  if (dead > 0) {
    eProblems += 0.5;
    findings.push({
      ...base,
      id: "text-slop.dead_social_links",
      kind: "issue",
      title: `${plural(dead, "social icon links", "social icons link")} to nowhere`,
      severity: "medium",
      confidence: "confirmed",
      factIds: ids("dead_social_links"),
      target: "social_links",
      action: "change",
      impact: "low",
      recommendation: "Point each social icon at your real profile, or remove the icons you do not use.",
    });
  }
  const ePoints = Math.max(0, 4 - eProblems);
  lines.push({
    check: "Trust claims and testimonials have support (E)",
    result: ePoints >= 4 ? "pass" : ePoints <= 0 ? "fail" : "partial",
    points: round(ePoints),
    outOf: 4,
    factIds: ids("testimonials", "trust_claims", "team_section_names", "dead_social_links"),
  });

  // F: AI image markers, positive evidence only. Informational, unscored.
  const fileNames = val<string[]>("image_generator_filenames", []);
  const aiAlts = val<string[]>("image_ai_alt_text", []);
  const metaLabels = val<{ url: string; label: string }[]>("image_metadata_labels", []);
  if (fileNames.length || aiAlts.length || metaLabels.length) {
    const what = metaLabels.length ? "an AI-generation label in its metadata" : fileNames.length ? "a generator's default filename" : "alt text calling it AI-generated";
    findings.push({
      ...base,
      id: "text-slop.image_markers",
      kind: "advisory",
      title: `An image on the page carries ${what}`,
      severity: "info",
      confidence: "confirmed",
      factIds: ids("image_metadata_labels", "image_generator_filenames", "image_ai_alt_text"),
      target: "image_metadata",
      action: "change",
      impact: "low",
      recommendation: "Not a problem in itself. Check each image shows your real business, and rename generic files to describe what they show.",
      evidence: [...metaLabels.map((m) => `${m.label}: ${m.url}`), ...fileNames, ...aiAlts].slice(0, 3).map((s) => s.slice(0, 200)),
    });
  }
  lines.push({ check: "AI image markers (F, shown, not scored)", result: "advisory", points: 0, factIds: ids("images_checked", "image_metadata_labels") });
  if (val<string[]>("image_fetch_problems", []).includes("cap_reached")) notes.push("Some images were not read because the run's image limit was reached.");

  // G: mass-produced pages. High, weight 4.
  const sampled = val<string[]>("pages_sampled", []);
  const pagesProblems = val<string[]>("page_fetch_problems", []);
  const pairs = val<{ a: string; b: string; similarity: number }[]>("page_similarity", []);
  const repeated = val<number>("repeated_paragraphs", 0);
  if (pagesProblems.includes("cap_reached")) notes.push("Some sitemap pages were not fetched because the run's page limit was reached, so the near-duplicate check is incomplete.");
  if (sampled.length >= 2 && pairs.length) {
    const close = pairs.filter((p) => p.similarity >= NEAR_DUPLICATE);
    const involved = new Set(close.flatMap((p) => [p.a, p.b]));
    const fail = close.length > 0;
    lines.push({
      check: `Near-duplicate sitemap pages: highest similarity ${pairs[0].similarity}% across ${sampled.length} pages (G)`,
      result: fail ? "fail" : repeated ? "partial" : "pass",
      points: fail ? 0 : repeated ? 2 : 4,
      outOf: 4,
      factIds: ids("page_similarity", "max_page_similarity", "pages_sampled", "repeated_paragraphs"),
    });
    if (fail || repeated) {
      const top = close[0]?.similarity ?? pairs[0].similarity;
      // Collect's own threshold: the paragraph is on at least this many of the sampled pages.
      const onPages = Math.min(REPEAT_MIN_PAGES, sampled.length);
      findings.push({
        ...base,
        id: "text-slop.near_duplicate_pages",
        kind: "issue",
        title: fail
          ? `${involved.size} sampled pages are ${top}% identical apart from their names`
          : `The same long paragraph repeats word for word on ${onPages} or more of the pages sampled`,
        // One shared block (a call to action, a footer blurb) with no close page pair is minor.
        severity: fail ? "high" : "low",
        confidence: "confirmed",
        factIds: ids("page_similarity", "max_page_similarity", "pages_sampled", "repeated_paragraphs"),
        target: "location_pages",
        action: "change",
        effort: fail ? "multi-day" : "hours",
        impact: fail ? "high" : "low",
        recommendation: fail
          ? "Give each page something true about that place or service (local staff, prices, projects, directions), or merge pages that have nothing different to say."
          : "A shared block such as a call to action is fine on every page; make sure the rest of each page says something only that page can say.",
        evidence: fail ? [...involved].slice(0, 3) : byId.get("tslop.repeated_paragraphs")?.evidence ? [byId.get("tslop.repeated_paragraphs")!.evidence!] : undefined,
        learnMoreUrl: SCALED,
      });
    }
  } else {
    const same = val<number>("pages_same_text", 0) > 0;
    const why = same ? "the sampled addresses returned the same page" : val<string>("sitemap_status", "none") === "ok" ? "fewer than two sitemap pages could be compared" : "no sitemap could be read";
    lines.push({ check: `Near-duplicate sitemap pages (G): ${why}`, result: "not-measured", points: 0, outOf: 4, factIds: ids("sitemap_status", "pages_sampled", ...(same ? ["pages_same_text"] : [])) });
  }

  // Strength: nothing leaked.
  if (enough && !aHits && !placeholders.length && !markdown.length) {
    findings.push({
      ...base,
      id: "text-slop.no_leftovers",
      kind: "strength",
      title: "No chatbot, template or Markdown leftovers found in the page text",
      severity: "info",
      confidence: "confirmed",
      factIds: ids("chatbot_phrases", "placeholders", "markdown_leftovers"),
      target: "chatbot_text",
      action: "keep",
      impact: "low",
      recommendation: "Keep checking pasted text before publishing; a quick read for leftovers is enough.",
    });
  }

  if (!english) notes.push("Phrase, rhythm and swap-test checks are English only and were not measured on this page.");
  // An overruled verdict means the model answered and code's count was kept by design: not a missing answer.
  const usedLlm = useLlmD || claimVerdicts.size > 0 || overruled > 0;
  if (llm && answer && !usedLlm) llmDetail = "The AI answer could not be matched to the page text, so code checks were used instead.";

  if (!enough) {
    notes.push(`Not enough text to judge: the server HTML shows ${plural(wordCount, "word")} of body copy before JavaScript runs.`);
    return {
      room: "text-slop",
      score: null,
      outOf: 100,
      scoreLabel: "Reads as generic or template (100 = no markers found)",
      working: null,
      findings,
      notes,
      degraded: { reason: "low_coverage", detail: "Not enough text to judge before JavaScript runs." },
      usedLlm: false,
    };
  }

  const scored = lines.filter((l) => l.result !== "advisory" && l.result !== "not-measured");
  const possible = scored.reduce((a, l) => a + (l.outOf ?? 0), 0);
  const earned = scored.reduce((a, l) => a + l.points, 0);
  const { score, cap } = finalScore(possible ? (100 * earned) / possible : 100, findings);
  findings.sort(byKindAndSeverity());
  return {
    room: "text-slop",
    score,
    outOf: 100,
    scoreLabel: "Reads as generic or template (100 = no markers found)",
    working: {
      method:
        "Weighted checks (chatbot text 5, placeholders 5, Markdown 4, trust signals 4, near-duplicate pages 4, swap test 3, stock phrases 2, dated buzzwords 1) as a share of the checks that ran, capped by the worst open issue.",
      lines,
      ...(cap ? { cap } : {}),
    },
    findings,
    notes,
    ...(llmDetail && !usedLlm ? { degraded: { reason: "llm_unavailable" as const, detail: llmDetail } } : {}),
    usedLlm,
  };
}

function adviseC(
  val: <T>(id: string, fallback: T) => T,
  ids: (...names: string[]) => string[],
  quotes: (qs: { quote: string }[]) => string[],
  findings: Finding[],
  base: { room: "text-slop"; status: "measured"; effort: "hours" },
): void {
  const advisory = { ...base, kind: "advisory" as const, severity: "low" as const, confidence: "confirmed" as const, impact: "low" as const };
  const count = val<number>("construction_count", 0);
  if (count >= 3) {
    findings.push({
      ...advisory,
      id: "text-slop.constructions",
      title: `${count} "not X, but Y" style constructions in the body copy`,
      factIds: ids("constructions", "construction_count"),
      target: "body_copy",
      action: "change",
      recommendation: "Say what the thing is directly; one or two contrasts read well, many read as a formula.",
      evidence: quotes(val<Quote[]>("constructions", [])),
    });
  }
  const dashes = val<number>("em_dashes", 0);
  const spaced = val<number>("em_dashes_spaced", 0);
  const chars = val<number>("body_chars", 0);
  if (dashes >= EM_DASH_MIN && chars > 0 && dashes / (chars / EM_DASH_CHARS) >= 1) {
    findings.push({
      ...advisory,
      id: "text-slop.em_dashes",
      title: `${dashes} em dashes in about ${roundTo(chars, 100).toLocaleString("en-GB")} characters of body copy`,
      factIds: ids("em_dashes", "em_dashes_spaced", "body_chars", "not_dash_constructions"),
      target: "body_copy",
      action: "change",
      recommendation: `${spaced > dashes / 2 ? "Most have spaces around them. " : ""}Some readers take that as a sign of generated text; it proves nothing on its own. Swap some for full stops or commas.`,
    });
  }
  const cv = val<number | null>("sentence_length_cv", null);
  const paraCounts = val<number[]>("paragraph_sentence_counts", []);
  const uniformParas = paraCounts.length >= 4 && paraCounts.every((n) => n === paraCounts[0]);
  const flat = val<number>("sentence_count", 0) >= 8 && cv !== null && cv < 0.25;
  if (uniformParas || flat) {
    findings.push({
      ...advisory,
      id: "text-slop.rhythm",
      title: uniformParas ? `Every paragraph on the page is ${paraCounts[0]} sentences long` : "Sentences on the page are all about the same length",
      factIds: ids("paragraph_sentence_counts", "sentence_length_cv", "sentence_count"),
      target: "body_copy",
      action: "change",
      recommendation: "Vary the rhythm: mix short sentences with longer ones, and let paragraphs run as long as the point needs.",
    });
  }
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

function roundTo(n: number, step: number): number {
  return Math.round(n / step) * step;
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}


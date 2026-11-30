// Critic (PLAN "Critic: borrowed verification rules, an original conflict table"). One LLM call
// rules on every code-detected conflict; anything it leaves out, or gets wrong, falls back to the
// code ruling for that conflict. The critic sees only the conflicts, the rebuttals and the facts
// they cite. Posture and verdict scale adapted from the developer's own webapp-security-audit and
// competitive-website-audit skills; "a council that agrees is a mirror, not a board" adapted from
// coreyhaines31/marketingskills skills/marketing-council, MIT.

import { z } from "zod";
import { ROOM_TITLES, type Conflict, type CriticStage, type Fact, type Rebuttal, type Ruling } from "@/lib/contracts";
import { clipSentence } from "@/lib/findings";
import { zSeverity } from "@/lib/llm";
import { severityRank } from "@/lib/score";
import { codeRulingsFor, stronger } from "./rulings";

// Models often answer "CONFIRMED" or "needs_runtime"; accept those spellings.
const loose = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase().replace(/_/g, "-") : v), schema);

const CriticAnswer = z.object({
  rulings: z.array(
    z.object({
      conflictId: z.string(),
      positions: z.array(
        z.object({
          side: loose(z.enum(["a", "b"])),
          verdict: loose(z.enum(["confirmed", "partial", "refuted", "needs-runtime"])),
          evidence: z.string(),
          factIds: z.array(z.string()).default([]),
        }),
      ),
      outcome: loose(z.enum(["a", "b", "compromise"])),
      ruling: z.string().min(1),
      reason: z.string().min(1),
      tradeoff: z.string().default(""),
      severity: loose(zSeverity),
      fixAssessment: z.string().optional(),
    }),
  ),
});
type CriticAnswer = z.infer<typeof CriticAnswer>;

const SYSTEM = `You are the Critic. Code has found conflicts between specialist rooms: pairs of recommendations that pull the same part of a website in different directions. Rule on each conflict.
For each position give a verdict: "confirmed" (the facts it cites directly support it), "partial" (true but overstated, incomplete or outweighed), "refuted" (the facts contradict it) or "needs-runtime" (only a real browser session or the owner could settle it). A position with no evidence cannot be confirmed. Quote or name the facts in "evidence".
Then pick the outcome: "a", "b" or "compromise". Give the ruling in one or two plain sentences, the reason, the underlying trade-off, a recommended severity, and a fix assessment: are the proposed fixes complete or over-engineered, and how do they interact?
Expect to demote, not only reorder: medium is the tier most often over-rated. Down-rate the theoretical and say so rather than inflating. Never rate a conflict above the more severe of its two findings.
Weigh the conflict's standing rule when it has one; depart from it only when the facts say so, and say why. Watch for unsupported claims, generic filler, mis-prioritised items and advice wrong for this kind of site.
A council that agrees is a mirror, not a board: do not split the difference by reflex. A rebuttal is a room arguing its own case, not evidence.
Compare each recommendation with the measured value it rests on: when the value already meets what the recommendation asks for, that position is refuted or partial, and say which number shows it.
Lengths: evidence one sentence naming the fact ids and values; ruling at most two sentences; reason at most 50 words; tradeoff one sentence; fixAssessment at most two sentences.
The owner reads ruling, reason, tradeoff and fixAssessment: everyday words, rooms named by their titles, the standing rule applied without naming it, and a technical name only with a few plain words after it in brackets. The site type is the classifier's guess: lean on it only as "if this is a ... site".`;

const MAX_TEXT = 400;

function describe(c: Conflict, rebuttals: Rebuttal[]): string {
  const sideText = (s: "a" | "b") => {
    const x = c[s];
    return `  ${s}: ${ROOM_TITLES[x.room]} says ${x.action} ${x.target} (${x.severity}): "${x.title}". Recommends: ${x.recommendation} Facts: ${x.factIds.join(", ")}`;
  };
  const replies = rebuttals
    .filter((r) => r.conflictId === c.id)
    .map((r) => `  reply from ${ROOM_TITLES[r.room]}${r.concedes ? " (concedes)" : ""}: ${r.text}`);
  return [`${c.id}: ${c.tradeoff}${c.rule ? `. Standing rule: ${c.rule}` : ""}`, sideText("a"), sideText("b"), ...replies].join("\n");
}

function task(conflicts: Conflict[], rebuttals: Rebuttal[], siteType: string): string {
  const n = conflicts.length;
  return `${n} conflict${n === 1 ? "" : "s"}: answer with ${n} ruling${n === 1 ? "" : "s"}, one for each of ${conflicts.map((c) => c.id).join(", ")}.
The classifier's guess at the site type: ${siteType}.
Conflicts:
${conflicts.map((c) => describe(c, rebuttals)).join("\n\n")}

Answer with one ruling per conflict in exactly this shape. The example shows the shape and tone only: two rulings, one a compromise and one a refutation; neither outcome is the default, and every detail comes from these conflicts and facts.
Example: {"rulings":[{"conflictId":"conflict.1","positions":[{"side":"a","verdict":"confirmed","evidence":"example.policy_present is false: no security policy is sent","factIds":["example.policy_present"]},{"side":"b","verdict":"partial","evidence":"example.inline_css_bytes is 14000: the inline styles are real but small","factIds":["example.inline_css_bytes"]}],"outcome":"compromise","ruling":"Add the policy and allow the inline styles by a fingerprint (hash) instead of allowing all inline code.","reason":"Both facts hold; the fingerprint keeps the fast first paint and the protection.","tradeoff":"A strict security policy against styles written into the page","severity":"medium","fixAssessment":"Adding the policy alone would break the inline styles; the fingerprint does both."},{"conflictId":"conflict.2","positions":[{"side":"a","verdict":"confirmed","evidence":"example.word_count is 180: the page has little text","factIds":["example.word_count"]},{"side":"b","verdict":"refuted","evidence":"example.element_count is 600, well under the 1,500 where phones slow down","factIds":["example.element_count"]}],"outcome":"a","ruling":"Add the two short paragraphs about your services; they will not slow the page.","reason":"The page is small, so a little more text costs nothing in speed.","tradeoff":"More words for visitors against a heavier page","severity":"medium","fixAssessment":"Adding the text is enough; no speed work is needed for it."}]}`;
}

// Long cited facts (sampled paragraphs, the main-text excerpt) in full: the <facts> block shows
// only their first 300 characters, and they are page text, so they go in <page_evidence>.
function longFacts(conflicts: Conflict[], facts: Fact[]): string {
  const cited = new Set(conflicts.flatMap((c) => [...c.a.factIds, ...c.b.factIds]));
  return facts
    .filter((f) => cited.has(f.id))
    .map((f) => ({ id: f.id, text: typeof f.value === "string" ? f.value : JSON.stringify(f.value) }))
    .filter((x) => x.text.length > 300 && !x.text.startsWith("data:"))
    .map((x) => `${x.id} (full value): ${x.text}`)
    .join("\n\n");
}

const clip = (s: string) => clipSentence(s, MAX_TEXT);

// Lay one AI ruling over the code ruling for the same conflict, keeping only what checks out.
function merge(base: Ruling, c: Conflict, ai: CriticAnswer["rulings"][number], known: Set<string>): Ruling {
  const positions = base.positions.map((p) => {
    const m = ai.positions.find((q) => q.side === p.side);
    if (!m || !m.evidence.trim()) return p; // evidence is mandatory: keep the code position
    const ids = m.factIds.filter((id) => known.has(id) && c[p.side].factIds.includes(id));
    const verdict = m.verdict === "confirmed" && !ids.length ? "partial" : m.verdict;
    return { ...p, verdict, evidence: clip(m.evidence), factIds: ids.length ? ids : p.factIds };
  });
  const verdictOf = (s: "a" | "b") => positions.find((p) => p.side === s)!.verdict;
  let outcome = ai.outcome;
  if (outcome !== "compromise" && verdictOf(outcome) === "refuted") {
    const other = outcome === "a" ? "b" : "a";
    outcome = verdictOf(other) === "refuted" ? "compromise" : other;
  }
  // The model's own ruling text names the side it picked; when code overrides that, say so instead.
  const overridden = outcome !== ai.outcome;
  const ruling = !overridden
    ? clip(ai.ruling)
    : outcome === "compromise"
      ? `The facts contradict both rooms, so neither change goes ahead as proposed.`
      : `${ROOM_TITLES[c[outcome].room]}'s point stands: ${c[outcome].recommendation}`;
  const reason = overridden ? `The critic found the facts contradict ${ROOM_TITLES[c[ai.outcome as "a" | "b"].room]}'s position, so it cannot win.` : clip(ai.reason);
  const ceiling = stronger(c.a.severity, c.b.severity);
  const severity = severityRank(ai.severity) < severityRank(ceiling) ? ceiling : ai.severity; // demote only
  const fix = ai.fixAssessment?.trim();
  return {
    conflictId: c.id,
    positions,
    outcome,
    ruling,
    reason,
    tradeoff: clip(ai.tradeoff) || c.tradeoff,
    severity,
    ...(fix ? { fixAssessment: clip(fix) } : base.fixAssessment ? { fixAssessment: base.fixAssessment } : {}),
    by: "critic",
  };
}

export const critic: CriticStage = {
  async rule({ conflicts, rebuttals, facts, siteType }, llm) {
    const base = codeRulingsFor(conflicts, facts, rebuttals);
    if (!llm || !conflicts.length) return base;
    const evidence = longFacts(conflicts, facts);
    const r = await llm.json({
      system: SYSTEM,
      task: task(conflicts, rebuttals, siteType.type),
      facts,
      ...(evidence ? { evidence } : {}),
      schema: CriticAnswer,
      maxTokens: Math.min(2400, 400 + 260 * conflicts.length),
      tier: "main",
    });
    if (!r.ok) return base;
    const known = new Set(facts.map((f) => f.id));
    return base.map((b, i) => {
      const ai = r.data.rulings.find((x) => x.conflictId === b.conflictId);
      return ai ? merge(b, conflicts[i], ai, known) : b;
    });
  },
};

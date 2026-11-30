// Google's helpful-content self-assessment questions as a checklist, answered yes / partly / no
// (by code where a computed fact settles it, otherwise by the optional LLM with a quoted span).
// The score is arithmetic in code. Question wording paraphrased from Google Search Central,
// "Creating helpful, reliable, people-first content". E-E-A-T sub-weights from claude-seo
// skills/seo-content (MIT), stated there as that skill's own scoring model: a heuristic.

import type { ScoreLine } from "@/lib/contracts";

export type Answer = "yes" | "partly" | "no";
export type Bucket = "experience" | "expertise" | "authoritativeness" | "trust";
export type QuestionId = "Q1" | "Q2" | "Q3" | "Q4" | "Q5" | "Q6" | "Q7" | "Q8" | "Q9" | "Q10";

export const BUCKET_WEIGHTS: Record<Bucket, number> = { experience: 20, expertise: 25, authoritativeness: 25, trust: 30 };

// llm: the model may answer it (with a quote); otherwise only code answers it.
export const QUESTIONS: { id: QuestionId; bucket: Bucket; text: string; llm: boolean }[] = [
  { id: "Q1", bucket: "experience", text: "Does the content show first-hand experience, such as having used the product or visited the place?", llm: true },
  { id: "Q2", bucket: "expertise", text: "Does it provide original information, reporting, research or analysis?", llm: true },
  { id: "Q3", bucket: "expertise", text: "Does it give a substantial, complete description of its topic?", llm: true },
  { id: "Q4", bucket: "expertise", text: "Does it show the expertise of the people behind it?", llm: true },
  { id: "Q5", bucket: "authoritativeness", text: "Is it clear who is behind the site or the content?", llm: false },
  { id: "Q6", bucket: "authoritativeness", text: "Does it cite sources or link to evidence for its claims?", llm: true },
  { id: "Q7", bucket: "trust", text: "Can a visitor find how to contact the business, and its privacy policy and terms?", llm: false },
  { id: "Q8", bucket: "trust", text: "Is the text free of spelling mistakes?", llm: false },
  { id: "Q9", bucket: "trust", text: "Is the page written to help people, rather than mainly to attract search clicks?", llm: true },
  { id: "Q10", bucket: "trust", text: "Does the page title use the words the page itself is about?", llm: false },
];

export interface Judged {
  answer: Answer | null; // null: not measured
  by: "code" | "llm";
  factIds: string[];
  quote?: string;
}

const VALUE: Record<Answer, number> = { yes: 1, partly: 0.5, no: 0 };
const round1 = (n: number) => Math.round(n * 10) / 10;

export const CHECKLIST_METHOD =
  "Google's helpful-content questions, grouped by E-E-A-T weight (experience 20, expertise 25, authoritativeness 25, trust 30): each answered question earns an equal share of its group's weight (yes full, partly half, no none); unanswered questions and empty groups leave the total, which is scaled to 100.";

// Weighted sum: a group's weight is split evenly over its answered questions; groups with no
// answer leave the denominator. raw is null when nothing was answered. notAsked: questions kept from
// the model on this page (article questions on a home page).
export function scoreChecklist(judged: Record<QuestionId, Judged>, notAsked: ReadonlySet<QuestionId> = new Set()): { raw: number | null; lines: ScoreLine[] } {
  const answered = (b: Bucket) => QUESTIONS.filter((q) => q.bucket === b && judged[q.id].answer !== null).length;
  let earned = 0;
  let possible = 0;
  const lines: ScoreLine[] = QUESTIONS.map((q) => {
    const j = judged[q.id];
    const how =
      j.by === "llm" ? "AI judgement with quote" : j.answer !== null ? "code" : notAsked.has(q.id) ? "about articles and guides, not asked of a home page" : q.llm ? "needs the AI reader" : "could not run";
    const label = `${q.id} ${q.text} (${how})`;
    if (j.answer === null) return { check: label, result: "not-measured", points: 0, factIds: j.factIds };
    const share = BUCKET_WEIGHTS[q.bucket] / answered(q.bucket);
    earned += share * VALUE[j.answer];
    possible += share;
    return {
      check: label,
      result: j.answer === "yes" ? "pass" : j.answer === "partly" ? "partial" : "fail",
      points: round1(share * VALUE[j.answer]),
      outOf: round1(share),
      factIds: j.factIds,
    };
  });
  return { raw: possible ? (earned / possible) * 100 : null, lines };
}

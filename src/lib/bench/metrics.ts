// Deterministic benchmark metrics over one model's run in a /api/compare stream. Scores are computed
// in code and identical across models, so these measure only what the model changes: whether its
// answers were usable, what they cited, what they cost and how long they took. Pure: no network.

import type { CompareStreamEvent, LlmCallOutcome, StreamEvent } from "../contracts";
import { isVerbatim } from "../llm";
import { MODEL_IDS, ROLES, type ModelId, type Role } from "../models";

type Ev = CompareStreamEvent;
type Of<K extends StreamEvent["type"]> = Extract<StreamEvent, { type: K }>;
const of = <K extends StreamEvent["type"]>(events: readonly Ev[], type: K) => events.filter((e) => e.type === type) as unknown as Of<K>[];

export interface RunMetrics {
  model: ModelId;
  completed: boolean; // the run reached done without a fatal error
  rooms: number; // room_finished events
  roomsAi: number; // rooms whose result used the model's answer
  calls: number; // logical LLM calls (one request and its retry)
  answeredCalls: number; // calls where the model returned some text at least once
  firstTryValid: number; // answered calls whose first answer parsed and validated
  retried: number; // answered calls that needed the one retry
  outcomes: Partial<Record<LlmCallOutcome, number>>; // per HTTP call
  badFactIds: string[]; // "<finding or conflict id>: <fact id>" for cited ids not in the run's facts
  unverbatimQuotes: string[]; // "<finding id>: <quote>" for evidence not found in any fact
  latencyMs: Record<Role, number[]>; // per HTTP call
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  conflicts: number;
  rulings: number;
  criticRulings: number; // rulings the critic model wrote (not the code fallback)
  planByChair: boolean;
  nowIds: string[]; // plan NOW finding ids
}

// Outcomes after which callJson sends another attempt of the same call.
const CONTINUES = new Set<LlmCallOutcome>(["invalid_output", "truncated", "image_rejected", "schema_rejected", "rate_limited"]);
// Outcomes where the model returned text.
const ANSWERED = new Set<LlmCallOutcome>(["ok", "invalid_output", "truncated"]);

// The events of each model's run, in stream order. Events without a model (a refusal before any
// run started) belong to no model.
export function splitByModel(events: readonly Ev[]): Partial<Record<ModelId, Ev[]>> {
  const out: Partial<Record<ModelId, Ev[]>> = {};
  for (const e of events) if (e.model) (out[e.model] ??= []).push(e);
  return out;
}

export function runMetrics(model: ModelId, events: readonly Ev[]): RunMetrics {
  const facts = of(events, "facts").flatMap((e) => e.facts);
  const factIds = new Set(facts.map((f) => f.id));
  // Every fact value and evidence string: page text reaches the rooms only through facts.
  const corpus = facts.map((f) => `${typeof f.value === "string" ? f.value : JSON.stringify(f.value)}\n${f.evidence ?? ""}`).join("\n");
  const results = of(events, "room_finished").map((e) => e.result);
  const rulings = of(events, "ruling").map((e) => e.ruling);
  const plan = of(events, "plan").at(-1)?.plan;
  const usage = of(events, "usage").at(-1)?.usage;
  const records = usage?.records ?? [];

  const cited = [
    ...results.flatMap((r) => r.findings.map((f) => ({ where: f.id, ids: f.factIds }))),
    ...rulings.flatMap((r) => r.positions.map((p) => ({ where: r.conflictId, ids: p.factIds }))),
  ];
  const unverbatimQuotes = results
    .filter((r) => r.usedLlm)
    .flatMap((r) => r.findings.flatMap((f) => (f.evidence ?? []).filter((q) => !isVerbatim(q, corpus)).map((q) => `${f.id}: ${q.slice(0, 120)}`)));

  // shortcut: attempts are grouped by label, so two rebuttals of one room whose records interleave
  // can be counted as one call and its retry; group by a call id if records ever carry one.
  let calls = 0;
  let answeredCalls = 0;
  let firstTryValid = 0;
  let retried = 0;
  const open = new Map<string, { answered: number }>();
  const outcomes: RunMetrics["outcomes"] = {};
  const latencyMs: Record<Role, number[]> = { rooms: [], judge: [] };
  for (const r of records) {
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    latencyMs[r.role].push(r.latencyMs);
    let call = open.get(r.label);
    if (!call) {
      calls++;
      call = { answered: 0 };
    }
    if (ANSWERED.has(r.outcome)) {
      call.answered++;
      if (call.answered === 1) answeredCalls++;
      if (call.answered === 1 && r.outcome === "ok") firstTryValid++;
      if (call.answered === 2) retried++;
    }
    if (CONTINUES.has(r.outcome)) open.set(r.label, call);
    else open.delete(r.label);
  }

  return {
    model,
    completed: of(events, "done").length > 0 && !events.some((e) => e.type === "error" && e.fatal),
    rooms: results.length,
    roomsAi: results.filter((r) => r.usedLlm).length,
    calls,
    answeredCalls,
    firstTryValid,
    retried,
    outcomes,
    badFactIds: cited.flatMap((c) => c.ids.filter((id) => !factIds.has(id)).map((id) => `${c.where}: ${id}`)),
    unverbatimQuotes,
    latencyMs,
    inputTokens: usage ? ROLES.reduce((n, role) => n + usage.byRole[role].inputTokens, 0) : 0,
    outputTokens: usage ? ROLES.reduce((n, role) => n + usage.byRole[role].outputTokens, 0) : 0,
    costUsd: usage?.totalUsd ?? 0,
    conflicts: of(events, "conflict").length,
    rulings: rulings.length,
    criticRulings: rulings.filter((r) => r.by === "critic").length,
    planByChair: plan?.by === "chair",
    nowIds: plan?.now.map((i) => i.findingId) ?? [],
  };
}

// Nearest-rank percentile; null for no samples.
export function percentile(xs: readonly number[], p: number): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

// Jaccard similarity of two id sets; null when both are empty (nothing to agree on).
export function jaccard(a: readonly string[], b: readonly string[]): number | null {
  const A = new Set(a);
  const B = new Set(b);
  const union = new Set([...A, ...B]).size;
  return union ? [...A].filter((x) => B.has(x)).length / union : null;
}

const ratio = (a: number, b: number) => (b ? a / b : null);
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : null);

export interface ModelSummary {
  model: ModelId;
  audits: number;
  completed: number;
  aiRoomRate: number | null; // rooms that used the model's answer / rooms
  firstTryValidRate: number | null;
  retryRate: number | null;
  invalidOutputs: number; // answers that failed JSON parsing or schema validation
  truncated: number;
  schemaRejected: number; // provider refused the structured-output schema (re-sent without it)
  refusals: number;
  timeouts: number;
  rateLimited: number;
  errors: number;
  badFactIds: number;
  unverbatimQuotes: number;
  latency: Record<Role, { p50: number | null; p95: number | null }>;
  costPerAudit: number | null;
  inputTokensPerAudit: number | null;
  outputTokensPerAudit: number | null;
  criticRulingsPerAudit: number | null;
  chairPlanRate: number | null;
  nowItemsPerAudit: number | null;
}

export function summarise(model: ModelId, runs: readonly RunMetrics[]): ModelSummary {
  const sum = (f: (r: RunMetrics) => number) => runs.reduce((n, r) => n + f(r), 0);
  const count = (o: LlmCallOutcome) => sum((r) => r.outcomes[o] ?? 0);
  const latency = Object.fromEntries(
    ROLES.map((role) => {
      const xs = runs.flatMap((r) => r.latencyMs[role]);
      return [role, { p50: percentile(xs, 50), p95: percentile(xs, 95) }];
    }),
  ) as ModelSummary["latency"];
  return {
    model,
    audits: runs.length,
    completed: runs.filter((r) => r.completed).length,
    aiRoomRate: ratio(sum((r) => r.roomsAi), sum((r) => r.rooms)),
    firstTryValidRate: ratio(sum((r) => r.firstTryValid), sum((r) => r.answeredCalls)),
    retryRate: ratio(sum((r) => r.retried), sum((r) => r.answeredCalls)),
    invalidOutputs: count("invalid_output"),
    truncated: count("truncated"),
    schemaRejected: count("schema_rejected"),
    refusals: count("refused"),
    timeouts: count("timeout"),
    rateLimited: count("rate_limited"),
    errors: count("error"),
    badFactIds: sum((r) => r.badFactIds.length),
    unverbatimQuotes: sum((r) => r.unverbatimQuotes.length),
    latency,
    costPerAudit: mean(runs.map((r) => r.costUsd)),
    inputTokensPerAudit: mean(runs.map((r) => r.inputTokens)),
    outputTokensPerAudit: mean(runs.map((r) => r.outputTokens)),
    criticRulingsPerAudit: mean(runs.map((r) => r.criticRulings)),
    chairPlanRate: ratio(runs.filter((r) => r.planByChair).length, runs.length),
    nowItemsPerAudit: mean(runs.map((r) => r.nowIds.length)),
  };
}

// Mean Jaccard of NOW finding ids for every model pair, over the site runs where both models ran.
export function nowOverlap(siteRuns: readonly Partial<Record<ModelId, RunMetrics>>[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const [i, a] of MODEL_IDS.entries())
    for (const b of MODEL_IDS.slice(i + 1)) {
      const pairs = siteRuns.filter((s) => s[a] && s[b]);
      if (!pairs.length) continue;
      out[`${a} vs ${b}`] = mean(pairs.map((s) => jaccard(s[a]!.nowIds, s[b]!.nowIds)).filter((x): x is number => x !== null));
    }
  return out;
}

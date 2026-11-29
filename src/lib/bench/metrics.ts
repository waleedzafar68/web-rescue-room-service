// Deterministic benchmark metrics over one entry's run (a config, or one model for both roles) in a
// /api/compare stream. Scores are computed in code and identical across entries, so these measure
// only what the models change: whether their answers were usable, what they cited, what they cost
// and how long they took. Pure: no network.

import type { CompareStreamEvent, LlmCallOutcome, StreamEvent } from "../contracts";
import { isVerbatim } from "../llm";
import { ROLES, type ModelProfile, type Role } from "../models";

type Ev = CompareStreamEvent;
type Of<K extends StreamEvent["type"]> = Extract<StreamEvent, { type: K }>;
const of = <K extends StreamEvent["type"]>(events: readonly Ev[], type: K) => events.filter((e) => e.type === type) as unknown as Of<K>[];

export interface RunMetrics {
  entry: string; // the entry id: a ConfigId, or a ModelId for a --models run
  profile: ModelProfile | null; // from the usage event; null when the run sent none
  completed: boolean; // the run reached done without a fatal error
  durationMs: number | null; // the done event's time since the run started
  degraded: string[]; // "<room>: <reason>" for rooms the models left on code (llm_unavailable, error)
  timedOut: string[]; // rooms that did not finish before the time limit
  rooms: number; // room_finished events
  roomsAi: number; // rooms whose result used the model's answer
  calls: number; // logical LLM calls (one request and its retry)
  answeredCalls: number; // calls where the model returned some text at least once
  firstTryValid: number; // answered calls whose first answer parsed and validated
  retried: number; // answered calls that needed the one retry
  outcomes: Partial<Record<LlmCallOutcome, number>>; // per HTTP call
  badFactIds: string[]; // "<finding or conflict id>: <fact id>" for cited ids not in the run's facts
  unverbatimQuotes: string[]; // "<finding id>: <quote>" for evidence not found in any fact
  unverbatimQuotesAnyRoom?: string[]; // the same over every room, model-using or not (round 1)
  latencyMs: Record<Role, number[]>; // per HTTP call
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  conflicts: number;
  rulings: number;
  criticRulings: number; // rulings the critic model wrote (not the code fallback)
  planByChair: boolean;
  nowIds: string[]; // plan NOW finding ids
  // Added in round 1, beside the metrics above (which are computed exactly as before).
  roomsAsked: number; // rooms that sent the model at least one request (or failed trying)
  roomsAiOfAsked: number; // of those, rooms whose result used the model's answer
  degradedAsked: string[]; // model-caused degradations among the rooms that asked
  // Code-computed defects, zero-noise. Rules: a room score at or above 90% of its scale beside one
  // of its own measured issues of high or critical severity; two NOW or NEXT items with the same
  // target; a plan summary, title, why or checkIt line that contains a finding id or fact id.
  scoreContradictions: string[]; // "<room>: <score>/<outOf> with <finding id> <severity>"
  duplicatePlanTargets: string[]; // "<target>: <finding id>, <finding id>"
  internalIdsInPlanText: string[]; // "<where>: <id>"
}

// Outcomes after which callJson sends another attempt of the same call.
const CONTINUES = new Set<LlmCallOutcome>(["invalid_output", "truncated", "image_rejected", "schema_rejected", "rate_limited"]);
// Outcomes where the model returned text.
const ANSWERED = new Set<LlmCallOutcome>(["ok", "invalid_output", "truncated"]);

// Degradations the models cause. psi_unavailable, low_coverage and not_built come from the site or
// the code and are the same for every entry, so they are not counted against one.
const MODEL_DEGRADED = new Set(["llm_unavailable", "error"]);

// The events of each entry's run, in stream order. Events without an entry (a refusal before any
// run started) belong to none.
export function splitByEntry(events: readonly Ev[]): Record<string, Ev[]> {
  const out: Record<string, Ev[]> = {};
  for (const e of events) if (e.entry) (out[e.entry] ??= []).push(e);
  return out;
}

export function runMetrics(entry: string, events: readonly Ev[]): RunMetrics {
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
  const unverbatimOf = (rs: typeof results) =>
    rs.flatMap((r) => r.findings.flatMap((f) => (f.evidence ?? []).filter((q) => !isVerbatim(q, corpus)).map((q) => `${f.id}: ${q.slice(0, 120)}`)));
  const unverbatimQuotes = unverbatimOf(results.filter((r) => r.usedLlm));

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

  // A room asked the model when a call record carries its label (rooms label calls with their id),
  // or, on a live run, when it fell to code for a model reason: the client refuses a call past the
  // budget or a used-up balance before sending it, so that call leaves no record.
  const labels = new Set(records.map((r) => r.label));
  const live = of(events, "run")[0]?.mode === "live";
  const asked = results.filter((r) => labels.has(r.room) || r.degraded?.reason === "error" || (live && r.degraded?.reason === "llm_unavailable"));
  const planItems = plan ? [...plan.now, ...plan.next] : [];
  const byTarget = new Map<string, string[]>();
  for (const i of planItems) byTarget.set(i.target, [...(byTarget.get(i.target) ?? []), i.findingId]);
  const ids = [...new Set([...results.flatMap((r) => r.findings.map((f) => f.id)), ...factIds])].filter((id) => id.includes("."));
  const planTexts: [string, string][] = plan
    ? [["summary", plan.summary], ...[...plan.now, ...plan.next, ...plan.later].flatMap((i) => [[`${i.findingId} title`, i.title], [`${i.findingId} why`, i.why], [`${i.findingId} checkIt`, i.checkIt]] as [string, string][])]
    : [];
  const idPattern = (id: string) => new RegExp(`(^|[^\\w.-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);

  return {
    entry,
    profile: usage?.profile ?? null,
    completed: of(events, "done").length > 0 && !events.some((e) => e.type === "error" && e.fatal),
    durationMs: of(events, "done").at(-1)?.t ?? null,
    degraded: results.flatMap((r) => (r.degraded && MODEL_DEGRADED.has(r.degraded.reason) ? [`${r.room}: ${r.degraded.reason}`] : [])),
    timedOut: results.flatMap((r) => (r.degraded?.reason === "timeout" ? [r.room] : [])),
    rooms: results.length,
    roomsAi: results.filter((r) => r.usedLlm).length,
    calls,
    answeredCalls,
    firstTryValid,
    retried,
    outcomes,
    badFactIds: cited.flatMap((c) => c.ids.filter((id) => !factIds.has(id)).map((id) => `${c.where}: ${id}`)),
    unverbatimQuotes,
    unverbatimQuotesAnyRoom: unverbatimOf(results),
    latencyMs,
    inputTokens: usage ? ROLES.reduce((n, role) => n + usage.byRole[role].inputTokens, 0) : 0,
    outputTokens: usage ? ROLES.reduce((n, role) => n + usage.byRole[role].outputTokens, 0) : 0,
    costUsd: usage?.totalUsd ?? 0,
    conflicts: of(events, "conflict").length,
    rulings: rulings.length,
    criticRulings: rulings.filter((r) => r.by === "critic").length,
    planByChair: plan?.by === "chair",
    nowIds: plan?.now.map((i) => i.findingId) ?? [],
    roomsAsked: asked.length,
    roomsAiOfAsked: asked.filter((r) => r.usedLlm).length,
    degradedAsked: asked.flatMap((r) => (r.degraded && MODEL_DEGRADED.has(r.degraded.reason) ? [`${r.room}: ${r.degraded.reason}`] : [])),
    scoreContradictions: results.flatMap((r) =>
      typeof r.score === "number" && r.outOf > 0 && r.score >= 0.9 * r.outOf
        ? r.findings
            .filter((f) => f.kind === "issue" && f.status === "measured" && (f.severity === "high" || f.severity === "critical"))
            .map((f) => `${r.room}: ${r.score}/${r.outOf} with ${f.id} ${f.severity}`)
        : [],
    ),
    duplicatePlanTargets: [...byTarget].filter(([, xs]) => xs.length > 1).map(([t, xs]) => `${t}: ${xs.join(", ")}`),
    internalIdsInPlanText: planTexts.flatMap(([where, text]) => ids.filter((id) => idPattern(id).test(text)).map((id) => `${where}: ${id}`)),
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

export interface EntrySummary {
  entry: string;
  audits: number;
  completed: number;
  totalUsd: number; // every audit of this entry, all sites and repeats
  durationMsPerAudit: number | null;
  degradedRooms: number; // over every audit
  timedOutRooms: number;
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
  // Round 1 additions (see RunMetrics).
  askedRoomUseRate: number | null; // rooms that used the model's answer / rooms that asked it
  degradedAskedRooms: number;
  scoreContradictions: number;
  duplicatePlanTargets: number;
  internalIdsInPlanText: number;
}

export function summarise(entry: string, runs: readonly RunMetrics[]): EntrySummary {
  const sum = (f: (r: RunMetrics) => number) => runs.reduce((n, r) => n + f(r), 0);
  const count = (o: LlmCallOutcome) => sum((r) => r.outcomes[o] ?? 0);
  const latency = Object.fromEntries(
    ROLES.map((role) => {
      const xs = runs.flatMap((r) => r.latencyMs[role]);
      return [role, { p50: percentile(xs, 50), p95: percentile(xs, 95) }];
    }),
  ) as EntrySummary["latency"];
  return {
    entry,
    audits: runs.length,
    completed: runs.filter((r) => r.completed).length,
    totalUsd: sum((r) => r.costUsd),
    durationMsPerAudit: mean(runs.flatMap((r) => (r.durationMs === null ? [] : [r.durationMs]))),
    degradedRooms: sum((r) => r.degraded.length),
    timedOutRooms: sum((r) => r.timedOut.length),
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
    askedRoomUseRate: ratio(sum((r) => r.roomsAiOfAsked ?? 0), sum((r) => r.roomsAsked ?? 0)),
    degradedAskedRooms: sum((r) => r.degradedAsked?.length ?? 0),
    scoreContradictions: sum((r) => r.scoreContradictions?.length ?? 0),
    duplicatePlanTargets: sum((r) => r.duplicatePlanTargets?.length ?? 0),
    internalIdsInPlanText: sum((r) => r.internalIdsInPlanText?.length ?? 0),
  };
}

// Mean Jaccard of NOW finding ids for every entry pair (in the order given), over the site runs
// where both entries ran: how far two configs agree on what to fix first.
export function nowOverlap(siteRuns: readonly Partial<Record<string, RunMetrics>>[], entries: readonly string[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const [i, a] of entries.entries())
    for (const b of entries.slice(i + 1)) {
      const pairs = siteRuns.filter((s) => s[a] && s[b]);
      if (!pairs.length) continue;
      out[`${a} vs ${b}`] = mean(pairs.map((s) => jaccard(s[a]!.nowIds, s[b]!.nowIds)).filter((x): x is number => x !== null));
    }
  return out;
}

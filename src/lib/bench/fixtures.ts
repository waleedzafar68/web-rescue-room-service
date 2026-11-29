// Test fixtures for the benchmark: one entry's /api/compare event stream (one model for both roles),
// small enough to reason about by hand. Used only by the *.test.ts files next to it.

import type { CompareStreamEvent, Fact, Finding, LlmCallOutcome, LlmCallRecord, RoomResult } from "../contracts";
import type { ModelId, Role } from "../models";

export const FACTS: Fact[] = [
  { id: "content.main_text_excerpt", value: "We surveyed 40 local customers about prices and opening hours.", source: "html" },
  { id: "content.word_count", value: 412, source: "derived" },
];
export const SPEED_FACTS: Fact[] = [{ id: "psi.lcp_ms", value: 4200, source: "psi", label: "Largest paint" }];

export function finding(id: string, over: Partial<Finding> = {}): Finding {
  return {
    id,
    room: "content",
    kind: "issue",
    title: `Fix ${id}`,
    severity: "medium",
    status: "measured",
    confidence: "likely",
    factIds: ["content.main_text_excerpt"],
    target: "body_copy",
    action: "change",
    effort: "hours",
    impact: "medium",
    recommendation: `Do ${id}.`,
    ...over,
  };
}

const result = (room: RoomResult["room"], findings: Finding[], usedLlm: boolean): RoomResult => ({
  room,
  score: 70,
  outOf: 100,
  scoreLabel: "test",
  working: null,
  findings,
  notes: [],
  usedLlm,
});

export const rec = (label: string, outcome: LlmCallOutcome, latencyMs = 1000, role: Role = "rooms", model: ModelId = "deepseek-flash"): LlmCallRecord => ({
  label,
  role,
  model,
  servedBy: model,
  outcome,
  at: "2026-11-28T12:00:00.000Z",
  latencyMs,
  usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200 },
  costUsd: 0.001,
});

// The "messy" run: a bad fact citation, an unverbatim quote, a retry, a refusal, a timeout and a
// schema rejection. The "clean" run: everything first try. nowIds pick the plan's NOW items. Events
// are tagged with entry (default the model id, as a --models run sends).
export function fixtureRun(
  model: ModelId,
  variant: "messy" | "clean",
  nowIds: string[] = ["content.thin", "speed.hero"],
  extraText = "",
  entry: string = model,
): CompareStreamEvent[] {
  const messy = variant === "messy";
  const contentFindings = [
    finding("content.thin", {
      factIds: messy ? ["content.main_text_excerpt", "content.invented_fact"] : ["content.main_text_excerpt"],
      evidence: messy ? ["We surveyed 40 local customers", "Our award-winning team since 1990"] : ["We surveyed 40  local customers"],
      recommendation: `Say what the survey found.${extraText}`,
    }),
  ];
  const speedFindings = [finding("speed.hero", { room: "speed", target: "hero_image", factIds: ["psi.lcp_ms"], evidence: [messy ? "We invented this" : "4200"] })];
  const records = messy
    ? [
        rec("content", "invalid_output", 3000),
        rec("content", "ok", 2000),
        rec("speed", "refused", 500),
        rec("access", "timeout", 60000),
        rec("critic", "ok", 8000, "judge"),
        rec("chair", "schema_rejected", 100, "judge"),
        rec("chair", "ok", 9000, "judge"),
      ]
    : [rec("content", "ok", 1000), rec("speed", "ok", 1500), rec("critic", "ok", 4000, "judge"), rec("chair", "ok", 5000, "judge")];
  const totalUsd = records.length * 0.001;
  const byRole = (role: Role) => {
    const rs = records.filter((r) => r.role === role);
    return { model, calls: rs.length, costUsd: rs.length * 0.001, inputTokens: rs.length * 1000, outputTokens: rs.length * 200 };
  };
  const events: CompareStreamEvent[] = [
    { type: "run", t: 0, runId: "r", url: "https://example.org/", mode: "live", rooms: [], startedAt: "2026-11-28T12:00:00.000Z", recorded: null },
    { type: "facts", t: 1, room: "content", facts: FACTS },
    { type: "facts", t: 1, room: "speed", facts: SPEED_FACTS },
    { type: "room_finished", t: 2, room: "content", result: result("content", contentFindings, true) },
    // Messy: the refused speed call fell back to code, so its (code) evidence is not checked.
    {
      type: "room_finished",
      t: 2,
      room: "speed",
      result: { ...result("speed", speedFindings, !messy), ...(messy ? { degraded: { reason: "llm_unavailable" as const, detail: "The AI model declined to answer." } } : {}) },
    },
    {
      type: "conflict",
      t: 3,
      conflict: {
        id: "conflict.1",
        a: { room: "content", findingId: "content.thin", target: "body_copy", action: "change", severity: "medium", title: "Fix content.thin", recommendation: "r", factIds: ["content.main_text_excerpt"] },
        b: { room: "speed", findingId: "speed.hero", target: "hero_image", action: "change", severity: "high", title: "Fix speed.hero", recommendation: "r", factIds: ["psi.lcp_ms"] },
        tradeoff: "words against weight",
        source: "opposing-actions",
      },
    },
    {
      type: "ruling",
      t: 4,
      ruling: {
        conflictId: "conflict.1",
        positions: [
          { side: "a", findingId: "content.thin", verdict: "partial", evidence: "Only one survey line.", factIds: ["content.main_text_excerpt"] },
          { side: "b", findingId: "speed.hero", verdict: "confirmed", evidence: "LCP 4.2 s.", factIds: messy ? ["psi.made_up"] : ["psi.lcp_ms"] },
        ],
        outcome: "compromise",
        ruling: "Do both.",
        reason: "Both stand.",
        tradeoff: "none",
        severity: "high",
        by: "critic",
      },
    },
    {
      type: "plan",
      t: 5,
      plan: {
        now: nowIds.map((id) => ({ findingId: id, room: "content", target: "body_copy", title: `Do ${id}`, why: "w", checkIt: "c", severity: "high", effort: "hours", impact: "high", dependsOn: [] })),
        next: [],
        later: [],
        summary: `Fix the words.${extraText}`,
        verdict: "needs-work",
        working: [],
        by: "chair",
      },
    },
    {
      type: "usage",
      t: 6,
      usage: { profile: { rooms: model, judge: model }, budgetUsd: 1, totalUsd, calls: records.length, byRole: { rooms: byRole("rooms"), judge: byRole("judge") }, records },
    },
    { type: "done", t: 7, llmCalls: records.length },
  ];
  return events.map((e) => ({ ...e, entry }));
}

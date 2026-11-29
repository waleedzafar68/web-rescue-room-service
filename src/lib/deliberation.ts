// Deterministic fallbacks for the critic and the chair, used when no LLM answer is available and
// by the pipeline if a stage throws. They keep the run honest: rulings say they were made by
// code, and the plan never holds more than three NOW items.

import {
  ROOM_TITLES,
  type ActionPlan,
  type Conflict,
  type Finding,
  type PlanItem,
  type RoomResult,
  type Ruling,
  type Severity,
} from "./contracts";
import { severityRank } from "./score";

export const NOW_LIMIT = 3;

function stronger(a: Severity, b: Severity): Severity {
  return severityRank(a) <= severityRank(b) ? a : b;
}

export function codeRulings(conflicts: Conflict[]): Ruling[] {
  return conflicts.map((c) => {
    const ra = severityRank(c.a.severity);
    const rb = severityRank(c.b.severity);
    const outcome = ra < rb ? "a" : rb < ra ? "b" : "compromise";
    const winner = outcome === "a" ? c.a : outcome === "b" ? c.b : null;
    return {
      conflictId: c.id,
      positions: (["a", "b"] as const).map((s) => ({
        side: s,
        findingId: c[s].findingId,
        verdict: "partial" as const,
        evidence: `Rests on ${c[s].factIds.join(", ")}.`,
        factIds: c[s].factIds,
      })),
      outcome,
      ruling:
        c.rule ??
        (winner
          ? `${ROOM_TITLES[winner.room]}'s point is more severe, so it goes first.`
          : "Both points stand: do the one that protects visitors first, then check the other."),
      reason: "Ruled by code because no AI ruling was available: the more severe finding wins and a tie becomes a compromise.",
      tradeoff: c.tradeoff,
      severity: stronger(c.a.severity, c.b.severity),
      by: "code",
    };
  });
}

const IMPACT_RANK = { high: 0, medium: 1, low: 2 } as const;
const EFFORT_RANK = { hours: 0, "half-day": 1, "multi-day": 2 } as const;

function toItem(f: Finding, all: Finding[]): PlanItem {
  return {
    findingId: f.id,
    room: f.room,
    target: f.target,
    title: f.title,
    why: f.recommendation,
    checkIt: "Run the audit again after the change: this item should no longer appear.",
    severity: f.severity,
    effort: f.effort,
    impact: f.impact,
    dependsOn: (f.dependsOn ?? []).flatMap((t) => all.filter((g) => g.target === t && g.id !== f.id).map((g) => g.id)),
  };
}

// Rank by damage first (severity), then impact, then lower effort; losing sides of a ruling drop
// one severity step. NOW takes up to three critical, high or medium items.
export function codePlan(findings: Finding[], rulings: Ruling[], results: RoomResult[]): ActionPlan {
  const losers = new Set(
    rulings.flatMap((r) => (r.outcome === "compromise" ? [] : r.positions.filter((p) => p.side !== r.outcome).map((p) => p.findingId))),
  );
  const rank = (f: Finding) => severityRank(f.severity) + (losers.has(f.id) ? 1 : 0);
  const candidates = findings
    .filter((f) => (f.kind === "issue" || f.kind === "needs-input") && f.status === "measured" && f.target !== "audit_coverage")
    .sort(
      (a, b) =>
        rank(a) - rank(b) || IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact] || EFFORT_RANK[a.effort] - EFFORT_RANK[b.effort],
    );
  const urgent = candidates.filter((f) => rank(f) <= 2);
  const now = urgent.slice(0, NOW_LIMIT);
  const rest = candidates.filter((f) => !now.includes(f));
  const next = rest.slice(0, 7);
  const later = rest.slice(7);
  const worst = candidates[0]?.severity;
  const verdict = worst === "critical" ? "critical-issues" : worst === "high" ? "needs-work" : "strong-foundation";
  const strengths = findings.filter((f) => f.kind === "strength").map((f) => f.title);
  // Not beside an open medium-or-worse issue from the same room, and only for the checks that ran.
  const open = new Set(candidates.filter((f) => severityRank(f.severity) <= 2).flatMap((f) => f.mergedFrom ?? [f.room]));
  const scored = results.filter((r) => r.score !== null && r.outOf === 100 && (r.score ?? 0) >= 90 && !open.has(r.room));
  const working = [...strengths, ...scored.map((r) => `${ROOM_TITLES[r.room]} scored ${r.score} of 100 on the checks that ran.`)].slice(0, 5);
  const top = now.map((f) => f.title);
  return {
    now: now.map((f) => toItem(f, findings)),
    next: next.map((f) => toItem(f, findings)),
    later: later.map((f) => toItem(f, findings)),
    summary: top.length
      ? `Ordered by code from the rooms' findings, most damaging first. Start with: ${top.join("; ")}.`
      : "The rooms found nothing urgent to fix.",
    verdict,
    working,
    by: "code",
  };
}

// Whatever the chair returns, NOW holds at most three items; extras move to the top of NEXT.
export function enforceNowLimit(plan: ActionPlan): ActionPlan {
  if (plan.now.length <= NOW_LIMIT) return plan;
  return { ...plan, now: plan.now.slice(0, NOW_LIMIT), next: [...plan.now.slice(NOW_LIMIT), ...plan.next] };
}

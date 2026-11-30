// Deterministic fallbacks for the critic and the chair, used when no LLM answer is available and
// by the pipeline if a stage throws. They keep the run honest: rulings carry `by: "code"`, and
// the plan never holds more than three NOW items.

import {
  ROOM_TITLES,
  type ActionPlan,
  type AuditRoomId,
  type Conflict,
  type DegradedReason,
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
          ? `The more serious finding (${winner.severity} against ${(winner === c.a ? c.b : c.a).severity}) goes first: ${winner.recommendation}`
          : `Both findings are rated ${c.a.severity}, so neither change goes ahead alone: make one change to ${c.a.target.replace(/_/g, " ")} that meets both points.`),
      reason: c.rule
        ? "Decided by the standing rule for this pair."
        : winner
          ? "Decided by a fixed rule: the more serious finding goes first."
          : "Decided by a fixed rule: equal findings are both kept.",
      tradeoff: c.tradeoff,
      severity: stronger(c.a.severity, c.b.severity),
      by: "code",
    };
  });
}

// What a degraded room could not do, in owner words: never a room name.
const TOPIC: Record<AuditRoomId, string> = {
  searchability: "search and sharing tags",
  speed: "page speed",
  shield: "the security checks",
  access: "accessibility in a real browser",
  relevance: "the reading of your message",
  content: "the reading of your text",
  "text-slop": "the check for generic wording",
  "design-slop": "the design check",
  coach: "the comparison with leading sites",
  scout: "the site type",
};
const REASON: Record<DegradedReason, string> = {
  llm_unavailable: "the AI reading did not run or could not be used",
  psi_unavailable: "Google's test did not run",
  low_coverage: "the page's HTML gave it too little to read",
  timeout: "it ran out of time",
  error: "it failed",
  not_built: "not available",
};

// Rooms whose checks are all code: a missing AI explanation there leaves nothing unchecked.
const CODE_ROOMS = new Set<AuditRoomId>(["searchability", "speed", "shield", "access", "design-slop", "coach", "scout"]);
const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
// Shield's untested sub-check titles (its degraded detail), as short topics for the not-checked list.
const SHIELD_GAPS: [RegExp, string][] = [
  [/HSTS preload list/, "the HSTS preload list"],
  [/http:\/\/ to https:\/\/ redirect/, "the http:// to https:// redirect"],
  [/scripts were scanned for exposed keys/, "exposed keys in some script files"],
  [/Public DNS could not be checked/, "email and certificate records in public DNS"],
];

// The plan summary's closing line on what was not checked, written by code from the run's own results.
// Degraded rooms are one part, grouped by reason in a fixed room order, so finish order never changes the line.
export function coverageLine(findings: Finding[], results: RoomResult[]): string {
  const byReason = new Map<DegradedReason, string[]>();
  let shieldGap = "";
  for (const room of Object.keys(TOPIC) as AuditRoomId[]) {
    const degraded = results.find((r) => r.room === room)?.degraded;
    const reason = degraded?.reason;
    if (!reason || (reason === "llm_unavailable" && CODE_ROOMS.has(room))) continue;
    // Shield's low coverage is a few unscanned scripts, not the whole room: its own detail says what was left.
    if (room === "shield" && reason === "low_coverage") {
      shieldGap = andList(SHIELD_GAPS.filter(([re]) => re.test(degraded.detail)).map(([, topic]) => topic)) || "part of the security check";
      continue;
    }
    byReason.set(reason, [...(byReason.get(reason) ?? []), TOPIC[room]]);
  }
  const parts = byReason.size ? [[...byReason].map(([reason, topics]) => `${andList(topics)} (${REASON[reason]})`).join(", ")] : [];
  if (shieldGap) parts.push(shieldGap);
  // Only a "Not tested here:" label lists untested areas; other coverage titles give a reason after their colon.
  const cov = findings
    .filter((f) => f.target === "audit_coverage" && f.status !== "measured")
    .map((f) => f.title.match(/^Not tested here:\s+(.+)$/)?.[1])
    .filter((t): t is string => !!t)
    .sort()[0];
  if (cov) parts.push(cov.trim().replace(/[.\s]+$/, ""));
  const n = results.reduce((k, r) => k + (r.working?.lines.filter((l) => l.result === "not-measured").length ?? 0), 0);
  if (n) parts.push(`${n} scored check${n === 1 ? "" : "s"} marked "not measured" on the cards`);
  return ["This audit read one page, once.", ...(parts.length ? [`Not checked: ${parts.join("; ")}.`] : [])].join(" ");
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
  const urgent = candidates.filter((f) => rank(f) <= 2 && f.confidence !== "hypothesis");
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
    summary: `${
      top.length ? `Ordered by code from the rooms' findings, most damaging first. Start with: ${top.join("; ")}.` : "The rooms found nothing urgent to fix."
    } ${coverageLine(findings, results)}`,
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

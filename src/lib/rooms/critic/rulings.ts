// The critic's code-only rulings (PLAN "Critic: borrowed verification rules, an original conflict
// table"). Used when no AI ruling is available, and as the per-conflict default the AI answer is
// merged over. Verdict scale and "no evidence means it cannot be confirmed" adapted from the
// developer's own webapp-security-audit skill; the outcome rules are this app's own.

import { ROOM_TITLES, type Conflict, type ConflictSide, type Fact, type Rebuttal, type Ruling, type Severity } from "@/lib/contracts";
import { severityRank } from "@/lib/score";

// Table pairs whose standing rule picks a side. Every other table rule is a compromise that does
// both rooms' jobs (hash the inline CSS, keep one deferred analytics tag, a poster image ...).
const RULE_WINNER: Record<string, "a" | "b"> = {
  // "Specific, true detail wins over keyword volume, as Google's own guidance says."
  "searchability|text-slop|body_copy": "b",
  // "Keep a location page only where it says something true and specific about that place."
  "searchability|text-slop|location_pages": "b",
};

export function stronger(a: Severity, b: Severity): Severity {
  return severityRank(a) <= severityRank(b) ? a : b;
}

function show(v: Fact["value"]): string {
  if (typeof v === "string") return v.startsWith("data:") ? "an image" : v.length > 80 ? `${v.slice(0, 80)}...` : v;
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (v === null) return "none";
  if (Array.isArray(v)) return v.length ? v.slice(0, 3).map(show).join(", ") + (v.length > 3 ? ` and ${v.length - 3} more` : "") : "none";
  if (typeof v === "object") return show(JSON.stringify(v));
  return String(v);
}

// Plain evidence line from the facts a side cites: "Content-Security-Policy header: no (hdr.csp_present)".
export function evidenceFor(side: ConflictSide, facts: Fact[]): { text: string; found: boolean } {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const cited = side.factIds.map((id) => byId.get(id)).filter((f): f is Fact => !!f);
  if (!cited.length) return { text: `Cites ${side.factIds.join(", ") || "no facts"}, which this ruling could not read.`, found: false };
  const lines = cited.slice(0, 2).map((f) => {
    const quote = f.evidence ? ` "${f.evidence.slice(0, 120)}"` : "";
    return `${f.label ?? f.id}: ${show(f.value)}${quote} (${f.id})`;
  });
  return { text: lines.join("; "), found: true };
}

function conceded(rebuttals: Rebuttal[], c: Conflict, side: "a" | "b"): boolean {
  return rebuttals.some((r) => r.conflictId === c.id && r.findingId === c[side].findingId && r.concedes);
}

export function codeRuling(c: Conflict, facts: Fact[], rebuttals: Rebuttal[]): Ruling {
  const ra = severityRank(c.a.severity);
  const rb = severityRank(c.b.severity);
  const concA = conceded(rebuttals, c, "a");
  const concB = conceded(rebuttals, c, "b");
  const ruleWinner = c.source === "table" ? RULE_WINNER[`${c.a.room}|${c.b.room}|${c.b.target}`] : undefined;

  let outcome: Ruling["outcome"];
  let why: "concession" | "rule" | "severity";
  if (concA !== concB) [outcome, why] = [concA ? "b" : "a", "concession"];
  else if (c.source === "table") [outcome, why] = [ruleWinner ?? "compromise", "rule"];
  else [outcome, why] = [ra < rb ? "a" : rb < ra ? "b" : "compromise", "severity"];

  const winner = outcome === "compromise" ? null : c[outcome];
  const loser = outcome === "compromise" ? null : c[outcome === "a" ? "b" : "a"];
  const positions = (["a", "b"] as const).map((s) => {
    const ev = evidenceFor(c[s], facts);
    const lost = outcome !== "compromise" && s !== outcome;
    return { side: s, findingId: c[s].findingId, verdict: ev.found && !lost ? ("confirmed" as const) : ("partial" as const), evidence: ev.text, factIds: c[s].factIds };
  });

  let ruling: string;
  let reason: string;
  // Owner wording: by "code" marks these rulings, so the text names no room, no code and no AI.
  if (why === "concession") {
    ruling = `The other side accepted this point, so it goes ahead: ${winner!.recommendation}`;
    reason = "One side withdrew its point.";
  } else if (why === "rule") {
    ruling = c.rule ?? "Make both changes in a way that keeps both goals.";
    reason = "Decided by the standing rule for this pair.";
  } else if (winner) {
    ruling = `The more serious finding (${winner.severity} against ${loser!.severity}) goes first: ${winner.recommendation}`;
    reason = "Decided by a fixed rule: the more serious finding goes first.";
  } else {
    ruling = `Both findings are rated ${c.a.severity}, so neither change goes ahead alone: make one change to ${c.a.target.replace(/_/g, " ")} that meets both points.`;
    reason = "Decided by a fixed rule: equal findings are both kept.";
  }

  return {
    conflictId: c.id,
    positions,
    outcome,
    ruling,
    reason,
    tradeoff: c.tradeoff,
    severity: winner ? winner.severity : stronger(c.a.severity, c.b.severity),
    ...(winner
      ? { fixAssessment: `${ROOM_TITLES[winner.room]}'s fix goes first; ${ROOM_TITLES[loser!.room]}'s fix is done only in a way that keeps it.` }
      : c.rule
        ? { fixAssessment: "Either room's fix alone would undo the other's goal; the standing rule does both." }
        : {}),
    by: "code",
  };
}

export function codeRulingsFor(conflicts: Conflict[], facts: Fact[], rebuttals: Rebuttal[]): Ruling[] {
  return conflicts.map((c) => codeRuling(c, facts, rebuttals));
}

// Folds the event stream into what the screen shows. Pure, so a replay and a live run render the
// same way, and so it can be tested without a browser.

import {
  ROOM_IDS,
  ROOM_TITLES,
  type ActionPlan,
  type AuditRoomId,
  type Conflict,
  type DroppedFinding,
  type Fact,
  type Finding,
  type PrepassCounts,
  type Rebuttal,
  type RoomId,
  type RoomResult,
  type Ruling,
  type RunUsageSummary,
  type Severity,
  type SiteType,
  type StreamEvent,
} from "@/lib/contracts";
import { costUsd, ROLES, runEstimateUsd, type ModelProfile } from "@/lib/models";

export type RoomStatus = "waiting" | "examining" | "done" | "no-opinion" | "timed-out";

export interface RoomView {
  id: RoomId;
  title: string;
  status: RoomStatus;
  facts: Fact[];
  result: RoomResult | null;
}

export interface RunView {
  run: Extract<StreamEvent, { type: "run" }> | null;
  rooms: RoomView[];
  facts: Map<string, Fact>;
  prepass: { counts: PrepassCounts; dropped: DroppedFinding[] } | null;
  conflicts: Conflict[];
  rebuttals: Rebuttal[];
  rulings: Ruling[];
  plan: ActionPlan | null;
  fatal: Extract<StreamEvent, { type: "error" }> | null;
  notices: string[]; // non-fatal errors worth showing (rate limit, deadline, not signed in)
  usage: RunUsageSummary | null; // the run's cost and calls, sent just before done
  done: boolean;
  lastT: number;
}

export function emptyView(): RunView {
  return { run: null, rooms: [], facts: new Map(), prepass: null, conflicts: [], rebuttals: [], rulings: [], plan: null, fatal: null, notices: [], usage: null, done: false, lastT: 0 };
}

export function deriveView(events: StreamEvent[]): RunView {
  const v = emptyView();
  const rooms = new Map<RoomId, RoomView>();
  const room = (id: RoomId) => {
    let r = rooms.get(id);
    if (!r) rooms.set(id, (r = { id, title: ROOM_TITLES[id], status: "waiting", facts: [], result: null }));
    return r;
  };
  for (const e of events) {
    v.lastT = Math.max(v.lastT, e.t ?? 0);
    switch (e.type) {
      case "run":
        v.run = e;
        for (const r of e.rooms) room(r.id);
        break;
      case "room_started":
        if (room(e.room).status === "waiting") room(e.room).status = "examining";
        break;
      case "facts":
        room(e.room).facts = e.facts;
        for (const f of e.facts) v.facts.set(f.id, f);
        break;
      case "room_finished": {
        const r = room(e.room);
        r.result = e.result;
        r.status = e.result.degraded?.reason === "timeout" ? "timed-out" : e.result.degraded?.reason === "error" ? "no-opinion" : "done";
        break;
      }
      case "prepass":
        v.prepass = { counts: e.counts, dropped: e.dropped };
        break;
      case "conflict":
        v.conflicts.push(e.conflict);
        break;
      case "rebuttal":
        v.rebuttals.push(e.rebuttal);
        break;
      case "ruling":
        v.rulings.push(e.ruling);
        room("critic").status = "done";
        break;
      case "plan":
        v.plan = e.plan;
        room("chair").status = "done";
        break;
      case "error":
        if (e.fatal) v.fatal = e;
        else if (e.code === "rate_limited" || e.code === "deadline" || e.code === "unauthorized") v.notices.push(e.message);
        break;
      case "usage":
        v.usage = e.usage;
        break;
      case "done":
        v.done = true;
        break;
    }
  }
  v.rooms = ROOM_IDS.filter((id) => rooms.has(id)).map((id) => rooms.get(id)!);
  return v;
}

export const AUDIT_ROOM_COUNT = 10;

export function reportedCount(v: RunView): number {
  return v.rooms.filter((r) => r.id !== "critic" && r.id !== "chair" && r.result).length;
}

// ---------------------------------------------------------------------------------------------
// Plain-language labels
// ---------------------------------------------------------------------------------------------

export const ROOM_BLURBS: Record<RoomId, string> = {
  scout: "Works out what kind of site this is",
  searchability: "Can Google and AI assistants find and read it?",
  speed: "How fast it loads on a phone, from Google's own test",
  shield: "Security settings a visitor's browser can see",
  access: "Can people with disabilities use it?",
  relevance: "Does the page deliver what its title promises?",
  content: "Is it helpful and trustworthy, by Google's questions?",
  "text-slop": "Does the writing read as generic or template?",
  "design-slop": "Does it look like an unedited default?",
  coach: "How the leading sites in its category do it",
  critic: "Rules where two specialists disagree",
  chair: "Writes one plan: now, next and later",
};

export const SITE_TYPE_NAMES: Record<SiteType, string> = {
  "saas-software": "Software product",
  "ecommerce-retail": "Online shop",
  "marketplace-travel-hospitality": "Marketplace, travel or hospitality",
  "enterprise-corporate": "Large company",
  "local-services": "Local service business",
  "publisher-media-blog": "Publisher, news site or blog",
  "nonprofit-charity": "Nonprofit or charity",
  "government-public-sector": "Government or public service",
  "education-edtech": "School or learning platform",
  "portfolio-agency": "Portfolio, studio or agency",
  other: "No listed type",
};

export const SEVERITY_NAMES: Record<Severity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  info: "Note",
};

export const VERDICT_NAMES: Record<ActionPlan["verdict"], string> = {
  "strong-foundation": "Strong foundation",
  "needs-work": "Needs work",
  "critical-issues": "Critical issues",
};

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

export function bySeverity(a: Finding, b: Finding): number {
  return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
}

// The headline a card shows for its score: "85" of "/100", "A+" with the number, "2 of 3".
export function scoreParts(r: RoomResult): { big: string; small: string } | null {
  if (r.score === null) return null;
  if (r.room === "shield" && r.grade) return { big: r.grade, small: `${r.score}/100` };
  if (r.room === "coach") return { big: `${r.score}`, small: `of ${r.outOf} patterns` };
  if (r.outOf !== 100) return { big: `${r.score}`, small: `of ${r.outOf}` };
  return { big: `${r.score}`, small: "/100" };
}

// Share of the scale, for the small bar under a score; null when the score is not measured.
export function scoreShare(r: RoomResult): number | null {
  return r.score === null ? null : Math.max(0, Math.min(1, r.score / r.outOf));
}

// ---------------------------------------------------------------------------------------------
// Cost and usage
// ---------------------------------------------------------------------------------------------

// shortcut: typical token counts are a guess from measured prompt sizes (1,000 to 3,000 tokens);
// replace them with the benchmark's measured medians once it has run on real sites.
const TYPICAL: Record<(typeof ROLES)[number], { calls: number; input: number; output: number }> = {
  rooms: { calls: 12, input: 2_000, output: 500 },
  judge: { calls: 2, input: 4_000, output: 2_000 },
};
const OFF_PEAK = new Date("2026-11-28T12:00:00Z"); // a Saturday, so DeepSeek's off-peak price

// A rough cost per audit: a typical run at the off-peak price, up to the worst case the service
// reserves before the run (runEstimateUsd), which no run can exceed.
export function auditCostRange(profile: ModelProfile): { low: number; high: number } {
  const low = ROLES.reduce((sum, role) => {
    const t = TYPICAL[role];
    return sum + t.calls * costUsd(profile[role], { inputTokens: t.input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: t.output }, OFF_PEAK);
  }, 0);
  return { low, high: runEstimateUsd(profile) };
}

// Two significant figures is enough for an estimate: $0.011, $0.16, $1.62.
export function roughUsd(n: number): string {
  return `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;
}

// A billed amount, precise enough to compare cheap models: $0.0072, $0.164, $1.62.
export function usd(n: number): string {
  return `$${n === 0 ? "0.00" : n < 0.01 ? n.toFixed(4) : n < 1 ? n.toFixed(3) : n.toFixed(2)}`;
}

export interface UsageLine {
  usd: number;
  calls: number;
  failed: number; // calls that did not end with a valid answer (retries and refusals included)
  ms: number;
}

export function usageLine(v: RunView): UsageLine | null {
  if (!v.usage) return null;
  return { usd: v.usage.totalUsd, calls: v.usage.calls, failed: v.usage.records.filter((r) => r.outcome !== "ok").length, ms: v.lastT };
}

export function isAuditRoom(id: RoomId): id is AuditRoomId {
  return id !== "critic" && id !== "chair";
}

// Text-slop highlighter: split a paragraph into plain and marked runs for each flagged phrase.
export function markRuns(text: string, phrases: string[]): { text: string; mark: boolean }[] {
  const wanted = [...new Set(phrases.map((p) => p.trim()).filter((p) => p.length > 1))];
  if (!wanted.length) return [{ text, mark: false }];
  const escaped = wanted.sort((a, b) => b.length - a.length).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  return text
    .split(re)
    .filter((s) => s !== "")
    .map((s) => ({ text: s, mark: wanted.some((p) => p.toLowerCase() === s.toLowerCase()) }));
}

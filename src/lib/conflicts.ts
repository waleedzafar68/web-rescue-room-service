// Code-only deliberation steps (PLAN "Disagreement comes from structure, not conversation"):
// the pre-pass drops findings with no valid evidence and merges duplicates by target, then
// conflict detection finds opposing recommendations. No LLM is involved. The conflict table is
// original work seeded with the pairs the plan names for each room.

import {
  TARGETS,
  type Action,
  type AuditRoomId,
  type Confidence,
  type Conflict,
  type ConflictSide,
  type DroppedFinding,
  type Finding,
  type PrepassCounts,
  type Target,
} from "./contracts";
import { severityRank } from "./score";

interface TableSide {
  room: AuditRoomId;
  targets: Target[];
  actions?: Action[];
}

export interface ConflictTableEntry {
  a: TableSide;
  b: TableSide;
  tradeoff: string;
  rule: string;
}

// Known cross-room conflicts. A finding matching side a and another matching side b conflict,
// whatever their actions unless actions are listed.
export const CONFLICT_TABLE: ConflictTableEntry[] = [
  {
    a: { room: "speed", targets: ["third_party_scripts", "analytics_tag"], actions: ["remove", "change"] },
    b: { room: "searchability", targets: ["analytics_tag"], actions: ["keep", "add"] },
    tradeoff: "Page speed against measuring visitors",
    rule: "Keep one analytics tag, loaded after the page is usable, and remove the scripts nobody reads.",
  },
  {
    a: { room: "shield", targets: ["csp_header"], actions: ["add", "change"] },
    b: { room: "speed", targets: ["inline_css"], actions: ["add", "keep"] },
    tradeoff: "A strict security policy against inlined critical CSS",
    rule: "Allow the inline CSS by hash or nonce in the policy instead of using 'unsafe-inline'.",
  },
  {
    a: { room: "shield", targets: ["csp_header"], actions: ["add", "change"] },
    b: { room: "searchability", targets: ["analytics_tag"], actions: ["keep", "add"] },
    tradeoff: "A strict security policy against analytics and embeds",
    rule: "List the analytics and embed hosts the site really uses in the policy, then tighten it.",
  },
  {
    a: { room: "searchability", targets: ["body_copy"] },
    b: { room: "text-slop", targets: ["body_copy"] },
    tradeoff: "Keyword volume against specific, true detail",
    rule: "Specific, true detail wins over keyword volume, as Google's own guidance says.",
  },
  {
    a: { room: "content", targets: ["body_copy"] },
    b: { room: "text-slop", targets: ["body_copy"] },
    tradeoff: "Plain, readable sentences against specifics that lengthen them",
    rule: "Add the specifics in short sentences: names, places and numbers, one idea per sentence.",
  },
  {
    a: { room: "searchability", targets: ["location_pages"] },
    b: { room: "text-slop", targets: ["location_pages"] },
    tradeoff: "More landing pages against mass-produced pages",
    rule: "Keep a location page only where it says something true and specific about that place.",
  },
  {
    a: { room: "design-slop", targets: ["typeface"] },
    b: { room: "speed", targets: ["typeface", "font_loading"] },
    tradeoff: "A brand typeface against webfont weight",
    rule: "Design decides whether, Speed decides how: one self-hosted variable face, subset, preloaded, font-display: swap.",
  },
  {
    a: { room: "design-slop", targets: ["accent_colour"] },
    b: { room: "access", targets: ["accent_colour", "colour_contrast"] },
    tradeoff: "Brand colour against readable contrast",
    rule: "Use the brand colour on large elements and a darker variant of it for text.",
  },
  {
    a: { room: "design-slop", targets: ["hero_image"] },
    b: { room: "speed", targets: ["hero_image"] },
    tradeoff: "Real photography against a lighter hero",
    rule: "A real photo, sized with srcset, in a modern format.",
  },
  {
    a: { room: "coach", targets: ["proof_numbers"] },
    b: { room: "text-slop", targets: ["proof_numbers"] },
    tradeoff: "Proof numbers against unsupported claims",
    rule: "A number goes in only with what it measures and its source or date, supplied by the owner.",
  },
  {
    a: { room: "coach", targets: ["hero_media"] },
    b: { room: "speed", targets: ["hero_media", "hero_image"] },
    tradeoff: "Showing the product against hero weight",
    rule: "A poster image, with the video loading only when the visitor asks for it.",
  },
];

// Overlaps that are merges, not conflicts, whatever the actions (PLAN step 10).
const MERGE_PAIRS: { rooms: [AuditRoomId, AuditRoomId]; target: Target }[] = [
  { rooms: ["coach", "text-slop"], target: "testimonials" },
  { rooms: ["coach", "design-slop"], target: "typeface" },
];

const OPPOSING = new Set(["add|remove", "remove|add", "remove|keep", "keep|remove", "change|keep", "keep|change"]);

function sideMatches(side: TableSide, f: Finding): boolean {
  return side.room === f.room && side.targets.includes(f.target) && (!side.actions || side.actions.includes(f.action));
}

function tableEntry(x: Finding, y: Finding): { entry: ConflictTableEntry; flipped: boolean } | null {
  for (const entry of CONFLICT_TABLE) {
    if (sideMatches(entry.a, x) && sideMatches(entry.b, y)) return { entry, flipped: false };
    if (sideMatches(entry.a, y) && sideMatches(entry.b, x)) return { entry, flipped: true };
  }
  return null;
}

function isMergePair(x: Finding, y: Finding): boolean {
  return MERGE_PAIRS.some(
    (p) => p.target === x.target && p.target === y.target && p.rooms.includes(x.room) && p.rooms.includes(y.room),
  );
}

// Targets where "add" and "change" name the same repair (one room adds the missing H1 or alt
// text, another changes the headings or alt text): one plan row. On broad targets such as
// body_copy or headline they are different repairs, so they stay apart.
const ADD_IS_CHANGE = new Set<Target>(["headings", "image_alt"]);
const sameAction = (x: Finding, y: Finding) =>
  x.action === y.action || (ADD_IS_CHANGE.has(x.target) && [x.action, y.action].every((a) => a === "add" || a === "change"));

const CONF_UP: Record<Confidence, Confidence> = { hypothesis: "likely", likely: "confirmed", confirmed: "confirmed" };
const CONF_RANK: Record<Confidence, number> = { confirmed: 0, likely: 1, hypothesis: 2 };
// Digits glued to a letter or slash (H1, HTTP/2) are names, not figures.
const numbers = (s: string) => s.match(/(?<![A-Za-z/])\d+(?:[.,]\d+)*/g) ?? [];

// html_lang holds two repairs, the lang attribute and the hreflang tags: a finding that rests on
// hreflang facts stays its own row, so its advice is not lost under the other.
const onHreflang = (f: Finding) => f.target === "html_lang" && f.factIds.some((id) => id.startsWith("seo.hreflang"));

// Two rooms that ran the same shared check (src/lib/collect/alt.ts) on the same HTML measured once:
// merged, but confidence is not raised.
const SHARED_CHECKS: [string, string][] = [["a11y.img_all_empty_alt", "seo.images_all_empty_alt"]];
const oneMeasurement = (x: Finding, y: Finding) =>
  SHARED_CHECKS.some(([a, b]) => (x.factIds.includes(a) && y.factIds.includes(b)) || (x.factIds.includes(b) && y.factIds.includes(a)));

export interface PrepassResult {
  findings: Finding[];
  dropped: DroppedFinding[];
  counts: Omit<PrepassCounts, "conflicts">;
}

// Drop findings with no evidence the audit recorded, strip unknown fact ids, and merge findings
// from different rooms that share a target and action (add and change count as one on
// ADD_IS_CHANGE targets; hreflang findings stay apart, see onHreflang) or are a known merge pair: the merged
// item keeps the stronger severity, the union of rooms, facts and quotes, and raised confidence
// (not for one shared check run by two rooms, see SHARED_CHECKS).
export function prepass(findings: Finding[], factIds: Set<string>): PrepassResult {
  const dropped: DroppedFinding[] = [];
  const kept: Finding[] = [];
  let merged = 0;
  // Each kept finding's confidence before any merge raised it: the base is chosen on that, so it never depends on finish order.
  const ownConf: Confidence[] = [];
  for (const original of findings) {
    const ids = original.factIds.filter((id) => factIds.has(id));
    if (!ids.length) {
      dropped.push({ findingId: original.id, room: original.room, reason: "No evidence: it cites no fact the audit recorded." });
      continue;
    }
    const f: Finding = { ...original, factIds: ids };
    const twinIndex = kept.findIndex(
      (g) =>
        g.target === f.target &&
        g.status === f.status &&
        (g.kind === "advisory") === (f.kind === "advisory") &&
        !(g.mergedFrom ?? [g.room]).includes(f.room) &&
        onHreflang(g) === onHreflang(f) &&
        (sameAction(g, f) || isMergePair(g, f)) &&
        !tableEntry(g, f),
    );
    if (twinIndex < 0) {
      kept.push(f);
      ownConf.push(f.confidence);
      continue;
    }
    const g = kept[twinIndex];
    // Stronger severity, then the more certain confidence, then room id: the same base on every run.
    const fFirst =
      severityRank(f.severity) - severityRank(g.severity) || CONF_RANK[f.confidence] - CONF_RANK[ownConf[twinIndex]] || f.room.localeCompare(g.room);
    const [base, other] = fFirst < 0 ? [f, g] : [g, f];
    if (base === f) ownConf[twinIndex] = f.confidence;
    // A merge never loses a measured figure: the folded finding's title, and any "Also:" it already carries,
    // ride along when they hold a number the kept one lacks.
    const own = new Set(numbers(`${base.title} ${base.recommendation}`));
    const carried =
      base.kind === "advisory"
        ? []
        : [`${other.title.replace(/\.\s*$/, "")}.`, ...other.recommendation.split(" Also: ").slice(1)].filter((t) => numbers(t).some((n) => !own.has(n)));
    kept[twinIndex] = {
      ...base,
      ...(carried.length ? { recommendation: `${base.recommendation}${carried.map((t) => ` Also: ${t}`).join("")}` } : {}),
      factIds: [...new Set([...base.factIds, ...other.factIds])],
      evidence: [...new Set([...(base.evidence ?? []), ...(other.evidence ?? [])])].slice(0, 3),
      confidence: oneMeasurement(base, other) ? base.confidence : CONF_UP[base.confidence],
      mergedFrom: [...new Set([...(g.mergedFrom ?? [g.room]), f.room])],
    };
    merged++;
  }
  return {
    findings: kept,
    dropped,
    counts: { raised: findings.length, merged, dropped: dropped.length, verified: kept.length },
  };
}

function side(f: Finding): ConflictSide {
  return {
    room: f.room,
    findingId: f.id,
    target: f.target,
    action: f.action,
    severity: f.severity,
    title: f.title,
    recommendation: f.recommendation,
    factIds: f.factIds,
  };
}

const MAX_CONFLICTS = 8;

// Conflicts between measured, non-advisory findings of different rooms: a conflict-table match,
// or the same target with opposite actions. At most one conflict per room pair and target pair,
// keeping the most severe; at most MAX_CONFLICTS, most severe first.
export function detectConflicts(findings: Finding[]): Conflict[] {
  const pool = findings.filter((f) => f.status === "measured" && f.kind !== "advisory");
  const found = new Map<string, { c: Omit<Conflict, "id">; weight: number }>();
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const [x, y] = [pool[i], pool[j]];
      if (x.room === y.room) continue;
      if ((x.mergedFrom ?? []).includes(y.room) || (y.mergedFrom ?? []).includes(x.room)) continue;
      const hit = tableEntry(x, y);
      let c: Omit<Conflict, "id"> | null = null;
      if (hit) {
        const [a, b] = hit.flipped ? [y, x] : [x, y];
        c = { a: side(a), b: side(b), tradeoff: hit.entry.tradeoff, rule: hit.entry.rule, source: "table" };
      } else if (x.target === y.target && OPPOSING.has(`${x.action}|${y.action}`) && !isMergePair(x, y)) {
        const what = TARGETS[x.target];
        c = { a: side(x), b: side(y), tradeoff: `Opposite advice on ${what.charAt(0).toLowerCase()}${what.slice(1)}`, source: "opposing-actions" };
      }
      if (!c) continue;
      const key = [`${c.a.room}:${c.a.target}`, `${c.b.room}:${c.b.target}`].sort().join("|");
      const weight = severityRank(c.a.severity) + severityRank(c.b.severity);
      const prev = found.get(key);
      if (!prev || weight < prev.weight) found.set(key, { c, weight });
    }
  }
  return [...found.values()]
    .sort((p, q) => p.weight - q.weight)
    .slice(0, MAX_CONFLICTS)
    .map(({ c }, n) => ({ id: `conflict.${n + 1}`, ...c }));
}

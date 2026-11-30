// The chair's code-only scheduling (PLAN "Chair: borrowed plan structure, an original capacity
// limit"). Lifted rules: one severity ladder across categories, ranked within a severity by impact,
// effort and dependency (Agentic-SEO-Skill audit rubric, MIT); top tier ordered by damage, not
// effort (competitive-website-audit, accessibility-review); the plan is a dependency graph, so
// whatever unblocks other items goes first (AgriciDaniel/claude-seo thinking framework, MIT);
// NOW = this week, NEXT = within a month, LATER = backlog (adapted from claude-seo, MIT); a
// "what's working" block (webapp-security-audit, competitive-website-audit). The three-item NOW
// limit and the scheduling under it are this app's own.

import { ROOM_TITLES, SEVERITIES, type ActionPlan, type ChairInput, type Finding, type PlanItem, type Target } from "@/lib/contracts";
import { coverageLine, NOW_LIMIT } from "@/lib/deliberation";
import { clipSentence } from "@/lib/findings";
import { severityRank } from "@/lib/score";
import { audienceFor, CHECK_BY_FINDING } from "./audience";
import { PROCESS_WORDS } from "./patterns";

export { PROCESS_WORDS };

const IMPACT_RANK = { high: 0, medium: 1, low: 2 } as const;
const EFFORT_RANK = { hours: 0, "half-day": 1, "multi-day": 2 } as const;
const NEXT_LIMIT = 6; // urgent items are never pushed past NEXT by this limit

// Root-cause bundling (claude-seo thinking framework, MIT): when the page only renders in the
// browser, these tags are missing because of it, so the rendering fix goes first.
const RENDER_DEPENDENT = new Set<Target>([
  "title_tag",
  "meta_description",
  "headings",
  "canonical",
  "structured_data",
  "social_preview",
  "body_copy",
  "internal_links",
  "link_text",
  "image_alt",
]);

export type Bucket = 0 | 1 | 2; // now, next, later

// A measured fault that stops this page being listed in search: within one severity it goes first (order by damage).
// Keyed on the finding, not its target: only rules on this page that tell search engines to leave it
// out (noindex, a robots.txt rule that blocks it, a canonical naming another page). canonical_elsewhere
// is confirmed only when the page is shown to be an inner page pointed at the home page.
const LISTING_BLOCKERS = new Set(["searchability.noindex", "searchability.robots_blocks_page", "searchability.robots_blocks_page_bing", "searchability.canonical_elsewhere"]);
export const blocksListing = (s: Scheduled) => s.rank <= 1 && s.f.confidence === "confirmed" && LISTING_BLOCKERS.has(s.f.id);

export interface Scheduled {
  f: Finding;
  rank: number; // severity rank after the critic's rulings (0 critical .. 4 info)
  urgency: number; // the most urgent rank among this item and everything waiting on it
  deps: string[]; // finding ids to do first
  notes: string[];
  doubt?: string; // the critic's refutation of a code-confirmed finding: always shown in its why
  reading: boolean; // a hypothesis: the AI's reading, or a weak code proxy, with no code check behind it
  // NOW is for what was measured: a reading never takes a NOW slot, and whatever must follow it waits with it
  waits: boolean;
}

export interface Schedule {
  order: Scheduled[]; // most urgent first, prerequisites before what they unblock
  bucket: Map<string, Bucket>;
  verdict: ActionPlan["verdict"];
  working: string[];
}

function eligible(f: Finding): boolean {
  return (
    (f.kind === "issue" || f.kind === "needs-input") &&
    f.status === "measured" &&
    f.severity !== "info" &&
    f.target !== "audit_coverage" &&
    f.target !== "site_type"
  );
}

// Process words the owner has never met (rooms, the critic, rulings): text that uses them falls back to code wording.
const noteOf = (lead: string, text: string) => (PROCESS_WORDS.test(text) ? `${lead}.` : `${lead}: ${text}`);
const SEEN_BY = ["", "", "Two", "Three", "Four"];
// A merge's "Also:" part carries a measured number; a model why that drops it drops the measurement.
// The model's why is clipped to leave room for the figure and the doubt, so the row stays within 400 characters.
const withTail = (why: string, tail: string) => (tail ? `${clipSentence(why, Math.max(80, 399 - tail.length))} ${tail}` : why);
// A digit after a letter is part of a name (H1), not a measurement.
const alsoLost = (why: string, also: string) => (also.match(/(?<!\p{L})(?:\d[\d,.]*\d|\d)/gu) ?? []).some((n) => !why.includes(n));

// A strength is not "working" while a plan row asks to change the same target.
function whatsWorking({ findings, results }: ChairInput, pool: Finding[]): string[] {
  // "Allowed to be listed" is not working while a row says another tag keeps the page out of search.
  const blocked = pool.some((p) => LISTING_BLOCKERS.has(p.id));
  const strengths = findings.filter((f) => f.kind === "strength" && !pool.some((p) => p.target === f.target) && !(blocked && f.id === "searchability.indexable"));
  const firstPerRoom = strengths.filter((f, i) => strengths.findIndex((g) => g.room === f.room) === i);
  const lines = [...firstPerRoom, ...strengths.filter((f) => !firstPerRoom.includes(f))].map((f) => f.title);
  // A high score beside an open medium-or-worse issue from the same room is not "working", and a
  // score only ever covers the checks that ran (a Lighthouse 100 is not "accessible").
  const openIssue = (room: string) =>
    findings.some((f) => f.kind === "issue" && f.status === "measured" && severityRank(f.severity) <= 2 && (f.mergedFrom ?? [f.room]).includes(room as Finding["room"]));
  for (const r of results)
    if (typeof r.score === "number" && r.outOf > 0 && !r.degraded && r.score / r.outOf >= 0.9 && !openIssue(r.room))
      lines.push(`${ROOM_TITLES[r.room]} scored ${r.score} of ${r.outOf} on the checks that ran.`);
  return [...new Set(lines)].slice(0, 6);
}

export function schedule(input: ChairInput): Schedule {
  const { findings, rulings } = input;
  const byId = new Map(findings.map((f) => [f.id, f]));
  const dropped = new Set<string>();
  const demoted = new Set<string>();
  const ruled = new Map<string, number>(); // the critic's recommended severity, applied demote-only
  const after = new Map<string, string[]>();
  const notes = new Map<string, string[]>();
  const note = (id: string, text: string) => notes.set(id, [...(notes.get(id) ?? []), text]);

  // A refuted finding leaves the plan, unless code measured it directly (confidence confirmed): one
  // model verdict cannot delete a measured fact, so it stays one step lower with the critic's doubt.
  const doubted = new Map<string, string>();
  for (const r of rulings)
    for (const p of r.positions)
      if (p.verdict === "refuted") {
        if (byId.get(p.findingId)?.confidence !== "confirmed") dropped.add(p.findingId);
        else if (!doubted.has(p.findingId)) {
          // The position's evidence is the critic's reason; the ruling is an instruction for the winner.
          doubted.set(p.findingId, noteOf("A second review doubted this", clipSentence(p.evidence.trim().replace(/[.\s]*$/, "."), 160)));
          demoted.add(p.findingId);
        }
      }
  for (const r of rulings) {
    const a = r.positions.find((p) => p.side === "a")?.findingId;
    const b = r.positions.find((p) => p.side === "b")?.findingId;
    const fa = a ? byId.get(a) : undefined;
    const fb = b ? byId.get(b) : undefined;
    if (!fa || !fb || dropped.has(fa.id) || dropped.has(fb.id) || doubted.has(fa.id) || doubted.has(fb.id)) continue;
    if (r.outcome === "compromise") {
      // One plan item carries the agreed change; the other side folds into it.
      const [keep, fold] = severityRank(fb.severity) < severityRank(fa.severity) ? [fb, fa] : [fa, fb];
      dropped.add(fold.id);
      ruled.set(keep.id, severityRank(r.severity));
      note(keep.id, noteOf("Balanced against a second finding", r.ruling));
    } else {
      const [win, lose] = r.outcome === "a" ? [fa, fb] : [fb, fa];
      demoted.add(lose.id);
      ruled.set(win.id, severityRank(r.severity));
      after.set(lose.id, [...(after.get(lose.id) ?? []), win.id]);
      note(lose.id, noteOf("Do this after the related item above", r.ruling));
    }
  }

  const pool = findings.filter((f) => eligible(f) && !dropped.has(f.id));
  const inPool = new Set(pool.map((f) => f.id));
  const renderRoot = pool.find((f) => f.target === "client_rendering" && f.kind === "issue");
  const items: Scheduled[] = pool.map((f) => {
    const deps = [
      ...(f.dependsOn ?? []).flatMap((t) => pool.filter((g) => g.target === t).map((g) => g.id)),
      ...(after.get(f.id) ?? []),
      ...(renderRoot && RENDER_DEPENDENT.has(f.target) ? [renderRoot.id] : []),
    ].filter((id) => id !== f.id && inPool.has(id));
    const rank = Math.min(4, Math.max(severityRank(f.severity), ruled.get(f.id) ?? 0) + (demoted.has(f.id) ? 1 : 0));
    return { f, rank, urgency: rank, deps: [...new Set(deps)], notes: notes.get(f.id) ?? [], ...(doubted.has(f.id) ? { doubt: doubted.get(f.id) } : {}), reading: f.confidence === "hypothesis", waits: f.confidence === "hypothesis" };
  });
  const item = new Map(items.map((s) => [s.f.id, s]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of items)
      if (!s.waits && s.deps.some((d) => item.get(d)!.waits)) [s.waits, changed] = [true, true];
  }

  // A prerequisite is as urgent as the most urgent item waiting on it.
  for (let changed = true, guard = 0; changed && guard < items.length + 1; guard++) {
    changed = false;
    for (const s of items)
      for (const d of s.deps) {
        const p = item.get(d)!;
        if (s.urgency < p.urgency) [p.urgency, changed] = [s.urgency, true];
      }
  }
  const unblocks = (s: Scheduled) => items.filter((x) => x.deps.includes(s.f.id)).length;
  const sorted = [...items].sort(
    (x, y) =>
      x.urgency - y.urgency ||
      Number(blocksListing(y)) - Number(blocksListing(x)) ||
      Number(x.reading) - Number(y.reading) ||
      IMPACT_RANK[x.f.impact] - IMPACT_RANK[y.f.impact] ||
      EFFORT_RANK[x.f.effort] - EFFORT_RANK[y.f.effort] ||
      unblocks(y) - unblocks(x) ||
      x.rank - y.rank ||
      x.f.id.localeCompare(y.f.id),
  );
  // Prerequisites before what they unblock; the visiting set breaks dependency cycles.
  const order: Scheduled[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const visit = (s: Scheduled) => {
    if (placed.has(s.f.id) || visiting.has(s.f.id)) return;
    visiting.add(s.f.id);
    for (const d of sorted.filter((x) => s.deps.includes(x.f.id))) visit(d);
    placed.add(s.f.id);
    order.push(s);
  };
  sorted.forEach(visit);

  // NOW: critical, high and medium first, then quick wins (high impact, 1 to 2 hours) if room is
  // left. NEXT: the urgent overflow (never cut), then the next best up to NEXT_LIMIT. LATER: the rest.
  const bucket = new Map<string, Bucket>();
  const quickWin = (s: Scheduled) => s.f.impact === "high" && s.f.effort === "hours";
  const now = order.filter((s) => s.urgency <= 2 && !s.waits).slice(0, NOW_LIMIT);
  // A quick win joins NOW only when everything it depends on is already there.
  for (const s of order)
    if (now.length < NOW_LIMIT && s.urgency > 2 && !s.waits && quickWin(s) && s.deps.every((d) => now.some((n) => n.f.id === d))) now.push(s);
  now.forEach((s) => bucket.set(s.f.id, 0));
  const rest = order.filter((s) => !bucket.has(s.f.id));
  let room = NEXT_LIMIT - rest.filter((s) => s.urgency <= 2).length;
  for (const s of rest) if (s.urgency <= 2 || room-- > 0) bucket.set(s.f.id, 1);
  for (const s of rest) if (!bucket.has(s.f.id)) bucket.set(s.f.id, 2);

  const worst = Math.min(...pool.map((f) => severityRank(f.severity)));
  const working = whatsWorking(input, pool);
  const measuredNothing = !pool.length && !working.length;
  const verdict = worst === 0 ? "critical-issues" : worst === 1 || measuredNothing ? "needs-work" : "strong-foundation";
  return { order, bucket, verdict, working };
}

export function planItem(s: Scheduled, text?: { why?: string; checkIt?: string }): PlanItem {
  const { f } = s;
  const a = audienceFor(f.target);
  const rec = f.recommendation.trim();
  const title = f.kind !== "needs-input" && rec && rec.length <= 90 ? rec : f.title;
  const lead =
    f.kind === "needs-input"
      ? `Only you can decide this: ${rec} It improves ${a.what} for ${a.who}.`
      : s.rank <= 1
        ? `Affects ${a.who} and blocks ${a.what}.`
        : `Improves ${a.what} for ${a.who}.`;
  // A merge's "Also:" figure rides at the end of the advice: clip the advice before it, never the figure.
  const cut = rec.indexOf(" Also: ");
  const [advice, also] = cut < 0 ? [rec, ""] : [rec.slice(0, cut), rec.slice(cut)];
  // The row's lead already says why it matters; the room's own "Why it matters" tail would be clipped mid-sentence.
  const head = advice.split(" Why it matters: ")[0];
  const whatToDo = f.kind !== "needs-input" && title !== rec && rec ? [`What to do: ${clipSentence(head, Math.max(80, 240 - also.length))}${also}`] : [];
  const seen = f.mergedFrom?.length ?? 0;
  const notes = [...(seen > 1 ? [`${SEEN_BY[seen] ?? "Several"} separate checks found this.`] : []), ...s.notes];
  return {
    findingId: f.id,
    room: f.room,
    target: f.target,
    title,
    // The doubt comes before the advice, so the clip never drops it.
    why: text?.why ? withTail(text.why, [...(alsoLost(text.why, also) ? [also.trim()] : []), ...(s.doubt ? [s.doubt] : [])].join(" ")) : clipSentence([lead, ...(s.doubt ? [s.doubt] : []), ...whatToDo, ...notes].join(" "), 400),
    checkIt: text?.checkIt || CHECK_BY_FINDING[f.id] || a.check,
    severity: SEVERITIES[s.rank],
    effort: f.effort,
    impact: s.rank >= 3 && f.impact === "high" ? "medium" : f.impact,
    dependsOn: s.deps,
  };
}

export const VERDICT_WORDS: Record<ActionPlan["verdict"], string> = {
  "strong-foundation": "a strong foundation",
  "needs-work": "needs work",
  "critical-issues": "critical issues",
};

const bare = (t: string) => t.replace(/[.\s]+$/, "");
const SCORE_LINE = /scored \d+ of \d+ on the checks that ran\.$/;

// 3 to 5 sentences: biggest strength, top three priorities, verdict (seo-audit plugin skill), in
// the "First fix ... Then address ... Finally ..." sequence (addyosmani/web-quality-skills, MIT).
export function codeSummary(plan: Pick<ActionPlan, "now" | "next" | "later" | "verdict" | "working">, waiting: number): string {
  const s: string[] = [];
  // A score line names a part of the audit, not the site, so it never opens the summary.
  const best = plan.working.find((w) => !SCORE_LINE.test(w));
  const scores = plan.working.filter((w) => SCORE_LINE.test(w)).length;
  s.push(
    best
      ? `What is working best: ${bare(best)}.`
      : scores
        ? `What is working best: ${scores === 1 ? "one part" : `${scores} parts`} of the audit scored 90 or more of 100 on the checks that ran.`
        : "The audit found no clear strengths to report.",
  );
  const [first, ...then] = plan.now;
  if (first) {
    s.push(`First fix this: “${bare(first.title)}”, because it ${severityRank(first.severity) <= 1 ? "affects" : "helps"} ${audienceFor(first.target).who}.`);
    if (then.length) s.push(`Then: ${then.map((i) => `“${bare(i.title)}”`).join(" and ")}.`);
  } else s.push("Nothing measured needs fixing this week.");
  if (waiting > 0) s.push(`${waiting} more urgent ${waiting === 1 ? "item waits" : "items wait"} in NEXT, because NOW holds only three.`);
  else if (plan.next.length + plan.later.length) s.push(`Finally, work through the ${plan.next.length + plan.later.length} remaining items in NEXT and LATER.`);
  s.push(`Verdict: ${VERDICT_WORDS[plan.verdict]}.`);
  return s.join(" ");
}

export function assemble(
  sched: Schedule,
  by: ActionPlan["by"],
  texts: Map<string, { why?: string; checkIt?: string }> = new Map(),
  summary?: string,
  coverage = "",
): ActionPlan {
  const list = (b: Bucket) => sched.order.filter((s) => sched.bucket.get(s.f.id) === b).map((s) => planItem(s, texts.get(s.f.id)));
  const plan = { now: list(0), next: list(1), later: list(2), verdict: sched.verdict, working: sched.working };
  const waiting = plan.now.length === NOW_LIMIT ? plan.next.filter((i) => severityRank(i.severity) <= 2).length : 0;
  return { ...plan, summary: [summary || codeSummary(plan, waiting), coverage].filter(Boolean).join(" "), by };
}

export function codePlanFor(input: ChairInput): ActionPlan {
  return assemble(schedule(input), "code", undefined, undefined, coverageLine(input.findings, input.results));
}

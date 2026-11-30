// Benchmark coach (PLAN step 10). Code picks the playbook from Scout's type, runs its checks over
// the coach's facts, ranks the failures and attaches quotes from exemplars that pass; one optional
// LLM call only re-phrases the top five, and code validates its output before it is used. The
// coach never fetches an exemplar site, never moves another room's score, and shows a count
// ("matches X of N"), not a grade.

import { z } from "zod";
import type { Effort, Fact, Finding, LlmClient, Room, RoomResult, ScoreLine, SiteTypeGuess } from "@/lib/contracts";
import { clipSentence } from "@/lib/findings";
import { isVerbatim } from "@/lib/llm";
import { ERA_VOCABULARY, STOCK_PHRASES } from "../text-slop/lists";
import { fillTemplate, runCheck, WITHHELD, type CheckOutcome, type Facts } from "./checks";
import { collectCoach } from "./extract";
import { GENERIC_CHECKS, PLAYBOOKS, type Playbook, type PlaybookCheck } from "./playbooks";

export const NO_AFFILIATION =
  "Examples are short quotes from these companies' public pages on the dates shown. The companies are not affiliated with this app and have not reviewed it.";
const CALIBRATION = "Thresholds come from five leading sites per category and were never calibrated on weak sites: read them as what the leading sites do, not as rules.";

// Phrases the coach must never suggest (a local copy of the playbooks' buzzword list; the text
// slop detector owns the full list).
const STOCK = ["seamless", "cutting-edge", "cutting edge", "revolutioni", "leverage", "empower", "game-changing", "game changer", "best-in-class", "world-class", "next-generation", "synergy", "state-of-the-art", "one-stop", "unlock", "elevate", "unparalleled", "in today's", "you must"];

const LEVEL_RANK = { pattern: 0, differentiator: 1, "best-practice": 2 } as const;
const EFFORT_RANK: Record<Effort, number> = { hours: 0, "half-day": 1, "multi-day": 2 };
const MAX_ITEMS = 5;
const MAX_STRENGTHS = 3;

interface Evaluated {
  check: PlaybookCheck;
  out: CheckOutcome;
  eligible: number;
}

function applies(check: PlaybookCheck, site: SiteTypeGuess | null): boolean {
  if (check.applies_to === "all") return true;
  if (check.applies_to === "multi-vendor") return site?.multiVendor === true;
  return Boolean(site?.subtype && check.applies_to.includes(site.subtype));
}

function eligibleCount(pb: Playbook | undefined, check: PlaybookCheck): number {
  if (!pb) return 0;
  return Array.isArray(check.applies_to) ? pb.exemplars.filter((e) => (check.applies_to as string[]).includes(e.subtype ?? "")).length : pb.exemplars.length;
}

// Ranking (PLAN step 10, "How the coach chooses", 4): pattern before differentiator, more
// exemplars passing first, then lower effort; best-practice last.
const rank = (a: Evaluated, b: Evaluated) =>
  LEVEL_RANK[a.check.level] - LEVEL_RANK[b.check.level] ||
  b.check.exemplar_pass.length - a.check.exemplar_pass.length ||
  EFFORT_RANK[a.check.effort] - EFFORT_RANK[b.check.effort];

// Unexpired quotes from exemplars that pass the check, same sub-type first, at most two.
function liveQuotes(pb: Playbook | undefined, check: PlaybookCheck, today: string, subtype?: string) {
  if (!pb) return [];
  const sameSub = (q: Playbook["quotes"][number]) => (pb.exemplars.find((e) => e.id === q.exemplar)?.subtype === subtype ? 0 : 1);
  return check.quote_ids
    .map((id) => pb.quotes.find((q) => q.id === id))
    .filter((q): q is Playbook["quotes"][number] => Boolean(q) && check.exemplar_pass.includes(q!.exemplar) && (q!.expires === null || q!.expires >= today))
    .sort((a, b) => sameSub(a) - sameSub(b))
    .slice(0, 2);
}

const nameOf = (pb: Playbook, id: string) => pb.exemplars.find((e) => e.id === id)?.name ?? id;
const host = (u: string) => new URL(u).hostname.replace(/^www\./, "");

interface Item {
  ev: Evaluated;
  them: string;
  you: string;
  change: string;
  evidence: string[];
}

function buildItem(pb: Playbook | undefined, ev: Evaluated, today: string, subtype?: string): Item {
  const quotes = liveQuotes(pb, ev.check, today, subtype);
  let them: string;
  if (pb && quotes[0]) {
    const q = quotes[0];
    them = `${nameOf(pb, q.exemplar)} (${host(q.url)}, as of ${q.verified}): "${q.text}"${/[.!?]$/.test(q.text) ? "" : "."}`;
  } else if (pb) {
    const names = ev.check.exemplar_pass.map((id) => nameOf(pb, id)).join(", ");
    them = `${ev.check.exemplar_pass.length} of the ${ev.eligible} leading ${pb.label} sites compared do this (${names}).`;
  } else {
    them = "Strong sites in most categories do this.";
  }
  const evidence = [
    ...(pb ? quotes.map((q) => `${nameOf(pb, q.exemplar)}, ${host(q.url)}, as of ${q.verified}: "${q.text}"`).filter((e) => e.length <= 200) : []),
    ...(ev.out.span ? [ev.out.span.slice(0, 200)] : []),
  ].slice(0, 3);
  // When the template already restates the measured value ({h1}, {n} ...), skip the "you" line.
  const restates = [...ev.check.template.matchAll(/\{(\w+)\}/g)].some((m) => ev.out.vars[m[1]]);
  return { ev, them, you: restates ? "" : ev.out.you, change: fillTemplate(ev.check.template, ev.out.vars), evidence };
}

function toFinding(item: Item, you: string, change: string, wording: string): Finding {
  const { check, out, eligible } = item.ev;
  const full = check.level === "pattern" && eligible > 0 && check.exemplar_pass.length === eligible;
  return {
    id: `coach.${check.id.replace(/\./g, "_")}`,
    room: "coach",
    kind: check.kind,
    title: check.title,
    // The coach's items enter the plan at Medium for a pattern every exemplar shows, Low otherwise.
    severity: full ? "medium" : "low",
    status: "measured",
    confidence: "likely",
    factIds: out.factIds,
    target: check.target,
    action: check.action,
    effort: check.effort,
    impact: check.level === "pattern" ? "medium" : "low",
    recommendation: [item.them, you, change, wording ? `Suggested wording: "${wording}"` : ""].filter(Boolean).join(" "),
    ...(item.evidence.length ? { evidence: item.evidence } : {}),
  };
}

function toStrength(pb: Playbook | undefined, ev: Evaluated, today: string, subtype?: string): Finding {
  const item = buildItem(pb, ev, today, subtype);
  const t = ev.check.title;
  return {
    id: `coach.${ev.check.id.replace(/\./g, "_")}`,
    room: "coach",
    kind: "strength",
    title: (ev.out.proves ?? `Already done: ${t.charAt(0).toLowerCase()}${t.slice(1)}`).slice(0, 90),
    severity: "info",
    status: "measured",
    confidence: "likely",
    factIds: ev.out.factIds,
    target: ev.check.target,
    action: "keep",
    effort: "hours",
    impact: "low",
    recommendation: ev.out.proves
      ? `${ev.out.you} This check measures only that; what the headline says, and to whom, is judged in the Relevance room.`
      : `${ev.out.you} Keep it: ${item.them}`,
    ...(item.evidence.length ? { evidence: item.evidence } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// The one phrasing call and its output checks (PLAN step 10, "How it phrases")
// ---------------------------------------------------------------------------------------------

// No length caps on model output: it is clipped in code, so one long line does not void the whole answer.
const Phrased = z.object({
  items: z.array(z.object({ id: z.string(), you: z.string(), change: z.string(), wording: z.string().default("") })),
});
type PhrasedItem = z.infer<typeof Phrased>["items"][number];

const SYSTEM = `You are the Benchmark coach in a website audit for small business owners. Code has already chosen each item, measured what the site does and picked the exemplar quotes; you only re-phrase. For each item write what the site does now ("you"), one concrete change ("change"), and optionally a short line the owner could paste ("wording").
Rules: describe the site only from the evidence given for that item, and copy any quote from it exactly. Numbers that appear in an item's evidence are measurements: write them as they are. Add no other numbers. Square brackets are only for words the owner must fill in, and hold a description, never a digit: [client name], [town]. "wording" is a line for this site: build it from words in the item's evidence, never reuse an exemplar's line, and leave it empty when it would be mostly brackets. Say what the leading sites do; never say "you must". Do not comment on, praise or rank the exemplar brands. Plain words, no marketing language.`;

const quotedSpans = (s: string) => [...s.matchAll(/["“]([^"”]{3,})["”]/g)].map((m) => m[1]);
const digitRuns = (s: string) => s.replace(/\[[^\]]*\]/g, "").match(/\d+/g) ?? [];

// known: the exemplar quotes and template wording supplied for the item. A quote in "change" must
// come from the page or from that set, so the model cannot invent what an exemplar says.
// exemplars: the exemplar quotes alone; a line to paste must never be another firm's own line.
export function phraseIsValid(p: PhrasedItem, pageText: string, allowedDigits: Set<string>, known = "", exemplars = ""): boolean {
  const all = `${p.you} ${p.change} ${p.wording}`;
  if (!p.change.trim()) return false;
  if (/\[\s*\d/.test(all)) return false; // a bracketed digit hides an invented number
  if (p.wording.trim() && exemplars && isVerbatim(p.wording, exemplars)) return false;
  if (STOCK.some((w) => all.toLowerCase().includes(w))) return false;
  // Step 8's check B list over the suggested wording (search() ignores the lists' g flag state).
  if ([...STOCK_PHRASES, ...ERA_VOCABULARY].some((s) => all.search(s.re) >= 0)) return false;
  if (digitRuns(all).some((d) => !allowedDigits.has(d))) return false;
  return quotedSpans(p.you).every((q) => isVerbatim(q, pageText)) && quotedSpans(p.change).every((q) => isVerbatim(q, pageText) || isVerbatim(q, known));
}

async function phrase(items: Item[], facts: Fact[], pb: Playbook | undefined, llm: LlmClient) {
  // Anything that carries page text (the measured "you" line, the template filled with the page's
  // headline or button) goes in the evidence block; the task holds only code and playbook text.
  const lines = items.map((it, i) => `${i + 1}. id=${it.ev.check.id} | pattern: ${it.ev.check.title} | leading sites: ${it.them}`);
  const evidence = items.map((it) => `${it.ev.check.id}: ${it.ev.out.you} Default wording: ${it.change}`).join("\n");
  const r = await llm.json({
    system: SYSTEM,
    task: `Category: ${pb ? pb.label : "no category playbook"}. Items (what each site does now, and the default wording, are in the page evidence under the item id):
${lines.join("\n")}
Answer with {"items":[{"id":"<item id>","you":"<what the site does now>","change":"<the change>","wording":"<optional line to paste, or empty>"}]}, one entry per item, same ids.
Examples show the shape and tone only. Example 1: {"items":[{"id":"saas.risk_reducer","you":"Your 'Get started' button has nothing beside it about cost.","change":"If it is true for you, add a short line under the button that removes the fear of paying.","wording":"Free plan, no card needed"}]}
Example 2: {"items":[{"id":"agency.named_clients","you":"Your page names no client.","change":"Name two or three clients you have permission to mention, with one line on what you did for each.","wording":""}]}`,
    // Measured counts only: page text (headline, links, alt text) never goes in the <facts> block.
    facts: facts.filter((f) => f.id.startsWith("coach.") && ((f.source !== "html" && f.source !== "rendered") || typeof f.value === "number")),
    evidence,
    schema: Phrased,
    maxTokens: 900,
  });
  if (!r.ok) return { ok: false as const, detail: r.detail };
  // Digits may only come from the fact table, the supplied quotes and templates, or [placeholders].
  const allowed = new Set(digitRuns(JSON.stringify(facts.filter((f) => f.id.startsWith("coach."))) + items.map((i) => i.them + i.change + i.ev.out.you).join(" ")));
  const byId = new Map(
    r.data.items.slice(0, MAX_ITEMS).map((p) => [p.id, { ...p, you: clipSentence(p.you, 400), change: clipSentence(p.change, 500), wording: clipSentence(p.wording, 200) }]),
  );
  return { ok: true as const, byId, allowed };
}

// ---------------------------------------------------------------------------------------------

async function interpret({ facts, siteType }: { facts: Fact[]; siteType: SiteTypeGuess | null }, llm?: LlmClient): Promise<RoomResult> {
  const f: Facts = new Map(facts.filter((x) => x.id.startsWith("coach.")).map((x) => [x.id, x.value]));
  const today = typeof f.get("coach.fetched_at") === "string" ? (f.get("coach.fetched_at") as string) : new Date().toISOString().slice(0, 10);
  const pb = siteType && siteType.type !== "other" ? PLAYBOOKS[siteType.type] : undefined;
  const checks = (pb ? pb.checks : GENERIC_CHECKS).filter((c) => applies(c, siteType));
  const own = checks.filter((c) => c.owner === "coach");
  const owned = checks.filter((c) => c.owner !== "coach");

  const evaluated: Evaluated[] = f.size ? own.map((check) => ({ check, out: runCheck(check, f), eligible: eligibleCount(pb, check) })) : [];
  const passed = evaluated.filter((e) => e.out.result === "pass").sort(rank);
  const failed = evaluated.filter((e) => e.out.result === "fail").sort(rank);
  const unknown = evaluated.filter((e) => e.out.result === "unknown");
  const measured = passed.length + failed.length;

  const top = failed.slice(0, MAX_ITEMS).map((ev) => buildItem(pb, ev, today, siteType?.subtype));
  let usedLlm = false;
  let degraded: RoomResult["degraded"];
  let phrased: Awaited<ReturnType<typeof phrase>> | null = null;
  if (llm && top.length) {
    phrased = await phrase(top, facts, pb, llm);
    if (!phrased.ok) degraded = { reason: "llm_unavailable", detail: `Recommendations use the built-in wording; the AI phrasing call was unavailable (${phrased.detail}).` };
  }
  const pageText = `${String(f.get("coach.page_text") ?? "")}\n${String(f.get("coach.hero_text") ?? "")}`;
  const findings: Finding[] = top.map((item) => {
    const p = phrased?.ok ? phrased.byId.get(item.ev.check.id) : undefined;
    const exemplars = liveQuotes(pb, item.ev.check, today, siteType?.subtype).map((q) => q.text).join("\n");
    const known = [exemplars, item.ev.check.template, item.change].join("\n");
    if (p && phrased?.ok && phraseIsValid(p, pageText, phrased.allowed, known, exemplars)) {
      usedLlm = true;
      return toFinding(item, p.you, p.change, p.wording);
    }
    return toFinding(item, item.you, item.change, "");
  });
  findings.push(...passed.slice(0, MAX_STRENGTHS).map((ev) => toStrength(pb, ev, today, siteType?.subtype)));

  const lines: ScoreLine[] = evaluated
    .filter((e) => e.out.result !== "na")
    .map((e) => ({
      check: e.check.title,
      result: (e.out.result === "unknown" ? "not-measured" : e.out.result) as ScoreLine["result"],
      points: e.out.result === "pass" ? 1 : 0,
      ...(e.out.result === "unknown" ? {} : { outOf: 1 }),
      factIds: e.out.factIds,
    }));

  const label = pb ? pb.label : "site";
  const notes: string[] = [];
  if (pb) {
    notes.push(`Compared with ${pb.exemplars.map((e) => e.name).join(", ")}: the ${pb.label} playbook, version ${pb.version}, quotes verified ${pb.verified}.`);
    notes.push(NO_AFFILIATION);
    notes.push(CALIBRATION);
  } else {
    notes.push("No category playbook: these are shared checks with generic thresholds, and no brand examples are shown. If a category fits, switch the site type.");
  }
  if (owned.length) notes.push(`${owned.length} more patterns from this playbook (such as alt text and search snippets) are reported by the rooms that measure them, not repeated here.`);
  if (unknown.length) notes.push(`${unknown.length} check(s) could not be measured on this page and are left out of the count.`);
  for (const why of Object.values(WITHHELD) as string[]) if (unknown.some((e) => e.out.you === why)) notes.push(why);
  // A score from fewer checks than were left out is thin: flag it, so "2 of 2" is not read as a clean bill.
  if (measured && unknown.length > measured)
    degraded ??= { reason: "low_coverage", detail: `${unknown.length} of ${measured + unknown.length} checks could not run on this page's server HTML, so the count rests on ${measured}.` };
  if (passed.length > MAX_STRENGTHS) notes.push(`You already do this: ${passed.slice(MAX_STRENGTHS).map((e) => (e.out.proves ?? e.check.title).toLowerCase()).join("; ")}.`);

  if (!measured) {
    return {
      room: "coach",
      score: null,
      outOf: 0,
      scoreLabel: `Patterns matched (${label})`,
      working: null,
      findings,
      notes,
      degraded: degraded ?? { reason: "low_coverage", detail: "None of the checks could run on this page's server HTML." },
      usedLlm,
    };
  }
  return {
    room: "coach",
    score: passed.length,
    outOf: measured,
    scoreLabel: pb ? `Patterns matched, of those the leading ${pb.label} sites show` : "Shared checks matched (no category playbook)",
    working: {
      method: `Each pattern the leading ${label} sites show scores 1 point when this page matches it; patterns this scan could not check are left out.`,
      lines,
    },
    findings,
    notes,
    ...(degraded ? { degraded } : {}),
    usedLlm,
  };
}

export const room: Room = {
  id: "coach",
  // interpret runs after every other room has collected and receives all facts.
  readsAllFacts: true,
  collect: collectCoach,
  interpret,
};

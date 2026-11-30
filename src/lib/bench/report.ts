// Benchmark results: the per-entry summary (an entry is a config, or one model for both roles),
// the recommendation rule, the dry-run plan text, the console summary and the markdown report.
// Pure: scripts/benchmark.mjs writes the files.

import { MODELS, type ModelId, type ModelProfile } from "../models";
import { scoreAnswerKey, type AnswerKey, type AnswerKeyScore } from "./answerKey";
import { CRITERIA_V2, judgeAgreement, pairedDiff, qualityBreakdown, qualityByEntry, rubricOf, runDelta, stat, type JudgeAgreement, type JudgeVerdict, type Stat } from "./judge";
import { jaccard, nowOverlap, runMetrics, splitByEntry, summarise, type EntrySummary, type RunMetrics } from "./metrics";
import { estimate, rubricsOf, type BenchConfig, type BenchResult } from "./run";

// An entry the owner could ship: its models' answer was used in most rooms, and its chair (the judge
// model) wrote most plans. Below either it is not recommended whatever it scores.
export const MIN_AI_ROOM_RATE = 0.9;
export const MIN_CHAIR_PLAN_RATE = 0.9;

export interface EntryRow extends EntrySummary {
  label: string;
  profile: ModelProfile;
  quality: number | null; // 0-100, mean over every judge
  qualityByJudge: Partial<Record<ModelId, number>>;
  // Round 1 additions; quality above is unchanged (rubric 1 only).
  qualitySe: number | null; // standard error of quality over its candidate scores
  qualityV2: number | null; // rubric 2, when it ran
  qualityByItem: Record<string, Stat>; // rubric 1, per judged item
  qualityByCriterion: Record<string, Stat>; // rubric 1, per criterion, 0-100
  unverbatimQuotesModel: number | null; // unverbatim quotes not shared by every other entry of the comparison
}

export interface Recommendation {
  entry: string | null;
  rule: string;
  reason: string;
}

// Cheapest eligible entry within withinPoints of the best eligible quality score. asked: judge AI
// use over the rooms that asked the model (recommendationV2), so a site whose pages give some rooms
// nothing to ask about does not disqualify every configuration.
export function recommend(rows: readonly EntryRow[], withinPoints: number, asked = false): Recommendation {
  const rate = (r: EntryRow) => (asked ? r.askedRoomUseRate : r.aiRoomRate);
  const rule = `the cheapest configuration per audit whose quality is within ${withinPoints} points of the best, among those whose answer was used in at least ${MIN_AI_ROOM_RATE * 100}% of ${asked ? "the rooms that asked the model" : "rooms"} and whose chair wrote at least ${MIN_CHAIR_PLAN_RATE * 100}% of plans`;
  // Each rejected configuration, with the condition it failed.
  const failed = (r: EntryRow) =>
    [
      r.quality === null ? "no quality score" : "",
      r.costPerAudit === null ? "no cost per audit" : "",
      (rate(r) ?? 0) < MIN_AI_ROOM_RATE ? `its answer was used in ${pct(rate(r) ?? null)} of ${asked ? "the rooms that asked the model" : "rooms"} (needs ${MIN_AI_ROOM_RATE * 100}%)` : "",
      (r.chairPlanRate ?? 0) < MIN_CHAIR_PLAN_RATE ? `its chair wrote ${pct(r.chairPlanRate ?? null)} of plans (needs ${MIN_CHAIR_PLAN_RATE * 100}%)` : "",
    ].filter(Boolean);
  const eligible = rows.filter((r) => !failed(r).length);
  const rejected = rows.filter((r) => failed(r).length);
  const why = rejected.length ? ` Not eligible: ${rejected.map((r) => `${r.label}, ${failed(r).join(" and ")}`).join("; ")}.` : "";
  if (!eligible.length) return { entry: null, rule, reason: `No configuration has a quality score, enough rooms answered by AI and enough plans written by its chair.${why}` };
  const best = Math.max(...eligible.map((r) => r.quality!));
  const pick = eligible.filter((r) => r.quality! >= best - withinPoints).sort((a, b) => a.costPerAudit! - b.costPerAudit! || b.quality! - a.quality!)[0];
  return {
    entry: pick.entry,
    rule,
    reason: `${pick.label} scored ${pick.quality!.toFixed(1)} against a best of ${best.toFixed(1)}, at $${pick.costPerAudit!.toFixed(4)} per audit.${why}`,
  };
}

export interface SiteEntryNote {
  defects?: string[]; // round 1: score contradictions, duplicate plan targets, ids in plan text
  completed: boolean;
  roomsAi: number;
  rooms: number;
  costUsd: number;
  durationMs: number | null;
  degraded: string[];
  timedOut: string[];
  nowIds: string[];
  quality: number | null;
  problems: string[];
}

export interface SiteNote {
  site: string;
  repeat: number;
  error?: string;
  entries: Record<string, SiteEntryNote>;
  nowJaccard: Record<string, number | null>;
}

export interface BenchSummary {
  config: BenchConfig;
  startedAt: string;
  estimate: ReturnType<typeof estimate>;
  spend: { auditsUsd: number; judgeUsd: Partial<Record<ModelId, number>>; totalUsd: number };
  stoppedForBudget: string | null;
  entries: EntryRow[];
  nowOverlap: Record<string, number | null>; // "a vs b": mean Jaccard of NOW ids, how far two entries agree
  agreement: JudgeAgreement | null; // between the two judges
  recommendation: Recommendation;
  recommendationV2: Recommendation; // eligibility on rooms that asked the model
  judges: ModelId[]; // judges with verdicts in this summary (a replay may keep an earlier run's)
  rubrics: number[];
  delta: { against: string; byEntry: Record<string, Stat> } | null; // --compare-to
  answerKeys: AnswerKeyScore[]; // --answer-key
  sites: SiteNote[];
  runs: { site: string; repeat: number; metrics: RunMetrics[] }[];
  verdicts: BenchResult["verdicts"];
  judgeFailures: BenchResult["judgeFailures"];
}

export interface SummaryExtras {
  before?: { label: string; verdicts: JudgeVerdict[] }; // --compare-to: an earlier run's verdicts
  answerKeys?: AnswerKey[];
}

export function summariseBenchmark(r: BenchResult, extras: SummaryExtras = {}): BenchSummary {
  const { config } = r;
  const ids = config.entries.map((e) => e.id);
  const perRun = r.siteRuns.map((s) => {
    const by = splitByEntry(s.events);
    return { site: s.site, repeat: s.repeat, error: s.error, metrics: ids.filter((id) => by[id]?.length).map((id) => runMetrics(id, by[id])) };
  });
  const judges = [...new Set([...config.judges, ...r.verdicts.map((v) => v.judge)])];
  const v1 = r.verdicts.filter((v) => rubricOf(v) === 1);
  const quality = qualityByEntry(r.verdicts);
  const qualityV2 = qualityByEntry(r.verdicts, undefined, 2);
  // Quotes every entry of a comparison shares are code-written; the rest a model introduced. The
  // others' lists include rooms that fell back to code, which write the same code quotes.
  const modelQuotes = (id: string) =>
    ids.length < 2
      ? null
      : perRun.reduce((n, p) => {
          const mine = p.metrics.find((x) => x.entry === id);
          const others = p.metrics.filter((x) => x.entry !== id);
          return n + (mine && others.length ? mine.unverbatimQuotes.filter((q) => !others.every((o) => (o.unverbatimQuotesAnyRoom ?? o.unverbatimQuotes).includes(q))).length : 0);
        }, 0);
  const entries: EntryRow[] = config.entries.map((e) => ({
    ...summarise(
      e.id,
      perRun.flatMap((p) => p.metrics.filter((x) => x.entry === e.id)),
    ),
    label: e.label,
    profile: e.profile,
    quality: quality[e.id] ?? null,
    qualityByJudge: Object.fromEntries(judges.map((j) => [j, qualityByEntry(r.verdicts, j)[e.id]]).filter(([, q]) => q !== undefined)),
    qualitySe: stat(v1.flatMap((v) => v.candidates.filter((c) => c.entry === e.id).map((c) => c.overall)))?.se ?? null,
    qualityV2: qualityV2[e.id] ?? null,
    qualityByItem: qualityBreakdown(r.verdicts, e.id, "item"),
    qualityByCriterion: qualityBreakdown(r.verdicts, e.id, "criterion"),
    unverbatimQuotesModel: modelQuotes(e.id),
  }));
  const keyed = perRun.map((p) => Object.fromEntries(p.metrics.map((x) => [x.entry, x])));
  const sites: SiteNote[] = perRun.map((p) => {
    const q = qualityByEntry(r.verdicts.filter((v) => v.site === p.site && v.repeat === p.repeat));
    const notes: SiteNote["entries"] = {};
    for (const x of p.metrics) {
      const problems = [
        ...x.badFactIds.map((s) => `cites unknown fact ${s}`),
        ...x.unverbatimQuotes.map((s) => `quote not in the facts (${s})`),
        ...(["refused", "timeout", "invalid_output", "truncated", "rate_limited", "error", "budget_exceeded"] as const).flatMap((o) => (x.outcomes[o] ? [`${x.outcomes[o]} ${o}`] : [])),
      ];
      notes[x.entry] = {
        completed: x.completed,
        roomsAi: x.roomsAi,
        rooms: x.rooms,
        costUsd: x.costUsd,
        durationMs: x.durationMs,
        degraded: x.degraded,
        timedOut: x.timedOut,
        nowIds: x.nowIds,
        quality: q[x.entry] ?? null,
        problems,
        defects: [...x.scoreContradictions.map((d) => `score beside a severe issue (${d})`), ...(x.factContradictions ?? []).map((d) => `contradicts its own facts (${d})`), ...x.duplicatePlanTargets.map((d) => `two plan rows for one target (${d})`), ...x.internalIdsInPlanText.map((d) => `id in plan text (${d})`)],
      };
    }
    const nowJaccard: Record<string, number | null> = {};
    p.metrics.forEach((a, ai) => p.metrics.slice(ai + 1).forEach((b) => (nowJaccard[`${a.entry} vs ${b.entry}`] = jaccard(a.nowIds, b.nowIds))));
    return { site: p.site, repeat: p.repeat, ...(p.error ? { error: p.error } : {}), entries: notes, nowJaccard };
  });
  const judgeTotal = Object.values(r.judgeUsd).reduce((n, x) => n + (x ?? 0), 0);
  const profiles = Object.fromEntries(config.entries.map((e) => [e.id, e.profile]));
  const withNoise = (rec: Recommendation, asked: boolean): Recommendation => {
    if (!rec.entry) return rec;
    const eligible = entries.filter((x) => x.quality !== null && (asked ? x.askedRoomUseRate : x.aiRoomRate)! >= MIN_AI_ROOM_RATE && (x.chairPlanRate ?? 0) >= MIN_CHAIR_PLAN_RATE);
    const best = [...eligible].sort((a, b) => b.quality! - a.quality!)[0];
    const d = best && best.entry !== rec.entry ? pairedDiff(r.verdicts, best.entry, rec.entry) : null;
    if (!d || d.se === null || Math.abs(d.mean) > 2 * d.se) return rec;
    return { ...rec, reason: `${rec.reason} The best (${best.entry}) is ${d.mean.toFixed(1)} ± ${d.se.toFixed(1)} points ahead over ${d.n} paired scores: within two standard errors.` };
  };
  const answerKeys = (extras.answerKeys ?? []).flatMap((key) =>
    r.siteRuns.flatMap((s) => {
      const by = splitByEntry(s.events);
      return ids.flatMap((id) => (by[id]?.length ? [scoreAnswerKey(key, s.site, id, by[id])] : [])).filter((x): x is AnswerKeyScore => x !== null);
    }),
  );
  return {
    config,
    startedAt: r.startedAt,
    estimate: estimate(config),
    spend: { auditsUsd: r.auditUsd, judgeUsd: r.judgeUsd, totalUsd: r.auditUsd + judgeTotal },
    stoppedForBudget: r.stoppedForBudget,
    entries,
    nowOverlap: nowOverlap(keyed, ids),
    agreement: judges.length === 2 ? judgeAgreement(v1, judges[0], judges[1], profiles) : null,
    recommendation: withNoise(recommend(entries, config.withinPoints), false),
    recommendationV2: withNoise(recommend(entries, config.withinPoints, true), true),
    judges,
    rubrics: [...new Set([...rubricsOf(config), ...r.verdicts.map(rubricOf)])].sort(),
    delta: extras.before ? { against: extras.before.label, byEntry: runDelta(extras.before.verdicts, r.verdicts) } : null,
    answerKeys,
    sites,
    runs: perRun.map((p) => ({ site: p.site, repeat: p.repeat, metrics: p.metrics })),
    verdicts: r.verdicts,
    judgeFailures: r.judgeFailures,
  };
}

const usd = (x: number | null | undefined) => (x === null || x === undefined ? "-" : `$${x.toFixed(4)}`);
const pct = (x: number | null) => (x === null ? "-" : `${Math.round(x * 100)}%`);
const num = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? "-" : x.toFixed(d));
const sec = (ms: number | null) => (ms === null ? "-" : `${(ms / 1000).toFixed(1)} s`);
const ceiling = (maxUsd: number) => (Number.isFinite(maxUsd) ? usd(maxUsd) : "none (set --max-usd for a real run)");

// The --dry-run output: the matrix, the worst case per configuration and what the running app must allow.
export function planText(config: BenchConfig): string {
  const e = estimate(config);
  const models = [...new Set(config.entries.flatMap((x) => [x.profile.judge, x.profile.rooms]))];
  const row = (cells: string[]) => `  ${cells[0].padEnd(18)}${cells[1].padEnd(19)}${cells[2].padEnd(19)}${cells[3].padStart(11)}${cells[4].padStart(18)}`;
  const lines = [
    `Benchmark plan against ${config.base}/api/compare`,
    `Configurations (${config.entries.length}): ${config.entries.map((x) => `${x.id} (${x.label})`).join(", ")}`,
    `Sites (${config.sites.length}): ${config.sites.join(", ")}`,
    `Repeats: ${config.repeats}; judges: ${config.judges.join(", ") || "none"}; rubrics: ${rubricsOf(config).join(", ")}; seed ${config.seed}${config.replay ? "; replaying saved comparisons (no audits run)" : ""}`,
    "",
    "Worst case from the price table (every allowed token used, peak price; real runs cost far less):",
    row(["config", "judge", "rooms", "per audit", `total (${e.compares} audits)`]),
    ...config.entries.map((x) => row([x.id, x.profile.judge, x.profile.rooms, usd(e.byEntry[x.id].perAuditUsd), usd(e.byEntry[x.id].totalUsd)])),
    `  ${e.compares} comparisons x ${usd(e.perCompareUsd)} = ${usd(e.auditsUsd)} (${e.audits} audits)`,
    ...config.judges.map((j) => `  judge ${j}: up to ${e.judgeCalls[j]} calls = ${usd(e.judgeUsd[j])}`),
    `  total worst case ${usd(e.totalUsd)}; ceiling ${ceiling(config.maxUsd)}`,
    ...(Number.isFinite(config.maxUsd) && e.totalUsd > config.maxUsd ? [`  The worst case is over the ceiling, so a real run would refuse to start.`] : []),
    ...(config.replay
      ? ["", "A replay calls no app: it judges the saved comparisons again."]
      : [
          "",
          "The running app must allow (a database, and the benchmark user's limits in the admin dashboard):",
          `  DEV_AUTH_USER set (next dev) or a signed-in user, and DATABASE_URL set`,
          `  compare_max_models (comparison size) >= ${config.entries.length}`,
          `  audits per user per day >= ${e.audits}`,
          `  USD per user per day >= ${e.perCompareUsd.toFixed(2)} per comparison reservation (and the day's real spend), and the month to match`,
          `  every model used enabled (${models.join(", ")}), and the group's and the service's USD per day above the day's real spend`,
        ]),
    ...(config.judges.length ? [`The judge runs in this script: it needs ${[...new Set(config.judges.map((j) => (MODELS[j].provider === "anthropic" ? "ANTHROPIC_API_KEY" : "DEEPSEEK_API_KEY")))].join(" and ")} in this process.`] : []),
  ];
  return lines.join("\n");
}

// Cost per site over its repeats, for one entry.
function siteCosts(s: BenchSummary, id: string): { site: string; usd: number }[] {
  return s.config.sites.map((site) => ({ site, usd: s.sites.filter((n) => n.site === site).reduce((n, x) => n + (x.entries[id]?.costUsd ?? 0), 0) }));
}

// The per-configuration lines printed after a real run (the markdown report has the full tables).
export function consoleSummary(s: BenchSummary): string {
  const out = s.entries.map(
    (r) =>
      `${r.entry}: total ${usd(r.totalUsd)} (${siteCosts(s, r.entry)
        .map((c) => `${c.site} ${usd(c.usd)}`)
        .join(", ")}), ${sec(r.durationMsPerAudit)} per audit, ${r.degradedRooms} degraded and ${r.timedOutRooms} timed-out rooms, chair plans ${pct(r.chairPlanRate)}, critic rulings ${num(r.criticRulingsPerAudit)} per audit, quality ${num(r.quality)}`,
  );
  const overlap = Object.entries(s.nowOverlap).map(([k, v]) => `${k} ${num(v, 2)}`);
  return [...out, `Agreement (NOW overlap): ${overlap.join("; ") || "-"}`].join("\n");
}

export function markdownReport(s: BenchSummary): string {
  const judges = s.judges;
  const ids = s.entries.map((r) => r.entry);
  const out: string[] = [
    `# Configuration benchmark, ${s.startedAt.slice(0, 16).replace("T", " ")} UTC`,
    "",
    `Sites: ${s.config.sites.join(", ")}. Configurations: ${ids.join(", ")}. Repeats: ${s.config.repeats}. Judges: ${judges.join(", ") || "none"} (blind, labels shuffled per item, seed ${s.config.seed}).`,
    "",
    `Spend: audits ${usd(s.spend.auditsUsd)}, judging ${judges.map((j) => `${j} ${usd(s.spend.judgeUsd[j] ?? 0)}`).join(", ") || usd(0)}, total ${usd(s.spend.totalUsd)} (ceiling ${Number.isFinite(s.config.maxUsd) ? usd(s.config.maxUsd) : "none"}, worst-case estimate ${usd(s.estimate.totalUsd)}).`,
    ...(s.stoppedForBudget ? ["", `**Stopped early for the budget** before ${s.stoppedForBudget}; later sites are missing.`] : []),
    "",
    "## Per configuration",
    "",
    `| Configuration | Judge | Rooms | Quality (0-100) |${judges.map((j) => ` ${j} |`).join("")} Total cost | Cost / audit | Duration / audit | Degraded rooms | Timed-out rooms | p95 rooms | p95 judge | AI rooms | First-try valid | Retry | Invalid | Refused | Timeouts | Bad fact ids | Unverbatim quotes | Critic rulings / audit | Chair plans | NOW items | Audits done |`,
    `|---|---|---|---|${judges.map(() => "---|").join("")}---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`,
    ...s.entries.map(
      (m) =>
        `| ${m.entry} (${m.label}) | ${m.profile.judge} | ${m.profile.rooms} | ${num(m.quality)} |${judges.map((j) => ` ${num(m.qualityByJudge[j])} |`).join("")} ${usd(m.totalUsd)} | ${usd(m.costPerAudit)} | ${sec(m.durationMsPerAudit)} | ${m.degradedRooms} | ${m.timedOutRooms} | ${sec(m.latency.rooms.p95)} | ${sec(m.latency.judge.p95)} | ${pct(m.aiRoomRate)} | ${pct(m.firstTryValidRate)} | ${pct(m.retryRate)} | ${m.invalidOutputs} | ${m.refusals} | ${m.timeouts} | ${m.badFactIds} | ${m.unverbatimQuotes} | ${num(m.criticRulingsPerAudit)} | ${pct(m.chairPlanRate)} | ${num(m.nowItemsPerAudit)} | ${m.completed}/${m.audits} |`,
    ),
    "",
    `Latency p50: ${s.entries.map((m) => `${m.entry} rooms ${sec(m.latency.rooms.p50)}, judge ${sec(m.latency.judge.p50)}`).join("; ")}. Tokens per audit (in / out): ${s.entries.map((m) => `${m.entry} ${num(m.inputTokensPerAudit, 0)} / ${num(m.outputTokensPerAudit, 0)}`).join("; ")}.`,
    "",
    "## Round metrics (added in rounds 1 and 2; the table above is computed as before)",
    "",
    "| Configuration | Quality ± SE | Quality v2 | AI used, rooms that asked | Degraded rooms that asked | Model-only unverbatim quotes | Score beside severe issue | Facts contradicted | Process words | Cut text | Duplicate plan targets | Ids in plan text |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...s.entries.map(
      (m) =>
        `| ${m.entry} | ${num(m.quality)}${m.qualitySe === null ? "" : ` ± ${num(m.qualitySe)}`} | ${num(m.qualityV2)} | ${pct(m.askedRoomUseRate)} | ${m.degradedAskedRooms} | ${m.unverbatimQuotesModel ?? "-"} | ${m.scoreContradictions} | ${m.factContradictions} | ${m.processWords} | ${m.cutText} | ${m.duplicatePlanTargets} | ${m.internalIdsInPlanText} |`,
    ),
    "",
    "## Cost and time per configuration",
    "",
    "| Configuration | Cost / audit | Time / audit | Critic share of cost | Chair share of cost | Chair output tokens / audit |",
    "|---|---|---|---|---|---|",
    ...s.entries.map((m) => `| ${m.entry} | ${usd(m.costPerAudit)} | ${sec(m.durationMsPerAudit)} | ${pct(m.criticCostShare)} | ${pct(m.chairCostShare)} | ${num(m.chairOutputTokensPerAudit, 0)} |`),
    "",
    ...breakdownTable("Quality by judged item (rubric 1, mean and number of scores)", s.entries, (m) => m.qualityByItem),
    ...breakdownTable("Quality by criterion (rubric 1, 0-100)", s.entries, (m) => m.qualityByCriterion, [...CRITERIA_V2]),
    ...(s.delta
      ? [
          `## Change against ${s.delta.against}`,
          "",
          "Matched candidate scores (same site, repeat, item, judge and configuration), this run minus that one. Within noise: at most two standard errors.",
          "",
          "| Configuration | Change | Paired scores | Within noise |",
          "|---|---|---|---|",
          ...ids.map((id) => {
            const d = s.delta!.byEntry[id];
            return d ? `| ${id} | ${d.mean >= 0 ? "+" : ""}${d.mean.toFixed(1)}${d.se === null ? "" : ` ± ${d.se.toFixed(1)}`} | ${d.n} | ${d.se !== null && Math.abs(d.mean) <= 2 * d.se ? "yes" : "no"} |` : `| ${id} | - | 0 | - |`;
          }),
          "",
        ]
      : []),
    ...(s.answerKeys.length
      ? [
          "## Answer key (scored in code; row ids only)",
          "",
          "| Site | Room | Configuration | Recall | Honesty | Missed rows | Verify live |",
          "|---|---|---|---|---|---|---|",
          ...s.answerKeys.map(
            (k) =>
              `| ${k.site} | ${k.room} | ${k.entry} | ${k.recall.hit}/${k.recall.of} | ${k.honesty.hit}/${k.honesty.of} | ${[...k.recall.missed, ...k.honesty.missed].join(", ") || "-"} | ${k.verifyLive.join(", ") || "-"} |`,
          ),
          "",
        ]
      : []),
    "## Cost per site",
    "",
    `| Site |${ids.map((id) => ` ${id} |`).join("")}`,
    `|---|${ids.map(() => "---|").join("")}`,
    ...s.config.sites.map((site) => `| ${site} |${ids.map((id) => ` ${usd(siteCosts(s, id).find((c) => c.site === site)!.usd)} |`).join("")}`),
    "",
    "## Recommendation",
    "",
    s.recommendationV2.entry ? `**${s.recommendationV2.entry}**. ${s.recommendationV2.reason}` : s.recommendationV2.reason,
    "",
    `Rule: ${s.recommendationV2.rule}.`,
    "",
    `On every room (the round-1 gate): ${s.recommendation.entry ? `**${s.recommendation.entry}**. ${s.recommendation.reason}` : s.recommendation.reason}`,
    "",
    "## Agreement between configurations",
    "",
    `NOW overlap (mean Jaccard of NOW finding ids per site): ${Object.entries(s.nowOverlap).map(([k, v]) => `${k} ${num(v, 2)}`).join("; ") || "-"}.`,
  ];
  if (s.agreement) {
    const a = s.agreement;
    out.push(
      "",
      `Judges ${judges[0]} and ${judges[1]}: ${a.pairs} candidate scores on ${a.items} items, mean absolute difference ${num(a.meanAbsDiff)} points, Pearson r ${num(a.pearson, 2)}, same top pick ${pct(a.sameTopPick)}.`,
      `Self-preference (points a judge favours candidates its own provider's models wrote beyond the other judge): ${Object.entries(a.selfPreference).map(([k, v]) => `${k} ${num(v)}`).join("; ")}.`,
    );
  }
  out.push("", "## Per site", "");
  for (const site of s.sites) {
    out.push(`### ${site.site} (repeat ${site.repeat})`, "");
    if (site.error) out.push(`Comparison failed: ${site.error}`, "");
    for (const [id, n] of Object.entries(site.entries)) {
      const rooms = [...n.degraded, ...n.timedOut.map((r) => `${r}: timeout`)];
      if (n.defects?.length) out.push(`- ${id} defects: ${n.defects.slice(0, 8).join("; ")}${n.defects.length > 8 ? `; and ${n.defects.length - 8} more` : ""}.`);
      out.push(
        `- ${id}: ${n.completed ? "completed" : "incomplete"} in ${sec(n.durationMs)}, AI used in ${n.roomsAi}/${n.rooms} rooms, ${usd(n.costUsd)}, quality ${num(n.quality)}, NOW ${n.nowIds.join(", ") || "(none)"}${rooms.length ? `. Rooms left on code: ${rooms.join(", ")}` : ""}${n.problems.length ? `. Problems: ${n.problems.slice(0, 8).join("; ")}${n.problems.length > 8 ? `; and ${n.problems.length - 8} more` : ""}` : ""}.`,
      );
    }
    const pairs = Object.entries(site.nowJaccard);
    if (pairs.length) out.push(`- NOW overlap: ${pairs.map(([k, v]) => `${k} ${num(v, 2)}`).join("; ")}.`);
    const failures = s.judgeFailures.filter((f) => f.site === site.site && f.repeat === site.repeat);
    if (failures.length) out.push(`- Judge failures: ${failures.map((f) => `${f.judge} ${f.item} (${f.reason})`).join("; ")}.`);
    out.push("");
  }
  out.push(
    "## Method",
    "",
    "- Every configuration interpreted identical facts (one shared fetch, PSI and collect per site). Code-only scores are identical; scores built from model verdicts (content, relevance, text slop) can differ.",
    "- Quality is the mean of four 1-5 rubric scores (accuracy to the facts, specificity and actionability, plain language for a non-technical owner, prioritisation), rescaled to 0-100 and averaged over every judge. The judge sees anonymous, shuffled candidates and the shared facts only, never which configuration wrote them.",
    "- Degraded rooms fell back to code because the AI answer was unusable (refused, invalid, an error); timed-out rooms did not finish before the time limit. Site-side gaps (no lab data, low coverage) are the same for every configuration and not counted.",
    "- First-try valid, retry and invalid counts come from the run's call records: invalid means the answer failed JSON parsing or schema validation (the records do not separate the two). Latency is per HTTP call; duration is each configuration's whole run.",
    "- Bad fact ids are cited ids missing from the run's facts. Unverbatim quotes are finding evidence (in rooms that used the model) not found in any fact value; code-written evidence is counted too, so compare configurations rather than read it as an absolute.",
    "- Cost is what the provider usage reports, priced by the model that answered.",
    "- Round 1 additions, computed beside the columns above: quality ± its standard error over candidate scores; quality v2 (rubric 2: the four criteria plus honesty, with long facts in full and each room's score, notes and gaps shown to the judge), never mixed into quality; AI use over the rooms that sent the model a request; unverbatim quotes not shared by every configuration of the comparison; score beside a severe issue (a room at 90% or more of its scale with its own high or critical measured issue); duplicate plan targets (two NOW or NEXT rows on one target); ids in plan text (a finding or fact id in the summary, a title, why or check line).",
    "- Benchmark judges ask for no server-side refusal fallback, so every verdict comes from the named judge model.",
  );
  return `${out.join("\n")}\n`;
}

function breakdownTable(title: string, rows: readonly EntryRow[], pick: (m: EntryRow) => Record<string, Stat>, order?: string[]): string[] {
  const keys = order ? order.filter((k) => rows.some((m) => pick(m)[k])) : [...new Set(rows.flatMap((m) => Object.keys(pick(m))))].sort();
  if (!keys.length) return [];
  return [
    `## ${title}`,
    "",
    `| Item |${rows.map((m) => ` ${m.entry} |`).join("")}`,
    `|---|${rows.map(() => "---|").join("")}`,
    ...keys.map((k) => `| ${k} |${rows.map((m) => ` ${pick(m)[k] ? `${pick(m)[k].mean.toFixed(1)} (${pick(m)[k].n})` : "-"} |`).join("")}`),
    "",
  ];
}

// Benchmark results: the per-entry summary (an entry is a config, or one model for both roles),
// the recommendation rule, the dry-run plan text, the console summary and the markdown report.
// Pure: scripts/benchmark.mjs writes the files.

import { MODELS, type ModelId, type ModelProfile } from "../models";
import { judgeAgreement, qualityByEntry, type JudgeAgreement } from "./judge";
import { jaccard, nowOverlap, runMetrics, splitByEntry, summarise, type EntrySummary, type RunMetrics } from "./metrics";
import { estimate, type BenchConfig, type BenchResult } from "./run";

// An entry the owner could ship: its models' answer was used in most rooms, and its chair (the judge
// model) wrote most plans. Below either it is not recommended whatever it scores.
export const MIN_AI_ROOM_RATE = 0.9;
export const MIN_CHAIR_PLAN_RATE = 0.9;

export interface EntryRow extends EntrySummary {
  label: string;
  profile: ModelProfile;
  quality: number | null; // 0-100, mean over every judge
  qualityByJudge: Partial<Record<ModelId, number>>;
}

export interface Recommendation {
  entry: string | null;
  rule: string;
  reason: string;
}

// Cheapest eligible entry within withinPoints of the best eligible quality score.
export function recommend(rows: readonly EntryRow[], withinPoints: number): Recommendation {
  const rule = `the cheapest configuration per audit whose quality is within ${withinPoints} points of the best, among those whose answer was used in at least ${MIN_AI_ROOM_RATE * 100}% of rooms and whose chair wrote at least ${MIN_CHAIR_PLAN_RATE * 100}% of plans`;
  const eligible = rows.filter(
    (r) => r.quality !== null && r.costPerAudit !== null && (r.aiRoomRate ?? 0) >= MIN_AI_ROOM_RATE && (r.chairPlanRate ?? 0) >= MIN_CHAIR_PLAN_RATE,
  );
  if (!eligible.length) return { entry: null, rule, reason: "No configuration has a quality score, enough rooms answered by AI and enough plans written by its chair." };
  const best = Math.max(...eligible.map((r) => r.quality!));
  const pick = eligible.filter((r) => r.quality! >= best - withinPoints).sort((a, b) => a.costPerAudit! - b.costPerAudit! || b.quality! - a.quality!)[0];
  return {
    entry: pick.entry,
    rule,
    reason: `${pick.label} scored ${pick.quality!.toFixed(1)} against a best of ${best.toFixed(1)}, at $${pick.costPerAudit!.toFixed(4)} per audit.`,
  };
}

export interface SiteEntryNote {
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
  sites: SiteNote[];
  runs: { site: string; repeat: number; metrics: RunMetrics[] }[];
  verdicts: BenchResult["verdicts"];
  judgeFailures: BenchResult["judgeFailures"];
}

export function summariseBenchmark(r: BenchResult): BenchSummary {
  const { config } = r;
  const ids = config.entries.map((e) => e.id);
  const perRun = r.siteRuns.map((s) => {
    const by = splitByEntry(s.events);
    return { site: s.site, repeat: s.repeat, error: s.error, metrics: ids.filter((id) => by[id]?.length).map((id) => runMetrics(id, by[id])) };
  });
  const quality = qualityByEntry(r.verdicts);
  const entries: EntryRow[] = config.entries.map((e) => ({
    ...summarise(
      e.id,
      perRun.flatMap((p) => p.metrics.filter((x) => x.entry === e.id)),
    ),
    label: e.label,
    profile: e.profile,
    quality: quality[e.id] ?? null,
    qualityByJudge: Object.fromEntries(config.judges.map((j) => [j, qualityByEntry(r.verdicts, j)[e.id]]).filter(([, q]) => q !== undefined)),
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
      };
    }
    const nowJaccard: Record<string, number | null> = {};
    p.metrics.forEach((a, ai) => p.metrics.slice(ai + 1).forEach((b) => (nowJaccard[`${a.entry} vs ${b.entry}`] = jaccard(a.nowIds, b.nowIds))));
    return { site: p.site, repeat: p.repeat, ...(p.error ? { error: p.error } : {}), entries: notes, nowJaccard };
  });
  const judgeTotal = Object.values(r.judgeUsd).reduce((n, x) => n + (x ?? 0), 0);
  const profiles = Object.fromEntries(config.entries.map((e) => [e.id, e.profile]));
  return {
    config,
    startedAt: r.startedAt,
    estimate: estimate(config),
    spend: { auditsUsd: r.auditUsd, judgeUsd: r.judgeUsd, totalUsd: r.auditUsd + judgeTotal },
    stoppedForBudget: r.stoppedForBudget,
    entries,
    nowOverlap: nowOverlap(keyed, ids),
    agreement: config.judges.length === 2 ? judgeAgreement(r.verdicts, config.judges[0], config.judges[1], profiles) : null,
    recommendation: recommend(entries, config.withinPoints),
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
    `Repeats: ${config.repeats}; judges: ${config.judges.join(", ") || "none"}; seed ${config.seed}`,
    "",
    "Worst case from the price table (every allowed token used, peak price; real runs cost far less):",
    row(["config", "judge", "rooms", "per audit", `total (${e.compares} audits)`]),
    ...config.entries.map((x) => row([x.id, x.profile.judge, x.profile.rooms, usd(e.byEntry[x.id].perAuditUsd), usd(e.byEntry[x.id].totalUsd)])),
    `  ${e.compares} comparisons x ${usd(e.perCompareUsd)} = ${usd(e.auditsUsd)} (${e.audits} audits)`,
    ...config.judges.map((j) => `  judge ${j}: up to ${e.judgeCalls[j]} calls = ${usd(e.judgeUsd[j])}`),
    `  total worst case ${usd(e.totalUsd)}; ceiling ${ceiling(config.maxUsd)}`,
    ...(Number.isFinite(config.maxUsd) && e.totalUsd > config.maxUsd ? [`  The worst case is over the ceiling, so a real run would refuse to start.`] : []),
    "",
    "The running app must allow (a database, and the benchmark user's limits in the admin dashboard):",
    `  DEV_AUTH_USER set (next dev) or a signed-in user, and DATABASE_URL set`,
    `  compare_max_models (comparison size) >= ${config.entries.length}`,
    `  audits per user per day >= ${e.audits}`,
    `  USD per user per day >= ${e.perCompareUsd.toFixed(2)} per comparison reservation (and the day's real spend), and the month to match`,
    `  every model used enabled (${models.join(", ")}), and the group's and the service's USD per day above the day's real spend`,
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
  const judges = s.config.judges;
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
    "## Cost per site",
    "",
    `| Site |${ids.map((id) => ` ${id} |`).join("")}`,
    `|---|${ids.map(() => "---|").join("")}`,
    ...s.config.sites.map((site) => `| ${site} |${ids.map((id) => ` ${usd(siteCosts(s, id).find((c) => c.site === site)!.usd)} |`).join("")}`),
    "",
    "## Recommendation",
    "",
    s.recommendation.entry ? `**${s.recommendation.entry}**. ${s.recommendation.reason}` : s.recommendation.reason,
    "",
    `Rule: ${s.recommendation.rule}.`,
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
    "- Every configuration interpreted identical facts (one shared fetch, PSI and collect per site), so scores are the same and only the models' answers differ.",
    "- Quality is the mean of four 1-5 rubric scores (accuracy to the facts, specificity and actionability, plain language for a non-technical owner, prioritisation), rescaled to 0-100 and averaged over every judge. The judge sees anonymous, shuffled candidates and the shared facts only, never which configuration wrote them.",
    "- Degraded rooms fell back to code because the AI answer was unusable (refused, invalid, an error); timed-out rooms did not finish before the time limit. Site-side gaps (no lab data, low coverage) are the same for every configuration and not counted.",
    "- First-try valid, retry and invalid counts come from the run's call records: invalid means the answer failed JSON parsing or schema validation (the records do not separate the two). Latency is per HTTP call; duration is each configuration's whole run.",
    "- Bad fact ids are cited ids missing from the run's facts. Unverbatim quotes are finding evidence (in rooms that used the model) not found in any fact value; code-written evidence is counted too, so compare configurations rather than read it as an absolute.",
    "- Cost is what the provider usage reports, priced by the model that answered.",
  );
  return `${out.join("\n")}\n`;
}

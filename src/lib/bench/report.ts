// Benchmark results: the per-model summary, the recommendation rule, the dry-run plan text and the
// markdown report. Pure: scripts/benchmark.mjs writes the files.

import { MODELS, type ModelId } from "../models";
import { judgeAgreement, qualityByModel, type JudgeAgreement } from "./judge";
import { jaccard, nowOverlap, runMetrics, splitByModel, summarise, type ModelSummary, type RunMetrics } from "./metrics";
import { compareWorstUsd, estimate, type BenchConfig, type BenchResult } from "./run";

// A model the owner could ship rooms on: completed most audits and the model's answer was used in
// most rooms. Below this it is not recommended whatever it scores.
export const MIN_AI_ROOM_RATE = 0.9;

export interface ModelRow extends ModelSummary {
  quality: number | null; // 0-100, mean over every judge
  qualityByJudge: Partial<Record<ModelId, number>>;
}

export interface Recommendation {
  model: ModelId | null;
  rule: string;
  reason: string;
}

// Cheapest eligible model within withinPoints of the best eligible quality score.
export function recommend(rows: readonly ModelRow[], withinPoints: number): Recommendation {
  const rule = `the cheapest model per audit whose quality is within ${withinPoints} points of the best, among models whose answer was used in at least ${MIN_AI_ROOM_RATE * 100}% of rooms`;
  const eligible = rows.filter((r) => r.quality !== null && r.costPerAudit !== null && (r.aiRoomRate ?? 0) >= MIN_AI_ROOM_RATE);
  if (!eligible.length) return { model: null, rule, reason: "No model has both a quality score and enough rooms answered by AI." };
  const best = Math.max(...eligible.map((r) => r.quality!));
  const pick = eligible.filter((r) => r.quality! >= best - withinPoints).sort((a, b) => a.costPerAudit! - b.costPerAudit! || b.quality! - a.quality!)[0];
  return {
    model: pick.model,
    rule,
    reason: `${MODELS[pick.model].displayName} scored ${pick.quality!.toFixed(1)} against a best of ${best.toFixed(1)}, at $${pick.costPerAudit!.toFixed(4)} per audit.`,
  };
}

export interface SiteNote {
  site: string;
  repeat: number;
  error?: string;
  models: Partial<Record<ModelId, { completed: boolean; roomsAi: number; rooms: number; costUsd: number; nowIds: string[]; quality: number | null; problems: string[] }>>;
  nowJaccard: Record<string, number | null>;
}

export interface BenchSummary {
  config: BenchConfig;
  startedAt: string;
  estimate: ReturnType<typeof estimate>;
  spend: { auditsUsd: number; judgeUsd: Partial<Record<ModelId, number>>; totalUsd: number };
  stoppedForBudget: string | null;
  models: ModelRow[];
  nowOverlap: Record<string, number | null>;
  agreement: JudgeAgreement | null;
  recommendation: Recommendation;
  sites: SiteNote[];
  runs: { site: string; repeat: number; metrics: RunMetrics[] }[];
  verdicts: BenchResult["verdicts"];
  judgeFailures: BenchResult["judgeFailures"];
}

export function summariseBenchmark(r: BenchResult): BenchSummary {
  const { config } = r;
  const perRun = r.siteRuns.map((s) => {
    const by = splitByModel(s.events);
    return { site: s.site, repeat: s.repeat, error: s.error, metrics: config.models.filter((m) => by[m]?.length).map((m) => runMetrics(m, by[m]!)) };
  });
  const quality = qualityByModel(r.verdicts);
  const models: ModelRow[] = config.models.map((m) => ({
    ...summarise(
      m,
      perRun.flatMap((p) => p.metrics.filter((x) => x.model === m)),
    ),
    quality: quality[m] ?? null,
    qualityByJudge: Object.fromEntries(config.judges.map((j) => [j, qualityByModel(r.verdicts, j)[m]]).filter(([, q]) => q !== undefined)),
  }));
  const keyed = perRun.map((p) => Object.fromEntries(p.metrics.map((x) => [x.model, x])) as Partial<Record<ModelId, RunMetrics>>);
  const sites: SiteNote[] = perRun.map((p) => {
    const q = qualityByModel(r.verdicts.filter((v) => v.site === p.site && v.repeat === p.repeat));
    const notes: SiteNote["models"] = {};
    for (const x of p.metrics) {
      const problems = [
        ...x.badFactIds.map((s) => `cites unknown fact ${s}`),
        ...x.unverbatimQuotes.map((s) => `quote not in the facts (${s})`),
        ...(["refused", "timeout", "invalid_output", "truncated", "rate_limited", "error", "budget_exceeded"] as const).flatMap((o) => (x.outcomes[o] ? [`${x.outcomes[o]} ${o}`] : [])),
      ];
      notes[x.model] = { completed: x.completed, roomsAi: x.roomsAi, rooms: x.rooms, costUsd: x.costUsd, nowIds: x.nowIds, quality: q[x.model] ?? null, problems };
    }
    const nowJaccard: Record<string, number | null> = {};
    p.metrics.forEach((a, ai) => p.metrics.slice(ai + 1).forEach((b) => (nowJaccard[`${a.model} vs ${b.model}`] = jaccard(a.nowIds, b.nowIds))));
    return { site: p.site, repeat: p.repeat, ...(p.error ? { error: p.error } : {}), models: notes, nowJaccard };
  });
  const judgeTotal = Object.values(r.judgeUsd).reduce((n, x) => n + (x ?? 0), 0);
  return {
    config,
    startedAt: r.startedAt,
    estimate: estimate(config),
    spend: { auditsUsd: r.auditUsd, judgeUsd: r.judgeUsd, totalUsd: r.auditUsd + judgeTotal },
    stoppedForBudget: r.stoppedForBudget,
    models,
    nowOverlap: nowOverlap(keyed),
    agreement: config.judges.length === 2 ? judgeAgreement(r.verdicts, config.judges[0], config.judges[1]) : null,
    recommendation: recommend(models, config.withinPoints),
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

// The --dry-run output: the matrix, the worst-case cost and what the running app must allow.
export function planText(config: BenchConfig): string {
  const e = estimate(config);
  const lines = [
    `Benchmark plan against ${config.base}/api/compare`,
    `Models: ${config.models.join(", ")}`,
    `Sites (${config.sites.length}): ${config.sites.join(", ")}`,
    `Repeats: ${config.repeats}; judges: ${config.judges.join(", ") || "none"}; seed ${config.seed}`,
    "",
    "Worst case from the price table (every allowed token used, peak price; real runs cost far less):",
    ...config.models.map((m) => `  ${m.padEnd(18)} ${usd(compareWorstUsd([m]))} per audit`),
    `  ${e.compares} comparisons x ${usd(e.perCompareUsd)} = ${usd(e.auditsUsd)} (${e.audits} audits)`,
    ...config.judges.map((j) => `  judge ${j}: up to ${e.judgeCalls[j]} calls = ${usd(e.judgeUsd[j])}`),
    `  total worst case ${usd(e.totalUsd)}; ceiling ${Number.isFinite(config.maxUsd) ? usd(config.maxUsd) : "none (set --max-usd for a real run)"}`,
    "",
    "The running app must allow (a database, and the benchmark user's limits in the admin dashboard):",
    `  DEV_AUTH_USER set (next dev) or a signed-in user, and DATABASE_URL set`,
    `  audits per user per day >= ${e.audits}`,
    `  USD per user per day >= ${e.perCompareUsd.toFixed(2)} per comparison reservation (and the day's real spend), and the month to match`,
    `  every compared model enabled, and the group's and the service's USD per day above the day's real spend`,
    ...(config.judges.length ? [`The judge runs in this script: it needs ${[...new Set(config.judges.map((j) => (MODELS[j].provider === "anthropic" ? "ANTHROPIC_API_KEY" : "DEEPSEEK_API_KEY")))].join(" and ")} in this process.`] : []),
  ];
  return lines.join("\n");
}

export function markdownReport(s: BenchSummary): string {
  const judges = s.config.judges;
  const out: string[] = [
    `# Model benchmark, ${s.startedAt.slice(0, 16).replace("T", " ")} UTC`,
    "",
    `Sites: ${s.config.sites.join(", ")}. Models: ${s.config.models.join(", ")}. Repeats: ${s.config.repeats}. Judges: ${judges.join(", ") || "none"} (blind, labels shuffled per item, seed ${s.config.seed}).`,
    "",
    `Spend: audits ${usd(s.spend.auditsUsd)}, judging ${judges.map((j) => `${j} ${usd(s.spend.judgeUsd[j] ?? 0)}`).join(", ") || usd(0)}, total ${usd(s.spend.totalUsd)} (ceiling ${Number.isFinite(s.config.maxUsd) ? usd(s.config.maxUsd) : "none"}, worst-case estimate ${usd(s.estimate.totalUsd)}).`,
    ...(s.stoppedForBudget ? ["", `**Stopped early for the budget** before ${s.stoppedForBudget}; later sites are missing.`] : []),
    "",
    "## Per model",
    "",
    `| Model | Quality (0-100) |${judges.map((j) => ` ${j} |`).join("")} Cost / audit | p95 rooms | p95 judge | AI rooms | First-try valid | Retry | Invalid | Refused | Timeouts | Bad fact ids | Unverbatim quotes | Critic rulings / audit | NOW items | Audits done |`,
    `|---|---|${judges.map(() => "---|").join("")}---|---|---|---|---|---|---|---|---|---|---|---|---|---|`,
    ...s.models.map(
      (m) =>
        `| ${m.model} | ${num(m.quality)} |${judges.map((j) => ` ${num(m.qualityByJudge[j])} |`).join("")} ${usd(m.costPerAudit)} | ${sec(m.latency.rooms.p95)} | ${sec(m.latency.judge.p95)} | ${pct(m.aiRoomRate)} | ${pct(m.firstTryValidRate)} | ${pct(m.retryRate)} | ${m.invalidOutputs} | ${m.refusals} | ${m.timeouts} | ${m.badFactIds} | ${m.unverbatimQuotes} | ${num(m.criticRulingsPerAudit)} | ${num(m.nowItemsPerAudit)} | ${m.completed}/${m.audits} |`,
    ),
    "",
    `Latency p50: ${s.models.map((m) => `${m.model} rooms ${sec(m.latency.rooms.p50)}, judge ${sec(m.latency.judge.p50)}`).join("; ")}. Tokens per audit (in / out): ${s.models.map((m) => `${m.model} ${num(m.inputTokensPerAudit, 0)} / ${num(m.outputTokensPerAudit, 0)}`).join("; ")}.`,
    "",
    "## Recommendation",
    "",
    s.recommendation.model ? `**${s.recommendation.model}**. ${s.recommendation.reason}` : s.recommendation.reason,
    "",
    `Rule: ${s.recommendation.rule}.`,
    "",
    "## Agreement",
    "",
    `NOW overlap (mean Jaccard of NOW finding ids per site): ${Object.entries(s.nowOverlap).map(([k, v]) => `${k} ${num(v, 2)}`).join("; ") || "-"}.`,
  ];
  if (s.agreement) {
    const a = s.agreement;
    out.push(
      "",
      `Judges ${judges[0]} and ${judges[1]}: ${a.pairs} candidate scores on ${a.items} items, mean absolute difference ${num(a.meanAbsDiff)} points, Pearson r ${num(a.pearson, 2)}, same top pick ${pct(a.sameTopPick)}.`,
      `Self-preference (points a judge favours its own provider's models beyond the other judge): ${Object.entries(a.selfPreference).map(([k, v]) => `${k} ${num(v)}`).join("; ")}.`,
    );
  }
  out.push("", "## Per site", "");
  for (const site of s.sites) {
    out.push(`### ${site.site} (repeat ${site.repeat})`, "");
    if (site.error) out.push(`Comparison failed: ${site.error}`, "");
    for (const [model, n] of Object.entries(site.models)) {
      out.push(
        `- ${model}: ${n!.completed ? "completed" : "incomplete"}, AI used in ${n!.roomsAi}/${n!.rooms} rooms, ${usd(n!.costUsd)}, quality ${num(n!.quality)}, NOW ${n!.nowIds.join(", ") || "(none)"}${n!.problems.length ? `. Problems: ${n!.problems.slice(0, 8).join("; ")}${n!.problems.length > 8 ? `; and ${n!.problems.length - 8} more` : ""}` : ""}.`,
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
    "- Every model interpreted identical facts (one shared fetch, PSI and collect per site), so scores are the same and only the models' answers differ.",
    "- Quality is the mean of four 1-5 rubric scores (accuracy to the facts, specificity and actionability, plain language for a non-technical owner, prioritisation), rescaled to 0-100 and averaged over every judge. The judge sees anonymous, shuffled candidates and the shared facts only.",
    "- First-try valid, retry and invalid counts come from the run's call records: invalid means the answer failed JSON parsing or schema validation (the records do not separate the two). Latency is per HTTP call.",
    "- Bad fact ids are cited ids missing from the run's facts. Unverbatim quotes are finding evidence (in rooms that used the model) not found in any fact value; code-written evidence is counted too, so compare models rather than read it as an absolute.",
    "- Cost is what the provider usage reports, priced by the model that answered.",
  );
  return `${out.join("\n")}\n`;
}

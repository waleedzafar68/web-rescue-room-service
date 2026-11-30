// The benchmark loop (scripts/benchmark.mjs is the CLI around it): for each repeat and site, one
// /api/compare run of every entry (a config, or one model for both roles), then the blind judge(s)
// on that site's outputs. A spend ceiling (maxUsd) is checked against the worst case of the next
// step before it starts, so the run stops before it could exceed the ceiling. The compare call and
// the judge client are injected.

import type { CompareStreamEvent } from "../contracts";
import { IMAGE_TOKENS, type LlmRunClient } from "../llm";
import { MODELS, runEstimateUsd, worstCallUsd, type ConfigId, type ModelConfig, type ModelId } from "../models";
import { buildJudgeItems, judgeRequest, unblind, type JudgeVerdict, type Rubric } from "./judge";
import { splitByEntry } from "./metrics";

// The configs a run compares when --configs is not given: the five the 2026-11-29 baseline ran.
// fable-opus is opt-in (--configs): its worst case alone takes six configs and an Opus judge past
// $30, and the second run found it no better than opus-sonnet.
export const DEFAULT_CONFIG_IDS: readonly ConfigId[] = ["all-opus", "opus-sonnet", "competition", "deepseek", "deepseek-opus"];

export const DEFAULT_SITES = ["gov.uk", "smashingmagazine.com", "basecamp.com", "givedirectly.org", "allbirds.com", "python.org"];

export interface BenchConfig {
  base: string; // the running app, e.g. http://localhost:3000
  sites: string[];
  entries: ModelConfig[]; // compared on every site, in report order
  repeats: number;
  judges: ModelId[]; // zero, one or two judge models
  maxUsd: number; // Infinity only in tests and dry runs
  seed: number;
  withinPoints: number; // recommendation: cheapest entry within this many quality points of the best
  rubrics?: Rubric[]; // judge rubrics to run, default [1] (the baseline's)
  // Replay saved comparisons (--from-events): no audit runs, so audits cost nothing and only the
  // judges spend.
  replay?: boolean;
}

export const rubricsOf = (c: Pick<BenchConfig, "rubrics">): Rubric[] => (c.rubrics?.length ? c.rubrics : [1]);

// Judge items per site at most: ten rooms, the critic and the chair.
export const JUDGE_ITEMS_PER_SITE = 12;
// Billed attempts per judge item at most: the first and the client's one retry (an invalid or
// cut-off reply). The worst case counts both, like CALLS_PER_RUN does for the judge role.
export const JUDGE_ATTEMPTS_PER_ITEM = 2;
// Assumed judge prompt: five candidates' findings plus up to 150 fact lines. Rubric 2 adds long
// facts in full (up to 15,000 characters), each candidate's score, notes and gaps, and the
// design-slop screenshot. The prompt keeps 150 fact lines whatever the item gathers.
export const JUDGE_INPUT_TOKENS = 18_000;
export const JUDGE_INPUT_TOKENS_V2 = 24_000 + IMAGE_TOKENS;

// A comparison's worst case: the same per-model reservation /api/compare makes, summed.
export const compareWorstUsd = (entries: readonly ModelConfig[]) => entries.reduce((n, e) => n + runEstimateUsd(e.profile), 0);
// The judge client asks for no server-side refusal fallback (benchJudgeClient), so none is counted.
export const judgeCallWorstUsd = (judge: ModelId, rubric: Rubric = 1) =>
  worstCallUsd(judge, rubric === 2 ? JUDGE_INPUT_TOKENS_V2 : JUDGE_INPUT_TOKENS, MODELS[judge].roles.judge.maxTokens, false);

export interface BenchEstimate {
  compares: number;
  audits: number; // compares x entries: what the per-user audit quota counts
  perCompareUsd: number;
  byEntry: Record<string, { perAuditUsd: number; totalUsd: number }>; // each entry's audits, all sites and repeats
  auditsUsd: number;
  judgeCalls: Partial<Record<ModelId, number>>;
  judgeUsd: Partial<Record<ModelId, number>>;
  totalUsd: number;
}

// Worst-case spend of the whole matrix from the price table (every allowed token used, peak price).
export function estimate(c: Pick<BenchConfig, "sites" | "entries" | "repeats" | "judges" | "rubrics" | "replay">): BenchEstimate {
  const compares = c.sites.length * c.repeats;
  const audit = (e: ModelConfig) => (c.replay ? 0 : runEstimateUsd(e.profile));
  const perCompareUsd = c.entries.reduce((n, e) => n + audit(e), 0);
  const byEntry = Object.fromEntries(c.entries.map((e) => [e.id, { perAuditUsd: audit(e), totalUsd: compares * audit(e) }]));
  const judgeCalls: BenchEstimate["judgeCalls"] = {};
  const judgeUsd: BenchEstimate["judgeUsd"] = {};
  for (const j of c.judges) {
    const perRubric = compares * JUDGE_ITEMS_PER_SITE * JUDGE_ATTEMPTS_PER_ITEM;
    judgeCalls[j] = perRubric * rubricsOf(c).length;
    judgeUsd[j] = rubricsOf(c).reduce((n, r) => n + perRubric * judgeCallWorstUsd(j, r), 0);
  }
  const auditsUsd = compares * perCompareUsd;
  return {
    compares,
    audits: compares * c.entries.length,
    perCompareUsd,
    byEntry,
    auditsUsd,
    judgeCalls,
    judgeUsd,
    totalUsd: auditsUsd + Object.values(judgeUsd).reduce((n, x) => n + (x ?? 0), 0),
  };
}

export interface SiteRun {
  site: string;
  repeat: number; // 1-based
  events: CompareStreamEvent[];
  error?: string; // the comparison failed or was refused
  auditUsd: number;
}

export interface BenchResult {
  config: BenchConfig;
  startedAt: string;
  siteRuns: SiteRun[];
  verdicts: JudgeVerdict[];
  judgeFailures: { site: string; repeat: number; item: string; judge: ModelId; reason: string }[];
  auditUsd: number;
  judgeUsd: Partial<Record<ModelId, number>>;
  stoppedForBudget: string | null; // what was about to start when the ceiling stopped the run
}

export interface BenchDeps {
  // repeat is 1-based; a replay uses it to return the recorded comparison.
  compare(site: string, entries: readonly ModelConfig[], repeat: number): Promise<CompareStreamEvent[]>;
  // A judge client whose run budget is budgetUsd (createLlmClient with the judge for both roles).
  judgeClient(model: ModelId, budgetUsd: number): Pick<LlmRunClient, "forRoom" | "summary">;
  log?(msg: string): void;
  now?(): Date;
  // Verdicts kept from an earlier run of the same events (a replay that does not re-run that judge).
  priorVerdicts?: JudgeVerdict[];
}

export async function runBenchmark(config: BenchConfig, deps: BenchDeps): Promise<BenchResult> {
  const log = deps.log ?? (() => undefined);
  const result: BenchResult = {
    config,
    startedAt: (deps.now?.() ?? new Date()).toISOString(),
    siteRuns: [],
    verdicts: [...(deps.priorVerdicts ?? [])],
    judgeFailures: [],
    auditUsd: 0,
    judgeUsd: {},
    stoppedForBudget: null,
  };
  const spent = () => result.auditUsd + Object.values(result.judgeUsd).reduce((n, x) => n + (x ?? 0), 0);
  const stop = (what: string) => {
    result.stoppedForBudget = what;
    log(`Stopping: ${what} could take spend past $${config.maxUsd.toFixed(2)} (spent $${spent().toFixed(4)}).`);
  };

  for (let repeat = 1; repeat <= config.repeats && !result.stoppedForBudget; repeat++) {
    for (const site of config.sites) {
      if (!config.replay && spent() + compareWorstUsd(config.entries) > config.maxUsd) {
        stop(`the comparison of ${site} (repeat ${repeat})`);
        break;
      }
      log(`Comparing ${site} (repeat ${repeat}) on ${config.entries.map((e) => e.id).join(", ")}...`);
      let run: SiteRun;
      try {
        const events = await deps.compare(site, config.entries, repeat);
        const fatal = events.find((e) => e.type === "error" && e.fatal && !e.entry);
        // A comparison refused before any run (a whole-comparison error other than "internal") spent
        // nothing. Otherwise an entry with no usage event (the stream broke) may still have spent, so
        // it counts at its worst case, and the ceiling checks below never see lost spend as headroom.
        const refused = fatal?.type === "error" && fatal.code !== "internal";
        const auditUsd = refused || config.replay
          ? 0
          : config.entries.reduce((n, en) => {
              const u = events.find((e) => e.type === "usage" && e.entry === en.id);
              return n + (u?.type === "usage" ? u.usage.totalUsd : runEstimateUsd(en.profile));
            }, 0);
        run = { site, repeat, events, auditUsd, ...(fatal?.type === "error" ? { error: `${fatal.code}: ${fatal.message}` } : {}) };
      } catch (err) {
        // The stream failed or never arrived: what the app spent is unknown, so count the worst case.
        run = { site, repeat, events: [], auditUsd: config.replay ? 0 : compareWorstUsd(config.entries), error: (err as Error).message };
      }
      result.siteRuns.push(run);
      result.auditUsd += run.auditUsd;
      if (run.error) log(`  ${site}: ${run.error}`);

      for (const rubric of rubricsOf(config)) {
        // Rubric 1 builds exactly the baseline's items and calls; rubric 2 runs beside it.
        const items = buildJudgeItems(splitByEntry(run.events), `${config.seed}:${site}:${repeat}`, rubric);
        const tag = rubric === 1 ? "" : ` (rubric ${rubric})`;
        for (const judge of config.judges) {
          if (!items.length) break;
          const remaining = config.maxUsd - spent();
          if (judgeCallWorstUsd(judge, rubric) > remaining) {
            stop(`judging ${site} (repeat ${repeat}) with ${judge}${tag}`);
            break;
          }
          const client = deps.judgeClient(judge, remaining);
          const answers = await Promise.all(items.map((item) => client.forRoom(`judge${rubric === 1 ? "" : rubric}:${item.key}`).json(judgeRequest(item))));
          answers.forEach((a, i) => {
            if (a.ok) result.verdicts.push({ site, repeat, item: items[i].key, judge, candidates: unblind(items[i], a.data), ...(rubric === 1 ? {} : { rubric }) });
            else result.judgeFailures.push({ site, repeat, item: `${items[i].key}${tag}`, judge, reason: a.reason });
          });
          result.judgeUsd[judge] = (result.judgeUsd[judge] ?? 0) + client.summary().totalUsd;
          if (answers.some((a) => !a.ok && a.reason === "budget_exceeded")) stop(`judging ${site} (repeat ${repeat}) with ${judge}${tag}`);
          if (result.stoppedForBudget) break;
        }
        if (result.stoppedForBudget) break;
      }
      if (result.stoppedForBudget) break;
    }
  }
  return result;
}

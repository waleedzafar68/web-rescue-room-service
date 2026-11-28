// The benchmark loop (scripts/benchmark.mjs is the CLI around it): for each repeat and site, one
// /api/compare run of every model, then the blind judge(s) on that site's outputs. A spend ceiling
// (maxUsd) is checked against the worst case of the next step before it starts, so the run stops
// before it could exceed the ceiling. The compare call and the judge client are injected.

import type { CompareStreamEvent } from "../contracts";
import type { LlmRunClient } from "../llm";
import { MODELS, runEstimateUsd, worstCallUsd, type ModelId } from "../models";
import { buildJudgeItems, judgeRequest, unblind, type JudgeVerdict } from "./judge";
import { splitByModel } from "./metrics";

export const DEFAULT_SITES = ["gov.uk", "smashingmagazine.com", "basecamp.com", "givedirectly.org", "allbirds.com", "python.org"];

export interface BenchConfig {
  base: string; // the running app, e.g. http://localhost:3000
  sites: string[];
  models: ModelId[];
  repeats: number;
  judges: ModelId[]; // zero, one or two judge models
  maxUsd: number; // Infinity only in tests and dry runs
  seed: number;
  withinPoints: number; // recommendation: cheapest model within this many quality points of the best
}

// Judge items per site at most: ten rooms, the critic and the chair.
export const JUDGE_ITEMS_PER_SITE = 12;
// Assumed judge prompt: four candidates' findings plus up to 150 fact lines.
export const JUDGE_INPUT_TOKENS = 15_000;

// A comparison's worst case: the same reservation /api/compare makes (each model for both roles).
export const compareWorstUsd = (models: readonly ModelId[]) => models.reduce((n, m) => n + runEstimateUsd({ rooms: m, judge: m }), 0);
export const judgeCallWorstUsd = (judge: ModelId) => worstCallUsd(judge, JUDGE_INPUT_TOKENS, MODELS[judge].roles.judge.maxTokens);

export interface BenchEstimate {
  compares: number;
  audits: number; // compares x models: what the per-user audit quota counts
  perCompareUsd: number;
  auditsUsd: number;
  judgeCalls: Partial<Record<ModelId, number>>;
  judgeUsd: Partial<Record<ModelId, number>>;
  totalUsd: number;
}

// Worst-case spend of the whole matrix from the price table (every allowed token used, peak price).
export function estimate(c: Pick<BenchConfig, "sites" | "models" | "repeats" | "judges">): BenchEstimate {
  const compares = c.sites.length * c.repeats;
  const perCompareUsd = compareWorstUsd(c.models);
  const judgeCalls: BenchEstimate["judgeCalls"] = {};
  const judgeUsd: BenchEstimate["judgeUsd"] = {};
  for (const j of c.judges) {
    judgeCalls[j] = compares * JUDGE_ITEMS_PER_SITE;
    judgeUsd[j] = judgeCalls[j] * judgeCallWorstUsd(j);
  }
  const auditsUsd = compares * perCompareUsd;
  return {
    compares,
    audits: compares * c.models.length,
    perCompareUsd,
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
  compare(site: string, models: ModelId[]): Promise<CompareStreamEvent[]>;
  // A judge client whose run budget is budgetUsd (createLlmClient with the judge for both roles).
  judgeClient(model: ModelId, budgetUsd: number): Pick<LlmRunClient, "forRoom" | "summary">;
  log?(msg: string): void;
  now?(): Date;
}

export async function runBenchmark(config: BenchConfig, deps: BenchDeps): Promise<BenchResult> {
  const log = deps.log ?? (() => undefined);
  const result: BenchResult = {
    config,
    startedAt: (deps.now?.() ?? new Date()).toISOString(),
    siteRuns: [],
    verdicts: [],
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
      if (spent() + compareWorstUsd(config.models) > config.maxUsd) {
        stop(`the comparison of ${site} (repeat ${repeat})`);
        break;
      }
      log(`Comparing ${site} (repeat ${repeat}) on ${config.models.join(", ")}...`);
      let run: SiteRun;
      try {
        const events = await deps.compare(site, config.models);
        const fatal = events.find((e) => e.type === "error" && e.fatal && !e.model);
        const auditUsd = events.reduce((n, e) => n + (e.type === "usage" ? e.usage.totalUsd : 0), 0);
        run = { site, repeat, events, auditUsd, ...(fatal?.type === "error" ? { error: `${fatal.code}: ${fatal.message}` } : {}) };
      } catch (err) {
        run = { site, repeat, events: [], auditUsd: 0, error: (err as Error).message };
      }
      result.siteRuns.push(run);
      result.auditUsd += run.auditUsd;
      if (run.error) log(`  ${site}: ${run.error}`);

      const items = buildJudgeItems(splitByModel(run.events), `${config.seed}:${site}:${repeat}`);
      for (const judge of config.judges) {
        if (!items.length) break;
        const remaining = config.maxUsd - spent();
        if (judgeCallWorstUsd(judge) > remaining) {
          stop(`judging ${site} (repeat ${repeat}) with ${judge}`);
          break;
        }
        const client = deps.judgeClient(judge, remaining);
        const answers = await Promise.all(items.map((item) => client.forRoom(`judge:${item.key}`).json(judgeRequest(item))));
        answers.forEach((a, i) => {
          if (a.ok) result.verdicts.push({ site, repeat, item: items[i].key, judge, candidates: unblind(items[i], a.data) });
          else result.judgeFailures.push({ site, repeat, item: items[i].key, judge, reason: a.reason });
        });
        result.judgeUsd[judge] = (result.judgeUsd[judge] ?? 0) + client.summary().totalUsd;
        if (answers.some((a) => !a.ok && a.reason === "budget_exceeded")) stop(`judging ${site} (repeat ${repeat}) with ${judge}`);
        if (result.stoppedForBudget) break;
      }
      if (result.stoppedForBudget) break;
    }
  }
  return result;
}

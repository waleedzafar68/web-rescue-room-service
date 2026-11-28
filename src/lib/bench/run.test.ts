import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompareStreamEvent, LlmResult } from "../contracts";
import { createLlmClient } from "../llm";
import { MODEL_IDS, runEstimateUsd, worstCallUsd, type ModelId } from "../models";
import { fixtureRun } from "./fixtures";
import { buildJudgeItems } from "./judge";
import { markdownReport, planText, recommend, summariseBenchmark, type ModelRow } from "./report";
import { compareWorstUsd, DEFAULT_SITES, estimate, judgeCallWorstUsd, JUDGE_INPUT_TOKENS, runBenchmark, type BenchConfig, type BenchDeps } from "./run";

const config = (over: Partial<BenchConfig> = {}): BenchConfig => ({
  base: "http://localhost:3000",
  sites: ["gov.uk", "python.org"],
  models: ["deepseek-flash", "claude-sonnet-5-5"],
  repeats: 1,
  judges: [],
  maxUsd: Infinity,
  seed: 1,
  withinPoints: 5,
  ...over,
});
const compareOf = (models: ModelId[]) => models.flatMap((m) => fixtureRun(m, "clean"));
const noJudge: BenchDeps["judgeClient"] = () => {
  throw new Error("no judge expected");
};

describe("estimate (dry run)", () => {
  it("prices the default matrix from the price table", () => {
    const e = estimate({ sites: DEFAULT_SITES, models: [...MODEL_IDS], repeats: 2, judges: ["claude-opus-5-5", "deepseek-v4-pro"] });
    const perCompare = MODEL_IDS.reduce((n, m) => n + runEstimateUsd({ rooms: m, judge: m }), 0);
    expect(e.compares).toBe(12);
    expect(e.audits).toBe(48);
    expect(e.perCompareUsd).toBeCloseTo(perCompare);
    expect(e.perCompareUsd).toBeCloseTo(0.0715 + 0.261 + 0.812 + 1.624, 3);
    expect(e.auditsUsd).toBeCloseTo(12 * perCompare);
    expect(e.judgeCalls).toEqual({ "claude-opus-5-5": 144, "deepseek-v4-pro": 144 });
    // Opus judge call: 15,000 input tokens at $4 and 6,000 output at $20 per 1M, plus a refusal
    // fallback attempt at $5 / $25.
    expect(judgeCallWorstUsd("claude-opus-5-5")).toBeCloseTo(0.06 + 0.12 + 0.075 + 0.15);
    expect(e.judgeUsd["deepseek-v4-pro"]).toBeCloseTo(144 * worstCallUsd("deepseek-v4-pro", JUDGE_INPUT_TOKENS, 8_192));
    expect(e.totalUsd).toBeCloseTo(e.auditsUsd + 144 * 0.405 + e.judgeUsd["deepseek-v4-pro"]!);
  });

  it("prints the matrix, the worst case and the quotas the app needs", () => {
    const text = planText(config({ judges: ["claude-opus-5-5"] }));
    expect(text).toContain("2 comparisons");
    expect(text).toContain("SERVICE_AUDITS_PER_USER_PER_DAY >= 4");
    expect(text).toContain("ANTHROPIC_API_KEY");
    expect(text).toContain("set --max-usd");
  });
});

describe("runBenchmark budget", () => {
  it("stops before a comparison whose worst case would pass the ceiling", async () => {
    const models: ModelId[] = ["deepseek-flash"];
    const compare = vi.fn(async (_site: string, ms: ModelId[]) => compareOf(ms)); // each reports $0.004 spent
    // Room for one comparison's worst case but not for a second on top of what the first spent.
    const maxUsd = 0.004 + compareWorstUsd(models) - 0.0001;
    const r = await runBenchmark(config({ models, maxUsd }), { compare, judgeClient: noJudge });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(r.siteRuns.map((s) => s.site)).toEqual(["gov.uk"]);
    expect(r.auditUsd).toBeCloseTo(0.004);
    expect(r.stoppedForBudget).toBe("the comparison of python.org (repeat 1)");
  });

  it("stops judging when the judge client reports its run budget used up", async () => {
    const judgeClient = vi.fn(() => ({
      forRoom: () => ({ json: async () => ({ ok: false, reason: "budget_exceeded", detail: "d" }) as LlmResult<never> }),
      summary: () => ({ totalUsd: 0.01 }) as ReturnType<ReturnType<typeof createLlmClient>["summary"]>,
    }));
    const r = await runBenchmark(config({ judges: ["deepseek-flash"], maxUsd: 100 }), { compare: async (_s, ms) => compareOf(ms), judgeClient });
    expect(r.siteRuns).toHaveLength(1);
    expect(r.stoppedForBudget).toBe("judging gov.uk (repeat 1) with deepseek-flash");
    expect(r.judgeUsd["deepseek-flash"]).toBeCloseTo(0.01);
    expect(r.judgeFailures.every((f) => f.reason === "budget_exceeded")).toBe(true);
  });

  it("records a refused comparison and carries on", async () => {
    const refused: CompareStreamEvent[] = [{ type: "error", t: 0, code: "quota_exceeded", message: "used up", fatal: true }];
    const r = await runBenchmark(config(), { compare: async () => refused, judgeClient: noJudge });
    expect(r.siteRuns.map((s) => s.error)).toEqual(["quota_exceeded: used up", "quota_exceeded: used up"]);
  });
});

describe("judging through the provider layer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.DEEPSEEK_API_KEY;
  });

  it("sends blind judge prompts through createLlmClient and bills the judge separately", async () => {
    process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
    const bodies: { model: string; messages: { content: string }[] }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        const labels = [...body.messages.at(-1).content.matchAll(/<candidate label="([A-Z])">/g)].map((m: RegExpMatchArray) => m[1]);
        const scores = labels.map((label: string, i: number) => ({ label, accuracy: 5 - i, specificity: 4, plainLanguage: 4, prioritisation: 4, note: "ok" }));
        const usage = { prompt_tokens: 2000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 2000, completion_tokens: 400 };
        return new Response(JSON.stringify({ model: "deepseek-v4-pro", choices: [{ message: { content: JSON.stringify({ scores }) }, finish_reason: "stop" }], usage }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const cfg = config({ sites: ["gov.uk"], judges: ["deepseek-v4-pro"], maxUsd: 50 });
    const r = await runBenchmark(cfg, {
      compare: async (_s, ms) => compareOf(ms),
      judgeClient: (m, budgetUsd) => createLlmClient({ profile: { rooms: m, judge: m }, budgetUsd, now: () => new Date("2026-11-28T12:00:00Z") }),
    });
    const items = buildJudgeItems({ "deepseek-flash": fixtureRun("deepseek-flash", "clean"), "claude-sonnet-5-5": fixtureRun("claude-sonnet-5-5", "clean") }, "1:gov.uk:1");
    expect(bodies).toHaveLength(items.length);
    expect(bodies.every((b) => b.model === "deepseek-v4-pro")).toBe(true);
    for (const b of bodies) expect(JSON.stringify(b.messages)).not.toMatch(/claude-sonnet|deepseek-flash/);
    expect(r.verdicts).toHaveLength(items.length);
    expect(r.judgeFailures).toEqual([]);
    // Off-peak v4-pro: 2,000 input at $0.66 and 400 output at $1.98 per 1M, per item.
    expect(r.judgeUsd["deepseek-v4-pro"]).toBeCloseTo(items.length * (2000 * 0.66 + 400 * 1.98) / 1e6);
    expect(r.auditUsd).toBeCloseTo(0.008);

    const s = summariseBenchmark(r);
    expect(s.spend.totalUsd).toBeCloseTo(r.auditUsd + r.judgeUsd["deepseek-v4-pro"]!);
    expect(s.models.map((m) => m.quality)).toEqual([expect.any(Number), expect.any(Number)]);
    const md = markdownReport(s);
    expect(md).toContain("| Model | Quality (0-100) | deepseek-v4-pro |");
    expect(md).toContain("### gov.uk (repeat 1)");
    expect(md).toContain("## Recommendation");
  });
});

describe("recommend", () => {
  const row = (model: ModelId, quality: number | null, costPerAudit: number, aiRoomRate = 1) => ({ model, quality, costPerAudit, aiRoomRate }) as ModelRow;

  it("picks the cheapest model within the margin of the best eligible quality", () => {
    const rows = [row("claude-opus-5-5", 82, 0.4), row("claude-sonnet-5-5", 79, 0.2), row("deepseek-flash", 70, 0.01), row("deepseek-v4-pro", 90, 0.05, 0.5)];
    // v4-pro scores best but its answer was used in only half the rooms, so it is not eligible.
    expect(recommend(rows, 5).model).toBe("claude-sonnet-5-5");
    expect(recommend(rows, 15).model).toBe("deepseek-flash");
    expect(recommend(rows, 0).model).toBe("claude-opus-5-5");
    expect(recommend([row("deepseek-flash", null, 0.01)], 5).model).toBeNull();
  });
});

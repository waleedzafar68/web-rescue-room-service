import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompareStreamEvent, LlmResult } from "../contracts";
import { createLlmClient } from "../llm";
import { CONFIG_IDS, CONFIGS, MAX_COMPARE_ENTRIES, modelConfig, runEstimateUsd, worstCallUsd, type ModelConfig } from "../models";
import { scoreAnswerKey, parseAnswerKey } from "./answerKey";
import { fixtureRun } from "./fixtures";
import { buildJudgeItems } from "./judge";
import { consoleSummary, markdownReport, planText, recommend, summariseBenchmark, type EntryRow } from "./report";
import { compareWorstUsd, DEFAULT_CONFIG_IDS, DEFAULT_SITES, estimate, judgeCallWorstUsd, JUDGE_INPUT_TOKENS, runBenchmark, type BenchConfig, type BenchDeps } from "./run";

const byId = (id: string) => CONFIGS.find((c) => c.id === id)!;
const config = (over: Partial<BenchConfig> = {}): BenchConfig => ({
  base: "http://localhost:3000",
  sites: ["gov.uk", "python.org"],
  entries: [byId("deepseek"), byId("competition")],
  repeats: 1,
  judges: [],
  maxUsd: Infinity,
  seed: 1,
  withinPoints: 5,
  ...over,
});
// Each entry's run is the clean fixture of its rooms model, tagged with the entry id; each reports $0.004.
const compareOf = (entries: readonly ModelConfig[]) => entries.flatMap((e) => fixtureRun(e.profile.rooms, "clean", undefined, "", e.id));
const noJudge: BenchDeps["judgeClient"] = () => {
  throw new Error("no judge expected");
};

describe("estimate (dry run)", () => {
  it("prices the six configs from the price table, per config and in total", () => {
    const e = estimate({ sites: DEFAULT_SITES, entries: [...CONFIGS], repeats: 2, judges: ["claude-opus-5-5", "deepseek-v4-pro"] });
    const perCompare = CONFIGS.reduce((n, c) => n + runEstimateUsd(c.profile), 0);
    expect(e.compares).toBe(12);
    expect(e.audits).toBe(72);
    expect(e.perCompareUsd).toBeCloseTo(perCompare);
    // all-opus, opus-sonnet, competition (Haiku rooms: 16 x (4,000 x $0.10 + 3,000 x $0.50) per 1M,
    // no fallback attempt; Sonnet judge: 3 attempts and one fallback), deepseek, deepseek-opus.
    expect(e.byEntry["competition"].perAuditUsd).toBeCloseTo(0.0304 + 0.204 + 0.17, 6);
    expect(e.perCompareUsd).toBeCloseTo(2.079 + 1.471 + 0.4044 + 0.15156 + 0.6164 + 2.317, 4);
    expect(e.byEntry["all-opus"]).toEqual({ perAuditUsd: expect.closeTo(2.079, 6), totalUsd: expect.closeTo(12 * 2.079, 6) });
    expect(e.auditsUsd).toBeCloseTo(12 * perCompare);
    expect(e.judgeCalls).toEqual({ "claude-opus-5-5": 288, "deepseek-v4-pro": 288 }); // 12 compares x 12 items x 2 attempts
    // Opus judge call: 18,000 input tokens at $4 and 6,000 output at $20 per 1M. The judge client
    // asks for no refusal fallback, so no fallback attempt is counted (an audit's Opus call has one).
    expect(judgeCallWorstUsd("claude-opus-5-5")).toBeCloseTo(0.072 + 0.12);
    expect(worstCallUsd("claude-opus-5-5", JUDGE_INPUT_TOKENS, 6_000)).toBeCloseTo(0.072 + 0.12 + 0.09 + 0.15);
    expect(judgeCallWorstUsd("claude-haiku-5-5")).toBeCloseTo(0.0018 + 0.003);
    expect(e.judgeUsd["deepseek-v4-pro"]).toBeCloseTo(288 * worstCallUsd("deepseek-v4-pro", JUDGE_INPUT_TOKENS, 8_192));
    expect(e.totalUsd).toBeCloseTo(e.auditsUsd + 288 * 0.192 + e.judgeUsd["deepseek-v4-pro"]!);
  });

  it("prints the matrix, the worst case per config and the quotas the app needs", () => {
    const text = planText(config({ judges: ["claude-opus-5-5"] }));
    expect(text).toContain("2 comparisons");
    expect(text).toMatch(/competition\s+claude-sonnet-5-5\s+claude-haiku-5-5\s+\$0\.4044\s+\$0\.8088/);
    expect(text).toContain("audits per user per day >= 4");
    expect(text).toContain("compare_max_models (comparison size) >= 2");
    expect(text).toContain("ANTHROPIC_API_KEY");
    expect(text).toContain("set --max-usd");
    expect(planText(config({ maxUsd: 0.01 }))).toContain("a real run would refuse to start");
  });
});

describe("runBenchmark budget", () => {
  it("stops before a comparison whose worst case would pass the ceiling", async () => {
    const entries = [byId("deepseek")];
    const compare = vi.fn(async (_site: string, es: readonly ModelConfig[]) => compareOf(es)); // each reports $0.004 spent
    // Room for one comparison's worst case but not for a second on top of what the first spent.
    const maxUsd = 0.004 + compareWorstUsd(entries) - 0.0001;
    const r = await runBenchmark(config({ entries, maxUsd }), { compare, judgeClient: noJudge });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(r.siteRuns.map((s) => s.site)).toEqual(["gov.uk"]);
    expect(r.auditUsd).toBeCloseTo(0.004);
    expect(r.stoppedForBudget).toBe("the comparison of python.org (repeat 1)");
    expect(compare.mock.calls[0][1].map((e) => e.id)).toEqual(["deepseek"]);
  });

  it("runs --models entries as one model for both roles, keyed by model id", async () => {
    const entries = [modelConfig("claude-haiku-5-5"), modelConfig("deepseek-flash")];
    expect(entries[0]).toEqual({ id: "claude-haiku-5-5", label: "Claude Haiku 5.5", profile: { rooms: "claude-haiku-5-5", judge: "claude-haiku-5-5" } });
    const r = await runBenchmark(config({ entries, sites: ["gov.uk"] }), { compare: async (_s, es) => compareOf(es), judgeClient: noJudge });
    expect(summariseBenchmark(r).entries.map((e) => [e.entry, e.audits])).toEqual([
      ["claude-haiku-5-5", 1],
      ["deepseek-flash", 1],
    ]);
  });

  it("stops judging when the judge client reports its run budget used up", async () => {
    const judgeClient = vi.fn(() => ({
      forRoom: () => ({ json: async () => ({ ok: false, reason: "budget_exceeded", detail: "d" }) as LlmResult<never> }),
      summary: () => ({ totalUsd: 0.01 }) as ReturnType<ReturnType<typeof createLlmClient>["summary"]>,
    }));
    const r = await runBenchmark(config({ judges: ["deepseek-flash"], maxUsd: 100 }), { compare: async (_s, es) => compareOf(es), judgeClient });
    expect(r.siteRuns).toHaveLength(1);
    expect(r.stoppedForBudget).toBe("judging gov.uk (repeat 1) with deepseek-flash");
    expect(r.judgeUsd["deepseek-flash"]).toBeCloseTo(0.01);
    expect(r.judgeFailures.every((f) => f.reason === "budget_exceeded")).toBe(true);
  });

  it("records a refused comparison and carries on", async () => {
    const refused: CompareStreamEvent[] = [{ type: "error", t: 0, code: "quota_exceeded", message: "used up", fatal: true }];
    const r = await runBenchmark(config(), { compare: async () => refused, judgeClient: noJudge });
    expect(r.siteRuns.map((s) => s.error)).toEqual(["quota_exceeded: used up", "quota_exceeded: used up"]);
    expect(r.auditUsd).toBe(0);
  });

  it("counts a broken comparison's unreported spend at its worst case", async () => {
    const [deepseek, competition] = [byId("deepseek"), byId("competition")];
    // The stream broke after deepseek's usage event: competition's spend is unknown.
    const broken = [...compareOf([deepseek]), { type: "error", t: 0, code: "internal", message: "broke", fatal: true } as CompareStreamEvent];
    const partial = await runBenchmark(config({ sites: ["gov.uk"] }), { compare: async () => broken, judgeClient: noJudge });
    expect(partial.auditUsd).toBeCloseTo(0.004 + runEstimateUsd(competition.profile), 9);
    // A stream that failed outright counts every entry at its worst case.
    const failed = await runBenchmark(config({ sites: ["gov.uk"] }), { compare: async () => Promise.reject(new Error("socket hang up")), judgeClient: noJudge });
    expect(failed.auditUsd).toBeCloseTo(compareWorstUsd([deepseek, competition]), 9);
    expect(failed.siteRuns[0].error).toBe("socket hang up");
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
      compare: async (_s, es) => compareOf(es),
      judgeClient: (m, budgetUsd) => createLlmClient({ profile: { rooms: m, judge: m }, budgetUsd, now: () => new Date("2026-11-28T12:00:00Z") }),
    });
    const items = buildJudgeItems({ deepseek: fixtureRun("deepseek-flash", "clean", undefined, "", "deepseek"), competition: fixtureRun("claude-haiku-5-5", "clean", undefined, "", "competition") }, "1:gov.uk:1");
    expect(bodies).toHaveLength(items.length);
    expect(bodies.every((b) => b.model === "deepseek-v4-pro")).toBe(true);
    for (const b of bodies) expect(JSON.stringify(b.messages)).not.toMatch(/claude-haiku|deepseek-flash|competition|"deepseek"/);
    expect(r.verdicts).toHaveLength(items.length);
    expect(r.judgeFailures).toEqual([]);
    // Off-peak v4-pro: 2,000 input at $0.66 and 400 output at $1.98 per 1M, per item.
    expect(r.judgeUsd["deepseek-v4-pro"]).toBeCloseTo(items.length * (2000 * 0.66 + 400 * 1.98) / 1e6);
    expect(r.auditUsd).toBeCloseTo(0.008);

    const s = summariseBenchmark(r);
    expect(s.spend.totalUsd).toBeCloseTo(r.auditUsd + r.judgeUsd["deepseek-v4-pro"]!);
    expect(s.entries.map((m) => [m.entry, m.label])).toEqual([
      ["deepseek", "DeepSeek"],
      ["competition", "Sonnet + Haiku (competition mix)"],
    ]);
    expect(s.entries.map((m) => m.quality)).toEqual([expect.any(Number), expect.any(Number)]);
    expect(s.entries.map((m) => m.totalUsd)).toEqual([expect.closeTo(0.004, 9), expect.closeTo(0.004, 9)]);
    expect(Object.keys(s.nowOverlap)).toEqual(["deepseek vs competition"]);
    const md = markdownReport(s);
    expect(md).toContain("| Configuration | Judge | Rooms | Quality (0-100) | deepseek-v4-pro | Total cost |");
    expect(md).toContain("| competition (Sonnet + Haiku (competition mix)) | claude-sonnet-5-5 | claude-haiku-5-5 |");
    expect(md).toContain("## Cost per site");
    expect(md).toContain("| gov.uk | $0.0040 | $0.0040 |");
    expect(md).toContain("### gov.uk (repeat 1)");
    expect(md).toContain("## Recommendation");
    expect(consoleSummary(s)).toMatch(/^deepseek: total \$0\.0040 \(gov\.uk \$0\.0040\), 0\.0 s per audit, 0 degraded and 0 timed-out rooms, chair plans \d+%, critic rulings [\d.-]+ per audit, quality \d/m);
    expect(consoleSummary(s)).toContain("Agreement (NOW overlap): deepseek vs competition 1.00");
  });
});

describe("recommend", () => {
  const row = (entry: string, quality: number | null, costPerAudit: number, aiRoomRate = 1, chairPlanRate = 1) =>
    ({ entry, label: entry, quality, costPerAudit, aiRoomRate, chairPlanRate }) as EntryRow;

  it("picks the cheapest config within the margin of the best eligible quality", () => {
    const rows = [row("all-opus", 82, 0.4), row("competition", 79, 0.2), row("deepseek", 70, 0.01), row("deepseek-opus", 90, 0.05, 0.5)];
    // deepseek-opus scores best but its answer was used in only half the rooms, so it is not eligible.
    expect(recommend(rows, 5).entry).toBe("competition");
    expect(recommend(rows, 15).entry).toBe("deepseek");
    expect(recommend(rows, 0).entry).toBe("all-opus");
    expect(recommend([row("deepseek", null, 0.01)], 5).entry).toBeNull();
    // A config whose chair fell back to code (its judge never ran) is not eligible either.
    expect(recommend([row("all-opus", 82, 0.4), row("competition", 81, 0.2, 1, 0)], 5).entry).toBe("all-opus");
  });

  it("names the failed condition of each rejected config", () => {
    const rows = [{ ...row("all-opus", 82, 0.4), askedRoomUseRate: 1 }, { ...row("deepseek", 80, 0.01), askedRoomUseRate: 0.5 }] as EntryRow[];
    const r = recommend(rows, 5, true);
    expect(r.entry).toBe("all-opus");
    expect(r.reason).toMatch(/Not eligible: deepseek, its answer was used in 50% of the rooms that asked the model \(needs 90%\)\./);
  });
});

describe("round 1 benchmark additions", () => {
  it("fits every config in one comparison, and defaults to the five baseline configs", () => {
    expect(CONFIG_IDS.length).toBeLessThanOrEqual(MAX_COMPARE_ENTRIES);
    expect(DEFAULT_CONFIG_IDS).toEqual(["all-opus", "opus-sonnet", "competition", "deepseek", "deepseek-opus"]);
  });

  it("replays saved comparisons: no audit spend or ceiling, earlier verdicts kept, rubric 2 beside rubric 1", async () => {
    const prior = { site: "gov.uk", repeat: 1, item: "plan", judge: "claude-opus-5-5" as const, candidates: [{ entry: "deepseek", overall: 50, scores: { accuracy: 3, specificity: 3, plainLanguage: 3, prioritisation: 3 }, note: "" }] };
    const compare = vi.fn(async (_s: string, es: readonly ModelConfig[], repeat: number) => (repeat === 1 ? compareOf(es) : []));
    const judge = (m: string) => ({
      forRoom: () => ({
        json: async (req: { task: string }) => {
          const labels = [...req.task.matchAll(/<candidate label="([A-Z])">/g)].map((x) => x[1]);
          return { ok: true as const, data: { scores: labels.map((label) => ({ label, accuracy: 4, specificity: 4, plainLanguage: 4, prioritisation: 4, honesty: 2, note: m })) } } as LlmResult<never>;
        },
      }),
      summary: () => ({ totalUsd: 0.01 }) as ReturnType<ReturnType<BenchDeps["judgeClient"]>["summary"]>,
    });
    const r = await runBenchmark(config({ sites: ["gov.uk"], judges: ["deepseek-v4-pro"], rubrics: [1, 2], replay: true, maxUsd: 1 }), { compare, judgeClient: judge as unknown as BenchDeps["judgeClient"], priorVerdicts: [prior] });
    expect(compare.mock.calls[0][2]).toBe(1);
    expect(r.auditUsd).toBe(0);
    expect(r.verdicts[0]).toBe(prior);
    expect(r.verdicts.filter((v) => v.rubric === 2).length).toBe(r.verdicts.filter((v) => v.judge === "deepseek-v4-pro" && !v.rubric).length);
    expect(estimate({ sites: ["a"], entries: [byId("all-opus")], repeats: 1, judges: [], replay: true }).totalUsd).toBe(0);
    const s = summariseBenchmark(r);
    expect(s.judges).toEqual(["deepseek-v4-pro", "claude-opus-5-5"]);
    expect(s.entries.find((e) => e.entry === "deepseek")!.qualityV2).toBeCloseTo(65); // mean of 4, 4, 4, 4 and honesty 2 is 3.6, so 65 of 100
    expect(markdownReport(s)).toContain("## Round metrics");
    expect(s.recommendationV2.rule).toMatch(/rooms that asked the model/);
  });

  it("counts a code quote as code-written when another config's room fell back to code, and a zero change as within noise", async () => {
    const codeQuote = "Est savings of 300 ms";
    const withQuote = (entries: readonly ModelConfig[]) =>
      compareOf(entries).map((e) =>
        e.type === "room_finished" && e.result.room === "speed"
          ? { ...e, result: { ...e.result, usedLlm: e.entry === "deepseek", findings: e.result.findings.map((f) => ({ ...f, evidence: [codeQuote] })) } }
          : e,
      );
    const cand = (entry: string, overall: number) => ({ entry, overall, scores: { accuracy: 3, specificity: 3, plainLanguage: 3, prioritisation: 3 }, note: "" });
    const priors = ["plan", "room:content"].map((item) => ({ site: "gov.uk", repeat: 1, item, judge: "claude-opus-5-5" as const, candidates: [cand("deepseek", 50), cand("competition", 60)] }));
    const r = await runBenchmark(config({ sites: ["gov.uk"], judges: [], replay: true, maxUsd: 1 }), { compare: async (_s, es) => withQuote(es), judgeClient: noJudge, priorVerdicts: priors });
    const s = summariseBenchmark(r, { before: { label: "same", verdicts: r.verdicts } });
    expect(s.entries.find((e) => e.entry === "deepseek")!.unverbatimQuotesModel).toBe(0);
    expect(s.delta!.byEntry["deepseek"]).toMatchObject({ mean: 0, se: 0 });
    expect(markdownReport(s)).toMatch(/\| deepseek \| \+0\.0 ± 0\.0 \| 2 \| yes \|/);
  });

  it("scores a room against a made-up answer key: recall, honesty and what to verify by hand", () => {
    const key = parseAnswerKey({
      site: "www.example.org",
      room: "content",
      rows: [
        { id: "R1", expect: "finding", present: true, findingIds: ["content.thin"] },
        { id: "R2", expect: "finding", present: true, match: ["opening hours"] },
        { id: "R3", expect: "finding", present: true, match: ["never shown"], absentWhenNoFact: "psi.audit_gone" },
        { id: "D1", expect: "disclosure", present: null, match: ["keyboard"] },
      ],
    });
    const ev = fixtureRun("deepseek-flash", "clean", undefined, "", "deepseek");
    const score = scoreAnswerKey(key, "https://example.org/", "deepseek", ev)!;
    expect(score.recall).toEqual({ hit: 1, of: 3, missed: ["R2", "R3"] }); // no psi status fact: R3 stays in recall
    expect(score.honesty).toEqual({ hit: 0, of: 1, missed: ["D1"] });
    expect(score.verifyLive).toEqual([]);
    expect(scoreAnswerKey(key, "https://other.example/", "deepseek", ev)).toBeNull();
    expect(() => parseAnswerKey({ site: "x", room: "content", rows: [{ id: "R", expect: "finding", present: true, match: ["("] }] })).toThrow();
  });

  it("counts only issue findings toward answer-key recall, not advisories or strengths", () => {
    const key = parseAnswerKey({
      site: "example.org",
      room: "content",
      rows: [
        { id: "R1", expect: "finding", present: true, match: ["carousel"] },
        { id: "R2", expect: "finding", present: true, match: ["keyboard"] },
      ],
    });
    const ev = fixtureRun("deepseek-flash", "clean", undefined, "", "deepseek").map((e) => {
      if (e.type !== "room_finished" || e.result.room !== "content") return e;
      const base = e.result.findings[0];
      const extra = [
        { ...base, id: "content.coverage", kind: "advisory" as const, title: "Not tested here: keyboard use and carousels" },
        { ...base, id: "content.good", kind: "strength" as const, title: "The carousel has clear captions" },
      ];
      return { ...e, result: { ...e.result, findings: [...e.result.findings, ...extra] } };
    });
    expect(scoreAnswerKey(key, "https://example.org/", "deepseek", ev)!.recall).toEqual({ hit: 0, of: 2, missed: ["R1", "R2"] });
    // Issues no row matches, and rows the key marks absent that an issue matches, go to verify by hand.
    const absent = parseAnswerKey({ site: "example.org", room: "content", rows: [{ id: "A1", expect: "finding", present: false, findingIds: ["content.thin"] }] });
    expect(scoreAnswerKey(absent, "https://example.org/", "deepseek", ev)!.verifyLive).toEqual(["A1 (key says absent)"]);
    expect(scoreAnswerKey({ ...absent, rows: [{ ...absent.rows[0], findingIds: ["content.other"] }] }, "https://example.org/", "deepseek", ev)!.verifyLive).toEqual(["content.thin"]);
  });

  it("asks the judge's provider for no refusal fallback", async () => {
    const sent: Record<string, unknown>[] = [];
    const anthropic = {
      beta: {
        messages: {
          create: async (body: Record<string, unknown>) => {
            sent.push(body);
            return { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: '{"ok":true}' }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
          },
        },
      },
    };
    const { z } = await import("zod");
    const client = (serverFallback?: boolean) => createLlmClient({ profile: { rooms: "claude-opus-5-5", judge: "claude-opus-5-5" }, budgetUsd: 5, anthropic: anthropic as never, ...(serverFallback === undefined ? {} : { serverFallback }) });
    await client(false).forRoom("judge:plan").json({ system: "s", task: "t", schema: z.object({ ok: z.boolean() }), tier: "main" });
    await client().forRoom("plan").json({ system: "s", task: "t", schema: z.object({ ok: z.boolean() }), tier: "main" });
    expect("fallbacks" in sent[0]).toBe(false);
    expect(sent[1].fallbacks).toBe("default");
  });
});

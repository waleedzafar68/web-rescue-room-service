import { describe, expect, it } from "vitest";
import { fixtureRun } from "./fixtures";
import { jaccard, nowOverlap, percentile, runMetrics, splitByModel, summarise } from "./metrics";

describe("runMetrics", () => {
  const messy = runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "messy"));
  const clean = runMetrics("claude-sonnet-5-5", fixtureRun("claude-sonnet-5-5", "clean"));

  it("flags fact ids that are not in the run's facts, in findings and rulings", () => {
    expect(messy.badFactIds).toEqual(["content.thin: content.invented_fact", "conflict.1: psi.made_up"]);
    expect(clean.badFactIds).toEqual([]);
  });

  it("flags quotes that are not verbatim in any fact, only in rooms that used the model", () => {
    // "We invented this" sits in the speed room, which fell back to code after the refusal.
    expect(messy.unverbatimQuotes).toEqual(["content.thin: Our award-winning team since 1990"]);
    expect(clean.unverbatimQuotes).toEqual([]); // whitespace differences still count as verbatim
  });

  it("counts logical calls, first-try validity, the retry, the refusal and the timeout", () => {
    // content (invalid then ok), speed (refused), access (timeout), critic (ok), chair (schema rejected then ok)
    expect(messy).toMatchObject({ calls: 5, answeredCalls: 3, firstTryValid: 2, retried: 1 });
    expect(messy.outcomes).toEqual({ invalid_output: 1, ok: 3, refused: 1, timeout: 1, schema_rejected: 1 });
    expect(clean).toMatchObject({ calls: 4, answeredCalls: 4, firstTryValid: 4, retried: 0 });
  });

  it("reads rooms, latency, tokens, cost, rulings and the plan", () => {
    expect(messy).toMatchObject({ rooms: 2, roomsAi: 1, completed: true, conflicts: 1, rulings: 1, criticRulings: 1, planByChair: true });
    expect(messy.latencyMs.rooms).toEqual([3000, 2000, 500, 60000]);
    expect(messy.latencyMs.judge).toEqual([8000, 100, 9000]);
    expect(messy.inputTokens).toBe(7000);
    expect(messy.outputTokens).toBe(1400);
    expect(messy.costUsd).toBeCloseTo(0.007);
    expect(messy.nowIds).toEqual(["content.thin", "speed.hero"]);
  });

  it("marks a run without done as incomplete", () => {
    const events = fixtureRun("deepseek-flash", "clean").filter((e) => e.type !== "done");
    expect(runMetrics("deepseek-flash", events).completed).toBe(false);
  });
});

describe("summaries", () => {
  it("splits an interleaved compare stream by model", () => {
    const a = fixtureRun("deepseek-flash", "clean");
    const b = fixtureRun("claude-opus-5-5", "clean");
    const mixed = a.flatMap((e, i) => [e, b[i]]);
    const by = splitByModel([{ type: "error", t: 0, code: "quota_exceeded", message: "m", fatal: true }, ...mixed]);
    expect(Object.keys(by)).toEqual(["deepseek-flash", "claude-opus-5-5"]);
    expect(by["deepseek-flash"]).toEqual(a);
  });

  it("aggregates rates and nearest-rank percentiles per model", () => {
    const s = summarise("deepseek-flash", [runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "messy")), runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "clean"))]);
    expect(s).toMatchObject({ audits: 2, completed: 2, refusals: 1, timeouts: 1, invalidOutputs: 1, schemaRejected: 1, badFactIds: 2, unverbatimQuotes: 1 });
    expect(s.aiRoomRate).toBeCloseTo(3 / 4);
    expect(s.firstTryValidRate).toBeCloseTo(6 / 7);
    expect(s.retryRate).toBeCloseTo(1 / 7);
    expect(s.latency.rooms).toEqual({ p50: 1500, p95: 60000 });
    expect(s.costPerAudit).toBeCloseTo((0.007 + 0.004) / 2);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([], 95)).toBeNull();
  });

  it("computes Jaccard overlap of NOW items between models", () => {
    expect(jaccard(["a", "b"], ["a", "c"])).toBeCloseTo(1 / 3);
    expect(jaccard([], [])).toBeNull();
    const site = {
      "deepseek-flash": runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "clean", ["x", "y"])),
      "claude-opus-5-5": runMetrics("claude-opus-5-5", fixtureRun("claude-opus-5-5", "clean", ["x", "z"])),
    };
    expect(nowOverlap([site, site])).toEqual({ "deepseek-flash vs claude-opus-5-5": 1 / 3 });
  });
});

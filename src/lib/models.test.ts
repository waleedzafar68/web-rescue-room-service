import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareEstimateByModel,
  CONFIG_IDS,
  configProfile,
  CONFIGS,
  costUsd,
  defaultProfile,
  estimateByModel,
  isConfigId,
  isPeak,
  MODEL_IDS,
  MODELS,
  parseProfile,
  runEstimateUsd,
  worstCallUsd,
  type Usage,
} from "./models";

const M = 1_000_000;
const usage = (u: Partial<Usage>): Usage => ({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, ...u });

// 2026-11-28 is a Saturday, 2026-11-30 a Monday.
const SATURDAY_NOON = new Date("2026-11-28T12:00:00Z");
const MONDAY = (hhmm: string) => new Date(`2026-11-30T${hhmm}:00Z`);

describe("isPeak", () => {
  it("is 01:00-04:00 and 06:00-10:00 UTC on weekdays, start inclusive, end exclusive", () => {
    expect(isPeak(MONDAY("00:59"))).toBe(false);
    expect(isPeak(MONDAY("01:00"))).toBe(true);
    expect(isPeak(MONDAY("03:59"))).toBe(true);
    expect(isPeak(MONDAY("04:00"))).toBe(false);
    expect(isPeak(MONDAY("05:30"))).toBe(false);
    expect(isPeak(MONDAY("06:00"))).toBe(true);
    expect(isPeak(MONDAY("09:59"))).toBe(true);
    expect(isPeak(MONDAY("10:00"))).toBe(false);
    expect(isPeak(new Date("2026-11-28T02:00:00Z"))).toBe(false); // Saturday
    expect(isPeak(new Date("2026-11-29T07:00:00Z"))).toBe(false); // Sunday
  });
});

describe("costUsd", () => {
  it("prices DeepSeek off-peak and peak, cache hits apart from misses", () => {
    const u = usage({ inputTokens: M, cacheReadTokens: M, outputTokens: M });
    expect(costUsd("deepseek-flash", u, SATURDAY_NOON)).toBeCloseTo(0.15 + 0.003 + 0.6, 9);
    expect(costUsd("deepseek-flash", u, MONDAY("02:00"))).toBeCloseTo(0.3 + 0.006 + 1.2, 9);
    expect(costUsd("deepseek-flash", u, MONDAY("05:00"))).toBeCloseTo(0.753, 9);
    expect(costUsd("deepseek-v4-pro", usage({ cacheReadTokens: 2 * M }), MONDAY("07:00"))).toBeCloseTo(0.088, 9);
    expect(costUsd("deepseek-v4-pro", usage({ cacheReadTokens: 2 * M }), SATURDAY_NOON)).toBeCloseTo(0.044, 9);
    expect(costUsd("deepseek-v4-pro", usage({ inputTokens: M, outputTokens: M }), MONDAY("08:00"))).toBeCloseTo(1.32 + 3.96, 9);
  });
  it("prices Claude the same at any hour, with cache reads and writes", () => {
    const u = usage({ inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 3000, outputTokens: 4000 });
    const expected = (1000 * 2 + 2000 * 0.1 + 3000 * 2.5 + 4000 * 10) / M;
    expect(costUsd("claude-sonnet-5-5", u, SATURDAY_NOON)).toBeCloseTo(expected, 12);
    expect(costUsd("claude-sonnet-5-5", u, MONDAY("02:00"))).toBeCloseTo(expected, 12);
    expect(costUsd("claude-opus-5-5", usage({ inputTokens: M, cacheReadTokens: M, outputTokens: M }), SATURDAY_NOON)).toBeCloseTo(4 + 0.2 + 20, 9);
    // Haiku 5.5, prompts up to 100K tokens: $0.10 in, $0.01 cache read, $0.125 cache write, $0.50 out.
    expect(costUsd("claude-haiku-5-5", usage({ inputTokens: 50_000, cacheReadTokens: 50_000, outputTokens: M }), MONDAY("02:00"))).toBeCloseTo(0.005 + 0.0005 + 0.5, 9);
    // Over 100K input tokens (cached included) every token bills at $0.50 / $0.05 / $0.625 / $2.50.
    expect(costUsd("claude-haiku-5-5", usage({ inputTokens: 60_000, cacheReadTokens: 50_000, outputTokens: M }), MONDAY("02:00"))).toBeCloseTo(0.03 + 0.0025 + 2.5, 9);
    expect(costUsd("claude-haiku-5-5", usage({ inputTokens: M, cacheReadTokens: M, cacheWriteTokens: M, outputTokens: M }), MONDAY("02:00"))).toBeCloseTo(0.5 + 0.05 + 0.625 + 2.5, 9);
  });
  it("bills a refusal fallback at the model that answered, and an unknown model at the dearest rate", () => {
    const u = usage({ inputTokens: 1000, outputTokens: 1000 });
    expect(costUsd("claude-opus-5", u, SATURDAY_NOON)).toBeCloseTo((1000 * 5 + 1000 * 25) / M, 12);
    expect(costUsd("claude-sonnet-5", u, SATURDAY_NOON)).toBeCloseTo((1000 * 2 + 1000 * 10) / M, 12);
    expect(costUsd("claude-something-new", u, SATURDAY_NOON)).toBeCloseTo((1000 * 5 + 1000 * 25) / M, 12);
  });
});

describe("worst cases", () => {
  it("prices a call's worst case at peak with every output token used", () => {
    expect(worstCallUsd("deepseek-flash", 1000, 1000)).toBeCloseTo((1000 * 0.3 + 1000 * 1.2) / M, 12);
    // Claude: the declined attempt plus a refusal fallback at the dearest fallback price ($5 / $25).
    expect(worstCallUsd("claude-opus-5-5", 1000, 1000)).toBeCloseTo((1000 * 4 + 1000 * 20 + 1000 * 5 + 1000 * 25) / M, 12);
    expect(worstCallUsd("claude-sonnet-5-5", 1000, 1000)).toBeCloseTo((1000 * 2 + 1000 * 10 + 1000 * 5 + 1000 * 25) / M, 12);
    // Haiku has no server-side refusal fallback, so no second attempt is counted.
    expect(MODELS["claude-haiku-5-5"].serverFallback).toBe(false);
    expect(worstCallUsd("claude-haiku-5-5", 1000, 1000)).toBeCloseTo((1000 * 0.1 + 1000 * 0.5) / M, 12);
    expect(worstCallUsd("claude-haiku-5-5", 120_000, 1000)).toBeCloseTo((120_000 * 0.5 + 1000 * 2.5) / M, 12);
  });
  it("reserves 16 room calls and 3 judge calls per run, plus a refusal fallback per call in flight", () => {
    // flash rooms: 16 x (4000 x 0.30 + 1000 x 1.20); sonnet judge: 3 x (4000 x 2 + 6000 x 10) plus
    // one fallback (4000 x 5 + 6000 x 25), since the critic and the chair run one at a time.
    expect(runEstimateUsd({ rooms: "deepseek-flash", judge: "claude-sonnet-5-5" })).toBeCloseTo(0.0384 + 0.204 + 0.17, 9);
    // opus rooms: 16 x (4000 x 4 + 3000 x 20) plus three fallbacks in flight (3 x (4000 x 5 + 3000 x 25)).
    expect(runEstimateUsd({ rooms: "claude-opus-5-5", judge: "claude-opus-5-5" })).toBeCloseTo(1.216 + 0.285 + 0.408 + 0.17, 9);
    // Haiku has no fallback: its attempts only.
    expect(runEstimateUsd({ rooms: "claude-haiku-5-5", judge: "claude-haiku-5-5" })).toBeCloseTo(16 * 0.0019 + 3 * 0.0034, 9);
    for (const id of MODEL_IDS) expect(runEstimateUsd({ rooms: id, judge: id })).toBeGreaterThan(0);
  });
  it("gives Claude room calls headroom for thinking over the rooms' small maxTokens", () => {
    expect(MODELS["claude-sonnet-5-5"].roles.rooms.maxTokens).toBeGreaterThanOrEqual(2 * 900);
    expect(MODELS["deepseek-v4-pro"].images).toBe(false);
    expect(MODELS["deepseek-flash"].images).toBe(true);
  });
});

describe("configs", () => {
  it("names six configs with stable ids, each a valid profile", () => {
    expect(CONFIGS.map((c) => [c.id, c.label, c.profile.judge, c.profile.rooms])).toEqual([
      ["all-opus", "All Opus", "claude-opus-5-5", "claude-opus-5-5"],
      ["opus-sonnet", "Opus + Sonnet", "claude-opus-5-5", "claude-sonnet-5-5"],
      ["competition", "Sonnet + Haiku (competition mix)", "claude-sonnet-5-5", "claude-haiku-5-5"],
      ["deepseek", "DeepSeek", "deepseek-v4-pro", "deepseek-flash"],
      ["deepseek-opus", "Opus + DeepSeek", "claude-opus-5-5", "deepseek-flash"],
      ["fable-opus", "Fable + Opus", "claude-fable-5-2", "claude-opus-5-5"],
    ]);
    expect(CONFIGS.map((c) => c.id)).toEqual([...CONFIG_IDS]);
    for (const c of CONFIGS) {
      expect(parseProfile(c.profile)).toEqual(c.profile);
      expect(configProfile(c.id)).toBe(c.profile);
      expect(isConfigId(c.id)).toBe(true);
      expect(runEstimateUsd(c.profile)).toBeGreaterThan(0);
    }
    expect(isConfigId("claude-opus-5-5")).toBe(false);
    expect(isConfigId(undefined)).toBe(false);
  });

  it("sums a comparison's reservation per model over every profile", () => {
    const deepseek = configProfile("deepseek");
    const mixed = configProfile("deepseek-opus");
    const r = compareEstimateByModel([deepseek, mixed]);
    expect(Object.keys(r).sort()).toEqual(["claude-opus-5-5", "deepseek-flash", "deepseek-v4-pro"]);
    expect(r["deepseek-flash"]).toBeCloseTo(estimateByModel(deepseek)["deepseek-flash"]! + estimateByModel(mixed)["deepseek-flash"]!, 12);
    expect(Object.values(r).reduce((a, b) => a + b!, 0)).toBeCloseTo(runEstimateUsd(deepseek) + runEstimateUsd(mixed), 12);
  });
});

describe("profiles", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("defaults to flash rooms and a Sonnet judge, overridable from the environment", () => {
    expect(defaultProfile()).toEqual({ rooms: "deepseek-flash", judge: "claude-sonnet-5-5" });
    vi.stubEnv("SERVICE_DEFAULT_ROOMS_MODEL", "deepseek-v4-pro");
    vi.stubEnv("SERVICE_DEFAULT_JUDGE_MODEL", "gpt-unknown");
    expect(defaultProfile()).toEqual({ rooms: "deepseek-v4-pro", judge: "claude-sonnet-5-5" });
  });
  it("parses only known model ids", () => {
    expect(parseProfile({ rooms: "claude-opus-5-5", judge: "deepseek-flash" })).toEqual({ rooms: "claude-opus-5-5", judge: "deepseek-flash" });
    expect(parseProfile({ rooms: "claude-opus-5-5" })).toBeNull();
    expect(parseProfile("deepseek-flash")).toBeNull();
    expect(parseProfile(null)).toBeNull();
  });
});

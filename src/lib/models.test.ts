import { afterEach, describe, expect, it, vi } from "vitest";
import { costUsd, defaultProfile, isPeak, MODEL_IDS, MODELS, parseProfile, runEstimateUsd, worstCallUsd, type Usage } from "./models";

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
  });
  it("reserves 16 room calls and 3 judge calls per run", () => {
    // flash rooms: 16 x (4000 x 0.30 + 1000 x 1.20); sonnet judge: 3 x (4000 x 2 + 6000 x 10)
    expect(runEstimateUsd({ rooms: "deepseek-flash", judge: "claude-sonnet-5-5" })).toBeCloseTo(0.0384 + 0.204, 9);
    expect(runEstimateUsd({ rooms: "claude-opus-5-5", judge: "claude-opus-5-5" })).toBeCloseTo(1.216 + 0.408, 9);
    for (const id of MODEL_IDS) expect(runEstimateUsd({ rooms: id, judge: id })).toBeGreaterThan(0);
  });
  it("gives Claude room calls headroom for thinking over the rooms' small maxTokens", () => {
    expect(MODELS["claude-sonnet-5-5"].roles.rooms.maxTokens).toBeGreaterThanOrEqual(2 * 900);
    expect(MODELS["deepseek-v4-pro"].images).toBe(false);
    expect(MODELS["deepseek-flash"].images).toBe(true);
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

import { describe, expect, it } from "vitest";
import { configProfile, estimateByModel, runEstimateUsd, type ModelProfile } from "@/lib/models";
import { microsUp } from "@/lib/money";
import { aiPages, deepEstimate, deepEstimateByModel, KEY_PAGE_LIMIT, sitePlanEstimateUsd } from "./estimate";

const DEFAULT: ModelProfile = { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" };
const cents = (usd: number) => (microsUp(usd) / 1e6).toFixed(2);

describe("deep audit estimate", () => {
  it("reserves $4.06 for a default Standard deep audit, whatever the page cap", () => {
    for (const n of [10, 25, 50, 100]) {
      const e = deepEstimate(DEFAULT, "standard", n);
      expect(microsUp(e.totalUsd)).toBeGreaterThanOrEqual(4_055_000);
      expect(microsUp(e.totalUsd)).toBeLessThan(4_056_000);
      expect(e.aiPages).toBe(KEY_PAGE_LIMIT);
    }
  });

  it("caps Standard at 8 AI pages and uses every page in Full", () => {
    expect(aiPages("standard", 100)).toBe(8);
    expect(aiPages("full", 25)).toBe(25);
    expect(deepEstimate(DEFAULT, "full", 25).aiPages).toBe(25);
  });

  it("matches the plan's figures to the cent", () => {
    expect(cents(deepEstimate(configProfile("deepseek"), "standard", 25).totalUsd)).toBe("1.34");
    expect(cents(deepEstimate(configProfile("all-opus"), "full", 100).totalUsd)).toBe("208.87");
    expect(cents(deepEstimate(DEFAULT, "full", 100).totalUsd)).toBe("42.00");
    expect(runEstimateUsd(DEFAULT)).toBeCloseTo(0.4124, 4);
    expect(sitePlanEstimateUsd(DEFAULT)).toBeCloseTo(0.756, 6);
  });

  it("puts the site plan on the judge model only", () => {
    const by = deepEstimateByModel(DEFAULT, "standard", 10);
    const page = estimateByModel(DEFAULT);
    expect(by["deepseek-flash"]).toBeCloseTo(page["deepseek-flash"]! * 8, 9);
    expect(by["claude-sonnet-5-5"]).toBeCloseTo(page["claude-sonnet-5-5"]! * 8 + sitePlanEstimateUsd(DEFAULT), 9);
    expect(Object.keys(by).sort()).toEqual(["claude-sonnet-5-5", "deepseek-flash"]);
  });
});

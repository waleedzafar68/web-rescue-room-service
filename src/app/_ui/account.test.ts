import { describe, expect, it } from "vitest";
import type { ModelChoice, MyUsage } from "@/lib/admin";
import { CONFIGS, MODEL_IDS, MODELS, type ModelId } from "@/lib/models";
import { auditChoices, compareChoices, resetText, withRemaining, type Me } from "./account";

const AT = new Date("2030-05-20T18:30:00Z");
const EST: Record<ModelId, string> = { "deepseek-flash": "0.071500", "deepseek-v4-pro": "0.261000", "claude-haiku-5-5": "0.040600", "claude-sonnet-5-5": "1.267000", "claude-opus-5-5": "2.079000" };

function model(modelId: ModelId, o: Partial<ModelChoice> = {}): ModelChoice {
  return {
    modelId,
    displayName: MODELS[modelId].displayName,
    enabled: true,
    estimateUsd: EST[modelId],
    today: { usd: "0.000000", audits: 0 },
    month: { usd: "0.000000" },
    limits: { auditsPerUserDay: 5, usdPerUserDay: "1.000000", usdPerUserMonth: "10.000000" },
    refusal: null,
    ...o,
  };
}

function usage(o: Partial<MyUsage> = {}, models: Partial<Record<ModelId, Partial<ModelChoice>>> = {}): MyUsage {
  return {
    user: { id: "user_ann", groupId: "g-free", groupName: "Free", status: "active" },
    aiEnabled: true,
    compareMaxModels: 4,
    day: "2030-05-20",
    today: { usd: "0.000000", audits: 0, limitUsd: "1.000000", limitAudits: 5 },
    month: { usd: "0.000000", limitUsd: "10.000000" },
    defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: null },
    models: MODEL_IDS.map((m) => model(m, models[m])),
    recentRuns: [],
    ...o,
  };
}

const me = (u: MyUsage | null, unavailable: string | null = null): Me => ({ admin: false, usage: u && withRemaining(u), unavailable });
const spend = { reason: "user_spend" as const, message: "This could cost up to $0.81, more than is left of your $1.00 daily AI allowance." };

describe("withRemaining", () => {
  it("subtracts use from each allowance, per model never more than the user's total, never below zero", () => {
    const u = withRemaining(
      usage(
        { today: { usd: "0.450000", audits: 3, limitUsd: "1.000000", limitAudits: 5 }, month: { usd: "9.900000", limitUsd: "10.000000" } },
        { "deepseek-flash": { today: { usd: "0.150000", audits: 2 }, limits: { auditsPerUserDay: 2, usdPerUserDay: "0.200000", usdPerUserMonth: "10.000000" } } },
      ),
    );
    expect(u.remaining).toEqual({ todayUsd: "0.550000", monthUsd: "0.100000", todayAudits: 2 });
    const byId = Object.fromEntries(u.models.map((m) => [m.modelId, m.remaining]));
    expect(byId["deepseek-flash"]).toEqual({ todayUsd: "0.050000", monthUsd: "0.100000", todayAudits: 0 });
    expect(byId["claude-sonnet-5-5"]).toEqual({ todayUsd: "0.550000", monthUsd: "0.100000", todayAudits: 2 });
    expect(withRemaining(usage({ today: { usd: "1.200000", audits: 9, limitUsd: "1.000000", limitAudits: 5 } })).remaining).toMatchObject({ todayUsd: "0.000000", todayAudits: 0 });
    expect(u).not.toHaveProperty("recentRuns");
  });
});

describe("resetText", () => {
  it("names UTC midnight for daily caps, the first of next month for the monthly one, nothing otherwise", () => {
    expect(resetText("user_spend", AT)).toBe("It resets at midnight UTC, in 5 h 30 min.");
    expect(resetText("audits", new Date("2030-05-20T23:59:30Z"))).toBe("It resets at midnight UTC, in 1 min.");
    expect(resetText("user_month", AT)).toBe("It resets on 1 June at midnight UTC.");
    expect(resetText("model_disabled", AT)).toBe("");
  });
});

describe("auditChoices", () => {
  it("offers every model, none disabled, before /api/me answers or when signed out", () => {
    const c = auditChoices(null, AT);
    expect(c.options.map((o) => [o.modelId, o.disabled])).toEqual(MODEL_IDS.map((m) => [m, false]));
    expect(c).toMatchObject({ defaultDisabled: false, block: null });
  });

  it("hides models off for the group and disables one that would not fit, saying why and when it resets", () => {
    const c = auditChoices(me(usage({}, { "claude-opus-5-5": { enabled: false, refusal: { reason: "model_disabled", message: "off" } }, "claude-sonnet-5-5": { refusal: spend } })), AT);
    expect(c.options.map((o) => o.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro", "claude-haiku-5-5", "claude-sonnet-5-5"]);
    const sonnet = c.options.find((o) => o.modelId === "claude-sonnet-5-5")!;
    expect(sonnet).toMatchObject({ disabled: true, why: `${spend.message} It resets at midnight UTC, in 5 h 30 min.` });
    expect(c.options.find((o) => o.modelId === "deepseek-flash")).toMatchObject({ disabled: false, why: null });
  });

  it("offers every config, disabling one whose model is off and re-checking a spend refusal against the config's share", () => {
    expect(auditChoices(null, AT).configs.map((o) => [o.configId, o.disabled])).toEqual(CONFIGS.map((c) => [c.id, false]));
    // Sonnet alone ($1.267) was refused for spend, but as the competition judge it needs $0.374.
    const c = auditChoices(me(usage({}, { "claude-opus-5-5": { enabled: false }, "claude-sonnet-5-5": { refusal: spend } })), AT);
    const by = Object.fromEntries(c.configs.map((o) => [o.configId, o]));
    expect(by["all-opus"]).toMatchObject({ disabled: true, why: "Claude Opus 5.5 is not available for your account." });
    expect(by["deepseek-opus"]).toMatchObject({ disabled: true, why: "Claude Opus 5.5 is not available for your account." });
    expect(by["competition"]).toMatchObject({ disabled: false, why: null });
    expect(by["deepseek"]).toMatchObject({ disabled: false, why: null });
    // A config over the user's allowance says so, like a single model.
    const poor = auditChoices(me(usage({ today: { usd: "0.900000", audits: 0, limitUsd: "1.000000", limitAudits: 5 } })), AT);
    expect(poor.configs.find((o) => o.configId === "deepseek-opus")?.why).toBe(
      "This audit could cost up to $0.62, more than the $0.10 left of your AI allowance. It resets at midnight UTC, in 5 h 30 min.",
    );
  });

  it("keeps the default open when it would only run code-only, and disables it when it would be refused", () => {
    const codeOnly = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: spend } })), AT);
    expect(codeOnly.defaultDisabled).toBe(false);
    expect(codeOnly.defaultNote).toMatch(/would run code-only/);
    const off = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: { reason: "model_disabled", message: "Claude Sonnet 5.5 is not available for your account." } } })), AT);
    expect(off).toMatchObject({ defaultDisabled: true, defaultNote: "Claude Sonnet 5.5 is not available for your account." });
  });

  it("explains a suspension, the kill switch, used-up audits and a missing database once, above the form", () => {
    const all = (reason: "suspended" | "ai_disabled" | "audits") => Object.fromEntries(MODEL_IDS.map((m) => [m, { refusal: { reason, message: reason } }]));
    const suspended = auditChoices(me(usage({ user: { id: "user_ann", groupId: "g", groupName: "Free", status: "suspended" } }, all("suspended"))), AT);
    expect(suspended.block).toMatch(/suspended/);
    expect(suspended.options.every((o) => o.disabled && o.why === null)).toBe(true);
    expect(auditChoices(me(usage({ aiEnabled: false }, all("ai_disabled"))), AT).block).toMatch(/AI is switched off/);
    expect(auditChoices(me(usage({ today: { usd: "0.000000", audits: 5, limitUsd: "1.000000", limitAudits: 5 } }, all("audits"))), AT).block).toMatch(/all 5 of today's audits\. It resets at midnight UTC/);
    const noDb = auditChoices(me(null, "This server has no database."), AT);
    expect(noDb).toMatchObject({ block: "This server has no database.", defaultDisabled: false });
    expect(noDb.options.every((o) => o.disabled)).toBe(true);
  });
});

describe("compareChoices", () => {
  it("respects compare_max_models and blocks comparing when fewer than two are allowed", () => {
    const two = compareChoices(me(usage({ compareMaxModels: 2 })), ["competition", "deepseek"], AT);
    expect(two.max).toBe(2);
    expect(two.options.filter((o) => o.disabled).map((o) => [o.configId, o.why])).toEqual([
      ["all-opus", null],
      ["opus-sonnet", null],
      ["deepseek-opus", null],
    ]);
    // In CONFIGS order; the Opus configs would not fit the $1.00 left today.
    expect(compareChoices(me(usage({ compareMaxModels: 3 })), CONFIGS.map((c) => c.id), AT).picked).toEqual(["competition", "deepseek"]);
    expect(compareChoices(me(usage({ compareMaxModels: 1 })), ["deepseek"], AT).block).toMatch(/limited to 1 configuration/);
    // Before /api/me answers, picks still go out in CONFIGS order, not click order.
    expect(compareChoices(null, ["deepseek", "all-opus"], AT).picked).toEqual(["all-opus", "deepseek"]);
  });

  it("disables a config that, with the ones already picked, would pass what is left today, in total or for one model", () => {
    // competition + deepseek hold $0.556 of $1.00; opus-sonnet would add $1.471.
    const c = compareChoices(me(usage()), ["competition", "deepseek"], AT);
    const os = c.options.find((o) => o.configId === "opus-sonnet")!;
    expect(os.disabled).toBe(true);
    expect(os.why).toBe("With the configurations already picked this comparison could cost up to $2.03, more than the $1.00 left of your AI allowance. It resets at midnight UTC, in 5 h 30 min.");
    expect(c.options.find((o) => o.configId === "deepseek")).toMatchObject({ disabled: false, why: null });
    // A $5.00 day, Opus capped at $0.30: its $0.578 judge share alone does not fit.
    const capped = compareChoices(me(usage({ today: { usd: "0.000000", audits: 0, limitUsd: "5.000000", limitAudits: 5 } }, { "claude-opus-5-5": { limits: { auditsPerUserDay: 5, usdPerUserDay: "0.300000", usdPerUserMonth: "10.000000" } } })), ["competition"], AT);
    expect(capped.options.find((o) => o.configId === "deepseek-opus")?.why).toBe(
      "With the configurations already picked this comparison could cost up to $0.58, more than the $0.30 left of your AI allowance for Claude Opus 5.5. It resets at midnight UTC, in 5 h 30 min.",
    );
  });

  it("counts each config as one audit against what is left today", () => {
    const c = compareChoices(me(usage({ today: { usd: "0.000000", audits: 3, limitAudits: 5, limitUsd: "1.000000" } })), ["competition", "deepseek"], AT);
    expect(c.options.find((o) => o.configId === "deepseek-opus")).toMatchObject({ disabled: true, why: expect.stringMatching(/^Each configuration counts as one audit, and you have 2 left today\./) });
  });

  it("drops picks with a model off for the group or refused, and says which model", () => {
    const audits = { reason: "audits" as const, message: "You have used all 5 of today's audits for Claude Sonnet 5.5." };
    const c = compareChoices(me(usage({}, { "claude-opus-5-5": { enabled: false }, "claude-sonnet-5-5": { refusal: audits } })), ["competition", "deepseek", "deepseek-opus"], AT);
    expect(c.picked).toEqual(["deepseek"]);
    expect(c.options.map((o) => o.configId)).toEqual(CONFIGS.map((x) => x.id));
    expect(c.options.find((o) => o.configId === "deepseek-opus")).toMatchObject({ disabled: true, why: "Claude Opus 5.5 is not available for your account." });
    expect(c.options.find((o) => o.configId === "competition")).toMatchObject({ disabled: true, why: `${audits.message} It resets at midnight UTC, in 5 h 30 min.` });
  });

  it("blocks comparing without a database or for a suspended account", () => {
    expect(compareChoices(me(null, "No database."), ["competition", "deepseek"], AT)).toMatchObject({ block: "No database.", picked: [] });
    const s = compareChoices(me(usage({ user: { id: "user_ann", groupId: "g", groupName: "Free", status: "suspended" } })), ["competition", "deepseek"], AT);
    expect(s.block).toMatch(/suspended/);
    expect(s.options.every((o) => o.disabled)).toBe(true);
  });
});

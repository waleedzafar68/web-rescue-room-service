import { describe, expect, it } from "vitest";
import type { ModelChoice, MyUsage } from "@/lib/admin";
import { MODEL_IDS, MODELS, type ModelId } from "@/lib/models";
import { auditChoices, compareChoices, resetText, withRemaining, type Me } from "./account";

const AT = new Date("2030-05-20T18:30:00Z");
const EST: Record<ModelId, string> = { "deepseek-flash": "0.071500", "deepseek-v4-pro": "0.261000", "claude-sonnet-5-5": "0.812000", "claude-opus-5-5": "1.624000" };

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
    defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.242400", refusal: null },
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
    expect(c.options.map((o) => o.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"]);
    const sonnet = c.options.find((o) => o.modelId === "claude-sonnet-5-5")!;
    expect(sonnet).toMatchObject({ disabled: true, why: `${spend.message} It resets at midnight UTC, in 5 h 30 min.` });
    expect(c.options.find((o) => o.modelId === "deepseek-flash")).toMatchObject({ disabled: false, why: null });
  });

  it("keeps the default open when it would only run code-only, and disables it when it would be refused", () => {
    const codeOnly = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.242400", refusal: spend } })), AT);
    expect(codeOnly.defaultDisabled).toBe(false);
    expect(codeOnly.defaultNote).toMatch(/would run code-only/);
    const off = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.242400", refusal: { reason: "model_disabled", message: "Claude Sonnet 5.5 is not available for your account." } } })), AT);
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
    const two = compareChoices(me(usage({ compareMaxModels: 2 })), ["deepseek-flash", "deepseek-v4-pro"], AT);
    expect(two.max).toBe(2);
    expect(two.options.filter((o) => o.disabled).map((o) => [o.modelId, o.why])).toEqual([
      ["claude-sonnet-5-5", null],
      ["claude-opus-5-5", null],
    ]);
    expect(compareChoices(me(usage({ compareMaxModels: 3 })), [...MODEL_IDS], AT).picked).toEqual(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"]);
    expect(compareChoices(me(usage({ compareMaxModels: 1 })), ["deepseek-flash"], AT).block).toMatch(/limited to 1 model/);
  });

  it("disables a model that, with the ones already picked, would pass what is left today", () => {
    // flash + Sonnet hold $0.8835 of $1.00; v4-pro would add $0.261.
    const c = compareChoices(me(usage()), ["deepseek-flash", "claude-sonnet-5-5"], AT);
    const pro = c.options.find((o) => o.modelId === "deepseek-v4-pro")!;
    expect(pro.disabled).toBe(true);
    expect(pro.why).toBe("With the models already picked this could cost up to $1.14, more than the $1.00 left of your AI allowance. It resets at midnight UTC, in 5 h 30 min.");
    // Unpicking Sonnet frees it again.
    expect(compareChoices(me(usage()), ["deepseek-flash"], AT).options.find((o) => o.modelId === "deepseek-v4-pro")).toMatchObject({ disabled: false, why: null });
  });

  it("counts each model as one audit against what is left today", () => {
    const c = compareChoices(me(usage({ today: { usd: "0.000000", audits: 3, limitAudits: 5, limitUsd: "1.000000" } })), ["deepseek-flash", "deepseek-v4-pro"], AT);
    expect(c.options.find((o) => o.modelId === "claude-sonnet-5-5")).toMatchObject({ disabled: true, why: expect.stringMatching(/^Each model counts as one audit, and you have 2 left today\./) });
  });

  it("drops picks that are hidden or refused and shows only the group's models", () => {
    const c = compareChoices(me(usage({}, { "claude-opus-5-5": { enabled: false }, "claude-sonnet-5-5": { refusal: spend } })), ["deepseek-flash", "claude-sonnet-5-5", "claude-opus-5-5"], AT);
    expect(c.picked).toEqual(["deepseek-flash"]);
    expect(c.options.map((o) => o.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"]);
    expect(c.options.find((o) => o.modelId === "claude-sonnet-5-5")).toMatchObject({ disabled: true, why: expect.stringContaining("daily AI allowance") });
  });

  it("blocks comparing without a database or for a suspended account", () => {
    expect(compareChoices(me(null, "No database."), ["deepseek-flash", "deepseek-v4-pro"], AT)).toMatchObject({ block: "No database.", picked: [] });
    const s = compareChoices(me(usage({ user: { id: "user_ann", groupId: "g", groupName: "Free", status: "suspended" } })), ["deepseek-flash", "deepseek-v4-pro"], AT);
    expect(s.block).toMatch(/suspended/);
    expect(s.options.every((o) => o.disabled)).toBe(true);
  });
});

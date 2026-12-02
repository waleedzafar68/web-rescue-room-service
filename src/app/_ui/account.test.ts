import { describe, expect, it } from "vitest";
import type { ModelChoice, MyUsage, Verdict } from "@/lib/admin";
import { CONFIGS, MODEL_IDS, MODELS, type ModelId } from "@/lib/models";
import { auditChoices, compareChoices, resetText, withRemaining, type Me } from "./account";

const AT = new Date("2030-05-20T18:30:00Z");
const EST: Record<ModelId, string> = { "deepseek-flash": "0.071500", "deepseek-v4-pro": "0.261000", "claude-haiku-5-5": "0.040600", "claude-sonnet-5-5": "1.267000", "claude-opus-5-5": "2.079000", "claude-fable-5-2": "4.158000" };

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
    available: true,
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
    defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: null, available: true },
    models: MODEL_IDS.map((m) => model(m, models[m])),
    plans: {}, // the server's verdict per set of configs; absent reads as "would start"
    recentRuns: [],
    deep: { allowed: false, perDay: 0, usedToday: 0, activeId: null },
    ...o,
  };
}

const me = (u: MyUsage | null, unavailable: string | null = null): Me => ({ admin: false, usage: u && withRemaining(u), unavailable });
const v = (reason: Verdict["reason"], message: string, resets = true): Verdict => ({ reason, message, resets });
const spend = v("user_spend", "This could cost up to $0.81, more than is left of your $1.00 daily AI allowance.");
const off = (name: string) => v("model_disabled", `${name} is not available for your account.`);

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

  it("passes the deep audit access through", () => {
    const deep = { allowed: true, perDay: 2, usedToday: 1, activeId: "6f1c2f0e-1d2b-4c3a-9e8f-0a1b2c3d4e5f" };
    expect(withRemaining(usage({ deep })).deep).toEqual(deep);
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
    const c = auditChoices(me(usage({}, { "claude-opus-5-5": { enabled: false, refusal: off("Claude Opus 5.5") }, "claude-sonnet-5-5": { refusal: spend } })), AT);
    expect(c.options.map((o) => o.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-fable-5-2"]);
    const sonnet = c.options.find((o) => o.modelId === "claude-sonnet-5-5")!;
    expect(sonnet).toMatchObject({ disabled: true, why: `${spend.message} It resets at midnight UTC, in 5 h 30 min.` });
    expect(c.options.find((o) => o.modelId === "deepseek-flash")).toMatchObject({ disabled: false, why: null });
  });

  it("does not promise a reset for a model whose run is larger than the whole allowance", () => {
    const big = v("user_spend", "This could cost up to $1.27, more than all of your $1.00 daily AI allowance, so it needs a higher limit.", false);
    const c = auditChoices(me(usage({}, { "claude-sonnet-5-5": { refusal: big } })), AT);
    expect(c.options.find((o) => o.modelId === "claude-sonnet-5-5")).toMatchObject({ disabled: true, why: big.message });
  });

  it("disables a model whose provider has no key or a used-up balance", () => {
    const c = auditChoices(me(usage({}, { "deepseek-flash": { available: false } })), AT);
    expect(c.options.find((o) => o.modelId === "deepseek-flash")).toMatchObject({ disabled: true, why: expect.stringMatching(/^No AI provider is available for this model/) });
    const d = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: null, available: false } })), AT);
    expect(d).toMatchObject({ defaultDisabled: false, defaultNote: expect.stringMatching(/would run code-only/) });
  });

  it("offers every config, each disabled by the server's verdict for an audit with it", () => {
    expect(auditChoices(null, AT).configs.map((o) => [o.configId, o.disabled])).toEqual(CONFIGS.map((c) => [c.id, false]));
    const pool = v("global_spend", "This could cost up to $0.40, more than is left of the service's $10.00 daily AI budget.");
    const plans = { "all-opus": off("Claude Opus 5.5"), competition: pool, deepseek: v("unavailable", "DeepSeek is not available right now.", false) };
    const by = Object.fromEntries(auditChoices(me(usage({ plans })), AT).configs.map((o) => [o.configId, o]));
    expect(by["all-opus"]).toMatchObject({ disabled: true, why: "Claude Opus 5.5 is not available for your account." });
    expect(by["competition"]).toMatchObject({ disabled: true, why: `${pool.message} It resets at midnight UTC, in 5 h 30 min.` });
    expect(by["deepseek"]).toMatchObject({ disabled: true, why: "DeepSeek is not available right now." });
    // A model's own both-roles refusal no longer decides a config that only uses it for one role.
    expect(by["opus-sonnet"]).toMatchObject({ disabled: false, why: null });
  });

  it("keeps the default open when it would only run code-only, and disables it when it would be refused", () => {
    const codeOnly = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: spend, available: true } })), AT);
    expect(codeOnly.defaultDisabled).toBe(false);
    expect(codeOnly.defaultNote).toMatch(/would run code-only/);
    const refused = auditChoices(me(usage({ defaultProfile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5", estimateUsd: "0.412400", refusal: off("Claude Sonnet 5.5"), available: true } })), AT);
    expect(refused).toMatchObject({ defaultDisabled: true, defaultNote: "Claude Sonnet 5.5 is not available for your account." });
  });

  it("explains a suspension, the kill switch, used-up audits and a missing database once, above the form", () => {
    const all = (reason: "suspended" | "ai_disabled" | "audits") => Object.fromEntries(MODEL_IDS.map((m) => [m, { refusal: v(reason, reason) }]));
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
      ["fable-opus", null],
    ]);
    expect(compareChoices(me(usage({ compareMaxModels: 1 })), ["deepseek"], AT).block).toMatch(/limited to 1 configuration/);
    // Before /api/me answers, picks still go out in CONFIGS order, not click order.
    expect(compareChoices(null, ["deepseek", "all-opus"], AT).picked).toEqual(["all-opus", "deepseek"]);
  });

  it("disables a config when the server refuses it together with the configs already picked", () => {
    const fits = v("user_spend", "This could cost up to $2.03, more than is left of your $1.00 daily AI allowance.");
    const plans = { "opus-sonnet+competition+deepseek": fits, "competition+deepseek+deepseek-opus": v("audits", "You have used today's audits: the limit is 1 a day for DeepSeek V4.1 Flash.") };
    const c = compareChoices(me(usage({ plans })), ["competition", "deepseek"], AT);
    expect(c.picked).toEqual(["competition", "deepseek"]);
    expect(c.options.find((o) => o.configId === "opus-sonnet")).toMatchObject({ disabled: true, why: `With the configurations already picked: ${fits.message} It resets at midnight UTC, in 5 h 30 min.` });
    expect(c.options.find((o) => o.configId === "deepseek-opus")).toMatchObject({ disabled: true, why: expect.stringMatching(/^With the configurations already picked: You have used today's audits/) });
    expect(c.options.find((o) => o.configId === "all-opus")).toMatchObject({ disabled: false, why: null });
    // Picks the server refuses are dropped, in CONFIGS order.
    expect(compareChoices(me(usage({ plans: { "all-opus": off("Claude Opus 5.5") } })), ["all-opus", "deepseek"], AT).picked).toEqual(["deepseek"]);
  });

  it("counts each config as one audit against what is left today", () => {
    const c = compareChoices(me(usage({ today: { usd: "0.000000", audits: 3, limitAudits: 5, limitUsd: "1.000000" } })), ["competition", "deepseek"], AT);
    expect(c.options.find((o) => o.configId === "deepseek-opus")).toMatchObject({ disabled: true, why: expect.stringMatching(/^Each configuration counts as one audit, and you have 2 left today\./) });
  });

  it("blocks comparing without a database or for a suspended account", () => {
    expect(compareChoices(me(null, "No database."), ["competition", "deepseek"], AT)).toMatchObject({ block: "No database.", picked: [] });
    const s = compareChoices(me(usage({ user: { id: "user_ann", groupId: "g", groupName: "Free", status: "suspended" } })), ["competition", "deepseek"], AT);
    expect(s.block).toMatch(/suspended/);
    expect(s.options.every((o) => o.disabled)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { checkRun, DEFAULT_LIMITS, effectiveLimits, refusalText, resolve, resolveDeepAudits, type LimitRow, type LimitValues, type RunPolicy, type UsageSnapshot } from "./limits";
import type { ModelId } from "./models";

const G = "group-1";
const M: ModelId = "claude-opus-5-5";
const blank: LimitValues = { enabled: null, auditsPerUserDay: null, usdPerUserDay: null, usdPerUserMonth: null, usdTotalDay: null };
const row = (scope: "global" | "group", modelId: ModelId | null, v: Partial<LimitValues>): LimitRow => ({
  scope,
  groupId: scope === "group" ? G : null,
  modelId,
  ...blank,
  ...v,
});

// The four levels, most specific first, as [scope, model].
const LEVELS = [
  ["group", M],
  ["group", null],
  ["global", M],
  ["global", null],
] as const;
const rowsFrom = <K extends keyof LimitValues>(knob: K, values: (LimitValues[K] | null)[]) =>
  values.flatMap((v, i) => (v === null ? [] : [row(LEVELS[i][0], LEVELS[i][1], { [knob]: v })]));

describe("resolve: numeric knobs", () => {
  // [group+model, group, global+model, global] -> source
  const table: [(number | null)[], string][] = [
    [[null, null, null, null], "default"],
    [[null, null, null, 4], "global"],
    [[null, null, 3, null], "global+model"],
    [[null, null, 3, 4], "global+model"],
    [[null, 2, null, null], "group"],
    [[null, 2, null, 4], "group"],
    [[null, 2, 3, null], "group"],
    [[null, 2, 3, 4], "group"],
    [[1, null, null, null], "group+model"],
    [[1, null, null, 4], "group+model"],
    [[1, null, 3, null], "group+model"],
    [[1, null, 3, 4], "group+model"],
    [[1, 2, null, null], "group+model"],
    [[1, 2, null, 4], "group+model"],
    [[1, 2, 3, null], "group+model"],
    [[1, 2, 3, 4], "group+model"],
    [[0, 2, 3, 4], "group+model"], // zero is a value, not "inherit"
    [[null, 5, 3, 4], "global+model"], // a group's all-models cap does not lift a lower global cap on one model
    [[null, 5, 0.5, null], "global+model"],
    [[null, 3, 3, 4], "group"], // a tie names the group
    [[9, 5, 3, 4], "group+model"], // only the group's own row for that model can lift it
  ];
  it.each(table)("%j -> %s", (values, source) => {
    const r = resolve(rowsFrom("auditsPerUserDay", values), G, M, "auditsPerUserDay");
    const expected = { "group+model": values[0], group: values[1], "global+model": values[2], global: values[3], default: DEFAULT_LIMITS.auditsPerUserDay }[source];
    expect(r).toEqual({ value: expected, source });
  });

  it("matches the documented closed form for every combination of set and unset levels", () => {
    const vals = [null, 1, 2] as const;
    for (const gm of vals)
      for (const g of vals)
        for (const om of vals)
          for (const o of vals) {
            const expected = gm ?? (g !== null && om !== null ? Math.min(g, om) : (g ?? om ?? o ?? DEFAULT_LIMITS.usdPerUserDay));
            expect(resolve(rowsFrom("usdPerUserDay", [gm, g, om, o]), G, M, "usdPerUserDay").value, JSON.stringify([gm, g, om, o])).toBe(expected);
          }
  });

  it("uses only global levels without a group, and only all-model levels without a model", () => {
    const rows = rowsFrom("usdPerUserDay", [1, 2, 3, 4]);
    expect(resolve(rows, null, M, "usdPerUserDay")).toEqual({ value: 3, source: "global+model" });
    expect(resolve(rows, G, null, "usdPerUserDay")).toEqual({ value: 2, source: "group" });
    expect(resolve(rows, null, null, "usdPerUserDay")).toEqual({ value: 4, source: "global" });
    expect(resolve(rows, "other-group", M, "usdPerUserDay")).toEqual({ value: 3, source: "global+model" }); // another group's rows never apply
    expect(resolve(rows, G, "deepseek-flash", "usdPerUserDay")).toEqual({ value: 2, source: "group" });
  });

  it("resolves each knob on its own", () => {
    const rows = [row("group", M, { usdPerUserDay: 5_000_000 }), row("global", null, { auditsPerUserDay: 9, usdPerUserMonth: 7 })];
    const e = effectiveLimits(rows, G, M);
    expect(e.usdPerUserDay).toEqual({ value: 5_000_000, source: "group+model" });
    expect(e.auditsPerUserDay).toEqual({ value: 9, source: "global" });
    expect(e.usdPerUserMonth).toEqual({ value: 7, source: "global" });
    expect(e.usdTotalDay).toEqual({ value: DEFAULT_LIMITS.usdTotalDay, source: "default" });
    expect(e.enabled).toEqual({ value: true, source: "default" });
  });
});

describe("resolve: enabled", () => {
  // [group+model, group, global+model, global] -> enabled, deciding level
  const table: [(boolean | null)[], boolean, string][] = [
    [[null, null, null, null], true, "default"],
    [[null, null, null, false], false, "global"], // every model off service-wide
    [[null, null, true, false], true, "global+model"], // ...except this one
    [[null, true, null, false], true, "group"], // ...or everything for this group
    [[null, null, false, null], false, "global+model"],
    [[null, true, false, null], false, "global+model"], // a group's all-models true does not re-enable a globally disabled model
    [[true, true, false, null], true, "group+model"], // only the group's own row for that model does
    [[null, false, null, null], false, "group"],
    [[null, false, true, null], false, "group"], // a global true for the model does not re-enable it for a group that turned everything off
    [[true, false, null, null], true, "group+model"],
    [[false, null, null, null], false, "group+model"],
    [[false, true, true, true], false, "group+model"],
    [[null, null, true, null], true, "global+model"],
    [[null, true, true, true], true, "group"],
  ];
  it.each(table)("%j -> %s (%s)", (values, enabled, source) => {
    expect(resolve(rowsFrom("enabled", values), G, M, "enabled")).toEqual({ value: enabled, source });
  });

  it("matches the documented closed form for all 81 combinations", () => {
    const vals = [null, true, false] as const;
    for (const gm of vals)
      for (const g of vals)
        for (const om of vals)
          for (const o of vals) {
            const expected = gm !== null ? gm : g === false || om === false ? false : g === true || om === true ? true : (o ?? true);
            expect(resolve(rowsFrom("enabled", [gm, g, om, o]), G, M, "enabled").value, JSON.stringify([gm, g, om, o])).toBe(expected);
          }
  });
});

const none: UsageSnapshot = {
  user: { dayMicros: 0, monthMicros: 0, dayAudits: 0, byModel: {} },
  group: { dayMicros: 0, byModel: {} },
  global: { dayMicros: 0, byModel: {} },
};
const policy = (rows: LimitRow[] = [], p: Partial<RunPolicy> = {}): RunPolicy => ({ aiEnabled: true, compareMaxModels: 4, status: "active", groupId: G, rows, ...p });
const audit = (reserve: Partial<Record<ModelId, number>>, units = 1) => ({ kind: "audit" as const, units, reserve });

describe("checkRun", () => {
  it("lets a run through within the defaults and counts a code-only run against audits only", () => {
    expect(checkRun(policy(), none, audit({ "deepseek-flash": 500_000 }))).toBeNull();
    const spent = { ...none, user: { ...none.user, dayMicros: 999_999_999 } };
    expect(checkRun(policy(), spent, audit({}))).toBeNull();
    expect(checkRun(policy(), { ...none, user: { ...none.user, dayAudits: 5 } }, audit({}))).toEqual({ reason: "audits", limit: 5, modelId: null });
  });

  it("refuses a suspended user before anything else, even a code-only run", () => {
    expect(checkRun(policy([], { status: "suspended", aiEnabled: false }), none, audit({}))).toEqual({ reason: "suspended" });
  });

  it("applies the kill switch, disabled models and the comparison size to live runs", () => {
    expect(checkRun(policy([], { aiEnabled: false }), none, audit({ "deepseek-flash": 1 }))).toEqual({ reason: "ai_disabled" });
    expect(checkRun(policy([], { aiEnabled: false }), none, audit({}))).toBeNull(); // code-only still runs
    expect(checkRun(policy([row("group", M, { enabled: false })]), none, audit({ [M]: 1 }))).toEqual({ reason: "model_disabled", modelId: M });
    const three = { kind: "compare" as const, units: 3, reserve: { "deepseek-flash": 1, "deepseek-v4-pro": 1, "claude-sonnet-5-5": 1 } };
    expect(checkRun(policy([], { compareMaxModels: 2 }), none, three)).toEqual({ reason: "compare_too_many", limit: 2 });
    // The size counts entries (units), not the models they use: two configs over three models fit a cap of 2.
    expect(checkRun(policy([], { compareMaxModels: 2 }), none, { ...three, units: 2 })).toBeNull();
    expect(checkRun(policy([], { compareMaxModels: 2 }), none, { kind: "compare", units: 3, reserve: { "deepseek-flash": 1 } })).toEqual({ reason: "compare_too_many", limit: 2 });
  });

  it("counts a comparison of N models as N audits, and one per model against per-model caps", () => {
    const two = { kind: "compare" as const, units: 2, reserve: { "deepseek-flash": 1, [M]: 1 } };
    expect(checkRun(policy(), { ...none, user: { ...none.user, dayAudits: 4 } }, two)).toEqual({ reason: "audits", limit: 5, modelId: null });
    const used = { ...none, user: { ...none.user, dayAudits: 1, byModel: { [M]: { dayMicros: 0, monthMicros: 0, dayAudits: 1 } } } };
    expect(checkRun(policy([row("global", M, { auditsPerUserDay: 1 })]), used, two)).toEqual({ reason: "audits", limit: 1, modelId: M });
  });

  it("checks the user's day and month, total and per model, at the boundary", () => {
    const rows = [row("global", null, { usdPerUserDay: 1_000_000, usdPerUserMonth: 3_000_000 }), row("group", M, { usdPerUserDay: 400_000 })];
    const day = { ...none, user: { ...none.user, dayMicros: 600_000, monthMicros: 600_000 } };
    expect(checkRun(policy(rows), day, audit({ "deepseek-flash": 400_000 }))).toBeNull(); // exactly $1.00
    expect(checkRun(policy(rows), day, audit({ "deepseek-flash": 400_001 }))).toMatchObject({ reason: "user_spend", modelId: null, limit: 1_000_000 });
    expect(checkRun(policy(rows), none, audit({ [M]: 400_001 }))).toMatchObject({ reason: "user_spend", modelId: M, limit: 400_000 });
    const month = { ...none, user: { ...none.user, monthMicros: 2_900_000 } };
    expect(checkRun(policy(rows), month, audit({ "deepseek-flash": 200_000 }))).toMatchObject({ reason: "user_month", modelId: null });
  });

  it("checks the group's pool and the service's pool, per model and in total", () => {
    const rows = [row("group", null, { usdTotalDay: 2_000_000 }), row("global", M, { usdTotalDay: 1_000_000 }), row("global", null, { usdTotalDay: 5_000_000 })];
    const busy = (g: number, s: number, sm = 0): UsageSnapshot => ({ ...none, group: { dayMicros: g, byModel: {} }, global: { dayMicros: s, byModel: { [M]: sm } } });
    expect(checkRun(policy(rows), busy(1_800_000, 1_800_000), audit({ "deepseek-flash": 300_000 }))).toMatchObject({ reason: "group_spend", modelId: null });
    expect(checkRun(policy(rows), busy(0, 0, 900_000), audit({ [M]: 200_000 }))).toMatchObject({ reason: "global_spend", modelId: M });
    expect(checkRun(policy(rows), busy(0, 4_900_000), audit({ "deepseek-flash": 200_000 }))).toMatchObject({ reason: "global_spend", modelId: null });
  });

  it("reports an exhausted service pool as the service's, for a group that set no pool of its own", () => {
    const rows = [row("global", null, { usdTotalDay: 5_000_000 })];
    // The default group's spend is everyone's: the refusal is the service's, not the group's.
    const usage: UsageSnapshot = { ...none, group: { dayMicros: 4_900_000, byModel: {} }, global: { dayMicros: 4_900_000, byModel: {} } };
    expect(checkRun(policy(rows), usage, audit({ "deepseek-flash": 200_000 }))).toMatchObject({ reason: "global_spend", modelId: null });
  });

  it("states the limit in plain words", () => {
    expect(refusalText({ reason: "user_spend", limit: 1_000_000, needed: 600_000, modelId: null })).toBe("This could cost up to $0.60, more than is left of your $1.00 daily AI allowance.");
    // A run over the whole cap: it will not fit after the reset either.
    expect(refusalText({ reason: "user_spend", limit: 1_000_000, needed: 1_624_000, modelId: null })).toBe(
      "This could cost up to $1.62, more than all of your $1.00 daily AI allowance, so it needs a higher limit.",
    );
    expect(refusalText({ reason: "global_spend", limit: 10_000_000, needed: 400_000, modelId: null })).toBe("This could cost up to $0.40, more than is left of the service's $10.00 daily AI budget.");
    expect(refusalText({ reason: "model_disabled", modelId: M })).toBe("Claude Opus 5.5 is not available for your account.");
  });
});

describe("deep audits", () => {
  const deep = (reserve: Partial<Record<ModelId, number>>, deepAllowed = false) => ({ kind: "deep" as const, units: 1, reserve, deepAllowed });
  const deepRow = (scope: "global" | "group", n: number | null): LimitRow => ({ ...row(scope, null, {}), deepAuditsPerUserDay: n });

  it("resolves the per-day count from the group, then the global row, then 0", () => {
    expect(resolveDeepAudits([], G)).toEqual({ value: 0, source: "default" });
    expect(resolveDeepAudits([deepRow("global", 1)], G)).toEqual({ value: 1, source: "global" });
    expect(resolveDeepAudits([deepRow("global", 1), deepRow("group", 2)], G)).toEqual({ value: 2, source: "group" });
    expect(resolveDeepAudits([deepRow("global", 1), deepRow("group", null)], G)).toEqual({ value: 1, source: "global" });
  });

  it("refuses a deep audit past the day's count, and lets an allow-listed admin through", () => {
    expect(checkRun(policy(), none, deep({}))).toEqual({ reason: "deep_audits", limit: 0 });
    expect(refusalText({ reason: "deep_audits", limit: 0 })).toBe("Deep audits are not available for your account.");
    const two = policy([deepRow("group", 2)]);
    expect(checkRun(two, { ...none, user: { ...none.user, dayDeep: 1 } }, deep({}))).toBeNull();
    expect(checkRun(two, { ...none, user: { ...none.user, dayDeep: 2 } }, deep({}))).toEqual({ reason: "deep_audits", limit: 2 });
    expect(refusalText({ reason: "deep_audits", limit: 2 })).toBe("You have used today's deep audits: the limit is 2 a day.");
    expect(checkRun(policy(), none, deep({}, true))).toBeNull();
    expect(checkRun(policy([], { status: "suspended" }), none, deep({}, true))).toEqual({ reason: "suspended" });
  });

  it("lets a deep audit take at most half of what is left of a shared pool", () => {
    const rows = [deepRow("group", 2), row("global", null, { usdTotalDay: 10_000_000, usdPerUserDay: 100_000_000, usdPerUserMonth: 100_000_000 })];
    const used = (s: number): UsageSnapshot => ({ ...none, global: { dayMicros: s, byModel: {} } });
    expect(checkRun(policy(rows), used(6_000_000), deep({ "deepseek-flash": 2_000_000 }))).toBeNull(); // half of $4 left
    expect(checkRun(policy(rows), used(6_000_000), deep({ "deepseek-flash": 2_000_001 }))).toMatchObject({ reason: "deep_share", limit: 2_000_000, needed: 2_000_001 });
    const refused = checkRun(policy(rows), used(6_000_000), deep({ "deepseek-flash": 3_500_000 }));
    expect(refused).toEqual({ reason: "deep_share", limit: 2_000_000, needed: 3_500_000, modelId: null });
    expect(refusalText(refused!)).toBe("A deep audit may reserve at most half of what is left of today's shared AI budget ($2.00), and this one could cost up to $3.50.");
    // A single audit of the same size still fits the pool.
    expect(checkRun(policy(rows), used(6_000_000), audit({ "deepseek-flash": 3_500_000 }))).toBeNull();
  });
});

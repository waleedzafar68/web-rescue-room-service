// The limits engine: pure, no database (docs/ARCHITECTURE.md "Accounts, limits and audit log").
// Limit rows come from the `limits` table; a null knob inherits. resolve() gives one knob's effective
// value for (group, model) and the level it came from; checkRun() decides a run request against the
// effective limits and the ledger's usage, and the ledger calls it inside its reservation lock.

import { MODELS, type ModelId } from "./models";
import type { Micros } from "./money";

export type LimitScope = "global" | "group";

export interface LimitValues {
  enabled: boolean | null;
  auditsPerUserDay: number | null; // a comparison of N entries counts N (per model: the entries using it)
  usdPerUserDay: Micros | null;
  usdPerUserMonth: Micros | null;
  usdTotalDay: Micros | null; // the pool: the whole service (global), or the group's members together
}
export type Knob = keyof LimitValues;
export const KNOBS: readonly Knob[] = ["enabled", "auditsPerUserDay", "usdPerUserDay", "usdPerUserMonth", "usdTotalDay"];

export interface LimitRow extends LimitValues {
  scope: LimitScope;
  groupId: string | null; // null for global
  modelId: ModelId | null; // null: every model
  // Deep audits a user may start per UTC day; read on the all-models rows only. Not a matrix knob.
  deepAuditsPerUserDay?: number | null;
}

// Where an effective value came from, most specific first.
export type LimitSource = "group+model" | "group" | "global+model" | "global" | "default";

// Used when every level leaves a knob null. The seed migration writes the same values globally.
export const DEFAULT_LIMITS: { [K in Knob]: NonNullable<LimitValues[K]> } = {
  enabled: true,
  auditsPerUserDay: 5,
  usdPerUserDay: 1_000_000,
  usdPerUserMonth: 10_000_000,
  usdTotalDay: 10_000_000,
};

// Deep audits (docs/ARCHITECTURE.md "Deep audits"): off unless a level turns them on.
export const DEFAULT_DEEP_AUDITS_PER_DAY = 0;
// One deep audit may reserve at most this share of what is left of each daily pool it draws on.
export const DEEP_POOL_SHARE = 0.5;

// The group's all-models row if it sets the value, else the global all-models row, else the default.
export function resolveDeepAudits(rows: LimitRow[], groupId: string | null): { value: number; source: LimitSource } {
  const at = (scope: LimitScope) =>
    rows.find((r) => r.scope === scope && r.modelId === null && (scope === "global" || r.groupId === groupId))?.deepAuditsPerUserDay;
  const group = groupId !== null ? at("group") : null;
  if (typeof group === "number") return { value: group, source: "group" };
  const global = at("global");
  if (typeof global === "number") return { value: global, source: "global" };
  return { value: DEFAULT_DEEP_AUDITS_PER_DAY, source: "default" };
}

export type Effective = { [K in Knob]: { value: NonNullable<LimitValues[K]>; source: LimitSource } };

interface Level {
  source: Exclude<LimitSource, "default">;
  group: boolean;
  model: boolean;
  row: LimitRow | undefined;
}

// The levels that apply to (groupId, modelId), most specific first. groupId null: global only;
// modelId null: the all-models rows only.
function levels(rows: LimitRow[], groupId: string | null, modelId: ModelId | null): Level[] {
  const find = (scope: LimitScope, model: ModelId | null) =>
    rows.find((r) => r.scope === scope && (scope === "global" || r.groupId === groupId) && r.modelId === model);
  const out: Level[] = [];
  if (groupId !== null && modelId !== null) out.push({ source: "group+model", group: true, model: true, row: find("group", modelId) });
  if (groupId !== null) out.push({ source: "group", group: true, model: false, row: find("group", null) });
  if (modelId !== null) out.push({ source: "global+model", group: false, model: true, row: find("global", modelId) });
  out.push({ source: "global", group: false, model: false, row: find("global", null) });
  return out;
}

// a is more specific than b: at least as specific on both axes (group over global, one model over
// all models) and more specific on one.
const moreSpecific = (a: Level, b: Level) => a.group >= b.group && a.model >= b.model && (a.group !== b.group || a.model !== b.model);

// Numbers: group+model if set; else the lower of group and global+model when both are set (neither
// is more specific, so a group's all-models cap cannot lift a global cap on one model), else
// whichever is set; else global; else DEFAULT_LIMITS.
// enabled: a level that says false disables the model unless a more specific level says true.
// "group" (all models) and "global+model" are not more specific than each other, so a group's
// all-models true does not re-enable a model turned off globally, and a global true for one model
// does not re-enable it for a group that turned every model off. With no false left standing, the
// most specific true, else the default (true). Equivalently: group+model if set; else false if
// group or global+model is false; else true if either is true; else global, else true.
export function resolve<K extends Knob>(rows: LimitRow[], groupId: string | null, modelId: ModelId | null, knob: K): Effective[K] {
  const lv = levels(rows, groupId, modelId);
  if (knob === "enabled") {
    const off = lv.find((l) => l.row?.enabled === false && !lv.some((t) => t.row?.enabled === true && moreSpecific(t, l)));
    if (off) return { value: false, source: off.source } as Effective[K];
    const on = lv.find((l) => l.row?.enabled === true);
    if (on) return { value: true, source: on.source } as Effective[K];
    return { value: DEFAULT_LIMITS.enabled, source: "default" } as Effective[K];
  }
  const set = lv.flatMap((l) => {
    const v = l.row?.[knob] as number | null | undefined;
    return v === null || v === undefined ? [] : [{ value: v, source: l.source }];
  });
  const pick =
    set.find((s) => s.source === "group+model") ??
    set.filter((s) => s.source === "group" || s.source === "global+model").reduce<(typeof set)[number] | undefined>((a, s) => (a && a.value <= s.value ? a : s), undefined) ??
    set.find((s) => s.source === "global");
  return (pick ?? { value: DEFAULT_LIMITS[knob], source: "default" }) as Effective[K];
}

export function effectiveLimits(rows: LimitRow[], groupId: string | null, modelId: ModelId | null): Effective {
  return Object.fromEntries(KNOBS.map((k) => [k, resolve(rows, groupId, modelId, k)])) as Effective;
}

// ---------------------------------------------------------------------------------------------
// Deciding a run
// ---------------------------------------------------------------------------------------------

export interface ModelUsage {
  dayMicros: Micros;
  monthMicros: Micros;
  dayAudits: number; // audits today that used this model (a comparison counts each entry using it)
}

// Spend counts each run's settled cost, or its reservation while it runs. Days and months are UTC.
export interface UsageSnapshot {
  user: { dayMicros: Micros; monthMicros: Micros; dayAudits: number; byModel: Partial<Record<ModelId, ModelUsage>>; dayDeep?: number };
  group: { dayMicros: Micros; byModel: Partial<Record<ModelId, Micros>> }; // today, runs started in the group
  global: { dayMicros: Micros; byModel: Partial<Record<ModelId, Micros>> }; // today, every run
}

export interface RunRequest {
  kind: "audit" | "compare" | "deep";
  units: number; // audits it counts: 1, or N for a comparison of N entries
  unitsByModel?: Partial<Record<ModelId, number>>; // per model: the entries that use it (default 1)
  reserve: Partial<Record<ModelId, Micros>>; // the worst case per model; empty for a code-only run
  deepAllowed?: boolean; // deep only: an allow-listed admin, not limited by the deep audit count
}

export interface RunPolicy {
  aiEnabled: boolean;
  compareMaxModels: number;
  status: "active" | "suspended";
  groupId: string;
  rows: LimitRow[];
}

export type Refusal =
  | { reason: "suspended" }
  | { reason: "ai_disabled" }
  | { reason: "model_disabled"; modelId: ModelId }
  | { reason: "compare_too_many"; limit: number }
  | { reason: "audits"; limit: number; modelId: ModelId | null }
  | { reason: "user_spend" | "user_month" | "group_spend" | "global_spend"; limit: Micros; modelId: ModelId | null; needed: Micros }
  | { reason: "deep_audits"; limit: number }
  | { reason: "deep_share"; limit: Micros; needed: Micros; modelId: ModelId | null } // limit: the half that was allowed
  | { reason: "store" }; // the ledger could not be read or written: spend is refused, never assumed
export type RefusalReason = Refusal["reason"];

// Refusals a live audit turns into a code-only run instead of stopping.
export const SPEND_REFUSALS: readonly RefusalReason[] = ["ai_disabled", "user_spend", "user_month", "group_spend", "global_spend", "store"];

const zero: ModelUsage = { dayMicros: 0, monthMicros: 0, dayAudits: 0 };

// null when the run may start. Checked in this order: suspended; for a live run the kill switch,
// each model enabled, the comparison size; audits (total, then per model for a live run); then for a
// live run the spend caps: per user day and month (total, then per model), the group's day, the
// service's day (per model, then total).
export function checkRun(p: RunPolicy, usage: UsageSnapshot, req: RunRequest): Refusal | null {
  if (p.status === "suspended") return { reason: "suspended" };
  if (req.kind === "deep" && !req.deepAllowed) {
    const deep = resolveDeepAudits(p.rows, p.groupId).value;
    if ((usage.user.dayDeep ?? 0) + 1 > deep) return { reason: "deep_audits", limit: deep };
  }
  const models = Object.keys(req.reserve) as ModelId[];
  const live = models.length > 0;
  const eff = (groupId: string | null, modelId: ModelId | null) => effectiveLimits(p.rows, groupId, modelId);
  const all = eff(p.groupId, null);
  const per = Object.fromEntries(models.map((m) => [m, eff(p.groupId, m)])) as Record<ModelId, Effective>;

  if (live) {
    if (!p.aiEnabled) return { reason: "ai_disabled" };
    for (const m of models) if (!per[m].enabled.value) return { reason: "model_disabled", modelId: m };
    if (req.kind === "compare" && req.units > p.compareMaxModels) return { reason: "compare_too_many", limit: p.compareMaxModels };
  }

  if (usage.user.dayAudits + req.units > all.auditsPerUserDay.value) return { reason: "audits", limit: all.auditsPerUserDay.value, modelId: null };
  for (const m of models) {
    const used = usage.user.byModel[m] ?? zero;
    if (used.dayAudits + (req.unitsByModel?.[m] ?? 1) > per[m].auditsPerUserDay.value) return { reason: "audits", limit: per[m].auditsPerUserDay.value, modelId: m };
  }
  if (!live) return null;

  const total = models.reduce((n, m) => n + (req.reserve[m] ?? 0), 0);
  const over = (reason: "user_spend" | "user_month" | "group_spend" | "global_spend", used: Micros, add: Micros, limit: Micros, modelId: ModelId | null): Refusal | null => {
    if (used + add > limit) return { reason, limit, modelId, needed: add };
    // A deep audit may take at most DEEP_POOL_SHARE of what is left of a shared pool, so single audits keep the rest.
    if (req.kind === "deep" && (reason === "group_spend" || reason === "global_spend") && add > (limit - used) * DEEP_POOL_SHARE)
      return { reason: "deep_share", limit: Math.floor((limit - used) * DEEP_POOL_SHARE), needed: add, modelId };
    return null;
  };
  // A group pool is checked only when the group set one itself: a value inherited from the global
  // level is the service's pool, which the global checks below already hold (a group spends no more
  // than everyone), and a refusal for it is the service's, not the group's.
  const ownPool = (e: Effective) => e.usdTotalDay.source === "group" || e.usdTotalDay.source === "group+model";
  const groupOver = (e: Effective, used: Micros, add: Micros, modelId: ModelId | null) => (ownPool(e) ? over("group_spend", used, add, e.usdTotalDay.value, modelId) : null);
  const checks: (() => Refusal | null)[] = [
    () => over("user_spend", usage.user.dayMicros, total, all.usdPerUserDay.value, null),
    ...models.map((m) => () => over("user_spend", (usage.user.byModel[m] ?? zero).dayMicros, req.reserve[m] ?? 0, per[m].usdPerUserDay.value, m)),
    () => over("user_month", usage.user.monthMicros, total, all.usdPerUserMonth.value, null),
    ...models.map((m) => () => over("user_month", (usage.user.byModel[m] ?? zero).monthMicros, req.reserve[m] ?? 0, per[m].usdPerUserMonth.value, m)),
    () => groupOver(all, usage.group.dayMicros, total, null),
    ...models.map((m) => () => groupOver(per[m], usage.group.byModel[m] ?? 0, req.reserve[m] ?? 0, m)),
    ...models.map((m) => () => over("global_spend", usage.global.byModel[m] ?? 0, req.reserve[m] ?? 0, eff(null, m).usdTotalDay.value, m)),
    () => over("global_spend", usage.global.dayMicros, total, eff(null, null).usdTotalDay.value, null),
  ];
  for (const c of checks) {
    const r = c();
    if (r) return r;
  }
  return null;
}

const money = (m: Micros) => `$${(m / 1_000_000).toFixed(2)}`; // display only
const forModel = (m: ModelId | null) => (m ? ` for ${MODELS[m].displayName}` : "");

// A spend refusal whose run alone is over the whole cap: no reset makes it fit.
export function outgrows(r: Refusal): boolean {
  return "needed" in r && r.needed > r.limit;
}

// The plain sentence a refusal shows; callers add what happens next ("so this audit shows ...").
export function refusalText(r: Refusal): string {
  switch (r.reason) {
    case "suspended":
      return "This account is suspended, so it cannot run live audits or comparisons.";
    case "ai_disabled":
      return "AI is switched off for the whole service right now.";
    case "model_disabled":
      return `${MODELS[r.modelId].displayName} is not available for your account.`;
    case "compare_too_many":
      return `Comparisons are limited to ${r.limit} at a time right now.`;
    case "audits":
      return `You have used today's audits: the limit is ${r.limit} a day${forModel(r.modelId)}, and each configuration in a comparison counts as one.`;
    case "user_spend":
    case "user_month":
    case "group_spend":
    case "global_spend": {
      const cap = {
        user_spend: `your ${money(r.limit)} daily AI allowance`,
        user_month: `your ${money(r.limit)} monthly AI allowance`,
        group_spend: `your group's ${money(r.limit)} daily AI budget`,
        global_spend: `the service's ${money(r.limit)} daily AI budget`,
      }[r.reason];
      // Larger than the whole cap: waiting for it to reset does not help.
      return outgrows(r)
        ? `This could cost up to ${money(r.needed)}, more than all of ${cap}${forModel(r.modelId)}, so it needs a higher limit.`
        : `This could cost up to ${money(r.needed)}, more than is left of ${cap}${forModel(r.modelId)}.`;
    }
    case "deep_audits":
      return r.limit === 0 ? "Deep audits are not available for your account." : `You have used today's deep audits: the limit is ${r.limit} a day.`;
    case "deep_share":
      return `A deep audit may reserve at most half of what is left of today's shared AI budget (${money(r.limit)}${forModel(r.modelId)}), and this one could cost up to ${money(r.needed)}.`;
    case "store":
      return "The service cannot check its usage limits right now.";
  }
}

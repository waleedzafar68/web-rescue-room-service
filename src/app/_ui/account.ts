// The signed-in user's side, as pure functions: the GET /api/me body, what is left of each
// allowance, when a cap resets, and which models and configs the audit form and the compare picker offer.
// Pure and client-safe (types only from the server library), so the route, the account page and
// both pickers share it and it is tested without a browser.

import type { ModelChoice, MyUsage } from "@/lib/admin";
import type { RefusalReason } from "@/lib/limits";
import { CONFIGS, compareEstimateByModel, configProfile, estimateByModel, MODEL_IDS, MODELS, type ConfigId, type ModelId } from "@/lib/models";

// What is left of the user's own allowance. Group and service pools can still refuse a run; each
// model's `refusal` (the reservation's own check) covers those.
export interface Remaining {
  todayUsd: string; // six places, like UsdString
  monthUsd: string;
  todayAudits: number;
}

export type MeModel = ModelChoice & { remaining: Remaining };
export type MeUsage = Omit<MyUsage, "recentRuns" | "models"> & { remaining: Remaining; models: MeModel[] };

// GET /api/me (200). usage is null when the database cannot be read; `unavailable` then says so.
export interface Me {
  admin: boolean; // allow-listed admin; the dashboard itself still checks the Access second factor
  usage: MeUsage | null;
  unavailable: string | null;
}

const micros = (s: string) => Math.round(Number(s) * 1_000_000);
const six = (m: number) => (Math.max(0, m) / 1_000_000).toFixed(6);
const dollars = (m: number) => `$${(Math.max(0, m) / 1_000_000).toFixed(2)}`;

// getMyUsage's result plus what remains, without the run list (the account page reads that itself).
export function withRemaining(u: MyUsage): MeUsage {
  const { recentRuns, ...rest } = u;
  void recentRuns;
  const day = micros(u.today.limitUsd) - micros(u.today.usd);
  const month = micros(u.month.limitUsd) - micros(u.month.usd);
  const audits = u.today.limitAudits - u.today.audits;
  return {
    ...rest,
    remaining: { todayUsd: six(day), monthUsd: six(month), todayAudits: Math.max(0, audits) },
    models: u.models.map((m) => ({
      ...m,
      remaining: {
        todayUsd: six(Math.min(day, micros(m.limits.usdPerUserDay) - micros(m.today.usd))),
        monthUsd: six(Math.min(month, micros(m.limits.usdPerUserMonth) - micros(m.month.usd))),
        todayAudits: Math.max(0, Math.min(audits, m.limits.auditsPerUserDay - m.today.audits)),
      },
    })),
  };
}

const DAILY: readonly RefusalReason[] = ["audits", "user_spend", "group_spend", "global_spend"];

function inWords(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(min / 60);
  return h ? `${h} h ${min % 60} min` : `${min} min`;
}

// When a cap with this reason frees up again: daily caps at the next UTC midnight, the monthly one
// on the first of next month (UTC). Empty for reasons that do not reset by themselves.
export function resetText(reason: RefusalReason, now: Date): string {
  if (DAILY.includes(reason)) {
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return `It resets at midnight UTC, in ${inWords(next - now.getTime())}.`;
  }
  if (reason === "user_month") {
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return `It resets on ${next.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} at midnight UTC.`;
  }
  return "";
}

const withReset = (r: { reason: RefusalReason; message: string }, now: Date) => [r.message, resetText(r.reason, now)].filter(Boolean).join(" ");

// One message for a state that stops every live run, or null. Shown above both forms.
export function accountBlock(me: Me | null, now: Date): string | null {
  if (!me) return null;
  const u = me.usage;
  if (!u) return me.unavailable ?? "The service cannot check its usage limits right now.";
  if (u.user.status === "suspended") return "This account is suspended, so it cannot run live audits or comparisons. The recorded example still works.";
  if (!u.aiEnabled) return "AI is switched off for the whole service right now. Audits run code-only (real scores, no AI debate) and comparisons are paused.";
  if (u.remaining.todayAudits <= 0)
    return `You have used all ${u.today.limitAudits} of today's audits. ${resetText("audits", now)} Until then the recorded example still works.`;
  if (!u.models.some((m) => m.enabled)) return "No AI model is available for your account yet. The service owner turns models on for your group; until then the recorded example still works.";
  return null;
}

export interface ModelOption {
  modelId: ModelId;
  disabled: boolean;
  why: string | null; // the plain reason it cannot be picked; null when it can
}

export interface ConfigOption {
  configId: ConfigId;
  disabled: boolean;
  why: string | null; // the plain reason it cannot be picked; null when it can
}

export interface AuditChoices {
  options: ModelOption[]; // only models enabled for the user's group (all of them before /api/me answers)
  configs: ConfigOption[]; // every config, each disabled when one of its models is off or would not fit
  defaultDisabled: boolean; // the service default would be refused outright, not run code-only
  defaultNote: string | null; // why the service default would be refused or run code-only
  block: string | null;
}

// The audit form's "AI model" select. Signed out or still loading: every model, none disabled
// (the server answers a signed-out submit with the sign-in panel).
export function auditChoices(me: Me | null, now: Date): AuditChoices {
  const block = accountBlock(me, now);
  const u = me?.usage;
  const all = (disabled: boolean) => ({
    options: MODEL_IDS.map((m) => ({ modelId: m, disabled, why: null })),
    configs: CONFIGS.map((c) => ({ configId: c.id, disabled, why: null })),
    defaultDisabled: false,
    defaultNote: null,
    block,
  });
  if (!me) return all(false);
  if (!u) return all(true);
  const configs = CONFIGS.map((c): ConfigOption => {
    const why = reserveWhy(u, estimateByModel(c.profile), "This audit", now);
    return { configId: c.id, disabled: why !== null || block !== null, why: block ? null : why };
  });
  const options = u.models
    .filter((m) => m.enabled)
    .map((m) => ({ modelId: m.modelId, disabled: !!m.refusal, why: m.refusal && !block ? withReset(m.refusal, now) : null }));
  const d = u.defaultProfile.refusal;
  const fatal = d?.reason === "suspended" || d?.reason === "model_disabled";
  return {
    options,
    configs,
    defaultDisabled: fatal,
    defaultNote: !d || block ? null : fatal ? d.message : `${withReset(d, now)} With the service default this audit would run code-only.`,
    block,
  };
}

// The user's own spend caps: a single model's refusal for these is re-checked against a config's
// smaller share. Any other refusal (audits, group or service pools, model off) still stops it.
const OWN_SPEND: readonly RefusalReason[] = ["user_spend", "user_month"];

function spendText(lead: string, need: number, left: Remaining, forWhat: string, now: Date): string {
  const reason = micros(left.todayUsd) <= micros(left.monthUsd) ? "user_spend" : "user_month";
  const leftUsd = Math.min(micros(left.todayUsd), micros(left.monthUsd));
  return `${lead} could cost up to ${dollars(need)}, more than the ${dollars(leftUsd)} left of your AI allowance${forWhat}. ${resetText(reason, now)}`;
}

// Why a run reserving this much per model (USD, estimateByModel) cannot start for the user, or
// null: every model must be enabled for the group, have no standing refusal beyond the user's own
// spend, and its share must fit what is left for that model and, summed, in total. The reservation
// itself still decides.
function reserveWhy(u: MeUsage, reserve: Partial<Record<ModelId, number>>, lead: string, now: Date): string | null {
  const shares = (Object.entries(reserve) as [ModelId, number][]).map(([m, usd]) => ({ m, need: Math.ceil(usd * 1_000_000), c: u.models.find((x) => x.modelId === m) }));
  for (const { m, c } of shares) {
    if (!c?.enabled) return `${MODELS[m].displayName} is not available for your account.`;
    if (c.refusal && !OWN_SPEND.includes(c.refusal.reason)) return withReset(c.refusal, now);
  }
  const total = shares.reduce((n, x) => n + x.need, 0);
  if (total > Math.min(micros(u.remaining.todayUsd), micros(u.remaining.monthUsd))) return spendText(lead, total, u.remaining, "", now);
  // The total fits the user's own allowance, so a share that does not fit is over that model's cap.
  for (const { m, need, c } of shares)
    if (need > Math.min(micros(c!.remaining.todayUsd), micros(c!.remaining.monthUsd))) return spendText(lead, need, c!.remaining, ` for ${MODELS[m].displayName}`, now);
  return null;
}

export interface CompareChoices {
  max: number; // how many configs one comparison may take
  options: ConfigOption[];
  picked: ConfigId[]; // the given picks minus any that cannot run, in CONFIGS order
  block: string | null; // nothing can be compared right now
}

// The compare checkboxes: every config, at most compare_max_models of them, and each one disabled
// when its models, together with the configs already picked, would not fit what is left today.
export function compareChoices(me: Me | null, wanted: ConfigId[], now: Date): CompareChoices {
  const u = me?.usage;
  const max = Math.min(CONFIGS.length, u?.compareMaxModels ?? CONFIGS.length);
  const block = accountBlock(me, now) ?? (max < 2 ? `Comparisons are limited to ${max} configuration right now, so there is nothing to compare.` : null);
  const ids = CONFIGS.map((c) => c.id);
  if (!me) return { max, options: ids.map((id) => ({ configId: id, disabled: !wanted.includes(id) && wanted.length >= max, why: null })), picked: ids.filter((id) => wanted.includes(id)), block };
  if (!u || block) return { max, options: ids.map((id) => ({ configId: id, disabled: true, why: null })), picked: [], block };

  const reserve = (picks: ConfigId[]) => compareEstimateByModel(picks.map(configProfile));
  // Drop picks that cannot run or are past the cap, in CONFIGS order.
  const picked: ConfigId[] = [];
  for (const id of ids)
    if (wanted.includes(id) && picked.length < max && picked.length < u.remaining.todayAudits && !reserveWhy(u, reserve([...picked, id]), "This comparison", now)) picked.push(id);

  const options = ids.map((id): ConfigOption => {
    if (picked.includes(id)) return { configId: id, disabled: false, why: null };
    if (picked.length >= max) return { configId: id, disabled: true, why: null }; // the legend states the cap
    const why =
      picked.length + 1 > u.remaining.todayAudits
        ? `Each configuration counts as one audit, and you have ${u.remaining.todayAudits} left today. ${resetText("audits", now)}`
        : reserveWhy(u, reserve([...picked, id]), picked.length ? "With the configurations already picked this comparison" : "This comparison", now);
    return { configId: id, disabled: why !== null, why };
  });
  return { max, options, picked, block };
}

export const modelName = (m: ModelId) => MODELS[m].displayName;

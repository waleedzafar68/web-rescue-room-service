// The signed-in user's side, as pure functions: the GET /api/me body, what is left of each
// allowance, when a cap resets, and which models and configs the audit form and the compare picker offer.
// Pure and client-safe (types only from the server library), so the route, the account page and
// both pickers share it and it is tested without a browser.

import type { ModelChoice, MyUsage, Verdict } from "@/lib/admin";
import type { RefusalReason } from "@/lib/limits";
import { CONFIGS, MODEL_IDS, MODELS, planKey, type ConfigId, type ModelId } from "@/lib/models";

// What is left of the user's own allowance. Group and service pools can still refuse a run; each
// model's `refusal` and each set of configs' `plans` verdict (the reservation's own check) cover those.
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
export function resetText(reason: Verdict["reason"], now: Date): string {
  if ((DAILY as readonly string[]).includes(reason)) {
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return `It resets at midnight UTC, in ${inWords(next - now.getTime())}.`;
  }
  if (reason === "user_month") {
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return `It resets on ${next.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} at midnight UTC.`;
  }
  return "";
}

// A verdict's message, and when the cap resets unless waiting would not help (a run over the whole cap).
export const withReset = (r: Verdict, now: Date) => [r.message, r.resets ? resetText(r.reason, now) : ""].filter(Boolean).join(" ");

const UNAVAILABLE = "No AI provider is available for this model right now (none is configured here, or its balance is used up), so an audit with it would run code-only.";

// The server's verdict for running these configs (an audit of one, a comparison of several), with
// when it resets; null when it would start. A set past compare_max_models has no verdict: the
// pickers cap the count themselves.
const planWhy = (u: MeUsage, ids: ConfigId[], now: Date): string | null => {
  const v = u.plans[planKey(ids)];
  return v ? withReset(v, now) : null;
};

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
    const why = planWhy(u, [c.id], now);
    return { configId: c.id, disabled: why !== null || block !== null, why: block ? null : why };
  });
  const options = u.models
    .filter((m) => m.enabled)
    .map((m) => {
      const why = m.refusal ? withReset(m.refusal, now) : m.available ? null : UNAVAILABLE;
      return { modelId: m.modelId, disabled: why !== null, why: block ? null : why };
    });
  const d = u.defaultProfile.refusal;
  const fatal = d?.reason === "suspended" || d?.reason === "model_disabled";
  const note = d
    ? fatal
      ? d.message
      : `${withReset(d, now)} With the service default this audit would run code-only.`
    : u.defaultProfile.available
      ? null
      : "No AI provider is available for the service default right now, so with it this audit would run code-only.";
  return { options, configs, defaultDisabled: fatal, defaultNote: block ? null : note, block };
}

export interface CompareChoices {
  max: number; // how many configs one comparison may take
  options: ConfigOption[];
  picked: ConfigId[]; // the given picks minus any that cannot run, in CONFIGS order
  block: string | null; // nothing can be compared right now
}

// The compare checkboxes: every config, at most compare_max_models of them, and each one disabled
// when, together with the configs already picked, the server's verdict for that set refuses it.
export function compareChoices(me: Me | null, wanted: ConfigId[], now: Date): CompareChoices {
  const u = me?.usage;
  const max = Math.min(CONFIGS.length, u?.compareMaxModels ?? CONFIGS.length);
  const block = accountBlock(me, now) ?? (max < 2 ? `Comparisons are limited to ${max} configuration right now, so there is nothing to compare.` : null);
  const ids = CONFIGS.map((c) => c.id);
  if (!me) return { max, options: ids.map((id) => ({ configId: id, disabled: !wanted.includes(id) && wanted.length >= max, why: null })), picked: ids.filter((id) => wanted.includes(id)), block };
  if (!u || block) return { max, options: ids.map((id) => ({ configId: id, disabled: true, why: null })), picked: [], block };

  // Drop picks that cannot run or are past the cap, in CONFIGS order.
  const picked: ConfigId[] = [];
  for (const id of ids) if (wanted.includes(id) && picked.length < max && picked.length < u.remaining.todayAudits && !planWhy(u, [...picked, id], now)) picked.push(id);

  const options = ids.map((id): ConfigOption => {
    if (picked.includes(id)) return { configId: id, disabled: false, why: null };
    if (picked.length >= max) return { configId: id, disabled: true, why: null }; // the legend states the cap
    const why =
      picked.length + 1 > u.remaining.todayAudits
        ? `Each configuration counts as one audit, and you have ${u.remaining.todayAudits} left today. ${resetText("audits", now)}`
        : (() => {
            const why = planWhy(u, [...picked, id], now);
            return why && picked.length ? `With the configurations already picked: ${why}` : why;
          })();
    return { configId: id, disabled: why !== null, why };
  });
  return { max, options, picked, block };
}

export const modelName = (m: ModelId) => MODELS[m].displayName;

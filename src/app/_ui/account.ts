// The signed-in user's side, as pure functions: the GET /api/me body, what is left of each
// allowance, when a cap resets, and which models the audit form and the compare picker offer.
// Pure and client-safe (types only from the server library), so the route, the account page and
// both pickers share it and it is tested without a browser.

import type { ModelChoice, MyUsage } from "@/lib/admin";
import type { RefusalReason } from "@/lib/limits";
import { MODEL_IDS, MODELS, type ModelId } from "@/lib/models";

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

export interface AuditChoices {
  options: ModelOption[]; // only models enabled for the user's group (all of them before /api/me answers)
  defaultDisabled: boolean; // the service default would be refused outright, not run code-only
  defaultNote: string | null; // why the service default would be refused or run code-only
  block: string | null;
}

// The audit form's "AI model" select. Signed out or still loading: every model, none disabled
// (the server answers a signed-out submit with the sign-in panel).
export function auditChoices(me: Me | null, now: Date): AuditChoices {
  const block = accountBlock(me, now);
  const u = me?.usage;
  if (!me) return { options: MODEL_IDS.map((m) => ({ modelId: m, disabled: false, why: null })), defaultDisabled: false, defaultNote: null, block };
  if (!u) return { options: MODEL_IDS.map((m) => ({ modelId: m, disabled: true, why: null })), defaultDisabled: false, defaultNote: null, block };
  const options = u.models
    .filter((m) => m.enabled)
    .map((m) => ({ modelId: m.modelId, disabled: !!m.refusal, why: m.refusal && !block ? withReset(m.refusal, now) : null }));
  const d = u.defaultProfile.refusal;
  const fatal = d?.reason === "suspended" || d?.reason === "model_disabled";
  return {
    options,
    defaultDisabled: fatal,
    defaultNote: !d || block ? null : fatal ? d.message : `${withReset(d, now)} With the service default this audit would run code-only.`,
    block,
  };
}

export interface CompareChoices {
  max: number; // how many models one comparison may take
  options: ModelOption[];
  picked: ModelId[]; // the given picks minus any that cannot run
  block: string | null; // nothing can be compared right now
}

// The compare checkboxes: models enabled for the group, at most compare_max_models, and each one
// disabled when it, together with the models already picked, would not fit what is left today.
export function compareChoices(me: Me | null, wanted: ModelId[], now: Date): CompareChoices {
  const u = me?.usage;
  const max = Math.min(4, u?.compareMaxModels ?? 4);
  const block = accountBlock(me, now) ?? (max < 2 ? `Comparisons are limited to ${max} model right now, so there is nothing to compare.` : null);
  if (!me) return { max, options: MODEL_IDS.map((m) => ({ modelId: m, disabled: !wanted.includes(m) && wanted.length >= max, why: null })), picked: wanted, block };
  if (!u || block) return { max, options: (u?.models.filter((m) => m.enabled).map((m) => m.modelId) ?? MODEL_IDS).map((m) => ({ modelId: m, disabled: true, why: null })), picked: [], block };

  const visible = u.models.filter((m) => m.enabled);
  const byId = new Map(visible.map((m) => [m.modelId, m]));
  // Drop picks that are hidden, refused, or past the cap, in the registry's order.
  const picked: ModelId[] = [];
  for (const m of MODEL_IDS) if (wanted.includes(m) && byId.get(m) && !byId.get(m)!.refusal && picked.length < max) picked.push(m);

  const usdLeft = Math.min(micros(u.remaining.todayUsd), micros(u.remaining.monthUsd));
  const held = picked.reduce((n, m) => n + micros(byId.get(m)!.estimateUsd), 0);
  const options = visible.map((m): ModelOption => {
    const on = picked.includes(m.modelId);
    let why: string | null = null;
    if (m.refusal) why = withReset(m.refusal, now);
    else if (!on && picked.length >= max) why = null; // the legend states the cap
    else if (!on && picked.length + 1 > u.remaining.todayAudits)
      why = `Each model counts as one audit, and you have ${u.remaining.todayAudits} left today. ${resetText("audits", now)}`;
    else if (!on && held + micros(m.estimateUsd) > usdLeft)
      why = `With the models already picked this could cost up to ${dollars(held + micros(m.estimateUsd))}, more than the ${dollars(usdLeft)} left of your AI allowance. ${resetText(micros(u.remaining.todayUsd) <= micros(u.remaining.monthUsd) ? "user_spend" : "user_month", now)}`;
    return { modelId: m.modelId, disabled: !!m.refusal || (!on && (picked.length >= max || why !== null)), why };
  });
  return { max, options, picked, block };
}

export const modelName = (m: ModelId) => MODELS[m].displayName;

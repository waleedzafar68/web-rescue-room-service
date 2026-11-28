// The comparison engine (docs/ARCHITECTURE.md "Service: models, cost and quotas"): one URL, one to
// four models, the full interpret -> critic -> chair pipeline once per model, each model used for
// both rooms and judge. The page fetch, PSI and every room's collect step run once and are shared,
// so every model interprets identical facts. Runs go in parallel and every event carries its model
// id. Quotas are reserved before any spend (a comparison of N models counts as N audits) and
// settled with the real cost afterwards, so the route and the benchmark script get the same guard.

import type { AuditRoomId, CompareStreamEvent, Fact, RunUsageSummary } from "./contracts";
import type { PageOutcome } from "./collect/page";
import { budgetExhausted, flagBudgetExhausted, quotaLimits, reserve, settle, type QuotaRefusal } from "./guard";
import { createLlmClient, type LlmRunClient } from "./llm";
import { isModelId, MODELS, runEstimateUsd, type ModelId, type ModelProfile } from "./models";
import { DEFAULT_DEPS, runAudit, type AuditDeps } from "./pipeline";

export const MAX_COMPARE_MODELS = 4;

export interface ComparisonOptions {
  url: string; // already normalised by the guard
  models: ModelId[]; // 1 to 4, distinct
  userId: string; // quotas are counted against this user
  signal: AbortSignal;
  emit: (e: CompareStreamEvent) => void;
  deps?: Partial<AuditDeps>;
  // Test seam: the run client for one model. Default createLlmClient with that model for both roles.
  llmFor?: (profile: ModelProfile, signal: AbortSignal) => LlmRunClient;
}

export interface ComparisonResult {
  ok: boolean; // false when refused before any run started (one fatal error event was emitted)
  totalUsd: number;
  usage: Partial<Record<ModelId, RunUsageSummary>>;
}

// The models a request body names, or null when it is not 1 to 4 distinct known ids.
export function parseModels(v: unknown): ModelId[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_COMPARE_MODELS || !v.every(isModelId)) return null;
  return new Set(v).size === v.length ? v : null;
}

// The refusal states the limit, so the visitor knows what to change.
function quotaText(reason: QuotaRefusal, runs: number, estimateUsd: number): string {
  const l = quotaLimits();
  if (reason === "audits")
    return `You have used today's audits: the limit is ${l.auditsPerUser} a day, and each model in a comparison counts as one, so this one needs ${runs}.`;
  if (reason === "user_spend")
    return `This comparison could cost up to $${estimateUsd.toFixed(2)}, more than is left of your $${l.userUsd.toFixed(2)} daily AI allowance. Compare fewer or cheaper models, or try again tomorrow.`;
  if (reason === "store") return "The service cannot check its usage limits right now, so the comparison did not start. Try again later.";
  return `The service's $${l.globalUsd.toFixed(2)} daily AI budget is used up. Try again tomorrow.`;
}

export async function runComparison(opts: ComparisonOptions): Promise<ComparisonResult> {
  const refuse = (code: "quota_exceeded" | "model_unavailable", message: string): ComparisonResult => {
    opts.emit({ type: "error", t: 0, code, message, fatal: true });
    return { ok: false, totalUsd: 0, usage: {} };
  };
  const models = parseModels(opts.models);
  if (!models) return refuse("model_unavailable", `Choose one to ${MAX_COMPARE_MODELS} different models to compare.`);

  const profiles = models.map((m): ModelProfile => ({ rooms: m, judge: m }));
  const clients = profiles.map(
    (p) => opts.llmFor?.(p, opts.signal) ?? createLlmClient({ profile: p, signal: opts.signal, onBudgetExceeded: flagBudgetExhausted }),
  );
  // A comparison is only worth running with every model live; code-only runs would all be the same.
  for (const [i, m] of models.entries()) {
    if (!clients[i].available || (await budgetExhausted(MODELS[m].provider)))
      return refuse("model_unavailable", `${MODELS[m].displayName} is not available right now, so the comparison did not start.`);
  }
  const estimate = profiles.reduce((n, p) => n + runEstimateUsd(p), 0);
  const quota = await reserve(opts.userId, models.length, estimate);
  if (!quota.ok) return refuse("quota_exceeded", quotaText(quota.reason, models.length, estimate));

  // Shared across every model: one PSI call, one page fetch (and with it one memoised fetcher), one
  // collect per room. Rooms' collect never reads ctx.siteType, so the first run's context serves all.
  const d: AuditDeps = { ...DEFAULT_DEPS, ...opts.deps };
  const shared = AbortSignal.any([opts.signal, AbortSignal.timeout(d.runDeadlineMs)]);
  const psi = d.runPsi(opts.url, shared);
  let page: Promise<PageOutcome> | undefined;
  const collected = new Map<AuditRoomId, Promise<Fact[]>>();
  const deps: Partial<AuditDeps> = {
    ...d,
    runPsi: () => psi,
    buildPage: async (url, extras) => {
      page ??= d.buildPage(url, { psi, siteType: extras.siteType, signal: shared });
      const p = await page;
      return p.ok ? { ok: true, ctx: { ...p.ctx, siteType: extras.siteType, signal: extras.signal } } : p;
    },
    rooms: d.rooms.map((room) => ({
      ...room,
      collect: (ctx) => {
        if (!collected.has(room.id)) collected.set(room.id, room.collect(ctx));
        return collected.get(room.id)!;
      },
    })),
  };

  try {
    await Promise.all(
      models.map((model, i) =>
        runAudit({ url: opts.url, mode: "live", llm: clients[i], signal: opts.signal, emit: (e) => opts.emit({ ...e, model }), deps }),
      ),
    );
  } finally {
    // Settle even when the visitor left mid-run: what was spent is spent. close() stops any call
    // still queued and counts the ones in flight at their worst case.
    await settle(quota.reservation, clients.reduce((n, c) => n + c.close(), 0));
  }
  const usage = Object.fromEntries(models.map((m, i) => [m, clients[i].summary()]));
  return { ok: true, totalUsd: clients.reduce((n, c) => n + c.summary().totalUsd, 0), usage };
}

// The comparison engine (docs/ARCHITECTURE.md "Service: models, cost and quotas"): one URL, one to
// four models, the full interpret -> critic -> chair pipeline once per model, each model used for
// both rooms and judge. The page fetch, PSI and every room's collect step run once and are shared,
// so every model interprets identical facts. Runs go in parallel and every event carries its model
// id. The ledger reserves the worst case before any spend (a comparison of N models counts as N
// audits) and settles the real cost afterwards, so the route and the benchmark script get the same
// guard.

import type { AuditRoomId, CompareStreamEvent, Fact, RunUsageSummary } from "./contracts";
import type { PageOutcome } from "./collect/page";
import type { Actor } from "./audit-log";
import { getDb, type Db } from "./db";
import { budgetExhausted, flagBudgetExhausted } from "./guard";
import { refusalText, type Refusal } from "./limits";
import { reserveRun, settleRun, settlementOf } from "./ledger";
import { createLlmClient, type LlmRunClient } from "./llm";
import { isModelId, MODELS, runEstimateUsd, type ModelId, type ModelProfile } from "./models";
import { DEFAULT_DEPS, runAudit, type AuditDeps } from "./pipeline";

export const MAX_COMPARE_MODELS = 4;

export interface ComparisonOptions {
  url: string; // already normalised by the guard
  models: ModelId[]; // 1 to 4, distinct
  userId: string; // quotas are counted against this user
  signal: AbortSignal;
  db?: Db | null; // the ledger; default getDb(). Without one the comparison is refused.
  actor?: Actor; // request id and IP hash for audit-log rows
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
function quotaText(r: Refusal, runs: number): string {
  if (r.reason === "audits") return `${refusalText(r)} This comparison needs ${runs}.`;
  if (r.reason === "user_spend" || r.reason === "user_month") return `${refusalText(r)} Compare fewer or cheaper models, or try again later.`;
  if (r.reason === "store") return `${refusalText(r)} The comparison did not start. Try again later.`;
  if (r.reason === "ai_disabled") return `${refusalText(r)} Comparisons need AI, so this one did not start.`;
  return r.reason === "group_spend" || r.reason === "global_spend" ? `${refusalText(r)} Try again tomorrow.` : refusalText(r);
}

export async function runComparison(opts: ComparisonOptions): Promise<ComparisonResult> {
  const refuse = (code: "quota_exceeded" | "model_unavailable" | "forbidden", message: string): ComparisonResult => {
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
  const db = opts.db === undefined ? getDb() : opts.db;
  const quota = await reserveRun(db, {
    userId: opts.userId,
    kind: "compare",
    url: opts.url,
    models,
    estimateUsd: Object.fromEntries(profiles.map((p) => [p.rooms, runEstimateUsd(p)])),
    actor: opts.actor,
  });
  if (!quota.ok) {
    const r = quota.refusal;
    if (r.reason === "suspended") return refuse("forbidden", refusalText(r));
    if (r.reason === "model_disabled") return refuse("model_unavailable", `${refusalText(r)} The comparison did not start.`);
    return refuse("quota_exceeded", quotaText(r, models.length));
  }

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

  let failed: string | null = "internal";
  try {
    await Promise.all(
      models.map((model, i) =>
        runAudit({ url: opts.url, mode: "live", llm: clients[i], signal: opts.signal, emit: (e) => opts.emit({ ...e, model }), deps }),
      ),
    );
    failed = opts.signal.aborted ? "aborted" : null;
  } finally {
    // Settle even when the visitor left mid-run: what was spent is spent. close() stops any call
    // still queued and counts the ones in flight at their worst case.
    for (const c of clients) c.close();
    await settleRun(db, quota.reservation, { status: failed ? "failed" : "done", errorCode: failed, byModel: settlementOf(clients) });
  }
  const usage = Object.fromEntries(models.map((m, i) => [m, clients[i].summary()]));
  return { ok: true, totalUsd: clients.reduce((n, c) => n + c.summary().totalUsd, 0), usage };
}

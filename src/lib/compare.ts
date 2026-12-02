// The comparison engine (docs/ARCHITECTURE.md "Service: models, cost and quotas"): one URL, one to
// five entries, the full interpret -> critic -> chair pipeline once per entry. Each entry is a named
// profile (a config from CONFIGS, or one model for both roles). The page fetch, PSI and every
// room's collect step run once and are shared, so every entry interprets identical facts. Runs go
// in parallel and every event carries its entry id. The ledger reserves the worst case per model
// before any spend (a comparison of N entries counts as N audits) and settles the real cost
// afterwards, so the route and the benchmark script get the same guard.

import type { AuditRoomId, CompareStreamEvent, Fact, RunUsageSummary } from "./contracts";
import type { PageOutcome } from "./collect/page";
import { recordRequest } from "./analytics";
import type { Actor } from "./audit-log";
import { getDb, type Db } from "./db";
import { budgetExhausted, flagBudgetExhausted } from "./guard";
import { refusalText, type Refusal } from "./limits";
import { reserveRun, settleRun, settlementOf } from "./ledger";
import { createLlmClient, type LlmRunClient } from "./llm";
import { compareEstimateByModel, CONFIGS, isConfigId, isModelId, MAX_COMPARE_ENTRIES, modelConfig, modelsOf, parseProfile, providersOf, type ModelConfig, type ModelId, type ModelProfile } from "./models";
import { DEFAULT_DEPS, runAudit, type AuditDeps } from "./pipeline";

export interface ComparisonOptions {
  url: string; // already normalised by the guard
  entries: ModelConfig[]; // 1 to MAX_COMPARE_ENTRIES, distinct ids
  userId: string; // quotas are counted against this user
  signal: AbortSignal;
  db?: Db | null; // the ledger; default getDb(). Without one the comparison is refused.
  actor?: Actor; // request id and IP hash for audit-log rows
  emit: (e: CompareStreamEvent) => void;
  deps?: Partial<AuditDeps>;
  // Test seam: the run client for one entry. Default createLlmClient with the entry's profile.
  llmFor?: (profile: ModelProfile, signal: AbortSignal) => LlmRunClient;
}

export interface ComparisonResult {
  ok: boolean; // false when refused before any run started (one fatal error event was emitted)
  totalUsd: number;
  usage: Record<string, RunUsageSummary>; // by entry id
}

const distinct = (v: unknown, known: (x: unknown) => boolean): v is string[] =>
  Array.isArray(v) && v.length >= 1 && v.length <= MAX_COMPARE_ENTRIES && v.every(known) && new Set(v).size === v.length;

// The entries a request body names: configs (ConfigIds), else the older models (ModelIds, each one
// model for both roles). null when the list is not 1 to 5 distinct known ids.
export function parseEntries(body: { configs?: unknown; models?: unknown }): ModelConfig[] | null {
  if (body.configs !== undefined) return distinct(body.configs, isConfigId) ? body.configs.map((id) => CONFIGS.find((c) => c.id === id)!) : null;
  return distinct(body.models, isModelId) ? body.models.map((m) => modelConfig(m as ModelId)) : null;
}

// The refusal states the limit, so the visitor knows what to change.
function quotaText(r: Refusal, runs: number): string {
  if (r.reason === "audits") return `${refusalText(r)} This comparison needs ${runs}.`;
  if (r.reason === "user_spend" || r.reason === "user_month") return `${refusalText(r)} Compare fewer or cheaper options, or try again later.`;
  if (r.reason === "store") return `${refusalText(r)} The comparison did not start. Try again later.`;
  if (r.reason === "ai_disabled") return `${refusalText(r)} Comparisons need AI, so this one did not start.`;
  return r.reason === "group_spend" || r.reason === "global_spend" ? `${refusalText(r)} Try again tomorrow.` : refusalText(r);
}

export async function runComparison(opts: ComparisonOptions): Promise<ComparisonResult> {
  const entries = opts.entries;
  const db = opts.db === undefined ? getDb() : opts.db;
  const models = [...new Set(entries.flatMap((e) => modelsOf(e.profile)))];
  // Exactly one analytics row per comparison (src/lib/analytics.ts): a throw before the run's own
  // record still leaves one, as failed. Compare keeps no event list, so no run_results.
  const at = new Date();
  let recorded = false;
  let runId: string | null = null;
  const record = (outcome: "live" | "refused" | "failed", runId?: string | null) => {
    recorded = true;
    return recordRequest(db, { at, kind: "compare", url: opts.url, userId: opts.userId, visitor: null, models, outcome, runId });
  };
  const refuse = async (code: "quota_exceeded" | "model_unavailable" | "forbidden", message: string, runId?: string): Promise<ComparisonResult> => {
    await record("refused", runId);
    opts.emit({ type: "error", t: 0, code, message, fatal: true });
    return { ok: false, totalUsd: 0, usage: {} };
  };
  try {
    const ids = new Set(entries.map((e) => e.id));
    if (!entries.length || entries.length > MAX_COMPARE_ENTRIES || ids.size !== entries.length || !entries.every((e) => parseProfile(e.profile)))
      return refuse("model_unavailable", `Choose one to ${MAX_COMPARE_ENTRIES} different options to compare.`);

    const clients = entries.map(
      (e) => opts.llmFor?.(e.profile, opts.signal) ?? createLlmClient({ profile: e.profile, signal: opts.signal, onBudgetExceeded: flagBudgetExhausted }),
    );
    // A comparison is only worth running with every entry live; code-only runs would all be the same.
    for (const [i, e] of entries.entries()) {
      const exhausted = await Promise.all(providersOf(e.profile).map(budgetExhausted));
      if (!clients[i].available || exhausted.some(Boolean)) return refuse("model_unavailable", `${e.label} is not available right now, so the comparison did not start.`);
    }
    const quota = await reserveRun(db, {
      userId: opts.userId,
      kind: "compare",
      url: opts.url,
      models,
      units: entries.length,
      // A per-model audits cap counts every entry that uses the model.
      unitsByModel: entries.flatMap((e) => modelsOf(e.profile)).reduce<Partial<Record<ModelId, number>>>((n, m) => ({ ...n, [m]: (n[m] ?? 0) + 1 }), {}),
      // Each entry's run client holds its own estimateByModel shares, so no model spends past this.
      estimateUsd: compareEstimateByModel(entries.map((e) => e.profile)),
      actor: opts.actor,
    });
    if (!quota.ok) {
      const r = quota.refusal;
      if (r.reason === "suspended") return refuse("forbidden", refusalText(r), quota.runId);
      if (r.reason === "model_disabled") return refuse("model_unavailable", `${refusalText(r)} The comparison did not start.`, quota.runId);
      return refuse("quota_exceeded", quotaText(r, entries.length), quota.runId);
    }
    runId = quota.reservation.runId;

    // Shared across every entry: one PSI call, one page fetch (and with it one memoised fetcher), one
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
    const fatal = new Map<string, string>(); // entry id -> the code of its fatal error
    try {
      await Promise.all(
        entries.map((entry, i) =>
          runAudit({
            url: opts.url,
            mode: "live",
            llm: clients[i],
            signal: opts.signal,
            emit: (e) => {
              if (e.type === "error" && e.fatal && !fatal.has(entry.id)) fatal.set(entry.id, e.code);
              opts.emit({ ...e, entry: entry.id });
            },
            deps,
          }),
        ),
      );
      // Failed when every entry ended fatally (the site unreachable, say), with the first entry's code.
      failed = opts.signal.aborted ? "aborted" : fatal.size === entries.length ? fatal.get(entries[0].id)! : null;
    } finally {
      // Settle even when the visitor left mid-run: what was spent is spent. close() stops any call
      // still queued and counts the ones in flight at their worst case.
      for (const c of clients) c.close();
      // An unreachable site compared nothing, so it does not use up the day's audits.
      await settleRun(db, quota.reservation, { status: failed ? "failed" : "done", errorCode: failed, byModel: settlementOf(clients), uncounted: failed === "unreachable" });
      await record(failed ? "failed" : "live", quota.reservation.runId);
    }
    const usage = Object.fromEntries(entries.map((e, i) => [e.id, clients[i].summary()]));
    return { ok: true, totalUsd: clients.reduce((n, c) => n + c.summary().totalUsd, 0), usage };
  } finally {
    if (!recorded) await record("failed", runId);
  }
}

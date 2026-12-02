// The spend ledger on Postgres (tables runs and run_model_costs), replacing the Upstash counters.
// reserveRun takes a run's worst-case cost before any model call and settleRun replaces it with
// LlmRunClient.close()'s amount (spend so far plus calls in flight at their worst case) afterwards.
// Never fails open: without a database a reservation that would spend is refused ("store"), and
// on any database error every reservation is, code-only audits included, since they could not be
// counted against the audits cap. Every reservation takes a transaction-scoped advisory lock on its user, and a
// live one also the one service-wide lock, so concurrent reservations are checked one at a time
// against the user's caps and, when they spend, against the shared group and service pools.

import "server-only";
import { writeAudit, type Actor } from "./audit-log";
import type { Db, Q } from "./db";
import { checkRun, resolve, SPEND_REFUSALS, type LimitRow, type Refusal, type RunPolicy, type UsageSnapshot } from "./limits";
import type { LlmRunClient } from "./llm";
import { isModelId, type ModelId } from "./models";
import { formatUsd, microsUp, parseUsd, type Micros } from "./money";

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

export interface UserState {
  status: "active" | "suspended";
  groupId: string;
}

// Insert a user into the new-user group (settings.new_user_group_id, else the default group).
// true when this call created the row; it then writes the "user.first_seen" audit row.
async function insertUser(q: Q, id: string, email: string | null, actor: Actor): Promise<boolean> {
  const rows = await q`
    insert into users (id, email, group_id)
    select ${id}, ${email}, coalesce(
      (select g.id from groups g join settings s on s.key = 'new_user_group_id'
        where jsonb_typeof(s.value) = 'string' and g.id::text = s.value #>> '{}'),
      (select id from groups where is_default))
    on conflict (id) do nothing
    returning group_id::text as group_id`;
  if (!rows.length) return false;
  await writeAudit(q, actor, { action: "user.first_seen", targetType: "user", targetId: id, after: { groupId: rows[0].group_id, status: "active" } });
  return true;
}

async function userState(q: Q, id: string): Promise<UserState | null> {
  const [r] = await q`select status, group_id::text as group_id from users where id = ${id}`;
  return r ? { status: r.status, groupId: r.group_id } : null;
}

// The user's row, created on first sight. Used inside a reservation and by the account page.
export async function ensureUser(q: Q, id: string, actor: Actor = { type: "user", id }): Promise<UserState> {
  const s = await userState(q, id);
  if (s) return s;
  await insertUser(q, id, null, actor);
  return (await userState(q, id))!;
}

const TOUCH_EVERY_MS = 60_000;
const touchedAt = new Map<string, number>(); // user id -> when this instance last refreshed last_seen_at

// Called by getUser on every authenticated request: refreshes last_seen_at (at most once a minute
// per instance), and on the first one
// stores the user in the new-user group and audit-logs "user.first_seen". The email is looked up
// (Clerk's Backend API) only then, or on the first visit after an admin placed the user before they
// were seen (that row has no email and last_seen_at still equal to created_at).
export async function touchUser(db: Db, id: string, email: () => Promise<string | null>, actor: Actor = { type: "user", id }): Promise<UserState> {
  // A user seen in the last minute is only read: concurrent updates of one row queue on its row
  // lock, each holding a pool connection, so a burst of requests would stall everyone else's.
  if (Date.now() - (touchedAt.get(id) ?? -Infinity) < TOUCH_EVERY_MS) {
    const s = await userState(db, id);
    if (s) return s;
  }
  if (touchedAt.size > 10_000) touchedAt.clear();
  touchedAt.set(id, Date.now());
  const [r] = await db`
    with prev as (select id, email is null and last_seen_at = created_at as fill from users where id = ${id})
    update users u set last_seen_at = now() from prev where u.id = prev.id
    returning u.status, u.group_id::text as group_id, prev.fill`;
  if (r) {
    const address = r.fill ? await email().catch(() => null) : null;
    if (address) await db`update users set email = ${address} where id = ${id} and email is null`;
    return { status: r.status, groupId: r.group_id };
  }
  const address = await email().catch(() => null);
  await db.begin((tx) => insertUser(tx, id, address, actor));
  return (await userState(db, id))!;
}

// ---------------------------------------------------------------------------------------------
// Policy and usage
// ---------------------------------------------------------------------------------------------

export interface Settings {
  aiEnabled: boolean; // the kill switch: false makes every audit code-only and refuses comparisons
  compareMaxModels: number; // entries one comparison may take, 1 to 5
  newUserGroupId: string | null; // null: the default group
}

export const DEFAULT_SETTINGS: Settings = { aiEnabled: true, compareMaxModels: 4, newUserGroupId: null };

export async function readSettings(q: Q): Promise<Settings> {
  const rows = await q`select key, value from settings`;
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    aiEnabled: typeof v.ai_enabled === "boolean" ? v.ai_enabled : DEFAULT_SETTINGS.aiEnabled,
    compareMaxModels: Number.isInteger(v.compare_max_models) ? v.compare_max_models : DEFAULT_SETTINGS.compareMaxModels,
    newUserGroupId: typeof v.new_user_group_id === "string" ? v.new_user_group_id : null,
  };
}

const usdOrNull = (s: string | null): Micros | null => (s === null ? null : parseUsd(s));

// The global rows and, with a group, that group's rows. Rows for a model no longer in the registry
// are ignored.
export async function readLimitRows(q: Q, groupId: string | null): Promise<LimitRow[]> {
  const rows = await q`
    select scope, group_id::text as group_id, model_id, enabled, audits_per_user_day,
           usd_per_user_day::text as usd_per_user_day, usd_per_user_month::text as usd_per_user_month,
           usd_total_day::text as usd_total_day, deep_audits_per_user_day
    from limits where scope = 'global' or group_id = ${groupId}::uuid`;
  return rows
    .filter((r) => r.model_id === null || isModelId(r.model_id))
    .map((r) => ({
      scope: r.scope,
      groupId: r.group_id,
      modelId: r.model_id,
      enabled: r.enabled,
      auditsPerUserDay: r.audits_per_user_day,
      usdPerUserDay: usdOrNull(r.usd_per_user_day),
      usdPerUserMonth: usdOrNull(r.usd_per_user_month),
      usdTotalDay: usdOrNull(r.usd_total_day),
      deepAuditsPerUserDay: r.deep_audits_per_user_day,
    }));
}

// UTC day and month starts as ISO strings.
export function periods(at: Date): { day: string; month: string } {
  const iso = at.toISOString();
  return { day: `${iso.slice(0, 10)}T00:00:00.000Z`, month: `${iso.slice(0, 7)}-01T00:00:00.000Z` };
}

// Spend counts a settled run's cost, or its reservation while it runs; refused runs count nothing.
// Reads today's runs for everyone and this month's for the user only, so the reservation lock is
// held for one day's rows, not the whole month's.
export async function usageSnapshot(q: Q, userId: string, groupId: string, at: Date): Promise<UsageSnapshot> {
  const { day, month } = periods(at);
  const [t] = await q`
    select
      coalesce(sum(spend) filter (where user_id = ${userId} and started_at >= ${day}::timestamptz), 0)::text as user_day,
      coalesce(sum(spend) filter (where user_id = ${userId}), 0)::text as user_month,
      coalesce(sum(units) filter (where user_id = ${userId} and started_at >= ${day}::timestamptz), 0)::int as user_audits,
      coalesce(sum(spend) filter (where group_id = ${groupId}::uuid and started_at >= ${day}::timestamptz), 0)::text as group_day,
      coalesce(sum(spend) filter (where started_at >= ${day}::timestamptz), 0)::text as global_day,
      coalesce(count(*) filter (where user_id = ${userId} and kind = 'deep' and units > 0 and started_at >= ${day}::timestamptz), 0)::int as user_deep
    from (select user_id, group_id, started_at, units, kind, coalesce(cost_usd, reserved_usd) as spend
          from runs where status <> 'refused'
            and (started_at >= ${day}::timestamptz or (user_id = ${userId} and started_at >= ${month}::timestamptz))) r`;
  const per = await q`
    select c.model_id,
      coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)) filter (where r.user_id = ${userId} and r.started_at >= ${day}::timestamptz), 0)::text as user_day,
      coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)) filter (where r.user_id = ${userId}), 0)::text as user_month,
      coalesce(sum(c.units) filter (where r.user_id = ${userId} and r.started_at >= ${day}::timestamptz), 0)::int as user_audits,
      coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)) filter (where r.group_id = ${groupId}::uuid and r.started_at >= ${day}::timestamptz), 0)::text as group_day,
      coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)) filter (where r.started_at >= ${day}::timestamptz), 0)::text as global_day
    from run_model_costs c join runs r on r.id = c.run_id
    where r.status <> 'refused'
      and (r.started_at >= ${day}::timestamptz or (r.user_id = ${userId} and r.started_at >= ${month}::timestamptz))
    group by c.model_id`;
  const snap: UsageSnapshot = {
    user: { dayMicros: parseUsd(t.user_day), monthMicros: parseUsd(t.user_month), dayAudits: t.user_audits, byModel: {}, dayDeep: t.user_deep },
    group: { dayMicros: parseUsd(t.group_day), byModel: {} },
    global: { dayMicros: parseUsd(t.global_day), byModel: {} },
  };
  for (const r of per) {
    if (!isModelId(r.model_id)) continue;
    snap.user.byModel[r.model_id] = { dayMicros: parseUsd(r.user_day), monthMicros: parseUsd(r.user_month), dayAudits: r.user_audits };
    snap.group.byModel[r.model_id] = parseUsd(r.group_day);
    snap.global.byModel[r.model_id] = parseUsd(r.global_day);
  }
  return snap;
}

// Whether every model is enabled for the group, by the limits' enabled rule: checked before a cached
// run is replayed, since a replay makes no reservation. false on a database error.
export async function modelsEnabled(q: Q, groupId: string, models: ModelId[]): Promise<boolean> {
  try {
    const rows = await readLimitRows(q, groupId);
    return models.every((m) => resolve(rows, groupId, m, "enabled").value);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Reserve and settle
// ---------------------------------------------------------------------------------------------

export interface ReserveRequest {
  userId: string;
  kind: "audit" | "compare" | "deep";
  url: string;
  models: ModelId[]; // the models the request uses (an audit's profile models, or every compared entry's)
  units?: number; // compare only: the entries compared (default models.length); each counts as one audit
  unitsByModel?: Partial<Record<ModelId, number>>; // compare only: per model, the entries that use it (default 1)
  // Worst case per model (estimateByModel, summed per model for a comparison); {} for a code-only run.
  estimateUsd: Partial<Record<ModelId, number>>;
  // Audits only: a spend refusal (kill switch, a spend cap, the store) becomes a code-only run.
  codeOnlyFallback?: boolean;
  deepAllowed?: boolean; // deep only: an allow-listed admin skips the deep audit count (not the spend caps)
  actor?: Actor; // for audit-log rows; default the user
  at?: Date;
}

export interface Reservation {
  runId: string | null; // null when nothing was recorded (no database)
  mode: "live" | "code-only";
  downgradedBy: Refusal | null; // why a live audit became code-only
  reserved: Partial<Record<ModelId, Micros>>;
}

// runId on a refusal: the refused runs row, when one was written (not past MAX_REFUSED_ROWS_PER_DAY or on a store error).
export type ReserveResult = { ok: true; reservation: Reservation } | { ok: false; refusal: Refusal; runId?: string };

const RESERVE_LOCK = 7317002; // live reservations: pg_advisory_xact_lock on this one key
const USER_LOCK = 7317004; // every reservation: pg_advisory_xact_lock(USER_LOCK, hashtext(user id))
// Refused requests a user leaves in runs (and run.refused rows) per UTC day; past it a refusal is
// answered without a row, so repeating a refused request cannot grow the tables without limit.
export const MAX_REFUSED_ROWS_PER_DAY = 50;
// Runs a user may settle uncounted (an unreachable site: no audit, no spend) in 24 hours; past it
// they count as audits again, so typing addresses that fail cannot be repeated without limit.
export const MAX_UNCOUNTED_RUNS_PER_DAY = 20;
// A run still "running" this long after it started belongs to an instance that died (a run's own
// deadline is about four minutes): it is closed as failed, "abandoned", at its reservation. A deep
// audit's run is settled by the deep audit itself (src/lib/deep), so one with a deep_audits row is
// left alone; one without (the process died between the reservation and the job's insert) is closed.
const ABANDONED_AFTER = "10 minutes";

// Closes abandoned runs: every user's (at server start) or one user's (inside a reservation). Their
// cost is set to the reservation, the worst case, since what the dead run spent is not known; the
// spend sums do not change, the run just stops showing as running.
export async function closeAbandonedRuns(q: Q, userId?: string): Promise<number> {
  const rows = userId
    ? await q`
        update runs set status = 'failed', error_code = 'abandoned', cost_usd = reserved_usd, finished_at = now()
        where user_id = ${userId} and status = 'running' and started_at < now() - ${ABANDONED_AFTER}::interval
          and not exists (select 1 from deep_audits d where d.run_id = runs.id) returning id`
    : await q`
        update runs set status = 'failed', error_code = 'abandoned', cost_usd = reserved_usd, finished_at = now()
        where status = 'running' and started_at < now() - ${ABANDONED_AFTER}::interval
          and not exists (select 1 from deep_audits d where d.run_id = runs.id) returning id`;
  return rows.length;
}

function unrecorded(live: boolean, fallback: boolean | undefined): ReserveResult {
  const store: Refusal = { reason: "store" };
  if (!live) return { ok: true, reservation: { runId: null, mode: "code-only", downgradedBy: null, reserved: {} } };
  return fallback ? { ok: true, reservation: { runId: null, mode: "code-only", downgradedBy: store, reserved: {} } } : { ok: false, refusal: store };
}

export async function reserveRun(db: Db | null, req: ReserveRequest): Promise<ReserveResult> {
  const live = Object.keys(req.estimateUsd).length > 0;
  if (!db) return unrecorded(live, req.codeOnlyFallback);
  const actor = req.actor ?? { type: "user", id: req.userId };
  const at = req.at ?? new Date();
  const units = req.kind === "compare" ? (req.units ?? req.models.length) : 1;
  try {
    return await db.begin(async (tx): Promise<ReserveResult> => {
      // A reservation waiting this long is refused ("store") rather than holding a pool connection.
      await tx`set local lock_timeout = '5s'`;
      await tx`select pg_advisory_xact_lock(${USER_LOCK}::int, hashtext(${req.userId}))`;
      if (live) await tx`select pg_advisory_xact_lock(${RESERVE_LOCK}::bigint)`; // always after the user lock: one order, no deadlock
      const user = await ensureUser(tx, req.userId, actor);
      await closeAbandonedRuns(tx, req.userId);
      const settings = await readSettings(tx);
      const policy: RunPolicy = { ...user, aiEnabled: settings.aiEnabled, compareMaxModels: settings.compareMaxModels, rows: await readLimitRows(tx, user.groupId) };
      const usage = await usageSnapshot(tx, req.userId, user.groupId, at);
      let reserved = Object.fromEntries(Object.entries(req.estimateUsd).map(([m, usd]) => [m, microsUp(usd)])) as Partial<Record<ModelId, Micros>>;
      let refusal = checkRun(policy, usage, { kind: req.kind, units, unitsByModel: req.unitsByModel, reserve: reserved, deepAllowed: req.deepAllowed });
      let downgradedBy: Refusal | null = null;
      if (refusal && live && req.codeOnlyFallback && SPEND_REFUSALS.includes(refusal.reason)) {
        const codeOnly = checkRun(policy, usage, { kind: req.kind, units, unitsByModel: req.unitsByModel, reserve: {} });
        [downgradedBy, refusal, reserved] = codeOnly ? [null, codeOnly, reserved] : [refusal, null, {}];
      }
      const mode = live && !downgradedBy ? "live" : "code-only";
      const status = refusal ? "refused" : "running";
      const total = Object.values(reserved).reduce((a, b) => a + b, 0);
      if (refusal) {
        const [{ n }] = await tx`
          select count(*)::int as n from runs where user_id = ${req.userId} and status = 'refused' and started_at >= ${periods(at).day}::timestamptz`;
        if (n >= MAX_REFUSED_ROWS_PER_DAY) return { ok: false, refusal };
      }
      const [run] = await tx`
        insert into runs (user_id, group_id, kind, url, models, mode, units, status, reserved_usd, error_code, started_at, finished_at)
        values (${req.userId}, ${user.groupId}::uuid, ${req.kind}, ${req.url}, ${req.models}::text[], ${mode}, ${units}, ${status},
                ${formatUsd(refusal ? 0 : total)}::numeric, ${(refusal ?? downgradedBy)?.reason ?? null},
                ${at.toISOString()}::timestamptz, case when ${status}::text = 'refused' then now() end)
        returning id::text as id`;
      if (refusal) {
        if (refusal.reason === "suspended" || refusal.reason === "model_disabled")
          await writeAudit(tx, actor, { action: "run.refused", targetType: "run", targetId: run.id, after: { ...refusal, kind: req.kind, models: req.models } });
        return { ok: false, refusal, runId: run.id };
      }
      const ids = Object.keys(reserved);
      if (ids.length)
        await tx`
          insert into run_model_costs (run_id, model_id, reserved_usd, units)
          select ${run.id}::uuid, m, r::numeric, u from unnest(${ids}::text[], ${ids.map((m) => formatUsd(reserved[m as ModelId]!))}::text[],
                                                            ${ids.map((m) => req.unitsByModel?.[m as ModelId] ?? 1)}::int[]) as t(m, r, u)`;
      return { ok: true, reservation: { runId: run.id, mode, downgradedBy, reserved } };
    });
  } catch (err) {
    console.error(`[ledger] reservation failed (${(err as Error)?.name ?? "error"}): ${(err as Error)?.message ?? ""}`.slice(0, 300));
    return { ok: false, refusal: { reason: "store" } }; // not even code-only: it could not be counted
  }
}

export interface ModelSettlement {
  usd: number; // spend plus calls in flight at their worst case (LlmRunClient.settlement())
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

// What to settle with, from the run clients after close(): per model, settlement() plus calls and
// tokens from each client's records.
export function settlementOf(clients: LlmRunClient[]): Partial<Record<ModelId, ModelSettlement>> {
  const out: Partial<Record<ModelId, ModelSettlement>> = {};
  const at = (m: ModelId) => (out[m] ??= { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 });
  for (const c of clients) {
    for (const [m, usd] of Object.entries(c.settlement())) at(m as ModelId).usd += usd ?? 0;
    for (const r of c.summary().records) {
      const s = at(r.model);
      s.calls++;
      s.inputTokens += r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheWriteTokens;
      s.outputTokens += r.usage.outputTokens;
    }
  }
  return out;
}

// Replace the reservation with what was spent. Reserved models without spend settle at zero.
// uncounted (an unreachable site): a run that spent nothing also stops counting as an audit, up to
// MAX_UNCOUNTED_RUNS_PER_DAY a user in 24 hours. A failure is logged and leaves the reservation counted at its worst case, which over-counts but
// never under-counts. Idempotent: a run that is no longer running is left as it was, so a second
// settle (a repair racing a late settle) changes nothing. true when this call freed the run (it no
// longer counts as an audit).
export async function settleRun(
  db: Db | null,
  res: Reservation,
  outcome: { status: "done" | "failed"; errorCode?: string | null; byModel: Partial<Record<ModelId, ModelSettlement>>; uncounted?: boolean },
): Promise<boolean> {
  if (!db || !res.runId) return false;
  const ids = [...new Set([...Object.keys(res.reserved), ...Object.keys(outcome.byModel)])] as ModelId[];
  const s = (m: ModelId) => outcome.byModel[m] ?? { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
  try {
    return await db.begin(async (tx) => {
      if (!(await tx`select 1 from runs where id = ${res.runId}::uuid and status = 'running' for update`).length) return false;
      if (ids.length)
        await tx`
          insert into run_model_costs (run_id, model_id, reserved_usd, cost_usd, calls, input_tokens, output_tokens)
          select ${res.runId}::uuid, m, 0, c::numeric, n, i, o
          from unnest(${ids}::text[], ${ids.map((m) => formatUsd(microsUp(s(m).usd)))}::text[], ${ids.map((m) => s(m).calls)}::int[],
                      ${ids.map((m) => s(m).inputTokens)}::int[], ${ids.map((m) => s(m).outputTokens)}::int[]) as t(m, c, n, i, o)
          on conflict (run_id, model_id) do update
            set cost_usd = excluded.cost_usd, calls = excluded.calls, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens`;
      await tx`
        update runs set
          status = ${outcome.status},
          cost_usd = coalesce((select sum(cost_usd) from run_model_costs where run_id = ${res.runId}::uuid), 0),
          calls = coalesce((select sum(calls) from run_model_costs where run_id = ${res.runId}::uuid), 0)::int,
          finished_at = now(),
          error_code = coalesce(error_code, ${outcome.errorCode ?? null}::text)
        where id = ${res.runId}::uuid and status = 'running'`;
      if (!outcome.uncounted) return false;
      const freed = await tx`
        update runs r set units = 0
        where id = ${res.runId}::uuid and cost_usd = 0
          and (select count(*) from runs x where x.user_id = r.user_id and x.units = 0 and x.status = 'failed'
                 and x.started_at > now() - interval '1 day') < ${MAX_UNCOUNTED_RUNS_PER_DAY}
        returning id`;
      if (freed.length) await tx`update run_model_costs set units = 0 where run_id = ${res.runId}::uuid`;
      return freed.length > 0;
    });
  } catch (err) {
    console.error(`[ledger] settle failed (${(err as Error)?.name ?? "error"})`);
    return false;
  }
}

// Server-only library for the admin dashboard and the account page (docs/ARCHITECTURE.md
// "Accounts, limits and audit log"). Every function takes the database handle (getDb()). Every
// mutation validates its input with zod (bad input throws InputError, whose message is safe to
// show and whose status is the HTTP status to answer with), runs in one transaction together with
// its audit_log row (actor, before, after), and returns the new state. Callers authorise first:
// requireAdmin() for admin functions, getUser() for getMyUsage.

import "server-only";
import { z } from "zod";
import { ANON_USER_ID } from "./anonymous";
import { writeAudit, type Actor } from "./audit-log";
import type { UserDirectory, DirectoryUser } from "./clerk";
import type { Db, Q } from "./db";
import { InputError, parseInput } from "./input";
import { ensureUser, periods, readLimitRows, readSettings, usageSnapshot, type Settings } from "./ledger";
import { budgetExhausted } from "./guard";
import { providerConfigured } from "./llm";
import { checkRun, effectiveLimits, KNOBS, outgrows, refusalText, resolveDeepAudits, type Effective, type Knob, type LimitRow, type LimitSource, type LimitValues, type RefusalReason } from "./limits";
import type { DeepAccess } from "./deep/contracts";
import {
  compareEstimateByModel,
  CONFIGS,
  defaultProfile,
  estimateByModel,
  isModelId,
  MAX_COMPARE_ENTRIES,
  MODEL_IDS,
  MODELS,
  modelsOf,
  planKey,
  runEstimateUsd,
  type ConfigId,
  type ModelId,
  type ModelProfile,
  type Provider,
} from "./models";
import { formatUsd, isUsd, microsUp, parseUsd, type Micros, type UsdString } from "./money";

export { InputError } from "./input";

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

// A limit row's knobs as the API shows them: money as decimal strings, null meaning "inherit".
export interface LimitsView {
  enabled: boolean | null;
  auditsPerUserDay: number | null;
  usdPerUserDay: UsdString | null;
  usdPerUserMonth: UsdString | null;
  usdTotalDay: UsdString | null;
}
export type EffectiveView = { [K in Knob]: { value: NonNullable<LimitsView[K]>; source: LimitSource } };

export interface UserRecord {
  id: string;
  email: string | null; // stored at first sight; the directory's is fresher
  groupId: string;
  groupName: string;
  status: "active" | "suspended";
  statusReason: string | null;
  firstSeenAt: string; // ISO
  lastSeenAt: string;
}

export interface UsageView {
  todayUsd: UsdString;
  monthUsd: UsdString;
  todayAudits: number;
}

export interface AdminUser {
  id: string;
  email: string | null;
  name: string | null;
  signedUpAt: string | null; // from Clerk; null without it
  lastSignInAt: string | null;
  twoFactorEnabled: boolean | null;
  banned: boolean | null;
  seen: boolean; // false: signed up but never made an authenticated request (no database row yet)
  groupId: string | null; // null until seen (they will join the new-user group)
  groupName: string | null;
  status: "active" | "suspended";
  statusReason: string | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  usage: UsageView;
}

export interface GroupView {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  isNewUserGroup: boolean; // where first-time users go (the default group unless a setting says otherwise)
  isAnonymous: boolean; // the built-in group of audits without an account (migration 0007): no real user joins it
  createdAt: string;
  members: number;
}

export interface LimitsMatrixRow {
  modelId: ModelId | null; // null: the all-models row
  label: string; // "All models" or the model's display name
  stored: LimitsView; // this level's own values (all null when the row does not exist)
  updatedAt: string | null;
  updatedBy: string | null;
  effective: EffectiveView; // what applies at this level after inheritance, and where each value came from
}

export interface LimitsMatrix {
  scope: "global" | "group";
  groupId: string | null;
  groupName: string | null;
  rows: LimitsMatrixRow[]; // all models first, then every model in MODEL_IDS order
}

export interface SettingsView extends Settings {
  updated: Record<"aiEnabled" | "compareMaxModels" | "newUserGroupId", { at: string | null; by: string | null }>;
}

export interface RunView {
  id: string;
  userId: string;
  groupId: string | null;
  kind: "audit" | "compare" | "deep";
  deepId: string | null; // the deep audit this run reserved for, when kind is deep
  url: string;
  models: string[];
  mode: "live" | "code-only";
  units: number;
  status: "running" | "done" | "failed" | "refused";
  reservedUsd: UsdString;
  costUsd: UsdString | null; // null while running
  calls: number;
  startedAt: string;
  finishedAt: string | null;
  errorCode: string | null; // refusal reason, why a live audit went code-only, or why it failed
  byModel: { modelId: string; reservedUsd: UsdString; costUsd: UsdString | null; calls: number; inputTokens: number; outputTokens: number }[];
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const ms = (t: number | null) => (t ? new Date(t).toISOString() : null);
const usdView = (m: Micros | null) => (m === null ? null : formatUsd(m));

function limitsView(v: LimitValues): LimitsView {
  return {
    enabled: v.enabled,
    auditsPerUserDay: v.auditsPerUserDay,
    usdPerUserDay: usdView(v.usdPerUserDay),
    usdPerUserMonth: usdView(v.usdPerUserMonth),
    usdTotalDay: usdView(v.usdTotalDay),
  };
}

function effectiveView(e: Effective): EffectiveView {
  const money = (k: "usdPerUserDay" | "usdPerUserMonth" | "usdTotalDay") => ({ value: formatUsd(e[k].value), source: e[k].source });
  return { enabled: e.enabled, auditsPerUserDay: e.auditsPerUserDay, usdPerUserDay: money("usdPerUserDay"), usdPerUserMonth: money("usdPerUserMonth"), usdTotalDay: money("usdTotalDay") };
}

const BLANK: LimitValues = { enabled: null, auditsPerUserDay: null, usdPerUserDay: null, usdPerUserMonth: null, usdTotalDay: null };

const zId = z.string().min(1).max(200).regex(/^[\w@.+-]+$/, "not a valid user id");
const zUuid = z.uuid();
const zGroupName = z.string().trim().min(1).max(60);
const zDescription = z.string().trim().max(500);
// A USD amount: a decimal string with up to six places, or a number (rounded to six places).
const zUsd = z
  .union([z.string().refine(isUsd, "must be a USD amount like 1.50"), z.number().min(0).max(100_000)])
  .transform((v) => parseUsd(typeof v === "number" ? v.toFixed(6) : v))
  .refine((m) => m >= 0 && m <= 100_000_000_000, "must be between 0 and 100000");

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === "23505";
}

async function groupExists(q: Q, id: string): Promise<boolean> {
  return (await q`select 1 from groups where id = ${id}::uuid`).length > 0;
}

async function isAnonymousGroup(q: Q, id: string): Promise<boolean> {
  return (await q`select 1 from groups where id = ${id}::uuid and anonymous`).length > 0;
}

const USER_COLUMNS = (q: Q) => q`
  u.id, u.email, u.group_id::text as group_id, g.name as group_name, u.status, u.status_reason, u.created_at, u.last_seen_at`;

function userRecord(r: Record<string, unknown>): UserRecord {
  return {
    id: r.id as string,
    email: (r.email as string | null) ?? null,
    groupId: r.group_id as string,
    groupName: r.group_name as string,
    status: r.status as UserRecord["status"],
    statusReason: (r.status_reason as string | null) ?? null,
    firstSeenAt: iso(r.created_at as Date)!,
    lastSeenAt: iso(r.last_seen_at as Date)!,
  };
}

async function readUser(q: Q, id: string): Promise<UserRecord | null> {
  const [r] = await q`select ${USER_COLUMNS(q)} from users u join groups g on g.id = u.group_id where u.id = ${id}`;
  return r ? userRecord(r) : null;
}

// Today's and this month's spend and today's audits for these users (UTC).
async function usageByUser(q: Q, ids: string[], at: Date): Promise<Map<string, UsageView>> {
  const { day, month } = periods(at);
  const rows = ids.length
    ? await q`
        select user_id,
          coalesce(sum(coalesce(cost_usd, reserved_usd)) filter (where started_at >= ${day}::timestamptz), 0)::text as today,
          coalesce(sum(coalesce(cost_usd, reserved_usd)), 0)::text as month,
          coalesce(sum(units) filter (where started_at >= ${day}::timestamptz), 0)::int as audits
        from runs where user_id = any(${ids}::text[]) and started_at >= ${month}::timestamptz and status <> 'refused'
        group by user_id`
    : [];
  return new Map(rows.map((r) => [r.user_id as string, { todayUsd: formatUsd(parseUsd(r.today)), monthUsd: formatUsd(parseUsd(r.month)), todayAudits: r.audits }]));
}

const NO_USAGE: UsageView = { todayUsd: "0.000000", monthUsd: "0.000000", todayAudits: 0 };

function adminUser(id: string, rec: UserRecord | undefined, dir: DirectoryUser | undefined, usage: UsageView | undefined): AdminUser {
  return {
    id,
    email: dir?.email ?? rec?.email ?? null,
    name: dir?.name ?? null,
    signedUpAt: dir ? ms(dir.createdAt) : null,
    lastSignInAt: dir ? ms(dir.lastSignInAt) : null,
    twoFactorEnabled: dir ? dir.twoFactorEnabled : null,
    banned: dir ? dir.banned : null,
    seen: Boolean(rec),
    groupId: rec?.groupId ?? null,
    groupName: rec?.groupName ?? null,
    status: rec?.status ?? "active",
    statusReason: rec?.statusReason ?? null,
    firstSeenAt: rec?.firstSeenAt ?? null,
    lastSeenAt: rec?.lastSeenAt ?? null,
    usage: usage ?? NO_USAGE,
  };
}

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

const ListUsers = z.object({ limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0), query: z.string().trim().max(200).optional() });

// Signed-up users with their usage today and this month. With Clerk the page and the total come
// from Clerk's user list (newest first) joined to the database; without it, from the database.
export async function listUsersWithUsage(
  db: Db,
  directory: UserDirectory | null,
  opts: z.input<typeof ListUsers> = {},
  at = new Date(),
): Promise<{ users: AdminUser[]; totalCount: number; source: "clerk" | "database" }> {
  const o = parseInput(ListUsers, opts);
  if (directory) {
    const page = await directory.listUsers({ limit: o.limit, offset: o.offset, query: o.query || undefined });
    const ids = page.users.map((u) => u.id);
    const recs = ids.length ? await db`select ${USER_COLUMNS(db)} from users u join groups g on g.id = u.group_id where u.id = any(${ids}::text[])` : [];
    const byId = new Map(recs.map((r) => [r.id as string, userRecord(r)]));
    const usage = await usageByUser(db, ids, at);
    return { users: page.users.map((d) => adminUser(d.id, byId.get(d.id), d, usage.get(d.id))), totalCount: page.totalCount, source: "clerk" };
  }
  const q = o.query ? `%${o.query}%` : null;
  const recs = await db`
    select ${USER_COLUMNS(db)}, count(*) over () as total
    from users u join groups g on g.id = u.group_id
    where (${q}::text is null or u.id ilike ${q}::text or u.email ilike ${q}::text)
    order by u.created_at desc, u.id
    limit ${o.limit} offset ${o.offset}`;
  const usage = await usageByUser(
    db,
    recs.map((r) => r.id as string),
    at,
  );
  const totalCount = recs.length ? Number(recs[0].total) : 0;
  return { users: recs.map((r) => adminUser(r.id, userRecord(r), undefined, usage.get(r.id))), totalCount, source: "database" };
}

// One user: directory and database fields, usage, the effective limits for their group (the
// new-user group if never seen) per model, and their 20 most recent runs. null when neither the
// directory nor the database knows the id.
export async function getUserDetail(
  db: Db,
  directory: UserDirectory | null,
  userId: string,
  at = new Date(),
): Promise<{ user: AdminUser; limits: { modelId: ModelId | null; label: string; effective: EffectiveView }[]; recentRuns: RunView[] } | null> {
  const id = parseInput(zId, userId);
  const [rec, dir] = await Promise.all([readUser(db, id), directory?.getUser(id) ?? Promise.resolve(null)]);
  if (!rec && !dir) return null;
  const usage = (await usageByUser(db, [id], at)).get(id);
  const groupId = rec?.groupId ?? (await newUserGroupId(db));
  const rows = await readLimitRows(db, groupId);
  const limits = [null, ...MODEL_IDS].map((m) => ({ modelId: m, label: m ? MODELS[m].displayName : "All models", effective: effectiveView(effectiveLimits(rows, groupId, m)) }));
  const recentRuns = (await listRuns(db, { userId: id, limit: 20 })).runs;
  return { user: adminUser(id, rec ?? undefined, dir ?? undefined, usage), limits, recentRuns };
}

async function newUserGroupId(q: Q): Promise<string> {
  const [r] = await q`
    select coalesce(
      (select g.id from groups g join settings s on s.key = 'new_user_group_id'
        where jsonb_typeof(s.value) = 'string' and g.id::text = s.value #>> '{}'),
      (select id from groups where is_default))::text as id`;
  return r.id;
}

// Lock the user's row for a change, creating it (in the new-user group) for a user who signed up
// but has not been seen yet, so an admin can place them before their first audit.
async function lockUser(tx: Q, id: string): Promise<UserRecord | null> {
  await tx`
    insert into users (id, group_id) select ${id}, ${await newUserGroupId(tx)}::uuid
    on conflict (id) do nothing`;
  const [r] = await tx`select ${USER_COLUMNS(tx)} from users u join groups g on g.id = u.group_id where u.id = ${id} for update of u`;
  return r ? userRecord(r) : null;
}

const userAudit = (u: UserRecord | null) => (u ? { groupId: u.groupId, status: u.status, statusReason: u.statusReason } : null);

export async function setUserGroup(db: Db, actor: Actor, input: { userId: string; groupId: string }): Promise<UserRecord> {
  const v = parseInput(z.object({ userId: zId, groupId: zUuid }), input);
  return db.begin(async (tx) => {
    const existed = await readUser(tx, v.userId);
    if (!(await groupExists(tx, v.groupId))) throw new InputError("That group does not exist.", 404);
    if (await isAnonymousGroup(tx, v.groupId)) throw new InputError("Only visitors without an account are in the Anonymous group.", 409);
    if (v.userId === ANON_USER_ID) throw new InputError("This is the system user for audits without an account; it stays in the Anonymous group.", 409);
    const before = await lockUser(tx, v.userId);
    await tx`update users set group_id = ${v.groupId}::uuid where id = ${v.userId}`;
    const after = (await readUser(tx, v.userId))!;
    await writeAudit(tx, actor, { action: "user.group", targetType: "user", targetId: v.userId, before: existed ? userAudit(before) : null, after: userAudit(after) });
    return after;
  });
}

export async function setUserStatus(db: Db, actor: Actor, input: { userId: string; status: "active" | "suspended"; reason?: string | null }): Promise<UserRecord> {
  const v = parseInput(z.object({ userId: zId, status: z.enum(["active", "suspended"]), reason: z.string().trim().max(500).nullish() }), input);
  return db.begin(async (tx) => {
    const existed = await readUser(tx, v.userId);
    const before = await lockUser(tx, v.userId);
    await tx`update users set status = ${v.status}, status_reason = ${v.reason || null} where id = ${v.userId}`;
    const after = (await readUser(tx, v.userId))!;
    await writeAudit(tx, actor, { action: "user.status", targetType: "user", targetId: v.userId, before: existed ? userAudit(before) : null, after: userAudit(after) });
    return after;
  });
}

// ---------------------------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------------------------

export async function listGroups(db: Q): Promise<GroupView[]> {
  const newUser = await newUserGroupId(db);
  const rows = await db`
    select g.id::text as id, g.name, g.description, g.is_default, g.anonymous, g.created_at, (select count(*) from users u where u.group_id = g.id)::int as members
    from groups g order by g.is_default desc, g.name`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    isDefault: r.is_default,
    isNewUserGroup: r.id === newUser,
    isAnonymous: r.anonymous,
    createdAt: iso(r.created_at)!,
    members: r.members,
  }));
}

async function readGroup(q: Q, id: string): Promise<GroupView> {
  const g = (await listGroups(q)).find((x) => x.id === id);
  if (!g) throw new InputError("That group does not exist.", 404);
  return g;
}

const groupAudit = (g: GroupView) => ({ name: g.name, description: g.description, isDefault: g.isDefault });

export async function createGroup(db: Db, actor: Actor, input: { name: string; description?: string }): Promise<GroupView> {
  const v = parseInput(z.object({ name: zGroupName, description: zDescription.default("") }), input);
  try {
    return await db.begin(async (tx) => {
      const [r] = await tx`insert into groups (name, description) values (${v.name}, ${v.description}) returning id::text as id`;
      const g = await readGroup(tx, r.id);
      await writeAudit(tx, actor, { action: "group.create", targetType: "group", targetId: g.id, after: groupAudit(g) });
      return g;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new InputError("A group with that name already exists.", 409);
    throw err;
  }
}

export async function renameGroup(db: Db, actor: Actor, input: { groupId: string; name?: string; description?: string }): Promise<GroupView> {
  const v = parseInput(z.object({ groupId: zUuid, name: zGroupName.optional(), description: zDescription.optional() }), input);
  try {
    return await db.begin(async (tx) => {
      const before = await readGroup(tx, v.groupId);
      await tx`
        update groups set name = coalesce(${v.name ?? null}::text, name), description = coalesce(${v.description ?? null}::text, description)
        where id = ${v.groupId}::uuid`;
      const after = await readGroup(tx, v.groupId);
      await writeAudit(tx, actor, { action: "group.rename", targetType: "group", targetId: v.groupId, before: groupAudit(before), after: groupAudit(after) });
      return after;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new InputError("A group with that name already exists.", 409);
    throw err;
  }
}

// Deletes a group that is not the default one. Its members move to the default group, its limit
// rows go with it (they are in the audit row's before), and if new users were going there they go
// to the default group from now on.
export async function deleteGroup(db: Db, actor: Actor, input: { groupId: string }): Promise<{ movedUsers: number; groups: GroupView[] }> {
  const v = parseInput(z.object({ groupId: zUuid }), input);
  return db.begin(async (tx) => {
    const before = await readGroup(tx, v.groupId);
    if (before.isDefault) throw new InputError("The default group cannot be deleted.", 409);
    if (before.isAnonymous) throw new InputError("The Anonymous group cannot be deleted: audits without an account run in it.", 409);
    const limits = (await readLimitRows(tx, v.groupId)).filter((r) => r.scope === "group").map((r) => ({ modelId: r.modelId, ...limitsView(r) }));
    const moved = await tx`update users set group_id = (select id from groups where is_default) where group_id = ${v.groupId}::uuid returning id`;
    const resetNewUser = before.isNewUserGroup && (await readSettings(tx)).newUserGroupId === v.groupId;
    if (resetNewUser) await tx`update settings set value = 'null'::jsonb, updated_at = now(), updated_by = ${actor.id} where key = 'new_user_group_id'`;
    await tx`delete from groups where id = ${v.groupId}::uuid`;
    await writeAudit(tx, actor, {
      action: "group.delete",
      targetType: "group",
      targetId: v.groupId,
      before: { ...groupAudit(before), members: before.members, limits },
      // The ids, so filtering the log by a user shows the group change (Clerk ids, no email).
      after: { movedUsers: moved.length, movedUserIds: moved.map((r) => r.id as string), newUserGroupReset: resetNewUser },
    });
    return { movedUsers: moved.length, groups: await listGroups(tx) };
  });
}

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

async function storedRows(q: Q, scope: "global" | "group", groupId: string | null) {
  return q`
    select model_id, updated_at, updated_by from limits
    where scope = ${scope} and group_id is not distinct from ${groupId}::uuid`;
}

// Every level of one scope: the all-models row and one row per model, each with its stored values
// and the effective values after inheritance (with where each came from).
export async function getLimitsMatrix(db: Q, scope: "global" | "group", groupId?: string | null): Promise<LimitsMatrix> {
  const v = parseInput(z.object({ scope: z.enum(["global", "group"]), groupId: zUuid.nullish() }), { scope, groupId });
  const gid = v.scope === "group" ? (v.groupId ?? null) : null;
  if (v.scope === "group" && !gid) throw new InputError("Choose a group.");
  const group = gid ? await readGroup(db, gid) : null;
  const rows = await readLimitRows(db, gid);
  const meta = new Map((await storedRows(db, v.scope, gid)).map((r) => [r.model_id as string | null, r]));
  const own = (m: ModelId | null): LimitRow | undefined => rows.find((r) => r.scope === v.scope && r.modelId === m && (v.scope === "global" || r.groupId === gid));
  return {
    scope: v.scope,
    groupId: gid,
    groupName: group?.name ?? null,
    rows: [null, ...MODEL_IDS].map((m) => ({
      modelId: m,
      label: m ? MODELS[m].displayName : "All models",
      stored: limitsView(own(m) ?? BLANK),
      updatedAt: iso(meta.get(m)?.updated_at),
      updatedBy: (meta.get(m)?.updated_by as string | null) ?? null,
      effective: effectiveView(effectiveLimits(rows, gid, m)),
    })),
  };
}

const UpsertLimits = z.object({
  scope: z.enum(["global", "group"]),
  groupId: zUuid.nullish(),
  modelId: z.enum(MODEL_IDS).nullish(),
  // Only the knobs present change; null clears one (inherit).
  values: z
    .object({
      enabled: z.boolean().nullable(),
      auditsPerUserDay: z.number().int().min(0).max(100_000).nullable(),
      usdPerUserDay: zUsd.nullable(),
      usdPerUserMonth: zUsd.nullable(),
      usdTotalDay: zUsd.nullable(),
    })
    .partial()
    .strict(),
});

// Change some knobs of one level (scope, group, model). Returns that scope's new matrix.
export async function upsertLimits(db: Db, actor: Actor, input: z.input<typeof UpsertLimits>): Promise<LimitsMatrix> {
  const v = parseInput(UpsertLimits, input);
  const gid = v.scope === "group" ? (v.groupId ?? null) : null;
  if (v.scope === "group" && !gid) throw new InputError("Choose a group.");
  if (v.scope === "global" && v.groupId) throw new InputError("Global limits take no group.");
  const modelId = v.modelId ?? null;
  return db.begin(async (tx) => {
    if (gid && !(await groupExists(tx, gid))) throw new InputError("That group does not exist.", 404);
    // Serialises saves of one level, including its first: a row lock cannot lock a row not there yet.
    await tx`select pg_advisory_xact_lock(7317003, hashtext(${`${v.scope}:${gid ?? "-"}:${modelId ?? "*"}`}))`;
    const current = (await readLimitRows(tx, gid)).find((r) => r.scope === v.scope && r.modelId === modelId && (v.scope === "global" || r.groupId === gid));
    const before: LimitValues = current ? { enabled: current.enabled, auditsPerUserDay: current.auditsPerUserDay, usdPerUserDay: current.usdPerUserDay, usdPerUserMonth: current.usdPerUserMonth, usdTotalDay: current.usdTotalDay } : BLANK;
    const next: LimitValues = { ...before };
    for (const k of KNOBS) if (k in v.values) (next as unknown as Record<Knob, unknown>)[k] = v.values[k as keyof typeof v.values] ?? null;
    const money = (m: Micros | null) => (m === null ? null : formatUsd(m));
    await tx`
      insert into limits (scope, group_id, model_id, enabled, audits_per_user_day, usd_per_user_day, usd_per_user_month, usd_total_day, updated_at, updated_by)
      values (${v.scope}, ${gid}::uuid, ${modelId}::text, ${next.enabled}::boolean, ${next.auditsPerUserDay}::int,
              ${money(next.usdPerUserDay)}::numeric, ${money(next.usdPerUserMonth)}::numeric, ${money(next.usdTotalDay)}::numeric, now(), ${actor.id})
      on conflict (scope, group_id, model_id) do update set
        enabled = excluded.enabled, audits_per_user_day = excluded.audits_per_user_day, usd_per_user_day = excluded.usd_per_user_day,
        usd_per_user_month = excluded.usd_per_user_month, usd_total_day = excluded.usd_total_day, updated_at = now(), updated_by = excluded.updated_by`;
    await writeAudit(tx, actor, {
      action: "limits.update",
      targetType: "limits",
      targetId: `${v.scope}:${gid ?? "-"}:${modelId ?? "*"}`,
      before: current ? limitsView(before) : null,
      after: limitsView(next),
    });
    return getLimitsMatrix(tx, v.scope, gid);
  });
}

// The deep audits per user per day knob (docs/ARCHITECTURE.md "Deep audits"): its own column on a level's
// all-models row, outside the matrix's KNOBS. stored: this level's value (null inherits).
export interface DeepLimitView {
  stored: number | null;
  effective: { value: number; source: LimitSource };
}

const DeepLimitScope = z.object({ scope: z.enum(["global", "group"]), groupId: zUuid.nullish() });

export async function getDeepAuditsLimit(db: Q, scope: "global" | "group", groupId?: string | null): Promise<DeepLimitView> {
  const v = parseInput(DeepLimitScope, { scope, groupId });
  const gid = v.scope === "group" ? (v.groupId ?? null) : null;
  if (v.scope === "group" && !gid) throw new InputError("Choose a group.");
  if (gid && !(await groupExists(db, gid))) throw new InputError("That group does not exist.", 404);
  const rows = await readLimitRows(db, gid);
  const own = rows.find((r) => r.scope === v.scope && r.modelId === null && (v.scope === "global" || r.groupId === gid));
  return { stored: own?.deepAuditsPerUserDay ?? null, effective: resolveDeepAudits(rows, gid) };
}

const SetDeepLimit = DeepLimitScope.extend({ value: z.number().int().min(0).max(1_000).nullable() });

export async function setDeepAuditsLimit(db: Db, actor: Actor, input: { scope: "global" | "group"; groupId?: string | null; value: number | null }): Promise<DeepLimitView> {
  const v = parseInput(SetDeepLimit, input);
  const gid = v.scope === "group" ? (v.groupId ?? null) : null;
  if (v.scope === "group" && !gid) throw new InputError("Choose a group.");
  if (v.scope === "global" && v.groupId) throw new InputError("Global limits take no group.");
  return db.begin(async (tx) => {
    if (gid && !(await groupExists(tx, gid))) throw new InputError("That group does not exist.", 404);
    // The same lock key as upsertLimits for this level: one save of the all-models row at a time.
    await tx`select pg_advisory_xact_lock(7317003, hashtext(${`${v.scope}:${gid ?? "-"}:*`}))`;
    const [old] = await tx`
      select deep_audits_per_user_day from limits where scope = ${v.scope} and group_id is not distinct from ${gid}::uuid and model_id is null`;
    await tx`
      insert into limits (scope, group_id, model_id, deep_audits_per_user_day, updated_at, updated_by)
      values (${v.scope}, ${gid}::uuid, null, ${v.value}::int, now(), ${actor.id})
      on conflict (scope, group_id, model_id) do update set
        deep_audits_per_user_day = excluded.deep_audits_per_user_day, updated_at = now(), updated_by = excluded.updated_by`;
    await writeAudit(tx, actor, {
      action: "limits.update",
      targetType: "limits",
      targetId: `${v.scope}:${gid ?? "-"}:*`,
      before: old ? { deepAuditsPerUserDay: old.deep_audits_per_user_day } : null,
      after: { deepAuditsPerUserDay: v.value },
    });
    return getDeepAuditsLimit(tx, v.scope, gid);
  });
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

const SETTING_KEYS = { aiEnabled: "ai_enabled", compareMaxModels: "compare_max_models", newUserGroupId: "new_user_group_id" } as const;

export async function getSettings(db: Q): Promise<SettingsView> {
  const s = await readSettings(db);
  const meta = new Map((await db`select key, updated_at, updated_by from settings`).map((r) => [r.key as string, r]));
  const updated = Object.fromEntries(
    Object.entries(SETTING_KEYS).map(([k, key]) => [k, { at: iso(meta.get(key)?.updated_at), by: (meta.get(key)?.updated_by as string | null) ?? null }]),
  ) as SettingsView["updated"];
  return { ...s, updated };
}

const UpdateSettings = z
  .object({ aiEnabled: z.boolean(), compareMaxModels: z.number().int().min(1).max(MAX_COMPARE_ENTRIES), newUserGroupId: zUuid.nullable() })
  .partial()
  .strict();

export async function updateSettings(db: Db, actor: Actor, input: z.input<typeof UpdateSettings>): Promise<SettingsView> {
  const v = parseInput(UpdateSettings, input);
  return db.begin(async (tx) => {
    await tx`select 1 from settings for update`;
    const before = await readSettings(tx);
    if (v.newUserGroupId && !(await groupExists(tx, v.newUserGroupId))) throw new InputError("That group does not exist.", 404);
    if (v.newUserGroupId && (await isAnonymousGroup(tx, v.newUserGroupId))) throw new InputError("New users cannot join the Anonymous group.", 409);
    const changed = (Object.keys(v) as (keyof typeof SETTING_KEYS)[]).filter((k) => v[k] !== undefined);
    for (const k of changed)
      await tx`
        insert into settings (key, value, updated_at, updated_by) values (${SETTING_KEYS[k]}, ${JSON.stringify(v[k])}::text::jsonb, now(), ${actor.id})
        on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`;
    const after = await readSettings(tx);
    if (changed.length)
      await writeAudit(tx, actor, {
        action: "settings.update",
        targetType: "settings",
        before: Object.fromEntries(changed.map((k) => [k, before[k]])),
        after: Object.fromEntries(changed.map((k) => [k, after[k]])),
      });
    return getSettings(tx);
  });
}

// ---------------------------------------------------------------------------------------------
// Spend and runs
// ---------------------------------------------------------------------------------------------

export interface SpendLine {
  usd: UsdString;
  capUsd: UsdString | null; // today only: the effective daily pool cap
  capSource: LimitSource | null;
}

export interface SpendSummary {
  day: string; // "2026-11-29" (UTC)
  month: string; // "2026-11"
  today: SpendLine & { runs: number; audits: number; byModel: ({ modelId: ModelId } & SpendLine)[]; byGroup: ({ groupId: string | null; name: string | null } & SpendLine)[] };
  thisMonth: { usd: UsdString; runs: number; audits: number; byModel: { modelId: ModelId; usd: UsdString }[]; byGroup: { groupId: string | null; name: string | null; usd: UsdString }[] };
}

// Service spend today and this month (UTC), in total, by model and by group, with today's caps:
// the service's daily total, each model's global daily total and each group's daily pool.
export async function spendSummary(db: Db, at = new Date()): Promise<SpendSummary> {
  const { day, month } = periods(at);
  const [t] = await db`
    select
      coalesce(sum(coalesce(cost_usd, reserved_usd)) filter (where started_at >= ${day}::timestamptz), 0)::text as today,
      coalesce(sum(coalesce(cost_usd, reserved_usd)), 0)::text as month,
      (count(*) filter (where started_at >= ${day}::timestamptz))::int as today_runs, count(*)::int as month_runs,
      coalesce(sum(units) filter (where started_at >= ${day}::timestamptz), 0)::int as today_audits, coalesce(sum(units), 0)::int as month_audits
    from runs where started_at >= ${month}::timestamptz and status <> 'refused'`;
  const models = await db`
    select c.model_id,
      coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)) filter (where r.started_at >= ${day}::timestamptz), 0)::text as today,
      coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)), 0)::text as month
    from run_model_costs c join runs r on r.id = c.run_id
    where r.started_at >= ${month}::timestamptz and r.status <> 'refused' group by c.model_id`;
  const groups = await db`
    select r.group_id::text as group_id, g.name,
      coalesce(sum(coalesce(r.cost_usd, r.reserved_usd)) filter (where r.started_at >= ${day}::timestamptz), 0)::text as today,
      coalesce(sum(coalesce(r.cost_usd, r.reserved_usd)), 0)::text as month
    from runs r left join groups g on g.id = r.group_id
    where r.started_at >= ${month}::timestamptz and r.status <> 'refused' group by r.group_id, g.name order by g.name`;
  const allGroups = await listGroups(db);
  const globalRows = await readLimitRows(db, null);
  const cap = (rows: LimitRow[], groupId: string | null, m: ModelId | null) => {
    const e = effectiveLimits(rows, groupId, m).usdTotalDay;
    return { capUsd: formatUsd(e.value), capSource: e.source };
  };
  const byModel = new Map(models.filter((r) => isModelId(r.model_id)).map((r) => [r.model_id as ModelId, r]));
  const byGroup = new Map(groups.map((r) => [r.group_id as string | null, r]));
  const zeroUsd = formatUsd(0);
  const groupLines = await Promise.all(
    allGroups.map(async (g) => ({ groupId: g.id, name: g.name, usd: byGroup.has(g.id) ? formatUsd(parseUsd(byGroup.get(g.id)!.today)) : zeroUsd, ...cap(await readLimitRows(db, g.id), g.id, null) })),
  );
  const deleted = byGroup.get(null);
  return {
    day: day.slice(0, 10),
    month: month.slice(0, 7),
    today: {
      usd: formatUsd(parseUsd(t.today)),
      ...cap(globalRows, null, null),
      runs: t.today_runs,
      audits: t.today_audits,
      byModel: MODEL_IDS.map((m) => ({ modelId: m, usd: byModel.has(m) ? formatUsd(parseUsd(byModel.get(m)!.today)) : zeroUsd, ...cap(globalRows, null, m) })),
      byGroup: deleted ? [...groupLines, { groupId: null, name: null, usd: formatUsd(parseUsd(deleted.today)), capUsd: null, capSource: null }] : groupLines,
    },
    thisMonth: {
      usd: formatUsd(parseUsd(t.month)),
      runs: t.month_runs,
      audits: t.month_audits,
      byModel: MODEL_IDS.map((m) => ({ modelId: m, usd: byModel.has(m) ? formatUsd(parseUsd(byModel.get(m)!.month)) : zeroUsd })),
      byGroup: groups.map((r) => ({ groupId: r.group_id, name: r.name, usd: formatUsd(parseUsd(r.month)) })),
    },
  };
}

const RunFilter = z.object({
  userId: zId.optional(),
  groupId: zUuid.optional(),
  status: z.enum(["running", "done", "failed", "refused"]).optional(),
  kind: z.enum(["audit", "compare", "deep"]).optional(),
  modelId: z.enum(MODEL_IDS).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type RunFilter = z.input<typeof RunFilter>;

const encodeCursor = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString("base64url");
function decodeCursor(c: string | undefined): [string, string] | [null, null] {
  if (!c) return [null, null];
  try {
    const [at, id] = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as [string, string];
    if (z.iso.datetime({ offset: true }).safeParse(at).success && zUuid.safeParse(id).success) return [at, id];
  } catch {
    /* fall through */
  }
  throw new InputError("cursor: not a cursor from this list");
}

// Runs newest first, with per-model costs. Pass nextCursor back as cursor; null when there is none.
export async function listRuns(db: Q, filter: RunFilter = {}): Promise<{ runs: RunView[]; nextCursor: string | null }> {
  const f = parseInput(RunFilter, filter);
  const [cAt, cId] = decodeCursor(f.cursor);
  const rows = await db`
    select id::text as id, user_id, group_id::text as group_id, kind, url, models, mode, units, status,
           reserved_usd::text as reserved_usd, cost_usd::text as cost_usd, calls, started_at, finished_at, error_code,
           (select d.id::text from deep_audits d where d.run_id = runs.id limit 1) as deep_id
    from runs
    where (${f.userId ?? null}::text is null or user_id = ${f.userId ?? null}::text)
      and (${f.groupId ?? null}::uuid is null or group_id = ${f.groupId ?? null}::uuid)
      and (${f.status ?? null}::text is null or status = ${f.status ?? null}::text)
      and (${f.kind ?? null}::text is null or kind = ${f.kind ?? null}::text)
      and (${f.modelId ?? null}::text is null or ${f.modelId ?? null}::text = any(models))
      and (${f.since ?? null}::timestamptz is null or started_at >= ${f.since ?? null}::timestamptz)
      and (${f.until ?? null}::timestamptz is null or started_at < ${f.until ?? null}::timestamptz)
      and (${cAt}::timestamptz is null or (started_at, id) < (${cAt}::timestamptz, ${cId}::uuid))
    order by runs.started_at desc, runs.id desc
    limit ${f.limit + 1}`;
  const page = rows.slice(0, f.limit);
  const ids = page.map((r) => r.id as string);
  const costs = ids.length
    ? await db`
        select run_id::text as run_id, model_id, reserved_usd::text as reserved_usd, cost_usd::text as cost_usd, calls, input_tokens, output_tokens
        from run_model_costs where run_id = any(${ids}::uuid[]) order by model_id`
    : [];
  const runs = page.map(
    (r): RunView => ({
      id: r.id,
      userId: r.user_id,
      groupId: r.group_id,
      kind: r.kind,
      deepId: r.deep_id ?? null,
      url: r.url,
      models: r.models,
      mode: r.mode,
      units: r.units,
      status: r.status,
      reservedUsd: r.reserved_usd,
      costUsd: r.cost_usd,
      calls: r.calls,
      startedAt: iso(r.started_at)!,
      finishedAt: iso(r.finished_at),
      errorCode: r.error_code,
      byModel: costs
        .filter((c) => c.run_id === r.id)
        .map((c) => ({ modelId: c.model_id, reservedUsd: c.reserved_usd, costUsd: c.cost_usd, calls: c.calls, inputTokens: c.input_tokens, outputTokens: c.output_tokens })),
    }),
  );
  const last = page.at(-1);
  return { runs, nextCursor: rows.length > f.limit && last ? encodeCursor(iso(last.started_at)!, last.id) : null };
}

// ---------------------------------------------------------------------------------------------
// The signed-in user's own account
// ---------------------------------------------------------------------------------------------

// Why a run would not start live right now. "unavailable": a model's provider has no key here or
// recently answered that its balance is used up. resets: whether waiting for the cap's reset helps
// (false for a run larger than the whole cap).
export interface Verdict {
  reason: RefusalReason | "unavailable";
  message: string;
  resets: boolean;
}

export interface ModelChoice {
  modelId: ModelId;
  displayName: string;
  enabled: boolean; // for this user's group
  estimateUsd: UsdString; // what one audit with this model for both roles reserves
  today: { usd: UsdString; audits: number };
  month: { usd: UsdString };
  limits: { auditsPerUserDay: number; usdPerUserDay: UsdString; usdPerUserMonth: UsdString };
  // Whether an audit with this model would start live right now, and if not why (the reservation
  // still decides; this is the same check without the lock).
  refusal: Verdict | null;
  available: boolean; // its provider has a key here and no used-up balance flagged
}

export interface MyUsage {
  user: { id: string; groupId: string; groupName: string; status: "active" | "suspended" }; // the admin's status reason is not shown
  aiEnabled: boolean;
  compareMaxModels: number;
  day: string;
  today: { usd: UsdString; audits: number; limitUsd: UsdString; limitAudits: number };
  month: { usd: UsdString; limitUsd: UsdString };
  defaultProfile: { rooms: ModelId; judge: ModelId; estimateUsd: UsdString; refusal: Verdict | null; available: boolean };
  models: ModelChoice[];
  // The same check for runs of configs: an audit of one config, or a comparison of several, keyed by
  // planKey(ids) (the ids in CONFIGS order, joined by "+"). Every set of up to compareMaxModels configs.
  plans: Record<string, Verdict | null>;
  recentRuns: RunView[]; // the last 10
  deep: DeepAccess; // GET /api/me also sets allowed for allow-listed admins
}

// The account page's data for the signed-in user (pass getUser()'s id, never one from the request).
// profile: the service default the audit form uses when no model is picked.
export async function getMyUsage(db: Db, userId: string, profile: ModelProfile = defaultProfile(), at = new Date()): Promise<MyUsage> {
  const id = parseInput(zId, userId);
  const user = await db.begin((tx) => ensureUser(tx, id)); // the user row and its user.first_seen row together
  const rec = (await readUser(db, id))!;
  const settings = await readSettings(db);
  const rows = await readLimitRows(db, user.groupId);
  const usage = await usageSnapshot(db, id, user.groupId, at);
  const policy = { ...user, aiEnabled: settings.aiEnabled, compareMaxModels: settings.compareMaxModels, rows };
  const micros = (reserve: Partial<Record<ModelId, number>>) => Object.fromEntries(Object.entries(reserve).map(([m, u]) => [m, microsUp(u)]));
  const toVerdict = (r: ReturnType<typeof checkRun>): Verdict | null => (r ? { reason: r.reason, message: refusalText(r), resets: !outgrows(r) } : null);
  const verdict = (reserve: Partial<Record<ModelId, number>>) => toVerdict(checkRun(policy, usage, { kind: "audit", units: 1, reserve: micros(reserve) }));
  const providers = [...new Set(MODEL_IDS.map((m) => MODELS[m].provider))];
  const up = new Map<Provider, boolean>(await Promise.all(providers.map(async (p) => [p, providerConfigured(p) && !(await budgetExhausted(p))] as const)));
  const availableFor = (profile: ModelProfile) => modelsOf(profile).every((m) => up.get(MODELS[m].provider));
  const plans: Record<string, Verdict | null> = {};
  for (const ids of configSets(settings.compareMaxModels)) {
    const entries = ids.map((id) => CONFIGS.find((c) => c.id === id)!);
    const unitsByModel: Partial<Record<ModelId, number>> = {};
    for (const m of entries.flatMap((e) => modelsOf(e.profile))) unitsByModel[m] = (unitsByModel[m] ?? 0) + 1;
    const reserve = micros(compareEstimateByModel(entries.map((e) => e.profile)));
    const down = entries.find((e) => !availableFor(e.profile));
    plans[planKey(ids)] =
      toVerdict(checkRun(policy, usage, { kind: ids.length > 1 ? "compare" : "audit", units: ids.length, unitsByModel, reserve })) ??
      (down ? { reason: "unavailable", message: `${down.label} is not available right now: its AI provider is not configured here, or its balance is used up.`, resets: false } : null);
  }
  const all = effectiveLimits(rows, user.groupId, null);
  const models = MODEL_IDS.map((m): ModelChoice => {
    const e = effectiveLimits(rows, user.groupId, m);
    const u = usage.user.byModel[m];
    return {
      modelId: m,
      displayName: MODELS[m].displayName,
      enabled: e.enabled.value,
      estimateUsd: formatUsd(microsUp(runEstimateUsd({ rooms: m, judge: m }))),
      today: { usd: formatUsd(u?.dayMicros ?? 0), audits: u?.dayAudits ?? 0 },
      month: { usd: formatUsd(u?.monthMicros ?? 0) },
      limits: { auditsPerUserDay: e.auditsPerUserDay.value, usdPerUserDay: formatUsd(e.usdPerUserDay.value), usdPerUserMonth: formatUsd(e.usdPerUserMonth.value) },
      refusal: verdict(estimateByModel({ rooms: m, judge: m })),
      available: availableFor({ rooms: m, judge: m }),
    };
  });
  const { day } = periods(at);
  const perDay = resolveDeepAudits(rows, user.groupId).value;
  const [active] = await db`
    select id::text as id from deep_audits where user_id = ${id} and status in ('queued', 'crawling', 'auditing', 'summarising') limit 1`;
  return {
    user: { id, groupId: rec.groupId, groupName: rec.groupName, status: rec.status },
    aiEnabled: settings.aiEnabled,
    compareMaxModels: settings.compareMaxModels,
    day: day.slice(0, 10),
    today: { usd: formatUsd(usage.user.dayMicros), audits: usage.user.dayAudits, limitUsd: formatUsd(all.usdPerUserDay.value), limitAudits: all.auditsPerUserDay.value },
    month: { usd: formatUsd(usage.user.monthMicros), limitUsd: formatUsd(all.usdPerUserMonth.value) },
    defaultProfile: { ...profile, estimateUsd: formatUsd(microsUp(runEstimateUsd(profile))), refusal: verdict(estimateByModel(profile)), available: availableFor(profile) },
    models,
    plans,
    recentRuns: (await listRuns(db, { userId: id, limit: 10 })).runs,
    deep: { allowed: perDay > 0, perDay, usedToday: usage.user.dayDeep ?? 0, activeId: active?.id ?? null },
  };
}

// Every non-empty set of up to max configs, each in CONFIGS order.
function configSets(max: number): ConfigId[][] {
  const out: ConfigId[][] = [];
  for (let mask = 1; mask < 1 << CONFIGS.length; mask++) {
    const ids = CONFIGS.filter((_, i) => mask & (1 << i)).map((c) => c.id);
    if (ids.length <= Math.max(1, max)) out.push(ids);
  }
  return out;
}

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createGroup,
  deleteGroup,
  getDeepAuditsLimit,
  getLimitsMatrix,
  getMyUsage,
  getSettings,
  getUserDetail,
  InputError,
  listGroups,
  listRuns,
  listUsersWithUsage,
  renameGroup,
  setDeepAuditsLimit,
  setUserGroup,
  setUserStatus,
  spendSummary,
  updateSettings,
  upsertLimits,
} from "./admin";
import { listAuditLog, type Actor } from "./audit-log";
import type { UserDirectory } from "./clerk";
import type { Db } from "./db";
import { testDb } from "./db/testing";
import { reserveRun, settleRun, touchUser } from "./ledger";
import { compareEstimateByModel, configProfile } from "./models";

let t: { db: Db; close: () => Promise<void> };
beforeAll(async () => {
  t = await testDb();
});
afterAll(() => t.close());

const admin: Actor = { type: "admin", id: "user_admin", requestId: "req-1", ipHash: null };
const AT = new Date("2030-05-20T12:00:00Z");
const group = async (name: string) => (await listGroups(t.db)).find((g) => g.name === name)!;
const lastAudit = async (action: string) => (await listAuditLog(t.db, { action, limit: 1 })).entries[0];

describe("groups", () => {
  it("lists the seeded groups with Free as the default and new-user group", async () => {
    const groups = await listGroups(t.db);
    expect(groups.map((g) => [g.name, g.isDefault, g.isNewUserGroup, g.isAnonymous])).toEqual([
      ["Free", true, true, false],
      ["Anonymous", false, false, true],
      ["Trusted", false, false, false],
    ]);
  });

  it("keeps the Anonymous group for visitors without an account: not deletable, no real user, no new users", async () => {
    const anon = await group("Anonymous");
    await expect(deleteGroup(t.db, admin, { groupId: anon.id })).rejects.toMatchObject({ status: 409 });
    await expect(setUserGroup(t.db, admin, { userId: "user_someone", groupId: anon.id })).rejects.toMatchObject({ status: 409 });
    await expect(setUserGroup(t.db, admin, { userId: "anonymous", groupId: (await group("Free")).id })).rejects.toMatchObject({ status: 409 });
    await expect(updateSettings(t.db, admin, { newUserGroupId: anon.id })).rejects.toMatchObject({ status: 409 });
    expect((await t.db`select g.name from users u join groups g on g.id = u.group_id where u.id in ('anonymous', 'user_someone')`).map((r) => r.name)).toEqual(["Anonymous"]);
    expect((await getSettings(t.db)).newUserGroupId).toBeNull();
    // Renaming it and editing its limits stay open.
    expect(await renameGroup(t.db, admin, { groupId: anon.id, description: "Visitors without an account." })).toMatchObject({ isAnonymous: true });
  });

  it("creates, renames and refuses a duplicate name, each audit-logged", async () => {
    const g = await createGroup(t.db, admin, { name: "  Press  ", description: "Journalists" });
    expect(g).toMatchObject({ name: "Press", description: "Journalists", isDefault: false, members: 0 });
    expect(await lastAudit("group.create")).toMatchObject({ actorType: "admin", actorId: "user_admin", targetId: g.id, after: { name: "Press" }, requestId: "req-1" });
    await expect(createGroup(t.db, admin, { name: "Press" })).rejects.toMatchObject({ name: "InputError", status: 409 });
    expect(await renameGroup(t.db, admin, { groupId: g.id, name: "Media" })).toMatchObject({ name: "Media", description: "Journalists" });
    expect(await lastAudit("group.rename")).toMatchObject({ before: { name: "Press" }, after: { name: "Media" } });
    await expect(renameGroup(t.db, admin, { groupId: g.id, name: "" })).rejects.toBeInstanceOf(InputError);
    await expect(renameGroup(t.db, admin, { groupId: "00000000-0000-4000-8000-000000000000", name: "X" })).rejects.toMatchObject({ status: 404 });
  });

  it("deletes a group: members move to the default, its limits go, new users go to the default again", async () => {
    const g = await createGroup(t.db, admin, { name: "Temporary" });
    await setUserGroup(t.db, admin, { userId: "user_temp", groupId: g.id });
    await upsertLimits(t.db, admin, { scope: "group", groupId: g.id, values: { usdPerUserDay: "2.5" } });
    await updateSettings(t.db, admin, { newUserGroupId: g.id });
    await expect(deleteGroup(t.db, admin, { groupId: (await group("Free")).id })).rejects.toMatchObject({ status: 409 });

    const r = await deleteGroup(t.db, admin, { groupId: g.id });
    expect(r.movedUsers).toBe(1);
    expect(r.groups.map((x) => x.name)).not.toContain("Temporary");
    expect((await t.db`select g.name from users u join groups g on g.id = u.group_id where u.id = 'user_temp'`)[0].name).toBe("Free");
    expect((await t.db`select count(*)::int as n from limits where group_id = ${g.id}::uuid`)[0].n).toBe(0);
    expect((await getSettings(t.db)).newUserGroupId).toBeNull();
    expect(await lastAudit("group.delete")).toMatchObject({
      before: { name: "Temporary", members: 1, limits: [{ modelId: null, usdPerUserDay: "2.500000" }] },
      after: { movedUsers: 1, movedUserIds: ["user_temp"], newUserGroupReset: true },
    });
  });
});

describe("limits", () => {
  it("shows stored and effective values with their source, per model", async () => {
    const free = await group("Free");
    const m = await getLimitsMatrix(t.db, "group", free.id);
    expect(m.rows.map((r) => r.label)).toEqual(["All models", "DeepSeek V4.1 Flash", "DeepSeek V4 Pro", "Claude Haiku 5.5", "Claude Sonnet 5.5", "Claude Opus 5.5", "Claude Fable 5.2"]);
    const opus = m.rows.find((r) => r.modelId === "claude-opus-5-5")!;
    expect(opus.stored).toEqual({ enabled: false, auditsPerUserDay: null, usdPerUserDay: null, usdPerUserMonth: null, usdTotalDay: null });
    expect(opus.effective.enabled).toEqual({ value: false, source: "group+model" });
    expect(opus.effective.usdPerUserDay).toEqual({ value: "1.000000", source: "global" });
    expect(opus.updatedBy).toBe("seed");
    const g = await getLimitsMatrix(t.db, "global");
    expect(g.rows[0].effective.usdTotalDay).toEqual({ value: "10.000000", source: "global" });
  });

  it("changes only the knobs given, clears with null, and logs before and after", async () => {
    const trusted = await group("Trusted");
    const m1 = await upsertLimits(t.db, admin, { scope: "group", groupId: trusted.id, modelId: "claude-sonnet-5-5", values: { usdPerUserDay: 3, auditsPerUserDay: 7 } });
    const row = () => m1.rows.find((r) => r.modelId === "claude-sonnet-5-5")!;
    expect(row().stored).toMatchObject({ usdPerUserDay: "3.000000", auditsPerUserDay: 7, enabled: null });
    expect(row().effective.usdPerUserDay.source).toBe("group+model");
    expect(row().updatedBy).toBe("user_admin");
    const m2 = await upsertLimits(t.db, admin, { scope: "group", groupId: trusted.id, modelId: "claude-sonnet-5-5", values: { usdPerUserDay: null } });
    expect(m2.rows.find((r) => r.modelId === "claude-sonnet-5-5")!.stored).toMatchObject({ usdPerUserDay: null, auditsPerUserDay: 7 });
    expect(m2.rows.find((r) => r.modelId === "claude-sonnet-5-5")!.effective.usdPerUserDay).toEqual({ value: "5.000000", source: "group" });
    expect(await lastAudit("limits.update")).toMatchObject({
      targetType: "limits",
      targetId: `group:${trusted.id}:claude-sonnet-5-5`,
      before: { usdPerUserDay: "3.000000", auditsPerUserDay: 7 },
      after: { usdPerUserDay: null, auditsPerUserDay: 7 },
    });
  });

  it("validates the level and the values", async () => {
    const trusted = await group("Trusted");
    await expect(upsertLimits(t.db, admin, { scope: "group", values: { enabled: true } })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", groupId: trusted.id, values: {} })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", modelId: "gpt-9" as never, values: {} })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", values: { usdPerUserDay: "-1" } })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", values: { usdPerUserDay: "1.1234567" } })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", values: { usdPerUserDay: 1e21 } })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", values: { usdPerUserDay: "99999999.5" } })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", values: { auditsPerUserDay: 1.5 } })).rejects.toBeInstanceOf(InputError);
    await expect(upsertLimits(t.db, admin, { scope: "global", values: { unknownKnob: 1 } as never })).rejects.toBeInstanceOf(InputError);
  });
});

describe("settings", () => {
  it("updates the kill switch and comparison size, validated and logged", async () => {
    const s = await updateSettings(t.db, admin, { aiEnabled: false, compareMaxModels: 2 });
    expect(s).toMatchObject({ aiEnabled: false, compareMaxModels: 2, newUserGroupId: null, updated: { aiEnabled: { by: "user_admin" } } });
    expect(await lastAudit("settings.update")).toMatchObject({ before: { aiEnabled: true, compareMaxModels: 4 }, after: { aiEnabled: false, compareMaxModels: 2 } });
    await expect(updateSettings(t.db, admin, { compareMaxModels: 7 })).rejects.toBeInstanceOf(InputError);
    await expect(updateSettings(t.db, admin, { newUserGroupId: "00000000-0000-4000-8000-000000000000" })).rejects.toMatchObject({ status: 404 });
    await updateSettings(t.db, admin, { aiEnabled: true, compareMaxModels: 4 });
  });
});

describe("users and usage", () => {
  beforeAll(async () => {
    for (const id of ["user_ann", "user_bob"]) await touchUser(t.db, id, async () => `${id}@example.com`);
    const run = await reserveRun(t.db, { userId: "user_ann", kind: "audit", url: "https://ann.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.2 }, at: AT });
    if (!run.ok) throw new Error("expected a reservation");
    await settleRun(t.db, run.reservation, { status: "done", byModel: { "deepseek-flash": { usd: 0.05, calls: 3, inputTokens: 900, outputTokens: 90 } } });
    await reserveRun(t.db, { userId: "user_ann", kind: "compare", url: "https://ann.example/", models: ["deepseek-flash", "deepseek-v4-pro"], estimateUsd: { "deepseek-flash": 0.1, "deepseek-v4-pro": 0.3 }, at: AT });
  });

  it("suspends and reactivates a user, and places an unseen user in a group", async () => {
    expect(await setUserStatus(t.db, admin, { userId: "user_bob", status: "suspended", reason: "Spam runs" })).toMatchObject({ status: "suspended", statusReason: "Spam runs" });
    expect(await lastAudit("user.status")).toMatchObject({ targetId: "user_bob", before: { status: "active" }, after: { status: "suspended", statusReason: "Spam runs" } });
    expect(await setUserStatus(t.db, admin, { userId: "user_bob", status: "active" })).toMatchObject({ status: "active", statusReason: null });
    const trusted = await group("Trusted");
    expect(await setUserGroup(t.db, admin, { userId: "user_unseen", groupId: trusted.id })).toMatchObject({ id: "user_unseen", groupName: "Trusted" });
    expect(await lastAudit("user.group")).toMatchObject({ before: null, after: { groupId: trusted.id } });
    await expect(setUserGroup(t.db, admin, { userId: "bad id!", groupId: trusted.id })).rejects.toBeInstanceOf(InputError);
  });

  it("lists users from the database with today's and this month's usage", async () => {
    const r = await listUsersWithUsage(t.db, null, { query: "user_ann" }, AT);
    expect(r).toMatchObject({ totalCount: 1, source: "database" });
    // 0.05 settled plus the comparison's 0.40 still reserved; the comparison counts 2 audits.
    expect(r.users[0]).toMatchObject({ id: "user_ann", email: "user_ann@example.com", seen: true, groupName: "Free", usage: { todayUsd: "0.450000", monthUsd: "0.450000", todayAudits: 3 } });
  });

  it("joins Clerk's user list, showing signed-up users who were never seen", async () => {
    const dir: UserDirectory = {
      getUser: async (id) => (id === "user_new" ? { id, email: "new@example.com", name: "New Person", createdAt: Date.UTC(2030, 4, 1), lastSignInAt: null, twoFactorEnabled: false, banned: false, locked: false } : null),
      listUsers: async () => ({
        users: [
          { id: "user_new", email: "new@example.com", name: "New Person", createdAt: Date.UTC(2030, 4, 1), lastSignInAt: null, twoFactorEnabled: false, banned: false, locked: false },
          { id: "user_ann", email: "ann@example.com", name: null, createdAt: null, lastSignInAt: null, twoFactorEnabled: true, banned: false, locked: false },
        ],
        totalCount: 2,
      }),
    };
    const r = await listUsersWithUsage(t.db, dir, {}, AT);
    expect(r.source).toBe("clerk");
    expect(r.users[0]).toMatchObject({ id: "user_new", seen: false, groupId: null, signedUpAt: "2030-05-01T00:00:00.000Z", usage: { todayAudits: 0 } });
    expect(r.users[1]).toMatchObject({ id: "user_ann", email: "ann@example.com", twoFactorEnabled: true, seen: true, usage: { todayAudits: 3 } });
    const detail = await getUserDetail(t.db, dir, "user_new", AT);
    expect(detail?.user.seen).toBe(false);
    expect(detail?.limits.find((l) => l.modelId === "claude-opus-5-5")?.effective.enabled.value).toBe(false); // the new-user group's
    expect(await getUserDetail(t.db, dir, "user_nobody", AT)).toBeNull();
  });

  it("lists runs newest first with per-model costs, filtered and paged by cursor", async () => {
    const all = await listRuns(t.db, { userId: "user_ann" });
    expect(all.runs.map((r) => r.kind).sort()).toEqual(["audit", "compare"]);
    const page1 = await listRuns(t.db, { userId: "user_ann", limit: 1 });
    expect(page1.runs).toHaveLength(1);
    const page2 = await listRuns(t.db, { userId: "user_ann", limit: 1, cursor: page1.nextCursor! });
    expect(page2.runs).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    expect(new Set([page1.runs[0].id, page2.runs[0].id]).size).toBe(2);
    const audit = (await listRuns(t.db, { userId: "user_ann", kind: "audit" })).runs[0];
    expect(audit).toMatchObject({ status: "done", reservedUsd: "0.200000", costUsd: "0.050000", calls: 3, byModel: [{ modelId: "deepseek-flash", costUsd: "0.050000", inputTokens: 900 }] });
    expect((await listRuns(t.db, { modelId: "deepseek-v4-pro" })).runs.every((r) => r.models.includes("deepseek-v4-pro"))).toBe(true);
    await expect(listRuns(t.db, { cursor: "not-a-cursor" })).rejects.toBeInstanceOf(InputError);
  });

  it("pages the audit log by cursor and filters by target", async () => {
    const p1 = await listAuditLog(t.db, { limit: 2 });
    const p2 = await listAuditLog(t.db, { limit: 2, cursor: p1.nextCursor! });
    expect(Number(p2.entries[0].id)).toBeLessThan(Number(p1.entries[1].id));
    const bob = await listAuditLog(t.db, { targetType: "user", targetId: "user_bob" });
    expect(bob.entries.map((e) => e.action)).toEqual(["user.status", "user.status", "user.first_seen"]);
  });

  it("summarises the service's spend against its caps", async () => {
    const s = await spendSummary(t.db, AT);
    expect(s).toMatchObject({ day: "2030-05-20", month: "2030-05", today: { usd: "0.450000", capUsd: "10.000000", capSource: "global", runs: 2, audits: 3 } });
    expect(s.today.byModel.find((m) => m.modelId === "deepseek-flash")).toMatchObject({ usd: "0.150000", capUsd: "10.000000" });
    expect(s.today.byGroup.find((g) => g.name === "Free")).toMatchObject({ usd: "0.450000", capSource: "global" });
    expect(s.thisMonth.usd).toBe("0.450000");
  });

  it("gives the account page its usage, limits and which models would run", async () => {
    const me = await getMyUsage(t.db, "user_ann", { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" }, AT);
    expect(me).toMatchObject({
      user: { id: "user_ann", groupName: "Free", status: "active" },
      aiEnabled: true,
      today: { usd: "0.450000", audits: 3, limitUsd: "1.000000", limitAudits: 5 },
      month: { usd: "0.450000", limitUsd: "10.000000" },
      defaultProfile: { estimateUsd: "0.412400", refusal: null },
    });
    expect(me).not.toHaveProperty("user.statusReason");
    const byId = Object.fromEntries(me.models.map((m) => [m.modelId, m]));
    expect(byId["claude-opus-5-5"]).toMatchObject({ enabled: false, estimateUsd: "2.079000", refusal: { reason: "model_disabled" } });
    expect(byId["claude-sonnet-5-5"]).toMatchObject({ enabled: true, refusal: { reason: "user_spend", message: expect.stringContaining("$1.00 daily") } });
    expect(byId["deepseek-flash"]).toMatchObject({ refusal: null, today: { usd: "0.150000", audits: 2 } });
  });

  it("gives every set of configs the reservation's own verdict, so the pickers match the server", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");
    vi.stubEnv("DEEPSEEK_API_KEY", "test-deepseek-key");
    const day = new Date("2030-06-01T12:00:00Z"); // a day of its own
    const trusted = (await group("Trusted")).id;
    for (const u of ["user_pool_spender", "user_pool_trusted", "user_pool_free"]) await touchUser(t.db, u, async () => null);
    await setUserGroup(t.db, admin, { userId: "user_pool_trusted", groupId: trusted });
    const spendPool = (usd: string) => t.db`
      insert into runs (user_id, kind, url, models, mode, units, status, reserved_usd, cost_usd, started_at)
      values ('user_pool_spender', 'audit', 'https://pool.example/', '{}', 'live', 0, 'done', ${usd}::numeric, ${usd}::numeric, ${day.toISOString()}::timestamptz)`;
    const reserve = (userId: string, ids: ("opus-sonnet" | "competition")[]) =>
      reserveRun(t.db, { userId, kind: "compare", url: "https://pool.example/", models: [], units: ids.length, estimateUsd: compareEstimateByModel(ids.map(configProfile)), at: day });

    await spendPool("8.500000"); // $1.50 of the service's $10.00 left
    const rich = await getMyUsage(t.db, "user_pool_trusted", undefined, day);
    // Opus alone ($2.08) does not fit, but Opus + Sonnet ($1.47) does: the picker must not block it.
    expect(rich.models.find((m) => m.modelId === "claude-opus-5-5")?.refusal).toMatchObject({ reason: "global_spend" });
    expect(rich.plans["opus-sonnet"]).toBeNull();
    expect(await reserve("user_pool_trusted", ["opus-sonnet"])).toMatchObject({ ok: true, reservation: { mode: "live" } });

    await spendPool("0.000000");
    const free = await getMyUsage(t.db, "user_pool_free", undefined, day);
    // Now $0.03 is left: Sonnet's own refusal is the user's cap, which used to hide the pool's.
    expect(free.plans["competition"]).toMatchObject({ reason: "global_spend", message: expect.stringContaining("the service's $10.00 daily AI budget") });
    expect(await reserve("user_pool_free", ["competition"])).toMatchObject({ ok: false, refusal: { reason: "global_spend" } });
    expect(Object.keys(free.plans)).toHaveLength(56); // every set of up to compare_max_models (4) of the six configs: 6 + 15 + 20 + 15
    vi.unstubAllEnvs();
    // Without a key the config is unavailable, and says so.
    expect((await getMyUsage(t.db, "user_pool_free", undefined, new Date("2030-06-02T12:00:00Z"))).plans["deepseek"]).toMatchObject({ reason: "unavailable", resets: false });
  });
});

describe("deep audits", () => {
  it("resolves the seeded knob (global 0, Trusted 2), sets and clears it, and logs before and after", async () => {
    const free = await group("Free");
    const trusted = await group("Trusted");
    const caps = (await getLimitsMatrix(t.db, "group", free.id)).rows[0].stored;
    expect(await getDeepAuditsLimit(t.db, "global")).toEqual({ stored: 0, effective: { value: 0, source: "global" } });
    expect(await getDeepAuditsLimit(t.db, "group", trusted.id)).toEqual({ stored: 2, effective: { value: 2, source: "group" } });
    expect(await setDeepAuditsLimit(t.db, admin, { scope: "group", groupId: free.id, value: 1 })).toEqual({ stored: 1, effective: { value: 1, source: "group" } });
    expect(await lastAudit("limits.update")).toMatchObject({ after: { deepAuditsPerUserDay: 1 } });
    expect(await setDeepAuditsLimit(t.db, admin, { scope: "group", groupId: free.id, value: null })).toEqual({ stored: null, effective: { value: 0, source: "global" } });
    expect(await lastAudit("limits.update")).toMatchObject({ before: { deepAuditsPerUserDay: 1 }, after: { deepAuditsPerUserDay: null } });
    await expect(setDeepAuditsLimit(t.db, admin, { scope: "global", value: -1 })).rejects.toBeInstanceOf(InputError);
    await expect(setDeepAuditsLimit(t.db, admin, { scope: "global", value: 1.5 })).rejects.toBeInstanceOf(InputError);
    await expect(setDeepAuditsLimit(t.db, admin, { scope: "group", groupId: "00000000-0000-4000-8000-000000000000", value: 1 })).rejects.toBeInstanceOf(InputError);
    // Only the deep column changes: the Free level's dollar caps are untouched.
    expect((await getLimitsMatrix(t.db, "group", free.id)).rows[0].stored).toEqual(caps);
  });

  it("shows a user's deep access and active job, and links a deep run to its job", async () => {
    const trusted = await group("Trusted");
    await setUserGroup(t.db, admin, { userId: "user_deep", groupId: trusted.id });
    const run = await reserveRun(t.db, { userId: "user_deep", kind: "deep", url: "https://deep.example/", models: [], estimateUsd: {} });
    if (!run.ok) throw new Error("expected a reservation");
    const [job] = await t.db`
      insert into deep_audits (user_id, run_id, url, site, mode, ai, max_pages, status, estimate_usd)
      values ('user_deep', ${run.reservation.runId}::uuid, 'https://deep.example/', 'deep.example', 'standard', 'code-only', 10, 'queued', 0)
      returning id::text as id`;
    expect((await getMyUsage(t.db, "user_deep")).deep).toEqual({ allowed: true, perDay: 2, usedToday: 1, activeId: job.id });
    expect((await getMyUsage(t.db, "user_ann", undefined, AT)).deep).toMatchObject({ allowed: false, perDay: 0, activeId: null });
    const runs = await listRuns(t.db, { userId: "user_deep", kind: "deep" });
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({ kind: "deep", deepId: job.id });
  });
});

// The admin dashboard's server side: every page body and every server action checks requireAdmin()
// itself (a denied caller gets the 404 page or NOT_FOUND and changes nothing), and every action
// validates its form. Runs the real auth and library code against an in-process Postgres.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getSettings, listGroups, setUserGroup } from "@/lib/admin";
import { listAuditLog, type Actor } from "@/lib/audit-log";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";

const mock = vi.hoisted(() => ({ db: null as Db | null }));
vi.mock("@/lib/db", async (orig) => ({ ...(await orig<typeof import("@/lib/db")>()), getDb: () => mock.db }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9", "x-railway-request-id": "req-test" }) }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => undefined }));

const actions = await import("./actions");
const { OverviewBody } = await import("./_views/overview");
const { UsersBody } = await import("./_views/users");
const { UserBody } = await import("./_views/user");
const { GroupsBody, GroupBody } = await import("./_views/groups");
const { LimitsBody } = await import("./_views/limits");
const { LogsBody } = await import("./_views/logs");
const { AnalyticsBody } = await import("./_views/analytics");
const { analyticsDays, latestRequests, topHosts } = await import("./_lib/queries");
const { capLevel, dayBound, diffLines, usdText } = await import("./_lib/format");

let t: { db: Db; close: () => Promise<void> };
let freeId = "";
let trustedId = "";
const seedActor: Actor = { type: "admin", id: "user_seed", requestId: null, ipHash: null };

beforeAll(async () => {
  t = await testDb();
  mock.db = t.db;
  const groups = await listGroups(t.db);
  freeId = groups.find((g) => g.name === "Free")!.id;
  trustedId = groups.find((g) => g.name === "Trusted")!.id;
  await setUserGroup(t.db, seedActor, { userId: "user_member", groupId: trustedId });
});
afterAll(() => t.close());

// member: a fresh id per test where a denial row is checked, since denials are logged once an hour
// per user and reason.
function as(who: "admin" | "member" | "signed-out", member = "user_member") {
  vi.stubEnv("CLERK_SECRET_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "");
  vi.stubEnv("ADMIN_USER_IDS", "");
  vi.stubEnv("DEV_AUTH_USER", who === "signed-out" ? "" : who === "admin" ? "user_admin" : member);
  vi.stubEnv("DEV_ADMIN", who === "admin" ? "1" : "");
}
beforeEach(() => as("admin"));
afterEach(() => vi.unstubAllEnvs());

const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  f.set("$ACTION_ID_abc", ""); // React's own field, ignored
  return f;
};
const START = { ok: true, message: "" };
const none = Promise.resolve({});
const changes = async () => (await t.db`select count(*)::int as n from audit_log where action not in ('admin.denied', 'user.first_seen')`)[0].n as number;
const denials = async () => (await listAuditLog(t.db, { action: "admin.denied", limit: 200 })).entries;

const pages: [string, string, () => Promise<unknown>][] = [
  ["overview", "/admin", () => OverviewBody()],
  ["users", "/admin/users", () => UsersBody({ searchParams: none })],
  ["user", "/admin/users/[id]", () => UserBody({ params: Promise.resolve({ id: "user_member" }) })],
  ["groups", "/admin/groups", () => GroupsBody({ searchParams: none })],
  ["group", "/admin/groups/[id]", () => GroupBody({ params: Promise.resolve({ id: trustedId }) })],
  ["limits", "/admin/limits", () => LimitsBody()],
  ["logs (audit)", "/admin/logs", () => LogsBody({ searchParams: none })],
  ["logs (runs)", "/admin/logs", () => LogsBody({ searchParams: Promise.resolve({ view: "runs" }) })],
  ["analytics", "/admin/analytics", () => AnalyticsBody()],
];

const NOT_FOUND = { digest: expect.stringContaining("404") };

describe("admin pages", () => {
  it.each(pages)("%s: a signed-in non-admin gets the 404 page, and the denial is logged", async (name, path, body) => {
    const member = `user_member_${name.replace(/\W+/g, "_")}`;
    as("member", member);
    const before = (await denials()).length;
    await expect(body()).rejects.toMatchObject(NOT_FOUND);
    const rows = await denials();
    expect(rows.length).toBe(before + 1);
    expect(rows[0]).toMatchObject({ actorType: "user", actorId: member, after: { reason: "not_admin", path }, requestId: "req-test", ipHash: expect.any(String) });
  });

  it.each(pages)("%s: signed out gets the 404 page and writes nothing", async (_, __, body) => {
    as("signed-out");
    const before = (await denials()).length;
    await expect(body()).rejects.toMatchObject(NOT_FOUND);
    expect((await denials()).length).toBe(before);
  });

  it.each(pages)("%s: renders for an admin", async (_, __, body) => {
    await expect(body()).resolves.toBeTruthy();
  });

  it("answers 404 for an unknown user or group, or a malformed id", async () => {
    await expect(UserBody({ params: Promise.resolve({ id: "user_nobody" }) })).rejects.toMatchObject(NOT_FOUND);
    await expect(UserBody({ params: Promise.resolve({ id: "bad id; drop" }) })).rejects.toMatchObject(NOT_FOUND);
    await expect(GroupBody({ params: Promise.resolve({ id: "not-a-uuid" }) })).rejects.toMatchObject(NOT_FOUND);
    await expect(GroupBody({ params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000000" }) })).rejects.toMatchObject(NOT_FOUND);
  });

  it("shows the no-database state instead of failing", async () => {
    mock.db = null;
    try {
      await expect(OverviewBody()).resolves.toBeTruthy();
    } finally {
      mock.db = t.db;
    }
  });
});

describe("audit analytics queries", () => {
  it("count requests per UTC day, people per host, and show the latest with each run's cost", async () => {
    const at = new Date("2031-04-10T12:00:00Z");
    const [run] = await t.db`
      insert into runs (user_id, kind, url, models, mode, units, status, reserved_usd, cost_usd, started_at)
      values ('user_member', 'audit', 'https://a.example/', '{deepseek-flash}', 'live', 1, 'done', 0.07, 0.012, '2031-04-10T09:00:00Z') returning id`;
    await t.db`
      insert into audit_requests (at, kind, url, host, user_id, visitor, models, outcome, run_id) values
        ('2031-04-10T09:00:00Z', 'audit', 'https://a.example/', 'a.example', 'user_member', null, '{deepseek-flash}', 'live', ${run.id}::uuid),
        ('2031-04-10T10:00:00Z', 'audit', 'https://a.example/', 'a.example', 'anonymous', 'aaaaaaaaaaaaaaaa', '{deepseek-flash}', 'cached', null),
        ('2031-04-10T11:00:00Z', 'audit', 'https://a.example/x', 'a.example', 'anonymous', 'aaaaaaaaaaaaaaaa', '{deepseek-flash}', 'visitor-limit', null),
        ('2031-04-09T23:59:00Z', 'compare', 'https://b.example/', 'b.example', 'user_member', null, '{deepseek-flash}', 'refused', null),
        ('2031-03-01T00:00:00Z', 'audit', 'https://old.example/', 'old.example', 'anonymous', 'bbbbbbbbbbbbbbbb', '{deepseek-flash}', 'failed', null)`;

    const days = await analyticsDays(t.db, at);
    expect(days).toHaveLength(14);
    expect(days[0]).toEqual({ day: "2031-04-10", requests: 3, signedIn: 1, anonymous: 2, visitors: 1, users: 1, live: 1, codeOnly: 0, cached: 1, limited: 1, failed: 0, usd: "0.012000" });
    expect(days[1]).toMatchObject({ day: "2031-04-09", requests: 1, signedIn: 1, limited: 1, usd: "0" });
    expect(days[13]).toMatchObject({ day: "2031-03-28", requests: 0 });

    expect(await topHosts(t.db, at)).toEqual([
      { host: "a.example", requests: 3, people: 2, lastAt: "2031-04-10T11:00:00.000Z" },
      { host: "b.example", requests: 1, people: 1, lastAt: "2031-04-09T23:59:00.000Z" },
    ]);
    const latest = (await latestRequests(t.db)).filter((r) => r.at.startsWith("2031-"));
    expect(latest.map((r) => [r.url, r.visitor, r.outcome, r.usd])).toEqual([
      ["https://a.example/x", "aaaaaaaaaaaaaaaa", "visitor-limit", null],
      ["https://a.example/", "aaaaaaaaaaaaaaaa", "cached", null],
      ["https://a.example/", null, "live", "0.012000"],
      ["https://b.example/", null, "refused", null],
      ["https://old.example/", "bbbbbbbbbbbbbbbb", "failed", null],
    ]);
    await expect(AnalyticsBody()).resolves.toBeTruthy();
  });
});

describe("admin actions", () => {
  const valid = () =>
    [
      ["setAiEnabled", actions.setAiEnabled, { value: "off", confirm: "yes" }],
      ["setCompareMax", actions.setCompareMax, { value: "2" }],
      ["setNewUserGroup", actions.setNewUserGroup, { groupId: trustedId }],
      ["saveLimits", actions.saveLimits, { scope: "global", groupId: "", modelId: "", enabled: "", auditsPerUserDay: "1", usdPerUserDay: "", usdPerUserMonth: "", usdTotalDay: "" }],
      ["changeUserGroup", actions.changeUserGroup, { userId: "user_member", groupId: freeId }],
      ["changeUserStatus", actions.changeUserStatus, { userId: "user_member", status: "suspended", reason: "test" }],
      ["createGroup", actions.createGroupAction, { name: "Intruders", description: "" }],
      ["renameGroup", actions.renameGroupAction, { groupId: trustedId, name: "Owned", description: "" }],
      ["deleteGroup", actions.deleteGroupAction, { groupId: trustedId, confirm: "yes" }],
    ] as const;

  it("every action refuses a non-admin with NOT_FOUND, changes nothing and logs the denial", async () => {
    for (const who of ["member", "signed-out"] as const) {
      for (const [name, action, input] of valid()) {
        as(who, `user_member_${name}`);
        const before = await changes();
        expect(await action(START, form(input)), name).toEqual({ ok: false, message: "Not found." });
        expect(await changes(), name).toBe(before);
        if (who === "member") expect((await denials())[0].after, name).toEqual({ reason: "not_admin", path: `/admin/actions/${name}` });
      }
    }
    const settings = await getSettings(t.db);
    expect(settings).toMatchObject({ aiEnabled: true, compareMaxModels: 4, newUserGroupId: null });
    expect((await listGroups(t.db)).map((g) => g.name)).toEqual(["Free", "Anonymous", "Trusted"]);
  });

  it("validates the limits form per field and saves only changed knobs", async () => {
    const row = { scope: "group", groupId: trustedId, modelId: "deepseek-flash", enabled: "", auditsPerUserDay: "", usdPerUserDay: "", usdPerUserMonth: "", usdTotalDay: "" };
    const bad = await actions.saveLimits(START, form({ ...row, auditsPerUserDay: "2.5", usdPerUserDay: "abc", usdTotalDay: "100001", enabled: "maybe" }));
    expect(bad.ok).toBe(false);
    expect(Object.keys(bad.fieldErrors!).sort()).toEqual(["auditsPerUserDay", "enabled", "usdPerUserDay", "usdTotalDay"]);
    expect(bad.values).toMatchObject({ usdPerUserDay: "abc" }); // the form keeps what was typed
    expect(await actions.saveLimits(START, form({ ...row, modelId: "gpt-x" }))).toMatchObject({ ok: false, fieldErrors: { modelId: expect.any(String) } });
    expect(await actions.saveLimits(START, form({ ...row, scope: "group", groupId: "" }))).toMatchObject({ ok: false, message: "Choose a group." });

    const before = await changes();
    expect(await actions.saveLimits(START, form(row))).toEqual({ ok: true, message: "No changes to save." });
    expect(await changes()).toBe(before);
    expect(await actions.saveLimits(START, form({ ...row, enabled: "off", usdPerUserDay: "$0.75" }))).toEqual({ ok: true, message: "Saved." });
    const [entry] = (await listAuditLog(t.db, { action: "limits.update", limit: 1 })).entries;
    expect(entry).toMatchObject({ actorType: "admin", actorId: "user_admin", targetId: `group:${trustedId}:deepseek-flash`, after: { enabled: false, usdPerUserDay: "0.750000" } });
    // "0.75" equals the stored "0.750000": no second write.
    expect(await actions.saveLimits(START, form({ ...row, enabled: "off", usdPerUserDay: "0.75" }))).toEqual({ ok: true, message: "No changes to save." });
  });

  it("the kill switch needs its confirm box", async () => {
    expect(await actions.setAiEnabled(START, form({ value: "off" }))).toMatchObject({ ok: false, fieldErrors: { confirm: "Tick the box to confirm." } });
    expect((await getSettings(t.db)).aiEnabled).toBe(true);
    expect(await actions.setAiEnabled(START, form({ value: "off", confirm: "yes" }))).toMatchObject({ ok: true });
    expect((await getSettings(t.db)).aiEnabled).toBe(false);
    expect(await actions.setAiEnabled(START, form({ value: "on", confirm: "yes" }))).toMatchObject({ ok: true });
    expect((await listAuditLog(t.db, { action: "settings.update", limit: 1 })).entries[0]).toMatchObject({ before: { aiEnabled: false }, after: { aiEnabled: true } });
  });

  it("validates settings", async () => {
    expect(await actions.setCompareMax(START, form({ value: "9" }))).toMatchObject({ ok: false, fieldErrors: { value: expect.any(String) } });
    expect(await actions.setNewUserGroup(START, form({ groupId: "nope" }))).toMatchObject({ ok: false, fieldErrors: { groupId: expect.any(String) } });
    expect(await actions.setNewUserGroup(START, form({ groupId: "00000000-0000-4000-8000-000000000000" }))).toMatchObject({ ok: false, message: "That group does not exist." });
  });

  it("validates user changes: a suspension needs a reason", async () => {
    expect(await actions.changeUserStatus(START, form({ userId: "user_member", status: "suspended", reason: " " }))).toMatchObject({ ok: false, fieldErrors: { reason: "Give a reason for the suspension." } });
    expect(await actions.changeUserStatus(START, form({ userId: "user_member", status: "banned", reason: "x" }))).toMatchObject({ ok: false, fieldErrors: { status: expect.any(String) } });
    expect(await actions.changeUserGroup(START, form({ userId: "user_member", groupId: "x" }))).toMatchObject({ ok: false, fieldErrors: { groupId: "Choose a group." } });
    expect(await actions.changeUserStatus(START, form({ userId: "user_member", status: "suspended", reason: "Abuse report" }))).toMatchObject({ ok: true });
    expect((await listAuditLog(t.db, { action: "user.status", limit: 1 })).entries[0]).toMatchObject({ targetId: "user_member", after: { status: "suspended", statusReason: "Abuse report" } });
    expect(await actions.changeUserStatus(START, form({ userId: "user_member", status: "active", reason: "" }))).toMatchObject({ ok: true, message: "Reactivated." });
  });

  it("validates groups: name, duplicates, the default group, and the delete confirm", async () => {
    expect(await actions.createGroupAction(START, form({ name: "  ", description: "" }))).toMatchObject({ ok: false, fieldErrors: { name: "Give the group a name." } });
    expect(await actions.createGroupAction(START, form({ name: "x".repeat(61), description: "" }))).toMatchObject({ ok: false, fieldErrors: { name: expect.any(String) } });
    expect(await actions.createGroupAction(START, form({ name: "Pending", description: "Waiting for approval" }))).toMatchObject({ ok: true, message: "Created Pending." });
    expect(await actions.createGroupAction(START, form({ name: "Pending", description: "" }))).toMatchObject({ ok: false, message: "A group with that name already exists." });
    const pending = (await listGroups(t.db)).find((g) => g.name === "Pending")!;
    expect(await actions.deleteGroupAction(START, form({ groupId: pending.id }))).toMatchObject({ ok: false, fieldErrors: { confirm: expect.any(String) } });
    expect(await actions.deleteGroupAction(START, form({ groupId: freeId, confirm: "yes" }))).toMatchObject({ ok: false, message: "The default group cannot be deleted." });
    await expect(actions.deleteGroupAction(START, form({ groupId: pending.id, confirm: "yes" }))).rejects.toMatchObject({ digest: expect.stringContaining("/admin/groups?moved=0") });
    expect((await listGroups(t.db)).map((g) => g.name)).not.toContain("Pending");
  });
});

describe("display helpers", () => {
  it("diffs before and after per key", () => {
    expect(diffLines({ a: 1, b: null }, { a: 2, b: null, c: "x" })).toEqual([
      { key: "a", before: "1", after: "2", changed: true },
      { key: "b", before: "none", after: "none", changed: false },
      { key: "c", before: "—", after: "x", changed: true },
    ]);
    expect(diffLines(null, { reason: "not_admin" })).toEqual([{ key: "reason", before: "—", after: "not_admin", changed: true }]);
    expect(diffLines(null, null)).toEqual([]);
  });

  it("labels spend against a cap in words", () => {
    expect(capLevel("1.000000", "10.000000")).toMatchObject({ pct: 10, word: "Within cap" });
    expect(capLevel("8.000000", "10.000000")).toMatchObject({ word: "Near cap" });
    expect(capLevel("10.000000", "10.000000")).toMatchObject({ word: "At cap" });
    expect(capLevel("0.000000", "0.000000")).toMatchObject({ word: "Cap is zero" });
    expect(capLevel("1.000000", null)).toMatchObject({ pct: null, word: "No cap" });
  });

  it("formats money and day bounds", () => {
    expect([usdText("1.624000"), usdText("0.003100"), usdText("0.000000")]).toEqual(["$1.62", "$0.0031", "$0.00"]);
    expect(dayBound("2026-11-29")).toBe("2026-11-29T00:00:00.000Z");
    expect(dayBound("2026-11-29", true)).toBe("2026-11-30T00:00:00.000Z");
    expect([dayBound("2026-13-45"), dayBound("yesterday"), dayBound(undefined)]).toEqual([null, null, null]);
  });
});

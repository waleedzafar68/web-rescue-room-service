import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { actorFor } from "./audit-log";
import { getUser, requireAdmin } from "./auth";
import type { DirectoryUser, UserDirectory } from "./clerk";
import type { Db } from "./db";
import { testDb } from "./db/testing";

const req = () => new Request("https://app.example/api/admin/users", { method: "GET", headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" } });

function directory(users: Partial<DirectoryUser>[]): UserDirectory & { getUser: ReturnType<typeof vi.fn> } {
  const full = users.map((u) => ({ email: null, name: null, createdAt: null, lastSignInAt: null, twoFactorEnabled: false, banned: false, locked: false, id: "?", ...u }));
  return {
    getUser: vi.fn(async (id: string) => full.find((u) => u.id === id) ?? null),
    listUsers: async () => ({ users: full, totalCount: full.length }),
  };
}

describe("getUser", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns nobody without a session or DEV_AUTH_USER", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    expect(await getUser(req(), { db: null })).toBeNull();
    expect(await getUser(req(), { db: null, clerkUserId: async () => null })).toBeNull();
  });

  it("returns the Clerk session's user", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    expect(await getUser(req(), { db: null, clerkUserId: async () => "user_clerk_1" })).toEqual({ id: "user_clerk_1" });
  });

  it("honours DEV_AUTH_USER under development or test only", async () => {
    vi.stubEnv("DEV_AUTH_USER", "owner@example.com");
    expect(await getUser(req(), { db: null })).toEqual({ id: "owner@example.com", email: "owner@example.com", dev: true });
    vi.stubEnv("NODE_ENV", "production");
    expect(await getUser(req(), { db: null, clerkUserId: async () => null })).toBeNull();
    vi.stubEnv("NODE_ENV", "staging"); // any value but development or test
    expect(await getUser(req(), { db: null, clerkUserId: async () => null })).toBeNull();
    vi.stubEnv("NODE_ENV", "development");
    expect(await getUser(req(), { db: null })).toMatchObject({ id: "owner@example.com" });
  });
});

describe("requireAdmin", () => {
  let t: { db: Db; close: () => Promise<void> };
  beforeAll(async () => {
    t = await testDb();
  });
  afterAll(() => t.close());
  afterEach(() => vi.unstubAllEnvs());

  const denials = async () => t.db`select actor_id, after, ip_hash, request_id from audit_log where action = 'admin.denied' order by id`;

  it("passes an allow-listed user with two-factor on, and checks two-factor with Clerk each time", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", " user_other , user_admin ");
    const dir = directory([{ id: "user_admin", twoFactorEnabled: true }]);
    const deps = { db: t.db, directory: dir, clerkUserId: async () => "user_admin", sessionSecondFactor: async () => true };
    expect(await requireAdmin(req(), deps)).toMatchObject({ ok: true, user: { id: "user_admin" }, actor: { type: "admin", id: "user_admin" } });
    await requireAdmin(req(), deps);
    expect(dir.getUser.mock.calls.filter(([id]) => id === "user_admin").length).toBeGreaterThanOrEqual(2);
  });

  it("denies and audit-logs a user outside the allow-list, and one without two-factor", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", "user_admin,user_no_mfa");
    const dir = directory([
      { id: "user_admin", twoFactorEnabled: true },
      { id: "user_no_mfa", twoFactorEnabled: false },
      { id: "user_plain", twoFactorEnabled: true },
    ]);
    expect(await requireAdmin(req(), { db: t.db, directory: dir, clerkUserId: async () => "user_plain" })).toMatchObject({ ok: false, status: 403, reason: "not_admin" });
    expect(await requireAdmin(req(), { db: t.db, directory: dir, clerkUserId: async () => "user_no_mfa" })).toMatchObject({ ok: false, status: 403, reason: "mfa_required" });
    const failing = { ...dir, getUser: vi.fn(async () => Promise.reject(new Error("clerk down"))) };
    expect(await requireAdmin(req(), { db: t.db, directory: failing, clerkUserId: async () => "user_admin" })).toMatchObject({ ok: false, reason: "mfa_unverified" });
    expect(await requireAdmin(req(), { db: t.db, directory: null, clerkUserId: async () => "user_admin" })).toMatchObject({ ok: false, reason: "mfa_required" }); // no Clerk: cannot verify

    const rows = await denials();
    expect(rows.map((r) => [r.actor_id, r.after.reason])).toEqual([
      ["user_plain", "not_admin"],
      ["user_no_mfa", "mfa_required"],
      ["user_admin", "mfa_unverified"],
      ["user_admin", "mfa_required"],
    ]);
    expect(rows[0].after.path).toBe("/api/admin/users");
    // Repeating a denial within the hour adds no row: any signed-up user could otherwise grow the log.
    for (let i = 0; i < 5; i++) await requireAdmin(req(), { db: t.db, directory: dir, clerkUserId: async () => "user_plain" });
    expect((await denials()).length).toBe(rows.length);
    expect(rows[0].ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(rows)).not.toContain("203.0.113.7");
  });

  it("denies a session that did not pass a second factor, even with two-factor on for the account", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", "user_old_session");
    const dir = directory([{ id: "user_old_session", twoFactorEnabled: true }]);
    const deps = { db: t.db, directory: dir, clerkUserId: async () => "user_old_session" };
    expect(await requireAdmin(req(), { ...deps, sessionSecondFactor: async () => false })).toMatchObject({ ok: false, status: 403, reason: "mfa_session" });
    expect(await requireAdmin(req(), deps)).toMatchObject({ ok: false, reason: "mfa_session" }); // no Clerk session: not verified
    expect(await requireAdmin(req(), { ...deps, sessionSecondFactor: async () => true })).toMatchObject({ ok: true });
  });

  it("records Railway's request id and client address, not ones the client sent", () => {
    const actor = (h: Record<string, string>) => actorFor("user", "u", new Headers(h));
    const forged = actor({ "x-request-id": "forged-id", "x-forwarded-for": "198.51.100.9, 203.0.113.7" });
    expect(forged.requestId).not.toBe("forged-id");
    expect(forged.ipHash).toBe(actor({ "x-forwarded-for": "203.0.113.7" }).ipHash); // the hop the proxy appended
    expect(actor({ "x-railway-request-id": "rw-1", "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.9" })).toMatchObject({
      requestId: "rw-1",
      ipHash: forged.ipHash,
    });
  });

  it("drops the two-factor rule only when ADMIN_REQUIRE_MFA is false", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", "user_no_mfa");
    const dir = directory([{ id: "user_no_mfa", twoFactorEnabled: false }]);
    const deps = { db: t.db, directory: dir, clerkUserId: async () => "user_no_mfa" };
    vi.stubEnv("ADMIN_REQUIRE_MFA", "no");
    expect(await requireAdmin(req(), deps)).toMatchObject({ ok: false, reason: "mfa_required" });
    vi.stubEnv("ADMIN_REQUIRE_MFA", "false");
    expect(await requireAdmin(req(), deps)).toMatchObject({ ok: true });
  });

  it("answers 401 to a signed-out request without writing a row", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    const before = (await denials()).length;
    expect(await requireAdmin(req(), { db: t.db, directory: null, clerkUserId: async () => null })).toMatchObject({ ok: false, status: 401, reason: "signed_out" });
    expect((await denials()).length).toBe(before);
  });

  it("makes DEV_AUTH_USER an admin with DEV_ADMIN=1, in development or test only", async () => {
    vi.stubEnv("DEV_AUTH_USER", "dev-owner");
    vi.stubEnv("ADMIN_USER_IDS", "");
    expect(await requireAdmin(req(), { db: t.db, directory: null })).toMatchObject({ ok: false, reason: "not_admin" });
    vi.stubEnv("DEV_ADMIN", "1");
    expect(await requireAdmin(req(), { db: t.db, directory: null })).toMatchObject({ ok: true, user: { id: "dev-owner", dev: true } });
    vi.stubEnv("NODE_ENV", "production");
    expect(await requireAdmin(req(), { db: t.db, directory: null, clerkUserId: async () => null })).toMatchObject({ ok: false, status: 401 });
  });
});

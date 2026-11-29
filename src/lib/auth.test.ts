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

  const passed = (email: string) => async () => ({ ok: true as const, email });
  const failed = (reason: "missing" | "invalid" | "not_configured" | "unverified") => async () => ({ ok: false as const, reason });

  it("passes an allow-listed user whose request carries a valid Access token for an admin email", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", " user_other , user_admin ");
    vi.stubEnv("ADMIN_EMAILS", "Owner@Example.com");
    const deps = { db: t.db, directory: directory([]), clerkUserId: async () => "user_admin", access: passed("owner@example.com") };
    expect(await requireAdmin(req(), deps)).toMatchObject({ ok: true, user: { id: "user_admin" }, actor: { type: "admin", id: "user_admin" } });
  });

  it("denies and audit-logs a user outside the allow-list, one without Access, and an Access email not on the list", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", "user_admin");
    vi.stubEnv("ADMIN_EMAILS", "owner@example.com");
    const base = { db: t.db, directory: directory([]) };
    // Not on the id allow-list: Access is never consulted.
    const access = vi.fn(passed("owner@example.com"));
    expect(await requireAdmin(req(), { ...base, clerkUserId: async () => "user_plain", access })).toMatchObject({ ok: false, status: 403, reason: "not_admin" });
    expect(access).not.toHaveBeenCalled();
    const admin = { ...base, clerkUserId: async () => "user_admin" };
    expect(await requireAdmin(req(), { ...admin, access: failed("missing") })).toMatchObject({ ok: false, status: 403, reason: "mfa_required" });
    expect(await requireAdmin(req(), { ...admin, access: failed("unverified") })).toMatchObject({ ok: false, reason: "mfa_unverified" });
    expect(await requireAdmin(req(), { ...admin, access: passed("stranger@example.com") })).toMatchObject({ ok: false, reason: "not_admin" });

    const rows = await denials();
    expect(rows.map((r) => [r.actor_id, r.after.reason])).toEqual([
      ["user_plain", "not_admin"],
      ["user_admin", "mfa_required"],
      ["user_admin", "mfa_unverified"],
      ["user_admin", "not_admin"],
    ]);
    expect(rows[0].after.path).toBe("/api/admin/users");
    // Repeating a denial within the hour adds no row: any signed-up user could otherwise grow the log.
    for (let i = 0; i < 5; i++) await requireAdmin(req(), { ...base, clerkUserId: async () => "user_plain", access });
    expect((await denials()).length).toBe(rows.length);
    expect(rows[0].ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(rows)).not.toContain("203.0.113.7");
  });

  it("has no switch to drop the second factor: without Access configured nobody gets in", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", "user_admin");
    vi.stubEnv("ADMIN_EMAILS", "owner@example.com");
    vi.stubEnv("ADMIN_REQUIRE_MFA", "false"); // the old switch does nothing
    vi.stubEnv("CF_ACCESS_TEAM_DOMAIN", "");
    vi.stubEnv("CF_ACCESS_AUD", "");
    const deps = { db: t.db, directory: directory([]), clerkUserId: async () => "user_admin" };
    expect(await requireAdmin(req(), deps)).toMatchObject({ ok: false, reason: "mfa_required" });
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

  it("logs one denial for a burst of concurrent requests, also from two instances", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    vi.stubEnv("ADMIN_USER_IDS", "user_admin");
    const deps = { db: t.db, directory: directory([]), clerkUserId: async () => "user_burst" };
    vi.resetModules();
    const other = await import("./auth"); // a second instance: its own in-memory map, the same database
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? requireAdmin : other.requireAdmin)(req(), deps)));
    expect((await denials()).filter((r) => r.actor_id === "user_burst")).toHaveLength(1);
  });

  it("hashes the visitor's address behind Cloudflare, and ignores CF-Connecting-IP from anyone else", () => {
    const hash = (h: Record<string, string>) => actorFor("user", "u", new Headers(h)).ipHash;
    const viaCf = (visitor: string) => hash({ "x-real-ip": "172.64.10.20", "cf-connecting-ip": visitor });
    expect(viaCf("203.0.113.7")).toBe(hash({ "x-real-ip": "203.0.113.7" }));
    expect(viaCf("203.0.113.7")).not.toBe(viaCf("198.51.100.9"));
    expect(hash({ "x-real-ip": "2606:4700::1", "cf-connecting-ip": "203.0.113.7" })).toBe(hash({ "x-real-ip": "203.0.113.7" }));
    // Straight to the host's own address, a client's CF-Connecting-IP is not believed.
    expect(hash({ "x-real-ip": "198.51.100.9", "cf-connecting-ip": "203.0.113.7" })).toBe(hash({ "x-real-ip": "198.51.100.9" }));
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

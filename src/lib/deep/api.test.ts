import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as LIST } from "@/app/api/deep/route";
import type { Actor } from "@/lib/audit-log";
import type { User } from "@/lib/auth";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";
import { flagBudgetExhausted } from "@/lib/guard";
import { ensureUser } from "@/lib/ledger";
import { formatUsd, microsUp } from "@/lib/money";
import { startDeepAudit } from "./api";
import { deepEstimate } from "./estimate";

// connection() needs a Next request scope; the routes only use it to opt out of prerendering.
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => undefined }));

const g = globalThis as { __wrrDb?: Db | null; __wrrBudgetFlags?: Map<string, number> };
let t: { db: Db; close: () => Promise<void> };
beforeAll(async () => {
  t = await testDb();
  g.__wrrDb = t.db;
  await t.db`update limits set deep_audits_per_user_day = 5 where scope = 'global' and model_id is null`;
});
afterAll(async () => {
  g.__wrrDb = undefined;
  await t.close();
});
afterEach(() => {
  vi.unstubAllEnvs();
  g.__wrrBudgetFlags?.clear();
});

const PROFILE = { rooms: "deepseek-flash", judge: "deepseek-flash" } as const;
const quote = (mode: "standard" | "full" = "standard", n = 10) => formatUsd(microsUp(deepEstimate(PROFILE, mode, n).totalUsd));
let n = 0;
const user = async (): Promise<User> => {
  const id = `user_api_${n++}`;
  await t.db.begin((tx) => ensureUser(tx, id));
  return { id, status: "active" };
};
const actor = (u: User): Actor => ({ type: "user", id: u.id, requestId: null, ipHash: null });
const start = (u: User, body: object) => startDeepAudit(t.db, u, { url: "https://shop.example/", mode: "standard", maxPages: 10, ...body }, actor(u));
const clear = () => t.db`update deep_audits set status = 'cancelled', finished_at = now() where status in ('queued', 'crawling', 'auditing', 'summarising')`;

describe("startDeepAudit", () => {
  it("validates the request before anything is reserved", async () => {
    const u = await user();
    expect(await start(u, { maxPages: 30, acceptUsd: "0" })).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    expect(await start(u, { mode: "full", codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    expect(await start(u, { url: "http://10.0.0.1/", codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 400, body: { error: "invalid_url" } });
    vi.stubEnv("RECORDED_ONLY", "1");
    expect(await start(u, { codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 503, body: { error: "store", message: "Live audits are switched off on this server." } });
    const [{ count }] = await t.db`select count(*)::int as count from runs where user_id = ${u.id}`;
    expect(count).toBe(0);
  });

  it("starts a code-only deep audit with no reservation, and refuses a second while one is active", async () => {
    const u = await user();
    const res = await start(u, { codeOnly: true, acceptUsd: "0" });
    expect(res.status).toBe(201);
    const body = res.body as { id: string; href: string };
    expect(res.body).toMatchObject({ status: "queued", ai: "code-only", estimateUsd: "0.000000", href: `/deep/${body.id}` });
    const [row] = await t.db`select site, ai, rooms_model, judge_model, status from deep_audits where id = ${body.id}::uuid`;
    expect(row).toEqual({ site: "shop.example", ai: "code-only", rooms_model: null, judge_model: null, status: "queued" });
    expect(await start(u, { codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 409, body: { error: "deep_active", activeId: body.id } });
    await clear();
  });

  it("refuses a user with no deep audits, and answers deep_busy when the service is full", async () => {
    const u = await user();
    await t.db`update limits set deep_audits_per_user_day = 0 where scope = 'global' and model_id is null`;
    try {
      expect(await start(u, { codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 403, body: { error: "deep_not_allowed", message: "Deep audits are not available for your account." } });
      vi.stubEnv("DEV_ADMIN", "1");
      expect((await start({ ...u, dev: true }, { codeOnly: true, acceptUsd: "0" })).status).toBe(201); // an allow-listed admin
    } finally {
      await t.db`update limits set deep_audits_per_user_day = 5 where scope = 'global' and model_id is null`;
      await clear();
    }
    for (let i = 0; i < 10; i++) expect((await start(await user(), { codeOnly: true, acceptUsd: "0" })).status).toBe(201);
    expect(await start(await user(), { codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 503, body: { error: "deep_busy" } });
    await clear();
    // Two starts at once with one place left: only one gets it, and the other's run is freed.
    for (let i = 0; i < 9; i++) expect((await start(await user(), { codeOnly: true, acceptUsd: "0" })).status).toBe(201);
    const [a, b] = [await user(), await user()];
    const both = await Promise.all([start(a, { codeOnly: true, acceptUsd: "0" }), start(b, { codeOnly: true, acceptUsd: "0" })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 503]);
    const [{ n }] = await t.db`select count(*)::int as n from deep_audits where status = 'queued'`;
    expect(n).toBe(10);
    const [{ open }] = await t.db`select count(*)::int as open from runs where user_id in (${a.id}, ${b.id}) and status = 'running'`;
    expect(open).toBe(1);
    await clear();
  });

  it("runs the estimate handshake and checks the models before reserving", async () => {
    const u = await user();
    vi.stubEnv("DEEPSEEK_API_KEY", "test-deepseek-key");
    const stale = formatUsd(microsUp(deepEstimate(PROFILE, "standard", 10).totalUsd) - 1);
    expect(await start(u, { profile: PROFILE, acceptUsd: stale })).toMatchObject({ status: 409, body: { error: "estimate_changed", estimateUsd: quote() } });
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    expect(await start(u, { profile: PROFILE, acceptUsd: quote() })).toMatchObject({
      status: 409,
      body: { error: "model_unavailable", message: "DeepSeek V4.1 Flash is not available right now. Choose another model, or code checks only." },
    });
    vi.stubEnv("DEEPSEEK_API_KEY", "test-deepseek-key");
    await flagBudgetExhausted("deepseek");
    expect((await start(u, { profile: PROFILE, acceptUsd: quote() })).body).toMatchObject({ error: "model_unavailable" });
    g.__wrrBudgetFlags?.clear();
    const ok = await start(u, { profile: PROFILE, acceptUsd: quote() });
    expect(ok).toMatchObject({ status: 201, body: { ai: "live", estimateUsd: quote() } });
    const [run] = await t.db`select r.kind, r.reserved_usd::text as reserved from runs r join deep_audits d on d.run_id = r.id where d.id = ${(ok.body as { id: string }).id}::uuid`;
    expect(run).toEqual({ kind: "deep", reserved: quote() });
    await clear();
  });

  it("frees the reservation when the job row cannot be stored", async () => {
    const u = await user();
    await t.db.unsafe("create function wrr_fail_deep() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$");
    await t.db.unsafe("create trigger wrr_fail_deep before insert on deep_audits for each row execute function wrr_fail_deep()");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await start(u, { codeOnly: true, acceptUsd: "0" })).toMatchObject({ status: 503, body: { error: "store" } });
      const [run] = await t.db`select status, error_code, units from runs where user_id = ${u.id}`;
      expect(run).toEqual({ status: "failed", error_code: "internal", units: 0 });
      expect(errors.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("disk full");
    } finally {
      errors.mockRestore();
      await t.db.unsafe("drop trigger wrr_fail_deep on deep_audits");
      await t.db.unsafe("drop function wrr_fail_deep()");
    }
  });
});

describe("GET /api/deep", () => {
  it("answers 401 when nobody is signed in, and lists only the user's own audits", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    const res = await LIST(new Request("https://app.example/api/deep"));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
    const u = await user();
    const own = await start(u, { codeOnly: true, acceptUsd: "0" });
    vi.stubEnv("DEV_AUTH_USER", u.id);
    const mine = await (await LIST(new Request("https://app.example/api/deep"))).json();
    expect(mine.audits.map((a: { id: string }) => a.id)).toEqual([(own.body as { id: string }).id]);
    await clear();
  });
});

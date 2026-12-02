import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Db } from "./db";
import { testDb } from "./db/testing";
import { setUserGroup } from "./admin";
import { closeAbandonedRuns, MAX_REFUSED_ROWS_PER_DAY, MAX_UNCOUNTED_RUNS_PER_DAY, modelsEnabled, reserveRun, settleRun, settlementOf, touchUser, usageSnapshot } from "./ledger";
import { createLlmClient } from "./llm";
import { estimateByModel, type ModelId } from "./models";

let t: { db: Db; close: () => Promise<void> };
beforeAll(async () => {
  t = await testDb();
});
afterAll(() => t.close());

const AT = new Date("2030-03-10T12:00:00Z");
const audit = (userId: string, estimateUsd: Partial<Record<ModelId, number>>, extra: object = {}) =>
  reserveRun(t.db, { userId, kind: "audit", url: "https://shop.example/", models: Object.keys(estimateUsd) as ModelId[], estimateUsd, at: AT, ...extra });
const setGlobal = (sql: string) => t.db.unsafe(`update limits set ${sql} where scope = 'global' and model_id is null`);

describe("users", () => {
  it("stores a first-time user in the default group once, and audit-logs it once", async () => {
    const email = vi.fn(async () => "first@example.com");
    expect(await touchUser(t.db, "user_first", email)).toEqual({ status: "active", groupId: expect.any(String) });
    await touchUser(t.db, "user_first", email);
    await Promise.all([touchUser(t.db, "user_twice", email), touchUser(t.db, "user_twice", email)]);
    // Only while the row did not exist: once for user_first, once or twice for the concurrent pair.
    expect(email.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(email.mock.calls.length).toBeLessThanOrEqual(3);
    const [u] = await t.db`select u.email, g.name from users u join groups g on g.id = u.group_id where u.id = 'user_first'`;
    expect(u).toEqual({ email: "first@example.com", name: "Free" });
    const logs = await t.db`select actor_type, actor_id, target_id, after from audit_log where action = 'user.first_seen' and target_id in ('user_first', 'user_twice')`;
    expect(logs.map((l) => l.target_id).sort()).toEqual(["user_first", "user_twice"]);
    expect(logs[0]).toMatchObject({ actor_type: "user", after: { groupId: expect.any(String), status: "active" } });
    expect(JSON.stringify(logs)).not.toContain("@example.com"); // no email in the append-only log
  });

  it("stores the email of a user an admin placed before their first visit, on that visit only", async () => {
    const [trusted] = await t.db`select id::text as id from groups where name = 'Trusted'`;
    await setUserGroup(t.db, { type: "admin", id: "user_admin", requestId: null, ipHash: null }, { userId: "user_placed", groupId: trusted.id });
    const email = vi.fn(async () => "placed@example.com");
    expect(await touchUser(t.db, "user_placed", email)).toEqual({ status: "active", groupId: trusted.id });
    await touchUser(t.db, "user_placed", email);
    expect(email).toHaveBeenCalledTimes(1);
    expect((await t.db`select email from users where id = 'user_placed'`)[0].email).toBe("placed@example.com");
  });

  it("puts new users in the configured new-user group", async () => {
    await t.db`update settings set value = to_jsonb((select id::text from groups where name = 'Trusted')) where key = 'new_user_group_id'`;
    try {
      await touchUser(t.db, "user_trusted_new", async () => null);
      expect((await t.db`select g.name from users u join groups g on g.id = u.group_id where u.id = 'user_trusted_new'`)[0].name).toBe("Trusted");
    } finally {
      await t.db`update settings set value = 'null' where key = 'new_user_group_id'`;
    }
  });
});

describe("reserveRun", () => {
  it("never lets concurrent reservations pass the user's daily cap", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => audit("user_race", { "deepseek-flash": 0.3 })));
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(3); // $1.00 / $0.30
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.refusal.reason === "user_spend")).toBe(true);
    const snap = await usageSnapshot(t.db, "user_race", (await touchUser(t.db, "user_race", async () => null)).groupId, AT);
    expect(snap.user.dayMicros).toBe(900_000);
    expect((await t.db`select count(*)::int as n from runs where user_id = 'user_race' and status = 'refused'`)[0].n).toBe(27);
  });

  it("never lets concurrent reservations from many users pass the service's daily cap", async () => {
    const at = new Date("2030-03-11T12:00:00Z"); // a fresh day
    await setGlobal("usd_total_day = 3.00");
    try {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => reserveRun(t.db, { userId: `user_crowd_${i}`, kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.7 }, at })),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(4); // $3.00 / $0.70
      const snap = await usageSnapshot(t.db, "user_crowd_0", (await touchUser(t.db, "user_crowd_0", async () => null)).groupId, at);
      expect(snap.global.dayMicros).toBeLessThanOrEqual(3_000_000);
      expect(snap.global.dayMicros).toBe(2_800_000);
    } finally {
      await setGlobal("usd_total_day = 10.00");
    }
  });

  it("stops recording refused requests past the daily cap, and still refuses them", async () => {
    const at = new Date("2030-04-01T12:00:00Z");
    await touchUser(t.db, "user_flood", async () => null);
    await t.db`update users set status = 'suspended' where id = 'user_flood'`;
    for (let i = 0; i < MAX_REFUSED_ROWS_PER_DAY + 10; i++)
      expect(await reserveRun(t.db, { userId: "user_flood", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.1 }, at })).toEqual({
        ok: false,
        refusal: { reason: "suspended" },
        ...(i < MAX_REFUSED_ROWS_PER_DAY ? { runId: expect.any(String) } : {}), // past the cap there is no row to name
      });
    expect((await t.db`select count(*)::int as n from runs where user_id = 'user_flood'`)[0].n).toBe(MAX_REFUSED_ROWS_PER_DAY);
    expect((await t.db`select count(*)::int as n from audit_log where action = 'run.refused' and actor_id = 'user_flood'`)[0].n).toBe(MAX_REFUSED_ROWS_PER_DAY);
  });

  it("counts only today's runs for everyone and this month's for the user", async () => {
    const day1 = new Date("2030-05-01T12:00:00Z");
    const day2 = new Date("2030-05-02T12:00:00Z");
    expect(await reserveRun(t.db, { userId: "user_m1", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.2 }, at: day1 })).toMatchObject({ ok: true });
    expect(await reserveRun(t.db, { userId: "user_m2", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.3 }, at: day1 })).toMatchObject({ ok: true });
    expect(await reserveRun(t.db, { userId: "user_m2", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.4 }, at: day2 })).toMatchObject({ ok: true });
    const { groupId } = await touchUser(t.db, "user_m2", async () => null);
    const snap = await usageSnapshot(t.db, "user_m2", groupId, day2);
    expect(snap.user).toMatchObject({ dayMicros: 400_000, monthMicros: 700_000, byModel: { "deepseek-flash": { dayMicros: 400_000, monthMicros: 700_000, dayAudits: 1 } } });
    expect(snap.global.dayMicros).toBe(400_000);
    expect(snap.global.byModel["deepseek-flash"]).toBe(400_000);
  });

  it("tells whether a group may use every model of a cached run", async () => {
    const [free] = await t.db`select id::text as id from groups where name = 'Free'`;
    const [trusted] = await t.db`select id::text as id from groups where name = 'Trusted'`;
    expect(await modelsEnabled(t.db, free.id, ["deepseek-flash", "claude-sonnet-5-5"])).toBe(true);
    expect(await modelsEnabled(t.db, free.id, ["deepseek-flash", "claude-opus-5-5"])).toBe(false); // the seed turns Opus off for Free
    expect(await modelsEnabled(t.db, trusted.id, ["claude-opus-5-5"])).toBe(true);
    expect(await modelsEnabled({ begin: () => Promise.reject(new Error("down")) } as unknown as Db, free.id, ["deepseek-flash"])).toBe(false);
  });

  it("counts a comparison of N models as N audits", async () => {
    const at = new Date("2030-03-12T12:00:00Z");
    const compare = (models: ModelId[]) =>
      reserveRun(t.db, { userId: "user_counts", kind: "compare", url: "https://a.example/", models, estimateUsd: Object.fromEntries(models.map((m) => [m, 0.01])), at });
    expect(await compare(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"])).toMatchObject({ ok: true });
    expect(await compare(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"])).toEqual({ ok: false, refusal: { reason: "audits", limit: 5, modelId: null }, runId: expect.any(String) });
    expect(await compare(["deepseek-flash", "deepseek-v4-pro"])).toMatchObject({ ok: true });
  });

  it("refuses a suspended user and a disabled model, and audit-logs both", async () => {
    await touchUser(t.db, "user_suspended", async () => null);
    await t.db`update users set status = 'suspended', status_reason = 'abuse report' where id = 'user_suspended'`;
    expect(await audit("user_suspended", { "deepseek-flash": 0.1 })).toEqual({ ok: false, refusal: { reason: "suspended" }, runId: expect.any(String) });
    expect(await audit("user_suspended", {}, { codeOnlyFallback: true })).toEqual({ ok: false, refusal: { reason: "suspended" }, runId: expect.any(String) }); // not even code-only

    // Free has Opus off (the seed); Trusted has it on.
    expect(await audit("user_free", { "claude-opus-5-5": 1.62 }, { codeOnlyFallback: true })).toEqual({ ok: false, refusal: { reason: "model_disabled", modelId: "claude-opus-5-5" }, runId: expect.any(String) });
    const logs = await t.db`select actor_id, after from audit_log where action = 'run.refused' and actor_id in ('user_suspended', 'user_free') order by id`;
    expect(logs.map((l) => [l.actor_id, l.after.reason])).toEqual([
      ["user_suspended", "suspended"],
      ["user_suspended", "suspended"],
      ["user_free", "model_disabled"],
    ]);
    await touchUser(t.db, "user_trusted", async () => null);
    await t.db`update users set group_id = (select id from groups where name = 'Trusted') where id = 'user_trusted'`;
    expect(await audit("user_trusted", estimateByModel({ rooms: "claude-opus-5-5", judge: "claude-opus-5-5" }))).toMatchObject({ ok: true, reservation: { mode: "live" } });
  });

  it("makes a live audit code-only when the kill switch is off, and refuses a comparison", async () => {
    await t.db`update settings set value = 'false' where key = 'ai_enabled'`;
    try {
      const r = await audit("user_kill", { "deepseek-flash": 0.1 }, { codeOnlyFallback: true });
      expect(r).toMatchObject({ ok: true, reservation: { mode: "code-only", downgradedBy: { reason: "ai_disabled" }, reserved: {} } });
      expect(await reserveRun(t.db, { userId: "user_kill", kind: "compare", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.1 }, at: AT })).toEqual({
        ok: false,
        refusal: { reason: "ai_disabled" },
        runId: expect.any(String),
      });
      const [run] = await t.db`select mode, status, error_code, reserved_usd::text from runs where user_id = 'user_kill' order by started_at, kind`;
      expect(run).toEqual({ mode: "code-only", status: "running", error_code: "ai_disabled", reserved_usd: "0.000000" });
    } finally {
      await t.db`update settings set value = 'true' where key = 'ai_enabled'`;
    }
  });

  it("never fails open: no database or a database error refuses spend", async () => {
    expect(await reserveRun(null, { userId: "u", kind: "compare", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.1 } })).toEqual({
      ok: false,
      refusal: { reason: "store" },
    });
    expect(await reserveRun(null, { userId: "u", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.1 }, codeOnlyFallback: true })).toMatchObject({
      ok: true,
      reservation: { mode: "code-only", runId: null, downgradedBy: { reason: "store" } },
    });
    const broken = { begin: async () => Promise.reject(new Error("connection refused")) } as unknown as Db;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await reserveRun(broken, { userId: "u", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.1 } })).toEqual({
      ok: false,
      refusal: { reason: "store" },
    });
    // A code-only audit is refused too: it could not be counted against the audits cap.
    for (const extra of [{ estimateUsd: {} }, { estimateUsd: { "deepseek-flash": 0.1 }, codeOnlyFallback: true }])
      expect(await reserveRun(broken, { userId: "u", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], ...extra })).toEqual({ ok: false, refusal: { reason: "store" } });
    quiet.mockRestore();
  });

  it("closes a run its instance never settled, at its reservation, once it is past any run's deadline", async () => {
    const old = await reserveRun(t.db, { userId: "user_dead", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.2 }, at: new Date(Date.now() - 20 * 60_000) });
    const recent = await reserveRun(t.db, { userId: "user_dead", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.2 }, at: new Date(Date.now() - 60_000) });
    if (!old.ok || !recent.ok) throw new Error("expected reservations");
    const status = async (id: string | null) => (await t.db`select status, error_code, cost_usd::text from runs where id = ${id}::uuid`)[0];
    // The next reservation of this user closes the old one; a run within its deadline stays running.
    expect(await audit("user_dead", { "deepseek-flash": 0.1 })).toMatchObject({ ok: true });
    expect(await status(old.reservation.runId)).toEqual({ status: "failed", error_code: "abandoned", cost_usd: "0.200000" });
    expect(await status(recent.reservation.runId)).toMatchObject({ status: "running", cost_usd: null });
    // At server start every user's are closed; nothing is left to close twice.
    const other = await reserveRun(t.db, { userId: "user_dead_2", kind: "audit", url: "https://a.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.2 }, at: new Date(Date.now() - 30 * 60_000) });
    if (!other.ok) throw new Error("expected a reservation");
    expect(await closeAbandonedRuns(t.db)).toBe(1);
    expect(await status(other.reservation.runId)).toMatchObject({ status: "failed", error_code: "abandoned" });
    expect(await closeAbandonedRuns(t.db)).toBe(0);
  });
});

describe("settleRun", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("settles an aborted run at its spend plus the worst case of the call still in flight", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test-deepseek-key");
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        if (calls++ === 0)
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }], usage: { prompt_cache_miss_tokens: 1000, completion_tokens: 100 } }), {
            headers: { "content-type": "application/json" },
          });
        return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }),
    );
    const profile = { rooms: "deepseek-flash", judge: "deepseek-flash" } as const;
    const res = await audit("user_abort", estimateByModel(profile));
    if (!res.ok) throw new Error("expected a reservation");
    const abort = new AbortController();
    const llm = createLlmClient({ profile, signal: abort.signal, now: () => AT });
    const schema = z.object({ ok: z.boolean() });
    expect(await llm.forRoom("speed").json({ system: "s", task: 'Answer {"ok":true} in JSON', schema })).toMatchObject({ ok: true });
    const hanging = llm.forRoom("content").json({ system: "s", task: 'Answer {"ok":true} in JSON', schema });
    await vi.waitFor(() => expect(calls).toBe(2));

    const owed = llm.close(); // the visitor left: spend so far plus the in-flight call's worst case
    const spent = llm.summary().totalUsd;
    expect(owed).toBeGreaterThan(spent);
    await settleRun(t.db, res.reservation, { status: "failed", errorCode: "aborted", byModel: settlementOf([llm]) });
    abort.abort();
    await hanging;

    const [run] = await t.db`select status, error_code, cost_usd::text, reserved_usd::text, calls from runs where id = ${res.reservation.runId}::uuid`;
    expect(run).toMatchObject({ status: "failed", error_code: "aborted", calls: 1 });
    const micros = Math.round(Number(run.cost_usd) * 1e6);
    expect(micros).toBeGreaterThanOrEqual(Math.floor(owed * 1e6));
    expect(micros).toBeLessThanOrEqual(Math.ceil(owed * 1e6) + 1);
    expect(Number(run.cost_usd)).toBeLessThan(Number(run.reserved_usd));
    const [m] = await t.db`select model_id, cost_usd::text, calls, input_tokens, output_tokens from run_model_costs where run_id = ${res.reservation.runId}::uuid`;
    expect(m).toEqual({ model_id: "deepseek-flash", cost_usd: run.cost_usd, calls: 1, input_tokens: 1000, output_tokens: 100 });
    // The settled amount, not the reservation, now counts against the user.
    const snap = await usageSnapshot(t.db, "user_abort", (await touchUser(t.db, "user_abort", async () => null)).groupId, AT);
    expect(snap.user.dayMicros).toBe(micros);
  });

  it("does not count an unreachable run that spent nothing as an audit, up to a daily number of them", async () => {
    const groupId = (await touchUser(t.db, "user_typo", async () => null)).groupId;
    const audits = async () => (await usageSnapshot(t.db, "user_typo", groupId, new Date())).user.dayAudits;
    for (let i = 0; i < MAX_UNCOUNTED_RUNS_PER_DAY + 1; i++) {
      const res = await reserveRun(t.db, { userId: "user_typo", kind: "compare", url: "https://typo.invalid/", models: ["deepseek-flash"], units: 1, estimateUsd: { "deepseek-flash": 0.01 } });
      if (!res.ok) throw new Error(`expected a reservation, got ${JSON.stringify(res.refusal)}`);
      await settleRun(t.db, res.reservation, { status: "failed", errorCode: "unreachable", byModel: {}, uncounted: true });
    }
    expect(await audits()).toBe(1); // only the one past MAX_UNCOUNTED_RUNS_PER_DAY counts
    // A run that spent something counts even when marked uncounted.
    const spent = await reserveRun(t.db, { userId: "user_typo", kind: "audit", url: "https://typo.invalid/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.01 } });
    if (!spent.ok) throw new Error("expected a reservation");
    await t.db`delete from runs where user_id = 'user_typo' and units = 0`; // make room under the daily number
    await settleRun(t.db, spent.reservation, { status: "failed", errorCode: "unreachable", byModel: { "deepseek-flash": { usd: 0.001, calls: 1, inputTokens: 1, outputTokens: 1 } }, uncounted: true });
    expect(await audits()).toBe(2);
  });

  it("settles a reserved model that made no call at zero", async () => {
    const res = await audit("user_idle", { "deepseek-flash": 0.05, "claude-sonnet-5-5": 0.5 });
    if (!res.ok) throw new Error("expected a reservation");
    await settleRun(t.db, res.reservation, { status: "done", byModel: { "deepseek-flash": { usd: 0.01, calls: 2, inputTokens: 10, outputTokens: 5 } } });
    const rows = await t.db`select model_id, cost_usd::text, calls from run_model_costs where run_id = ${res.reservation.runId}::uuid order by model_id`;
    expect(rows).toEqual([
      { model_id: "claude-sonnet-5-5", cost_usd: "0.000000", calls: 0 },
      { model_id: "deepseek-flash", cost_usd: "0.010000", calls: 2 },
    ]);
    const [run] = await t.db`select status, cost_usd::text, calls from runs where id = ${res.reservation.runId}::uuid`;
    expect(run).toEqual({ status: "done", cost_usd: "0.010000", calls: 2 });
  });
});

describe("deep audit runs", () => {
  const dayDeep = async (userId: string) => {
    const [u] = await t.db`select group_id::text as g from users where id = ${userId}`;
    return (await usageSnapshot(t.db, userId, u.g, AT)).user.dayDeep;
  };
  const deep = (userId: string, extra: object = {}) =>
    reserveRun(t.db, { userId, kind: "deep", url: "https://shop.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.5 }, at: AT, ...extra });

  it("refuses a deep audit unless a level turns them on or the user is an allow-listed admin", async () => {
    expect(await deep("user_deep_off")).toMatchObject({ ok: false, refusal: { reason: "deep_audits", limit: 0 } });
    expect(await deep("user_deep_admin", { deepAllowed: true })).toMatchObject({ ok: true });
  });

  it("counts deep audits a day, and a run settled uncounted does not count", async () => {
    await t.db`update limits set deep_audits_per_user_day = 1 where scope = 'global' and model_id is null`;
    try {
      const first = await deep("user_deep_count");
      if (!first.ok) throw new Error("expected a reservation");
      expect(await dayDeep("user_deep_count")).toBe(1);
      expect(await deep("user_deep_count")).toMatchObject({ ok: false, refusal: { reason: "deep_audits", limit: 1 } });
      await settleRun(t.db, first.reservation, { status: "failed", errorCode: "queue_expired", byModel: {}, uncounted: true });
      expect(await dayDeep("user_deep_count")).toBe(0);
      expect(await deep("user_deep_count")).toMatchObject({ ok: true });
    } finally {
      await t.db`update limits set deep_audits_per_user_day = 0 where scope = 'global' and model_id is null`;
    }
  });

  it("settles a run once: a second settle changes nothing", async () => {
    const r = await deep("user_deep_settle", { deepAllowed: true });
    if (!r.ok) throw new Error("expected a reservation");
    await settleRun(t.db, r.reservation, { status: "done", byModel: { "deepseek-flash": { usd: 0.1, calls: 2, inputTokens: 10, outputTokens: 5 } } });
    await settleRun(t.db, r.reservation, { status: "failed", errorCode: "internal", byModel: { "deepseek-flash": { usd: 9, calls: 9, inputTokens: 9, outputTokens: 9 } } });
    const [run] = await t.db`select status, cost_usd::text as cost, calls from runs where id = ${r.reservation.runId}::uuid`;
    expect(run).toEqual({ status: "done", cost: "0.100000", calls: 2 });
  });

  it("leaves a deep run with a job to the job's own sweeper", async () => {
    const r = await deep("user_deep_job", { deepAllowed: true });
    if (!r.ok) throw new Error("expected a reservation");
    await t.db`update runs set started_at = now() - interval '2 hours' where id = ${r.reservation.runId}::uuid`;
    await t.db`
      insert into deep_audits (user_id, run_id, url, site, mode, ai, max_pages, status, estimate_usd)
      values ('user_deep_job', ${r.reservation.runId}::uuid, 'https://shop.example/', 'shop.example', 'standard', 'live', 10, 'auditing', 0.5)`;
    await closeAbandonedRuns(t.db);
    const [run] = await t.db`select status from runs where id = ${r.reservation.runId}::uuid`;
    expect(run.status).toBe("running");
  });
});

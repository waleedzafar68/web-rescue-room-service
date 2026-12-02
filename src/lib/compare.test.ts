import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { CompareStreamEvent, Fact, Room, RoomResult } from "./contracts";
import type { Db } from "./db";
import { testDb } from "./db/testing";
import { parseEntries, runComparison } from "./compare";
import { createLlmClient, type ClaudeClient, type LlmRunClient } from "./llm";
import { compareEstimateByModel, CONFIGS, estimateByModel, modelConfig, type ModelConfig, type ModelId, type ModelProfile } from "./models";
import type { AuditDeps } from "./pipeline";
import { critic, chair } from "./rooms/registry";
import { fakePageContext, samplePsi } from "./testing";

// Rooms whose facts would differ on every collect (a random value and a call counter), and whose
// interpret makes its one LLM call, so the test proves collect ran once and every model saw it.
function rooms(collects: Map<string, number>): Room[] {
  const make = (id: Room["id"], prefix: string): Room => ({
    id,
    collect: async () => {
      collects.set(id, (collects.get(id) ?? 0) + 1);
      return [{ id: `${prefix}.sample`, value: Math.random(), source: "derived" } satisfies Fact];
    },
    interpret: async ({ facts }, llm) => {
      await llm?.json({ system: "s", task: 'Answer {"ok":true}', schema: z.object({ ok: z.boolean() }), facts });
      return { room: id, score: 50, outOf: 100, scoreLabel: "test", working: null, findings: [], notes: [], usedLlm: !!llm } satisfies RoomResult;
    },
  });
  return [make("scout", "scout"), make("speed", "speed"), make("shield", "hdr")];
}

const fakeClaude: ClaudeClient = {
  beta: {
    messages: {
      create: async (body) =>
        ({
          id: "msg",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [{ type: "text", text: '{"ok":true}' }],
          stop_reason: "end_turn",
          usage: { input_tokens: 500, output_tokens: 50 },
        }) as BetaMessage,
    },
  },
};

describe("runComparison", () => {
  const env = { ...process.env };
  let t: { db: Db; close: () => Promise<void> };
  beforeAll(async () => {
    t = await testDb();
  });
  afterAll(() => t.close());
  const setGlobal = (sql: string) => t.db.unsafe(`update limits set ${sql} where scope = 'global' and model_id is null`);
  beforeEach(() => {
    process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_cache_miss_tokens: 500, completion_tokens: 50 } }), {
            headers: { "content-type": "application/json" },
          }),
      ),
    );
  });
  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
  });

  // Model ids become one-model entries, as the older { models } body does.
  function setup(list: (ModelId | ModelConfig)[], userId: string) {
    const entries = list.map((x) => (typeof x === "string" ? modelConfig(x) : x));
    const clients: { profile: ModelProfile; client: LlmRunClient }[] = [];
    const collects = new Map<string, number>();
    const pages = { n: 0 };
    const psi = { n: 0 };
    const deps: Partial<AuditDeps> = {
      rooms: rooms(collects),
      critic,
      chair,
      buildPage: async (url, extras) => {
        pages.n++;
        return { ok: true, ctx: { ...fakePageContext({ url }), psi: extras.psi, siteType: extras.siteType, signal: extras.signal } };
      },
      runPsi: async () => {
        psi.n++;
        return samplePsi();
      },
      roomPhaseMs: 2_000,
      runDeadlineMs: 5_000,
      heartbeatMs: 1_000,
    };
    const events: CompareStreamEvent[] = [];
    const run = () =>
      runComparison({
        url: "https://shop.example/",
        entries,
        userId,
        signal: new AbortController().signal,
        emit: (e) => events.push(e),
        db: t.db,
        deps,
        llmFor: (profile, signal) => {
          const client = createLlmClient({ profile, signal, anthropic: fakeClaude });
          clients.push({ profile, client });
          return client;
        },
      });
    return { run, events, collects, pages, psi, clients };
  }

  it("fetches once, collects once per room, and gives every model identical facts", async () => {
    // Worst case of these three is about $1.14, over the default $1.00 a user may reserve a day.
    await setGlobal("usd_per_user_day = 5");
    const models: ModelId[] = ["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"];
    const { run, events, collects, pages, psi } = setup(models, "compare-user-1");
    const result = await run();
    await setGlobal("usd_per_user_day = 1");
    expect(result.ok).toBe(true);
    expect(pages.n).toBe(1);
    expect(psi.n).toBe(1);
    expect([...collects.values()]).toEqual([1, 1, 1]);

    const factsBy = (m: ModelId) => events.filter((e) => e.entry === m && e.type === "facts").map((e) => (e.type === "facts" ? [e.room, e.facts] : null));
    const sortById = (x: unknown) => JSON.stringify(x);
    expect(factsBy("deepseek-flash")).toHaveLength(3);
    for (const m of models) expect(sortById(factsBy(m).sort())).toBe(sortById(factsBy("deepseek-flash").sort()));

    // Every event is tagged with its entry (here the model id); each run ends with usage then done, and was billed.
    expect(events.every((e) => e.entry && (models as string[]).includes(e.entry))).toBe(true);
    for (const m of models) {
      const own = events.filter((e) => e.entry === m);
      expect(own.at(-1)?.type).toBe("done");
      const usage = own.at(-2);
      if (usage?.type !== "usage") throw new Error("no usage event");
      expect(usage.usage.profile).toEqual({ rooms: m, judge: m });
      expect(usage.usage.calls).toBeGreaterThanOrEqual(3);
      expect(usage.usage.totalUsd).toBeGreaterThan(0);
      expect(result.usage[m]?.totalUsd).toBe(usage.usage.totalUsd);
    }

    // The ledger holds one settled comparison: three audits, each model's real cost.
    const [row] = await t.db`select kind, units, status, cost_usd::text as cost from runs where user_id = 'compare-user-1'`;
    expect(row).toMatchObject({ kind: "compare", units: 3, status: "done" });
    expect(Number(row.cost)).toBeCloseTo(result.totalUsd, 5);
    const perModel = await t.db`select c.model_id, c.calls from run_model_costs c join runs r on r.id = c.run_id where r.user_id = 'compare-user-1' order by model_id`;
    expect(perModel.map((p) => p.model_id)).toEqual([...models].sort());
    expect(perModel.every((p) => p.calls >= 3)).toBe(true);

    // One analytics row, linked to that run; compare keeps no event list, so nothing in run_results.
    const request = () => t.db`
      select a.kind, a.host, a.visitor, a.outcome, a.models, a.run_id = r.id as linked
      from audit_requests a left join runs r on r.user_id = a.user_id where a.user_id = 'compare-user-1'`;
    await vi.waitFor(async () => expect(await request()).toHaveLength(1));
    expect((await request())[0]).toEqual({ kind: "compare", host: "shop.example", visitor: null, outcome: "live", models: [...models], linked: true });
    expect(await t.db`select 1 from run_results s join runs r on r.id = s.run_id where r.user_id = 'compare-user-1'`).toHaveLength(0);
  });

  it("runs configs as entries: events keyed by config id, the reservation summed per model, each client within its share", async () => {
    await setGlobal("usd_per_user_day = 5");
    // The Free group has Opus off, so the third entry pairs flash rooms with a Sonnet judge.
    const flashSonnet: ModelConfig = { id: "flash-sonnet", label: "Flash + Sonnet", profile: { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" } };
    const picked = [...CONFIGS.filter((c) => c.id === "competition" || c.id === "deepseek"), flashSonnet];
    const { run, events, clients } = setup(picked, "compare-user-5");
    const result = await run();
    await setGlobal("usd_per_user_day = 1");
    expect(result.ok).toBe(true);
    expect(Object.keys(result.usage)).toEqual(["competition", "deepseek", "flash-sonnet"]);
    for (const c of picked) {
      const usage = events.filter((e) => e.entry === c.id).at(-2);
      if (usage?.type !== "usage") throw new Error("no usage event");
      expect(usage.usage.profile).toEqual(c.profile);
    }
    expect(new Set(events.map((e) => e.entry))).toEqual(new Set(["competition", "deepseek", "flash-sonnet"]));

    // deepseek-flash rooms appear in two entries, so its reservation is both entries' shares.
    const want = compareEstimateByModel(picked.map((c) => c.profile));
    expect(want["deepseek-flash"]).toBeCloseTo(2 * estimateByModel(picked[1].profile)["deepseek-flash"]!, 9);
    const [row] = await t.db`select units, models, reserved_usd::text as reserved from runs where user_id = 'compare-user-5'`;
    expect(row.units).toBe(3);
    expect([...row.models].sort()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "deepseek-flash", "deepseek-v4-pro"]);
    const reserved = await t.db`select c.model_id, c.reserved_usd::text as r from run_model_costs c join runs r on r.id = c.run_id where r.user_id = 'compare-user-5'`;
    for (const p of reserved) expect(Number(p.r)).toBeCloseTo(want[p.model_id as ModelId]!, 5);
    expect(reserved).toHaveLength(4);

    // Each entry's run client keeps its own per-model shares, and no model spent past them.
    for (const { profile, client } of clients) {
      const share = estimateByModel(profile);
      for (const [m, usd] of Object.entries(client.settlement())) expect(usd).toBeLessThanOrEqual(share[m as ModelId]!);
      expect(client.summary().budgetUsd).toBeCloseTo(Object.values(share).reduce((a, b) => a + b, 0), 9);
    }
  });

  it("bounds the number of entries by compare_max_models, not the number of models they use", async () => {
    await setGlobal("usd_per_user_day = 5");
    await t.db`update settings set value = '2' where key = 'compare_max_models'`;
    try {
      // Two entries, four models: allowed.
      const two = setup(CONFIGS.filter((c) => c.id === "competition" || c.id === "deepseek"), "compare-user-6");
      expect(await two.run()).toMatchObject({ ok: true });
      const flashHaiku: ModelConfig = { id: "flash-haiku", label: "Flash + Haiku", profile: { rooms: "deepseek-flash", judge: "claude-haiku-5-5" } };
      const three = setup([...CONFIGS.filter((c) => c.id === "competition" || c.id === "deepseek"), flashHaiku], "compare-user-6");
      expect(await three.run()).toMatchObject({ ok: false });
      expect(three.events[0]).toMatchObject({ code: "quota_exceeded", message: expect.stringMatching(/limited to 2 at a time/) });
      // The refusal is recorded once, linked to the refused runs row.
      const refused = () => t.db`
        select a.run_id::text as run_id from audit_requests a where a.user_id = 'compare-user-6' and a.outcome = 'refused'`;
      await vi.waitFor(async () => expect(await refused()).toHaveLength(1));
      expect(await t.db`select status from runs where id = ${(await refused())[0].run_id}::uuid`).toEqual([{ status: "refused" }]);
    } finally {
      await t.db`update settings set value = '4' where key = 'compare_max_models'`;
      await setGlobal("usd_per_user_day = 1");
    }
  });

  it("counts every entry that uses a model against that model's audits cap", async () => {
    await setGlobal("usd_per_user_day = 5");
    await t.db`insert into limits (scope, group_id, model_id, audits_per_user_day, updated_by) values ('global', null, 'claude-sonnet-5-5', 2, 'test')`;
    const sonnetJudge = (id: string, rooms: ModelId): ModelConfig => ({ id, label: id, profile: { rooms, judge: "claude-sonnet-5-5" } });
    const competition = CONFIGS.find((c) => c.id === "competition")!;
    try {
      // Three entries judged by Sonnet are three Sonnet audits, over its cap of 2.
      const three = setup([competition, sonnetJudge("flash-sonnet", "deepseek-flash"), sonnetJudge("pro-sonnet", "deepseek-v4-pro")], "compare-user-7");
      expect(await three.run()).toMatchObject({ ok: false });
      expect(three.events[0]).toMatchObject({ code: "quota_exceeded", message: expect.stringMatching(/limit is 2 a day for Claude Sonnet 5.5/) });
      // Two fit, and then the day's two Sonnet audits are used: one more is refused.
      expect(await setup([competition, sonnetJudge("flash-sonnet", "deepseek-flash")], "compare-user-7").run()).toMatchObject({ ok: true });
      const [row] = await t.db`select c.units from run_model_costs c join runs r on r.id = c.run_id where r.user_id = 'compare-user-7' and r.status = 'done' and c.model_id = 'claude-sonnet-5-5'`;
      expect(row.units).toBe(2);
      const one = setup([competition], "compare-user-7");
      expect(await one.run()).toMatchObject({ ok: false });
      expect(one.events[0]).toMatchObject({ code: "quota_exceeded", message: expect.stringMatching(/for Claude Sonnet 5.5/) });
    } finally {
      await t.db`delete from limits where scope = 'global' and model_id = 'claude-sonnet-5-5'`;
      await setGlobal("usd_per_user_day = 1");
    }
  });

  it("refuses before any run when the user's audits would run out, a comparison of N counting N", async () => {
    await setGlobal("audits_per_user_day = 2");
    try {
      const { run, events, pages } = setup(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5"], "compare-user-2");
      expect(await run()).toMatchObject({ ok: false, totalUsd: 0 });
      expect(events).toEqual([{ type: "error", t: 0, code: "quota_exceeded", message: expect.stringMatching(/limit is 2 a day.*needs 3/), fatal: true }]);
      expect(pages.n).toBe(0);
    } finally {
      await setGlobal("audits_per_user_day = 5");
    }
  });

  it("refuses a model the user's group has off, and more models than the setting allows", async () => {
    const opus = setup(["deepseek-flash", "claude-opus-5-5"], "compare-user-4"); // Free: Opus off
    expect(await opus.run()).toMatchObject({ ok: false });
    expect(opus.events).toEqual([{ type: "error", t: 0, code: "model_unavailable", message: expect.stringMatching(/Claude Opus 5.5 is not available/), fatal: true }]);
    await t.db`update settings set value = '1' where key = 'compare_max_models'`;
    try {
      const two = setup(["deepseek-flash", "deepseek-v4-pro"], "compare-user-4");
      expect(await two.run()).toMatchObject({ ok: false });
      expect(two.events[0]).toMatchObject({ code: "quota_exceeded", message: expect.stringMatching(/limited to 1 at a time right now/) });
    } finally {
      await t.db`update settings set value = '4' where key = 'compare_max_models'`;
    }
  });

  it("records a comparison of an unreachable site as failed, and does not count it as audits", async () => {
    const c = setup(["deepseek-flash", "deepseek-v4-pro"], "compare-user-unreachable");
    const deps = { buildPage: async () => ({ ok: false as const, reason: "fetch_failed" as const, message: "The site did not answer." }) };
    const result = await runComparison({ url: "https://typo.invalid/", entries: [modelConfig("deepseek-flash"), modelConfig("deepseek-v4-pro")], userId: "compare-user-unreachable", signal: new AbortController().signal, emit: (e) => c.events.push(e), db: t.db, deps: { ...deps, rooms: [], critic, chair } });
    expect(result.ok).toBe(true);
    expect(c.events.filter((e) => e.type === "error" && e.fatal).map((e) => e.entry)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    const [row] = await t.db`select status, error_code, units from runs where user_id = 'compare-user-unreachable'`;
    expect(row).toEqual({ status: "failed", error_code: "unreachable", units: 0 });
  });

  it("refuses when a model has no key, instead of comparing code-only runs", async () => {
    delete process.env.DEEPSEEK_API_KEY;
    const { run, events } = setup(["deepseek-flash", "claude-sonnet-5-5"], "compare-user-3");
    expect(await run()).toMatchObject({ ok: false });
    expect(events[0]).toMatchObject({ code: "model_unavailable", fatal: true });
    expect(events[0].entry).toBeUndefined();
  });

  it("still records one failed request when setting up a comparison throws", async () => {
    const throwing = () => {
      throw new Error("misconfigured");
    };
    const opts = { url: "https://throws.example/", entries: [modelConfig("deepseek-flash")], userId: "compare-user-throws", signal: new AbortController().signal, emit: () => undefined, db: t.db, llmFor: throwing };
    await expect(runComparison(opts)).rejects.toThrow("misconfigured");
    expect(await t.db`select outcome, run_id from audit_requests where user_id = 'compare-user-throws'`).toEqual([{ outcome: "failed", run_id: null }]);
  });

  it("parses configs, or the older models list as one-model entries, one to six distinct known ids", () => {
    expect(parseEntries({ configs: ["competition", "deepseek"] })).toEqual([CONFIGS[2], CONFIGS[3]]);
    expect(parseEntries({ configs: CONFIGS.map((c) => c.id) })).toHaveLength(6);
    expect(parseEntries({ configs: ["competition", "competition"] })).toBeNull();
    expect(parseEntries({ configs: ["deepseek-flash"] })).toBeNull(); // a model id is not a config id
    expect(parseEntries({ configs: [] })).toBeNull();
    expect(parseEntries({ models: ["deepseek-flash"] })).toEqual([{ id: "deepseek-flash", label: "DeepSeek V4.1 Flash", profile: { rooms: "deepseek-flash", judge: "deepseek-flash" } }]);
    expect(parseEntries({ models: ["deepseek-flash", "deepseek-flash"] })).toBeNull();
    expect(parseEntries({ models: [] })).toBeNull();
    expect(parseEntries({ models: ["deepseek-flash", "deepseek-v4-pro", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] })).toHaveLength(5);
    expect(parseEntries({ models: ["deepseek-flash", "deepseek-v4-pro", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "deepseek-flash"] })).toBeNull();
    expect(parseEntries({ models: ["gpt-9"] })).toBeNull();
    expect(parseEntries({ models: "deepseek-flash" })).toBeNull();
    expect(parseEntries({})).toBeNull();
  });
});

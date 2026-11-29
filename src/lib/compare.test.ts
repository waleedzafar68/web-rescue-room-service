import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { CompareStreamEvent, Fact, Room, RoomResult } from "./contracts";
import type { Db } from "./db";
import { testDb } from "./db/testing";
import { parseModels, runComparison } from "./compare";
import { createLlmClient, type ClaudeClient } from "./llm";
import type { ModelId } from "./models";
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
      create: async () =>
        ({
          id: "msg",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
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

  function setup(models: ModelId[], userId: string) {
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
        models,
        userId,
        signal: new AbortController().signal,
        emit: (e) => events.push(e),
        db: t.db,
        deps,
        llmFor: (profile, signal) => createLlmClient({ profile, signal, anthropic: fakeClaude }),
      });
    return { run, events, collects, pages, psi };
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

    const factsBy = (m: ModelId) => events.filter((e) => e.model === m && e.type === "facts").map((e) => (e.type === "facts" ? [e.room, e.facts] : null));
    const sortById = (x: unknown) => JSON.stringify(x);
    expect(factsBy("deepseek-flash")).toHaveLength(3);
    for (const m of models) expect(sortById(factsBy(m).sort())).toBe(sortById(factsBy("deepseek-flash").sort()));

    // Every event is tagged; each model's run ends with usage then done, and was billed.
    expect(events.every((e) => e.model && models.includes(e.model))).toBe(true);
    for (const m of models) {
      const own = events.filter((e) => e.model === m);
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
      expect(two.events[0]).toMatchObject({ code: "quota_exceeded", message: expect.stringMatching(/limited to 1 model right now/) });
    } finally {
      await t.db`update settings set value = '4' where key = 'compare_max_models'`;
    }
  });

  it("refuses when a model has no key, instead of comparing code-only runs", async () => {
    delete process.env.DEEPSEEK_API_KEY;
    const { run, events } = setup(["deepseek-flash", "claude-sonnet-5-5"], "compare-user-3");
    expect(await run()).toMatchObject({ ok: false });
    expect(events[0]).toMatchObject({ code: "model_unavailable", fatal: true });
    expect(events[0].model).toBeUndefined();
  });

  it("accepts one to four distinct known models", () => {
    expect(parseModels(["deepseek-flash"])).toEqual(["deepseek-flash"]);
    expect(parseModels(["deepseek-flash", "deepseek-flash"])).toBeNull();
    expect(parseModels([])).toBeNull();
    expect(parseModels(["deepseek-flash", "deepseek-v4-pro", "claude-sonnet-5-5", "claude-opus-5-5", "deepseek-flash"])).toBeNull();
    expect(parseModels(["gpt-9"])).toBeNull();
    expect(parseModels("deepseek-flash")).toBeNull();
  });
});

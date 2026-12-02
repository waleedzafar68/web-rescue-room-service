import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "./contracts";
import type { Db } from "./db";
import { testDb } from "./db/testing";
import { hostOf, MAX_FREE_ROWS_PER_VISITOR_DAY, recordRequest, type AuditRequest } from "./analytics";
import { MAX_CACHED_BYTES } from "./guard";

describe("hostOf", () => {
  it("gives the lower-case host name without port, path or a trailing dot", () => {
    expect(hostOf("https://Shop.Example.org:8443/a?b=c")).toBe("shop.example.org");
    expect(hostOf("https://www.example.com./")).toBe("www.example.com");
    expect(hostOf("http://[2001:db8::1]/")).toBe("[2001:db8::1]");
  });
});

describe("recordRequest", () => {
  let t: { db: Db; close: () => Promise<void> };
  beforeAll(async () => {
    t = await testDb();
  });
  afterAll(() => t.close());

  const base: AuditRequest = { at: new Date("2030-01-02T03:04:05Z"), kind: "audit", url: "https://Example.org/page", userId: "user_a", visitor: null, models: ["deepseek-flash"], outcome: "cached" };
  const run = async () =>
    (await t.db`insert into runs (user_id, kind, url, models, mode, units, status) values ('user_a', 'audit', 'https://example.org/', '{deepseek-flash}', 'live', 1, 'done') returning id::text as id`)[0].id as string;
  const events: StreamEvent[] = [{ type: "done", t: 1, llmCalls: 0 }];

  it("writes one row, and the finished stream of a run with it", async () => {
    await t.db`insert into users (id, group_id) select 'user_a', id from groups where is_default`;
    await recordRequest(t.db, base);
    const runId = await run();
    await recordRequest(t.db, { ...base, outcome: "live", runId, events });
    await vi.waitFor(async () => expect(await t.db`select 1 from run_results where run_id = ${runId}::uuid`).toHaveLength(1));
    expect(await t.db`select at, kind, url, host, user_id, visitor, models, outcome, run_id::text as run_id from audit_requests order by id`).toEqual([
      { at: base.at, kind: "audit", url: "https://Example.org/page", host: "example.org", user_id: "user_a", visitor: null, models: ["deepseek-flash"], outcome: "cached", run_id: null },
      { at: base.at, kind: "audit", url: "https://Example.org/page", host: "example.org", user_id: "user_a", visitor: null, models: ["deepseek-flash"], outcome: "live", run_id: runId },
    ]);
    expect(await t.db`select events, bytes from run_results where run_id = ${runId}::uuid`).toEqual([{ events, bytes: Buffer.byteLength(JSON.stringify(events)) }]);
  });

  it("skips a stream over the cache's size limit but still records the request", async () => {
    const runId = await run();
    const big: StreamEvent[] = [{ type: "error", t: 0, code: "internal", message: "x".repeat(MAX_CACHED_BYTES), fatal: false }];
    await recordRequest(t.db, { ...base, outcome: "live", runId, events: big });
    expect(await t.db`select 1 from run_results where run_id = ${runId}::uuid`).toHaveLength(0);
    expect(await t.db`select outcome from audit_requests where run_id = ${runId}::uuid`).toEqual([{ outcome: "live" }]);
  });

  it("keeps the request when its results cannot be saved", async () => {
    const runId = await run();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // Postgres jsonb rejects \u0000, as a page's text with a NUL in it would give.
      const nul: StreamEvent[] = [{ type: "error", t: 0, code: "internal", message: "a\u0000b", fatal: false }];
      await recordRequest(t.db, { ...base, outcome: "live", runId, events: nul });
      expect(await t.db`select outcome from audit_requests where run_id = ${runId}::uuid`).toEqual([{ outcome: "live" }]);
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[analytics\] could not save a run's results \(\w+\)$/)));
      expect(await t.db`select 1 from run_results where run_id = ${runId}::uuid`).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  it("records a visitor's cached replays and limit refusals up to a cap a day, and their runs always", async () => {
    const visitor = { ...base, userId: "anonymous", visitor: "cafe0000cafe0000", url: "https://capped.example/" };
    for (let i = 0; i < MAX_FREE_ROWS_PER_VISITOR_DAY + 5; i++) await recordRequest(t.db, { ...visitor, outcome: i % 2 ? "cached" : "visitor-limit" });
    await recordRequest(t.db, { ...visitor, outcome: "live" });
    await recordRequest(t.db, { ...visitor, at: new Date("2030-01-03T00:00:00Z") });
    const rows = await t.db`select outcome, at from audit_requests where visitor = 'cafe0000cafe0000'`;
    expect(rows.filter((r) => r.outcome !== "live" && r.at < new Date("2030-01-03T00:00:00Z"))).toHaveLength(MAX_FREE_ROWS_PER_VISITOR_DAY);
    expect(rows.filter((r) => r.outcome === "live")).toHaveLength(1);
    expect(rows.filter((r) => r.at >= new Date("2030-01-03T00:00:00Z"))).toHaveLength(1); // a new UTC day starts over
  });

  it("never throws: no database does nothing, and a database error logs its name only", async () => {
    await expect(recordRequest(null, base)).resolves.toBeUndefined();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(recordRequest(t.db, { ...base, outcome: "unknown" as AuditRequest["outcome"] })).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[analytics\] could not record a request \(\w+\)$/));
      expect(log.mock.calls.flat().join(" ")).not.toContain("example.org");
    } finally {
      log.mockRestore();
    }
  });
});

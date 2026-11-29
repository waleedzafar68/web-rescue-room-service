import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "./db";
import { testDb } from "./db/testing";
import { budgetExhausted, crossOrigin, flagBudgetExhausted, normalizeUrl, readCache, sameSite, writeCache } from "./guard";

describe("normalizeUrl", () => {
  it("adds https, lower-cases the host, drops the fragment and default port", () => {
    expect(normalizeUrl("Example.com")).toEqual({ ok: true, url: "https://example.com/", host: "example.com" });
    expect(normalizeUrl("  https://Example.com:443/About?x=1#team ")).toMatchObject({ ok: true, url: "https://example.com/About?x=1" });
    expect(normalizeUrl("http://example.com:80/")).toMatchObject({ ok: true, url: "http://example.com/" });
    expect(normalizeUrl("example.com:443/menu")).toMatchObject({ ok: true, url: "https://example.com/menu" });
  });
  it("reads a host:port without scheme as a host, then applies the port rule", () => {
    expect(normalizeUrl("localhost:3123")).toMatchObject({ ok: false, reason: expect.stringMatching(/port/) });
    expect(normalizeUrl("javascript:alert(1)")).toMatchObject({ ok: false });
  });
  it.each(["", "   ", 42, null, "localhost", "http://10.0.0.1/", "ftp://example.com", "http://u:p@example.com", "intranet", "x".repeat(3000)])(
    "refuses %s with a reason",
    (input) => {
      const r = normalizeUrl(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(5);
    },
  );
});

describe("crossOrigin", () => {
  const post = (h: Record<string, string>) => new Request("http://internal:3000/api/audit", { method: "POST", headers: h });
  it("refuses a browser POST from another origin, a sibling subdomain included", () => {
    expect(crossOrigin(post({ host: "rescue.example", origin: "https://rescue.example" }))).toBe(false);
    expect(crossOrigin(post({ host: "internal:3000", "x-forwarded-host": "rescue.example", origin: "https://rescue.example" }))).toBe(false);
    expect(crossOrigin(post({ host: "rescue.example", origin: "https://evil.example" }))).toBe(true);
    expect(crossOrigin(post({ host: "rescue.example", origin: "https://blog.rescue.example" }))).toBe(true);
    expect(crossOrigin(post({ host: "rescue.example", origin: "null" }))).toBe(true);
  });
  it("lets a request without Origin through (a script, not a browser)", () => {
    expect(crossOrigin(post({ host: "rescue.example" }))).toBe(false);
  });
});

describe("sameSite", () => {
  it("treats apex, www and scheme changes as the same site and anything else as off-site", () => {
    expect(sameSite("https://example.com/", "http://www.example.com/a")).toBe(true);
    expect(sameSite("https://www.example.com/", "https://example.com/")).toBe(true);
    expect(sameSite("https://shop.example.com/", "https://example.com/")).toBe(false);
    expect(sameSite("https://example.co.uk/", "https://example.com/")).toBe(false);
    expect(sameSite("not a url", "https://example.com/")).toBe(false);
  });
});

describe("provider balance flag", () => {
  it("flags one provider without stopping the other", async () => {
    expect(await budgetExhausted("deepseek")).toBe(false);
    await flagBudgetExhausted("deepseek");
    expect(await budgetExhausted("deepseek")).toBe(true);
    expect(await budgetExhausted("anthropic")).toBe(false);
  });
});

describe("result cache", () => {
  const a = { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" } as const;
  const b = { rooms: "deepseek-flash", judge: "claude-opus-5-5" } as const;
  const run = { at: "2026-11-28T00:00:00.000Z", mode: "code-only", events: [] } as const;

  it("caches a run by URL and model profile in memory without a database", async () => {
    expect(await readCache("https://cached.example/", a, null)).toBeNull();
    await writeCache("https://cached.example/", a, { ...run, events: [] }, null);
    expect(await readCache("https://cached.example/", a, null)).toMatchObject({ mode: "code-only" });
    expect(await readCache("https://cached.example/", b, null)).toBeNull();
  });

  describe("in Postgres", () => {
    let t: { db: Db; close: () => Promise<void> };
    beforeAll(async () => {
      t = await testDb();
    });
    afterAll(() => t.close());

    it("stores, replaces and expires entries", async () => {
      await writeCache("https://pg.example/", a, { ...run, events: [] }, t.db);
      expect(await readCache("https://pg.example/", a, t.db)).toEqual(run);
      expect(await readCache("https://pg.example/", b, t.db)).toBeNull();
      await writeCache("https://pg.example/", a, { ...run, mode: "live", events: [] }, t.db);
      expect(await readCache("https://pg.example/", a, t.db)).toMatchObject({ mode: "live" });
      await t.db`update result_cache set expires_at = now() - interval '1 second'`;
      expect(await readCache("https://pg.example/", a, t.db)).toBeNull();
    });

    it("keeps the table under its size cap, dropping the oldest entries", async () => {
      const big = { ...run, events: [{ type: "heartbeat", t: 0, pad: "x".repeat(800_000) } as never] };
      for (let i = 0; i < 70; i++) await writeCache(`https://big${i}.example/`, a, big, t.db);
      const [{ total, n }] = await t.db`select coalesce(sum(bytes), 0)::bigint::text as total, count(*)::int as n from result_cache`;
      expect(Number(total)).toBeLessThanOrEqual(50_000_000);
      expect(n).toBeGreaterThan(50);
      expect(await readCache("https://big69.example/", a, t.db)).not.toBeNull();
      expect(await readCache("https://big0.example/", a, t.db)).toBeNull();
    });
  });
});

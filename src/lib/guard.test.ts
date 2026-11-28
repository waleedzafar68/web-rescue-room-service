import { afterEach, describe, expect, it, vi } from "vitest";
import { budgetExhausted, flagBudgetExhausted, normalizeUrl, readCache, reserve, sameSite, settle, writeCache } from "./guard";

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

describe("sameSite", () => {
  it("treats apex, www and scheme changes as the same site and anything else as off-site", () => {
    expect(sameSite("https://example.com/", "http://www.example.com/a")).toBe(true);
    expect(sameSite("https://www.example.com/", "https://example.com/")).toBe(true);
    expect(sameSite("https://shop.example.com/", "https://example.com/")).toBe(false);
    expect(sameSite("https://example.co.uk/", "https://example.com/")).toBe(false);
    expect(sameSite("not a url", "https://example.com/")).toBe(false);
  });
});

// Each test uses its own UTC day: the in-memory store starts every counter at zero on a new day.
const day = (d: string) => new Date(`${d}T12:00:00Z`);

describe("per-user quotas (in-memory, no Upstash configured)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("counts audits per user per day, a comparison of N models as N", async () => {
    const at = day("2030-01-01");
    expect(await reserve("user-a", 4, 0, at)).toMatchObject({ ok: true });
    expect(await reserve("user-a", 2, 0, at)).toEqual({ ok: false, reason: "audits" }); // default 5 a day
    expect(await reserve("user-a", 1, 0, at)).toMatchObject({ ok: true });
    expect(await reserve("user-a", 1, 0, at)).toEqual({ ok: false, reason: "audits" });
    expect(await reserve("user-b", 1, 0, at)).toMatchObject({ ok: true });
    expect(await reserve("user-a", 1, 0, day("2030-01-02"))).toMatchObject({ ok: true }); // a new day
  });

  it("reserves the worst case against the user's daily spend and settles the real cost", async () => {
    const at = day("2030-01-03");
    const first = await reserve("user-c", 1, 0.6, at);
    if (!first.ok) throw new Error("expected a reservation");
    expect(await reserve("user-c", 1, 0.6, at)).toEqual({ ok: false, reason: "user_spend" }); // 1.20 > $1.00
    await settle(first.reservation, 0.05); // the run cost 5 cents: 55 cents come back
    const second = await reserve("user-c", 1, 0.6, at);
    expect(second).toMatchObject({ ok: true });
    expect(await reserve("user-c", 1, 0.36, at)).toEqual({ ok: false, reason: "user_spend" }); // 0.05 + 0.60 + 0.36 > 1.00
    expect(await reserve("user-c", 1, 0.35, at)).toMatchObject({ ok: true }); // exactly 1.00
  });

  it("caps the whole service's daily spend across users", async () => {
    vi.stubEnv("SERVICE_DAILY_USD", "1.5");
    const at = day("2030-01-04");
    expect(await reserve("user-d", 1, 0.9, at)).toMatchObject({ ok: true });
    expect(await reserve("user-e", 1, 0.9, at)).toEqual({ ok: false, reason: "global_spend" });
    expect(await reserve("user-e", 1, 0.6, at)).toMatchObject({ ok: true });
  });

  it("reads the limits from the environment", async () => {
    vi.stubEnv("SERVICE_AUDITS_PER_USER_PER_DAY", "1");
    vi.stubEnv("SERVICE_USER_DAILY_USD", "0.10");
    const at = day("2030-01-05");
    expect(await reserve("user-f", 1, 0.2, at)).toEqual({ ok: false, reason: "user_spend" });
    expect(await reserve("user-f", 1, 0.1, at)).toMatchObject({ ok: true });
    expect(await reserve("user-f", 1, 0, at)).toEqual({ ok: false, reason: "audits" });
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

describe("result cache (in-memory)", () => {
  it("caches a run by URL and model profile", async () => {
    const a = { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" } as const;
    const b = { rooms: "deepseek-flash", judge: "claude-opus-5-5" } as const;
    expect(await readCache("https://cached.example/", a)).toBeNull();
    await writeCache("https://cached.example/", a, { at: "2026-11-28T00:00:00.000Z", mode: "code-only", events: [] });
    expect(await readCache("https://cached.example/", a)).toMatchObject({ mode: "code-only" });
    expect(await readCache("https://cached.example/", b)).toBeNull();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

// An Upstash that is configured but unreachable (free-tier command limit, outage).
vi.mock("@upstash/redis", () => ({
  Redis: class {
    async eval() {
      throw new Error("fetch failed");
    }
  },
}));

describe("quotas when the store is unavailable", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("refuses any reservation that would spend when a configured Upstash fails, instead of fresh memory counters", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://upstash.invalid");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
    const { reserve } = await import("./guard");
    expect(await reserve("store-user-a", 1, 0.25)).toEqual({ ok: false, reason: "store" });
    expect(await reserve("store-user-a", 1, 0)).toMatchObject({ ok: true, reservation: { store: "memory" } }); // code-only runs are free
  });

  it("requires Upstash for spending in production", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    vi.stubEnv("NODE_ENV", "production");
    const { reserve } = await import("./guard");
    expect(await reserve("store-user-b", 1, 0.25)).toEqual({ ok: false, reason: "store" });
    expect(await reserve("store-user-b", 1, 0)).toMatchObject({ ok: true });
  });
});

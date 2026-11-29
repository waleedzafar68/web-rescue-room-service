import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSlot, MAX_IN_FLIGHT_PER_USER } from "@/lib/inflight";
import { POST as audit } from "./audit/route";
import { POST as compare } from "./compare/route";

const post = (body: string) => new Request("https://app.example/api/x", { method: "POST", headers: { "content-type": "application/json" }, body });

describe("POST /api/audit and /api/compare", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("answers a JSON null or other non-object body with 400, not a crash", async () => {
    for (const route of [audit, compare])
      for (const body of ["null", "1", '"x"']) {
        const res = await route(post(body));
        expect(res.status).toBe(400);
        expect(await res.text()).toMatch(/not valid JSON/);
      }
  });

  it("answers 429 before any database work when the user already has the most runs in flight", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_busy");
    vi.stubEnv("DATABASE_URL", "");
    const held = Array.from({ length: MAX_IN_FLIGHT_PER_USER }, () => acquireSlot("user_busy")!);
    expect(acquireSlot("user_busy")).toBeNull();
    try {
      expect((await audit(post('{"url":"example.com"}'))).status).toBe(429);
      expect((await compare(post('{"url":"example.com","configs":["deepseek"]}'))).status).toBe(429);
    } finally {
      for (const release of held) release();
    }
    const again = acquireSlot("user_busy");
    expect(again).not.toBeNull();
    again!();
    again!(); // a second release does nothing
    expect(Array.from({ length: MAX_IN_FLIGHT_PER_USER }, () => acquireSlot("user_busy")).every(Boolean)).toBe(true);
  });
});

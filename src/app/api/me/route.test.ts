import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listAuditLog } from "@/lib/audit-log";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";
import { reserveRun } from "@/lib/ledger";
import { MODEL_IDS } from "@/lib/models";
import { GET } from "./route";

// connection() needs a Next request scope; the route only uses it to opt out of prerendering.
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => undefined }));

const g = globalThis as { __wrrDb?: Db | null };
let t: { db: Db; close: () => Promise<void> };
beforeAll(async () => {
  t = await testDb();
  g.__wrrDb = t.db;
  // Another user's run, with a URL that must never reach anyone else.
  await reserveRun(t.db, { userId: "user_bob", kind: "audit", url: "https://bob-private.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.0715 } });
  await reserveRun(t.db, { userId: "user_ann", kind: "audit", url: "https://ann.example/", models: ["deepseek-flash"], estimateUsd: { "deepseek-flash": 0.0715 } });
});
afterAll(async () => {
  g.__wrrDb = undefined;
  await t.close();
});
afterEach(() => vi.unstubAllEnvs());

const get = (path = "/api/me") => GET(new Request(`https://app.example${path}`));

describe("GET /api/me", () => {
  it("answers 401 when nobody is signed in", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    const res = await get();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
  });

  it("returns the user's effective limits and what remains of them", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_ann");
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({
      admin: false,
      unavailable: null,
      usage: {
        user: { id: "user_ann", groupName: "Free", status: "active" },
        aiEnabled: true,
        compareMaxModels: 4,
        today: { usd: "0.071500", audits: 1, limitUsd: "1.000000", limitAudits: 5 },
        month: { usd: "0.071500", limitUsd: "10.000000" },
        remaining: { todayUsd: "0.928500", monthUsd: "9.928500", todayAudits: 4 },
      },
    });
    expect(body.usage.models.map((m: { modelId: string }) => m.modelId)).toEqual([...MODEL_IDS]);
    const flash = body.usage.models[0];
    expect(flash).toMatchObject({
      enabled: true,
      estimateUsd: "0.071492",
      limits: { auditsPerUserDay: 5, usdPerUserDay: "1.000000", usdPerUserMonth: "10.000000" },
      remaining: { todayUsd: "0.928500", todayAudits: 4 },
      refusal: null,
    });
    expect(body.usage.models[3]).toMatchObject({ modelId: "claude-opus-5-5", enabled: false, refusal: { reason: "model_disabled" } });
  });

  it("never returns another user's data, whatever the request asks for", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_ann");
    const text = await (await get("/api/me?userId=user_bob&user=user_bob")).text();
    expect(text).not.toContain("user_bob");
    expect(text).not.toContain("bob-private");
    expect(text).not.toContain("ann.example"); // no run list at all
    expect(JSON.parse(text).usage.user.id).toBe("user_ann");
  });

  it("flags an allow-listed or dev admin without a Clerk call or an audit row", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_ann");
    const before = (await listAuditLog(t.db, { action: "admin.denied" })).entries.length;
    expect((await (await get()).json()).admin).toBe(false);
    vi.stubEnv("ADMIN_USER_IDS", "user_x, user_ann");
    expect((await (await get()).json()).admin).toBe(true);
    vi.stubEnv("ADMIN_USER_IDS", "");
    vi.stubEnv("DEV_ADMIN", "1");
    expect((await (await get()).json()).admin).toBe(true);
    expect((await listAuditLog(t.db, { action: "admin.denied" })).entries.length).toBe(before);
  });

  it("answers with usage null and a plain message when there is no database", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_ann");
    g.__wrrDb = null;
    try {
      const res = await get();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ usage: null, unavailable: expect.stringMatching(/no database/) });
    } finally {
      g.__wrrDb = t.db;
    }
  });
});

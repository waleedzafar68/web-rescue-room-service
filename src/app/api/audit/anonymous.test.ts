// Audits without an account (src/lib/anonymous.ts) through the real route, ledger and limits on
// PGlite. The pipeline is replaced by a stub that records the model profile it was given, so nothing
// here fetches a site or calls a model.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as COMPARE } from "@/app/api/compare/route";
import { POST as DEEP } from "@/app/api/deep/route";
import { GET as ME } from "@/app/api/me/route";
import { upsertLimits } from "@/lib/admin";
import { ANON_TIER_TTL_MS, visitorAudits, visitorKey } from "@/lib/anonymous";
import type { StreamEvent } from "@/lib/contracts";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";
import { MAX_UNCOUNTED_RUNS_PER_DAY } from "@/lib/ledger";
import type { ModelProfile } from "@/lib/models";
import type { RunAuditOptions } from "@/lib/pipeline";
import { POST } from "./route";

const seen: { url: string; profile: ModelProfile }[] = [];
let hold: Promise<void> | null = null;
vi.mock("@/lib/pipeline", () => ({
  runAudit: async (o: RunAuditOptions) => {
    seen.push({ url: o.url, profile: o.llm!.profile });
    if (hold) await hold;
    o.emit({ type: "run", t: 0, runId: "r", url: o.url, mode: o.mode, rooms: [], startedAt: new Date().toISOString(), recorded: null });
    if (o.url.includes("unreachable")) o.emit({ type: "error", t: 1, code: "unreachable", message: "gone", fatal: true });
    else o.emit({ type: "done", t: 1, llmCalls: 0 });
  },
}));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => undefined }));

const g = globalThis as { __wrrDb?: Db | null };
let t: { db: Db; close: () => Promise<void> };
let anonGroup: string;
const admin = { type: "admin" as const, id: "user_admin" };

beforeAll(async () => {
  t = await testDb();
  g.__wrrDb = t.db;
  [{ id: anonGroup }] = await t.db`select id::text as id from groups where anonymous`;
});
afterAll(async () => {
  g.__wrrDb = undefined;
  await t.close();
});
beforeEach(() => {
  vi.stubEnv("DEV_AUTH_USER", ""); // signed out
  vi.stubEnv("DEEPSEEK_API_KEY", "test-key"); // a live run; the stub pipeline calls nothing
  return () => vi.unstubAllEnvs();
});

const post = (body: unknown, headers: Record<string, string>) => POST(new Request("https://app.example/api/audit", { method: "POST", body: JSON.stringify(body), headers }));
const from = (ip: string) => ({ "x-forwarded-for": ip });

// Reads the stream's events, stopping (and cancelling) once stop matches one.
async function events(res: Response, stop?: (e: StreamEvent) => boolean): Promise<StreamEvent[]> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const out: StreamEvent[] = [];
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return out;
    buf += value;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      out.push(JSON.parse(buf.slice(0, i)) as StreamEvent);
      buf = buf.slice(i + 1);
      if (stop?.(out.at(-1)!)) {
        await reader.cancel();
        return out;
      }
    }
  }
}
const isRun = (e: StreamEvent) => e.type === "run";
const keyOf = (ip: string) => visitorKey(new Request("https://app.example/", { headers: from(ip) }));
// The analytics rows for a URL, once n have been written (the route does not await them).
async function requests(url: string, n = 1) {
  const rows = () => t.db`select user_id, visitor, outcome, run_id::text as run_id from audit_requests where url = ${url} order by id`;
  await vi.waitFor(async () => expect(await rows()).toHaveLength(n));
  return rows();
}

describe("audits without an account", () => {
  it("run on DeepSeek V4.1 Flash for every role, even when the body asks for Opus, recorded against the system user", async () => {
    const res = await post({ url: "https://first.example/", profile: { rooms: "claude-opus-5-5", judge: "claude-opus-5-5" } }, from("203.0.113.1"));
    expect(res.status).toBe(200);
    const got = await events(res);
    expect(got.map((e) => e.type)).toEqual(["error", "run", "done"]);
    // A page that still thinks it is signed in (it sent a profile) is told why this is not its pick.
    expect(got[0]).toMatchObject({ code: "unauthorized", fatal: false, message: "You are not signed in, so this audit uses DeepSeek V4.1 Flash. Sign in to choose another model." });
    expect(seen.at(-1)).toEqual({ url: "https://first.example/", profile: { rooms: "deepseek-flash", judge: "deepseek-flash" } });
    const [run] = await t.db`
      select r.user_id, r.group_id::text as group_id, r.mode, r.status, r.models, array_agg(c.model_id) as costed
      from runs r join run_model_costs c on c.run_id = r.id where r.url = 'https://first.example/' group by r.id`;
    expect(run).toEqual({ user_id: "anonymous", group_id: anonGroup, mode: "live", status: "done", models: ["deepseek-flash"], costed: ["deepseek-flash"] });
    // One analytics row with the visitor's keyed hash (never the IP), linked to the run, and the stream saved.
    const [req] = await requests("https://first.example/");
    expect(req).toEqual({ user_id: "anonymous", visitor: keyOf("203.0.113.1"), outcome: "live", run_id: expect.any(String) });
    expect(JSON.stringify(req)).not.toContain("203.0.113.1");
    // The results are saved after the row, not awaited.
    const saved = () => t.db`select events from run_results where run_id = ${req.run_id}::uuid`;
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    expect((await saved())[0].events.map((e: StreamEvent) => e.type)).toEqual(["run", "done"]);
  });

  it("give one visitor 3 a day, then the per-visitor message and the recorded example, while another visitor still gets one", async () => {
    for (const n of [1, 2, 3]) expect((await events(await post({ url: `https://visitor${n}.example/` }, from("203.0.113.2")))).map((e) => e.type)).toEqual(["run", "done"]);
    const fourth = await events(await post({ url: "https://visitor4.example/" }, from("203.0.113.2")), isRun);
    expect(fourth[0]).toMatchObject({ type: "error", code: "rate_limited", fatal: false, message: "You have used today's free audits without an account. Sign in to run more." });
    expect(fourth[1]).toMatchObject({ type: "run", mode: "recorded" });
    expect(seen.some((s) => s.url === "https://visitor4.example/")).toBe(false);
    expect(await requests("https://visitor4.example/")).toEqual([{ user_id: "anonymous", visitor: keyOf("203.0.113.2"), outcome: "visitor-limit", run_id: null }]);
    expect((await events(await post({ url: "https://visitor4.example/" }, from("203.0.113.3")))).map((e) => e.type)).toEqual(["run", "done"]);
    expect((await requests("https://visitor4.example/", 2)).map((r) => [r.visitor, r.outcome])).toEqual([
      [keyOf("203.0.113.2"), "visitor-limit"],
      [keyOf("203.0.113.3"), "live"],
    ]);
  });

  it("give an unreachable site's audit back to the visitor only while the ledger frees the run", async () => {
    const ip = "203.0.113.10";
    const key = visitorKey(new Request("https://app.example/", { headers: from(ip) }));
    const unreachable = async (n: number) => (await events(await post({ url: `https://unreachable${n}.example/` }, from(ip)))).map((e) => e.type);
    expect(await unreachable(1)).toEqual(["run", "error"]);
    expect(visitorAudits(key)).toBe(0);
    // A failed run is recorded as failed. This stub ends without a done event, so nothing is saved; the
    // real pipeline sends done after an unreachable error, and its short stream is kept.
    const [failed] = await requests("https://unreachable1.example/");
    expect(failed).toMatchObject({ outcome: "failed", run_id: expect.any(String) });
    expect(await t.db`select 1 from run_results where run_id = ${failed.run_id}::uuid`).toHaveLength(0);
    // The system user's uncounted allowance is shared by every visitor; once it is used up, an
    // unreachable run counts toward the day's 100 and so toward the visitor's own 3.
    const [{ n }] = await t.db`select count(*)::int as n from runs where user_id = 'anonymous' and units = 0 and status = 'failed'`;
    await t.db`
      insert into runs (user_id, group_id, kind, url, models, mode, units, status, reserved_usd, cost_usd)
      select 'anonymous', ${anonGroup}::uuid, 'audit', 'https://typo.example/', '{deepseek-flash}', 'live', 0, 'failed', 0, 0
      from generate_series(1, ${MAX_UNCOUNTED_RUNS_PER_DAY - n})`;
    expect(await unreachable(2)).toEqual(["run", "error"]);
    expect(visitorAudits(key)).toBe(1);
    expect(await t.db`select units from runs where url = 'https://unreachable2.example/'`).toEqual([{ units: 1 }]);
  });

  it("refuse a second request in flight from one visitor, whatever X-Forwarded-For entries the client adds before the proxy's", async () => {
    let open!: () => void;
    hold = new Promise((r) => (open = r));
    const first = await post({ url: "https://slow.example/" }, { "x-forwarded-for": "198.51.100.7, 203.0.113.4" });
    const second = await post({ url: "https://other.example/" }, { "x-forwarded-for": "192.0.2.99, 203.0.113.4" });
    expect(second.status).toBe(429);
    expect(JSON.parse(await second.text())).toMatchObject({ code: "rate_limited", message: expect.stringMatching(/already have an audit running/) });
    // A different visitor is not held up by it.
    hold = null;
    expect((await events(await post({ url: "https://third.example/" }, from("203.0.113.5")))).map((e) => e.type)).toEqual(["run", "done"]);
    open();
    expect((await events(first)).map((e) => e.type)).toEqual(["run", "done"]);
  });

  it("refuse the 101st audit of the day with the shared message, and still replay a cached result", async () => {
    const [{ n }] = await t.db`select coalesce(sum(units), 0)::int as n from runs where user_id = 'anonymous' and status <> 'refused'`;
    await t.db`
      insert into runs (user_id, group_id, kind, url, models, mode, units, status, reserved_usd, cost_usd)
      select 'anonymous', ${anonGroup}::uuid, 'audit', 'https://earlier.example/', '{deepseek-flash}', 'code-only', 1, 'done', 0, 0
      from generate_series(1, ${100 - n})`;
    const refused = await events(await post({ url: "https://one-too-many.example/" }, from("203.0.113.6")), isRun);
    expect(refused[0]).toMatchObject({ type: "error", code: "rate_limited", fatal: false, message: "Today's free audits without an account are used up. Sign in to run one, or try the recorded example." });
    expect(refused[1]).toMatchObject({ type: "run", mode: "recorded" });
    expect(seen.some((s) => s.url === "https://one-too-many.example/")).toBe(false);
    const [refusedRow] = await requests("https://one-too-many.example/");
    expect(refusedRow).toMatchObject({ visitor: keyOf("203.0.113.6"), outcome: "refused", run_id: expect.any(String) });
    expect(await t.db`select status, error_code from runs where id = ${refusedRow.run_id}::uuid`).toEqual([{ status: "refused", error_code: "audits" }]);
    // first.example ran on Flash in the first test: its cached result replays with no reservation.
    const replayed = await events(await post({ url: "https://first.example/", profile: { rooms: "claude-opus-5-5", judge: "claude-opus-5-5" } }, from("203.0.113.9")));
    expect(replayed.find(isRun)).toMatchObject({ type: "run", url: "https://first.example/", cachedFrom: expect.any(String) });
    expect((await requests("https://first.example/", 2))[1]).toEqual({ user_id: "anonymous", visitor: keyOf("203.0.113.9"), outcome: "cached", run_id: null });
  });

  it("answer the sign-in 401 when the admin turns the tier off, by Enabled or by 0 audits a day, within one cache period", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = () => vi.setSystemTime(Date.now() + ANON_TIER_TTL_MS);
    const me = async () => ((await (await ME(new Request("https://app.example/api/me"))).json()) as { anonymous: boolean }).anonymous;
    const off = async () => {
      later();
      const res = await post({ url: "https://off.example/" }, from("203.0.113.7"));
      expect(res.status).toBe(401);
      expect(JSON.parse(await res.text())).toMatchObject({ code: "unauthorized", message: "Sign in to run a live audit." });
      expect(await (await ME(new Request("https://app.example/api/me"))).json()).toMatchObject({ error: "unauthorized", anonymous: false });
    };
    try {
      expect(await (await ME(new Request("https://app.example/api/me"))).json()).toMatchObject({ error: "unauthorized", anonymous: true });
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: null, values: { enabled: false } });
      expect(await me()).toBe(true); // this instance's answer from the period before the change
      await off();
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: null, values: { enabled: true, auditsPerUserDay: 0 } });
      await off();
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: null, values: { auditsPerUserDay: 100 } });
      later();
      expect(await me()).toBe(true);
      // A Flash row set to On does not keep the tier on past All models Off.
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: "deepseek-flash", values: { enabled: true } });
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: null, values: { enabled: false } });
      await off();
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: "deepseek-flash", values: { enabled: null } });
      await upsertLimits(t.db, admin, { scope: "group", groupId: anonGroup, modelId: null, values: { enabled: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("record a signed-in audit against the user with no visitor, as code-only when the profile has no key", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_analytics");
    vi.stubEnv("SERVICE_DEFAULT_JUDGE_MODEL", "claude-sonnet-5-5");
    vi.stubEnv("ANTHROPIC_API_KEY", ""); // a Claude judge without a key: the run is code-only
    expect((await events(await post({ url: "https://signed-in.example/" }, from("203.0.113.11")))).map((e) => e.type)).toEqual(["run", "done"]);
    expect(await requests("https://signed-in.example/")).toEqual([{ user_id: "user_analytics", visitor: null, outcome: "code-only", run_id: expect.any(String) }]);
  });

  it("leave comparisons and deep audits signed-in only", async () => {
    const req = (path: string, body: unknown) => new Request(`https://app.example${path}`, { method: "POST", body: JSON.stringify(body), headers: from("203.0.113.8") });
    expect((await COMPARE(req("/api/compare", { url: "https://cmp.example/", models: ["deepseek-flash"] }))).status).toBe(401);
    expect((await DEEP(req("/api/deep", { url: "https://deep.example/" }))).status).toBe(401);
  });
});

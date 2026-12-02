import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Finding, LlmCallRecord, SafeResponse, StreamEvent } from "@/lib/contracts";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";
import { flagBudgetExhausted } from "@/lib/guard";
import { ensureUser, reserveRun, settleRun } from "@/lib/ledger";
import type { LlmRunClient } from "@/lib/llm";
import { estimateByModel, modelsOf, type ModelProfile } from "@/lib/models";
import { formatUsd, microsUp, parseUsd } from "@/lib/money";
import { fakeLlm } from "@/lib/testing";
import { cancelDeepAudit } from "./api";
import type { DeepMode, DeepPageChoice } from "./contracts";
import { deepEstimateByModel } from "./estimate";
import type { AuditPageInput, AuditPageOutput } from "./page-audit";
import { deepMaxMs, heartbeatTick, LEASE_MS, runDeepOnce, type DeepDeps } from "./runner";
import type { FetchImpl } from "./site-fetch";
import { claimJob, finalise } from "./store";

const PROFILE: ModelProfile = { rooms: "deepseek-flash", judge: "deepseek-flash" };
const S = "https://shop.example";

let t: { db: Db; close: () => Promise<void> };
let db: Db;
beforeEach(async () => {
  t = await testDb();
  db = t.db;
  // Room for many reservations: the seeded caps are not under test here.
  await db`update limits set usd_per_user_day = 1000, usd_per_user_month = 10000, usd_total_day = 100000, audits_per_user_day = 1000 where scope = 'global' and model_id is null`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  (globalThis as { __wrrBudgetFlags?: Map<string, number> }).__wrrBudgetFlags?.clear();
  await t.close();
});

// ---- a fixture site, a fake page audit, a fake model client ------------------------------------

function site(paths: string[], extra: Record<string, { status: number; headers?: Record<string, string> }> = {}): FetchImpl {
  const home = `<!doctype html><html><head><title>Home</title></head><body><nav><a href="/about">About</a><a href="/contact">Contact</a></nav>${paths
    .filter((p) => !["/", "/about", "/contact"].includes(p))
    .map((p) => `<a href="${p}">${p}</a>`)
    .join(" ")}<p>${"words ".repeat(80)}</p></body></html>`;
  return async (url) => {
    const u = new URL(url);
    const special = extra[u.pathname];
    const known = paths.includes(u.pathname);
    const status = special?.status ?? (known ? 200 : 404);
    const body = Buffer.from(known ? (u.pathname === "/" ? home : `<!doctype html><html><head><title>${u.pathname}</title></head><body><p>${"text ".repeat(80)}</p></body></html>`) : "", "utf8");
    return { url, status, headers: { "content-type": "text/html; charset=utf-8", ...special?.headers }, setCookies: [], body, truncated: false, redirects: [], tls: null, text: () => body.toString("utf8") } satisfies SafeResponse;
  };
}
const PAGES = ["/", "/about", "/contact", "/p1", "/p2", "/p3", "/p4", "/p5", "/p6", "/p7"];

const finding = (id: string): Finding => ({
  id,
  room: "searchability",
  kind: "issue",
  title: "Add a meta description",
  severity: "medium",
  status: "measured",
  confidence: "confirmed",
  factIds: ["seo.meta"],
  target: "meta_description",
  action: "add",
  effort: "hours",
  impact: "medium",
  recommendation: "Write one.",
});

function output(input: AuditPageInput): AuditPageOutput {
  const events: StreamEvent[] = [
    { type: "run", t: 0, runId: "r", url: input.url, mode: input.ai ? "live" : "code-only", rooms: [], startedAt: "2030-01-01T00:00:00.000Z", recorded: null },
    { type: "done", t: 1, llmCalls: 0 },
  ];
  return {
    status: "done",
    error: null,
    events,
    findings: [finding("searchability.meta_description_missing")],
    psiFindingIds: [],
    plan: { now: [], next: [], later: [], summary: "", verdict: "needs-work", working: [], by: "code" },
    scores: { searchability: { score: 80, outOf: 100, label: "Searchability checks" } },
    siteType: { type: "other", confidence: "low", signals: [] },
    health: 80,
    issues: { critical: 0, high: 0, medium: 1, low: 0 },
    screenshot: null,
  };
}

interface Seen {
  url: string;
  ai: boolean;
  psi: boolean;
  notice?: string;
}

// A page audit that records what it was asked, optionally runs a hook first, and returns a canned result.
function pages(hook?: (input: AuditPageInput, n: number) => Promise<AuditPageOutput | void> | AuditPageOutput | void, delayMs = 0) {
  const seen: Seen[] = [];
  let n = 0;
  let now = 0;
  let peak = 0;
  let aiNow = 0;
  let aiPeak = 0;
  const auditPage = async (input: AuditPageInput): Promise<AuditPageOutput> => {
    const i = n++;
    seen.push({ url: new URL(input.url).pathname, ai: input.ai, psi: input.psi, notice: input.notice });
    now++;
    peak = Math.max(peak, now);
    if (input.ai) aiPeak = Math.max(aiPeak, ++aiNow);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const custom = hook ? await hook(input, i) : undefined;
      if (custom) return custom;
      if (input.signal.aborted) return { ...output(input), status: "aborted" };
      return output(input);
    } finally {
      now--;
      if (input.ai) aiNow--;
    }
  };
  return { auditPage, seen, peak: () => peak, aiPeak: () => aiPeak, byPath: (p: string) => seen.filter((s) => s.url === p) };
}

// A run client that reports $0.01 spent and one call on the rooms model.
function fakeClient(profile: ModelProfile, usd = 0.01): LlmRunClient & { closed: () => boolean } {
  let closed = false;
  const record: LlmCallRecord = {
    label: "room",
    role: "rooms",
    model: profile.rooms,
    servedBy: profile.rooms,
    outcome: "ok",
    at: "2030-01-01T00:00:00.000Z",
    latencyMs: 1,
    usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 },
    costUsd: usd,
  };
  const role = { model: profile.rooms, calls: 1, costUsd: usd, inputTokens: 100, outputTokens: 50 };
  return {
    available: true,
    profile,
    forRoom: () => fakeLlm(() => undefined),
    calls: () => 1,
    summary: () => ({ profile, budgetUsd: 1, totalUsd: usd, calls: 1, byRole: { rooms: role, judge: { ...role, model: profile.judge } }, records: [record] }),
    close: () => ((closed = true), usd),
    settlement: () => ({ [profile.rooms]: usd }),
    closed: () => closed,
  };
}

function deps(p: ReturnType<typeof pages>, over: Partial<DeepDeps> = {}, fetchImpl: FetchImpl = site(PAGES)): Partial<DeepDeps> & { clock: { t: number } } {
  const clock = { t: Date.now() };
  return {
    fetchImpl,
    auditPage: p.auditPage,
    llmFor: (profile) => fakeClient(profile),
    now: () => clock.t,
    sleep: async (ms) => void (clock.t += ms),
    clock,
    ...over,
  };
}

async function createJob(o: { mode?: DeepMode; maxPages?: DeepPageChoice; live?: boolean; userId?: string } = {}) {
  const userId = o.userId ?? `user_${Math.random().toString(36).slice(2, 10)}`;
  const mode = o.mode ?? "standard";
  const maxPages = o.maxPages ?? 10;
  const live = o.live ?? true;
  await db.begin((tx) => ensureUser(tx, userId));
  const r = await reserveRun(db, { userId, kind: "deep", url: `${S}/`, models: live ? modelsOf(PROFILE) : [], estimateUsd: live ? deepEstimateByModel(PROFILE, mode, maxPages) : {}, deepAllowed: true });
  if (!r.ok) throw new Error(`refused: ${r.refusal.reason}`);
  const total = Object.values(r.reservation.reserved).reduce((a, b) => a + (b ?? 0), 0);
  const [row] = await db`
    insert into deep_audits (user_id, run_id, url, site, mode, ai, rooms_model, judge_model, max_pages, status, estimate_usd)
    values (${userId}, ${r.reservation.runId}::uuid, ${`${S}/`}, 'shop.example', ${mode}, ${live ? "live" : "code-only"}, ${live ? PROFILE.rooms : null}, ${live ? PROFILE.judge : null},
            ${maxPages}, 'queued', ${formatUsd(total)}::numeric)
    returning id::text as id`;
  return { id: row.id as string, runId: r.reservation.runId!, userId, reserved: total };
}

const job = async (id: string) => (await db`select status, error_code, message, report, cost_usd::text as cost_usd, stalls, attempts, lease_owner from deep_audits where id = ${id}::uuid`)[0];
const run = async (runId: string) => (await db`select status, error_code, units, cost_usd::text as cost_usd from runs where id = ${runId}::uuid`)[0];
const pageRows = async (id: string) =>
  db`select idx, url, status, ai, psi, error, attempts, cost, key_rank from deep_audit_pages where deep_audit_id = ${id}::uuid order by idx`;
const usd = (cost: Record<string, { usd: string }>) => Object.values(cost).reduce((a, c) => a + parseUsd(c.usd), 0);
// Makes this process look dead to the database: another owner, and a lease that lapsed a minute ago.
const steal = (id: string) => db`update deep_audits set lease_owner = 'dead-instance', lease_until = now() - interval '60 seconds' where id = ${id}::uuid`;

// ---- tests -------------------------------------------------------------------------------------

describe("a deep audit job", () => {
  it("runs from queued to done: every page audited, a report, and the run settled at the summed page costs", async () => {
    const j = await createJob();
    const p = pages();
    expect(await runDeepOnce(db, deps(p))).toBe(j.id);
    const row = await job(j.id);
    expect(row).toMatchObject({ status: "done", error_code: null, lease_owner: null });
    const rows = await pageRows(j.id);
    expect(rows.map((r) => r.status)).toEqual(Array(10).fill("done"));
    expect(row.report).toMatchObject({ version: 1, site: "shop.example", counts: { found: 10, audited: 10, failed: 0 }, partial: null });
    expect(row.report.issues[0]).toMatchObject({ id: "searchability.meta_description_missing", pageCount: 10, sitewide: true });
    expect(row.report.plan.summary).toContain("This deep audit read 10 pages of shop.example.");
    const spent = rows.reduce((a, r) => a + usd(r.cost), 0) + 10_000; // plus the site chair's $0.01
    expect(await run(j.runId)).toMatchObject({ status: "done", cost_usd: formatUsd(spent) });
    expect(row.cost_usd).toBe(formatUsd(spent));
    expect(row.report.cost).toMatchObject({ spentUsd: formatUsd(spent), llmCalls: 9 });
  });

  it("runs AI and Google's test on the key pages only in Standard, and Google's test on every page in Full", async () => {
    vi.stubEnv("PSI_API_KEY", "");
    const std = await createJob();
    const p = pages();
    await runDeepOnce(db, deps(p));
    expect((await pageRows(std.id)).some((r) => r.psi)).toBe(false); // asked for, but no key: it never ran
    const keys = (await pageRows(std.id)).filter((r) => r.key_rank !== null).map((r) => new URL(r.url).pathname);
    expect(keys).toHaveLength(8);
    for (const s of p.seen) {
      const key = keys.includes(s.url);
      expect([s.url, s.ai, s.psi]).toEqual([s.url, key, key]);
      if (!key) expect(s.notice).toBe("In a Standard deep audit, AI reads the key pages only. This page has code checks only.");
    }
    vi.stubEnv("PSI_API_KEY", "test-psi-key");
    const full = await createJob({ mode: "full" });
    const q = pages();
    await runDeepOnce(db, deps(q));
    expect((await job(full.id)).status).toBe("done");
    expect((await pageRows(full.id)).every((r) => r.psi)).toBe(true);
    expect(q.seen.every((s) => s.ai && s.psi)).toBe(true);
  });

  it("never runs two AI pages at once, while code-only pages run two at a time", async () => {
    await createJob({ mode: "full" });
    const live = pages(undefined, 15);
    await runDeepOnce(db, deps(live));
    expect(live.aiPeak()).toBe(1);
    await createJob({ live: false });
    const code = pages(undefined, 15);
    await runDeepOnce(db, deps(code));
    expect(code.peak()).toBe(2);
    expect(code.seen.every((s) => !s.ai)).toBe(true);
  });

  it("runs a page code-only once the AI reservation is nearly spent", async () => {
    const j = await createJob();
    const p = pages(async (input, n) => {
      // While the first page runs, an earlier attempt of another page has spent most of the reservation.
      if (n === 0) await db`update deep_audit_pages set cost = ${JSON.stringify({ "deepseek-flash": { usd: formatUsd(j.reserved - 100_000), calls: 0, inputTokens: 0, outputTokens: 0 } })}::text::jsonb where deep_audit_id = ${j.id}::uuid and idx = 9`;
    });
    await runDeepOnce(db, deps(p));
    const ai = p.seen.filter((s) => s.notice !== "In a Standard deep audit, AI reads the key pages only. This page has code checks only.");
    expect(ai[0].ai).toBe(true);
    expect(ai.slice(1).every((s) => !s.ai && s.notice === "This deep audit's AI budget was used up, so this page has code checks only.")).toBe(true);
    expect((await job(j.id)).status).toBe("done");
  });

  it("records a page whose audit threw as failed, with what its client spent", async () => {
    const j = await createJob();
    const p = pages((_i, n) => {
      if (n === 0) throw new Error("boom");
    });
    await runDeepOnce(db, deps(p));
    const first = (await pageRows(j.id)).find((r) => r.key_rank === 0)!;
    expect(first).toMatchObject({ status: "failed", error: "The audit of this page did not finish." });
    expect(usd(first.cost)).toBe(10_000);
    expect((await job(j.id)).status).toBe("done");
  });

  it("re-reads the switches before every AI page", async () => {
    const offNotice = "AI was switched off or became unavailable while this deep audit ran, so this page has code checks only.";
    const key = (p: ReturnType<typeof pages>) => p.seen.filter((s) => s.psi);
    // The kill switch.
    await createJob();
    const a = pages(async (_i, n) => {
      if (n === 0) await db`update settings set value = 'false' where key = 'ai_enabled'`;
    });
    await runDeepOnce(db, deps(a));
    expect(key(a)[0].ai).toBe(true);
    expect(key(a).slice(1).every((s) => !s.ai && s.notice === offNotice)).toBe(true);
    await db`update settings set value = 'true' where key = 'ai_enabled'`;
    // A provider's balance used up.
    await createJob();
    const b = pages(async (_i, n) => {
      if (n === 0) await flagBudgetExhausted("deepseek");
    });
    await runDeepOnce(db, deps(b));
    expect(key(b).slice(1).every((s) => !s.ai && s.notice === offNotice)).toBe(true);
    (globalThis as { __wrrBudgetFlags?: Map<string, number> }).__wrrBudgetFlags?.clear();
    // A suspended account cancels the job.
    const c = await createJob();
    const cp = pages(async (_i, n) => {
      if (n === 0) await db`update users set status = 'suspended' where id = ${c.userId}`;
    });
    await runDeepOnce(db, deps(cp));
    const row = await job(c.id);
    expect(row).toMatchObject({ status: "cancelled", error_code: "suspended", message: "This account was suspended, so the deep audit stopped." });
    expect((await pageRows(c.id)).some((r) => r.status === "skipped" && r.error === "cancelled")).toBe(true);
    expect(await run(c.runId)).toMatchObject({ status: "failed", error_code: "suspended" });
  });

  it("stops at the time limit and at a site that keeps saying slow down, with a partial report", async () => {
    await createJob();
    const slow = pages((_i, n) => {
      if (n === 1) d.clock.t += deepMaxMs("standard", 10); // d is set before any page runs
    });
    const d = deps(slow);
    const timed = await runDeepOnce(db, d);
    const row = await job(timed!);
    expect(row.status).toBe("done");
    expect(row.report.partial).toMatch(/^This report covers 2 of the 10 pages found: the deep audit stopped at its time limit\.$/);
    expect((await pageRows(timed!)).filter((r) => r.status === "skipped").every((r) => r.error === "time_limit")).toBe(true);

    await createJob();
    const busy = pages(async (input, n) => {
      if (n === 0) for (let k = 0; k < 5; k++) await input.fetch(`${S}/busy${k}.css`, { accept: "*/*" }).catch(() => undefined);
    });
    const id = await runDeepOnce(db, deps(busy, {}, site(PAGES, Object.fromEntries([0, 1, 2, 3, 4].map((k) => [`/busy${k}.css`, { status: 429, headers: { "retry-after": "1" } }])))));
    expect((await job(id!)).report.partial).toMatch(/stopped because the site asked it to slow down too often/);
    expect((await pageRows(id!)).some((r) => r.error === "site_busy")).toBe(true);
  });

  it("says the report is partial when the crawl stopped at its time limit", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `/q${i}`);
    const pagesSite = site(["/", ...many]);
    const slowRobots: FetchImpl = async (url, opts) => {
      if (!url.endsWith("/robots.txt")) return pagesSite(url, opts);
      const body = Buffer.from("User-agent: *\nCrawl-delay: 60\n");
      return { url, status: 200, headers: { "content-type": "text/plain" }, setCookies: [], body, truncated: false, redirects: [], tls: null, text: () => body.toString() };
    };
    const j = await createJob({ live: false, maxPages: 25 });
    await runDeepOnce(db, deps(pages(), {}, slowRobots));
    const row = await job(j.id);
    expect(row.status).toBe("done");
    expect(row.report.skipped.find((s: { reason: string }) => s.reason === "time_limit")?.count).toBeGreaterThan(0);
    expect(row.report.partial).toMatch(/the deep audit stopped at its time limit while crawling, so \d+ more addresses were not read\.$/);
  });

  it("fails a site with no page, settled at zero and uncounted", async () => {
    const j = await createJob();
    await runDeepOnce(db, deps(pages(), {}, site([])));
    expect(await job(j.id)).toMatchObject({ status: "failed", error_code: "unreachable", message: "The start page answered with HTTP 404." });
    expect(await run(j.runId)).toMatchObject({ status: "failed", units: 0, cost_usd: "0.000000" });
  });
});

describe("cancel", () => {
  it("cancels a queued job at once and frees its run", async () => {
    const j = await createJob();
    expect(await cancelDeepAudit(db, j.userId, j.id)).toEqual({ status: 202, body: { status: "cancelled" } });
    expect(await job(j.id)).toMatchObject({ status: "cancelled", error_code: "cancelled" });
    expect(await run(j.runId)).toMatchObject({ status: "failed", error_code: "cancelled", units: 0, cost_usd: "0.000000" });
    expect((await cancelDeepAudit(db, "someone_else", j.id)).status).toBe(404);
    expect((await cancelDeepAudit(db, j.userId, j.id)).status).toBe(409);
  });

  it("takes the running path once a claim won the race, and writes no zero settlement", async () => {
    const j = await createJob();
    expect((await claimJob(db, "other-instance"))?.job.id).toBe(j.id);
    expect(await cancelDeepAudit(db, j.userId, j.id)).toEqual({ status: 202, body: { status: "cancelling" } });
    expect(await run(j.runId)).toMatchObject({ status: "running", units: 1 });
    expect((await job(j.id)).status).toBe("crawling");
  });

  it("stops a running job: the pages left are skipped and the report says it was cancelled", async () => {
    const j = await createJob({ live: false });
    const p = pages(async (_i, n) => {
      if (n === 2) await cancelDeepAudit(db, j.userId, j.id);
    });
    await runDeepOnce(db, deps(p));
    const row = await job(j.id);
    expect(row).toMatchObject({ status: "cancelled", error_code: "cancelled" });
    const rows = await pageRows(j.id);
    expect(rows.filter((r) => r.status === "skipped").length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.status === "skipped").every((r) => r.error === "cancelled")).toBe(true);
    expect(row.report.partial).toMatch(/the deep audit was cancelled\.$/);
    // Pages were audited and a report made: the run counts toward the daily limit although it spent nothing.
    expect(await run(j.runId)).toMatchObject({ status: "failed", error_code: "cancelled", units: 1, cost_usd: "0.000000" });
  });

  it("stops a code-only job at the next heartbeat once the account is suspended", async () => {
    const j = await createJob({ live: false });
    await claimJob(db, "me");
    await db`update users set status = 'suspended' where id = ${j.userId}`;
    const abort = vi.fn();
    const suspend = vi.fn(async () => undefined);
    await heartbeatTick({ db, id: j.id, me: "me", progress: () => ({ found: 0, bytes: 0 }), abort, now: () => 0, suspend })();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledWith("cancel");
  });
});

describe("restarts, leases and the sweeper", () => {
  // The second page audit looks like a crash: the lease is taken away while the page runs.
  const crashOnSecond = (id: string) =>
    pages(async (_i, n) => {
      if (n === 1) {
        await new Promise((r) => setTimeout(r, 50));
        await steal(id);
      }
    });

  it("charges a page caught mid-run its worst case, runs it again, and finishes", async () => {
    const j = await createJob();
    await runDeepOnce(db, deps(crashOnSecond(j.id)));
    const before = await pageRows(j.id);
    const caught = before.find((r) => r.status === "running")!;
    expect(caught).toBeDefined();
    expect(usd(caught.cost)).toBe(0); // the old owner's late result changed nothing
    const logs = vi.spyOn(console, "log");
    await runDeepOnce(db, deps(pages()));
    expect(logs.mock.calls.map((c) => String(c[0])).find((l) => l.includes("claimed"))).toMatch(new RegExp(`^\\[deep\\] claimed ${j.id} claim 2 stalls 1 \\(lease lapsed \\d+ s ago\\)$`));
    const after = (await pageRows(j.id)).find((r) => r.idx === caught.idx)!;
    expect(after.status).toBe("done");
    expect(after.attempts).toBe(2);
    expect(usd(after.cost)).toBe(microsUp(estimateByModel(PROFILE)["deepseek-flash"]!) + 10_000);
    expect((await job(j.id)).status).toBe("done");
  });

  it("fails a page started three times", async () => {
    const j = await createJob();
    await runDeepOnce(db, deps(crashOnSecond(j.id)));
    await db`update deep_audit_pages set attempts = 3 where deep_audit_id = ${j.id}::uuid and status = 'running'`;
    await runDeepOnce(db, deps(pages()));
    expect((await pageRows(j.id)).filter((r) => r.status === "failed").map((r) => r.error)).toEqual(["This page stopped during three server restarts."]);
    expect((await job(j.id)).status).toBe("done");
  });

  it("gives up after three claims with no page finished, charging the pages caught running", async () => {
    const j = await createJob();
    await runDeepOnce(db, deps(crashOnSecond(j.id)));
    expect((await job(j.id)).stalls).toBe(1);
    // Two more claims in a row in which no page finishes.
    const stealFirst = () =>
      pages(async () => {
        await steal(j.id);
      });
    await runDeepOnce(db, deps(stealFirst()));
    expect((await job(j.id)).stalls).toBe(1); // the first claim after a finished page resets the count
    await runDeepOnce(db, deps(stealFirst()));
    await runDeepOnce(db, deps(stealFirst()));
    expect((await job(j.id)).stalls).toBe(3);
    expect(await runDeepOnce(db, deps(pages()))).toBeNull();
    const row = await job(j.id);
    expect(row).toMatchObject({ status: "failed", error_code: "abandoned", message: "The server stopped several times while this deep audit ran, so it was stopped." });
    expect((await pageRows(j.id)).some((r) => usd(r.cost) >= microsUp(estimateByModel(PROFILE)["deepseek-flash"]!))).toBe(true);
    expect((await run(j.runId)).status).toBe("failed");
  });

  it("expires a job queued for over a day, settled at zero and uncounted", async () => {
    const j = await createJob();
    await db`update deep_audits set created_at = now() - interval '25 hours' where id = ${j.id}::uuid`;
    expect(await runDeepOnce(db, deps(pages()))).toBeNull();
    expect(await job(j.id)).toMatchObject({ status: "failed", error_code: "queue_expired" });
    expect(await run(j.runId)).toMatchObject({ status: "failed", units: 0, cost_usd: "0.000000" });
  });

  it("settles a finished job whose run was left running", async () => {
    const j = await createJob();
    await db`
      insert into deep_audit_pages (deep_audit_id, idx, url, depth, source, status, cost)
      values (${j.id}::uuid, 0, ${`${S}/`}, 0, 'start', 'done', ${JSON.stringify({ "deepseek-flash": { usd: "0.250000", calls: 3, inputTokens: 10, outputTokens: 5 } })}::text::jsonb)`;
    await db`update deep_audits set status = 'done', finished_at = now() where id = ${j.id}::uuid`;
    await runDeepOnce(db, deps(pages()));
    expect(await run(j.runId)).toMatchObject({ status: "done", cost_usd: "0.250000" });
  });

  it("finalises once, and a second settle changes nothing", async () => {
    const j = await createJob();
    await claimJob(db, "me");
    expect(await finalise(db, j.id, "done", null, null, null, "me")).toBe(true);
    expect(await finalise(db, j.id, "done", null, null, null, "me")).toBe(false);
    const costs = await db`select model_id, cost_usd::text as cost_usd, calls from run_model_costs where run_id = ${j.runId}::uuid`;
    await settleRun(db, { runId: j.runId, mode: "live", downgradedBy: null, reserved: { "deepseek-flash": 0 } }, { status: "failed", byModel: { "deepseek-flash": { usd: 5, calls: 9, inputTokens: 1, outputTokens: 1 } } });
    expect(await db`select model_id, cost_usd::text as cost_usd, calls from run_model_costs where run_id = ${j.runId}::uuid`).toEqual(costs);
    expect(await run(j.runId)).toMatchObject({ status: "done", cost_usd: "0.000000" });
  });

  it("charges no worst case for a site plan whose spend was recorded before a restart", async () => {
    const j = await createJob();
    await runDeepOnce(db, deps(pages()));
    const [before] = await db`select site_cost from deep_audits where id = ${j.id}::uuid`;
    expect(usd(before.site_cost)).toBe(10_000);
    // The process died after the site plan's spend was written and before finalise.
    await db`update deep_audits set status = 'summarising', report = null, lease_owner = 'dead-instance', lease_until = now() - interval '60 seconds' where id = ${j.id}::uuid`;
    await claimJob(db, "next-instance");
    const [after] = await db`select site_cost from deep_audits where id = ${j.id}::uuid`;
    expect(usd(after.site_cost)).toBe(10_000);
  });

  it("claims nothing while another instance holds the lease", async () => {
    await createJob();
    await claimJob(db, "other-instance");
    expect(await runDeepOnce(db, deps(pages()))).toBeNull();
  });

  it("aborts as lost after a heartbeat that cannot reach the database, once the local lease time passed", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = (() => {
      throw new Error("database unreachable\nsecond line");
    }) as unknown as Db;
    let now = 0;
    const abort = vi.fn();
    const tick = heartbeatTick({ db: broken, id: "x", me: "me", progress: () => ({ found: 0, bytes: 0 }), abort, now: () => now });
    await expect(tick()).resolves.toBeUndefined();
    expect(abort).not.toHaveBeenCalled();
    expect(errors.mock.calls[0][0]).toMatch(/^\[deep\] heartbeat for x failed: Error: database unreachable$/);
    now = LEASE_MS - 15_000;
    await tick();
    expect(abort).toHaveBeenCalledWith("lost");
  });
});

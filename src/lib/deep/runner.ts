// The deep audit job runner (docs/ARCHITECTURE.md "Deep audits", job lifecycle): one in-process
// singleton that claims queued or abandoned jobs from Postgres under a 60 s lease, runs one job at a
// time (crawl, then every page through runAudit, then the site report), and renews the lease every 15 s.
// Shutdown is crash-only: a deploy and a crash look the same, and the next instance resumes the job
// when its lease lapses. Every page and progress write is fenced by the lease.

import "server-only";
import { randomUUID } from "node:crypto";
import type { ActionPlan, ChairInput, ChairStage, SiteTypeGuess, StreamEvent } from "@/lib/contracts";
import type { SafeResponse } from "@/lib/contracts";
import type { SafeFetchOptions } from "@/lib/safeFetch";
import { getDb, type Db } from "@/lib/db";
import { enforceNowLimit } from "@/lib/deliberation";
import { flagBudgetExhausted } from "@/lib/guard";
import { settlementOf } from "@/lib/ledger";
import { createLimiter, type Limiter } from "@/lib/limit";
import { createLlmClient, type LlmRunClient } from "@/lib/llm";
import { estimateByModel, type ModelId, type ModelProfile } from "@/lib/models";
import { formatUsd, microsUp, parseUsd } from "@/lib/money";
import { codePlanFor } from "@/lib/rooms/chair/plan";
import { chair as registryChair } from "@/lib/rooms/registry";
import { safeFetch } from "@/lib/safeFetch";
import { aggregate, siteCoverage, withDeepSummary } from "./aggregate";
import type { DeepMode, SiteReport, SkipReason, SkipSummary, SpendByModel } from "./contracts";
import { crawlSite, type CrawlResult } from "./crawl";
import { deepEstimateByModel, SITE_PLAN_CALLS, sitePlanEstimateUsd } from "./estimate";
import { chooseKeyPages } from "./key-pages";
import { auditPage as defaultAuditPage, type AuditPageInput, type AuditPageOutput } from "./page-audit";
import { createSiteFetch, DEEP_MAX_BYTES, type SiteFetch } from "./site-fetch";
import {
  aiStillAllowed,
  auditSkips,
  claimJob,
  clearPages,
  donePages,
  finalise,
  finishPage,
  heartbeat,
  jobSpend,
  markSitePlanStarted,
  addSiteCost,
  pageCounts,
  pageEvents,
  pendingPages,
  saveCrawl,
  setMessage,
  setStatus,
  skipPending,
  spendOf,
  startPage,
  sweepDeep,
  type DeepJob,
  type FinalStatus,
  type PendingPage,
} from "./store";
import { dedupeKey } from "./url-rules";

export const DEEP_JOBS_PER_INSTANCE = 1;
export const PAGES_AT_ONCE = 2;
export const AI_PAGES_AT_ONCE = 1;
export const PSI_AT_ONCE = 2;
export const DEEP_RENDERS_AT_ONCE = 1;
export const DEEP_MAX_ACTIVE = 10;
export const LEASE_MS = 60_000;
export const HEARTBEAT_MS = 15_000;
export const POLL_MS = 30_000;
export { MAX_PAGE_STARTS, MAX_STALLED_CLAIMS } from "./store";
export const QUEUE_EXPIRY_MS = 24 * 3600_000;
export const PAGE_HARD_MS = 300_000;
export const deepMaxMs = (mode: DeepMode, maxPages: number): number => 10 * 60_000 + maxPages * (mode === "full" ? 90_000 : 20_000);

const NOTICE = {
  standard: "In a Standard deep audit, AI reads the key pages only. This page has code checks only.",
  budget: "This deep audit's AI budget was used up, so this page has code checks only.",
  off: "AI was switched off or became unavailable while this deep audit ran, so this page has code checks only.",
};
const SUSPENDED = "This account was suspended, so the deep audit stopped.";
const UNFINISHED = "The audit of this page did not finish.";
const OUT_OF_TIME = "This page ran out of time.";
const OTHER_SITE: SiteTypeGuess = { type: "other", confidence: "low", signals: [] };
const PARTIAL: Partial<Record<SkipReason, string>> = {
  cancelled: "was cancelled",
  time_limit: "stopped at its time limit",
  byte_limit: "reached its download limit",
  site_busy: "stopped because the site asked it to slow down too often",
};

export interface DeepDeps {
  fetchImpl: (url: string, opts: SafeFetchOptions) => Promise<SafeResponse>; // default safeFetch
  auditPage: (input: AuditPageInput) => Promise<AuditPageOutput>; // default page-audit.ts auditPage
  chair: ChairStage; // default registry chair
  llmFor: (profile: ModelProfile, signal: AbortSignal, budgetUsd?: number) => LlmRunClient; // default createLlmClient (onBudgetExceeded: flagBudgetExhausted)
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

const DEFAULT_DEPS: DeepDeps = {
  fetchImpl: safeFetch,
  auditPage: defaultAuditPage,
  chair: registryChair,
  llmFor: (profile, signal, budgetUsd) => createLlmClient({ profile, signal, budgetUsd, onBudgetExceeded: flagBudgetExhausted }),
  now: Date.now,
  sleep: sleepFor,
};

type Reason = "cancel" | "lost";

// The process singleton, on globalThis because Next.js may load this module once per route bundle.
interface Runner {
  instanceId: string;
  started: boolean;
  busy: boolean;
  running: { id: string; abort: (r: Reason) => void } | null;
  renderLimiter: Limiter;
  timer: ReturnType<typeof setInterval> | null;
}
const g = globalThis as { __wrrDeep?: Runner };
const runner = (): Runner =>
  (g.__wrrDeep ??= { instanceId: randomUUID(), started: false, busy: false, running: null, renderLimiter: createLimiter(DEEP_RENDERS_AT_ONCE), timer: null });

const firstLine = (err: unknown) => `${(err as Error)?.name ?? "Error"}: ${String((err as Error)?.message ?? err).split("\n")[0].slice(0, 200)}`;
const log = (msg: string) => console.log(`[deep] ${msg}`);
const warn = (msg: string, err: unknown) => console.error(`[deep] ${msg}: ${firstLine(err)}`);

// The deep audit's one render slot, shared by its renders and the PDF export.
export const deepRenderSlot = (): Limiter => runner().renderLimiter;

// Polls every POLL_MS; idempotent. Called by server-start after migrations.
export function startDeepRunner(): void {
  const r = runner();
  if (r.started) return;
  r.started = true;
  r.timer = setInterval(() => kick(), POLL_MS);
  r.timer.unref?.();
  kick();
}

// Poll now (after a create); does nothing until startDeepRunner has run.
export function kickDeepRunner(): void {
  if (runner().started) kick();
}

function kick() {
  const db = getDb();
  if (!db) return;
  void (async () => {
    // When a job ends, poll again at once.
    while (await runDeepOnce(db)) {
      /* next job */
    }
  })().catch((err) => warn("poll failed", err));
}

// Abort with reason "cancel" if that job runs here.
export function cancelLocal(id: string): boolean {
  const run = runner().running;
  if (run?.id !== id) return false;
  run.abort("cancel");
  return true;
}

// One poll: sweep, then claim one job and run it to its end. Returns the job's id, or null when
// nothing was claimed (or a job already runs here).
export async function runDeepOnce(db: Db, deps: Partial<DeepDeps> = {}): Promise<string | null> {
  const r = runner();
  if (r.busy) return null;
  r.busy = true;
  try {
    try {
      const s = await sweepDeep(db);
      if (s.expired || s.abandoned || s.settled) log(`swept: ${s.expired} expired, ${s.abandoned} abandoned, ${s.settled} settled`);
    } catch (err) {
      warn("sweep failed", err);
    }
    const claimed = await claimJob(db, r.instanceId);
    if (!claimed) return null;
    const { job, lapsedS } = claimed;
    log(`claimed ${job.id} claim ${job.attempts} stalls ${job.stalls} (${lapsedS === null ? "new job" : `lease lapsed ${Math.round(lapsedS)} s ago`})`);
    await runJob(db, job, { ...DEFAULT_DEPS, ...deps }, r);
    return job.id;
  } finally {
    r.busy = false;
  }
}

// One heartbeat: renew the lease, write progress, read cancel_requested. Exported for tests.
export function heartbeatTick(opts: {
  db: Db;
  id: string;
  me: string;
  progress: () => { found: number; bytes: number };
  abort: (r: Reason) => void;
  now: () => number;
  suspend?: () => Promise<void>; // the account was suspended: record why, before the abort
}) {
  let renewed = opts.now();
  return async (): Promise<void> => {
    try {
      const res = await heartbeat(opts.db, opts.id, opts.me, opts.progress());
      if (!res) return opts.abort("lost");
      renewed = opts.now();
      if (res.suspended && opts.suspend) await opts.suspend();
      if (res.cancel || res.suspended) opts.abort("cancel");
    } catch (err) {
      warn(`heartbeat for ${opts.id} failed`, err);
      // The lease may have lapsed in the database by the next beat: stop before another instance takes it.
      if (opts.now() >= renewed + LEASE_MS - HEARTBEAT_MS) opts.abort("lost");
    }
  };
}

interface Ctx {
  db: Db;
  job: DeepJob;
  deps: DeepDeps;
  me: string;
  signal: AbortSignal;
  reason: () => Reason | null;
  abort: (r: Reason) => void;
  site: SiteFetch;
  deadline: number;
  found: number;
  suspended: boolean;
  renderLimiter: Limiter;
}

async function runJob(db: Db, job: DeepJob, deps: DeepDeps, r: Runner): Promise<void> {
  const ctl = new AbortController();
  let reason: Reason | null = null;
  const abort = (why: Reason) => {
    if (ctl.signal.aborted) return;
    reason = why;
    ctl.abort(why);
  };
  r.running = { id: job.id, abort };
  const site = createSiteFetch({ fetchImpl: deps.fetchImpl, signal: ctl.signal, siteUrl: job.url, maxBytes: DEEP_MAX_BYTES, initialBytes: job.bytes, now: deps.now, sleep: deps.sleep });
  const ctx: Ctx = {
    db,
    job,
    deps,
    me: r.instanceId,
    signal: ctl.signal,
    reason: () => reason,
    abort,
    site,
    deadline: (job.startedAt ?? new Date()).getTime() + deepMaxMs(job.mode, job.maxPages),
    found: job.pagesFound,
    suspended: false,
    renderLimiter: r.renderLimiter,
  };
  // Every beat reads the account's status, so a code-only job of a suspended account stops too.
  const suspend = async () => {
    if (ctx.suspended) return;
    ctx.suspended = true;
    await setMessage(db, job.id, r.instanceId, SUSPENDED, true);
  };
  const tick = heartbeatTick({ db, id: job.id, me: r.instanceId, progress: () => ({ found: ctx.found, bytes: site.bytes() }), abort, now: deps.now, suspend });
  const beat = setInterval(() => void tick().catch((err) => warn("heartbeat", err)), HEARTBEAT_MS);
  beat.unref?.();
  const started = deps.now();
  try {
    if (job.status === "crawling" && !(await crawlPhase(ctx))) return;
    if ((await refreshStatus(ctx)) === "auditing" && !(await auditPhase(ctx))) return;
    await summarisePhase(ctx);
  } catch (err) {
    warn(`job ${job.id} failed`, err);
    if (!reason) await finalise(db, job.id, "failed", "internal", "Something went wrong while running this deep audit.", null, r.instanceId).catch((e) => warn("finalise", e));
  } finally {
    clearInterval(beat);
    r.running = null;
    const c = site.counts();
    log(
      `${job.id} ended${reason ? ` (${reason})` : ""}: ${c.documents} documents, ${c.other} other requests, ${c.memoHits} memo hits, ${c.slowdowns} slow-downs, ${(site.bytes() / 1e6).toFixed(1)} MB, ${Math.round((deps.now() - started) / 1000)} s`,
    );
  }
}

async function refreshStatus(ctx: Ctx): Promise<string | null> {
  const [r] = await ctx.db`select status from deep_audits where id = ${ctx.job.id}::uuid`;
  return (r?.status as string) ?? null;
}

// Why the start page gave no page, in plain words.
function startMessage(res: CrawlResult, start: string): string {
  if (!res.ok && res.message) return res.message;
  const key = dedupeKey(start);
  for (const s of res.skipped)
    for (const ex of s.examples)
      if (dedupeKey(ex.url) === key) {
        if (s.reason === "http_error" && ex.status) return `The start page answered with HTTP ${ex.status}.`;
        if (s.reason === "robots") return "robots.txt asks crawlers like this one not to visit this site.";
        if (s.reason === "fetch_failed" && ex.detail) return ex.detail;
        if (s.reason === "redirect_off_site") return "The start page redirected to another site.";
        if (s.reason === "not_html") return "The start page is a file or data, not a web page.";
        if (s.reason === "too_complex") return "The start page's markup was too large or too deeply nested to read safely.";
      }
  return "No page of this site could be read.";
}

// false: the job ended here (finalised, or the lease was lost).
async function crawlPhase(ctx: Ctx): Promise<boolean> {
  const { db, job, me } = ctx;
  if (!(await clearPages(db, job.id, me))) return lost(ctx);
  const t0 = ctx.deps.now();
  const res = await crawlSite({
    startUrl: job.url,
    maxPages: job.maxPages,
    fetch: ctx.site.fetch,
    site: ctx.site,
    signal: ctx.signal,
    now: ctx.deps.now,
    onFound: (n) => (ctx.found = n),
  });
  if (ctx.reason() === "lost") return false;
  if (ctx.reason() === "cancel") {
    await finalise(db, job.id, "cancelled", ctx.suspended ? "suspended" : "cancelled", null, null, me);
    return false;
  }
  log(`${job.id} crawled ${res.pages.length} page(s) in ${Math.round((ctx.deps.now() - t0) / 1000)} s`);
  if (!res.pages.length) {
    await finalise(db, job.id, "failed", "unreachable", startMessage(res, job.url), null, me);
    return false;
  }
  const root = dedupeKey(`${new URL(job.url).origin}/`);
  const homeIdx = Math.max(0, res.pages.findIndex((p) => dedupeKey(p.url) === root));
  const keys = chooseKeyPages(res.pages, homeIdx, res.pages.length);
  ctx.found = res.pages.length;
  const saved = await saveCrawl(db, job.id, me, {
    pages: res.pages.map((p, i) => ({ url: p.url, title: p.title, depth: p.depth, source: p.source, keyRank: keys.includes(i) ? keys.indexOf(i) : null })),
    skipped: res.skipped,
    crawlDelayMs: res.crawlDelayMs,
    crawlNote: res.note,
    bytes: ctx.site.bytes(),
  });
  return saved || lost(ctx);
}

function lost(ctx: Ctx): false {
  ctx.abort("lost");
  return false;
}

// Per model: what is left of the reservation after every page's spend and the site plan's reserve.
async function fits(ctx: Ctx, need: Partial<Record<ModelId, number>>, withSiteReserve: boolean): Promise<boolean> {
  const { job } = ctx;
  if (!job.profile) return false;
  const reserved = deepEstimateByModel(job.profile, job.mode, job.maxPages);
  const spent = (await jobSpend(ctx.db, job.id)).byModel;
  const [j] = await ctx.db`select site_plan_started, site_plan_lost from deep_audits where id = ${job.id}::uuid`;
  const siteReserve = withSiteReserve && j && !j.site_plan_started && !j.site_plan_lost ? microsUp(sitePlanEstimateUsd(job.profile)) : 0;
  return (Object.entries(need) as [ModelId, number][]).every(([m, usd]) => {
    const left = microsUp(reserved[m] ?? 0) - (spent[m] ? parseUsd(spent[m]!.usd) : 0) - (m === job.profile!.judge ? siteReserve : 0);
    return left >= microsUp(usd);
  });
}

type Stop = Extract<SkipReason, "time_limit" | "byte_limit" | "site_busy">;

async function auditPhase(ctx: Ctx): Promise<boolean> {
  const { db, job, me, deps } = ctx;
  const queue = await pendingPages(db, job.id);
  const aiLimiter = createLimiter(AI_PAGES_AT_ONCE);
  const psiLimiter = createLimiter(PSI_AT_ONCE);
  const publicApiMemo = new Map();
  const t0 = deps.now();
  let stop: Stop | null = null;
  let ran = 0;

  const runOne = async (page: PendingPage, ai: boolean, notice: string | undefined): Promise<void> => {
    const psi = job.mode === "full" || page.keyRank !== null;
    // The stored flag means Google's test ran: never without a key (runPsi then answers no_key).
    if (!(await startPage(db, job.id, page.idx, me, ai, psi && !!process.env.PSI_API_KEY?.trim()))) return void lost(ctx);
    const pageSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(PAGE_HARD_MS)]);
    const llm = ai && job.profile ? deps.llmFor(job.profile, pageSignal) : null;
    let out: AuditPageOutput | null = null;
    let spend: SpendByModel = {};
    try {
      out = await deps.auditPage({ url: page.url, ai, psi, notice, llm, fetch: ctx.site.fetch, psiLimiter, renderLimiter: ctx.renderLimiter, publicApiMemo, signal: pageSignal });
    } catch (err) {
      warn(`page ${page.idx} of ${job.id}`, err);
    } finally {
      // The runner owns the client: what was spent is recorded even when auditPage threw.
      if (llm) {
        llm.close();
        spend = spendOf(settlementOf([llm]));
      }
    }
    const why = ctx.reason();
    if (why === "lost") return;
    if (!(out?.status === "aborted" && why === "cancel")) ran++; // a page stopped by the cancel is skipped, not audited
    let ok: boolean;
    if (!out) ok = await finishPage(db, job.id, page.idx, me, { status: "failed", error: UNFINISHED }, spend);
    else if (out.status === "aborted")
      ok =
        why === "cancel"
          ? await finishPage(db, job.id, page.idx, me, { status: "skipped", error: "cancelled" }, spend)
          : await finishPage(db, job.id, page.idx, me, { status: "failed", error: OUT_OF_TIME, events: out.events }, spend);
    else if (out.status === "failed") ok = await finishPage(db, job.id, page.idx, me, { status: "failed", error: out.error ?? UNFINISHED, events: out.events }, spend);
    else
      ok = await finishPage(
        db,
        job.id,
        page.idx,
        me,
        {
          status: "done",
          error: null,
          events: out.events,
          findings: out.findings,
          psiFindingIds: out.psiFindingIds,
          plan: out.plan,
          scores: out.scores,
          health: out.health,
          issues: out.issues,
          siteType: out.siteType?.type ?? null,
          screenshot: out.screenshot,
        },
        spend,
      );
    if (!ok) lost(ctx);
  };

  // Sets stop and puts the page back when the job must stop before starting it.
  const mustStop = (page: (typeof queue)[number]) => {
    if (!stop && deps.now() > ctx.deadline) stop = "time_limit";
    else if (!stop && ctx.site.bytes() >= DEEP_MAX_BYTES) stop = "byte_limit";
    else if (!stop && ctx.site.stopped()) stop = "site_busy";
    if (stop) queue.unshift(page);
    return stop !== null;
  };
  const worker = async () => {
    for (;;) {
      if (ctx.signal.aborted || stop) return;
      const page = queue.shift();
      if (!page) return;
      if (mustStop(page)) return;
      const wantsAi = job.ai === "live" && (job.mode === "full" || page.keyRank !== null);
      if (!wantsAi) {
        await runOne(page, false, job.ai === "live" ? NOTICE.standard : undefined);
        continue;
      }
      // AI pages hold the job's AI limiter, so they never overlap; the decision is made holding it.
      let notice: string | undefined;
      await aiLimiter.run(async () => {
        if (ctx.signal.aborted || mustStop(page)) return; // the wait for the slot may have passed the deadline
        const allowed = await aiStillAllowed(db, job);
        if (allowed === "suspended") {
          ctx.suspended = true;
          await setMessage(db, job.id, me, SUSPENDED, true);
          ctx.abort("cancel");
          return;
        }
        if (allowed === "off") notice = NOTICE.off;
        else if (!job.profile || !(await fits(ctx, estimateByModel(job.profile), true))) notice = NOTICE.budget;
        else await runOne(page, true, undefined);
      });
      // A page that saw the suspension stays pending and is skipped as cancelled below.
      if (notice && !ctx.signal.aborted) await runOne(page, false, notice);
    }
  };
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, worker));

  if (ctx.reason() === "lost") return false;
  if (stop && !(await skipPending(db, job.id, me, stop))) return lost(ctx);
  if (ctx.reason() === "cancel" && !(await skipPending(db, job.id, me, "cancelled"))) return lost(ctx);
  const secs = (deps.now() - t0) / 1000;
  log(`${job.id} audited ${ran} page(s) in ${Math.round(secs)} s${ran ? ` (${(secs / ran).toFixed(1)} s a page)` : ""}${stop ? `, stopped: ${stop}` : ""}`);
  return true;
}

async function summarisePhase(ctx: Ctx): Promise<void> {
  const { db, job, me, deps } = ctx;
  const cancelled = ctx.reason() === "cancel";
  if (!(await setStatus(db, job.id, me, "summarising"))) return void lost(ctx);
  const errorCode = cancelled ? (ctx.suspended ? "suspended" : "cancelled") : null;
  const final: FinalStatus = cancelled ? "cancelled" : "done";
  const pages = await donePages(db, job.id);
  if (!pages.length) {
    if (cancelled) await finalise(db, job.id, "cancelled", errorCode, null, null, me);
    else await finalise(db, job.id, "failed", "internal", "No page could be audited.", null, me);
    return;
  }
  const [row] = await db`select pages_found, skipped, crawl_delay_ms, crawl_note, site_plan_lost, estimate_usd::text as estimate_usd from deep_audits where id = ${job.id}::uuid`;
  const root = dedupeKey(`${new URL(job.url).origin}/`);
  const home = pages.find((p) => dedupeKey(p.url) === root) ?? pages.find((p) => p.keyRank === 0) ?? pages[0];
  // The home page's full Scout result; the other pages keep their type only.
  const scout = (await pageEvents(db, job.id, home.idx)).find(
    (e): e is Extract<StreamEvent, { type: "room_finished" }> => e.type === "room_finished" && e.room === "scout",
  )?.result.siteType;
  const agg = aggregate({
    pages: pages.map((p) => ({
      idx: p.idx,
      url: p.url,
      findings: p.findings,
      psi: p.psi,
      psiFindingIds: p.psiFindingIds,
      scores: p.scores,
      health: p.health,
      siteType: p.idx === home.idx && scout ? scout : p.siteType ? ({ type: p.siteType, confidence: "low", signals: [] } as SiteTypeGuess) : null,
    })),
    homeIdx: home.idx,
  });

  // 12.6: the site plan, by the site chair when the job is live and it still fits, else by code.
  const input: ChairInput = { findings: agg.siteFindings, rulings: [], results: agg.siteResults, siteType: agg.siteType ?? OTHER_SITE };
  let plan: ActionPlan;
  const live =
    job.ai === "live" &&
    !!job.profile &&
    !cancelled &&
    !row.site_plan_lost &&
    (await aiStillAllowed(db, job)) === "ok" &&
    (await fits(ctx, { [job.profile.judge]: sitePlanEstimateUsd(job.profile) }, false));
  if (live && job.profile) {
    if (!(await markSitePlanStarted(db, job.id, me))) return void lost(ctx);
    const llm = deps.llmFor(job.profile, ctx.signal, sitePlanEstimateUsd(job.profile));
    try {
      plan = await deps.chair.plan(input, llm.forRoom("site-chair", SITE_PLAN_CALLS));
    } catch (err) {
      warn(`site plan of ${job.id}`, err);
      plan = codePlanFor(input);
    } finally {
      llm.close();
      if (!(await addSiteCost(db, job.id, me, spendOf(settlementOf([llm]))))) lost(ctx);
    }
    if (ctx.reason() === "lost") return;
  } else {
    try {
      plan = await deps.chair.plan(input);
    } catch (err) {
      warn(`code plan of ${job.id}`, err);
      plan = codePlanFor(input);
    }
  }
  plan = enforceNowLimit(plan);
  plan = { ...plan, summary: withDeepSummary(plan.summary, pages.length, job.site) };

  const counts = await pageCounts(db, job.id);
  const crawlSkips = (row.skipped as SkipSummary[]) ?? [];
  const late = await auditSkips(db, job.id);
  const notCrawled = crawlSkips.find((s) => s.reason === "page_cap")?.count ?? 0;
  const partialReason = (["cancelled", "time_limit", "byte_limit", "site_busy"] as const).find((r) => late.some((s) => s.reason === r));
  // The crawl itself cut short: addresses found but never read.
  const crawlStop = crawlSkips.find((s) => s.reason === "time_limit" || s.reason === "byte_limit" || s.reason === "site_busy");
  const spend = await jobSpend(db, job.id);
  const report: SiteReport = {
    version: 1,
    site: job.site,
    startUrl: job.url,
    mode: job.mode,
    ai: job.ai,
    profile: job.profile,
    generatedAt: new Date().toISOString(),
    siteType: agg.siteType,
    counts: {
      found: row.pages_found as number,
      audited: counts.done,
      failed: counts.failed,
      skipped: crawlSkips.filter((s) => s.reason !== "page_cap").reduce((a, s) => a + s.count, 0) + counts.skipped,
      notCrawled,
    },
    skipped: [...crawlSkips, ...late],
    rooms: agg.rooms,
    worstPages: agg.worstPages,
    issues: agg.issues,
    notes: agg.notes,
    strengths: agg.strengths,
    plan,
    coverage: siteCoverage({
      audited: counts.done,
      site: job.site,
      psiPages: pages.filter((p) => p.psi).length,
      psiConfigured: !!process.env.PSI_API_KEY?.trim(),
      ai: job.ai,
      mode: job.mode,
      aiPages: pages.filter((p) => p.ai === "live").length,
      notCrawled,
      maxPages: job.maxPages,
      crawlDelayMs: row.crawl_delay_ms as number,
      crawlNote: (row.crawl_note as string | null) ?? null,
      rooms: agg.rooms,
    }),
    cost: { reservedUsd: row.estimate_usd as string, spentUsd: formatUsd(spend.totalMicros), llmCalls: spend.calls },
    partial: partialReason
      ? `This report covers ${counts.done} of the ${row.pages_found as number} pages found: the deep audit ${PARTIAL[partialReason]}.`
      : crawlStop
        ? `This report covers ${counts.done} of the ${row.pages_found as number} pages found: the deep audit ${PARTIAL[crawlStop.reason]} while crawling, so ${crawlStop.count} more address${crawlStop.count === 1 ? " was" : "es were"} not read.`
        : null,
  };
  await finalise(db, job.id, final, errorCode, null, report, me);
}

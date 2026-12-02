// Deep audits in Postgres (docs/ARCHITECTURE.md "Deep audits", job lifecycle): the reads the report
// page and the API make (owner or admin only), and the job runner's own writes: the claim with its
// crash charge, the heartbeat, the lease-fenced page writes, finalise and the sweeper. Server-only.

import "server-only";
import type { ActionPlan, Finding, StreamEvent } from "@/lib/contracts";
import type { Db, Q } from "@/lib/db";
import { budgetExhausted } from "@/lib/guard";
import { readLimitRows, readSettings, settleRun, type ModelSettlement } from "@/lib/ledger";
import { effectiveLimits } from "@/lib/limits";
import { estimateByModel, isModelId, MODELS, modelsOf, providersOf, type ModelId, type ModelProfile } from "@/lib/models";
import { formatUsd, microsUp, parseUsd } from "@/lib/money";
import {
  SKIP_LABELS,
  SKIP_REASONS,
  type DeepAi,
  type DeepAuditListItem,
  type DeepAuditView,
  type DeepMode,
  type DeepPageChoice,
  type DeepPageDetail,
  type DeepPagePdf,
  type DeepPageStatus,
  type DeepPageSummary,
  type DeepStatus,
  type IssueCounts,
  type PageScores,
  type PageShot,
  type SiteReport,
  type SkipReason,
  type SkipSummary,
  type SpendByModel,
} from "./contracts";
import { sitePlanEstimateUsd } from "./estimate";

export const ACTIVE = ["queued", "crawling", "auditing", "summarising"] as const;
export const MAX_PAGE_STARTS = 3;
export const MAX_STALLED_CLAIMS = 3;
const QUEUE_EXPIRY = "24 hours";
const LEASE = "60 seconds";
const RESTARTED = "This page stopped during three server restarts.";
const QUEUE_EXPIRED = "This deep audit waited too long to start, so it was stopped. Nothing was charged.";
const ABANDONED = "The server stopped several times while this deep audit ran, so it was stopped.";

export type DeepAccessor = { userId: string } | { admin: true };
export const isDeepId = (v: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

export interface DeepJob {
  id: string;
  userId: string;
  runId: string | null;
  url: string;
  site: string;
  mode: DeepMode;
  ai: DeepAi;
  profile: ModelProfile | null;
  maxPages: DeepPageChoice;
  status: DeepStatus;
  notice: string | null;
  estimateUsd: string;
  costUsd: string | null;
  pagesFound: number;
  pagesTotal: number;
  skipped: SkipSummary[];
  crawlDelayMs: number;
  crawlNote: string | null;
  bytes: number;
  report: SiteReport | null;
  siteCost: SpendByModel;
  sitePlanStarted: boolean;
  sitePlanLost: boolean;
  errorCode: string | null;
  message: string | null;
  cancelRequested: boolean;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  attempts: number;
  stalls: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

const JOB = (q: Q) => q`
  id::text as id, user_id, run_id::text as run_id, url, site, mode, ai, rooms_model, judge_model, max_pages, status, notice,
  estimate_usd::text as estimate_usd, cost_usd::text as cost_usd, pages_found, pages_total, skipped, crawl_delay_ms, crawl_note,
  bytes::text as bytes, report, site_cost, site_plan_started, site_plan_lost, error_code, message, cancel_requested,
  lease_owner, lease_until, attempts, stalls, created_at, started_at, finished_at`;

function jobOf(r: Record<string, unknown>): DeepJob {
  const rooms = r.rooms_model;
  const judge = r.judge_model;
  return {
    id: r.id as string,
    userId: r.user_id as string,
    runId: (r.run_id as string | null) ?? null,
    url: r.url as string,
    site: r.site as string,
    mode: r.mode as DeepMode,
    ai: r.ai as DeepAi,
    profile: isModelId(rooms) && isModelId(judge) ? { rooms, judge } : null,
    maxPages: r.max_pages as DeepPageChoice,
    status: r.status as DeepStatus,
    notice: (r.notice as string | null) ?? null,
    estimateUsd: r.estimate_usd as string,
    costUsd: (r.cost_usd as string | null) ?? null,
    pagesFound: r.pages_found as number,
    pagesTotal: r.pages_total as number,
    skipped: (r.skipped as SkipSummary[]) ?? [],
    crawlDelayMs: r.crawl_delay_ms as number,
    crawlNote: (r.crawl_note as string | null) ?? null,
    bytes: Number(r.bytes),
    report: (r.report as SiteReport | null) ?? null,
    siteCost: (r.site_cost as SpendByModel) ?? {},
    sitePlanStarted: r.site_plan_started as boolean,
    sitePlanLost: r.site_plan_lost as boolean,
    errorCode: (r.error_code as string | null) ?? null,
    message: (r.message as string | null) ?? null,
    cancelRequested: r.cancel_requested as boolean,
    leaseOwner: (r.lease_owner as string | null) ?? null,
    leaseUntil: (r.lease_until as Date | null) ?? null,
    attempts: r.attempts as number,
    stalls: r.stalls as number,
    createdAt: r.created_at as Date,
    startedAt: (r.started_at as Date | null) ?? null,
    finishedAt: (r.finished_at as Date | null) ?? null,
  };
}

export async function readJob(q: Q, id: string): Promise<DeepJob | null> {
  if (!isDeepId(id)) return null;
  const [r] = await q`select ${JOB(q)} from deep_audits where id = ${id}::uuid`;
  return r ? jobOf(r) : null;
}

const json = (v: unknown) => JSON.stringify(v ?? null);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

// ---------------------------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------------------------

// Spend is kept per model as decimal strings (SpendByModel) and added, never replaced: a page can run twice.
export function addSpend(a: SpendByModel, b: SpendByModel): SpendByModel {
  const out: SpendByModel = { ...a };
  for (const [m, s] of Object.entries(b) as [ModelId, NonNullable<SpendByModel[ModelId]>][]) {
    const prev = out[m];
    out[m] = prev
      ? { usd: formatUsd(parseUsd(prev.usd) + parseUsd(s.usd)), calls: prev.calls + s.calls, inputTokens: prev.inputTokens + s.inputTokens, outputTokens: prev.outputTokens + s.outputTokens }
      : { ...s };
  }
  return out;
}

// What the run client reports after close() (settlementOf), rounded up to the micro-dollar.
export function spendOf(s: Partial<Record<ModelId, ModelSettlement>>): SpendByModel {
  const out: SpendByModel = {};
  for (const [m, v] of Object.entries(s) as [ModelId, ModelSettlement][]) out[m] = { usd: formatUsd(microsUp(v.usd)), calls: v.calls, inputTokens: v.inputTokens, outputTokens: v.outputTokens };
  return out;
}

// A worst case charged with no calls: a page or site plan caught mid-run by a restart.
const worstSpend = (byModel: Partial<Record<ModelId, number>>): SpendByModel =>
  Object.fromEntries(Object.entries(byModel).map(([m, usd]) => [m, { usd: formatUsd(microsUp(usd ?? 0)), calls: 0, inputTokens: 0, outputTokens: 0 }]));

export interface JobSpend {
  totalMicros: number;
  calls: number;
  byModel: SpendByModel;
}

// Every page's cost plus the site chair's.
export async function jobSpend(q: Q, id: string): Promise<JobSpend> {
  const rows = await q`select cost from deep_audit_pages where deep_audit_id = ${id}::uuid`;
  const [j] = await q`select site_cost from deep_audits where id = ${id}::uuid`;
  let byModel: SpendByModel = (j?.site_cost as SpendByModel) ?? {};
  for (const r of rows) byModel = addSpend(byModel, r.cost as SpendByModel);
  const all = Object.values(byModel);
  return { byModel, totalMicros: all.reduce((a, s) => a + parseUsd(s!.usd), 0), calls: all.reduce((a, s) => a + s!.calls, 0) };
}

// ---------------------------------------------------------------------------------------------
// Claim, crash charge, heartbeat
// ---------------------------------------------------------------------------------------------

// Pages caught "running" by a restart are charged their worst case (live pages) and run again, or
// failed after MAX_PAGE_STARTS starts; a site plan caught mid-call is charged its worst case and lost.
async function crashCharge(tx: Q, job: DeepJob): Promise<void> {
  const running = await tx`select idx, ai, attempts, cost from deep_audit_pages where deep_audit_id = ${job.id}::uuid and status = 'running'`;
  for (const p of running) {
    const cost = p.ai === "live" && job.profile ? addSpend(p.cost as SpendByModel, worstSpend(estimateByModel(job.profile))) : (p.cost as SpendByModel);
    const failed = (p.attempts as number) >= MAX_PAGE_STARTS;
    await tx`
      update deep_audit_pages set cost = ${json(cost)}::text::jsonb, status = ${failed ? "failed" : "pending"},
        error = ${failed ? RESTARTED : null}, finished_at = ${failed ? new Date().toISOString() : null}::timestamptz
      where deep_audit_id = ${job.id}::uuid and idx = ${p.idx as number}`;
  }
  if (job.status === "summarising" && job.sitePlanStarted && !job.report && !job.sitePlanLost && job.profile) {
    const cost = addSpend(job.siteCost, worstSpend({ [job.profile.judge]: sitePlanEstimateUsd(job.profile) }));
    await tx`update deep_audits set site_cost = ${json(cost)}::text::jsonb, site_plan_lost = true where id = ${job.id}::uuid`;
  }
}

export interface Claimed {
  job: DeepJob;
  lapsedS: number | null; // null: a new job (no lease before)
}

export async function claimJob(db: Db, me: string): Promise<Claimed | null> {
  return db.begin(async (tx) => {
    const [r] = await tx`
      select ${JOB(tx)}, extract(epoch from now() - lease_until)::float8 as lapsed from deep_audits
      where status in ('queued', 'crawling', 'auditing', 'summarising') and (lease_until is null or lease_until < now()) and stalls < ${MAX_STALLED_CLAIMS}
      order by created_at limit 1 for update skip locked`;
    if (!r) return null;
    const job = jobOf(r);
    const [{ n }] = await tx`select count(*)::int as n from deep_audit_pages where deep_audit_id = ${job.id}::uuid and status in ('done', 'failed', 'skipped')`;
    await crashCharge(tx, job);
    const [c] = await tx`
      update deep_audits set lease_owner = ${me}, lease_until = now() + ${LEASE}::interval, attempts = attempts + 1,
        stalls = case when ${n}::int > finished_at_claim then 1 else stalls + 1 end,
        finished_at_claim = ${n}::int,
        status = case when status = 'queued' then 'crawling' else status end,
        started_at = coalesce(started_at, now())
      where id = ${job.id}::uuid
      returning ${JOB(tx)}`;
    return { job: jobOf(c), lapsedS: r.lapsed === null ? null : Number(r.lapsed) };
  });
}

// Renews the lease, writes progress and reads whether the account was suspended. null: the lease was lost.
export async function heartbeat(db: Db, id: string, me: string, progress: { found: number; bytes: number }): Promise<{ cancel: boolean; suspended: boolean } | null> {
  const [r] = await db`
    update deep_audits set lease_until = now() + ${LEASE}::interval, pages_found = greatest(pages_found, ${progress.found}::int),
      pages_done = (select count(*) from deep_audit_pages where deep_audit_id = ${id}::uuid and status = 'done')::int,
      pages_failed = (select count(*) from deep_audit_pages where deep_audit_id = ${id}::uuid and status = 'failed')::int,
      bytes = ${progress.bytes}::bigint
    where id = ${id}::uuid and lease_owner = ${me}
    returning cancel_requested, coalesce((select status = 'suspended' from users where id = deep_audits.user_id), false) as suspended`;
  return r ? { cancel: r.cancel_requested as boolean, suspended: r.suspended as boolean } : null;
}

// ---------------------------------------------------------------------------------------------
// Lease-fenced job writes
// ---------------------------------------------------------------------------------------------

const fence = (q: Q, id: string, me: string) => q`exists (select 1 from deep_audits where id = ${id}::uuid and lease_owner = ${me})`;

export async function setStatus(db: Db, id: string, me: string, status: DeepStatus): Promise<boolean> {
  return (await db`update deep_audits set status = ${status} where id = ${id}::uuid and lease_owner = ${me} returning id`).length > 0;
}

export async function setMessage(db: Db, id: string, me: string, message: string, cancel: boolean): Promise<boolean> {
  return (await db`update deep_audits set message = ${message}, cancel_requested = cancel_requested or ${cancel} where id = ${id}::uuid and lease_owner = ${me} returning id`).length > 0;
}

export async function clearPages(db: Db, id: string, me: string): Promise<boolean> {
  return db.begin(async (tx) => {
    if (!(await tx`select 1 from deep_audits where id = ${id}::uuid and lease_owner = ${me} for update`).length) return false;
    await tx`delete from deep_audit_pages where deep_audit_id = ${id}::uuid`;
    return true;
  });
}

export interface NewPage {
  url: string;
  title: string | null;
  depth: number;
  source: "start" | "sitemap" | "link";
  keyRank: number | null;
}

// The crawl's result in one transaction: every page pending, the skip summaries, and the audit phase.
export async function saveCrawl(
  db: Db,
  id: string,
  me: string,
  c: { pages: NewPage[]; skipped: SkipSummary[]; crawlDelayMs: number; crawlNote: string | null; bytes: number },
): Promise<boolean> {
  return db.begin(async (tx) => {
    if (!(await tx`select 1 from deep_audits where id = ${id}::uuid and lease_owner = ${me} for update`).length) return false;
    await tx`delete from deep_audit_pages where deep_audit_id = ${id}::uuid`;
    for (const [idx, p] of c.pages.entries())
      await tx`
        insert into deep_audit_pages (deep_audit_id, idx, url, title, depth, source, key_rank, status)
        values (${id}::uuid, ${idx}, ${p.url}, ${p.title}, ${p.depth}, ${p.source}, ${p.keyRank}, 'pending')`;
    await tx`
      update deep_audits set skipped = ${json(c.skipped)}::text::jsonb, pages_found = ${c.pages.length}, pages_total = ${c.pages.length},
        crawl_delay_ms = ${c.crawlDelayMs}, crawl_note = ${c.crawlNote}, bytes = ${c.bytes}::bigint, status = 'auditing'
      where id = ${id}::uuid`;
    return true;
  });
}

export interface PendingPage {
  idx: number;
  url: string;
  keyRank: number | null;
}

export async function pendingPages(db: Db, id: string): Promise<PendingPage[]> {
  const rows = await db`select idx, url, key_rank from deep_audit_pages where deep_audit_id = ${id}::uuid and status = 'pending' order by key_rank nulls last, idx`;
  return rows.map((r) => ({ idx: r.idx as number, url: r.url as string, keyRank: (r.key_rank as number | null) ?? null }));
}

export async function startPage(db: Db, id: string, idx: number, me: string, ai: boolean, psi: boolean): Promise<boolean> {
  const rows = await db`
    update deep_audit_pages set status = 'running', ai = ${ai ? "live" : "code-only"}, psi = ${psi}, attempts = attempts + 1, started_at = now(), error = null
    where deep_audit_id = ${id}::uuid and idx = ${idx} and ${fence(db, id, me)} returning idx`;
  return rows.length > 0;
}

export interface PageOutcome {
  status: Exclude<DeepPageStatus, "pending" | "running">;
  error: string | null;
  events?: StreamEvent[];
  findings?: Finding[];
  psiFindingIds?: string[];
  plan?: ActionPlan | null;
  scores?: PageScores;
  health?: number | null;
  issues?: IssueCounts;
  siteType?: string | null;
  screenshot?: PageShot | null;
}

// One write of a page's outcome; cost is added to what earlier runs of the page spent.
export async function finishPage(db: Db, id: string, idx: number, me: string, o: PageOutcome, spend: SpendByModel): Promise<boolean> {
  return db.begin(async (tx) => {
    const [p] = await tx`select cost from deep_audit_pages where deep_audit_id = ${id}::uuid and idx = ${idx} and ${fence(tx, id, me)} for update`;
    if (!p) return false;
    const cost = addSpend(p.cost as SpendByModel, spend);
    await tx`
      update deep_audit_pages set status = ${o.status}, error = ${o.error}, cost = ${json(cost)}::text::jsonb, finished_at = now(),
        events = ${o.events ? json(o.events) : null}::text::jsonb, findings = ${o.findings ? json(o.findings) : null}::text::jsonb,
        psi_findings = ${json(o.psiFindingIds ?? [])}::text::jsonb, plan = ${o.plan ? json(o.plan) : null}::text::jsonb,
        scores = ${o.scores ? json(o.scores) : null}::text::jsonb, health = ${o.health ?? null}::int,
        issues = ${o.issues ? json(o.issues) : null}::text::jsonb, site_type = ${o.siteType ?? null},
        screenshot = ${o.screenshot?.uri ?? null}, screenshot_source = ${o.screenshot?.source ?? null}
      where deep_audit_id = ${id}::uuid and idx = ${idx}`;
    return true;
  });
}

// Pages not reached: every pending page becomes skipped with the reason code.
export async function skipPending(db: Db, id: string, me: string, reason: SkipReason): Promise<boolean> {
  return db.begin(async (tx) => {
    if (!(await tx`select 1 from deep_audits where id = ${id}::uuid and lease_owner = ${me} for update`).length) return false;
    await tx`update deep_audit_pages set status = 'skipped', error = ${reason}, finished_at = now() where deep_audit_id = ${id}::uuid and status = 'pending'`;
    return true;
  });
}

export async function markSitePlanStarted(db: Db, id: string, me: string): Promise<boolean> {
  return (await db`update deep_audits set site_plan_started = true where id = ${id}::uuid and lease_owner = ${me} returning id`).length > 0;
}

export async function addSiteCost(db: Db, id: string, me: string, spend: SpendByModel): Promise<boolean> {
  return db.begin(async (tx) => {
    const [j] = await tx`select site_cost from deep_audits where id = ${id}::uuid and lease_owner = ${me} for update`;
    if (!j) return false;
    // site_plan_started back to false: the spend is recorded, so a restart before finalise charges no worst case on top.
    await tx`update deep_audits set site_cost = ${json(addSpend(j.site_cost as SpendByModel, spend))}::text::jsonb, site_plan_started = false where id = ${id}::uuid`;
    return true;
  });
}

// What the summary reads of each audited page.
export interface DonePage {
  idx: number;
  url: string;
  keyRank: number | null;
  ai: DeepAi | null;
  psi: boolean;
  findings: Finding[];
  psiFindingIds: string[];
  scores: PageScores;
  health: number | null;
  siteType: string | null;
}

export async function donePages(db: Db, id: string): Promise<DonePage[]> {
  const rows = await db`
    select idx, url, key_rank, ai, psi, findings, psi_findings, scores, health, site_type
    from deep_audit_pages where deep_audit_id = ${id}::uuid and status = 'done' order by idx`;
  return rows.map((r) => ({
    idx: r.idx as number,
    url: r.url as string,
    keyRank: (r.key_rank as number | null) ?? null,
    ai: (r.ai as DeepAi | null) ?? null,
    psi: r.psi as boolean,
    findings: (r.findings as Finding[]) ?? [],
    psiFindingIds: (r.psi_findings as string[]) ?? [],
    scores: (r.scores as PageScores) ?? {},
    health: (r.health as number | null) ?? null,
    siteType: (r.site_type as string | null) ?? null,
  }));
}

export async function pageEvents(db: Db, id: string, idx: number): Promise<StreamEvent[]> {
  const [r] = await db`select events from deep_audit_pages where deep_audit_id = ${id}::uuid and idx = ${idx}`;
  return (r?.events as StreamEvent[]) ?? [];
}

// Pages skipped during the audit phase, as summaries for the report.
export async function auditSkips(db: Db, id: string): Promise<SkipSummary[]> {
  const rows = await db`select url, error from deep_audit_pages where deep_audit_id = ${id}::uuid and status = 'skipped' order by idx`;
  const by = new Map<SkipReason, SkipSummary>();
  for (const r of rows) {
    const reason = r.error as SkipReason;
    if (!(SKIP_REASONS as readonly string[]).includes(reason)) continue;
    const s = by.get(reason) ?? { reason, count: 0, examples: [] };
    s.count++;
    if (s.examples.length < 10) s.examples.push({ url: r.url as string });
    by.set(reason, s);
  }
  return [...by.values()];
}

export async function pageCounts(db: Db, id: string): Promise<{ done: number; failed: number; skipped: number }> {
  const [r] = await db`
    select count(*) filter (where status = 'done')::int as done, count(*) filter (where status = 'failed')::int as failed,
           count(*) filter (where status = 'skipped')::int as skipped
    from deep_audit_pages where deep_audit_id = ${id}::uuid`;
  return { done: r.done, failed: r.failed, skipped: r.skipped };
}

// ---------------------------------------------------------------------------------------------
// Finalise, settle, sweep
// ---------------------------------------------------------------------------------------------

export type FinalStatus = "done" | "failed" | "cancelled";

// The job's final row and its run's settlement with the real spend. owner: the runner's instance id;
// null (the sweeper) may finalise only a job whose lease is free or lapsed. false: someone else did.
export async function finalise(
  db: Db,
  id: string,
  status: FinalStatus,
  errorCode: string | null,
  message: string | null,
  report: SiteReport | null,
  owner: string | null,
  opts: { crash?: boolean } = {},
): Promise<boolean> {
  const done = await db.begin(async (tx) => {
    const [r] = await tx`
      select ${JOB(tx)} from deep_audits
      where id = ${id}::uuid and status in ('queued', 'crawling', 'auditing', 'summarising')
        and (lease_owner = ${owner} or (${owner}::text is null and (lease_until is null or lease_until < now())))
      for update skip locked`;
    if (!r) return null;
    const job = jobOf(r);
    if (opts.crash) await crashCharge(tx, job);
    const spend = await jobSpend(tx, id);
    await tx`
      update deep_audits set status = ${status}, finished_at = now(), report = ${report ? json(report) : null}::text::jsonb, error_code = ${errorCode},
        message = coalesce(${message}, message), cost_usd = ${formatUsd(spend.totalMicros)}::numeric, lease_owner = null, lease_until = null
      where id = ${id}::uuid`;
    return { job, spend };
  });
  if (!done) return false;
  await settleJob(db, done.job, status, errorCode, done.spend, report !== null);
  return true;
}

async function settleJob(db: Db, job: DeepJob, status: FinalStatus, errorCode: string | null, spend: JobSpend, hasReport: boolean): Promise<void> {
  if (!job.runId) return;
  // Uncounted only when the user got nothing: no spend, no report and no page audited.
  const [{ n }] = await db`select count(*)::int as n from deep_audit_pages where deep_audit_id = ${job.id}::uuid and status = 'done'`;
  const models = job.ai === "live" && job.profile ? modelsOf(job.profile) : [];
  const byModel: Partial<Record<ModelId, ModelSettlement>> = {};
  for (const [m, s] of Object.entries(spend.byModel) as [ModelId, NonNullable<SpendByModel[ModelId]>][])
    byModel[m] = { usd: parseUsd(s.usd) / 1e6, calls: s.calls, inputTokens: s.inputTokens, outputTokens: s.outputTokens };
  await settleRun(
    db,
    { runId: job.runId, mode: job.ai === "live" ? "live" : "code-only", downgradedBy: null, reserved: Object.fromEntries(models.map((m) => [m, 0])) },
    { status: status === "done" ? "done" : "failed", errorCode, byModel, uncounted: status !== "done" && spend.totalMicros === 0 && !hasReport && n === 0 },
  );
}

// Queue expiry, abandoned jobs, and runs left running after their job finished.
export async function sweepDeep(db: Db): Promise<{ expired: number; abandoned: number; settled: number }> {
  let expired = 0;
  let abandoned = 0;
  let settled = 0;
  const old = await db`select id::text as id from deep_audits where status = 'queued' and created_at < now() - ${QUEUE_EXPIRY}::interval`;
  for (const r of old) if (await finalise(db, r.id, "failed", "queue_expired", QUEUE_EXPIRED, null, null)) expired++;
  const stuck = await db`
    select id::text as id from deep_audits
    where status in ('crawling', 'auditing', 'summarising') and (lease_until is null or lease_until < now()) and stalls >= ${MAX_STALLED_CLAIMS}`;
  for (const r of stuck) if (await finalise(db, r.id, "failed", "abandoned", ABANDONED, null, null, { crash: true })) abandoned++;
  const unsettled = await db`
    select d.id::text as id from deep_audits d join runs r on r.id = d.run_id
    where r.status = 'running' and d.status in ('done', 'failed', 'cancelled')`;
  for (const r of unsettled) {
    const job = await readJob(db, r.id);
    if (!job) continue;
    await settleJob(db, job, job.status as FinalStatus, job.errorCode, await jobSpend(db, job.id), job.report !== null);
    settled++;
  }
  return { expired, abandoned, settled };
}

// The kill switch, the account, each model of the profile and each provider's balance, read again
// before every AI page and the site plan. A read that fails is "off": spend is refused, never assumed.
export async function aiStillAllowed(db: Db, job: Pick<DeepJob, "userId" | "profile">): Promise<"ok" | "off" | "suspended"> {
  try {
    const [u] = await db`select status, group_id::text as group_id from users where id = ${job.userId}`;
    if (!u) return "off";
    if (u.status === "suspended") return "suspended";
    if (!job.profile) return "off";
    if (!(await readSettings(db)).aiEnabled) return "off";
    const rows = await readLimitRows(db, u.group_id as string);
    if (!modelsOf(job.profile).every((m) => effectiveLimits(rows, u.group_id as string, m).enabled.value)) return "off";
    for (const p of providersOf(job.profile)) if (await budgetExhausted(p)) return "off";
    return "ok";
  } catch {
    return "off";
  }
}

// ---------------------------------------------------------------------------------------------
// Reads for the report page and the API (Builder B calls these)
// ---------------------------------------------------------------------------------------------

const PAGE_SUMMARY = (q: Q) => q`idx, url, title, status, key_rank, ai, psi, health, scores, issues, error`;

function summaryOf(r: Record<string, unknown>): DeepPageSummary {
  const status = r.status as DeepPageStatus;
  const err = (r.error as string | null) ?? null;
  const code = status === "skipped" && err && (SKIP_REASONS as readonly string[]).includes(err) ? (err as SkipReason) : null;
  return {
    idx: r.idx as number,
    url: r.url as string,
    title: (r.title as string | null) ?? null,
    status,
    isKey: r.key_rank !== null && r.key_rank !== undefined,
    ai: (r.ai as DeepAi | null) ?? null,
    psi: r.psi as boolean,
    health: (r.health as number | null) ?? null,
    scores: (r.scores as PageScores | null) ?? null,
    issues: (r.issues as IssueCounts | null) ?? null,
    error: code ? `Left out: ${SKIP_LABELS[code]}.` : err,
  };
}

async function ownJob(db: Q, id: string, who: DeepAccessor): Promise<DeepJob | null> {
  if (!isDeepId(id)) return null;
  const [r] =
    "admin" in who
      ? await db`select ${JOB(db)} from deep_audits where id = ${id}::uuid`
      : await db`select ${JOB(db)} from deep_audits where id = ${id}::uuid and user_id = ${who.userId}`;
  return r ? jobOf(r) : null;
}

function viewOf(job: DeepJob, pages: DeepPageSummary[], queuePosition: number | null, who: DeepAccessor): DeepAuditView {
  const active = (ACTIVE as readonly string[]).includes(job.status);
  return {
    id: job.id,
    url: job.url,
    site: job.site,
    mode: job.mode,
    ai: job.ai,
    profile: job.profile,
    maxPages: job.maxPages,
    status: job.status,
    notice: job.notice ?? (job.status === "cancelled" ? job.message : null),
    queuePosition,
    progress: {
      found: Math.max(job.pagesFound, pages.length),
      total: job.pagesTotal,
      done: pages.filter((p) => p.status === "done").length,
      failed: pages.filter((p) => p.status === "failed").length,
      current: pages.filter((p) => p.status === "running").map((p) => p.url),
    },
    createdAt: job.createdAt.toISOString(),
    startedAt: iso(job.startedAt),
    finishedAt: iso(job.finishedAt),
    estimateUsd: job.estimateUsd,
    costUsd: active ? null : job.costUsd,
    canCancel: "userId" in who && who.userId === job.userId && active,
    pages,
    report: job.report,
    error: job.status === "failed" ? { code: job.errorCode ?? "internal", message: job.message ?? "This deep audit could not finish." } : null,
  };
}

export async function getDeepAudit(db: Q, id: string, who: DeepAccessor): Promise<DeepAuditView | null> {
  const job = await ownJob(db, id, who);
  if (!job) return null;
  const rows = await db`select ${PAGE_SUMMARY(db)} from deep_audit_pages where deep_audit_id = ${id}::uuid order by idx`;
  let queuePosition: number | null = null;
  if (job.status === "queued") {
    const [{ n }] = await db`select count(*)::int as n from deep_audits where status = 'queued' and created_at < ${job.createdAt.toISOString()}::timestamptz`;
    queuePosition = n + 1;
  }
  return viewOf(job, rows.map(summaryOf), queuePosition, who);
}

export async function listMyDeepAudits(db: Q, userId: string, limit = 20): Promise<DeepAuditListItem[]> {
  const rows = await db`
    select d.id::text as id, d.url, d.site, d.mode, d.ai, d.status, d.created_at, d.finished_at, d.pages_total, d.cost_usd::text as cost_usd,
      (select count(*) from deep_audit_pages p where p.deep_audit_id = d.id and p.status = 'done')::int as pages_done
    from deep_audits d where d.user_id = ${userId} order by d.created_at desc limit ${Math.max(1, Math.min(100, limit))}`;
  return rows.map((r) => ({
    id: r.id,
    url: r.url,
    site: r.site,
    mode: r.mode,
    ai: r.ai,
    status: r.status,
    createdAt: (r.created_at as Date).toISOString(),
    finishedAt: iso((r.finished_at as Date | null) ?? null),
    pagesDone: r.pages_done,
    pagesTotal: r.pages_total,
    costUsd: (ACTIVE as readonly string[]).includes(r.status) ? null : ((r.cost_usd as string | null) ?? null),
  }));
}

// Null columns (a page audited before screenshots were kept, or with none) read as no screenshot.
const shotOf = (r: Record<string, unknown>): PageShot | null =>
  r.screenshot ? { uri: r.screenshot as string, source: (r.screenshot_source as PageShot["source"] | null) ?? "final" } : null;

export async function getDeepPage(db: Q, id: string, idx: number, who: DeepAccessor): Promise<DeepPageDetail | null> {
  if (!Number.isInteger(idx) || idx < 0 || idx > 99) return null;
  const job = await ownJob(db, id, who);
  if (!job) return null;
  const [r] = await db`select ${PAGE_SUMMARY(db)}, events, screenshot, screenshot_source from deep_audit_pages where deep_audit_id = ${id}::uuid and idx = ${idx}`;
  return r ? { summary: summaryOf(r), events: (r.events as StreamEvent[] | null) ?? [], screenshot: shotOf(r) } : null;
}

export async function getDeepPdfData(db: Q, id: string, who: DeepAccessor): Promise<{ view: DeepAuditView; pages: DeepPagePdf[] } | null> {
  const view = await getDeepAudit(db, id, who);
  if (!view) return null;
  const rows = await db`select ${PAGE_SUMMARY(db)}, findings, plan, screenshot, screenshot_source from deep_audit_pages where deep_audit_id = ${id}::uuid and status = 'done' order by idx`;
  return {
    view,
    pages: rows.map((r) => ({ summary: summaryOf(r), findings: (r.findings as Finding[] | null) ?? [], plan: (r.plan as ActionPlan | null) ?? null, screenshot: shotOf(r) })),
  };
}

// The display name of a model, for messages.
export const modelName = (m: ModelId) => MODELS[m].displayName;

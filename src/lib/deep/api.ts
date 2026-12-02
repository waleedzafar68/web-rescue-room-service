// The deep audit API's logic (docs/ARCHITECTURE.md "Deep audits", API), kept out of the route files so
// tests call it with a test database: starting a deep audit (validation, the estimate handshake, the
// reservation, the job row) and cancelling one. Server-only.

import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/audit-log";
import { isAllowListedAdmin, type User } from "@/lib/auth";
import type { Db, Q } from "@/lib/db";
import { budgetExhausted, normalizeUrl, recordedOnly } from "@/lib/guard";
import { reserveRun, settleRun } from "@/lib/ledger";
import { refusalText, type Refusal } from "@/lib/limits";
import { providerConfigured } from "@/lib/llm";
import { defaultProfile, MODEL_IDS, MODELS, modelsOf, type ModelId } from "@/lib/models";
import { formatUsd, isUsd, microsUp, parseUsd } from "@/lib/money";
import { DEEP_MODES, DEEP_PAGE_CHOICES, type DeepErrorBody, type DeepErrorCode, type DeepStartResponse } from "./contracts";
import { deepEstimate, deepEstimateByModel } from "./estimate";
import { htmlToPdf } from "./pdf";
import { deepReportHtml, pdfFooterHtml, pdfHeaderHtml } from "./report-html";
import { cancelLocal, DEEP_MAX_ACTIVE, kickDeepRunner } from "./runner";
import { getDeepPdfData, isDeepId, type DeepAccessor } from "./store";

export const JSON_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
export const MAX_BODY_BYTES = 4_096;

export type ApiResult<T> = { status: number; body: T | DeepErrorBody };

export const deepError = (status: number, error: DeepErrorCode, message: string, extra: Partial<DeepErrorBody> = {}): ApiResult<never> => ({
  status,
  body: { error, message, ...extra },
});

export const respond = <T>(r: ApiResult<T>): Response => Response.json(r.body, { status: r.status, headers: JSON_HEADERS });

const Body = z.object({
  url: z.string().max(2048),
  mode: z.enum(DEEP_MODES),
  maxPages: z.union(DEEP_PAGE_CHOICES.map((n) => z.literal(n)) as [z.ZodLiteral<10>, z.ZodLiteral<25>, z.ZodLiteral<50>, z.ZodLiteral<100>]),
  profile: z.object({ rooms: z.enum(MODEL_IDS), judge: z.enum(MODEL_IDS) }).optional(),
  codeOnly: z.boolean().optional(),
  acceptUsd: z.string().refine(isUsd),
});

const MORE = " Choose fewer pages, a cheaper model, or code checks only.";

function refused(r: Refusal): ApiResult<never> {
  switch (r.reason) {
    case "suspended":
      return deepError(403, "forbidden", refusalText(r));
    case "deep_audits":
      return r.limit === 0 ? deepError(403, "deep_not_allowed", refusalText(r)) : deepError(429, "quota_exceeded", `${refusalText(r)}${MORE}`);
    case "model_disabled":
      return deepError(409, "model_unavailable", `${refusalText(r)} Choose another model, or code checks only.`);
    case "ai_disabled":
      return deepError(429, "quota_exceeded", "AI is switched off for the whole service right now. Code checks only still work.");
    case "store":
      return deepError(503, "store", refusalText(r));
    default:
      return deepError(429, "quota_exceeded", `${refusalText(r)}${MORE}`);
  }
}

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === "23505";
const START_LOCK = 7317010; // pg_advisory_xact_lock: the service-wide active count and the insert, one start at a time
const BUSY = "Too many deep audits are running right now. Try again in a few minutes.";

async function activeOf(db: Db, userId: string): Promise<string | null> {
  const [r] = await db`select id::text as id from deep_audits where user_id = ${userId} and status in ('queued', 'crawling', 'auditing', 'summarising') limit 1`;
  return r?.id ?? null;
}

// POST /api/deep after the route's own checks (same-origin, size, JSON, signed in, not suspended, a database).
export async function startDeepAudit(db: Db, user: User, raw: unknown, actor: Actor): Promise<ApiResult<DeepStartResponse>> {
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return deepError(400, "invalid_request", "The request was not a valid deep audit request.");
  const b = parsed.data;
  if (b.codeOnly && b.mode === "full") return deepError(400, "invalid_request", "Code checks only is for a Standard deep audit; a Full deep audit uses AI on every page.");
  const norm = normalizeUrl(b.url);
  if (!norm.ok) return deepError(400, "invalid_url", norm.reason);
  if (recordedOnly()) return deepError(503, "store", "Live audits are switched off on this server.");

  const [{ n }] = await db`select count(*)::int as n from deep_audits where status in ('queued', 'crawling', 'auditing', 'summarising')`;
  if (n >= DEEP_MAX_ACTIVE) return deepError(503, "deep_busy", BUSY);
  const mine = await activeOf(db, user.id);
  if (mine) return deepError(409, "deep_active", "You already have a deep audit running. Wait for it to finish, or cancel it.", { activeId: mine });

  const live = !b.codeOnly;
  const profile = b.profile ?? defaultProfile();
  if (live)
    for (const m of modelsOf(profile)) {
      const p = MODELS[m].provider;
      if (!providerConfigured(p) || (await budgetExhausted(p)))
        return deepError(409, "model_unavailable", `${MODELS[m].displayName} is not available right now. Choose another model, or code checks only.`);
    }
  if (live) {
    const needed = microsUp(deepEstimate(profile, b.mode, b.maxPages).totalUsd);
    if (parseUsd(b.acceptUsd) < needed)
      return deepError(409, "estimate_changed", "The estimate changed since the form showed it. Check the new amount and start again.", { estimateUsd: formatUsd(needed) });
  }

  const quota = await reserveRun(db, {
    userId: user.id,
    kind: "deep",
    url: norm.url,
    models: live ? modelsOf(profile) : [],
    estimateUsd: live ? deepEstimateByModel(profile, b.mode, b.maxPages) : {},
    deepAllowed: isAllowListedAdmin(user),
    actor,
  });
  if (!quota.ok) return refused(quota.refusal);
  const res = quota.reservation;
  const reserved = Object.values(res.reserved).reduce((a, v) => a + (v ?? 0), 0);
  const site = norm.host.replace(/^www\./, "");
  let id: string;
  try {
    // Counted again under a lock: two starts that both passed the check above cannot both insert.
    const row = await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${START_LOCK}::bigint)`;
      const [{ n: active }] = await tx`select count(*)::int as n from deep_audits where status in ('queued', 'crawling', 'auditing', 'summarising')`;
      if (active >= DEEP_MAX_ACTIVE) return null;
      const [r] = await tx`
        insert into deep_audits (user_id, run_id, url, site, mode, ai, rooms_model, judge_model, max_pages, status, estimate_usd)
        values (${user.id}, ${res.runId}::uuid, ${norm.url}, ${site}, ${b.mode}, ${live ? "live" : "code-only"},
                ${live ? profile.rooms : null}, ${live ? profile.judge : null}, ${b.maxPages}, 'queued', ${formatUsd(reserved)}::numeric)
        returning id::text as id`;
      return r;
    });
    if (!row) {
      await settleRun(db, res, { status: "failed", errorCode: "deep_busy", byModel: {}, uncounted: true });
      return deepError(503, "deep_busy", BUSY);
    }
    id = row.id as string;
  } catch (err) {
    const dup = isUniqueViolation(err);
    console.error(`[deep] could not store a new deep audit (${(err as Error)?.name ?? "error"})`);
    await settleRun(db, res, { status: "failed", errorCode: dup ? "deep_active" : "internal", byModel: {}, uncounted: true });
    if (dup) return deepError(409, "deep_active", "You already have a deep audit running. Wait for it to finish, or cancel it.", { activeId: (await activeOf(db, user.id)) ?? undefined });
    return deepError(503, "store", "The deep audit could not be saved. Try again in a moment.");
  }
  kickDeepRunner();
  return { status: 201, body: { id, status: "queued", ai: live ? "live" : "code-only", estimateUsd: formatUsd(reserved), href: `/deep/${id}` } };
}

// POST /api/deep/[id]/cancel. A queued job is cancelled at once, its reservation freed; a running one
// is asked to stop (its runner sees it within one heartbeat, at once on this instance).
export async function cancelDeepAudit(db: Db, userId: string, id: string): Promise<ApiResult<{ status: "cancelled" | "cancelling" }>> {
  if (!isDeepId(id)) return deepError(404, "not_found", "There is no such deep audit.");
  const [queued] = await db`
    update deep_audits set status = 'cancelled', cancel_requested = true, finished_at = now(), cost_usd = 0, error_code = 'cancelled'
    where id = ${id}::uuid and user_id = ${userId} and status = 'queued' and lease_owner is null
    returning run_id::text as run_id, ai, rooms_model, judge_model`;
  if (queued) {
    const models = queued.ai === "live" ? ([...new Set([queued.rooms_model, queued.judge_model])].filter(Boolean) as ModelId[]) : [];
    await settleRun(
      db,
      { runId: queued.run_id, mode: queued.ai === "live" ? "live" : "code-only", downgradedBy: null, reserved: Object.fromEntries(models.map((m) => [m, 0])) },
      { status: "failed", errorCode: "cancelled", byModel: {}, uncounted: true },
    );
    return { status: 202, body: { status: "cancelled" } };
  }
  const [running] = await db`
    update deep_audits set cancel_requested = true
    where id = ${id}::uuid and user_id = ${userId} and status in ('crawling', 'auditing', 'summarising') returning id`;
  if (running) {
    cancelLocal(id);
    return { status: 202, body: { status: "cancelling" } };
  }
  const [exists] = await db`select 1 from deep_audits where id = ${id}::uuid and user_id = ${userId}`;
  return exists ? deepError(409, "not_cancellable", "This deep audit has already finished.") : deepError(404, "not_found", "There is no such deep audit.");
}

// One PDF at a time per person ("user:<id>" or "admin:<id>"), on globalThis because the owner and admin
// routes are separate bundles.
const gPdf = globalThis as { __wrrPdfUsers?: Set<string> };
const pdfUsers = (gPdf.__wrrPdfUsers ??= new Set<string>());

// GET /api/deep/[id]/pdf and GET /admin/deep/[id]/pdf after the route's own auth check. key: whose
// download this is, for the one-at-a-time rule.
export async function deepPdf(db: Q, id: string, who: DeepAccessor, key: string): Promise<Response> {
  if (pdfUsers.has(key)) return respond(deepError(429, "pdf_busy", "A PDF is already being made for you. Try again when it has downloaded."));
  pdfUsers.add(key);
  try {
    const data = await getDeepPdfData(db, id, who);
    if (!data) return respond(deepError(404, "not_found", "There is no such deep audit."));
    const r = data.view.report;
    if (!r) return respond(deepError(409, "not_ready", "This deep audit has no report yet."));
    const out = await htmlToPdf(deepReportHtml(data), { headerHtml: pdfHeaderHtml(r.site), footerHtml: pdfFooterHtml() });
    if (!out) return respond(deepError(503, "pdf_unavailable", "The PDF cannot be made on this server right now. The report page has the same content."));
    if (out.blocked > 0) console.warn(`[pdf] blocked ${out.blocked} request(s)`);
    const name = `deep-audit-${r.site.toLowerCase().replace(/[^a-z0-9.-]/g, "")}-${r.generatedAt.slice(0, 10)}.pdf`;
    return new Response(new Uint8Array(out.pdf), {
      status: 200,
      headers: { ...JSON_HEADERS, "content-type": "application/pdf", "content-disposition": `attachment; filename="${name}"` },
    });
  } finally {
    pdfUsers.delete(key);
  }
}

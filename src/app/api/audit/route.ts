// POST /api/audit: one streamed response of newline-delimited JSON events (StreamEvent in
// src/lib/contracts.ts). Body: { "url": "example.com", "profile"?: { "rooms": ModelId, "judge":
// ModelId } } for an audit (profile defaults from the environment), or { "sample": true } for the
// recorded run, which stays public. Guard order, cheapest first: a cross-site browser POST (403),
// RECORDED_ONLY, URL normalisation
// and the forgery rules, a signed-in user (401 without one; 429 with MAX_IN_FLIGHT_PER_USER of their
// audits and comparisons already running; 403 when suspended) or, signed out, an audit without an
// account while the admin has that tier on (Flash only, one in flight and
// ANON_AUDITS_PER_VISITOR_DAY a day per visitor; src/lib/anonymous.ts), the model profile,
// the cache for this URL and profile (only when every model in it is enabled for the user's group), then the provider balance flag and the ledger's reservation
// against the admin-configured limits (src/lib/ledger.ts: reserved at the run's worst-case cost,
// settled with what the run client reports), and only then PSI and the providers.

import { recordRequest, type RequestOutcome } from "@/lib/analytics";
import { ANON_AUDITS_PER_VISITOR_DAY, ANON_PROFILE, ANON_USER_ID, anonymousGroup, countVisitorAudit, oneAtATime, visitorAudits, visitorKey } from "@/lib/anonymous";
import { actorFor } from "@/lib/audit-log";
import { getUser, sessionUserId } from "@/lib/auth";
import type { ErrorCode, RecordedMeta, StreamEvent } from "@/lib/contracts";
import { getDb } from "@/lib/db";
import { budgetExhausted, crossOrigin, flagBudgetExhausted, normalizeUrl, readBody, readCache, recordedOnly, writeCache } from "@/lib/guard";
import { acquireSlot, trackRun } from "@/lib/inflight";
import { modelsEnabled, reserveRun, settleRun, settlementOf } from "@/lib/ledger";
import { refusalText } from "@/lib/limits";
import { createLlmClient } from "@/lib/llm";
import { defaultProfile, estimateByModel, modelsOf, parseProfile, providersOf, ROLES } from "@/lib/models";
import { runAudit } from "@/lib/pipeline";
import { defaultRecordedRun, replay } from "@/lib/recorded";
import { redactSecrets } from "@/lib/secrets";

export const maxDuration = 300;

const RECORDED_REPLAY_MS = 12_000; // long enough to watch rooms fill in, short enough for a judge
const CACHED_REPLAY_MS = 6_000;
const MAX_BODY_BYTES = 4_096;

const HEADERS = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
  "x-content-type-options": "nosniff",
};

function line(e: StreamEvent): string {
  // Last line of defence: no secret-shaped string leaves the server, whichever room produced it.
  return `${redactSecrets(JSON.stringify(e))}\n`;
}

function oneShot(status: number, message: string, code: ErrorCode = "invalid_url"): Response {
  const e: StreamEvent = { type: "error", t: 0, code, message, fatal: true };
  return new Response(line(e), { status, headers: status === 401 ? { ...HEADERS, "content-type": "application/json; charset=utf-8" } : HEADERS });
}

function replayRecorded(emit: (e: StreamEvent) => void, signal: AbortSignal, notice: string) {
  const run = defaultRecordedRun();
  const { site, recordedAt, label, placeholder } = run.meta;
  const meta: RecordedMeta = { site, recordedAt, label, placeholder };
  return replay(run.events, emit, {
    maxDurationMs: RECORDED_REPLAY_MS,
    signal,
    patchRun: (e) => ({ ...e, mode: "recorded", recorded: meta, notice }),
  });
}

export async function POST(request: Request): Promise<Response> {
  if (crossOrigin(request)) return oneShot(403, "Start audits from this site.", "forbidden");
  const raw = await readBody(request, MAX_BODY_BYTES);
  if (raw === null) return oneShot(413, "The request is too large.");
  let body: { url?: unknown; sample?: unknown; profile?: unknown } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    return oneShot(400, "The request was not valid JSON.");
  }
  if (!body || typeof body !== "object") return oneShot(400, "The request was not valid JSON.");

  const wantsRecording = recordedOnly() || body.sample === true;
  const norm = wantsRecording ? null : normalizeUrl(body.url);
  if (norm && !norm.ok) return oneShot(400, norm.reason);
  // A cap on this user's requests in flight, from the session alone, before any database work.
  const sessionId = norm ? await sessionUserId() : null;
  // Signed out: an audit without an account (src/lib/anonymous.ts), one in flight per visitor.
  const visitor = norm && !sessionId ? visitorKey(request) : null;
  const release = sessionId ? acquireSlot(sessionId) : visitor ? acquireSlot(`visitor:${visitor}`, 1) : null;
  if (visitor && !release) return oneShot(429, "You already have an audit running. Wait for it to finish, then try again.", "rate_limited");
  if (sessionId && !release) return oneShot(429, "You already have audits running. Wait for one to finish, then try again.", "rate_limited");
  const refuse = (status: number, message: string, code?: ErrorCode) => {
    release?.();
    return oneShot(status, message, code);
  };
  let user: Awaited<ReturnType<typeof getUser>> = null;
  try {
    // The system user all anonymous runs are recorded against, while the admin has the tier on.
    const anonGroup = visitor ? await anonymousGroup(getDb()) : null;
    user = anonGroup ? { id: ANON_USER_ID, groupId: anonGroup } : norm && !visitor ? await getUser(request) : null;
  } catch (err) {
    release?.();
    throw err;
  }
  if (norm && !user) return refuse(401, "Sign in to run a live audit.", "unauthorized");
  if (user?.status === "suspended") return refuse(403, "This account is suspended, so it cannot run live audits.", "forbidden");
  // Without an account every role runs on Flash, whatever the body asks for.
  const profile = visitor ? ANON_PROFILE : !norm || body.profile === undefined ? defaultProfile() : parseProfile(body.profile);
  if (!profile) return refuse(400, "Choose a known model for the rooms and for the judge.");

  const encoder = new TextEncoder();
  const abort = new AbortController();
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const untrack = trackRun(abort);
      // One analytics row per request that named a URL (src/lib/analytics.ts), written before the stream closes.
      const at = new Date();
      let rec: { outcome: RequestOutcome; runId?: string | null; events?: StreamEvent[] } = { outcome: "failed" };
      const emit = (e: StreamEvent) => {
        try {
          controller.enqueue(encoder.encode(line(e)));
        } catch {
          abort.abort(); // the browser went away: stop spending
        }
      };
      try {
        if (!norm) {
          await replayRecorded(
            emit,
            abort.signal,
            recordedOnly()
              ? "Live audits are switched off. This is a recorded run of an example site, not your URL."
              : "This is a recorded run of an example site, not a live audit.",
          );
          return;
        }

        // Only a page that thinks it is signed in sends a profile: say why it is not the model it picked.
        if (visitor && body.profile !== undefined)
          emit({ type: "error", t: 0, code: "unauthorized", message: "You are not signed in, so this audit uses DeepSeek V4.1 Flash. Sign in to choose another model.", fatal: false });
        // A replay makes no reservation, so it must not hand out a model the user's group has off.
        const db = getDb();
        const models = [...new Set(ROLES.map((r) => profile[r]))];
        const replayable = !db || (user!.groupId !== undefined && (await modelsEnabled(db, user!.groupId, models)));
        const cached = replayable ? await readCache(norm.url, profile) : null;
        if (cached) {
          rec = { outcome: "cached" };
          await replay(cached.events, emit, {
            maxDurationMs: CACHED_REPLAY_MS,
            signal: abort.signal,
            patchRun: (e) => ({ ...e, cachedFrom: cached.at }),
          });
          return;
        }
        // A replay above is free; a new run counts toward the visitor's own daily audits.
        if (visitor && visitorAudits(visitor) >= ANON_AUDITS_PER_VISITOR_DAY) {
          rec = { outcome: "visitor-limit" };
          emit({ type: "error", t: 0, code: "rate_limited", message: "You have used today's free audits without an account. Sign in to run more.", fatal: false });
          await replayRecorded(emit, abort.signal, "Daily live-audit limit reached. This is a recorded run of an example site, not your URL.");
          return;
        }

        const llm = createLlmClient({ profile, signal: abort.signal, onBudgetExceeded: flagBudgetExhausted });
        let mode: "live" | "code-only" = "live";
        let notice: string | undefined;
        if (!llm.available) {
          mode = "code-only";
          notice = "No AI provider is configured for this model, so this audit shows code-only results.";
        } else if ((await Promise.all(providersOf(profile).map(budgetExhausted))).some(Boolean)) {
          mode = "code-only";
          notice = "The AI provider's balance is used up, so this audit shows code-only results: real scores, no AI debate.";
        }
        // The reservation is the run's worst case; the run client never spends past it. A spend
        // refusal (kill switch, a cap, the ledger unavailable) makes the run code-only instead.
        const reserve = () =>
          reserveRun(db, {
            userId: user!.id,
            kind: "audit",
            url: norm.url,
            models,
            estimateUsd: mode === "live" ? estimateByModel(profile) : {},
            codeOnlyFallback: true,
            actor: actorFor("user", user!.id, request),
          });
        const quota = await (visitor ? oneAtATime(reserve) : reserve());
        if (!quota.ok) {
          rec = { outcome: "refused", runId: quota.runId };
          const r = quota.refusal;
          if (r.reason === "audits" || r.reason === "store") {
            // store: the ledger failed, so the audit cannot be counted; it does not run uncounted.
            const message =
              visitor && r.reason === "audits"
                ? "Today's free audits without an account are used up. Sign in to run one, or try the recorded example."
                : `${refusalText(r)} Here is a recorded run of an example site instead.`;
            emit({ type: "error", t: 0, code: "rate_limited", message, fatal: false });
            await replayRecorded(
              emit,
              abort.signal,
              r.reason === "audits"
                ? "Daily live-audit limit reached. This is a recorded run of an example site, not your URL."
                : "Usage limits cannot be checked right now. This is a recorded run of an example site, not your URL.",
            );
          } else {
            const code: ErrorCode = r.reason === "suspended" ? "forbidden" : "model_unavailable";
            emit({ type: "error", t: 0, code, message: `${refusalText(r)} Choose another model, or try the recorded example.`, fatal: true });
          }
          return;
        }
        if (visitor) countVisitorAudit(visitor);
        const down = quota.reservation.downgradedBy;
        if (down) {
          mode = "code-only";
          const own = down.reason === "user_spend" || down.reason === "user_month";
          // Without an account the "user" is everyone signed out: their shared allowance, no model choice.
          notice = visitor
            ? `${own || down.reason === "group_spend" ? "Today's AI budget for audits without an account is used up." : refusalText(down)} This audit shows code-only results: real scores, no AI debate.`
            : `${refusalText(down)} This audit shows code-only results: real scores, no AI debate.${own ? " A cheaper model may still fit." : ""}`;
        }
        // A downgraded run is not cached: not for others (a user's or group's own limit), and not
        // past the kill switch, a pool or the store coming back.

        const events: StreamEvent[] = [];
        const startedAt = new Date().toISOString();
        let failed: string | null = "internal";
        try {
          await runAudit({
            url: norm.url,
            mode,
            notice,
            llm,
            signal: abort.signal,
            emit: (e) => {
              events.push(JSON.parse(redactSecrets(JSON.stringify(e))) as StreamEvent);
              emit(e);
            },
          });
          const fatal = events.find((e) => e.type === "error" && e.fatal);
          failed = abort.signal.aborted ? "aborted" : fatal?.type === "error" ? fatal.code : null;
        } finally {
          // Settle even when the visitor left mid-run: what was spent is spent. close() stops any
          // call still queued and counts the ones in flight at their worst case.
          llm.close();
          rec = { outcome: failed ? "failed" : mode, runId: quota.reservation.runId, events: events.at(-1)?.type === "done" ? events : undefined };
          // An unreachable site audited nothing, so it does not use up one of the day's audits, while
          // the ledger frees it (MAX_UNCOUNTED_RUNS_PER_DAY); only then does the visitor get theirs back.
          const freed = await settleRun(db, quota.reservation, { status: failed ? "failed" : "done", errorCode: failed, byModel: settlementOf([llm]), uncounted: failed === "unreachable" });
          if (visitor && freed) countVisitorAudit(visitor, -1);
        }
        const run = events[0];
        const finished = events.at(-1)?.type === "done";
        if (finished && !failed && !down && run?.type === "run") {
          await writeCache(norm.url, profile, { at: startedAt, mode: run.mode, events });
        }
      } catch (err) {
        console.error(`[audit] ${(err as Error)?.name ?? "error"}`);
        emit({ type: "error", t: 0, code: "internal", message: "Something went wrong while running the audit.", fatal: true });
      } finally {
        if (norm) await recordRequest(getDb(), { at, kind: "audit", url: norm.url, userId: user!.id, visitor, models: modelsOf(profile), ...rec });
        untrack();
        release?.();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, { headers: HEADERS });
}

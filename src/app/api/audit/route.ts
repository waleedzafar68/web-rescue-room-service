// POST /api/audit: one streamed response of newline-delimited JSON events (StreamEvent in
// src/lib/contracts.ts). Body: { "url": "example.com", "profile"?: { "rooms": ModelId, "judge":
// ModelId } } for an audit (profile defaults from the environment), or { "sample": true } for the
// recorded run, which stays public. Guard order, cheapest first: RECORDED_ONLY, URL normalisation
// and the forgery rules, a signed-in user (401 without one), the model profile, the cache for this
// URL and profile, then the provider balance flag and the per-user and global daily quotas
// (reserved at the run's worst-case cost, settled with its real cost), and only then PSI and the
// providers.

import { getUser } from "@/lib/auth";
import type { ErrorCode, RecordedMeta, StreamEvent } from "@/lib/contracts";
import {
  budgetExhausted,
  flagBudgetExhausted,
  normalizeUrl,
  quotaLimits,
  readBody,
  readCache,
  recordedOnly,
  reserve,
  settle,
  writeCache,
} from "@/lib/guard";
import { createLlmClient } from "@/lib/llm";
import { defaultProfile, parseProfile, providersOf, runEstimateUsd } from "@/lib/models";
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
  const raw = await readBody(request, MAX_BODY_BYTES);
  if (raw === null) return oneShot(413, "The request is too large.");
  let body: { url?: unknown; sample?: unknown; profile?: unknown } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    return oneShot(400, "The request was not valid JSON.");
  }

  const wantsRecording = recordedOnly() || body.sample === true;
  const norm = wantsRecording ? null : normalizeUrl(body.url);
  if (norm && !norm.ok) return oneShot(400, norm.reason);
  const user = norm ? await getUser(request) : null;
  if (norm && !user) return oneShot(401, "Sign in to run a live audit.", "unauthorized");
  const profile = !norm || body.profile === undefined ? defaultProfile() : parseProfile(body.profile);
  if (!profile) return oneShot(400, "Choose a known model for the rooms and for the judge.");

  const encoder = new TextEncoder();
  const abort = new AbortController();
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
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

        const cached = await readCache(norm.url, profile);
        if (cached) {
          await replay(cached.events, emit, {
            maxDurationMs: CACHED_REPLAY_MS,
            signal: abort.signal,
            patchRun: (e) => ({ ...e, cachedFrom: cached.at }),
          });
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
        // The reservation is the run's worst case; the run client never spends past it.
        let quota = await reserve(user!.id, 1, mode === "live" ? runEstimateUsd(profile) : 0);
        let userCapped = false;
        if (!quota.ok && quota.reason !== "audits") {
          userCapped = quota.reason === "user_spend";
          mode = "code-only";
          const l = quotaLimits();
          notice = userCapped
            ? `This audit could cost up to $${runEstimateUsd(profile).toFixed(2)}, more than is left of your $${l.userUsd.toFixed(2)} daily AI allowance, so it shows code-only results: real scores, no AI debate. A cheaper model may still fit.`
            : quota.reason === "store"
              ? "The service cannot check its usage limits right now, so this audit shows code-only results: real scores, no AI debate."
              : `The service's $${l.globalUsd.toFixed(2)} daily AI budget is used up, so this audit shows code-only results: real scores, no AI debate.`;
          quota = await reserve(user!.id, 1, 0);
        }
        if (!quota.ok) {
          emit({
            type: "error",
            t: 0,
            code: "rate_limited",
            message: `You have used today's ${quotaLimits().auditsPerUser} live audits. Here is a recorded run of an example site instead.`,
            fatal: false,
          });
          await replayRecorded(emit, abort.signal, "Daily live-audit limit reached. This is a recorded run of an example site, not your URL.");
          return;
        }

        const events: StreamEvent[] = [];
        const startedAt = new Date().toISOString();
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
        } finally {
          // Settle even when the visitor left mid-run: what was spent is spent. close() stops any
          // call still queued and counts the ones in flight at their worst case.
          await settle(quota.reservation, llm.close());
        }
        const run = events[0];
        const finished = events.at(-1)?.type === "done";
        const unreachable = events.some((e) => e.type === "error" && e.fatal);
        // A run downgraded by one user's own spend limit is not cached for other users.
        if (finished && !unreachable && !userCapped && !abort.signal.aborted && run?.type === "run") {
          await writeCache(norm.url, profile, { at: startedAt, mode: run.mode, events });
        }
      } catch (err) {
        console.error(`[audit] ${(err as Error)?.name ?? "error"}`);
        emit({ type: "error", t: 0, code: "internal", message: "Something went wrong while running the audit.", fatal: true });
      } finally {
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

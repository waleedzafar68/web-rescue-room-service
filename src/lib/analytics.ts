// Audit analytics (docs/ARCHITECTURE.md "Audit analytics"): one audit_requests row per audit or
// comparison request that named a real URL, and a permanent copy of a finished fresh run's redacted
// stream in run_results. Best effort: a failure is logged by error name only, so recording never breaks
// an audit. No IP: a signed-out visitor is visitorKey's hash.

import "server-only";
import type { StreamEvent } from "./contracts";
import type { Db } from "./db";
import { MAX_CACHED_BYTES } from "./guard";
import { periods } from "./ledger";
import type { ModelId } from "./models";

export type RequestOutcome = "live" | "code-only" | "cached" | "visitor-limit" | "refused" | "failed";

export interface AuditRequest {
  at: Date; // when the request arrived
  kind: "audit" | "compare";
  url: string; // normalised
  userId: string; // the signed-in user, or ANON_USER_ID
  visitor: string | null; // visitorKey for a signed-out visitor
  models: ModelId[];
  outcome: RequestOutcome;
  runId?: string | null; // the runs row, when the ledger wrote one
  events?: StreamEvent[]; // a fresh run's stream when it finished (its done event), saved with runId
}

// Lower-case host name without a trailing dot, for grouping.
export const hostOf = (url: string): string => new URL(url).hostname.toLowerCase().replace(/\.$/, "");

// A signed-out visitor's cached replays and limit refusals cost nothing and leave no runs row, so,
// as the ledger caps refused runs rows (MAX_REFUSED_ROWS_PER_DAY), only this many a day are recorded.
export const MAX_FREE_ROWS_PER_VISITOR_DAY = 50;

// Resolves once the audit_requests row is written (callers await it before closing the stream, so a
// deploy's drain keeps it). The results are saved after it, not awaited, and their failure costs only them.
export async function recordRequest(db: Db | null, r: AuditRequest): Promise<void> {
  if (!db) return;
  try {
    if (r.visitor && (r.outcome === "cached" || r.outcome === "visitor-limit")) {
      const [{ n }] = await db`
        select count(*)::int as n from audit_requests
        where visitor = ${r.visitor} and outcome in ('cached', 'visitor-limit') and at >= ${periods(r.at).day}::timestamptz`;
      if (n >= MAX_FREE_ROWS_PER_VISITOR_DAY) return;
    }
    await db`
      insert into audit_requests (at, kind, url, host, user_id, visitor, models, outcome, run_id)
      values (${r.at.toISOString()}::timestamptz, ${r.kind}, ${r.url}, ${hostOf(r.url)}, ${r.userId}, ${r.visitor}, ${r.models}::text[], ${r.outcome}, ${r.runId ?? null}::uuid)`;
  } catch (err) {
    console.error(`[analytics] could not record a request (${(err as Error)?.name ?? "error"})`);
  }
  if (r.runId && r.events) void saveResults(db, r.runId, r.events);
}

async function saveResults(db: Db, runId: string, events: StreamEvent[]): Promise<void> {
  try {
    const value = JSON.stringify(events);
    const bytes = Buffer.byteLength(value);
    if (bytes <= MAX_CACHED_BYTES)
      await db`insert into run_results (run_id, events, bytes) values (${runId}::uuid, ${value}::text::jsonb, ${bytes}) on conflict (run_id) do nothing`;
  } catch (err) {
    console.error(`[analytics] could not save a run's results (${(err as Error)?.name ?? "error"})`);
  }
}

// POST /api/deep starts a deep audit (body DeepStartRequest, src/lib/deep/contracts.ts): a crawl of the
// site and an audit of every page, run server-side as a job. GET /api/deep lists the signed-in user's
// deep audits. The logic lives in src/lib/deep/api.ts.

import { connection } from "next/server";
import { actorFor } from "@/lib/audit-log";
import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { deepError, MAX_BODY_BYTES, respond, startDeepAudit } from "@/lib/deep/api";
import { listMyDeepAudits } from "@/lib/deep/store";
import { crossOrigin, readBody } from "@/lib/guard";

export async function POST(request: Request): Promise<Response> {
  if (crossOrigin(request)) return respond(deepError(403, "forbidden", "Start deep audits from this site."));
  const raw = await readBody(request, MAX_BODY_BYTES);
  if (raw === null) return respond(deepError(413, "invalid_request", "The request is too large."));
  let body: unknown;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    return respond(deepError(400, "invalid_request", "The request was not valid JSON."));
  }
  const user = await getUser(request);
  if (!user) return respond(deepError(401, "unauthorized", "Sign in to run a deep audit."));
  if (user.status === "suspended") return respond(deepError(403, "forbidden", "This account is suspended, so it cannot run deep audits."));
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  try {
    return respond(await startDeepAudit(db, user, body, actorFor("user", user.id, request)));
  } catch (err) {
    console.error(`[deep] start failed (${(err as Error)?.name ?? "error"})`);
    return respond(deepError(503, "store", "The deep audit could not be started. Try again in a moment."));
  }
}

export async function GET(request: Request): Promise<Response> {
  await connection(); // per user, never prerendered
  const user = await getUser(request);
  if (!user) return respond(deepError(401, "unauthorized", "Sign in to see your deep audits."));
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  try {
    return respond({ status: 200, body: { audits: await listMyDeepAudits(db, user.id) } });
  } catch (err) {
    console.error(`[deep] list failed (${(err as Error)?.name ?? "error"})`);
    return respond(deepError(503, "store", "Your deep audits cannot be read right now. Try again in a moment."));
  }
}

// GET /api/deep/[id]: one deep audit (DeepAuditView) for its owner, polled by the report page. A wrong
// owner, an unknown id and a malformed id all answer 404.

import { connection } from "next/server";
import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { deepError, respond } from "@/lib/deep/api";
import { getDeepAudit } from "@/lib/deep/store";

export async function GET(request: Request, ctx: RouteContext<"/api/deep/[id]">): Promise<Response> {
  await connection(); // per user, never prerendered
  const { id } = await ctx.params;
  const user = await getUser(request);
  if (!user) return respond(deepError(401, "unauthorized", "Sign in to see this deep audit."));
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  const view = await getDeepAudit(db, id, { userId: user.id });
  return view ? respond({ status: 200, body: view }) : respond(deepError(404, "not_found", "There is no such deep audit."));
}

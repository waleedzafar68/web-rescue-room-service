// POST /api/deep/[id]/cancel: the owner stops a deep audit. 202 { status: "cancelled" } for one that had
// not started, { status: "cancelling" } for one that is running (pages already audited stay in the report).

import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { cancelDeepAudit, deepError, respond } from "@/lib/deep/api";
import { crossOrigin } from "@/lib/guard";

export async function POST(request: Request, ctx: RouteContext<"/api/deep/[id]/cancel">): Promise<Response> {
  if (crossOrigin(request)) return respond(deepError(403, "forbidden", "Cancel deep audits from this site."));
  const { id } = await ctx.params;
  const user = await getUser(request);
  if (!user) return respond(deepError(401, "unauthorized", "Sign in to cancel a deep audit."));
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  return respond(await cancelDeepAudit(db, user.id, id));
}

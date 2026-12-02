// GET /api/deep/[id]/pages/[idx]: one audited page of a deep audit (DeepPageDetail) for its owner; the
// report page draws it with deriveView(events) in the existing triage look.

import { connection } from "next/server";
import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { deepError, respond } from "@/lib/deep/api";
import { getDeepPage } from "@/lib/deep/store";

export async function GET(request: Request, ctx: RouteContext<"/api/deep/[id]/pages/[idx]">): Promise<Response> {
  await connection(); // per user, never prerendered
  const { id, idx } = await ctx.params;
  const user = await getUser(request);
  if (!user) return respond(deepError(401, "unauthorized", "Sign in to see this deep audit."));
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  const n = /^\d{1,2}$/.test(idx) ? Number(idx) : -1;
  const page = n >= 0 ? await getDeepPage(db, id, n, { userId: user.id }) : null;
  return page ? respond({ status: 200, body: page }) : respond(deepError(404, "not_found", "There is no such page in this deep audit."));
}

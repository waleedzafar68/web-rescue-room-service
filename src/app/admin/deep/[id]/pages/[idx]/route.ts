// GET /admin/deep/[id]/pages/[idx]: one audited page of any user's deep audit (DeepPageDetail), for the
// admin report view. Under /admin, so the Access second factor covers it; requireAdmin() checks it here too.

import { connection } from "next/server";
import { adminDeniedResponse, requireAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { deepError, respond } from "@/lib/deep/api";
import { getDeepPage } from "@/lib/deep/store";

export async function GET(request: Request, ctx: RouteContext<"/admin/deep/[id]/pages/[idx]">): Promise<Response> {
  await connection(); // per request, never prerendered
  const a = await requireAdmin(request);
  if (!a.ok) return adminDeniedResponse(a);
  const { id, idx } = await ctx.params;
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  const n = /^\d{1,2}$/.test(idx) ? Number(idx) : -1;
  const page = n >= 0 ? await getDeepPage(db, id, n, { admin: true }) : null;
  return page ? respond({ status: 200, body: page }) : respond(deepError(404, "not_found", "There is no such page in this deep audit."));
}

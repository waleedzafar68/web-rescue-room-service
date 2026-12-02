// GET /admin/deep/[id]/pdf: any user's finished deep audit report as a PDF, for an admin. Under /admin, so
// the Access second factor covers it; requireAdmin() checks it here too.

import { connection } from "next/server";
import { adminDeniedResponse, requireAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { deepError, deepPdf, respond } from "@/lib/deep/api";

export const maxDuration = 60;

export async function GET(request: Request, ctx: RouteContext<"/admin/deep/[id]/pdf">): Promise<Response> {
  await connection(); // per request, never prerendered
  const a = await requireAdmin(request);
  if (!a.ok) return adminDeniedResponse(a);
  const { id } = await ctx.params;
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  return deepPdf(db, id, { admin: true }, `admin:${a.user.id}`);
}

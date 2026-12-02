// GET /api/deep/[id]/pdf: the finished report of a deep audit as a PDF, for its owner. One PDF at a time
// per user; the logic lives in src/lib/deep/api.ts (deepPdf) and the printing in src/lib/deep/pdf.ts.

import { connection } from "next/server";
import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { deepError, deepPdf, respond } from "@/lib/deep/api";

export const maxDuration = 60;

export async function GET(request: Request, ctx: RouteContext<"/api/deep/[id]/pdf">): Promise<Response> {
  await connection(); // per user, never prerendered
  const { id } = await ctx.params;
  const user = await getUser(request);
  if (!user) return respond(deepError(401, "unauthorized", "Sign in to download this report."));
  const db = getDb();
  if (!db) return respond(deepError(503, "store", "This server has no database, so deep audits are off."));
  return deepPdf(db, id, { userId: user.id }, `user:${user.id}`);
}

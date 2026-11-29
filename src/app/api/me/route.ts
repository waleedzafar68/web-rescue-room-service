// GET /api/me: the signed-in user's own limits, what remains of them, and whether to show the
// Admin link (body: Me in src/app/_ui/account.ts). 401 signed out. The user id comes only from the
// session (getUser), never from the request, and the run list is left out: nothing here can name
// another user. A database that cannot be read answers 200 with usage null and a plain message, so
// the header still works and the forms explain why live runs are off.

import { connection } from "next/server";
import { withRemaining, type Me } from "@/app/_ui/account";
import { getMyUsage } from "@/lib/admin";
import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";

const HEADERS = { "cache-control": "no-store" };

// Allow-listed only, with no Clerk call and no audit row: requireAdmin() logs denials and calls
// Clerk, which a header fetch on every page should not. The dashboard runs requireAdmin() itself, the Access second factor included.
function adminListed(user: { id: string; dev?: true }): boolean {
  if (user.dev && process.env.DEV_ADMIN?.trim() === "1") return true;
  return (process.env.ADMIN_USER_IDS ?? "").split(",").some((s) => s.trim() === user.id);
}

export async function GET(request: Request): Promise<Response> {
  await connection(); // per user, never prerendered
  const user = await getUser(request);
  if (!user) return Response.json({ error: "unauthorized", message: "Sign in to see your usage." }, { status: 401, headers: HEADERS });
  const admin = adminListed(user);
  const db = getDb();
  const unavailable = (message: string) => Response.json({ admin, usage: null, unavailable: message } satisfies Me, { headers: HEADERS });
  if (!db) return unavailable("This server has no database, so live audits run code-only and comparisons are off.");
  try {
    return Response.json({ admin, usage: withRemaining(await getMyUsage(db, user.id)), unavailable: null } satisfies Me, { headers: HEADERS });
  } catch (err) {
    console.error(`[me] ${(err as Error)?.name ?? "error"}`);
    return unavailable("The service cannot check its usage limits right now, so live audits run code-only and comparisons are off. Try again in a moment.");
  }
}

// GET /api/me: the signed-in user's own limits, what remains of them, and whether to show the
// Admin link (body: Me in src/app/_ui/account.ts). 401 signed out, saying whether audits without an
// account are on (anonymous). The user id comes only from the
// session (getUser), never from the request, and the run list is left out: nothing here can name
// another user. A database that cannot be read answers 200 with usage null and a plain message, so
// the header still works and the forms explain why live runs are off.

import { connection } from "next/server";
import { withRemaining, type Me } from "@/app/_ui/account";
import { getMyUsage } from "@/lib/admin";
import { anonymousGroup } from "@/lib/anonymous";
import { getUser, isAllowListedAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";

const HEADERS = { "cache-control": "no-store" };

export async function GET(request: Request): Promise<Response> {
  await connection(); // per user, never prerendered
  const user = await getUser(request);
  const db = getDb();
  // anonymous: whether a signed-out visitor may run an audit without an account right now.
  if (!user) return Response.json({ error: "unauthorized", message: "Sign in to see your usage.", anonymous: (await anonymousGroup(db)) !== null }, { status: 401, headers: HEADERS });
  const admin = isAllowListedAdmin(user);
  const unavailable = (message: string) => Response.json({ admin, usage: null, unavailable: message } satisfies Me, { headers: HEADERS });
  if (!db) return unavailable("This server has no database, so live audits run code-only and comparisons are off.");
  try {
    const usage = withRemaining(await getMyUsage(db, user.id));
    // An allow-listed admin may start deep audits whatever the per-day count says.
    if (admin) usage.deep = { ...usage.deep, allowed: true };
    return Response.json({ admin, usage, unavailable: null } satisfies Me, { headers: HEADERS });
  } catch (err) {
    console.error(`[me] ${(err as Error)?.name ?? "error"}`);
    return unavailable("The service cannot check its usage limits right now, so live audits run code-only and comparisons are off. Try again in a moment.");
  }
}

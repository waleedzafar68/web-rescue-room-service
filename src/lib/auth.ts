// The auth seam (docs/ARCHITECTURE.md "Accounts, limits and audit log"). Every live audit and
// comparison needs a signed-in user, because each one spends the owner's provider credits; the
// recorded example stays public. Sign-in is Clerk: getUser reads the session with auth() inside the
// route handler or server component, never from proxy.ts alone. Admin access is an env allow-list
// plus a second factor from Cloudflare Access (src/lib/cf-access.ts), checked here on every admin
// request.

import "server-only";
import { actorFor, writeAudit, type Actor } from "./audit-log";
import { verifyAccess, type AccessResult } from "./cf-access";
import { clerkConfigured, clerkDirectory, type UserDirectory } from "./clerk";
import { getDb, type Db } from "./db";
import { touchUser } from "./ledger";

export interface User {
  id: string; // Clerk user id; quotas and the ledger are keyed on it
  email?: string;
  status?: "active" | "suspended"; // from the database (absent without one)
  groupId?: string;
  dev?: true; // DEV_AUTH_USER, development and tests only
}

// Test seams. Omitted fields use the real thing: getDb(), clerkDirectory(), Clerk's auth().
export interface AuthDeps {
  db?: Db | null;
  directory?: UserDirectory | null;
  clerkUserId?: () => Promise<string | null>;
  access?: (req?: Request) => Promise<AccessResult>;
}

const devOrTest = () => process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

// DEV_AUTH_USER acts as the signed-in user under next dev and the tests (NODE_ENV development or
// test only; production ignores it), so the app runs without Clerk keys.
function devUser(): User | null {
  const dev = process.env.DEV_AUTH_USER?.trim();
  if (!dev || !devOrTest()) return null;
  return dev.includes("@") ? { id: dev, email: dev, dev: true } : { id: dev, dev: true };
}

async function clerkUserId(): Promise<string | null> {
  if (!clerkConfigured()) return null;
  const { auth } = await import("@clerk/nextjs/server");
  return (await auth()).userId ?? null;
}

// The signed-in user, or null. Also records the visit: refreshes last_seen_at and, on the first
// authenticated request, stores the user in the new-user group and audit-logs "user.first_seen".
// A database error is logged and the user is still returned (the ledger then refuses spend).
// The signed-in user's id from the session alone, with no database work: the routes cap a user's
// requests in flight on it before getUser touches the database.
export async function sessionUserId(deps: AuthDeps = {}): Promise<string | null> {
  return devUser()?.id ?? (await (deps.clerkUserId ?? clerkUserId)());
}

export async function getUser(req?: Request, deps: AuthDeps = {}): Promise<User | null> {
  const dev = devUser();
  const id = dev?.id ?? (await (deps.clerkUserId ?? clerkUserId)());
  if (!id) return null;
  const user: User = dev ?? { id };
  const db = deps.db === undefined ? getDb() : deps.db;
  if (!db) return user;
  const directory = deps.directory === undefined ? clerkDirectory() : deps.directory;
  try {
    const state = await touchUser(db, id, async () => user.email ?? (await directory?.getUser(id))?.email ?? null, actorFor("user", id, req));
    return { ...user, ...state };
  } catch (err) {
    console.error(`[auth] could not record the user (${(err as Error)?.name ?? "error"})`);
    return user;
  }
}

// Allow-listed only, with no Clerk call and no audit row: requireAdmin() logs denials and calls
// Clerk, which a header fetch on every page should not. The dashboard runs requireAdmin() itself, the
// Access second factor included. Also lets an admin start deep audits past the per-day count.
export function isAllowListedAdmin(user: { id: string; dev?: true }): boolean {
  if (user.dev && process.env.DEV_ADMIN?.trim() === "1") return true;
  return (process.env.ADMIN_USER_IDS ?? "").split(",").some((s) => s.trim() === user.id);
}

export type AdminDenial = "signed_out" | "not_admin" | "mfa_required" | "mfa_unverified";

export type AdminCheck =
  | { ok: true; user: User; actor: Actor } // actor: pass it to every admin mutation
  | { ok: false; status: 401 | 403; reason: AdminDenial; message: string };

const DENIAL_TEXT: Record<AdminDenial, string> = {
  signed_out: "Sign in to use the admin dashboard.",
  not_admin: "This account is not an administrator.",
  mfa_required: "Open the admin dashboard at the service's own address, where Cloudflare Access checks your second factor.",
  mfa_unverified: "The second factor could not be checked right now. Try again in a moment.",
};

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const adminIds = () => new Set(list(process.env.ADMIN_USER_IDS));
const adminEmails = () => new Set(list(process.env.ADMIN_EMAILS).map((e) => e.toLowerCase()));

// Passes only a signed-in user whose Clerk id is in ADMIN_USER_IDS and whose request carries a valid
// Cloudflare Access token (multi-factor, enforced by the Access policy) for an email in
// ADMIN_EMAILS. There is no switch to drop the second factor: without CF_ACCESS_TEAM_DOMAIN and
// CF_ACCESS_AUD nobody gets in. Under development or tests, DEV_ADMIN=1 makes DEV_AUTH_USER an
// admin without Clerk or Access. A denial of a signed-in user is audit-logged
// ("admin.denied") at most once an hour per user and reason, since any signed-up user can repeat
// it; a signed-out request is answered 401 without a row, since it has no identity.
export async function requireAdmin(req?: Request, deps: AuthDeps = {}): Promise<AdminCheck> {
  const user = await getUser(req, deps);
  if (!user) return { ok: false, status: 401, reason: "signed_out", message: DENIAL_TEXT.signed_out };
  if (user.dev && process.env.DEV_ADMIN?.trim() === "1") return { ok: true, user, actor: actorFor("admin", user.id, req) };

  let reason: AdminDenial | null = null;
  if (!adminIds().has(user.id)) reason = "not_admin";
  else {
    const access = await (deps.access ?? verifyAccess)(req);
    if (!access.ok) reason = access.reason === "unverified" ? "mfa_unverified" : "mfa_required";
    else if (!adminEmails().has(access.email)) reason = "not_admin";
  }
  if (!reason) return { ok: true, user, actor: actorFor("admin", user.id, req) };

  const db = deps.db === undefined ? getDb() : deps.db;
  const path = req ? new URL(req.url).pathname : null;
  const key = `${user.id}:${reason}`;
  if (!db) console.warn(`[auth] admin denied (${reason}) with no database to log it`);
  else if (claimDenialLog(key))
    // The lock makes check-then-insert one step across instances; the map above spares the database
    // a burst of repeats on this one.
    await db
      .begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(${DENIAL_LOCK}::int, hashtext(${key}))`;
        const [recent] = await tx`
          select 1 from audit_log where actor_id = ${user.id} and action = 'admin.denied' and after->>'reason' = ${reason} and at > now() - interval '1 hour' limit 1`;
        if (!recent) await writeAudit(tx, actorFor("user", user.id, req), { action: "admin.denied", targetType: "admin", after: { reason, path } });
      })
      .catch((err) => console.error(`[auth] could not log an admin denial (${(err as Error)?.name ?? "error"})`));
  return { ok: false, status: 403, reason, message: DENIAL_TEXT[reason] };
}

const DENIAL_LOCK = 7317005; // pg_advisory_xact_lock(DENIAL_LOCK, hashtext("user:reason"))
const HOUR_MS = 3_600_000;
const deniedAt = new Map<string, number>(); // "user:reason" -> when this instance last logged it

// true when this instance has not logged this denial in the last hour, and marks it logged.
function claimDenialLog(key: string, now = Date.now()): boolean {
  if (now - (deniedAt.get(key) ?? -Infinity) < HOUR_MS) return false;
  if (deniedAt.size > 10_000) for (const [k, at] of deniedAt) if (now - at >= HOUR_MS) deniedAt.delete(k);
  deniedAt.set(key, now);
  return true;
}

// The JSON answer an admin API route returns for a failed check.
export function adminDeniedResponse(check: Extract<AdminCheck, { ok: false }>): Response {
  return Response.json({ error: check.reason, message: check.message }, { status: check.status, headers: { "cache-control": "no-store" } });
}

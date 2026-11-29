// The auth seam (docs/ARCHITECTURE.md "Accounts, limits and audit log"). Every live audit and
// comparison needs a signed-in user, because each one spends the owner's provider credits; the
// recorded example stays public. Sign-in is Clerk: getUser reads the session with auth() inside the
// route handler or server component, never from proxy.ts alone. Admin access is an env allow-list
// plus two-factor, checked here on every admin request.

import "server-only";
import { actorFor, writeAudit, type Actor } from "./audit-log";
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
  sessionSecondFactor?: () => Promise<boolean>;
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

// Whether the current session passed a second factor. Clerk's factorVerificationAge is minutes since
// each factor was verified, -1 for one never verified in this session: a session from before the
// user turned two-factor on, or one that skipped it, has -1.
async function sessionSecondFactor(): Promise<boolean> {
  if (!clerkConfigured()) return false;
  const { auth } = await import("@clerk/nextjs/server");
  return ((await auth()).factorVerificationAge?.[1] ?? -1) >= 0;
}

// The signed-in user, or null. Also records the visit: refreshes last_seen_at and, on the first
// authenticated request, stores the user in the new-user group and audit-logs "user.first_seen".
// A database error is logged and the user is still returned (the ledger then refuses spend).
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

export type AdminDenial = "signed_out" | "not_admin" | "mfa_required" | "mfa_session" | "mfa_unverified";

export type AdminCheck =
  | { ok: true; user: User; actor: Actor } // actor: pass it to every admin mutation
  | { ok: false; status: 401 | 403; reason: AdminDenial; message: string };

const DENIAL_TEXT: Record<AdminDenial, string> = {
  signed_out: "Sign in to use the admin dashboard.",
  not_admin: "This account is not an administrator.",
  mfa_required: "Turn on two-factor authentication for this account to use the admin dashboard.",
  mfa_session: "Sign out and sign in again with your second factor to use the admin dashboard.",
  mfa_unverified: "Two-factor authentication could not be checked right now. Try again in a moment.",
};

const adminIds = () => new Set((process.env.ADMIN_USER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));

// Passes only a signed-in user whose Clerk id is in ADMIN_USER_IDS and, unless ADMIN_REQUIRE_MFA is
// "false", who has two-factor authentication turned on in Clerk (checked live with the Backend
// API; an error there denies) and whose session passed it. Under development or tests, DEV_ADMIN=1
// makes DEV_AUTH_USER an admin without Clerk. A denial of a signed-in user is audit-logged
// ("admin.denied") at most once an hour per user and reason, since any signed-up user can repeat
// it; a signed-out request is answered 401 without a row, since it has no identity.
export async function requireAdmin(req?: Request, deps: AuthDeps = {}): Promise<AdminCheck> {
  const user = await getUser(req, deps);
  if (!user) return { ok: false, status: 401, reason: "signed_out", message: DENIAL_TEXT.signed_out };
  if (user.dev && process.env.DEV_ADMIN?.trim() === "1") return { ok: true, user, actor: actorFor("admin", user.id, req) };

  let reason: AdminDenial | null = null;
  if (!adminIds().has(user.id)) reason = "not_admin";
  else if (process.env.ADMIN_REQUIRE_MFA?.trim().toLowerCase() !== "false") {
    const directory = deps.directory === undefined ? clerkDirectory() : deps.directory;
    try {
      if (!(await directory?.getUser(user.id))?.twoFactorEnabled) reason = "mfa_required";
      else if (!(await (deps.sessionSecondFactor ?? sessionSecondFactor)())) reason = "mfa_session";
    } catch {
      reason = "mfa_unverified";
    }
  }
  if (!reason) return { ok: true, user, actor: actorFor("admin", user.id, req) };

  const db = deps.db === undefined ? getDb() : deps.db;
  const path = req ? new URL(req.url).pathname : null;
  if (db)
    await (async () => {
      const [recent] = await db`
        select 1 from audit_log where actor_id = ${user.id} and action = 'admin.denied' and after->>'reason' = ${reason} and at > now() - interval '1 hour' limit 1`;
      if (!recent) await writeAudit(db, actorFor("user", user.id, req), { action: "admin.denied", targetType: "admin", after: { reason, path } });
    })().catch((err) => console.error(`[auth] could not log an admin denial (${(err as Error)?.name ?? "error"})`));
  else console.warn(`[auth] admin denied (${reason}) with no database to log it`);
  return { ok: false, status: 403, reason, message: DENIAL_TEXT[reason] };
}

// The JSON answer an admin API route returns for a failed check.
export function adminDeniedResponse(check: Extract<AdminCheck, { ok: false }>): Response {
  return Response.json({ error: check.reason, message: check.message }, { status: check.status, headers: { "cache-control": "no-store" } });
}

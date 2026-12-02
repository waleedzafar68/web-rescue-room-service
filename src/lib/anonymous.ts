// Audits without an account (docs/ARCHITECTURE.md "Audits without an account"). A signed-out visitor
// may run the normal single-page audit on DeepSeek V4.1 Flash. Every such run is recorded against one
// system user in the built-in Anonymous group (migration 0007), so the group's limits rows hold the
// daily cap for all of them together, its spend caps apply, and its spend counts toward the service's
// daily pool like any other run. Each visitor (a keyed hash of the client IP, never the IP) also gets
// ANON_AUDITS_PER_VISITOR_DAY audits a day and one at a time.

import "server-only";
import { ipHash } from "./audit-log";
import type { Db } from "./db";
import { readLimitRows } from "./ledger";
import { resolve } from "./limits";
import type { ModelId, ModelProfile } from "./models";

export const ANON_USER_ID = "anonymous";
export const ANON_MODEL: ModelId = "deepseek-flash";
export const ANON_PROFILE: ModelProfile = { rooms: ANON_MODEL, judge: ANON_MODEL };
export const ANON_AUDITS_PER_VISITOR_DAY = 3;

// How long one instance reuses its answer to anonymousGroup (every signed-out page view asks, via
// /api/me), so an admin change reaches signed-out visitors within this.
export const ANON_TIER_TTL_MS = 5_000;
let tier: { slot: number; id: string | null } | null = null;

// The Anonymous group's id while the tier is on: the group and its system user exist, the user is
// active, the group's All models and Flash are both enabled (a Flash row set to On cannot keep the
// tier on past All models Off) and its audits per day are above zero. null otherwise, and on a
// database error, so signed-out visitors then get the sign-in answer.
export async function anonymousGroup(db: Db | null): Promise<string | null> {
  if (!db) return null;
  const slot = Math.floor(Date.now() / ANON_TIER_TTL_MS);
  if (tier?.slot === slot) return tier.id;
  tier = { slot, id: await readTier(db) };
  return tier.id;
}

async function readTier(db: Db): Promise<string | null> {
  try {
    const [g] = await db`
      select g.id::text as id from groups g join users u on u.group_id = g.id
      where g.anonymous and u.id = ${ANON_USER_ID} and u.status = 'active'`;
    if (!g) return null;
    const rows = await readLimitRows(db, g.id);
    const on =
      resolve(rows, g.id, null, "enabled").value &&
      resolve(rows, g.id, ANON_MODEL, "enabled").value &&
      resolve(rows, g.id, null, "auditsPerUserDay").value > 0 &&
      resolve(rows, g.id, ANON_MODEL, "auditsPerUserDay").value > 0;
    return on ? g.id : null;
  } catch (err) {
    console.error(`[anonymous] could not read the tier (${(err as Error)?.name ?? "error"})`);
    return null;
  }
}

// The visitor: the client IP as audit_log's ip_hash sees it (CF-Connecting-IP behind Cloudflare,
// else the address Railway's edge saw), its /64 for IPv6, keyed-hashed. Without one, every such
// request shares a key.
export const visitorKey = (request: Request): string => ipHash(request.headers, true) ?? "unknown";

// One anonymous reservation at a time on this instance. They all wait on the one system user's lock
// in Postgres anyway; waiting here instead keeps a burst of visitors from holding the pool
// connections that signed-in reservations need.
let reserving: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const next = reserving.then(fn);
  reserving = next.catch(() => undefined);
  return next;
}

// shortcut: in memory and per instance, so a deploy resets every visitor's count and N instances
// allow N times it; move it to the database if visitors start working around it.
const visits = new Map<string, { day: string; n: number }>();
const utcDay = (at: Date) => at.toISOString().slice(0, 10);

// Audits this visitor started today (UTC, the ledger's day).
export function visitorAudits(key: string, at = new Date()): number {
  const v = visits.get(key);
  return v && v.day === utcDay(at) ? v.n : 0;
}

// Counts one audit for the visitor (or takes one back with -1, for an unreachable site the ledger freed).
export function countVisitorAudit(key: string, delta: 1 | -1 = 1, at = new Date()): void {
  const day = utcDay(at);
  if (visits.size > 50_000) for (const [k, v] of visits) if (v.day !== day) visits.delete(k);
  visits.set(key, { day, n: Math.max(0, visitorAudits(key, at) + delta) });
}

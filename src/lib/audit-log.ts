// The append-only audit log (table audit_log; a trigger rejects UPDATE, DELETE and TRUNCATE). Every
// admin mutation writes its row in the same transaction as the change, with before and after.
// Personal data stays out of before/after (no email addresses): the log cannot be edited later.

import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db, Q } from "./db";
import { parseInput } from "./input";

export type ActorType = "admin" | "user" | "system";

export interface Actor {
  type: ActorType;
  id: string | null; // Clerk user id; null for the system
  requestId?: string | null;
  ipHash?: string | null;
}

export interface AuditEntry {
  id: string; // bigint as a string; the cursor for listAuditLog
  at: string; // ISO time
  actorType: ActorType;
  actorId: string | null;
  action: string; // "user.first_seen", "user.group", "user.status", "group.create", "group.rename",
  // "group.delete", "limits.update", "settings.update", "admin.denied", "run.refused"
  targetType: string | null; // "user", "group", "limits", "settings", "admin", "run"
  targetId: string | null;
  before: unknown;
  after: unknown;
  requestId: string | null;
  ipHash: string | null;
}

// The client IP, keyed-hashed so the log can link one visitor's requests without storing the IP.
// Keyed with CLERK_SECRET_KEY (server-only) so a hash cannot be reversed by hashing every IPv4.
// Railway's edge sets X-Real-IP to the client's address; else the last X-Forwarded-For hop, the one
// the nearest proxy appended (earlier hops are whatever the client sent).
function ipHash(headers: Headers): string | null {
  const ip = headers.get("x-real-ip")?.trim() || headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (!ip) return null;
  return createHmac("sha256", process.env.CLERK_SECRET_KEY?.trim() || "wrr-dev-ip-key").update(ip).digest("hex").slice(0, 32);
}

// The actor for a request: who, the request id (Railway's edge's, else a fresh one: a client-sent
// x-request-id is not trusted) and the IP hash.
export function actorFor(type: ActorType, id: string | null, from?: Request | Headers | null): Actor {
  const headers = from instanceof Request ? from.headers : from;
  if (!headers) return { type, id, requestId: randomUUID(), ipHash: null };
  const requestId = headers.get("x-railway-request-id") ?? randomUUID();
  return { type, id, requestId: requestId.slice(0, 100), ipHash: ipHash(headers) };
}

// Bound as text and cast, so postgres.js sends the JSON as written (a string bound to a jsonb
// parameter would be stored as a JSON string).
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

export async function writeAudit(
  q: Q,
  actor: Actor,
  e: { action: string; targetType?: string | null; targetId?: string | null; before?: unknown; after?: unknown },
): Promise<void> {
  await q`
    insert into audit_log (actor_type, actor_id, action, target_type, target_id, before, after, request_id, ip_hash)
    values (${actor.type}, ${actor.id}, ${e.action}, ${e.targetType ?? null}, ${e.targetId ?? null},
            ${json(e.before)}::text::jsonb, ${json(e.after)}::text::jsonb, ${actor.requestId ?? null}, ${actor.ipHash ?? null})`;
}

const AuditFilter = z.object({
  action: z.string().max(100).optional(),
  actorId: z.string().max(200).optional(),
  targetType: z.string().max(50).optional(),
  targetId: z.string().max(200).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().regex(/^\d{1,19}$/).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type AuditFilter = z.input<typeof AuditFilter>;

// Newest first. Pass nextCursor back as cursor for the next page; null when there is none.
export async function listAuditLog(db: Db, filter: AuditFilter = {}): Promise<{ entries: AuditEntry[]; nextCursor: string | null }> {
  const f = parseInput(AuditFilter, filter);
  const rows = await db`
    select id::text as id, at, actor_type, actor_id, action, target_type, target_id, before, after, request_id, ip_hash
    from audit_log
    where (${f.action ?? null}::text is null or action = ${f.action ?? null}::text)
      and (${f.actorId ?? null}::text is null or actor_id = ${f.actorId ?? null}::text)
      and (${f.targetType ?? null}::text is null or target_type = ${f.targetType ?? null}::text)
      and (${f.targetId ?? null}::text is null or target_id = ${f.targetId ?? null}::text)
      and (${f.since ?? null}::timestamptz is null or at >= ${f.since ?? null}::timestamptz)
      and (${f.until ?? null}::timestamptz is null or at < ${f.until ?? null}::timestamptz)
      and (${f.cursor ?? null}::bigint is null or id < ${f.cursor ?? null}::bigint)
    order by audit_log.id desc
    limit ${f.limit + 1}`;
  const entries = rows.slice(0, f.limit).map(
    (r): AuditEntry => ({
      id: r.id,
      at: (r.at as Date).toISOString(),
      actorType: r.actor_type,
      actorId: r.actor_id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      before: r.before,
      after: r.after,
      requestId: r.request_id,
      ipHash: r.ip_hash,
    }),
  );
  return { entries, nextCursor: rows.length > f.limit ? entries.at(-1)!.id : null };
}

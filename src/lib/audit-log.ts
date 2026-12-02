// The append-only audit log (table audit_log; a trigger rejects UPDATE, DELETE and TRUNCATE). Every
// admin mutation writes its row in the same transaction as the change, with before and after.
// Personal data stays out of before/after (no email addresses): the log cannot be edited later.

import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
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
// Railway's edge sets X-Real-IP to the peer it saw; else the last X-Forwarded-For hop, the one the
// nearest proxy appended (earlier hops are whatever the client sent). When that peer is Cloudflare
// (the proxied custom domain), the visitor is CF-Connecting-IP; a client reaching Railway directly
// cannot pass that test, so its own CF-Connecting-IP is ignored.
function clientIp(headers: Headers): string | undefined {
  const peer = headers.get("x-real-ip")?.trim() || headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  const cf = headers.get("cf-connecting-ip")?.trim();
  return peer && cf && isIP(cf) && fromCloudflare(peer) ? cf : peer;
}

// https://www.cloudflare.com/ips-v4 and /ips-v6, fetched 2026-11-29.
// shortcut: a fixed copy of Cloudflare's ranges; refresh it if Cloudflare publishes new ones.
const CLOUDFLARE = new BlockList();
for (const c of "173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22".split(" "))
  CLOUDFLARE.addSubnet(c.split("/")[0], Number(c.split("/")[1]), "ipv4");
for (const c of "2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32".split(" "))
  CLOUDFLARE.addSubnet(c.split("/")[0], Number(c.split("/")[1]), "ipv6");

function fromCloudflare(ip: string): boolean {
  const v = isIP(ip);
  return v !== 0 && CLOUDFLARE.check(ip, v === 4 ? "ipv4" : "ipv6");
}

// Also the visitor key for audits without an account (src/lib/anonymous.ts), with net64: an IPv6
// client holds at least a /64, so there the key is the /64 rather than the address.
export function ipHash(headers: Headers, net64 = false): string | null {
  const ip = clientIp(headers);
  if (!ip) return null;
  return createHmac("sha256", process.env.CLERK_SECRET_KEY?.trim() || "wrr-dev-ip-key").update(net64 ? v6Net64(ip) : ip).digest("hex").slice(0, 32);
}

// The /64 an IPv6 address is in, as "2001:db8:1:2::/64"; IPv4 and IPv4-mapped addresses unchanged.
function v6Net64(ip: string): string {
  if (isIP(ip) !== 6 || ip.includes(".")) return ip;
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const all = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  return `${all
    .slice(0, 4)
    .map((x) => parseInt(x, 16).toString(16))
    .join(":")}::/64`;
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

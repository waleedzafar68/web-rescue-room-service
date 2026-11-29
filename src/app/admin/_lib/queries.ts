// Read-only queries the admin pages need that src/lib/admin.ts does not offer yet: the user list
// filtered by group or status, audits this month per user, and today's runs by status. Same rules
// as the library: spend is coalesce(cost_usd, reserved_usd) over runs that are not refused, UTC
// days and months by started_at. Callers have passed adminPage() first.

import "server-only";
import type { AdminUser } from "@/lib/admin";
import type { Db } from "@/lib/db";
import { periods } from "@/lib/ledger";
import { formatUsd, parseUsd } from "@/lib/money";

export interface Usage {
  todayUsd: string;
  monthUsd: string;
  todayAudits: number;
  monthAudits: number;
}

export async function usageFor(db: Db, ids: string[], at: Date): Promise<Map<string, Usage>> {
  if (!ids.length) return new Map();
  const { day, month } = periods(at);
  const rows = await db`
    select user_id,
      coalesce(sum(coalesce(cost_usd, reserved_usd)) filter (where started_at >= ${day}::timestamptz), 0)::text as today,
      coalesce(sum(coalesce(cost_usd, reserved_usd)), 0)::text as month,
      coalesce(sum(units) filter (where started_at >= ${day}::timestamptz), 0)::int as today_audits,
      coalesce(sum(units), 0)::int as month_audits
    from runs where user_id = any(${ids}::text[]) and started_at >= ${month}::timestamptz and status <> 'refused'
    group by user_id`;
  return new Map(
    rows.map((r) => [
      r.user_id as string,
      { todayUsd: formatUsd(parseUsd(r.today)), monthUsd: formatUsd(parseUsd(r.month)), todayAudits: r.today_audits, monthAudits: r.month_audits },
    ]),
  );
}

// Users seen at least once (they have a database row), filtered by group and status. Clerk-only
// fields are null here: the filter reads the database, not Clerk's list.
export async function filteredUsers(
  db: Db,
  f: { groupId: string | null; status: "active" | "suspended" | null; query: string | null; limit: number; offset: number },
): Promise<{ users: AdminUser[]; totalCount: number }> {
  const q = f.query ? `%${f.query}%` : null;
  const rows = await db`
    select u.id, u.email, u.group_id::text as group_id, g.name as group_name, u.status, u.status_reason, u.created_at, u.last_seen_at,
           count(*) over () as total
    from users u join groups g on g.id = u.group_id
    where (${f.groupId}::uuid is null or u.group_id = ${f.groupId}::uuid)
      and (${f.status}::text is null or u.status = ${f.status}::text)
      and (${q}::text is null or u.id ilike ${q}::text or u.email ilike ${q}::text)
    order by u.created_at desc, u.id
    limit ${f.limit} offset ${f.offset}`;
  const users = rows.map(
    (r): AdminUser => ({
      id: r.id,
      email: r.email,
      name: null,
      signedUpAt: null,
      lastSignInAt: null,
      twoFactorEnabled: null,
      banned: null,
      seen: true,
      groupId: r.group_id,
      groupName: r.group_name,
      status: r.status,
      statusReason: r.status_reason,
      firstSeenAt: (r.created_at as Date).toISOString(),
      lastSeenAt: (r.last_seen_at as Date).toISOString(),
      usage: { todayUsd: "0.000000", monthUsd: "0.000000", todayAudits: 0 },
    }),
  );
  return { users, totalCount: rows.length ? Number(rows[0].total) : 0 };
}

// Today's runs (UTC) by status, refused ones included.
export async function runCountsToday(db: Db, at: Date): Promise<Record<"running" | "done" | "failed" | "refused", number>> {
  const { day } = periods(at);
  const rows = await db`select status, count(*)::int as n from runs where started_at >= ${day}::timestamptz group by status`;
  const counts = { running: 0, done: 0, failed: 0, refused: 0 };
  for (const r of rows) counts[r.status as keyof typeof counts] = r.n;
  return counts;
}

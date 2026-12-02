// Read-only queries the admin pages need that src/lib/admin.ts does not offer yet: the user list
// filtered by group or status, audits this month per user, today's runs by status, and the audit
// analytics page's tables. Same rules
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

// Audit analytics (audit_requests, migration 0008): one row per audit or comparison request that
// named a URL. A day's spend is every run started that day, as the overview counts it, not only these
// requests' runs. Visitor "unknown" (no readable client address) is not counted as a distinct person.
// UTC days.
const DAY_MS = 86_400_000;

export interface AnalyticsDay {
  day: string; // YYYY-MM-DD, UTC
  requests: number;
  signedIn: number;
  anonymous: number;
  visitors: number; // distinct signed-out visitors
  users: number; // distinct signed-in users
  live: number;
  codeOnly: number;
  cached: number;
  limited: number; // visitor-limit or refused
  failed: number;
  usd: string;
}

// The last `days` UTC days, today first, with zeros for days without requests.
export async function analyticsDays(db: Db, at: Date, days = 14): Promise<AnalyticsDay[]> {
  const today = periods(at).day;
  const first = new Date(Date.parse(today) - (days - 1) * DAY_MS).toISOString();
  const rows = await db`
    select d::date::text as day,
      count(a.id)::int as requests,
      count(a.id) filter (where a.visitor is null)::int as signed_in,
      count(a.id) filter (where a.visitor is not null)::int as anonymous,
      count(distinct a.visitor) filter (where a.visitor <> 'unknown')::int as visitors,
      count(distinct a.user_id) filter (where a.visitor is null)::int as users,
      count(a.id) filter (where a.outcome = 'live')::int as live,
      count(a.id) filter (where a.outcome = 'code-only')::int as code_only,
      count(a.id) filter (where a.outcome = 'cached')::int as cached,
      count(a.id) filter (where a.outcome in ('visitor-limit', 'refused'))::int as limited,
      count(a.id) filter (where a.outcome = 'failed')::int as failed,
      (select coalesce(sum(coalesce(r.cost_usd, r.reserved_usd)), 0) from runs r
        where r.status <> 'refused' and r.started_at >= d at time zone 'UTC' and r.started_at < (d + interval '1 day') at time zone 'UTC')::text as usd
    from generate_series(${first.slice(0, 10)}::date, ${today.slice(0, 10)}::date, interval '1 day') d
    left join audit_requests a on a.at >= ${first}::timestamptz and (a.at at time zone 'UTC')::date = d::date
    group by d order by d desc`;
  return rows.map((r) => ({
    day: r.day,
    requests: r.requests,
    signedIn: r.signed_in,
    anonymous: r.anonymous,
    visitors: r.visitors,
    users: r.users,
    live: r.live,
    codeOnly: r.code_only,
    cached: r.cached,
    limited: r.limited,
    failed: r.failed,
    usd: r.usd,
  }));
}

export interface HostRow {
  host: string;
  requests: number;
  people: number; // distinct signed-in users plus distinct visitors
  lastAt: string;
}

// The most requested hosts over the last `days` UTC days.
export async function topHosts(db: Db, at: Date, days = 30, limit = 25): Promise<HostRow[]> {
  const first = new Date(Date.parse(periods(at).day) - (days - 1) * DAY_MS).toISOString();
  const rows = await db`
    select host, count(*)::int as requests, count(distinct coalesce('v:' || visitor, 'u:' || user_id)) filter (where visitor is distinct from 'unknown')::int as people, max(at) as last_at
    from audit_requests where at >= ${first}::timestamptz
    group by host order by requests desc, last_at desc limit ${limit}`;
  return rows.map((r) => ({ host: r.host, requests: r.requests, people: r.people, lastAt: (r.last_at as Date).toISOString() }));
}

export interface RequestRow {
  id: string;
  at: string;
  kind: "audit" | "compare";
  url: string;
  userId: string;
  visitor: string | null;
  outcome: string;
  usd: string | null; // null without a runs row
}

export async function latestRequests(db: Db, limit = 50): Promise<RequestRow[]> {
  const rows = await db`
    select a.id::text as id, a.at, a.kind, a.url, a.user_id, a.visitor, a.outcome, coalesce(r.cost_usd, r.reserved_usd)::text as usd
    from audit_requests a left join runs r on r.id = a.run_id
    order by a.at desc, a.id desc limit ${limit}`;
  return rows.map((r) => ({ id: r.id, at: (r.at as Date).toISOString(), kind: r.kind, url: r.url, userId: r.user_id, visitor: r.visitor, outcome: r.outcome, usd: r.usd }));
}

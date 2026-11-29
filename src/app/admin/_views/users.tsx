import Link from "next/link";
import { InputError, listGroups, listUsersWithUsage, type AdminUser } from "@/lib/admin";
import { clerkDirectory } from "@/lib/clerk";
import { getDb } from "@/lib/db";
import { auditsText, timeText, usdText } from "../_lib/format";
import { adminPage } from "../_lib/gate";
import { filteredUsers, usageFor } from "../_lib/queries";
import { AdminFrame, Notice, NoDatabase, StatusMark, TableRegion, td, th } from "../_ui/frame";

const PAGE = 25;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function UsersBody({ searchParams }: { searchParams: SearchParams }) {
  const a = await adminPage("/admin/users");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="users" who={who} title="Users">
        <NoDatabase />
      </AdminFrame>
    );
  const sp = await searchParams;
  const query = one(sp.q)?.slice(0, 200) ?? null;
  const groupId = one(sp.group) && UUID.test(one(sp.group)!) ? one(sp.group)! : null;
  const status = one(sp.status) === "active" || one(sp.status) === "suspended" ? (one(sp.status) as "active" | "suspended") : null;
  const page = Math.max(1, Math.min(10_000, Number.parseInt(one(sp.page) ?? "1", 10) || 1));
  const at = new Date();
  const groups = await listGroups(db);

  let users: AdminUser[] = [];
  let total = 0;
  let source: "clerk" | "database" = "database";
  let problem: string | null = null;
  try {
    if (groupId || status) ({ users, totalCount: total } = await filteredUsers(db, { groupId, status, query, limit: PAGE, offset: (page - 1) * PAGE }));
    else ({ users, totalCount: total, source } = await listUsersWithUsage(db, clerkDirectory(), { limit: PAGE, offset: (page - 1) * PAGE, query: query ?? undefined }, at));
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    problem = err.message;
  }
  const usage = await usageFor(
    db,
    users.map((u) => u.id),
    at,
  );
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const href = (p: number) => {
    const q = new URLSearchParams();
    if (query) q.set("q", query);
    if (groupId) q.set("group", groupId);
    if (status) q.set("status", status);
    if (p > 1) q.set("page", String(p));
    return `/admin/users${q.size ? `?${q}` : ""}`;
  };
  const filterInput = "mt-1 rounded-[4px] border-2 border-ink bg-sheet px-2 py-1.5";

  return (
    <AdminFrame section="users" who={who} title="Users">
      <form method="get" action="/admin/users" role="search" aria-label="Find users" className="mt-6 flex flex-wrap items-end gap-3">
        <div className="min-w-0 grow sm:grow-0">
          <label htmlFor="q" className="block text-sm font-bold">
            Email or user id
          </label>
          <input id="q" name="q" type="search" defaultValue={query ?? ""} maxLength={200} className={`${filterInput} w-full sm:w-72`} />
        </div>
        <div>
          <label htmlFor="group" className="block text-sm font-bold">
            Group
          </label>
          <select id="group" name="group" defaultValue={groupId ?? ""} className={filterInput}>
            <option value="">Any group</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="status" className="block text-sm font-bold">
            Status
          </label>
          <select id="status" name="status" defaultValue={status ?? ""} className={filterInput}>
            <option value="">Any status</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
          </select>
        </div>
        <button type="submit" className="btn btn-ink min-h-[2.5rem] px-3 py-1.5">
          Find
        </button>
        {(query || groupId || status) && (
          <Link href="/admin/users" className="py-2 font-bold">
            Clear
          </Link>
        )}
      </form>
      {(groupId || status) && <p className="mt-2 text-sm text-ink-soft">With a group or status filter the list shows users who have made at least one signed-in request.</p>}
      {problem && <Notice tone="error">{problem}</Notice>}

      <TableRegion
        id="users-caption"
        caption={`${total} ${total === 1 ? "user" : "users"}${pages > 1 ? `, page ${page} of ${pages}` : ""}`}
        note={source === "clerk" ? "Signed-up users from Clerk, newest first." : "Users from the database, newest first."}
      >
        <thead>
          <tr>
            <th scope="col" className={th}>
              User
            </th>
            <th scope="col" className={th}>
              Signed up
            </th>
            <th scope="col" className={th}>
              Last seen
            </th>
            <th scope="col" className={th}>
              Group
            </th>
            <th scope="col" className={th}>
              Status
            </th>
            <th scope="col" className={`${th} text-right`}>
              Today
            </th>
            <th scope="col" className={`${th} text-right`}>
              This month
            </th>
          </tr>
        </thead>
        <tbody>
          {users.length === 0 && (
            <tr>
              <td colSpan={7} className={td}>
                No users match.
              </td>
            </tr>
          )}
          {users.map((u) => {
            const m = usage.get(u.id);
            return (
              <tr key={u.id}>
                <th scope="row" className={`${td} font-normal`}>
                  <Link href={`/admin/users/${encodeURIComponent(u.id)}`} className="font-bold break-all">
                    {u.email ?? u.id}
                  </Link>
                  {u.email && <span className="block text-xs break-all text-ink-soft">{u.id}</span>}
                </th>
                <td className={`${td} whitespace-nowrap`}>{timeText(u.signedUpAt ?? u.firstSeenAt)}</td>
                <td className={`${td} whitespace-nowrap`}>{u.seen ? timeText(u.lastSeenAt) : "Not yet"}</td>
                <td className={td}>{u.groupName ?? <span className="text-ink-soft">New-user group, once seen</span>}</td>
                <td className={td}>
                  <StatusMark status={u.status} />
                </td>
                <td className={`${td} text-right whitespace-nowrap`}>
                  {auditsText(m?.todayAudits ?? 0)}
                  <span className="block">{usdText(m?.todayUsd ?? "0")}</span>
                </td>
                <td className={`${td} text-right whitespace-nowrap`}>
                  {auditsText(m?.monthAudits ?? 0)}
                  <span className="block">{usdText(m?.monthUsd ?? "0")}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </TableRegion>

      {pages > 1 && (
        <nav aria-label="Pages" className="mt-3 flex flex-wrap gap-3">
          {page > 1 && (
            <Link href={href(page - 1)} className="btn btn-plain min-h-[2.5rem] px-3 py-1.5">
              Previous page
            </Link>
          )}
          {page < pages && (
            <Link href={href(page + 1)} className="btn btn-plain min-h-[2.5rem] px-3 py-1.5">
              Next page
            </Link>
          )}
        </nav>
      )}
    </AdminFrame>
  );
}

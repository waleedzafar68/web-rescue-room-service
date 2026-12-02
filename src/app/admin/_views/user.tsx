import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { getUserDetail, InputError, listGroups } from "@/lib/admin";
import { ANON_USER_ID } from "@/lib/anonymous";
import { listAuditLog } from "@/lib/audit-log";
import { clerkDirectory } from "@/lib/clerk";
import { getDb } from "@/lib/db";
import { auditsText, SOURCE_TEXT, timeText, usdText } from "../_lib/format";
import { adminPage } from "../_lib/gate";
import { usageFor } from "../_lib/queries";
import { UserGroupForm, UserStatusForm } from "../_ui/forms";
import { AdminFrame, NoDatabase, StatusMark, TableRegion, td, th } from "../_ui/frame";
import { AuditTable, RunsTable } from "../_ui/tables";

function decoded(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export async function UserBody({ params }: { params: Promise<{ id: string }> }) {
  const a = await adminPage("/admin/users/[id]");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="users" who={who} title="User">
        <NoDatabase />
      </AdminFrame>
    );
  const id = decoded((await params).id);
  const at = new Date();
  const detail = await getUserDetail(db, clerkDirectory(), id, at).catch((err) => {
    if (err instanceof InputError) return null;
    throw err;
  });
  if (!detail) notFound();
  const { user, limits, recentRuns } = detail;
  const [groups, targeted, acted, usage] = await Promise.all([
    listGroups(db),
    listAuditLog(db, { targetType: "user", targetId: user.id, limit: 25 }),
    listAuditLog(db, { actorId: user.id, limit: 25 }),
    usageFor(db, [user.id], at),
  ]);
  const entries = [...new Map([...targeted.entries, ...acted.entries].map((e) => [e.id, e])).values()].sort((x, y) => Number(y.id) - Number(x.id)).slice(0, 25);
  const m = usage.get(user.id);

  const facts: [string, ReactNode][] = [
    ["User id", <span key="id" className="break-all">{user.id}</span>],
    ["Name", user.name ?? "—"],
    ["Signed up", timeText(user.signedUpAt)],
    ["Last sign-in", timeText(user.lastSignInAt)],
    ["First seen", user.seen ? timeText(user.firstSeenAt) : "Not yet"],
    ["Last seen", user.seen ? timeText(user.lastSeenAt) : "Not yet"],
    ["Two-factor", user.twoFactorEnabled === null ? "Unknown (no Clerk)" : user.twoFactorEnabled ? "On" : "Off"],
    ["Group", user.groupName ?? "New-user group, once seen"],
    ["Status", <StatusMark key="s" status={user.status} />],
    ["Status reason", user.statusReason ?? "—"],
    ["Today", `${auditsText(m?.todayAudits ?? 0)}, ${usdText(m?.todayUsd ?? "0")}`],
    ["This month", `${auditsText(m?.monthAudits ?? 0)}, ${usdText(m?.monthUsd ?? "0")}`],
  ];

  return (
    <AdminFrame section="users" who={who} title={user.email ?? user.id}>
      <p className="mt-2">
        <Link href="/admin/users">Back to users</Link>
      </p>
      <dl className="mt-4 grid gap-px border-2 border-ink bg-ink sm:grid-cols-2 lg:grid-cols-4">
        {facts.map(([k, val]) => (
          <div key={k} className="min-w-0 bg-sheet px-3 py-2">
            <dt className="text-sm font-bold text-ink-soft">{k}</dt>
            <dd>{val}</dd>
          </div>
        ))}
      </dl>

      <section aria-labelledby="actions-h" className="mt-8 grid gap-6 rounded-[4px] border-2 border-ink bg-sheet p-4 lg:grid-cols-2">
        <h2 id="actions-h" className="sign text-2xl lg:col-span-2">
          Change this user
        </h2>
        {user.id === ANON_USER_ID ? (
          <p>Group: {user.groupName}. This is the system user for audits without an account, so it cannot be moved.</p>
        ) : (
          <UserGroupForm userId={user.id} groups={groups} groupId={user.groupId} />
        )}
        <UserStatusForm userId={user.id} status={user.status} />
      </section>

      <section aria-labelledby="limits-h" className="mt-8">
        <h2 id="limits-h" className="sign text-2xl">
          Limits in effect
        </h2>
        <TableRegion id="user-limits" caption={`Effective limits for ${user.groupName ?? "the new-user group"}`}>
          <thead>
            <tr>
              <th scope="col" className={th}>
                Model
              </th>
              <th scope="col" className={th}>
                Enabled
              </th>
              <th scope="col" className={th}>
                Audits per day
              </th>
              <th scope="col" className={th}>
                $ per day
              </th>
              <th scope="col" className={th}>
                $ per month
              </th>
            </tr>
          </thead>
          <tbody>
            {limits.map((l) => (
              <tr key={l.modelId ?? "all"}>
                <th scope="row" className={`${td} font-bold whitespace-nowrap`}>
                  {l.label}
                </th>
                <td className={td}>
                  <span className={`sev ${l.effective.enabled.value ? "sev-low" : "sev-critical"}`}>{l.effective.enabled.value ? "On" : "Off"}</span>
                  <span className="block text-xs text-ink-soft">{SOURCE_TEXT[l.effective.enabled.source]}</span>
                </td>
                <td className={td}>
                  {l.effective.auditsPerUserDay.value}
                  <span className="block text-xs text-ink-soft">{SOURCE_TEXT[l.effective.auditsPerUserDay.source]}</span>
                </td>
                <td className={td}>
                  {usdText(l.effective.usdPerUserDay.value)}
                  <span className="block text-xs text-ink-soft">{SOURCE_TEXT[l.effective.usdPerUserDay.source]}</span>
                </td>
                <td className={td}>
                  {usdText(l.effective.usdPerUserMonth.value)}
                  <span className="block text-xs text-ink-soft">{SOURCE_TEXT[l.effective.usdPerUserMonth.source]}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      </section>

      <section aria-labelledby="runs-h" className="mt-8">
        <h2 id="runs-h" className="sign text-2xl">
          Recent runs
        </h2>
        <RunsTable id="user-runs" caption={`The last ${recentRuns.length} runs`} runs={recentRuns} showUser={false} />
        <p className="mt-2 text-sm">
          <Link href={`/admin/logs?view=runs&user=${encodeURIComponent(user.id)}`}>All of this user&apos;s runs</Link>
        </p>
      </section>

      <section aria-labelledby="log-h" className="mt-8">
        <h2 id="log-h" className="sign text-2xl">
          Audit log
        </h2>
        <AuditTable id="user-log" caption="Entries about or by this user, newest first" entries={entries} />
      </section>
    </AdminFrame>
  );
}

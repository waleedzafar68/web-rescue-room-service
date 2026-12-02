import Link from "next/link";
import { notFound } from "next/navigation";
import { getDeepAuditsLimit, getLimitsMatrix, InputError, listGroups } from "@/lib/admin";
import { ANON_AUDITS_PER_VISITOR_DAY } from "@/lib/anonymous";
import { getDb } from "@/lib/db";
import { timeText } from "../_lib/format";
import { adminPage } from "../_lib/gate";
import { CreateGroupForm, DeepAuditsForm, DeleteGroupForm, RenameGroupForm } from "../_ui/forms";
import { AdminFrame, NoDatabase, Notice, TableRegion, td, th } from "../_ui/frame";
import { LimitsTable } from "../_ui/matrix";
import type { SearchParams } from "./users";

export async function GroupsBody({ searchParams }: { searchParams: SearchParams }) {
  const a = await adminPage("/admin/groups");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="groups" who={who} title="Groups">
        <NoDatabase />
      </AdminFrame>
    );
  const [groups, sp] = await Promise.all([listGroups(db), searchParams]);
  const moved = typeof sp.moved === "string" && /^\d{1,9}$/.test(sp.moved) ? Number(sp.moved) : null;
  const def = groups.find((g) => g.isDefault);

  return (
    <AdminFrame section="groups" who={who} title="Groups">
      {moved !== null && (
        <Notice tone="ok">
          Group deleted. {moved} {moved === 1 ? "member" : "members"} moved to {def?.name ?? "the default group"}.
        </Notice>
      )}
      <TableRegion id="groups-caption" caption={`${groups.length} groups`} note="Open a group to rename it, delete it or set its limits.">
        <thead>
          <tr>
            <th scope="col" className={th}>
              Group
            </th>
            <th scope="col" className={th}>
              Description
            </th>
            <th scope="col" className={`${th} text-right`}>
              Members
            </th>
            <th scope="col" className={th}>
              Role
            </th>
            <th scope="col" className={th}>
              Created
            </th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.id}>
              <th scope="row" className={`${td} whitespace-nowrap`}>
                <Link href={`/admin/groups/${g.id}`} className="font-bold">
                  {g.name}
                </Link>
              </th>
              <td className={`${td} min-w-[14rem]`}>{g.description || "—"}</td>
              <td className={`${td} figures text-right text-lg`}>{g.members}</td>
              <td className={td}>
                {[g.isDefault && "Default", g.isNewUserGroup && "New users join", g.isAnonymous && "Visitors without an account"].filter(Boolean).join(", ") || "—"}
              </td>
              <td className={`${td} whitespace-nowrap`}>{timeText(g.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </TableRegion>

      <section aria-labelledby="new-h" className="mt-8 rounded-[4px] border-2 border-ink bg-sheet p-4">
        <h2 id="new-h" className="sign text-2xl">
          New group
        </h2>
        <p className="mt-1 text-sm text-ink-soft">A new group inherits every limit from the global level until you set its own.</p>
        <CreateGroupForm />
      </section>
    </AdminFrame>
  );
}

export async function GroupBody({ params }: { params: Promise<{ id: string }> }) {
  const a = await adminPage("/admin/groups/[id]");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="groups" who={who} title="Group">
        <NoDatabase />
      </AdminFrame>
    );
  const { id } = await params;
  const matrix = await getLimitsMatrix(db, "group", id).catch((err) => {
    if (err instanceof InputError) return null;
    throw err;
  });
  if (!matrix) notFound();
  const groups = await listGroups(db);
  const group = groups.find((g) => g.id === id);
  if (!group) notFound();
  const def = groups.find((g) => g.isDefault)!;
  const deep = await getDeepAuditsLimit(db, "group", id);

  return (
    <AdminFrame section="groups" who={who} title={group.name}>
      <p className="mt-2">
        <Link href="/admin/groups">Back to groups</Link> · <Link href={`/admin/users?group=${group.id}`}>{group.members} {group.members === 1 ? "member" : "members"}</Link>
        {group.isDefault && " · the default group"}
        {group.isNewUserGroup && " · new users join it"}
        {group.isAnonymous && " · visitors who are not signed in"}
      </p>

      <section aria-labelledby="limits-h" className="mt-6">
        <h2 id="limits-h" className="sign text-2xl">
          Limits
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-ink-soft">
          This group&apos;s own levels. A model turned off at the global level stays off unless this group turns it on for that model. The $ total per day is the group&apos;s shared pool.
        </p>
        {group.isAnonymous && (
          <p className="mt-2 max-w-3xl">
            Every visitor who is not signed in runs as one system user here, so audits per user per day is the cap for all of them together, and the $ per user caps are
            their shared allowance. Their spend also counts toward the service&apos;s daily AI budget. Audits always use DeepSeek V4.1 Flash. Each visitor may also run {ANON_AUDITS_PER_VISITOR_DAY} a day, one at a time. To turn audits
            without an account off, set Enabled to off on All models, or audits per user per day to 0.
          </p>
        )}
        <LimitsTable matrix={matrix} />
      </section>

      {!group.isAnonymous && (
        <section aria-labelledby="deep-h" className="mt-8 rounded-[4px] border-2 border-ink bg-sheet p-4">
          <h2 id="deep-h" className="sign text-2xl">
            Deep audits
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-ink-soft">How many deep audits (a crawl of a whole site) one member may start a day. Empty inherits the global number.</p>
          <DeepAuditsForm scope="group" groupId={group.id} view={deep} />
        </section>
      )}

      <section aria-labelledby="rename-h" className="mt-8 rounded-[4px] border-2 border-ink bg-sheet p-4">
        <h2 id="rename-h" className="sign text-2xl">
          Name and description
        </h2>
        <RenameGroupForm group={group} />
      </section>

      <section aria-labelledby="delete-h" className="mt-8 rounded-[4px] border-2 border-ink bg-sheet p-4">
        <h2 id="delete-h" className="sign text-2xl">
          Delete
        </h2>
        {group.isDefault ? (
          <p className="mt-2">The default group cannot be deleted: everyone without another group is in it.</p>
        ) : group.isAnonymous ? (
          <p className="mt-2">The Anonymous group cannot be deleted: audits without an account run in it.</p>
        ) : (
          <DeleteGroupForm group={group} defaultName={def.name} />
        )}
      </section>
    </AdminFrame>
  );
}

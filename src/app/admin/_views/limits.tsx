import { getDeepAuditsLimit, getLimitsMatrix, getSettings, listGroups } from "@/lib/admin";
import { getDb } from "@/lib/db";
import { adminPage } from "../_lib/gate";
import { DeepAuditsForm, NewUserGroupForm } from "../_ui/forms";
import { AdminFrame, NoDatabase } from "../_ui/frame";
import { LimitsTable } from "../_ui/matrix";

export async function LimitsBody() {
  const a = await adminPage("/admin/limits");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="limits" who={who} title="Limits">
        <NoDatabase />
      </AdminFrame>
    );
  const [matrix, settings, groups, deep] = await Promise.all([getLimitsMatrix(db, "global"), getSettings(db), listGroups(db), getDeepAuditsLimit(db, "global")]);

  return (
    <AdminFrame section="limits" who={who} title="Limits">
      <p className="mt-2 max-w-3xl">
        The global level applies to every group unless the group sets its own value. The $ service total per day is the whole service&apos;s daily budget: it binds whatever
        the per-user and group caps say.
      </p>
      <LimitsTable matrix={matrix} />

      <section aria-labelledby="deep-h" className="mt-8 rounded-[4px] border-2 border-ink bg-sheet p-4">
        <h2 id="deep-h" className="sign text-2xl">
          Deep audits
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-ink-soft">How many deep audits (a crawl of a whole site) one user may start a day, unless their group sets its own number.</p>
        <DeepAuditsForm scope="global" groupId={null} view={deep} />
      </section>

      <section aria-labelledby="newuser-h" className="mt-8 rounded-[4px] border-2 border-ink bg-sheet p-4">
        <h2 id="newuser-h" className="sign text-2xl">
          New users
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-ink-soft">
          Where a user lands on their first signed-in request. To approve people by hand, create a group with every model off, choose it here, and move approved people to
          another group.
        </p>
        <NewUserGroupForm groups={groups} value={settings.newUserGroupId} />
      </section>
    </AdminFrame>
  );
}

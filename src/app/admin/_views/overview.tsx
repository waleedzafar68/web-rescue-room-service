import Link from "next/link";
import { getSettings, spendSummary } from "@/lib/admin";
import { getDb } from "@/lib/db";
import { MAX_COMPARE_ENTRIES, MODEL_IDS, MODELS } from "@/lib/models";
import { SOURCE_TEXT, usdText } from "../_lib/format";
import { adminPage } from "../_lib/gate";
import { runCountsToday } from "../_lib/queries";
import { AiSwitch, CompareMaxForm } from "../_ui/forms";
import { AdminFrame, CapMeter, NoDatabase, TableRegion, td, th } from "../_ui/frame";

function Stat({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <div className="bg-sheet px-3 py-2">
      <dt className="text-sm font-bold text-ink-soft">{label}</dt>
      <dd className="figures text-3xl">{value}</dd>
      {note && <dd className="text-xs text-ink-soft">{note}</dd>}
    </div>
  );
}

export async function OverviewBody() {
  const a = await adminPage("/admin");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="overview" who={who} title="Overview">
        <NoDatabase />
      </AdminFrame>
    );
  const at = new Date();
  const [s, settings, counts] = await Promise.all([spendSummary(db, at), getSettings(db), runCountsToday(db, at)]);
  const name = (m: (typeof MODEL_IDS)[number]) => MODELS[m].displayName;

  return (
    <AdminFrame section="overview" who={who} title="Overview">
      <section aria-labelledby="ai-h" className="mt-6 rounded-[4px] border-2 border-ink bg-sheet p-4">
        <h2 id="ai-h" className="sign text-2xl">
          AI switch
        </h2>
        <p className="mt-2">
          AI is <span className={`sev ${settings.aiEnabled ? "sev-low" : "sev-critical"} font-bold`}>{settings.aiEnabled ? "on" : "off"}</span>
          {settings.updated.aiEnabled.at && (
            <span className="text-sm text-ink-soft">
              {" "}
              (changed {settings.updated.aiEnabled.at.slice(0, 16).replace("T", " ")} UTC by {settings.updated.aiEnabled.by})
            </span>
          )}
        </p>
        <AiSwitch aiEnabled={settings.aiEnabled} />
        <CompareMaxForm value={settings.compareMaxModels} max={MAX_COMPARE_ENTRIES} />
      </section>

      <section aria-labelledby="today-h" className="mt-8">
        <h2 id="today-h" className="sign text-3xl">
          Today <span className="text-ink-soft">{s.day} UTC</span>
        </h2>
        <dl className="mt-3 grid grid-cols-2 gap-px border-2 border-ink bg-ink sm:grid-cols-3 lg:grid-cols-6">
          <div className="col-span-2 bg-sheet px-3 py-2 sm:col-span-1 lg:col-span-1">
            <dt className="text-sm font-bold text-ink-soft">Service spend</dt>
            <dd>
              <CapMeter usd={s.today.usd} cap={s.today.capUsd} />
            </dd>
          </div>
          <Stat label="Runs" value={s.today.runs} note="not counting refusals" />
          <Stat label="Audits counted" value={s.today.audits} />
          <Stat label="Failed" value={counts.failed} />
          <Stat label="Refused" value={counts.refused} />
          <Stat label="Running" value={counts.running} />
        </dl>
        <p className="mt-2 text-sm text-ink-soft">
          See <Link href="/admin/logs?view=runs">the run ledger</Link> for each run. The service cap comes from {s.today.capSource ? SOURCE_TEXT[s.today.capSource] : "nowhere"}.
        </p>

        <div className="grid gap-x-6 lg:grid-cols-2">
          <TableRegion id="today-model" caption="Spend today by model">
            <thead>
              <tr>
                <th scope="col" className={th}>
                  Model
                </th>
                <th scope="col" className={th}>
                  Spend and daily cap
                </th>
                <th scope="col" className={th}>
                  Cap from
                </th>
              </tr>
            </thead>
            <tbody>
              {s.today.byModel.map((m) => (
                <tr key={m.modelId}>
                  <th scope="row" className={`${td} font-bold`}>
                    {name(m.modelId)}
                  </th>
                  <td className={td}>
                    <CapMeter usd={m.usd} cap={m.capUsd} />
                  </td>
                  <td className={td}>{m.capSource ? SOURCE_TEXT[m.capSource] : "—"}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
          <TableRegion id="today-group" caption="Spend today by group" note="Each group's daily pool: runs started by its members.">
            <thead>
              <tr>
                <th scope="col" className={th}>
                  Group
                </th>
                <th scope="col" className={th}>
                  Spend and daily pool
                </th>
                <th scope="col" className={th}>
                  Pool from
                </th>
              </tr>
            </thead>
            <tbody>
              {s.today.byGroup.map((g) => (
                <tr key={g.groupId ?? "deleted"}>
                  <th scope="row" className={`${td} font-bold`}>
                    {g.groupId ? <Link href={`/admin/groups/${g.groupId}`}>{g.name}</Link> : "Deleted groups"}
                  </th>
                  <td className={td}>
                    <CapMeter usd={g.usd} cap={g.capUsd} />
                  </td>
                  <td className={td}>{g.capSource ? SOURCE_TEXT[g.capSource] : "—"}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </div>
      </section>

      <section aria-labelledby="month-h" className="mt-8">
        <h2 id="month-h" className="sign text-3xl">
          This month <span className="text-ink-soft">{s.month} UTC</span>
        </h2>
        <dl className="mt-3 grid grid-cols-3 gap-px border-2 border-ink bg-ink">
          <Stat label="Spend" value={usdText(s.thisMonth.usd)} />
          <Stat label="Runs" value={s.thisMonth.runs} />
          <Stat label="Audits counted" value={s.thisMonth.audits} />
        </dl>
        <p className="mt-2 text-sm text-ink-soft">There is no service-wide monthly cap; each user has a monthly allowance (see Limits).</p>
        <div className="grid gap-x-6 lg:grid-cols-2">
          <TableRegion id="month-model" caption="Spend this month by model">
            <thead>
              <tr>
                <th scope="col" className={th}>
                  Model
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Spend
                </th>
              </tr>
            </thead>
            <tbody>
              {s.thisMonth.byModel.map((m) => (
                <tr key={m.modelId}>
                  <th scope="row" className={`${td} font-bold`}>
                    {name(m.modelId)}
                  </th>
                  <td className={`${td} figures text-right text-lg`}>{usdText(m.usd)}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
          <TableRegion id="month-group" caption="Spend this month by group">
            <thead>
              <tr>
                <th scope="col" className={th}>
                  Group
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Spend
                </th>
              </tr>
            </thead>
            <tbody>
              {s.thisMonth.byGroup.length === 0 && (
                <tr>
                  <td colSpan={2} className={td}>
                    No spend this month.
                  </td>
                </tr>
              )}
              {s.thisMonth.byGroup.map((g) => (
                <tr key={g.groupId ?? "deleted"}>
                  <th scope="row" className={`${td} font-bold`}>
                    {g.name ?? "Deleted groups"}
                  </th>
                  <td className={`${td} figures text-right text-lg`}>{usdText(g.usd)}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </div>
      </section>
    </AdminFrame>
  );
}

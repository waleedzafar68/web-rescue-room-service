import Link from "next/link";
import { getDb } from "@/lib/db";
import { timeText, usdText } from "../_lib/format";
import { adminPage } from "../_lib/gate";
import { analyticsDays, latestRequests, topHosts } from "../_lib/queries";
import { AdminFrame, NoDatabase, TableRegion, td, th } from "../_ui/frame";

const OUTCOME_TEXT: Record<string, string> = {
  live: "Live",
  "code-only": "Code only",
  cached: "Cached replay",
  "visitor-limit": "Visitor's daily limit",
  refused: "Refused",
  failed: "Failed",
};

const DAY_COLUMNS = [
  ["requests", "Requests"],
  ["signedIn", "Signed in"],
  ["anonymous", "Without an account"],
  ["visitors", "Anonymous visitors"],
  ["users", "Signed-in users"],
  ["live", "Live"],
  ["codeOnly", "Code only"],
  ["cached", "Cached"],
  ["limited", "Limited or refused"],
  ["failed", "Failed"],
] as const;

// Audits and comparisons people asked for (audit_requests, src/lib/analytics.ts), read only. URLs are
// what visitors typed, rendered as escaped text.
export async function AnalyticsBody() {
  const a = await adminPage("/admin/analytics");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="analytics" who={who} title="Analytics">
        <NoDatabase />
      </AdminFrame>
    );
  const at = new Date();
  const [days, hosts, latest] = await Promise.all([analyticsDays(db, at), topHosts(db, at), latestRequests(db)]);

  return (
    <AdminFrame section="analytics" who={who} title="Analytics">
      <p className="mt-4 max-w-prose text-ink-soft">
        Every audit and comparison request that named a site, cached replays and refusals included. A visitor without an account is a keyed hash of their address, never the address itself.
      </p>

      <section aria-labelledby="days-h" className="mt-8">
        <h2 id="days-h" className="sign text-3xl">
          Last 14 days <span className="text-ink-soft">UTC</span>
        </h2>
        <TableRegion id="days-caption" caption="Requests per day, newest first" note="Spend is every run started that day, as on the overview: the settled cost, or the reservation while a run is going.">
          <thead>
            <tr>
              <th scope="col" className={th}>
                Day
              </th>
              {DAY_COLUMNS.map(([k, label]) => (
                <th key={k} scope="col" className={`${th} text-right`}>
                  {label}
                </th>
              ))}
              <th scope="col" className={`${th} text-right`}>
                Spend
              </th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.day}>
                <th scope="row" className={`${td} font-bold whitespace-nowrap`}>
                  {d.day}
                </th>
                {DAY_COLUMNS.map(([k]) => (
                  <td key={k} className={`${td} figures text-right`}>
                    {d[k]}
                  </td>
                ))}
                <td className={`${td} figures text-right`}>{usdText(d.usd)}</td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      </section>

      <section aria-labelledby="hosts-h" className="mt-8">
        <h2 id="hosts-h" className="sign text-3xl">
          Top sites <span className="text-ink-soft">last 30 days</span>
        </h2>
        <TableRegion id="hosts-caption" caption="The 25 most requested hosts" note="People counts signed-in users and visitors without an account.">
          <thead>
            <tr>
              <th scope="col" className={th}>
                Host
              </th>
              <th scope="col" className={`${th} text-right`}>
                Requests
              </th>
              <th scope="col" className={`${th} text-right`}>
                People
              </th>
              <th scope="col" className={th}>
                Last audited
              </th>
            </tr>
          </thead>
          <tbody>
            {hosts.length === 0 && (
              <tr>
                <td colSpan={4} className={td}>
                  No requests in the last 30 days.
                </td>
              </tr>
            )}
            {hosts.map((h) => (
              <tr key={h.host}>
                <th scope="row" className={`${td} font-bold break-all`}>
                  {h.host}
                </th>
                <td className={`${td} figures text-right`}>{h.requests}</td>
                <td className={`${td} figures text-right`}>{h.people}</td>
                <td className={`${td} whitespace-nowrap`}>{timeText(h.lastAt)}</td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      </section>

      <section aria-labelledby="latest-h" className="mt-8">
        <h2 id="latest-h" className="sign text-3xl">
          Latest requests
        </h2>
        <TableRegion id="latest-caption" caption="The 50 latest requests, newest first" note="Cost is the run's settled cost, or its reservation while it runs; none without a run.">
          <thead>
            <tr>
              <th scope="col" className={th}>
                Time
              </th>
              <th scope="col" className={th}>
                Site
              </th>
              <th scope="col" className={th}>
                Who
              </th>
              <th scope="col" className={th}>
                Outcome
              </th>
              <th scope="col" className={`${th} text-right`}>
                Cost
              </th>
            </tr>
          </thead>
          <tbody>
            {latest.length === 0 && (
              <tr>
                <td colSpan={5} className={td}>
                  No requests yet.
                </td>
              </tr>
            )}
            {latest.map((r) => (
              <tr key={r.id}>
                <td className={`${td} whitespace-nowrap`}>{timeText(r.at)}</td>
                <td className={`${td} min-w-[14rem] max-w-[22rem] break-all`}>
                  {r.url}
                  {r.kind === "compare" && <span className="block text-xs text-ink-soft">Comparison</span>}
                </td>
                <td className={td}>
                  {r.visitor === null ? (
                    <Link href={`/admin/users/${encodeURIComponent(r.userId)}`} className="break-all">
                      {r.userId}
                    </Link>
                  ) : (
                    <span className="whitespace-nowrap">anonymous visitor {r.visitor.slice(0, 8)}</span>
                  )}
                </td>
                <td className={`${td} whitespace-nowrap`}>{OUTCOME_TEXT[r.outcome] ?? r.outcome}</td>
                <td className={`${td} figures text-right`}>{usdText(r.usd)}</td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      </section>
    </AdminFrame>
  );
}

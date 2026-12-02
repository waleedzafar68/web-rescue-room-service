// The run ledger and audit log tables, shared by the logs page and the user page. Everything shown
// is text rendered by React (escaped), including URLs and error codes that came from audited sites.

import Link from "next/link";
import type { RunView } from "@/lib/admin";
import type { AuditEntry } from "@/lib/audit-log";
import { isModelId, MODELS } from "@/lib/models";
import { diffLines, durationText, timeText, usdText } from "../_lib/format";
import { StatusMark, TableRegion, td, th } from "./frame";

const modelName = (m: string) => (isModelId(m) ? MODELS[m].displayName : m);
const KIND_TEXT: Record<RunView["kind"], string> = { audit: "Audit", compare: "Comparison", deep: "Deep audit" };

const userLink = (id: string) => (
  <Link href={`/admin/users/${encodeURIComponent(id)}`} className="break-all">
    {id}
  </Link>
);

export function RunsTable({ runs, caption, id, showUser = true }: { runs: RunView[]; caption: string; id: string; showUser?: boolean }) {
  return (
    <TableRegion id={id} caption={caption} note="Cost is the settled cost, or the reservation while a run is still going.">
      <thead>
        <tr>
          <th scope="col" className={th}>
            Started
          </th>
          {showUser && (
            <th scope="col" className={th}>
              User
            </th>
          )}
          <th scope="col" className={th}>
            Site
          </th>
          <th scope="col" className={th}>
            Models
          </th>
          <th scope="col" className={th}>
            Status
          </th>
          <th scope="col" className={`${th} text-right`}>
            Cost
          </th>
          <th scope="col" className={th}>
            Duration
          </th>
        </tr>
      </thead>
      <tbody>
        {runs.length === 0 && (
          <tr>
            <td colSpan={showUser ? 7 : 6} className={td}>
              No runs.
            </td>
          </tr>
        )}
        {runs.map((r) => (
          <tr key={r.id}>
            <td className={`${td} whitespace-nowrap`}>{timeText(r.startedAt)}</td>
            {showUser && <td className={`${td} min-w-[10rem]`}>{userLink(r.userId)}</td>}
            <td className={`${td} min-w-[14rem] max-w-[22rem] break-all`}>
              {r.url}
              <span className="block text-xs text-ink-soft">
                {r.kind === "deep" && r.deepId ? (
                  <Link href={`/admin/deep/${r.deepId}`}>Deep audit</Link>
                ) : (
                  KIND_TEXT[r.kind]
                )}
                , {r.mode}
                {r.units > 1 ? `, counts ${r.units} audits` : ""}
              </span>
            </td>
            <td className={td}>
              <ul>
                {r.models.map((m) => (
                  <li key={m} className="whitespace-nowrap">
                    {modelName(m)}
                  </li>
                ))}
              </ul>
            </td>
            <td className={td}>
              <StatusMark status={r.status} />
              {r.errorCode && <span className="block text-xs break-all text-ink-soft">{r.errorCode}</span>}
            </td>
            <td className={`${td} text-right whitespace-nowrap`}>
              {usdText(r.costUsd ?? r.reservedUsd)}
              {r.costUsd === null && r.status !== "refused" && <span className="block text-xs text-ink-soft">reserved</span>}
              {r.calls > 0 && <span className="block text-xs text-ink-soft">{r.calls} calls</span>}
            </td>
            <td className={`${td} whitespace-nowrap`}>{r.status === "refused" ? "—" : durationText(r.startedAt, r.finishedAt)}</td>
          </tr>
        ))}
      </tbody>
    </TableRegion>
  );
}

function Target({ e }: { e: AuditEntry }) {
  if (!e.targetType) return <>—</>;
  if (e.targetType === "user" && e.targetId) return <>user {userLink(e.targetId)}</>;
  if (e.targetType === "group" && e.targetId && e.action !== "group.delete")
    return (
      <>
        group{" "}
        <Link href={`/admin/groups/${e.targetId}`} className="break-all">
          {e.targetId}
        </Link>
      </>
    );
  return (
    <span className="break-all">
      {e.targetType}
      {e.targetId ? ` ${e.targetId}` : ""}
    </span>
  );
}

function Diff({ before, after }: { before: unknown; after: unknown }) {
  const lines = diffLines(before, after);
  if (!lines.length) return <span className="text-ink-soft">—</span>;
  return (
    <table className="text-xs">
      <thead className="sr-only">
        <tr>
          <th scope="col">Field</th>
          <th scope="col">Before</th>
          <th scope="col">After</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.key} className={l.changed ? "" : "text-ink-soft"}>
            <th scope="row" className="pr-2 text-left align-top font-bold whitespace-nowrap">
              {l.key}
            </th>
            <td className="max-w-[16rem] pr-1 align-top break-all">{l.before}</td>
            <td className="pr-1 align-top" aria-hidden>
              →
            </td>
            <td className="max-w-[16rem] align-top break-all">
              {l.after}
              {l.changed && <span className="sr-only"> (changed)</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function AuditTable({ entries, caption, id }: { entries: AuditEntry[]; caption: string; id: string }) {
  return (
    <TableRegion id={id} caption={caption} note="Before and after: each field's old and new value; unchanged fields are greyed.">
      <thead>
        <tr>
          <th scope="col" className={th}>
            Time
          </th>
          <th scope="col" className={th}>
            Actor
          </th>
          <th scope="col" className={th}>
            Action
          </th>
          <th scope="col" className={th}>
            Target
          </th>
          <th scope="col" className={th}>
            Before → after
          </th>
        </tr>
      </thead>
      <tbody>
        {entries.length === 0 && (
          <tr>
            <td colSpan={5} className={td}>
              No entries.
            </td>
          </tr>
        )}
        {entries.map((e) => (
          <tr key={e.id}>
            <td className={`${td} whitespace-nowrap`}>{timeText(e.at)}</td>
            <td className={td}>
              {e.actorType}
              {e.actorId && <span className="block">{userLink(e.actorId)}</span>}
            </td>
            <td className={`${td} font-bold whitespace-nowrap`}>{e.action}</td>
            <td className={td}>
              <Target e={e} />
            </td>
            <td className={td}>
              <Diff before={e.before} after={e.after} />
            </td>
          </tr>
        ))}
      </tbody>
    </TableRegion>
  );
}

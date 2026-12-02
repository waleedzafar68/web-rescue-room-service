import Link from "next/link";
import { InputError, listGroups, listRuns, type RunFilter, type RunView } from "@/lib/admin";
import { listAuditLog, type AuditEntry, type AuditFilter } from "@/lib/audit-log";
import { getDb } from "@/lib/db";
import { MODEL_IDS, MODELS } from "@/lib/models";
import { dayBound } from "../_lib/format";
import { adminPage } from "../_lib/gate";
import { AdminFrame, NoDatabase, Notice } from "../_ui/frame";
import { AuditTable, RunsTable } from "../_ui/tables";
import type { SearchParams } from "./users";

const ACTIONS = ["user.first_seen", "user.group", "user.status", "group.create", "group.rename", "group.delete", "limits.update", "settings.update", "admin.denied", "run.refused"];
const TARGETS = ["user", "group", "limits", "settings", "admin", "run"];
const PAGE = 50;
const field = "mt-1 rounded-[4px] border-2 border-ink bg-sheet px-2 py-1.5";

function Select({ name, label, value, options }: { name: string; label: string; value: string; options: [string, string][] }) {
  return (
    <div>
      <label htmlFor={`f-${name}`} className="block text-sm font-bold">
        {label}
      </label>
      <select id={`f-${name}`} name={name} defaultValue={value} className={field}>
        <option value="">Any</option>
        {options.map(([v, t]) => (
          <option key={v} value={v}>
            {t}
          </option>
        ))}
      </select>
    </div>
  );
}

function Text({ name, label, value, type = "text" }: { name: string; label: string; value: string; type?: "text" | "date" }) {
  return (
    <div>
      <label htmlFor={`f-${name}`} className="block text-sm font-bold">
        {label}
      </label>
      <input id={`f-${name}`} name={name} type={type} defaultValue={value} maxLength={200} className={`${field} ${type === "text" ? "w-48" : ""}`} />
    </div>
  );
}

export async function LogsBody({ searchParams }: { searchParams: SearchParams }) {
  const a = await adminPage("/admin/logs");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="logs" who={who} title="Logs">
        <NoDatabase />
      </AdminFrame>
    );
  const raw = await searchParams;
  const p = (k: string) => {
    const v = raw[k];
    return ((Array.isArray(v) ? v[0] : v) ?? "").trim().slice(0, 200);
  };
  const view = p("view") === "runs" ? "runs" : "audit";
  const since = dayBound(p("since"));
  const until = dayBound(p("until"), true);
  let problem = (p("since") && !since) || (p("until") && !until) ? "Dates must be a valid day; that filter was ignored." : null;
  const cursor = p("cursor") || undefined;

  let entries: AuditEntry[] = [];
  let runs: RunView[] = [];
  let next: string | null = null;
  const groups = view === "runs" ? await listGroups(db) : [];
  try {
    if (view === "audit") {
      const f: AuditFilter = {
        action: p("action") || undefined,
        actorId: p("actor") || undefined,
        targetType: p("target") || undefined,
        targetId: p("targetId") || undefined,
        since: since ?? undefined,
        until: until ?? undefined,
        cursor,
        limit: PAGE,
      };
      ({ entries, nextCursor: next } = await listAuditLog(db, f));
    } else {
      const f = {
        status: p("status") || undefined,
        kind: p("kind") || undefined,
        modelId: p("model") || undefined,
        userId: p("user") || undefined,
        groupId: p("group") || undefined,
        since: since ?? undefined,
        until: until ?? undefined,
        cursor,
        limit: PAGE,
      } as RunFilter; // the library validates every field and throws InputError for a bad one
      ({ runs, nextCursor: next } = await listRuns(db, f));
    }
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    problem = `That filter could not be used (${err.message}).`;
  }

  const keep = view === "audit" ? ["action", "actor", "target", "targetId", "since", "until"] : ["status", "kind", "model", "user", "group", "since", "until"];
  const href = (c: string | null) => {
    const q = new URLSearchParams({ view });
    for (const k of keep) if (p(k)) q.set(k, p(k));
    if (c) q.set("cursor", c);
    return `/admin/logs?${q}`;
  };
  const tab = (v: "audit" | "runs", text: string) => (
    <Link href={`/admin/logs?view=${v}`} aria-current={view === v ? "page" : undefined} className={`inline-block rounded-[4px] border-2 border-ink px-3 py-1.5 font-bold no-underline ${view === v ? "bg-ink text-paper" : "bg-sheet hover:bg-board"}`}>
      {text}
    </Link>
  );

  return (
    <AdminFrame section="logs" who={who} title="Logs">
      <nav aria-label="Log" className="mt-4 flex flex-wrap gap-2">
        {tab("audit", "Audit log")}
        {tab("runs", "Run ledger")}
      </nav>
      <form method="get" action="/admin/logs" role="search" aria-label={view === "audit" ? "Filter the audit log" : "Filter the run ledger"} className="mt-4 flex flex-wrap items-end gap-3">
        <input type="hidden" name="view" value={view} />
        {view === "audit" ? (
          <>
            <Select name="action" label="Action" value={p("action")} options={ACTIONS.map((x) => [x, x])} />
            <Text name="actor" label="Actor id" value={p("actor")} />
            <Select name="target" label="Target type" value={p("target")} options={TARGETS.map((x) => [x, x])} />
            <Text name="targetId" label="Target id" value={p("targetId")} />
          </>
        ) : (
          <>
            <Select name="status" label="Status" value={p("status")} options={(["running", "done", "failed", "refused"] as const).map((x) => [x, x])} />
            <Select name="kind" label="Kind" value={p("kind")} options={[["audit", "Audit"], ["compare", "Comparison"], ["deep", "Deep audit"]]} />
            <Select name="model" label="Model" value={p("model")} options={MODEL_IDS.map((m) => [m, MODELS[m].displayName])} />
            <Text name="user" label="User id" value={p("user")} />
            <Select name="group" label="Group" value={p("group")} options={groups.map((g) => [g.id, g.name])} />
          </>
        )}
        <Text name="since" label="From (UTC day)" value={p("since")} type="date" />
        <Text name="until" label="To (UTC day)" value={p("until")} type="date" />
        <button type="submit" className="btn btn-ink min-h-[2.5rem] px-3 py-1.5">
          Filter
        </button>
        <Link href={`/admin/logs?view=${view}`} className="py-2 font-bold">
          Clear
        </Link>
      </form>
      {problem && <Notice tone="error">{problem}</Notice>}

      {view === "audit" ? (
        <AuditTable id="log-caption" caption={`Audit log, newest first${cursor ? " (older page)" : ""}`} entries={entries} />
      ) : (
        <RunsTable id="runs-caption" caption={`Run ledger, newest first${cursor ? " (older page)" : ""}`} runs={runs} />
      )}

      <nav aria-label="Pages" className="mt-3 flex flex-wrap gap-3">
        {cursor && (
          <Link href={href(null)} className="btn btn-plain min-h-[2.5rem] px-3 py-1.5">
            Back to the newest
          </Link>
        )}
        {next && (
          <Link href={href(next)} className="btn btn-plain min-h-[2.5rem] px-3 py-1.5">
            Older entries
          </Link>
        )}
      </nav>
    </AdminFrame>
  );
}

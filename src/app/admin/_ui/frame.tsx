// The admin pages' frame and small shared pieces, in the triage look: paper, ink, signage headings,
// and the triage colours only for status, always beside a word.

import Link from "next/link";
import type { ReactNode } from "react";
import { capLevel, usdText } from "../_lib/format";

const NAV = [
  ["overview", "/admin", "Overview"],
  ["users", "/admin/users", "Users"],
  ["groups", "/admin/groups", "Groups"],
  ["limits", "/admin/limits", "Limits"],
  ["analytics", "/admin/analytics", "Analytics"],
  ["logs", "/admin/logs", "Logs"],
] as const;

export type Section = (typeof NAV)[number][0];

export function AdminFrame({ section, who, title, children }: { section: Section; who: string; title: string; children: ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-[84rem] px-4 pb-16 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b-2 border-ink py-3">
        <p className="flex flex-wrap items-baseline gap-x-3">
          <Link href="/" className="sign text-2xl text-red no-underline sm:text-3xl">
            Web Rescue Room
          </Link>
          <span className="sign text-xl">Admin</span>
        </p>
        <p className="min-w-0 text-sm break-all text-ink-soft">Signed in as {who}</p>
      </header>
      <nav aria-label="Admin" className="border-b border-rule py-2">
        <ul className="flex flex-wrap gap-x-1 gap-y-1">
          {NAV.map(([key, href, label]) => (
            <li key={key}>
              <Link
                href={href}
                aria-current={key === section ? "page" : undefined}
                className={`inline-block rounded-[4px] px-3 py-1.5 font-bold no-underline ${key === section ? "bg-ink text-paper" : "hover:bg-board"}`}
              >
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <h1 className="sign mt-6 text-4xl sm:text-5xl">{title}</h1>
      {children}
    </main>
  );
}

export function Loading() {
  return (
    <main className="mx-auto w-full max-w-[84rem] px-4 py-10 sm:px-6 lg:px-8">
      <p role="status">Loading…</p>
    </main>
  );
}

export function NoDatabase() {
  return (
    <div role="status" className="mt-6 rounded-[4px] border-2 border-ink bg-sheet p-5">
      <p className="font-bold">The database is not configured.</p>
      <p className="mt-2">Set DATABASE_URL to see users, spend and logs and to change limits. Without it, live AI runs are refused everywhere.</p>
    </div>
  );
}

export function Notice({ tone, children }: { tone: "error" | "ok"; children: ReactNode }) {
  return (
    <p role={tone === "error" ? "alert" : "status"} className={`mt-4 rounded-[4px] border-2 border-ink p-3 ${tone === "error" ? "bg-sheet" : "bg-board"}`}>
      <span className={`sev ${tone === "error" ? "sev-critical" : "sev-low"} font-bold`}>{tone === "error" ? "Problem:" : "Done:"}</span> {children}
    </p>
  );
}

// A table in its own scroll region, so a wide table never scrolls the page sideways.
export function TableRegion({ id, caption, children, note }: { id: string; caption: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div role="region" aria-labelledby={id} tabIndex={0} className="relative mt-3 max-w-full overflow-x-auto border-2 border-ink bg-sheet">
      <table className="w-full text-left text-sm">
        <caption id={id} className="border-b-2 border-ink bg-board px-3 py-2 text-left font-bold">
          {caption}
          {note && <span className="block font-normal text-ink-soft">{note}</span>}
        </caption>
        {children}
      </table>
    </div>
  );
}

export const th = "border-b-2 border-ink px-3 py-2 font-bold whitespace-nowrap align-bottom";
export const td = "border-b border-rule px-3 py-2 align-top";

// Spend against its cap: the figures, a bar, and a word, so colour is never the only signal.
export function CapMeter({ usd, cap }: { usd: string; cap: string | null }) {
  const l = capLevel(usd, cap);
  const fill = { low: "bg-green", medium: "bg-yellow", critical: "bg-red", info: "bg-rule" }[l.tone];
  return (
    <div className="min-w-[9rem]">
      <p className="whitespace-nowrap">
        <span className="figures text-lg">{usdText(usd)}</span>
        {cap !== null && <span className="text-ink-soft"> of {usdText(cap)}</span>}
      </p>
      {l.pct !== null && (
        <div aria-hidden className="mt-1 h-2 w-full border border-ink bg-paper">
          <div className={`h-full ${fill}`} style={{ width: `${Math.min(100, l.pct)}%` }} />
        </div>
      )}
      <p className={`sev sev-${l.tone} mt-1 text-xs font-bold whitespace-nowrap`}>
        {l.word}
        {l.pct !== null ? ` (${l.pct}%)` : ""}
      </p>
    </div>
  );
}

const STATUS_TONE: Record<string, string> = { active: "low", done: "low", suspended: "critical", failed: "critical", refused: "medium", running: "info" };

export function StatusMark({ status }: { status: string }) {
  return <span className={`sev sev-${STATUS_TONE[status] ?? "info"} font-bold whitespace-nowrap`}>{status[0].toUpperCase() + status.slice(1)}</span>;
}

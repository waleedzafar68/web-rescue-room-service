// /account: the signed-in user's group, today's and this month's AI usage, what remains per model,
// and their own recent runs. The user comes only from getUser() (the session); getMyUsage reads
// runs for that id alone, so another user's data cannot appear. proxy.ts redirects a signed-out
// visitor first, but this page checks again: the proxy is not the boundary.

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense, type ReactNode } from "react";
import { getMyUsage, type MyUsage, type RunView as RunRecord } from "@/lib/admin";
import { getUser, isAllowListedAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { MODELS, isModelId } from "@/lib/models";
import { accountBlock, resetText, withRemaining, withReset, type MeModel } from "../_ui/account";
import { AccountNavLive, BlockNotice } from "../_ui/account-nav";
import { usd } from "../_ui/view";

export const metadata: Metadata = { title: "Your account · Web Rescue Room" };

const money = (s: string) => usd(Number(s));
const name = (m: string) => (isModelId(m) ? MODELS[m].displayName : m);
const when = (iso: string) => `${new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const STATUS: Record<RunRecord["status"], string> = { running: "Running", done: "Finished", failed: "Stopped", refused: "Refused" };
const WHY: Record<string, string> = {
  suspended: "the account was suspended",
  ai_disabled: "AI was switched off for the service",
  model_disabled: "a model was not available for your account",
  compare_too_many: "too many models for one comparison",
  audits: "the daily audit limit was reached",
  user_spend: "your daily AI allowance would have been passed",
  user_month: "your monthly AI allowance would have been passed",
  group_spend: "your group's daily AI budget was used up",
  global_spend: "the service's daily AI budget was used up",
  store: "usage limits could not be checked",
  aborted: "the page was closed before it finished",
  unreachable: "the site could not be reached",
  internal: "something went wrong on our side",
  deep_audits: "the daily deep audit limit was reached",
  deep_share: "a deep audit may use at most half of what is left of the daily AI budget",
  deep_active: "another deep audit was already running",
  cancelled: "it was cancelled",
  abandoned: "the server stopped before it finished",
  queue_expired: "it waited too long to start",
};

function Cell({ k, v, sub }: { k: string; v: string; sub?: string }) {
  return (
    <div className="bg-sheet px-3 py-2">
      <dt className="text-sm font-bold text-ink-soft">{k}</dt>
      <dd>
        <span className="figures text-2xl">{v}</span>
        {sub && <span className="block text-sm">{sub}</span>}
      </dd>
    </div>
  );
}

function Panel({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-[4px] border-2 border-ink bg-sheet p-5">
      {children}
    </div>
  );
}

function ModelCard({ m, now }: { m: MeModel; now: Date }) {
  return (
    <li className={`rounded-[4px] border-2 bg-sheet p-4 ${m.enabled ? "border-ink" : "border-dashed border-rule"}`}>
      <h3 className="font-bold">{m.displayName}</h3>
      {!m.enabled ? (
        <p className="mt-1 text-sm">Not available for your group.</p>
      ) : (
        <>
          <p className="mt-1 text-sm">
            {m.refusal ? (
              <>
                <span className="font-bold">Cannot run now: </span>
                {withReset(m.refusal, now)}
              </>
            ) : m.available ? (
              <span className="font-bold">Ready to run.</span>
            ) : (
              <>
                <span className="font-bold">Runs code-only: </span>no AI provider is available for this model right now (none is configured, or its balance is used up), so an audit shows real scores and no AI debate.
              </>
            )}
          </p>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            <dt className="text-ink-soft">One audit holds up to</dt>
            <dd>{money(m.estimateUsd)}</dd>
            <dt className="text-ink-soft">Today</dt>
            <dd>
              {money(m.today.usd)} of {money(m.limits.usdPerUserDay)}, {m.today.audits} of {m.limits.auditsPerUserDay} audits
            </dd>
            <dt className="text-ink-soft">This month</dt>
            <dd>
              {money(m.month.usd)} of {money(m.limits.usdPerUserMonth)}
            </dd>
            <dt className="text-ink-soft">Left today</dt>
            <dd>
              {money(m.remaining.todayUsd)}, {m.remaining.todayAudits} {m.remaining.todayAudits === 1 ? "audit" : "audits"}
            </dd>
          </dl>
        </>
      )}
    </li>
  );
}

function RunItem({ r }: { r: RunRecord }) {
  const cost = r.costUsd !== null ? money(r.costUsd) : r.status === "running" ? `holding up to ${money(r.reservedUsd)}` : "nothing";
  return (
    <li className="border-t border-rule py-3 first:border-t-0">
      <p className="flex flex-wrap items-baseline justify-between gap-x-4">
        <span className="font-bold [overflow-wrap:anywhere]">{host(r.url)}</span>
        <span className="text-sm text-ink-soft">{when(r.startedAt)}</span>
      </p>
      <p className="mt-0.5 text-sm">
        {r.kind === "deep" && r.deepId ? (
          <Link href={`/deep/${r.deepId}`} prefetch={false} className="font-bold">
            Deep audit
          </Link>
        ) : r.kind === "compare" ? (
          "Comparison"
        ) : (
          "Audit"
        )}
        , {r.mode === "live" ? "live" : "code only"}: {r.models.map(name).join(", ") || "no AI"}
      </p>
      <p className="mt-0.5 text-sm">
        <span className="font-bold">{STATUS[r.status]}</span>
        {r.errorCode && `: ${WHY[r.errorCode] ?? r.errorCode.replaceAll("_", " ")}`}. Cost: {cost}.
      </p>
    </li>
  );
}

async function AccountBody() {
  await connection(); // per user, at request time
  const user = await getUser();
  if (!user) redirect("/sign-in?redirect_url=/account");
  const db = getDb();
  let data: MyUsage | null = null;
  if (db)
    try {
      data = await getMyUsage(db, user.id);
    } catch (err) {
      console.error(`[account] ${(err as Error)?.name ?? "error"}`);
    }
  if (!data)
    return (
      <Panel>
        <p className="font-bold">Your usage cannot be shown right now.</p>
        <p className="mt-1">
          {db ? "The service cannot read its usage records at the moment. Try again in a moment." : "This server has no database, so live audits run code-only and comparisons are off."}
        </p>
      </Panel>
    );

  const now = new Date();
  const u = withRemaining(data);
  const block = accountBlock({ admin: false, usage: u, unavailable: null }, now);
  return (
    <div className="space-y-8">
      <p className="text-lg">
        Group: <span className="font-bold">{u.user.groupName}</span>. Account: <span className="font-bold">{u.user.status === "suspended" ? "suspended" : "active"}</span>.
      </p>
      <BlockNotice text={block} />

      <section aria-labelledby="today-h">
        <h2 id="today-h" className="sign text-3xl">
          Today and this month
        </h2>
        <dl className="mt-3 grid grid-cols-1 gap-px border-2 border-ink bg-ink sm:grid-cols-3">
          <Cell k="AI spend today" v={money(u.today.usd)} sub={`of ${money(u.today.limitUsd)}; ${money(u.remaining.todayUsd)} left`} />
          <Cell k="Audits today" v={String(u.today.audits)} sub={`of ${u.today.limitAudits}; ${u.remaining.todayAudits} left`} />
          <Cell k="AI spend this month" v={money(u.month.usd)} sub={`of ${money(u.month.limitUsd)}; ${money(u.remaining.monthUsd)} left`} />
        </dl>
        <ul className="mt-2 space-y-0.5 text-sm text-ink-soft">
          <li>Daily limits: {resetText("audits", now)}</li>
          <li>Monthly limit: {resetText("user_month", now)}</li>
          <li>Days and months are counted in UTC. A run in progress counts at the most it can cost until it finishes.</li>
          <li>
            Deep audits:{" "}
            {u.deep.allowed || isAllowListedAdmin(user) ? (
              <>
                {u.deep.perDay > 0 ? `${u.deep.perDay} a day, ${u.deep.usedToday} used today. ` : `${u.deep.usedToday} used today. `}
                <Link href="/deep" prefetch={false}>
                  Start or open one
                </Link>
                .
              </>
            ) : (
              "Not available for your account."
            )}
          </li>
        </ul>
      </section>

      <section aria-labelledby="models-h">
        <h2 id="models-h" className="sign text-3xl">
          Per model
        </h2>
        <p className="mt-1 text-sm text-ink-soft">What one audit with each model may hold, your use of it and what is left. A comparison counts one audit per configuration.</p>
        <ul className="mt-3 grid gap-3 md:grid-cols-2">
          {u.models.map((m) => (
            <ModelCard key={m.modelId} m={m} now={now} />
          ))}
        </ul>
      </section>

      <section aria-labelledby="runs-h">
        <h2 id="runs-h" className="sign text-3xl">
          Your recent runs
        </h2>
        {data.recentRuns.length === 0 ? (
          <p className="mt-2">No live audits or comparisons yet.</p>
        ) : (
          <ul className="mt-2 rounded-[4px] border-2 border-ink bg-sheet px-4">
            {data.recentRuns.map((r) => (
              <RunItem key={r.id} r={r} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export default function AccountPage() {
  return (
    <div className="mx-auto w-full max-w-[84rem] px-4 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b-2 border-ink py-3">
        <Link href="/" className="sign text-2xl text-red sm:text-3xl">
          Web Rescue Room
        </Link>
        <AccountHeaderNav />
      </header>
      <main className="space-y-6 py-6">
        <h1 className="sign text-[2.6rem] sm:text-6xl">Your account</h1>
        <Suspense fallback={<p role="status">Loading your usage…</p>}>
          <AccountBody />
        </Suspense>
      </main>
    </div>
  );
}

function AccountHeaderNav() {
  return (
    <nav aria-label="Main" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-bold">
      <Link href="/" className="underline">
        Audit one site
      </Link>
      <Link href="/compare" className="underline">
        Compare models
      </Link>
      <AccountNavLive />
    </nav>
  );
}

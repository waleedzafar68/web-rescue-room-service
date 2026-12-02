"use client";

// /deep: start a deep audit (a crawl of the site and an audit of every page, run on the server) with
// its worst-case cost shown before it starts, and the list of the user's own deep audits.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { DEEP_PAGE_CHOICES, type DeepAuditListItem, type DeepErrorBody, type DeepMode, type DeepPageChoice, type DeepStartRequest, type DeepStatus } from "@/lib/deep/contracts";
import { deepEstimate } from "@/lib/deep/estimate";
import { AccountNav, useMe } from "./account-nav";
import { acceptUsd, defaultDeepChoice, estimateLines, modelChoicesForDeep, needsAccept, overAllowance, type DeepChoiceValue } from "./deep-view";
import { usd } from "./view";

const STATUS_WORDS: Record<DeepStatus, string> = {
  queued: "Waiting to start",
  crawling: "Finding pages",
  auditing: "Auditing pages",
  summarising: "Writing the site plan",
  done: "Finished",
  failed: "Stopped",
  cancelled: "Cancelled",
};
const field = "mt-1 h-13 w-full rounded-[4px] border-2 border-ink bg-sheet px-2 text-base";
const when = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function MyAudits({ list }: { list: DeepAuditListItem[] | null }) {
  return (
    <section aria-labelledby="mine-h" className="space-y-3">
      <h2 id="mine-h" className="sign text-3xl">
        Your deep audits
      </h2>
      {list === null ? (
        <p role="status">Loading your deep audits…</p>
      ) : list.length === 0 ? (
        <p>None yet.</p>
      ) : (
        <ul className="rounded-[4px] border-2 border-ink bg-sheet px-4">
          {list.map((a) => (
            <li key={a.id} className="border-t border-rule py-3 first:border-t-0">
              <p className="flex flex-wrap items-baseline justify-between gap-x-4">
                <Link href={`/deep/${a.id}`} prefetch={false} className="font-bold [overflow-wrap:anywhere]">
                  {a.site}
                </Link>
                <span className="text-sm text-ink-soft">{when(a.createdAt)}</span>
              </p>
              <p className="mt-0.5 text-sm">
                {a.mode === "full" ? "Full" : "Standard"}, {a.ai === "live" ? "with AI" : "code checks only"}. <span className="font-bold">{STATUS_WORDS[a.status]}</span>: {a.pagesDone}{" "}
                of {a.pagesTotal} pages audited. Cost: {a.costUsd === null ? "not settled yet" : usd(Number(a.costUsd))}.
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function DeepRoom() {
  const account = useMe();
  const router = useRouter();
  const me = account.me;
  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<DeepMode>("standard");
  const [maxPages, setMaxPages] = useState<DeepPageChoice>(10);
  const [pick, setPick] = useState<DeepChoiceValue | null>(null);
  const [acceptedFor, setAcceptedFor] = useState<string | null>(null);
  const [raised, setRaised] = useState<{ key: string; usd: string } | null>(null); // the server's newer estimate
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<DeepAuditListItem[] | null>(null);

  const signedIn = account.state.status === "signed-in";
  useEffect(() => {
    if (!signedIn) return;
    fetch("/api/deep", { cache: "no-store" })
      .then(async (r) => setList(r.ok ? ((await r.json()) as { audits: DeepAuditListItem[] }).audits : []))
      .catch(() => setList([]));
  }, [signedIn]);

  const deep = me?.usage?.deep;
  const allowed = !!deep?.allowed;
  const choices = modelChoicesForDeep(me, mode);
  const value = pick && choices.some((c) => c.value === pick && !c.disabled) ? pick : defaultDeepChoice(choices);
  const chosen = choices.find((c) => c.value === value) ?? null;
  const est = chosen?.profile ? deepEstimate(chosen.profile, mode, maxPages) : null;
  const key = `${value}:${mode}:${maxPages}`;
  const send = est ? (raised?.key === key ? raised.usd : acceptUsd(est)) : "0.000000";
  const mustAccept = !!est && (needsAccept(mode, est) || raised?.key === key);
  const accepted = acceptedFor === `${key}:${send}`;
  const lines = est ? estimateLines(est) : null;
  const canStart = allowed && !busy && !!chosen && (!mustAccept || accepted);

  async function start() {
    if (!url.trim()) return setError("Type a website address first, such as yourbusiness.com.");
    if (!chosen) return;
    setBusy(true);
    setError(null);
    const body: DeepStartRequest = {
      url: url.trim(),
      mode,
      maxPages,
      ...(chosen.profile ? (chosen.value === "default" ? {} : { profile: chosen.profile }) : { codeOnly: true }),
      acceptUsd: send,
    };
    try {
      const r = await fetch("/api/deep", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => null)) as (DeepErrorBody & { href?: string }) | null;
      if (r.status === 201 && j?.href) return router.push(j.href);
      if (r.status === 409 && j?.error === "estimate_changed" && j.estimateUsd) {
        setRaised({ key, usd: j.estimateUsd });
        setAcceptedFor(null);
        setError(`${j.message} It is now up to ${usd(Number(j.estimateUsd))}: tick the box again to accept it.`);
      } else setError(j?.message ?? "The deep audit could not start. Try again in a moment.");
      account.refresh();
    } catch {
      setError("The connection dropped before the deep audit started. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[84rem] px-4 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b-2 border-ink py-3">
        <Link href="/" className="sign text-2xl text-red sm:text-3xl">
          Web Rescue Room
        </Link>
        <nav aria-label="Main" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-bold">
          <Link href="/" className="underline">
            Audit one page
          </Link>
          <Link href="/compare" className="underline">
            Compare models
          </Link>
          <AccountNav state={account.state} />
        </nav>
      </header>

      <main className="space-y-10 py-6">
        <div className="max-w-[44rem] space-y-3">
          <h1 className="sign text-[2.6rem] sm:text-6xl">Deep audit</h1>
          <p className="text-lg">
            The whole site, not one page: the crawler follows the site&apos;s own links and sitemap, every page goes through the same specialists, and you get one plan for the
            site with every page&apos;s report beside it.
          </p>
          <p className="text-sm text-ink-soft">
            It runs on the server and takes a few minutes to an hour, depending on the pages and the model. It reads only what a visitor&apos;s browser would, honours
            robots.txt, and opens at most one page a second.
          </p>
        </div>

        {account.state.status === "signed-out" && (
          <section role="alert" aria-labelledby="signin-h" className="max-w-[44rem] rounded-[4px] border-2 border-ink bg-sheet p-5">
            <h2 id="signin-h" className="sign text-3xl">
              Sign in to run a deep audit
            </h2>
            <p className="mt-2">A deep audit runs on the server and keeps its report in your account, so it needs an account.</p>
            <Link href="/sign-in?redirect_url=/deep" prefetch={false} className="btn btn-ink mt-4">
              Sign in
            </Link>
          </section>
        )}
        {me && !allowed && (
          <p role="status" className="max-w-[44rem] rounded-[4px] border-2 border-l-8 border-ink border-l-red bg-sheet px-4 py-3">
            Deep audits are available to trusted accounts. Ask the site owner to move your account.
          </p>
        )}
        {deep?.activeId && (
          <p role="status" className="max-w-[44rem] rounded-[4px] border-2 border-ink bg-sheet px-4 py-3">
            You have a deep audit running.{" "}
            <Link href={`/deep/${deep.activeId}`} prefetch={false} className="font-bold">
              Open it
            </Link>
            . A new one can start when it has finished.
          </p>
        )}

        <form
          className="max-w-[44rem]"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <fieldset disabled={!allowed || busy} className="space-y-5 disabled:opacity-60">
            <legend className="sr-only">Start a deep audit</legend>
            <div>
              <label htmlFor="deep-site" className="block font-bold">
                Website address
              </label>
              <input
                id="deep-site"
                name="site"
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="yourbusiness.com"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className="mt-1 h-13 w-full rounded-[4px] border-2 border-ink bg-sheet px-3 text-lg placeholder:text-ink-soft"
              />
            </div>

            <fieldset>
              <legend className="font-bold">Depth</legend>
              <div className="mt-1 space-y-2">
                {(
                  [
                    ["standard", "Standard: code checks on every page, AI on up to 8 key pages"],
                    ["full", "Full: AI reads every page"],
                  ] as const
                ).map(([m, text]) => (
                  <label key={m} className="flex items-start gap-2">
                    <input type="radio" name="mode" value={m} checked={mode === m} onChange={() => setMode(m)} className="mt-1.5 size-4 accent-ink" />
                    <span>{text}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
              <div>
                <label htmlFor="deep-pages" className="block font-bold">
                  Pages
                </label>
                <select id="deep-pages" value={maxPages} onChange={(e) => setMaxPages(Number(e.target.value) as DeepPageChoice)} className={field}>
                  {DEEP_PAGE_CHOICES.map((n) => (
                    <option key={n} value={n}>
                      Up to {n}
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-w-0">
                <label htmlFor="deep-model" className="block font-bold">
                  AI model
                </label>
                <select id="deep-model" value={value ?? ""} onChange={(e) => setPick(e.target.value as DeepChoiceValue)} className={field}>
                  {choices.map((c) => (
                    <option key={c.value} value={c.value} disabled={c.disabled}>
                      {c.label}
                      {c.disabled ? ": not available now" : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div aria-live="polite" className="rounded-[4px] border-2 border-ink bg-sheet px-4 py-3">
              {lines ? (
                <>
                  <p className="font-bold">{raised?.key === key ? `Up to ${usd(Number(send))}. This is reserved before the audit starts; you are charged what it really costs.` : lines[0]}</p>
                  <p className="mt-1 text-sm">{lines[1]}</p>
                  {overAllowance(me, est) && (
                    <p className="mt-2 font-bold text-red">This is more than is left of your AI allowance, so it will be refused. Choose fewer pages, a cheaper model, or code checks only.</p>
                  )}
                </>
              ) : chosen ? (
                <p className="font-bold">Code checks only: nothing is spent. Scores and findings come from code, and the plan is ordered by code rules.</p>
              ) : (
                <p className="font-bold">No AI model is available for you right now. A Full deep audit needs one; a Standard deep audit can run with code checks only.</p>
              )}
            </div>

            {mustAccept && (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAcceptedFor(e.target.checked ? `${key}:${send}` : null)}
                  className="mt-1.5 size-4 accent-ink"
                />
                <span>I accept a cost of up to {usd(Number(send))}</span>
              </label>
            )}

            <button type="submit" className="btn btn-ink" disabled={!canStart}>
              {busy ? "Starting…" : "Start the deep audit"}
            </button>
          </fieldset>
          {error && (
            <p role="alert" className="mt-3 font-bold text-red">
              {error}
            </p>
          )}
        </form>

        {signedIn && <MyAudits list={list} />}
        {deep && allowed && (
          <p className="text-sm text-ink-soft">
            {deep.perDay > 0 ? `${deep.perDay} deep ${deep.perDay === 1 ? "audit" : "audits"} a day; ${deep.usedToday} used today.` : "Admins on the allow-list are not limited by the daily count."}
          </p>
        )}
      </main>
    </div>
  );
}

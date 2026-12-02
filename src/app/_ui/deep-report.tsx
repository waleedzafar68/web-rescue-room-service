"use client";

// One deep audit: its progress while the job runs (polled, so a reload picks up where it is), then the
// site report: summary, site plan, site-wide issues, and one section per page in the single-page
// triage look, loaded when opened. Everything from the audited site (addresses, titles, quotes,
// finding text) is React text; audited addresses are never links. Only one page section is open at
// a time, because the board and the plan tag use fixed element ids.

import { useEffect, useMemo, useRef, useState } from "react";
import { ROOM_TITLES, SEVERITIES, type Severity } from "@/lib/contracts";
import { ACTIVE_DEEP_STATUSES, isShotUri, shotCaption, SKIP_LABELS, type DeepAuditView, type DeepMode, type DeepPageDetail, type DeepPageSummary, type SiteIssue } from "@/lib/deep/contracts";
import { MODELS, modelsOf } from "@/lib/models";
import { Quote, Sev } from "./bits";
import { Board } from "./board";
import { pageRowLabel, pagesLine, pathOf, progressShare, statusLine } from "./deep-view";
import { PlanTag } from "./plan-tag";
import { deriveView, SEVERITY_NAMES, usd } from "./view";

const POLL_MS = 5_000;
const ISSUE_PAGES_SHOWN = 10;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const money = (s: string) => usd(Number(s));
const cell = "border-b border-rule px-3 py-2 align-top";
const head = "border-b-2 border-ink px-3 py-2 text-left font-bold whitespace-nowrap align-bottom";

// A link to a page's section in this report (never to the audited address itself).
function PageLink({ idx, url, onOpen }: { idx: number; url: string; onOpen: (idx: number) => void }) {
  return (
    <a
      href={`#page-${idx}`}
      className="font-bold [overflow-wrap:anywhere]"
      onClick={(e) => {
        e.preventDefault();
        onOpen(idx);
      }}
    >
      {pathOf(url)}
    </a>
  );
}

function Header({ v, pdfHref }: { v: DeepAuditView; pdfHref: string }) {
  const r = v.report;
  const ai = v.ai === "live" && v.profile ? `AI: ${modelsOf(v.profile).map((m) => MODELS[m].displayName).join(" and ")}` : "Code checks only";
  const facts = [v.mode === "full" ? "Full deep audit" : "Standard deep audit", ai, r ? `${r.counts.audited} ${r.counts.audited === 1 ? "page" : "pages"} audited` : `Up to ${v.maxPages} pages`, day(v.createdAt)];
  return (
    <div className="space-y-2">
      <h1 className="sign text-4xl [overflow-wrap:anywhere] sm:text-6xl">Deep audit of {v.site}</h1>
      <p>{facts.join(". ")}.</p>
      <p className="text-sm [overflow-wrap:anywhere] text-ink-soft">Started from {v.url}</p>
      <p className="font-bold">
        {v.ai === "code-only"
          ? "Cost: nothing. Code checks only use no AI."
          : v.costUsd !== null
            ? `Cost: ${money(v.costUsd)} of ${money(v.estimateUsd)} reserved.`
            : `Holding up to ${money(v.estimateUsd)} until it finishes.`}
      </p>
      {r && (
        <p>
          <a href={pdfHref} className="btn btn-plain" download>
            Download the PDF
          </a>
        </p>
      )}
      {r?.partial && (
        <p role="note" className="rounded-[4px] border-2 border-l-8 border-ink border-l-yellow bg-sheet px-4 py-3">
          {r.partial}
        </p>
      )}
      {v.notice && v.notice !== r?.partial && (
        <p role="note" className="rounded-[4px] border-2 border-dashed border-ink bg-sheet px-4 py-3">
          {v.notice}
        </p>
      )}
    </div>
  );
}

function Progress({ v, base, onChange }: { v: DeepAuditView; base: string | null; onChange: (v: DeepAuditView) => void }) {
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const pct = Math.round(progressShare(v) * 100);
  async function cancel() {
    if (!base) return;
    setSending(true);
    setProblem(null);
    try {
      const r = await fetch(`${base}/cancel`, { method: "POST" });
      if (!r.ok) setProblem(((await r.json().catch(() => null)) as { message?: string } | null)?.message ?? "The deep audit could not be cancelled. Try again.");
      const now = await fetch(base, { cache: "no-store" });
      if (now.ok) onChange((await now.json()) as DeepAuditView);
      setConfirm(false);
    } catch {
      setProblem("The connection dropped. Try again.");
    } finally {
      setSending(false);
    }
  }
  return (
    <section aria-label="Progress" className="space-y-3 rounded-[4px] border-2 border-ink bg-sheet p-4">
      <p role="status" aria-live="polite" className="text-lg font-bold">
        {statusLine(v)}
      </p>
      <div role="progressbar" aria-label="Deep audit progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="h-3 w-full border-2 border-ink bg-paper">
        <div className="h-full bg-ink" style={{ width: `${pct}%` }} />
      </div>
      {v.status === "auditing" && v.progress.current.length > 0 && (
        <p className="text-sm [overflow-wrap:anywhere]">Now auditing: {v.progress.current.map(pathOf).join(", ")}</p>
      )}
      <p className="text-sm text-ink-soft">You can close this page. The audit keeps running on the server, and this page picks up where it is when you come back.</p>
      {v.canCancel && base && !confirm && (
        <button type="button" className="btn btn-plain" onClick={() => setConfirm(true)}>
          Cancel this deep audit
        </button>
      )}
      {confirm && (
        <div role="group" aria-labelledby="cancel-q" className="space-y-2">
          <p id="cancel-q" className="font-bold">
            Cancel this deep audit? Pages already audited stay in the report.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-ink" disabled={sending} onClick={cancel}>
              Yes, cancel it
            </button>
            <button type="button" className="btn btn-plain" disabled={sending} onClick={() => setConfirm(false)}>
              Keep it running
            </button>
          </div>
        </div>
      )}
      {problem && (
        <p role="alert" className="font-bold text-red">
          {problem}
        </p>
      )}
    </section>
  );
}

function Tile({ k, n }: { k: string; n: number }) {
  return (
    <div className="bg-sheet px-3 py-2">
      <dt className="text-sm font-bold text-ink-soft">{k}</dt>
      <dd className="figures text-3xl">{n}</dd>
    </div>
  );
}

function Summary({ v, onOpen }: { v: DeepAuditView; onOpen: (idx: number) => void }) {
  const r = v.report!;
  return (
    <section aria-labelledby="summary-h" className="space-y-5">
      <h2 id="summary-h" className="sign text-4xl">
        Site summary
      </h2>
      <dl className="grid grid-cols-2 gap-px border-2 border-ink bg-ink sm:grid-cols-4">
        <Tile k="Pages audited" n={r.counts.audited} />
        <Tile k="Failed" n={r.counts.failed} />
        <Tile k="Left out" n={r.counts.skipped} />
        <Tile k="Not visited: page limit" n={r.counts.notCrawled} />
      </dl>

      <div role="region" aria-labelledby="rooms-cap" tabIndex={0} className="max-w-full overflow-x-auto border-2 border-ink bg-sheet">
        <table className="w-full min-w-[36rem] text-left text-sm">
          <caption id="rooms-cap" className="border-b-2 border-ink bg-board px-3 py-2 text-left font-bold">
            Each room across the site: the average of its page scores, out of 100
          </caption>
          <thead>
            <tr>
              <th scope="col" className={head}>
                Room
              </th>
              <th scope="col" className={head}>
                Average
              </th>
              <th scope="col" className={head}>
                Pages measured
              </th>
              <th scope="col" className={head}>
                Lowest pages
              </th>
            </tr>
          </thead>
          <tbody>
            {r.rooms.map((x) => (
              <tr key={x.room}>
                <th scope="row" className={`${cell} font-bold whitespace-nowrap`}>
                  {ROOM_TITLES[x.room]}
                </th>
                <td className={cell}>
                  <span className="figures text-xl">{x.average === null ? "Not measured" : x.average}</span>
                  {x.label && <span className="block text-xs text-ink-soft">{x.label}</span>}
                </td>
                <td className={cell}>
                  {x.measuredPages}
                  {x.otherPages > 0 && <span className="block text-xs text-ink-soft">{x.otherPages} scored another way</span>}
                </td>
                <td className={cell}>
                  <ul>
                    {x.worst.map((w) => (
                      <li key={w.idx}>
                        <PageLink idx={w.idx} url={w.url} onOpen={onOpen} /> {w.score}
                      </li>
                    ))}
                  </ul>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {r.worstPages.length > 0 && (
        <div>
          <h3 className="text-xl font-bold">The pages in the worst health</h3>
          <ol className="mt-2 list-decimal space-y-1 pl-6">
            {r.worstPages.map((w) => (
              <li key={w.idx}>
                <PageLink idx={w.idx} url={w.url} onOpen={onOpen} />: health {w.health} of 100
                {w.topIssue && <span className="block text-sm text-ink-soft">Worst issue: {w.topIssue}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}

      <div>
        <h3 className="text-xl font-bold">What was checked</h3>
        <ul className="mt-2 list-disc space-y-1 pl-6">
          {r.coverage.map((c, i) => (
            <li key={i}>{c}</li>
          ))}
        </ul>
      </div>

      {r.skipped.length > 0 && (
        <div>
          <h3 className="text-xl font-bold">Left out</h3>
          <div className="mt-2 space-y-1">
            {r.skipped.map((s) => (
              <details key={s.reason}>
                <summary>
                  <span className="disclose" />
                  <span className="font-bold">{s.count}</span> left out: {SKIP_LABELS[s.reason]}
                </summary>
                <ul className="mt-1 space-y-0.5 pl-[1.1em] text-sm">
                  {s.examples.map((e, i) => (
                    <li key={i} className="[overflow-wrap:anywhere]">
                      {e.url}
                      {e.status ? ` (HTTP ${e.status})` : ""}
                      {e.detail ? `: ${e.detail}` : ""}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function IssueCard({ issue, v, onOpen }: { issue: SiteIssue; v: DeepAuditView; onOpen: (idx: number) => void }) {
  const [all, setAll] = useState(false);
  const url = (idx: number) => v.pages.find((p) => p.idx === idx)?.url ?? `page ${idx + 1}`;
  const shown = all ? issue.pages : issue.pages.slice(0, ISSUE_PAGES_SHOWN);
  return (
    <article className="border-t border-rule py-4 first:border-t-0">
      <Sev s={issue.severity} />
      <h4 className="mt-1 text-lg leading-snug font-bold">{issue.title}</h4>
      <p className="text-sm font-bold">
        {pagesLine(issue, v.report!.counts.audited)}.{issue.sitewide && " Probably in a shared template: fix it once."}
      </p>
      <p className="mt-1">{issue.recommendation}</p>
      <p className="mt-1 text-sm text-ink-soft">Raised by {issue.rooms.map((r) => ROOM_TITLES[r]).join(" and ")}</p>
      {issue.evidence.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {issue.evidence.map((e) => (
            <div key={e.idx}>
              <p className="text-xs text-ink-soft [overflow-wrap:anywhere]">On {pathOf(url(e.idx))}:</p>
              <Quote>{e.quote}</Quote>
            </div>
          ))}
        </div>
      )}
      <p className="mt-2 text-sm font-bold">Pages</p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {shown.map((p) => (
          <li key={p.idx}>
            <PageLink idx={p.idx} url={url(p.idx)} onOpen={onOpen} />
          </li>
        ))}
      </ul>
      {issue.pages.length > ISSUE_PAGES_SHOWN && (
        <button type="button" className="mt-1 text-sm font-bold underline underline-offset-3" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${issue.pages.length}`}
        </button>
      )}
    </article>
  );
}

function SiteIssues({ v, onOpen }: { v: DeepAuditView; onOpen: (idx: number) => void }) {
  const r = v.report!;
  const groups = SEVERITIES.map((s) => [s, r.issues.filter((i) => i.severity === s)] as [Severity, SiteIssue[]]).filter(([, l]) => l.length);
  return (
    <section aria-labelledby="issues-h" className="space-y-4 [overflow-wrap:anywhere]">
      <h2 id="issues-h" className="sign text-4xl">
        Site-wide issues
      </h2>
      <p className="text-ink-soft">One entry per problem, with every page it was found on. Fix one marked as a shared template once, and it is fixed everywhere.</p>
      {groups.length === 0 && <p>No issues were found.</p>}
      {groups.map(([s, list]) => (
        <div key={s} className="rounded-[4px] border-2 border-ink bg-sheet px-4">
          <h3 className="sign pt-3 text-2xl">
            {SEVERITY_NAMES[s]} ({list.length})
          </h3>
          {list.map((i) => (
            <IssueCard key={i.id} issue={i} v={v} onOpen={onOpen} />
          ))}
        </div>
      ))}
      {r.notes.length > 0 && (
        <details className="rounded-[4px] border-2 border-ink bg-sheet px-4 py-3">
          <summary className="font-bold">
            <span className="disclose" />
            Notes ({r.notes.length}): advice that is not scored
          </summary>
          {r.notes.map((i) => (
            <IssueCard key={i.id} issue={i} v={v} onOpen={onOpen} />
          ))}
        </details>
      )}
      {r.strengths.length > 0 && (
        <details className="rounded-[4px] border-2 border-ink bg-sheet px-4 py-3">
          <summary className="font-bold">
            <span className="disclose" />
            What&apos;s working ({r.strengths.length})
          </summary>
          <ul className="mt-2 list-disc space-y-1 pl-6">
            {r.strengths.map((s, i) => (
              <li key={i}>
                {s.title} <span className="text-sm text-ink-soft">(on {s.pageCount} pages)</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// The page's first screen, or why there is none; drawn once the page's detail has loaded.
function PageShotFigure({ s, mode, detail }: { s: DeepPageSummary; mode: DeepMode; detail: DeepPageDetail }) {
  const shot = detail.screenshot && isShotUri(detail.screenshot.uri) ? detail.screenshot : null;
  const caption = shotCaption(mode, s, shot);
  if (!shot) return <p className="text-sm text-ink-soft sm:max-w-56">{caption}</p>;
  return (
    <figure className="w-full max-w-56 shrink-0 sm:w-56">
      {/* eslint-disable-next-line @next/next/no-img-element -- our own inline JPEG data URI, nothing for next/image to optimise */}
      <img src={shot.uri} alt={`First screen of ${pathOf(s.url)} on a phone, from Google's PageSpeed test`} className="block h-auto w-full border-2 border-ink" />
      <figcaption className="mt-1 text-sm text-ink-soft">{caption}</figcaption>
    </figure>
  );
}

function PageSection({ s, mode, href, cache }: { s: DeepPageSummary; mode: DeepMode; href: string; cache: Map<number, DeepPageDetail> }) {
  const [detail, setDetail] = useState<DeepPageDetail | null>(cache.get(s.idx) ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    headRef.current?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    headRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (cache.has(s.idx)) return;
    let gone = false;
    fetch(href, { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const d = (await r.json()) as DeepPageDetail;
        cache.set(s.idx, d);
        if (!gone) setDetail(d);
      })
      .catch(() => !gone && setProblem("This page's report could not be loaded. Close it and open it again."));
    return () => {
      gone = true;
    };
  }, [href, s.idx, cache]);
  const run = useMemo(() => (detail ? deriveView(detail.events) : null), [detail]);
  const known = useMemo(() => new Set(run?.rooms.flatMap((r) => r.result?.findings.map((f) => f.id) ?? []) ?? []), [run]);
  const scores = Object.entries(s.scores ?? {}) as [keyof typeof ROOM_TITLES, { score: number; outOf: number; label: string }][];
  return (
    <section id={`page-${s.idx}`} aria-labelledby="page-h" className="scroll-mt-4 space-y-5 border-t-2 border-ink pt-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-ink-soft">{s.isKey ? "Key page" : "Page"}</p>
          <h3 id="page-h" ref={headRef} tabIndex={-1} className="sign text-3xl [overflow-wrap:anywhere] sm:text-4xl">
            {pathOf(s.url)}
          </h3>
          <p className="mt-1 text-sm [overflow-wrap:anywhere]">{s.url}</p>
          {s.title && <p className="mt-1">{s.title}</p>}
          <p className="mt-1 text-sm">
            Health {s.health === null ? "not measured" : `${s.health} of 100`}. {s.ai === "live" ? "AI and code checks" : "Code checks only"}. Google&apos;s lab test{" "}
            {s.psi ? "ran" : "did not run"}.
          </p>
          {s.error && <p className="mt-1 font-bold">{s.error}</p>}
          {/* Scores sit beside the screenshot on wide screens, so the picture leaves no empty column. */}
          {scores.length > 0 && (
            <dl className="mt-4 grid grid-cols-2 gap-px border-2 border-ink bg-ink sm:grid-cols-3">
              {scores.map(([room, x]) => (
                <div key={room} className="bg-sheet px-3 py-2" title={x.label}>
                  <dt className="text-sm font-bold text-ink-soft">{ROOM_TITLES[room]}</dt>
                  <dd>
                    <span className="figures text-2xl">{x.score}</span> <span className="text-sm">of {x.outOf}</span>
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        {s.status === "done" && detail && <PageShotFigure s={s} mode={mode} detail={detail} />}
      </div>
      {problem && (
        <p role="alert" className="font-bold">
          {problem}
        </p>
      )}
      {!run && !problem && <p role="status">Loading this page&apos;s report…</p>}
      {run && (
        <div className="grid gap-10 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:items-start xl:grid-cols-[minmax(0,30rem)_minmax(0,1fr)]">
          <div>
            {run.plan ? (
              <PlanTag plan={run.plan} host={pathOf(s.url)} progress="" knownFindings={known} headingId="page-plan-h" />
            ) : (
              <p className="font-bold">{run.fatal?.message ?? "This page's audit did not reach a plan."}</p>
            )}
          </div>
          <div className="min-w-0">
            <Board v={run} />
          </div>
        </div>
      )}
    </section>
  );
}

function Pages({ v, open, onOpen, pagesBase, cache }: { v: DeepAuditView; open: number | null; onOpen: (idx: number | null) => void; pagesBase: string; cache: Map<number, DeepPageDetail> }) {
  const shown = v.pages.find((p) => p.idx === open);
  const opens = (p: DeepPageSummary) => p.status === "done" || p.status === "failed";
  return (
    <section aria-labelledby="pages-h" className="space-y-4">
      <h2 id="pages-h" className="sign text-4xl">
        Pages
      </h2>
      {v.pages.length === 0 ? (
        <p>The page list appears here once the crawl has found the site&apos;s pages.</p>
      ) : (
        <div role="region" aria-labelledby="pages-cap" tabIndex={0} className="max-w-full overflow-x-auto border-2 border-ink bg-sheet">
          <table className="w-full min-w-[46rem] text-left text-sm">
            <caption id="pages-cap" className="border-b-2 border-ink bg-board px-3 py-2 text-left font-bold">
              {v.pages.length} pages. Open an audited page for its own plan and evidence.
            </caption>
            <thead>
              <tr>
                <th scope="col" className={head}>
                  Address
                </th>
                <th scope="col" className={head}>
                  Health
                </th>
                <th scope="col" className={head}>
                  Critical
                </th>
                <th scope="col" className={head}>
                  High
                </th>
                <th scope="col" className={head}>
                  Medium
                </th>
                <th scope="col" className={head}>
                  Low
                </th>
                <th scope="col" className={head}>
                  Checks
                </th>
                <th scope="col" className={head}>
                  Google test
                </th>
                <th scope="col" className={head}>
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {v.pages.map((p) => (
                <tr key={p.idx} className={p.idx === open ? "bg-board" : undefined}>
                  <th scope="row" className={`${cell} max-w-[22rem] font-normal`}>
                    {opens(p) ? (
                      <button
                        type="button"
                        className="text-left font-bold underline underline-offset-3 [overflow-wrap:anywhere]"
                        aria-expanded={p.idx === open}
                        aria-controls={p.idx === open ? `page-${p.idx}` : undefined}
                        onClick={() => onOpen(p.idx === open ? null : p.idx)}
                      >
                        {pathOf(p.url)}
                      </button>
                    ) : (
                      <span className="[overflow-wrap:anywhere]">{pathOf(p.url)}</span>
                    )}
                    {p.isKey && <span className="ml-2 inline-block border border-ink px-1 text-xs font-bold">Key page</span>}
                  </th>
                  <td className={`${cell} figures text-lg`}>{p.health ?? ""}</td>
                  <td className={cell}>{p.issues?.critical ?? ""}</td>
                  <td className={cell}>{p.issues?.high ?? ""}</td>
                  <td className={cell}>{p.issues?.medium ?? ""}</td>
                  <td className={cell}>{p.issues?.low ?? ""}</td>
                  <td className={`${cell} whitespace-nowrap`}>{p.ai === null ? "" : p.ai === "live" ? "AI" : "Code only"}</td>
                  <td className={cell}>{p.status === "done" ? (p.psi ? "Yes" : "No") : ""}</td>
                  <td className={cell}>
                    {pageRowLabel(p)}
                    {p.error && <span className="block text-xs text-ink-soft">{p.error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shown && (
        <>
          <PageSection key={shown.idx} s={shown} mode={v.mode} href={`${pagesBase}/${shown.idx}`} cache={cache} />
          <button type="button" className="btn btn-plain" onClick={() => onOpen(null)}>
            Close this page
          </button>
        </>
      )}
    </section>
  );
}

export function DeepReport({ initial, base, pagesBase, pdfHref }: { initial: DeepAuditView; base: string | null; pagesBase?: string; pdfHref: string }) {
  const [v, setV] = useState(initial);
  const [open, setOpen] = useState<number | null>(null);
  const [cache] = useState(() => new Map<number, DeepPageDetail>()); // each page's detail, fetched once
  const active = ACTIVE_DEEP_STATUSES.includes(v.status);

  // Poll while the job runs; a final status stops it. With base null (the admin view) it never polls.
  useEffect(() => {
    if (!base || !active) return;
    let gone = false;
    const id = setInterval(() => {
      fetch(base, { cache: "no-store" })
        .then(async (r) => (r.ok && !gone ? setV((await r.json()) as DeepAuditView) : undefined))
        .catch(() => undefined); // a missed poll is retried by the next one
    }, POLL_MS);
    return () => {
      gone = true;
      clearInterval(id);
    };
  }, [base, active]);

  const r = v.report;
  const issueOf = useMemo(() => new Map((r?.issues ?? []).map((i) => [i.id, i])), [r]);
  const note = (id: string) => {
    const i = issueOf.get(id);
    return i ? `${pagesLine(i, r!.counts.audited)}${i.sitewide ? ", probably a shared template" : ""}` : null;
  };

  return (
    <div className="space-y-10">
      <Header v={v} pdfHref={pdfHref} />
      {active && <Progress v={v} base={base} onChange={setV} />}
      {v.status === "failed" && (
        <section role="alert" className="rounded-[4px] border-2 border-ink bg-sheet p-5">
          <h2 className="sign text-3xl">This deep audit stopped</h2>
          <p className="mt-2 text-lg">{v.error?.message ?? "This deep audit could not finish."}</p>
        </section>
      )}
      {v.status === "cancelled" && !r && <p role="status">This deep audit was cancelled before any page was audited.</p>}
      {r && (
        <>
          <Summary v={v} onOpen={setOpen} />
          <div className="max-w-[40rem] [overflow-wrap:anywhere]">
            <PlanTag plan={r.plan} host={r.site} progress="" knownFindings={new Set()} headingId="site-plan-h" itemNote={note} />
          </div>
          <SiteIssues v={v} onOpen={setOpen} />
        </>
      )}
      <Pages v={v} open={open} onOpen={setOpen} pagesBase={pagesBase ?? `${base}/pages`} cache={cache} />
    </div>
  );
}

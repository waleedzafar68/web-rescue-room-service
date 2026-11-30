"use client";

// The ward board: one row per specialist, filling in as each reports. Each row opens to its
// findings, quoted evidence and the working behind its score, plus a room-specific view.

import { useState } from "react";
import { ROOM_TITLES, type Fact, type Finding, type RoomResult } from "@/lib/contracts";
import { FindingItem, Notes, Quote, Working } from "./bits";
import { bySeverity, isAuditRoom, markRuns, ROOM_BLURBS, scoreParts, scoreShare, SITE_TYPE_NAMES, type RoomStatus, type RoomView, type RunView } from "./view";

const STATUS_WORDS: Record<RoomStatus, string> = {
  waiting: "Waiting",
  examining: "Examining",
  done: "Reported",
  "no-opinion": "No opinion",
  "timed-out": "Timed out",
};

export function StatusMark({ status }: { status: RoomStatus }) {
  const fill = status === "done" ? "bg-ink" : status === "examining" ? "bg-yellow" : "bg-sheet";
  return (
    <span className="inline-flex items-center gap-1.5 text-sm font-bold whitespace-nowrap">
      <span className={`inline-block size-3 border-2 border-ink ${fill}`} aria-hidden="true" />
      {STATUS_WORDS[status]}
    </span>
  );
}

function val<T>(facts: Map<string, Fact>, id: string, fallback: T): T {
  const f = facts.get(id);
  return f && f.value !== null && f.value !== undefined ? (f.value as T) : fallback;
}

function Score({ r }: { r: RoomResult }) {
  if (r.room === "scout") return null;
  const parts = scoreParts(r);
  const share = scoreShare(r);
  if (!parts) return <p className="text-right text-sm font-bold text-ink-soft">Not measured</p>;
  const bar = share === null ? "" : share < 0.5 ? "bg-red" : share < 0.9 ? "bg-yellow" : "bg-green";
  return (
    <div className="stamp text-right" aria-label={`${r.scoreLabel}: ${parts.big} ${parts.small}`}>
      <p className="whitespace-nowrap">
        <span className="figures text-4xl">{parts.big}</span>
        <span className="ml-1 text-sm font-bold text-ink-soft">{parts.small}</span>
      </p>
      {share !== null && (
        <div className="mt-1 ml-auto h-1.5 w-20 bg-board" aria-hidden="true">
          <div className={`h-full ${bar}`} style={{ width: `${Math.max(4, share * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

function topLine(room: RoomView): string {
  const r = room.result;
  if (!r) return room.status === "examining" ? "Examining the page…" : "Waiting to start.";
  if (r.room === "scout" && r.siteType) return `This looks like: ${SITE_TYPE_NAMES[r.siteType.type]}`;
  if (r.degraded && (r.degraded.reason === "error" || r.degraded.reason === "timeout")) return r.degraded.detail;
  const issues = r.findings.filter((f) => f.kind === "issue" && f.status === "measured").sort(bySeverity);
  if (issues[0]) return issues[0].title;
  if (r.score === null && r.degraded) return r.degraded.detail;
  return "Nothing to fix here.";
}

// ---------------------------------------------------------------------------------------------
// Room-specific views
// ---------------------------------------------------------------------------------------------

function ScoutView({ r }: { r: RoomResult }) {
  const g = r.siteType;
  if (!g) return null;
  return (
    <div className="rounded-[4px] bg-board p-4">
      <p className="text-sm font-bold">This looks like</p>
      <p className="sign mt-1 text-3xl">
        {SITE_TYPE_NAMES[g.type]}
        {g.subtype ? ` (${g.subtype.replace("-", " and ")})` : ""}
      </p>
      <p className="mt-1 text-sm">Confidence: {g.confidence}</p>
      {g.signals.length > 0 && (
        <>
          <p className="mt-2 text-sm font-bold">What decided it</p>
          <ul className="list-disc pl-5">
            {g.signals.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </>
      )}
      {g.runnerUp && g.runnerUp !== g.type && <p className="mt-2 text-sm">Close second: {SITE_TYPE_NAMES[g.runnerUp]}.</p>}
    </div>
  );
}

const CHECK_NAMES: Record<string, string> = { A: "Chatbot text", A2: "Template text", A4: "Markdown left in", B: "Stock phrase" };

function TextSlopView({ r, facts }: { r: RoomResult; facts: Map<string, Fact> }) {
  const sample = val<string[]>(facts, "tslop.sample_paragraphs", []);
  const highlights = val<{ check: string; label: string; phrase: string; quote: string }[]>(facts, "tslop.highlights", []);
  const swap = r.findings.find((f) => f.id.startsWith("text-slop.swap_test"));
  const swapLine = r.working?.lines.find((l) => l.check.startsWith("Swap test"));
  // The swap line says which test ran: the room can use the AI elsewhere and still keep code's count.
  const aiSwap = !!swapLine?.check.includes("would fit any");
  // With the AI swap test the flagged paragraphs are the finding's quotes; without it, code's list.
  const generic = new Set<number>(
    aiSwap && swap?.evidence
      ? sample.flatMap((p, i) => (swap.evidence!.some((q) => p.includes(q.slice(0, 60))) ? [i] : []))
      : val<number[]>(facts, "tslop.paragraphs_without_specifics", []),
  );
  const phrases = highlights.map((h) => h.phrase);
  const elsewhere = highlights.filter((h) => !sample.some((p) => p.includes(h.quote)));
  const tagged = val<unknown[]>(facts, "tslop.chatbot_link_tags", []);
  return (
    <div className="space-y-4">
      {swapLine && (
        <p className="text-lg leading-snug">
          <span className="font-bold">Swap test: </span>
          {swap ? swap.title : swapLine.check.replace(/^Swap test \(D\):\s*|\s*\(D\)$/g, "")}.
          <span className="block text-sm text-ink-soft">Would this paragraph fit any business of the same kind? Paragraphs with no names, places, prices or numbers usually would.</span>
        </p>
      )}
      {sample.length > 0 && (
        <div>
          <p className="text-sm font-bold">Paragraphs from the page, with flagged phrases marked</p>
          <ol className="mt-2 space-y-2">
            {sample.map((p, i) => (
              <li key={i} className={`border-l-4 bg-sheet px-3 py-2 ${generic.has(i) ? "border-red" : "border-rule"}`}>
                {generic.has(i) && <p className="text-sm font-bold">{aiSwap ? "Could fit any business like this one" : "Names no number, price, place or name"}</p>}
                <p>
                  {markRuns(p, phrases).map((run, k) =>
                    run.mark ? (
                      <mark key={k} className="flag">
                        {run.text}
                      </mark>
                    ) : (
                      <span key={k}>{run.text}</span>
                    ),
                  )}
                </p>
              </li>
            ))}
          </ol>
        </div>
      )}
      {elsewhere.length > 0 && (
        <div>
          <p className="text-sm font-bold">Also flagged on the page</p>
          <ul className="mt-2 space-y-2">
            {elsewhere.slice(0, 12).map((h, i) => (
              <li key={i} className="bg-sheet px-3 py-2">
                <p className="text-sm font-bold">
                  {CHECK_NAMES[h.check] ?? "Flagged"}: {h.label}
                </p>
                <p className="break-words">
                  {markRuns(h.quote, [h.phrase]).map((run, k) =>
                    run.mark ? (
                      <mark key={k} className="flag">
                        {run.text}
                      </mark>
                    ) : (
                      <span key={k}>{run.text}</span>
                    ),
                  )}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
      {tagged.length > 0 && <p className="text-sm">{tagged.length} links carry a chatbot&apos;s tracking tag, which usually means they were copied from a chatbot answer.</p>}
      {!sample.length && !highlights.length && <p className="text-ink-soft">Not enough body text in the server HTML to show a highlighter view.</p>}
    </div>
  );
}

function Squares({ n, cls, label }: { n: number; cls: string; label: string }) {
  return (
    <span className="inline-flex flex-wrap gap-1 align-middle" role="img" aria-label={label}>
      {Array.from({ length: Math.max(n, 0) }, (_, i) => (
        <span key={i} className={`inline-block size-4 border-2 border-ink ${cls}`} />
      ))}
      {n === 0 && <span className="text-sm text-ink-soft">none</span>}
    </span>
  );
}

function DesignSlopView({ facts }: { facts: Map<string, Fact> }) {
  const ai = val<string | null>(facts, "dslop.ai_builder", null);
  const site = val<string | null>(facts, "dslop.site_builder", null);
  const defaults = val<string[]>(facts, "dslop.builder_defaults", []);
  const coverage = facts.get("dslop.coverage");
  const core = val<string[]>(facts, "dslop.kit_core_signals", []);
  const support = val<string[]>(facts, "dslop.kit_supporting_signals", []);
  const brand = val<string[]>(facts, "dslop.brand_signals", []);
  const palette = val<string[]>(facts, "dslop.screenshot_palette", []);
  const look = val<string | null>(facts, "dslop.screenshot_look", null);
  const shot = val<string | null>(facts, "dslop.screenshot", null);
  const shotSource = val<string | null>(facts, "dslop.screenshot_source", null);
  const cropped = shotSource === "first_screen";
  // Raster data URIs only: never a remote URL or an SVG.
  const shotSrc = shot && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(shot) ? shot : null;
  const builder = ai ?? site;
  return (
    <div className="space-y-4">
      <p className="text-lg leading-snug font-bold">
        {builder
          ? `Built with ${builder}${defaults.length ? `: ${defaults.join(", ")} still visible` : ""}.`
          : "No website-builder markers found. That proves nothing either way."}
      </p>
      {coverage?.value === "low" ? (
        <p className="rounded-[4px] bg-board p-3">Could not inspect the design: {coverage.evidence ?? "the page or its stylesheets could not be read"}.</p>
      ) : (
        <div className="rounded-[4px] bg-board p-4">
          <p className="text-sm font-bold">Default-kit meter</p>
          <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="w-full sm:w-64">Signs of an unedited kit</span>
            <Squares n={core.length + support.length} cls="bg-ink" label={`${core.length + support.length} signs`} />
          </p>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="w-full sm:w-64">Brand signals against them</span>
            <Squares n={brand.length} cls="bg-green" label={`${brand.length} brand signals`} />
          </p>
          {(core.length > 0 || support.length > 0 || brand.length > 0) && (
            <ul className="mt-2 list-disc pl-5 text-sm">
              {core.map((s) => (
                <li key={s}>{s}</li>
              ))}
              {support.map((s) => (
                <li key={s}>{s} (supporting)</li>
              ))}
              {brand.map((s) => (
                <li key={s}>Brand: {s}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {shotSrc && (
        <figure>
          {/* eslint-disable-next-line @next/next/no-img-element -- an inline data URI, nothing for next/image to optimise */}
          <img
            src={shotSrc}
            alt={cropped ? "The site's first screen on a phone after the page finished loading, cut from Google's full-page capture" : "The site's first screen on a phone, as Google's PageSpeed test captured it"}
            className="h-auto max-h-96 w-auto max-w-full border-2 border-ink"
          />
          <figcaption className="mt-1 text-sm">
            {cropped
              ? "The first screen after the page finished loading, from Google's full-page capture."
              : shotSource === "final_may_show_loading"
                ? "The first screen as Google's phone test saw it. It may show a loading screen instead of the page."
                : "The first screen as Google's phone test saw it."}{" "}
            The colours below come from this image.
          </figcaption>
        </figure>
      )}
      {palette.length > 0 && (
        <div>
          <p className="text-sm font-bold">First-screen colours, from Google&apos;s {cropped ? "full-page capture" : "screenshot"}{look ? `: looks like ${look}` : ""}</p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {palette.map((p) => {
              const [hex, share] = p.split(" ");
              return (
                <li key={p} className="flex items-center gap-1.5 text-sm">
                  <span className="inline-block size-6 border-2 border-ink" style={{ background: /^#[0-9a-f]{6}$/i.test(hex) ? hex : undefined }} aria-hidden="true" />
                  {hex} {share}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-plain mt-2 min-h-0 px-3 py-1 text-sm"
      onClick={() =>
        navigator.clipboard?.writeText(text).then(
          () => setCopied(true),
          () => setCopied(false),
        )
      }
    >
      {copied ? "Copied" : "Copy this wording"}
    </button>
  );
}

function CoachView({ r }: { r: RoomResult }) {
  const issues = r.findings.filter((f) => f.kind === "issue" || f.kind === "needs-input");
  const done = r.findings.filter((f) => f.kind === "strength");
  const isQuote = (q: string) => /, as of \d{4}-\d{2}-\d{2}: "/.test(q);
  const category = /: the (.+?) playbook/.exec(r.notes[0] ?? "")?.[1];
  return (
    <div className="space-y-4">
      <p className="sign text-3xl">How the best {category ?? "sites"} sites do it</p>
      {issues.length > 0 && (
        <ol className="space-y-4">
          {issues.map((f) => {
            const them = f.evidence?.filter(isQuote) ?? [];
            const you = f.evidence?.filter((q) => !isQuote(q)) ?? [];
            const wording = /Suggested wording: "([^"]+)"/.exec(f.recommendation)?.[1];
            return (
              <li key={f.id} id={`f-${f.id}`} tabIndex={-1} className="scroll-mt-24 grid gap-3 border-t border-rule pt-3 md:grid-cols-3">
                <div>
                  <p className="text-sm font-bold">Them</p>
                  {them.length ? (
                    them.map((q, i) => <Quote key={i}>{q}</Quote>)
                  ) : (
                    <p className="text-sm">{f.recommendation.split(". ")[0]}.</p>
                  )}
                </div>
                <div>
                  <p className="text-sm font-bold">You</p>
                  {you.length ? you.map((q, i) => <Quote key={i}>{q}</Quote>) : <p className="text-sm text-ink-soft">Nothing on your page to quote for this one.</p>}
                </div>
                <div>
                  <p className="text-sm font-bold">Change</p>
                  <p className="leading-snug font-bold">{f.title}</p>
                  <p className="mt-1 text-sm">{f.recommendation}</p>
                  {wording && <CopyButton text={wording} />}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {done.length > 0 && (
        <div>
          <p className="text-sm font-bold">You already do this</p>
          <ul className="mt-1 list-disc pl-5">
            {done.map((f) => (
              <li key={f.id}>{f.title.replace(/^Already done: /, "")}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

function RoomBody({ room, facts }: { room: RoomView; facts: Map<string, Fact> }) {
  const r = room.result;
  if (!r) return <p className="text-ink-soft">{room.facts.length ? `${room.facts.length} facts measured so far.` : "No facts yet."}</p>;
  const issues = r.findings.filter((f) => f.kind === "issue").sort(bySeverity);
  const input = r.findings.filter((f) => f.kind === "needs-input");
  const strengths = r.findings.filter((f) => f.kind === "strength");
  const advisories = r.findings.filter((f) => f.kind === "advisory" && f.target !== "site_type");
  const coach = r.room === "coach";
  const title = (id: Finding["room"]) => ROOM_TITLES[id];
  return (
    <div className="space-y-4">
      {r.room === "scout" && <ScoutView r={r} />}
      {r.room === "text-slop" && <TextSlopView r={r} facts={facts} />}
      {r.room === "design-slop" && <DesignSlopView facts={facts} />}
      {coach && <CoachView r={r} />}
      {r.degraded && r.degraded.reason !== "error" && r.degraded.reason !== "timeout" && (
        <p className={r.degraded.reason === "llm_unavailable" ? "text-sm text-ink-soft" : "rounded-[4px] border-2 border-dashed border-ink-soft p-3 text-sm"}>
          <span className="font-bold">Ran with less: </span>
          {r.degraded.detail}
        </p>
      )}
      {!coach && issues.length > 0 && (
        <div>
          <h4 className="sign text-2xl">To fix</h4>
          <div className="divide-y divide-rule">
            {issues.map((f) => (
              <FindingItem key={f.id} f={f} facts={facts} roomTitle={title} />
            ))}
          </div>
        </div>
      )}
      {!coach && input.length > 0 && (
        <div>
          <h4 className="sign text-2xl">Your call</h4>
          <div className="divide-y divide-rule">
            {input.map((f) => (
              <FindingItem key={f.id} f={f} facts={facts} roomTitle={title} />
            ))}
          </div>
        </div>
      )}
      {!coach && strengths.length > 0 && (
        <div>
          <h4 className="sign text-2xl">Already working</h4>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {strengths.map((f) => (
              <li key={f.id} id={`f-${f.id}`} tabIndex={-1}>
                <span className="font-bold">{f.title}.</span> <span className="text-sm">{f.recommendation}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {advisories.length > 0 && (
        <details>
          <summary className="font-bold">
            <span className="disclose" />
            Notes shown but not scored ({advisories.length})
          </summary>
          <div className="divide-y divide-rule">
            {advisories.map((f) => (
              <FindingItem key={f.id} f={f} facts={facts} roomTitle={title} />
            ))}
          </div>
        </details>
      )}
      {r.working && <Working w={r.working} findings={r.findings} />}
      <Notes notes={coach ? r.notes.filter((n) => !n.startsWith("You already do this")) : r.notes} />
      <p className="text-sm text-ink-soft">{r.usedLlm ? "An AI agent helped explain or rank these findings. The score is computed by code." : "Code only: every score and finding here comes from measured facts."}</p>
    </div>
  );
}

function RoomRow({ room, facts }: { room: RoomView; facts: Map<string, Fact> }) {
  const r = room.result;
  return (
    <details id={`room-${room.id}`} className="group scroll-mt-20 bg-sheet">
      <summary className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 px-4 py-4 hover:bg-paper sm:px-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h3 className="sign text-[1.7rem]">{room.title}</h3>
            <StatusMark status={room.status} />
          </div>
          <p className="text-sm text-ink-soft">{ROOM_BLURBS[room.id]}</p>
        </div>
        <div className="row-span-2 self-start">{r && <Score r={r} />}</div>
        <p className="min-w-0 leading-snug">
          <span className="disclose text-ink-soft" aria-hidden="true" />
          {topLine(room)}
          <span className="sr-only"> Open for the evidence.</span>
        </p>
      </summary>
      <div className="border-t border-rule px-4 pt-3 pb-5 sm:px-5">
        <RoomBody room={room} facts={facts} />
      </div>
    </details>
  );
}

export function Board({ v }: { v: RunView }) {
  const rooms = v.rooms.filter((r) => isAuditRoom(r.id));
  return (
    <section aria-labelledby="board-h">
      <h2 id="board-h" className="sign text-4xl">
        The specialists
      </h2>
      <p className="mt-2 text-ink-soft">Each one checks one thing. Scores come from code, never from AI. Open a row for the quoted evidence and how its score was worked out.</p>
      <div className="mt-4 divide-y-2 divide-board overflow-hidden rounded-[4px] border-2 border-ink">
        {rooms.map((room) => (
          <RoomRow key={room.id} room={room} facts={v.facts} />
        ))}
      </div>
    </section>
  );
}

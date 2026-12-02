"use client";

// The chair's plan drawn as a triage tag: red NOW (at most three), yellow NEXT, green LATER.

import { useState } from "react";
import { EFFORT_LABELS, ROOM_TITLES, type ActionPlan, type PlanItem } from "@/lib/contracts";
import { revealFinding, Sev } from "./bits";
import { VERDICT_NAMES } from "./view";

type BandKind = "now" | "next" | "later";

const BANDS: Record<BandKind, { label: string; sub: string }> = {
  now: { label: "Now", sub: "Fix this week. Never more than three." },
  next: { label: "Next", sub: "Within a month." },
  later: { label: "Later", sub: "The backlog." },
};

function BandHead({ kind, count }: { kind: BandKind; count?: number }) {
  return (
    <div className={`band-${kind} flex items-baseline justify-between gap-3 px-5 py-2.5`}>
      <h3 className="sign text-3xl">
        {BANDS[kind].label}
        {count !== undefined && <span className="sr-only">: {count} items</span>}
      </h3>
      <p className="text-right text-sm font-bold">{BANDS[kind].sub}</p>
    </div>
  );
}

function ItemMeta({ item, titleOf, note }: { item: PlanItem; titleOf: (id: string) => string | undefined; note?: string | null }) {
  const after = item.dependsOn.map(titleOf).filter(Boolean);
  return (
    <p className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink-soft">
      <Sev s={item.severity} />
      <span>{ROOM_TITLES[item.room]}</span>
      <span>{EFFORT_LABELS[item.effort]}</span>
      {note && <span>{note}</span>}
      {after.length > 0 && <span>Do after: {after.join("; ")}</span>}
    </p>
  );
}

function EvidenceLink({ id, known }: { id: string; known: Set<string> }) {
  if (!known.has(id)) return null;
  return (
    <button type="button" className="mt-2 text-sm font-bold underline underline-offset-3" onClick={() => revealFinding(id)}>
      See the evidence
    </button>
  );
}

export function PlanTag({
  plan,
  host,
  progress,
  knownFindings,
  headingId = "plan-h",
  itemNote,
}: {
  plan: ActionPlan | null;
  host: string;
  progress: string;
  knownFindings: Set<string>;
  headingId?: string; // a page showing two tags gives each its own
  itemNote?: (findingId: string) => string | null; // an extra line per item (a deep audit's pages line)
}) {
  const [allLater, setAllLater] = useState(false);
  const all = plan ? [...plan.now, ...plan.next, ...plan.later] : [];
  const titleOf = (id: string) => all.find((i) => i.findingId === id)?.title;
  const later = plan ? (allLater ? plan.later : plan.later.slice(0, 5)) : [];

  return (
    <section aria-labelledby={headingId} className="tag">
      <span className="tag-hole" aria-hidden="true" />
      <div className="px-5 pb-5">
        <p className="text-sm font-bold break-words">Repair plan for {host}</p>
        <h2 id={headingId} className="sign mt-1 text-5xl">
          {plan ? VERDICT_NAMES[plan.verdict] : "Being examined"}
        </h2>
        {plan ? (
          <>
            <p className="mt-3">{plan.summary}</p>
            <p className="mt-2 text-sm text-ink-soft">
              {plan.by === "chair"
                ? "Written by the chair, an AI agent, then held by code to three items now."
                : "Planned by code, because no AI chair was available. Same rule: at most three items now."}
            </p>
          </>
        ) : (
          <p className="mt-3 text-ink-soft" aria-live="polite">
            {progress} The chair writes the plan once they are done.
          </p>
        )}
      </div>

      <div className="perf" />
      <BandHead kind="now" count={plan?.now.length} />
      <div className="px-5 py-4">
        {!plan && <p className="text-ink-soft">The most urgent fixes go here.</p>}
        {plan && !plan.now.length && <p>Nothing urgent. Start with NEXT.</p>}
        <ol className="space-y-5">
          {plan?.now.map((item) => (
            <li key={item.findingId}>
              <p className="text-xl leading-snug font-bold">{item.title}</p>
              <p className="mt-1">{item.why}</p>
              <ItemMeta item={item} titleOf={titleOf} note={itemNote?.(item.findingId)} />
              <details className="mt-1.5 text-sm">
                <summary className="font-bold">
                  <span className="disclose" />
                  How to tell the fix worked
                </summary>
                <p className="mt-1">{item.checkIt}</p>
              </details>
              <EvidenceLink id={item.findingId} known={knownFindings} />
            </li>
          ))}
        </ol>
      </div>

      <div className="perf" />
      <BandHead kind="next" count={plan?.next.length} />
      <div className="px-5 py-4">
        {!plan && <p className="text-ink-soft">Fixes for this month go here.</p>}
        {plan && !plan.next.length && <p>Nothing waiting.</p>}
        <ul className="space-y-3">
          {plan?.next.map((item) => (
            <li key={item.findingId}>
              <details>
                <summary className="leading-snug font-bold">
                  <span className="disclose" />
                  {item.title}
                </summary>
                <div className="mt-1 pl-[1.1em]">
                  <p>{item.why}</p>
                  <p className="mt-1 text-sm">
                    <span className="font-bold">How to tell it worked:</span> {item.checkIt}
                  </p>
                  <EvidenceLink id={item.findingId} known={knownFindings} />
                </div>
              </details>
              <div className="pl-[1.1em]">
                <ItemMeta item={item} titleOf={titleOf} note={itemNote?.(item.findingId)} />
              </div>
            </li>
          ))}
        </ul>
      </div>

      <div className="perf" />
      <BandHead kind="later" count={plan?.later.length} />
      <div className="px-5 py-4">
        {!plan && <p className="text-ink-soft">Everything else, in order.</p>}
        {plan && !plan.later.length && <p>Nothing in the backlog.</p>}
        <ul className="space-y-2">
          {later.map((item) => (
            <li key={item.findingId} className="leading-snug">
              <span className="font-bold">{item.title}</span>{" "}
              <span className="text-sm text-ink-soft">
                ({[ROOM_TITLES[item.room], itemNote?.(item.findingId)].filter(Boolean).join("; ")})
              </span>
            </li>
          ))}
        </ul>
        {plan && plan.later.length > 5 && (
          <button type="button" className="mt-3 text-sm font-bold underline underline-offset-3" onClick={() => setAllLater(!allLater)} aria-expanded={allLater}>
            {allLater ? "Show fewer" : `Show all ${plan.later.length} backlog items`}
          </button>
        )}
      </div>

      {plan && plan.working.length > 0 && (
        <>
          <div className="perf" />
          <div className="px-5 py-4">
            <h3 className="font-bold">What is already working</h3>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {plan.working.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}

// The same tag on the landing page, explaining what the colours will mean.
export function ExplainerTag() {
  return (
    <div className="tag" role="img" aria-label="What you get: a repair plan shaped like a triage tag, with red for now, yellow for next and green for later.">
      <span className="tag-hole" aria-hidden="true" />
      <div className="px-5 pb-4" aria-hidden="true">
        <p className="text-sm font-bold">What you get</p>
        <p className="sign mt-1 text-4xl">One repair plan</p>
        <p className="mt-2 text-ink-soft">Sorted the way an emergency room sorts patients.</p>
      </div>
      <div aria-hidden="true">
        <div className="perf" />
        <BandHead kind="now" />
        <p className="px-5 py-3">The few fixes that matter most this week.</p>
        <div className="perf" />
        <BandHead kind="next" />
        <p className="px-5 py-3">What to do this month.</p>
        <div className="perf" />
        <BandHead kind="later" />
        <p className="px-5 py-3">The rest, in order, so nothing is lost.</p>
      </div>
    </div>
  );
}

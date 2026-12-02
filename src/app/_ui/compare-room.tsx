"use client";

// The comparison screen: one URL, two to five configurations (a judge and a rooms model each), one
// column per configuration filling in as the interleaved stream arrives. Scores come from code and
// are shown once; the columns show what each one found, how it ranked it and how its critic argued.

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ROOM_TITLES, type CompareStreamEvent, type PlanItem } from "@/lib/contracts";
import { CONFIGS, configProfile, MODELS, runEstimateUsd, type ConfigId } from "@/lib/models";
import { compareChoices, type Me } from "./account";
import { AccountNav, BlockNotice, useMe } from "./account-nav";
import { SignInPanel, UsageStrip } from "./bits";
import { StatusMark } from "./board";
import { deriveCompare, type CompareColumn } from "./compare-view";
import { postStream } from "./stream";
import { AUDIT_ROOM_COUNT, auditCostRange, isAuditRoom, reportedCount, roughUsd, scoreParts, usageLine, VERDICT_NAMES, type RunView } from "./view";

const MIN = 2;

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function columnState(c: CompareColumn): string {
  const v = c.view;
  if (v.fatal) return `Stopped: ${v.fatal.message}`;
  if (v.done) return "Finished.";
  if (!v.run) return "Waiting to start.";
  if (v.plan) return "Plan written.";
  return `${reportedCount(v)} of ${AUDIT_ROOM_COUNT} specialists reported.`;
}

const label = (id: ConfigId) => CONFIGS.find((c) => c.id === id)!.label;

function Picker({ busy, onStart, me, at }: { busy: boolean; onStart: (url: string, configs: ConfigId[]) => void; me: Me | null; at: Date }) {
  const [url, setUrl] = useState("");
  const [wanted, setPicked] = useState<ConfigId[]>(["competition", "deepseek"]);
  const [tried, setTried] = useState(false);
  // Every configuration, each disabled when one of its models is off or it would not fit what is left.
  const c = compareChoices(me, wanted, at);
  const picked = c.picked;
  const MAX = c.max;
  const problem = !url.trim() ? "Type a website address first, such as yourbusiness.com." : picked.length < MIN ? `Choose at least ${MIN} configurations.` : null;
  const reserve = picked.reduce((n, id) => n + runEstimateUsd(configProfile(id)), 0);
  return (
    <>
    {c.block && <BlockNotice text={c.block} />}
    <form
      className="space-y-5"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        // Keep CONFIGS order so columns read the same way every time.
        if (!problem && !c.block) onStart(url.trim(), picked);
      }}
    >
      <div className="max-w-[38rem]">
        <label htmlFor="cmp-site" className="block font-bold">
          Website address
        </label>
        <input
          id="cmp-site"
          type="text"
          inputMode="url"
          autoComplete="url"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="yourbusiness.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-describedby={tried && problem ? "cmp-error" : undefined}
          aria-invalid={tried && !url.trim() ? true : undefined}
          className="mt-1 h-13 w-full rounded-[4px] border-2 border-ink bg-sheet px-3 text-lg placeholder:text-ink-soft"
        />
      </div>
      <fieldset aria-describedby="cmp-models-help">
        <legend className="font-bold">
          Configurations to compare ({MIN} to {Math.max(MIN, MAX)})
        </legend>
        <p id="cmp-models-help" className="text-sm text-ink-soft">
          Each configuration names a judge (the critic and the chair) and a model for the ten specialists. Each one counts as one of your daily audits.
          {MAX < CONFIGS.length && MAX >= MIN ? ` Comparisons are limited to ${MAX} configurations right now.` : ""}
        </p>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {c.options.map(({ configId: id, disabled, why }) => {
            const on = picked.includes(id);
            const p = configProfile(id);
            const r = auditCostRange(p);
            return (
              <label key={id} className={`flex items-start gap-3 rounded-[4px] border-2 bg-sheet p-3 ${on ? "border-ink" : "border-rule"} ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}>
                <input
                  type="checkbox"
                  className="mt-1 size-5 shrink-0 accent-ink"
                  checked={on}
                  disabled={disabled}
                  aria-describedby={why ? `cmp-why-${id}` : undefined}
                  onChange={() => setPicked(on ? picked.filter((x) => x !== id) : [...picked, id])}
                />
                <span className="min-w-0">
                  <span className="block font-bold">{label(id)}</span>
                  <span className="block text-sm">
                    Judge {MODELS[p.judge].displayName}; specialists {MODELS[p.rooms].displayName}
                  </span>
                  <span className="block text-sm text-ink-soft">
                    About {roughUsd(r.low)} to {roughUsd(r.high)} per audit{MODELS[p.rooms].images ? "" : ". Specialists read no screenshots"}
                  </span>
                  {why && (
                    <span id={`cmp-why-${id}`} className="mt-1 block text-sm">
                      <span className="font-bold">Not available: </span>
                      {why}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <button type="submit" className="btn btn-ink" disabled={busy || !!c.block}>
          Compare {picked.length} {picked.length === 1 ? "configuration" : "configurations"}
        </button>
        <p className="text-sm" aria-live="polite">
          {picked.length > 0 && `Holds up to ${roughUsd(reserve)} of your daily AI allowance while it runs; you are charged what it really costs.`}
        </p>
      </div>
      {tried && problem && (
        <p id="cmp-error" role="alert" className="font-bold text-red">
          {problem}
        </p>
      )}
    </form>
    </>
  );
}

// Scores are computed by code from facts collected once, so any one column's scores are everyone's.
function SharedScores({ v }: { v: RunView }) {
  const scored = v.rooms.filter((r) => isAuditRoom(r.id) && r.id !== "scout" && r.result);
  return (
    <section aria-labelledby="scores-h" className="rounded-[4px] border-2 border-ink bg-sheet p-4">
      <h2 id="scores-h" className="sign text-3xl">
        Scores: the same for every model
      </h2>
      <p className="mt-1 max-w-[52rem]">
        Code fetched the page once, collected every fact once and computed every score, so no model can change a score. The models differ in what they find, how they rank it, and how
        they argue.
      </p>
      {scored.length === 0 ? (
        <p className="mt-3 text-ink-soft">Scores appear as the specialists report.</p>
      ) : (
        <ul className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3 lg:grid-cols-5">
          {scored.map((r) => {
            const p = scoreParts(r.result!);
            return (
              <li key={r.id} className="min-w-0">
                <span className="block text-sm font-bold">{r.title}</span>
                <span className="figures text-2xl">{p ? p.big : "–"}</span> <span className="text-sm text-ink-soft">{p ? p.small : "Not measured"}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function NowItem({ item, agreed }: { item: PlanItem; agreed: Set<string> | null }) {
  const all = agreed?.has(item.findingId);
  return (
    <li className={`border-l-4 pl-3 ${agreed === null ? "border-rule" : all ? "border-ink" : "border-dashed border-red"}`}>
      {agreed !== null && <p className="text-sm font-bold">{all ? "Agreed: in every configuration's NOW" : "Only this configuration"}</p>}
      <p className="leading-snug font-bold">{item.title}</p>
      <p className="mt-0.5 text-sm">{item.why}</p>
      <p className="mt-0.5 text-sm text-ink-soft">{ROOM_TITLES[item.room]}</p>
    </li>
  );
}

function Column({ c, agreed }: { c: CompareColumn; agreed: Set<string> | null }) {
  const v = c.view;
  const u = usageLine(v);
  const rooms = v.rooms.filter((r) => isAuditRoom(r.id));
  const id = `col-${c.entry}`;
  return (
    <section aria-labelledby={id} className="min-w-0 space-y-5 rounded-[4px] border-2 border-ink bg-sheet p-4">
      <div>
        <h2 id={id} className="sign text-3xl [overflow-wrap:anywhere]">
          {label(c.entry as ConfigId)}
        </h2>
        <p className="mt-1 text-sm font-bold" aria-live="polite">
          {columnState(c)}
        </p>
        {v.run?.mode === "code-only" && <p className="mt-1 text-sm">Code only: {v.run.notice ?? "no AI answered for this configuration."}</p>}
        {v.notices.map((n, i) => (
          <p key={i} role="status" className="mt-1 text-sm">
            {n}
          </p>
        ))}
      </div>

      {u ? <UsageStrip u={u} compact /> : <p className="text-sm text-ink-soft">Cost, time and calls appear when this configuration finishes.</p>}

      <div>
        <h3 className="font-bold">Plan</h3>
        {!v.plan ? (
          <p className="text-sm text-ink-soft">The chair writes it once the specialists and the critic are done.</p>
        ) : (
          <>
            <p className="mt-0.5">
              <span className="font-bold">{VERDICT_NAMES[v.plan.verdict]}.</span> <span className="text-sm">{v.plan.by === "chair" ? "Written by this configuration's judge as chair." : "Planned by code: no AI chair answered."}</span>
            </p>
            <div className="band-now mt-2 px-3 py-1.5">
              <h4 className="sign text-2xl">
                Now <span className="sr-only">: {v.plan.now.length} items</span>
              </h4>
            </div>
            {v.plan.now.length ? (
              <ol className="mt-2 space-y-3">
                {v.plan.now.map((item) => (
                  <NowItem key={item.findingId} item={item} agreed={agreed} />
                ))}
              </ol>
            ) : (
              <p className="mt-2 text-sm">Nothing urgent.</p>
            )}
            <div className="band-next mt-3 px-3 py-1.5">
              <h4 className="sign text-2xl">
                Next <span className="sr-only">: {v.plan.next.length} items</span>
              </h4>
            </div>
            <ul className="mt-2 space-y-1 text-sm">
              {v.plan.next.map((item) => (
                <li key={item.findingId}>{item.title}</li>
              ))}
              {!v.plan.next.length && <li>Nothing waiting.</li>}
            </ul>
            <div className="band-later mt-3 px-3 py-1.5">
              <h4 className="sign text-2xl">Later</h4>
            </div>
            <p className="mt-2 text-sm">{v.plan.later.length ? `${v.plan.later.length} ${v.plan.later.length === 1 ? "item" : "items"} in the backlog.` : "Nothing in the backlog."}</p>
          </>
        )}
      </div>

      <div>
        <h3 className="font-bold">The critic&rsquo;s rulings</h3>
        {!v.prepass ? (
          <p className="text-sm text-ink-soft">Code looks for disagreements once the specialists report.</p>
        ) : v.conflicts.length === 0 ? (
          <p className="text-sm">No disagreements to rule on.</p>
        ) : (
          <ul className="mt-1 space-y-3">
            {v.conflicts.map((conflict) => {
              const r = v.rulings.find((x) => x.conflictId === conflict.id);
              const first = !r ? null : r.outcome === "compromise" ? "A compromise" : `${ROOM_TITLES[r.outcome === "a" ? conflict.a.room : conflict.b.room]} goes first`;
              return (
                <li key={conflict.id} className="border-t border-rule pt-2 text-sm">
                  <p className="font-bold">{conflict.tradeoff}</p>
                  {r ? (
                    <>
                      <p className="mt-0.5">
                        <span className="font-bold">{first}:</span> {r.ruling}
                      </p>
                      <p className="mt-0.5 text-ink-soft">
                        Why: {r.reason} {r.by === "code" ? "(ruled by code: no AI critic answered)" : ""}
                      </p>
                    </>
                  ) : (
                    <p className="text-ink-soft">Waiting for the ruling.</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <details>
        <summary className="font-bold">
          <span className="disclose" />
          Specialists ({reportedCount(v)} of {AUDIT_ROOM_COUNT} reported)
        </summary>
        <ul className="mt-2 space-y-1">
          {rooms.map((r) => (
            <li key={r.id} className="flex items-baseline justify-between gap-3 text-sm">
              <span className="min-w-0">{r.title}</span>
              <StatusMark status={r.status} />
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

export function CompareRoom() {
  const [events, setEvents] = useState<CompareStreamEvent[]>([]);
  const [entries, setEntries] = useState<ConfigId[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const account = useMe();
  const cv = useMemo(() => deriveCompare(events, entries), [events, entries]);
  useEffect(() => () => abortRef.current?.abort(), []);

  async function start(url: string, picked: ConfigId[]) {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setEvents([]);
    setEntries(picked);
    setError(null);
    setSignedOut(false);
    setBusy(true);
    try {
      const r = await postStream<CompareStreamEvent>("/api/compare", { url, configs: picked }, ac.signal, (batch) => setEvents((prev) => [...prev, ...batch]));
      if (!r.ok && r.refusal?.code === "unauthorized") setSignedOut(true);
      else if (!r.ok) setError(r.refusal?.message ?? "The comparison could not start. Try again in a moment.");
    } catch {
      if (!ac.signal.aborted) setError("The connection dropped before the comparison finished. Try again.");
    } finally {
      if (abortRef.current === ac) setBusy(false);
      account.refresh();
    }
  }

  const refused = error ?? cv.refusal?.message ?? null;
  const started = cv.columns.some((c) => c.view.run);
  const first = cv.columns.find((c) => c.view.rooms.some((r) => r.result))?.view;
  const run = cv.columns.find((c) => c.view.run)?.view.run;

  return (
    <div className="mx-auto w-full max-w-[84rem] px-4 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b-2 border-ink py-3">
        <Link href="/" className="sign text-2xl text-red sm:text-3xl">
          Web Rescue Room
        </Link>
        <nav aria-label="Main" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-bold">
          <Link href="/" className="underline">
            Audit one site
          </Link>
          <AccountNav state={account.state} />
        </nav>
      </header>

      <main className="space-y-8 py-6">
        <div>
          <h1 className="sign text-[2.6rem] sm:text-6xl">Compare the models</h1>
          <p className="mt-3 max-w-[44rem] text-lg">
            The same page, the same facts and the same scores, handed to two to five model configurations. See which problems each one puts first, and how its critic settles the
            disagreements.
          </p>
        </div>

        <Picker busy={busy} onStart={start} me={account.me} at={account.at} />

        {signedOut && <SignInPanel text="A comparison calls paid AI models, so it needs an account." />}
        {refused && !signedOut && (
          <section role="alert" className="rounded-[4px] border-2 border-ink bg-sheet p-5">
            <h2 className="sign text-3xl">The comparison did not run</h2>
            <p className="mt-2 text-lg">{refused}</p>
            {!started && <p className="mt-1 text-ink-soft">Nothing was charged.</p>}
          </section>
        )}

        {started && (
          <>
            {run && (
              <p className="text-sm font-bold text-ink-soft">
                Comparing {cv.columns.length} configurations on <span className="text-ink [overflow-wrap:anywhere]">{host(run.url)}</span>
                {busy ? ". Columns fill in as each configuration reports." : "."}
              </p>
            )}
            {first && <SharedScores v={first} />}
            <p className="text-sm">
              {cv.agreed === null
                ? "Once every configuration has finished, NOW items in every plan are marked Agreed and the rest Only this configuration."
                : `${cv.agreed.size} ${cv.agreed.size === 1 ? "item is" : "items are"} in every configuration's NOW. A solid bar marks agreed items, a dashed red bar marks ones only that configuration chose.`}
            </p>
            <div className={`grid gap-4 md:grid-cols-2 ${cv.columns.length === 3 ? "xl:grid-cols-3" : cv.columns.length >= 4 ? "xl:grid-cols-4" : ""}`}>
              {cv.columns.map((c) => (
                <Column key={c.entry} c={c} agreed={cv.agreed} />
              ))}
            </div>
          </>
        )}
      </main>

      <footer className="mt-10 border-t-2 border-ink py-6 text-sm text-ink-soft">
        <p>Checks are passive and use public data only. Costs are what the providers bill for each call, priced at the model that answered.</p>
      </footer>
    </div>
  );
}

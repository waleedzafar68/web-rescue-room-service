"use client";

// The whole screen: the intake form, then the report filling in as stream events arrive (out of
// order is normal: each specialist reports when it is done).

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { StreamEvent } from "@/lib/contracts";
import { CONFIGS, configProfile, isConfigId, isModelId, MODELS, type ConfigId, type ModelId, type ModelProfile } from "@/lib/models";
import { auditChoices, type Me } from "./account";
import { AccountNav, BlockNotice, useMe } from "./account-nav";
import { SignInPanel, UsageStrip } from "./bits";
import { Board } from "./board";
import { Disagreements } from "./disagreements";
import { ExplainerTag, PlanTag } from "./plan-tag";
import { postStream } from "./stream";
import { AUDIT_ROOM_COUNT, auditCostRange, deriveView, isAuditRoom, reportedCount, roughUsd, usageLine, type RunView } from "./view";

type Body = { url: string; profile?: ModelProfile } | { sample: true };
type Choice = "default" | ModelId | ConfigId; // default: no profile sent, the service's own mix applies

function costText(profile: ModelProfile): string {
  const r = auditCostRange(profile);
  return `${roughUsd(r.low)} to ${roughUsd(r.high)}`;
}

const label = (id: ConfigId) => CONFIGS.find((c) => c.id === id)!.label;

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface IntakeProps {
  busy: boolean;
  onStart: (b: Body) => void;
  error: string | null;
  signedOut: boolean;
  anon: boolean; // signed out, with audits without an account on: Flash only, chosen by the server
  url: string;
  setUrl: (u: string) => void;
  model: Choice;
  setModel: (m: Choice) => void;
  me: Me | null; // null: signed out or not known yet
  at: Date;
}

function Intake({ busy, compact, onStart, error, signedOut, anon, url, setUrl, model, setModel, me, at }: IntakeProps & { compact: boolean }) {
  const [empty, setEmpty] = useState(false);
  const shown = error ?? (empty && !url.trim() ? "Type a website address first, such as yourbusiness.com." : null);
  const c = auditChoices(me, at);
  // Single models first, in MODEL_IDS order (DeepSeek Flash first), so a fallback is not the dearest config.
  const open: Choice[] = [...c.options.filter((o) => !o.disabled).map((o) => o.modelId), ...c.configs.filter((o) => !o.disabled).map((o) => o.configId)];
  // A pick that is no longer allowed falls back to the default, or to the first choice still open.
  const chosen: Choice = open.includes(model) ? model : c.defaultDisabled ? (open[0] ?? "default") : "default";
  const liveOff = c.defaultDisabled && open.length === 0;
  const notes = [
    ...(c.defaultNote ? [{ key: "default", name: "Service default", why: c.defaultNote }] : []),
    ...c.configs.filter((o) => o.why).map((o) => ({ key: o.configId, name: label(o.configId), why: o.why! })),
    ...c.options.filter((o) => o.why).map((o) => ({ key: o.modelId, name: MODELS[o.modelId].displayName, why: o.why! })),
  ];
  const profileOf = (ch: ModelId | ConfigId): ModelProfile => (isConfigId(ch) ? configProfile(ch) : { rooms: ch, judge: ch });
  // Beside the compact form it is a line under the row, so the select still lines up with the address.
  const anonHelp = (
    <p id="model-help" className={compact ? "text-sm lg:order-last lg:basis-full" : "mt-1 text-sm"}>
      Without an account, audits use {MODELS["deepseek-flash"].displayName}. Sign in to choose another model.
    </p>
  );
  return (
    <>
    {c.block && (
      <div className="mb-4">
        <BlockNotice text={c.block} />
      </div>
    )}
    <form
      className={compact ? "flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-end" : "flex flex-col gap-3"}
      onSubmit={(e) => {
        e.preventDefault();
        if (url.trim()) onStart(anon || chosen === "default" ? { url: url.trim() } : { url: url.trim(), profile: profileOf(chosen) });
        else setEmpty(true);
      }}
    >
      <div className="min-w-0 flex-1">
        <label htmlFor="site" className="block font-bold">
          Website address
        </label>
        <input
          id="site"
          name="site"
          type="text"
          inputMode="url"
          autoComplete="url"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="yourbusiness.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-describedby={shown ? "intake-error" : undefined}
          aria-invalid={shown ? true : undefined}
          className="mt-1 h-13 w-full rounded-[4px] border-2 border-ink bg-sheet px-3 text-lg placeholder:text-ink-soft"
        />
      </div>
      <div className={compact ? "min-w-0 lg:w-[22rem]" : "min-w-0"}>
        <label htmlFor="model" className="block font-bold">
          AI model
        </label>
        {anon ? (
          <select id="model" name="model" defaultValue="deepseek-flash" aria-describedby="model-help" className="mt-1 h-13 w-full rounded-[4px] border-2 border-ink bg-sheet px-2 text-base">
            <option value="deepseek-flash">{MODELS["deepseek-flash"].displayName}</option>
          </select>
        ) : (
          <select
            id="model"
            name="model"
            value={chosen}
            onChange={(e) => setModel(isModelId(e.target.value) || isConfigId(e.target.value) ? e.target.value : "default")}
            aria-describedby={notes.length ? "model-help model-limits" : "model-help"}
            className="mt-1 h-13 w-full rounded-[4px] border-2 border-ink bg-sheet px-2 text-base"
          >
            <option value="default" disabled={c.defaultDisabled}>
              Service default (its standard mix){c.defaultDisabled ? ": not available now" : ""}
            </option>
            <optgroup label="Configurations: judge and rooms">
              {c.configs.map((o) => (
                <option key={o.configId} value={o.configId} disabled={o.disabled}>
                  {label(o.configId)}: {o.disabled ? "not available now" : costText(configProfile(o.configId))}
                </option>
              ))}
            </optgroup>
            <optgroup label="One model for everything">
              {c.options.map((o) => (
                <option key={o.modelId} value={o.modelId} disabled={o.disabled}>
                  {MODELS[o.modelId].displayName}: {o.disabled ? "not available now" : costText({ rooms: o.modelId, judge: o.modelId })}
                </option>
              ))}
            </optgroup>
          </select>
        )}
        {notes.length > 0 && (
          <ul id="model-limits" className="mt-1 space-y-1 text-sm">
            {notes.map((n) => (
              <li key={n.key}>
                <span className="font-bold">{n.name}:</span> {n.why}
              </li>
            ))}
          </ul>
        )}
        {anon ? (
          !compact && anonHelp
        ) : (
          // Hidden beside the compact form so its fields line up; still read as the select's description.
          <p id="model-help" className={`mt-1 text-sm text-ink-soft ${compact ? "lg:hidden" : ""}`}>
            Cost per audit: a typical run, up to the most one can cost. A configuration names the judge (critic and chair) and the model for the specialists; a single
            model runs all of them. Scores are computed by code, so they do not change with the model.
          </p>
        )}
      </div>
      {anon && compact && anonHelp}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="btn btn-ink" disabled={busy || liveOff}>
          Examine this site
        </button>
        <button type="button" className="btn btn-plain" disabled={busy} onClick={() => onStart({ sample: true })}>
          Try the recorded example
        </button>
      </div>
      {shown && (
        <p id="intake-error" role="alert" className="basis-full font-bold text-red">
          {shown}
        </p>
      )}
    </form>
    {signedOut && (
      <div className="mt-4">
        <SignInPanel text="Audits without an account are paused right now, so a live audit needs an account." />
      </div>
    )}
    </>
  );
}

function Landing(props: IntakeProps) {
  return (
    <>
      <section className="grid gap-10 pt-8 pb-12 lg:grid-cols-[1.25fr_1fr] lg:items-start lg:gap-16 lg:pt-14">
        <div>
          <h1 className="sign text-[3.2rem] sm:text-7xl">
            Bring in a website.
            <br />
            Leave with a repair plan.
          </h1>
          <p className="mt-5 max-w-[38rem] text-xl">
            Ten specialists examine one page: search, speed, security, accessibility, content, and whether it reads or looks like an unedited template. Where they disagree, a critic
            rules. Then you get one plan: what to fix now, next and later.
          </p>
          <div className="mt-7 max-w-[38rem]">
            <Intake {...props} compact={false} />
            <p className="mt-3 text-sm text-ink-soft">The recorded example opens straight away. A live check takes about a minute.</p>
          </div>
        </div>
        <ExplainerTag />
      </section>

      <section aria-labelledby="how-h" className="border-t-2 border-ink py-8">
        <h2 id="how-h" className="sign text-3xl">
          What happens to the site
        </h2>
        <ol className="mt-4 grid gap-6 md:grid-cols-3">
          <li>
            <p className="figures text-3xl">1</p>
            <p className="mt-1 font-bold">Ten specialists examine it at once.</p>
            <p className="mt-1 text-ink-soft">Each checks one thing and quotes what it saw. Scores are computed by code, so the same page gets the same score.</p>
          </li>
          <li>
            <p className="figures text-3xl">2</p>
            <p className="mt-1 font-bold">A critic rules where they disagree.</p>
            <p className="mt-1 text-ink-soft">Code finds advice that contradicts itself, such as speed against security. The ruling and its reason stay on screen.</p>
          </li>
          <li>
            <p className="figures text-3xl">3</p>
            <p className="mt-1 font-bold">The chair writes one plan.</p>
            <p className="mt-1 text-ink-soft">At most three fixes now, so the plan forces a real choice. Everything else waits its turn.</p>
          </li>
        </ol>
        <p className="mt-8 max-w-[48rem] text-sm text-ink-soft">
          Passive checks only: the app reads what any browser visit would see. It never logs in, submits forms, guesses hidden pages or tries a key it finds. The text and
          design checks say what a page reads or looks like, never who or what made it.
        </p>
      </section>
    </>
  );
}

function ModeBanner({ v }: { v: RunView }) {
  const run = v.run!;
  if (run.recorded) {
    const r = run.recorded;
    return (
      <div role="note" className="band-next rounded-[4px] border-2 border-ink px-4 py-3">
        <p className="sign text-2xl">Recorded example</p>
        <p className="mt-1">
          {r.label}. This is not a live check of your site.
        </p>
      </div>
    );
  }
  if (run.mode === "code-only")
    return (
      <div role="note" className="rounded-[4px] border-2 border-dashed border-ink bg-sheet px-4 py-3">
        <p className="font-bold">Code-only audit: real measurements and scores, no AI debate this time.</p>
        {run.notice && <p className="mt-0.5 text-sm">{run.notice}</p>}
      </div>
    );
  return null;
}

function StatusStrip({ v, busy, elapsed }: { v: RunView; busy: boolean; elapsed: number }) {
  const run = v.run!;
  const audit = v.rooms.filter((r) => isAuditRoom(r.id));
  const n = reportedCount(v);
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <p className="text-sm font-bold text-ink-soft">{run.recorded ? "Recorded example" : run.mode === "live" ? "Live audit with AI specialists" : "Live audit, code only"}</p>
        <h1 className="sign text-4xl [overflow-wrap:anywhere] sm:text-6xl">{host(run.url)}</h1>
        {run.cachedFrom && <p className="mt-1 text-sm">Audited at {new Date(run.cachedFrom).toLocaleString()}; showing that result again.</p>}
      </div>
      <div className="sm:text-right">
        <p className="figures text-3xl" aria-hidden="true">
          {clock(busy ? elapsed : v.lastT)}
        </p>
        <p className="text-sm" aria-live="polite">
          {v.done ? "Finished." : busy ? `${n} of ${AUDIT_ROOM_COUNT} specialists reported.` : "Stopped."}
        </p>
        <div className="mt-1 flex gap-0.5 sm:justify-end" aria-hidden="true">
          {audit.map((r) => (
            <span key={r.id} title={r.title} className={`h-2.5 w-4 border border-ink ${r.result ? "bg-ink" : r.status === "examining" ? "bg-yellow" : "bg-sheet"}`} />
          ))}
        </div>
      </div>
    </div>
  );
}

function RunCost({ v }: { v: RunView }) {
  const u = usageLine(v);
  if (!u) return null;
  const p = v.usage!.profile;
  const who = p.rooms === p.judge ? MODELS[p.rooms].displayName : `${MODELS[p.rooms].displayName} for the specialists, ${MODELS[p.judge].displayName} for the critic and chair`;
  return (
    <section aria-labelledby="cost-h">
      <h2 id="cost-h" className="text-sm font-bold">
        What this audit cost
      </h2>
      <p className="mb-2 text-sm text-ink-soft">{u.calls ? who : "No AI calls were made, so this audit cost nothing."}</p>
      <UsageStrip u={u} />
    </section>
  );
}

function Unreachable({ v, onStart }: { v: RunView; onStart: (b: Body) => void }) {
  const e = v.fatal!;
  return (
    <section role="alert" className="rounded-[4px] border-2 border-ink bg-sheet p-5">
      <h2 className="sign text-4xl">{e.code === "unreachable" ? "We could not examine this site" : "The audit stopped"}</h2>
      <p className="mt-2 text-lg">{e.message}</p>
      {e.finalUrl && e.finalUrl !== v.run?.url && <p className="mt-1 text-sm [overflow-wrap:anywhere]">The site sent us to {e.finalUrl}.</p>}
      <p className="mt-2 text-ink-soft">Nothing was scored: an error page or a different site would only give confident nonsense.</p>
      <button type="button" className="btn btn-plain mt-4" onClick={() => onStart({ sample: true })}>
        Try the recorded example
      </button>
    </section>
  );
}

export function RescueRoom() {
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [url, setUrl] = useState("");
  const [model, setModel] = useState<Choice>("default");
  const [signedOut, setSignedOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [now, setNow] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const v = useMemo(() => deriveView(events), [events]);
  const account = useMe();

  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [busy]);
  useEffect(() => () => abortRef.current?.abort(), []);

  async function start(body: Body) {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setEvents([]);
    setError(null);
    setSignedOut(false);
    setBusy(true);
    setStartedAt(Date.now());
    setNow(Date.now());
    try {
      const r = await postStream<StreamEvent>("/api/audit", body, ac.signal, (batch) => setEvents((prev) => [...prev, ...batch]));
      // A refusal arrives as one fatal error before any run: keep the visitor on the form.
      if (!r.ok && r.refusal?.code === "unauthorized") setSignedOut(true);
      else if (!r.ok) setError(r.refusal?.message ?? "The audit could not start. Try again in a moment.");
    } catch (err) {
      if (!ac.signal.aborted) setError(`The connection dropped before the audit finished${(err as Error)?.name === "SyntaxError" ? " (a garbled reply)" : ""}. Try again, or open the recorded example.`);
    } finally {
      if (abortRef.current === ac) setBusy(false);
      account.refresh(); // what is left changed, or the refusal changed it
    }
  }

  const anon = account.state.status === "signed-out" && account.state.anonymous;
  const intake = { busy, onStart: start, error, signedOut, anon, url, setUrl, model, setModel, me: account.me, at: account.at };
  const known = useMemo(() => new Set(v.rooms.flatMap((r) => r.result?.findings.map((f) => f.id) ?? [])), [v.rooms]);
  const progress = `${reportedCount(v)} of ${AUDIT_ROOM_COUNT} specialists have reported.`;

  return (
    <div className="mx-auto w-full max-w-[84rem] px-4 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b-2 border-ink py-3">
        <button
          type="button"
          className="sign cursor-pointer text-left text-2xl text-red sm:text-3xl"
          aria-label="Web Rescue Room: start again"
          onClick={() => {
            abortRef.current?.abort();
            setEvents([]);
            setError(null);
          }}
        >
          Web Rescue Room
        </button>
        <nav aria-label="Main" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-bold">
          <span className="hidden md:inline">An emergency room for websites</span>
          <Link href="/compare" className="underline">
            Compare models
          </Link>
          <AccountNav state={account.state} />
        </nav>
      </header>

      {!v.run ? (
        <main>
          <Landing {...intake} />
        </main>
      ) : (
        <main className="space-y-8 py-6">
          <div className="border-b border-rule pb-5">
            <Intake {...intake} compact />
          </div>
          <ModeBanner v={v} />
          {v.notices.map((n, i) => (
            <p key={i} role="status" className="font-bold">
              {n}
            </p>
          ))}
          <StatusStrip v={v} busy={busy} elapsed={now - startedAt} />
          <RunCost v={v} />
          {v.fatal && !v.rooms.some((r) => r.result) ? (
            <Unreachable v={v} onStart={start} />
          ) : (
            <div className="grid gap-10 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:items-start xl:grid-cols-[minmax(0,30rem)_minmax(0,1fr)]">
              <div>
                <PlanTag plan={v.plan} host={host(v.run.url)} progress={progress} knownFindings={known} />
              </div>
              <div className="min-w-0 space-y-12">
                <Disagreements v={v} />
                <Board v={v} />
              </div>
            </div>
          )}
          {v.fatal && v.rooms.some((r) => r.result) && (
            <p role="alert" className="font-bold">
              {v.fatal.message}
            </p>
          )}
        </main>
      )}

      <footer className="mt-10 border-t-2 border-ink py-6 text-sm text-ink-soft">
        <p>Checks are passive and use public data only. Category examples quote public pages; those companies are not affiliated with this app.</p>
      </footer>
    </div>
  );
}

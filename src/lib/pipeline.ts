// One audit run (PLAN "Architecture and data flow"): the guarded first fetch and PSI start
// together; every room collects at once; Scout interprets first and its site type unblocks the
// other rooms' interpret steps; LLM calls go through the client's small concurrency limiter; a
// failed or slow room degrades to "no opinion" instead of failing the run. Then the code pre-pass,
// code conflict detection, rebuttals, the critic and the chair. Events stream as they happen.
// The route owns the guard chain and the cache; this module owns the run.

import { randomUUID } from "node:crypto";
import {
  ACTIONS,
  CONFIDENCES,
  EFFORTS,
  FACT_PREFIXES,
  FINDING_KINDS,
  FINDING_STATUSES,
  IMPACTS,
  ROOM_IDS,
  ROOM_TITLES,
  SEVERITIES,
  TARGETS,
  type AuditRoomId,
  type ChairStage,
  type Conflict,
  type CriticStage,
  type DegradedReason,
  type Fact,
  type Finding,
  type PageContext,
  type PsiResult,
  type Rebuttal,
  type Room,
  type RoomResult,
  type Ruling,
  type SiteTypeGuess,
  type StreamEvent,
  type StreamEventInput,
} from "./contracts";
import { buildPageContext, type PageOutcome } from "./collect/page";
import { runPsi } from "./collect/psi";
import { renderFailedNote, renderedNote, renderedWording, renderPage, RENDERER_UNAVAILABLE, type Rendered } from "./collect/render";
import { detectConflicts, prepass } from "./conflicts";
import { codePlan, codeRulings, enforceNowLimit } from "./deliberation";
import type { LlmRunClient } from "./llm";
import { AUDIT_ROOMS, chair, critic } from "./rooms/registry";
import { redactSecrets } from "./secrets";

const OTHER: SiteTypeGuess = { type: "other", confidence: "low", signals: [] };
const MAX_FACT_BYTES = 150_000;
const SCOUT_WAIT_MS = 60_000; // other rooms stop waiting for Scout after this and use "other"
const STAGE_GRACE_MS = 20_000; // critic and chair may run this far past the run deadline

// Rooms that judge what a visitor reads or sees read the page after its JavaScript ran when the
// server HTML is an empty app shell; the pipeline labels their facts and adds the note. Searchability,
// Shield and Speed judge what servers and crawlers receive (most AI crawlers run no JavaScript), so
// they keep the server HTML and read the rendered page only for the checks of what scripts add,
// labelling those facts and writing their notes themselves.
export const RENDERED_ROOMS: ReadonlySet<AuditRoomId> = new Set(["scout", "access", "relevance", "content", "text-slop", "design-slop", "coach"]);

// A rendered room's facts and wording: "html" facts become "rendered", "server HTML" is reworded.
function asRendered(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((f: Fact) =>
    f && typeof f === "object"
      ? { ...f, ...(f.source === "html" ? { source: "rendered" } : {}), ...(typeof f.label === "string" ? { label: renderedWording(f.label) } : {}) }
      : f,
  );
}

export interface AuditDeps {
  rooms: readonly Room[];
  critic: CriticStage;
  chair: ChairStage;
  buildPage: (url: string, extras: { psi: Promise<PsiResult>; siteType: Promise<SiteTypeGuess>; signal: AbortSignal }) => Promise<PageOutcome>;
  runPsi: (url: string, signal: AbortSignal) => Promise<PsiResult>;
  // Runs JavaScript only when the server HTML is an empty app shell; never rejects.
  render: (ctx: PageContext) => Promise<Rendered>;
  // Rooms still running at roomPhaseMs are cut; at runDeadlineMs outstanding requests abort.
  roomPhaseMs: number;
  runDeadlineMs: number;
  heartbeatMs: number;
}

export const DEFAULT_DEPS: AuditDeps = {
  rooms: AUDIT_ROOMS,
  critic,
  chair,
  buildPage: (url, extras) => buildPageContext(url, extras),
  runPsi,
  render: (ctx) => renderPage({ url: ctx.finalUrl, html: ctx.html, signal: ctx.signal }),
  roomPhaseMs: 200_000,
  runDeadlineMs: 240_000,
  heartbeatMs: 10_000,
};

export interface RunAuditOptions {
  url: string; // already normalised by the guard
  // live is downgraded to code-only when llm is missing or unavailable.
  mode: "live" | "code-only";
  notice?: string;
  llm?: LlmRunClient | null;
  signal: AbortSignal;
  emit: (event: StreamEvent) => void;
  deps?: Partial<AuditDeps>;
}

function failed(room: AuditRoomId, reason: DegradedReason, detail: string): RoomResult {
  return {
    room,
    score: null,
    outOf: 100,
    scoreLabel: ROOM_TITLES[room],
    working: null,
    findings: [],
    notes: [],
    degraded: { reason, detail },
    usedLlm: false,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
}

function logError(where: string, err: unknown) {
  console.error(`[pipeline] ${where}: ${redactSecrets(String((err as Error)?.message ?? err)).slice(0, 300)}`);
}

const VALID = {
  target: new Set<string>(Object.keys(TARGETS)),
  severity: new Set<string>(SEVERITIES),
  kind: new Set<string>(FINDING_KINDS),
  status: new Set<string>(FINDING_STATUSES),
  confidence: new Set<string>(CONFIDENCES),
  effort: new Set<string>(EFFORTS),
  impact: new Set<string>(IMPACTS),
  action: new Set<string>(ACTIONS),
};

function isValidFinding(f: Finding): boolean {
  return (
    typeof f.title === "string" &&
    f.title.trim().length > 0 &&
    typeof f.recommendation === "string" &&
    Array.isArray(f.factIds) &&
    f.factIds.every((id) => typeof id === "string") &&
    VALID.target.has(f.target) &&
    VALID.severity.has(f.severity) &&
    VALID.kind.has(f.kind) &&
    VALID.status.has(f.status) &&
    VALID.confidence.has(f.confidence) &&
    VALID.effort.has(f.effort) &&
    VALID.impact.has(f.impact) &&
    VALID.action.has(f.action)
  );
}

async function within<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("stage timed out")), Math.max(1_000, ms)))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runAudit(opts: RunAuditOptions): Promise<void> {
  const d: AuditDeps = { ...DEFAULT_DEPS, ...opts.deps };
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  let ended = false; // nothing is sent after done, e.g. by a room still running past its cut-off
  const send = (e: StreamEventInput) => {
    if (ended) return;
    if (e.type === "done") {
      // The run's cost and calls, just before done (zero calls in code-only mode).
      if (opts.llm) opts.emit({ type: "usage", usage: opts.llm.summary(), t: elapsed() });
      ended = true;
    }
    opts.emit({ ...e, t: elapsed() } as StreamEvent);
  };
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), d.runDeadlineMs);
  const signal = AbortSignal.any([opts.signal, deadline.signal]);
  const heartbeat = setInterval(() => send({ type: "heartbeat" }), d.heartbeatMs);
  const llm = opts.mode === "live" && opts.llm?.available ? opts.llm : null;
  const forStage = (label: string) => (llm ? llm.forRoom(label) : undefined);
  const present = new Set<string>([...d.rooms.map((r) => r.id), "critic", "chair"]);
  const notice = opts.notice ?? (opts.mode === "live" && !llm ? "No AI provider is configured for this model, so this is a code-only audit." : undefined);

  send({
    type: "run",
    runId: randomUUID(),
    url: opts.url,
    mode: llm ? "live" : "code-only",
    rooms: ROOM_IDS.filter((id) => present.has(id)).map((id) => ({ id, title: ROOM_TITLES[id] })),
    startedAt: new Date(started).toISOString(),
    recorded: null,
    ...(notice ? { notice } : {}),
  });

  try {
    const psi = d.runPsi(opts.url, signal);
    let resolveSite!: (g: SiteTypeGuess) => void;
    const siteType = new Promise<SiteTypeGuess>((r) => (resolveSite = r));
    const scoutTimer = setTimeout(() => resolveSite(OTHER), SCOUT_WAIT_MS);
    if (!d.rooms.some((r) => r.id === "scout")) resolveSite(OTHER);

    const page = await d.buildPage(opts.url, { psi, siteType, signal });
    if (!page.ok) {
      clearTimeout(scoutTimer);
      send({ type: "error", code: "unreachable", message: page.message, fatal: true, ...(page.finalUrl ? { finalUrl: page.finalUrl } : {}) });
      send({ type: "done", llmCalls: 0 });
      return;
    }
    const ctx = page.ctx;
    // One render per run, only for an empty app shell. Rooms in RENDERED_ROOMS wait for it; the rest get it as
    // ctx.rendered and await it only where they read the rendered page. It settles at once when no render is needed.
    const rendering = d.render(ctx).catch((): Rendered => ({ outcome: { status: "failed", reason: "the browser failed", ms: 0 } }));
    const visitorCtx = rendering.then((r): PageContext => ({ ...ctx, render: r.outcome, ...(r.outcome.status === "rendered" && r.html !== undefined ? { renderedHtml: r.html } : {}) }));

    const table = new Map<string, Fact>();
    const results = new Map<AuditRoomId, RoomResult>();
    const closed = new Set<AuditRoomId>();
    const findingIds = new Set<string>();

    const finish = (id: AuditRoomId, result: RoomResult) => {
      if (closed.has(id)) return; // a late result after the cut-off is ignored
      closed.add(id);
      results.set(id, result);
      send({ type: "room_finished", room: id, result });
    };

    // Keep only facts inside the room's prefixes and size limit; report the rest.
    const acceptFacts = (room: AuditRoomId, raw: unknown): Fact[] => {
      const prefixes = FACT_PREFIXES[room];
      const ok = new Map<string, Fact>();
      const bad: string[] = [];
      for (const f of Array.isArray(raw) ? (raw as Fact[]) : []) {
        const id = typeof f?.id === "string" ? f.id : "";
        let size = Infinity;
        try {
          size = JSON.stringify(f).length;
        } catch {
          /* not serialisable */
        }
        if (!prefixes.some((p) => id.startsWith(`${p}.`)) || size > MAX_FACT_BYTES || !("value" in f)) {
          bad.push(id || "(no id)");
          continue;
        }
        ok.set(id, f.evidence && f.evidence.length > 300 ? { ...f, evidence: f.evidence.slice(0, 300) } : f);
      }
      if (bad.length)
        send({
          type: "error",
          code: "contract_violation",
          room,
          fatal: false,
          message: `Dropped ${bad.length} fact(s) outside this room's contract: ${bad.slice(0, 5).join(", ")}`,
        });
      for (const f of ok.values()) table.set(f.id, f);
      return [...ok.values()];
    };

    // Force room and id prefix, drop findings outside the closed vocabularies, clamp the score.
    const acceptResult = (room: AuditRoomId, r: RoomResult): RoomResult => {
      if (!r || typeof r !== "object") return failed(room, "error", "This room returned no result.");
      const findings: Finding[] = [];
      const bad: string[] = [];
      for (const raw of Array.isArray(r.findings) ? r.findings : []) {
        const id = typeof raw?.id === "string" && raw.id.startsWith(`${room}.`) ? raw.id : `${room}.${String(raw?.id ?? "finding")}`;
        const f: Finding = { ...raw, room, id };
        if (!isValidFinding(f)) {
          bad.push(id);
          continue;
        }
        let unique = id;
        for (let n = 2; findingIds.has(unique); n++) unique = `${id}#${n}`;
        findingIds.add(unique);
        findings.push({ ...f, id: unique, ...(f.evidence ? { evidence: f.evidence.slice(0, 3).map((q) => String(q).slice(0, 200)) } : {}) });
      }
      if (bad.length)
        send({
          type: "error",
          code: "contract_violation",
          room,
          fatal: false,
          message: `Dropped ${bad.length} finding(s) outside the contract: ${bad.slice(0, 5).join(", ")}`,
        });
      const outOf = typeof r.outOf === "number" && r.outOf > 0 ? r.outOf : 100;
      const score = typeof r.score === "number" && Number.isFinite(r.score) ? Math.min(outOf, Math.max(0, r.score)) : null;
      return { ...r, room, findings, score, outOf, notes: Array.isArray(r.notes) ? r.notes : [], usedLlm: !!r.usedLlm };
    };

    // Every room collects at once.
    const collects = new Map<AuditRoomId, Promise<Fact[] | null>>();
    for (const room of d.rooms) {
      send({ type: "room_started", room: room.id });
      collects.set(
        room.id,
        (async () => {
          try {
            const roomCtx = RENDERED_ROOMS.has(room.id) ? await visitorCtx : { ...ctx, rendered: visitorCtx };
            const raw = await room.collect(roomCtx);
            const facts = acceptFacts(room.id, RENDERED_ROOMS.has(room.id) && roomCtx.renderedHtml !== undefined ? asRendered(raw) : raw);
            send({ type: "facts", room: room.id, facts });
            return facts;
          } catch (err) {
            logError(`${room.id} collect`, err);
            return null;
          }
        })(),
      );
    }

    const runRoom = async (room: Room) => {
      const facts = await collects.get(room.id)!;
      if (facts === null) {
        if (room.id === "scout") resolveSite(OTHER);
        finish(room.id, failed(room.id, "error", "This room could not collect its facts."));
        return;
      }
      const site = room.id === "scout" ? null : await siteType;
      let input = facts;
      if (room.readsAllFacts) {
        await Promise.all([...collects].filter(([id]) => id !== room.id).map(([, p]) => p));
        input = [...table.values()];
      }
      let result: RoomResult;
      try {
        result = acceptResult(room.id, await room.interpret({ facts: input, siteType: site }, forStage(room.id)));
        const render = RENDERED_ROOMS.has(room.id) ? (await rendering).outcome : null;
        if (render?.status === "rendered") {
          result = {
            ...result,
            findings: result.findings.map((f) => ({ ...f, title: renderedWording(f.title), recommendation: renderedWording(f.recommendation) })),
            notes: [...result.notes.map(renderedWording), renderedNote(render.ms)],
            ...(result.degraded ? { degraded: { ...result.degraded, detail: renderedWording(result.degraded.detail) } } : {}),
          };
        } else if (render?.status === "failed" && render.reason !== RENDERER_UNAVAILABLE) {
          result = { ...result, notes: [...result.notes, renderFailedNote(render.reason)] };
        }
      } catch (err) {
        logError(`${room.id} interpret`, err);
        result = failed(room.id, "error", "This room failed while interpreting its facts.");
      }
      if (room.id === "scout") resolveSite(result.siteType ?? OTHER);
      finish(room.id, result);
    };

    await Promise.race([
      Promise.allSettled(d.rooms.map((r) => runRoom(r))),
      sleep(d.roomPhaseMs - elapsed()),
      whenAborted(opts.signal),
    ]);
    clearTimeout(scoutTimer);
    resolveSite(OTHER); // no-op when Scout already decided
    if (opts.signal.aborted) return; // the visitor left: stop spending
    for (const room of d.rooms)
      if (!closed.has(room.id)) finish(room.id, failed(room.id, "timeout", "This room did not finish before the time limit."));

    // Deliberation: code pre-pass and conflict detection, then the visible argument.
    const all = [...results.values()];
    const pre = prepass(
      all.flatMap((r) => r.findings),
      new Set(table.keys()),
    );
    const conflicts = detectConflicts(pre.findings);
    send({ type: "prepass", counts: { ...pre.counts, conflicts: conflicts.length }, dropped: pre.dropped });
    for (const conflict of conflicts) send({ type: "conflict", conflict });

    const guess = await siteType;
    const cited = (cs: Conflict[]) => {
      const ids = new Set(cs.flatMap((c) => [...c.a.factIds, ...c.b.factIds]));
      return [...table.values()].filter((f) => ids.has(f.id));
    };
    const stageBudget = () => d.runDeadlineMs + STAGE_GRACE_MS - elapsed();

    const rebuttals: Rebuttal[] = [];
    if (llm && conflicts.length && !signal.aborted) {
      const jobs = conflicts.slice(0, 2).flatMap((conflict) =>
        (["a", "b"] as const).map(async (side) => {
          const room = d.rooms.find((r) => r.id === conflict[side].room);
          if (!room?.rebut) return;
          try {
            const r = await within(
              () => room.rebut!({ conflict, side, facts: cited([conflict]), siteType: guess }, llm.forRoom(`${room.id}:rebuttal`)),
              Math.min(60_000, stageBudget()),
            );
            if (r && typeof r.text === "string" && r.text.trim()) {
              const rebuttal: Rebuttal = { ...r, conflictId: conflict.id, room: room.id, findingId: conflict[side].findingId };
              rebuttals.push(rebuttal);
              send({ type: "rebuttal", rebuttal });
            }
          } catch (err) {
            logError(`${room.id} rebuttal`, err);
          }
        }),
      );
      await Promise.allSettled(jobs);
    }

    let rulings: Ruling[] = [];
    if (conflicts.length) {
      send({ type: "room_started", room: "critic" });
      try {
        rulings = await within(() => d.critic.rule({ conflicts, rebuttals, facts: cited(conflicts), siteType: guess }, forStage("critic")), stageBudget());
        if (!Array.isArray(rulings)) throw new Error("critic returned no rulings");
      } catch (err) {
        logError("critic", err);
        rulings = codeRulings(conflicts);
      }
      for (const ruling of rulings) send({ type: "ruling", ruling });
    }

    send({ type: "room_started", room: "chair" });
    let plan;
    try {
      plan = await within(() => d.chair.plan({ findings: pre.findings, rulings, results: all, siteType: guess }, forStage("chair")), stageBudget());
      if (!plan || !Array.isArray(plan.now) || !Array.isArray(plan.next) || !Array.isArray(plan.later)) throw new Error("chair returned no plan");
    } catch (err) {
      logError("chair", err);
      plan = codePlan(pre.findings, rulings, all);
    }
    send({ type: "plan", plan: enforceNowLimit(plan) });
    send({ type: "done", llmCalls: llm?.calls() ?? 0 });
  } catch (err) {
    logError("run", err);
    send({ type: "error", code: "internal", message: "Something went wrong while running the audit.", fatal: true });
    send({ type: "done", llmCalls: llm?.calls() ?? 0 });
  } finally {
    ended = true;
    clearInterval(heartbeat);
    clearTimeout(deadlineTimer);
  }
}

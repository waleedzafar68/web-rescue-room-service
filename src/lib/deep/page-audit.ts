// One page of a deep audit (docs/ARCHITECTURE.md "Deep audits", auditing pages): the existing runAudit,
// unchanged, with the deep audit's fetch, PageSpeed and render limits and public-API memo injected.
// Returns what the job stores for the page and what the site report aggregates.

import type { ActionPlan, AuditRoomId, Fact, Finding, PsiResult, SiteTypeGuess, StreamEvent } from "@/lib/contracts";
import { buildPageContext } from "@/lib/collect/page";
import { runPsi } from "@/lib/collect/psi";
import { withPublicApiMemo, type PublicJson } from "@/lib/collect/publicApi";
import { needsRender, renderPage } from "@/lib/collect/render";
import type { Limiter } from "@/lib/limit";
import type { LlmRunClient } from "@/lib/llm";
import { runAudit, type AuditDeps } from "@/lib/pipeline";
import { chair } from "@/lib/rooms/registry";
import { redactSecrets } from "@/lib/secrets";
import type { IssueCounts, PageScores } from "./contracts";
import type { FetchImpl } from "./site-fetch";

export const PSI_SKIPPED: PsiResult = { ok: false, reason: "skipped", detail: "In a Standard deep audit Google's lab test runs on the key pages only, so it did not run on this page." };
export const LEFT_OUT_VALUE = "(left out of the saved report: too large)";
export const HEALTH_ROOMS: readonly AuditRoomId[] = ["searchability", "shield", "relevance", "content", "text-slop", "design-slop"];
export const PAGE_EVENTS_MAX_BYTES = 600_000;
const FACT_VALUE_MAX_BYTES = 8_000;
const EVIDENCE_CHARS = 300;
const UNFINISHED = "The audit of this page did not finish.";

export interface AuditPageInput {
  url: string; // the crawled, normalised final URL
  ai: boolean;
  psi: boolean;
  notice?: string;
  llm: LlmRunClient | null; // created and closed by the runner when ai; auditPage never closes it
  fetch: FetchImpl; // site.fetch
  psiLimiter: Limiter; // createLimiter(PSI_AT_ONCE) per job
  renderLimiter: Limiter; // createLimiter(DEEP_RENDERS_AT_ONCE), held by the runner singleton
  publicApiMemo: Map<string, Promise<PublicJson>>; // one per job
  signal: AbortSignal;
  deps?: Partial<AuditDeps>; // tests: rooms, critic, chair, buildPage, runPsi, render
}
export interface AuditPageOutput {
  status: "done" | "failed" | "aborted";
  error: string | null; // plain words from the fatal error event, when failed
  events: StreamEvent[]; // storedEvents(...)
  findings: Finding[]; // the chair's input (pre-pass verified), [] when the run ended early
  psiFindingIds: string[]; // ids of those findings that cite a fact whose source is "psi"
  plan: ActionPlan | null;
  scores: PageScores;
  siteType: SiteTypeGuess | null;
  health: number | null;
  issues: IssueCounts;
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? "");

// What a page keeps: no heartbeats, no screenshots or other large fact values, and no facts at all
// when the list is still too large. deriveView gives the same rooms, results, plan and fatal error.
export function storedEvents(events: StreamEvent[]): StreamEvent[] {
  const slim = (f: Fact): Fact =>
    (typeof f.value === "string" && f.value.startsWith("data:")) || bytes(f.value) > FACT_VALUE_MAX_BYTES
      ? { id: f.id, source: f.source, ...(f.label !== undefined ? { label: f.label } : {}), ...(f.evidence !== undefined ? { evidence: f.evidence.slice(0, EVIDENCE_CHARS) } : {}), value: LEFT_OUT_VALUE }
      : f;
  const out = events.filter((e) => e.type !== "heartbeat").map((e) => (e.type === "facts" ? { ...e, facts: e.facts.map(slim) } : e));
  return bytes(out) > PAGE_EVENTS_MAX_BYTES ? out.filter((e) => e.type !== "facts") : out;
}

export async function auditPage(input: AuditPageInput): Promise<AuditPageOutput> {
  const events: StreamEvent[] = [];
  let captured: Finding[] = [];
  const inner = input.deps ?? {};
  const psiFn = inner.runPsi ?? runPsi;
  const renderFn = inner.render ?? ((ctx) => renderPage({ url: ctx.finalUrl, html: ctx.html, signal: ctx.signal }, { fetch: input.fetch }));
  const chairStage = inner.chair ?? chair;
  // Test seams first; the deep audit's own limits wrap whatever does the work.
  const deps: Partial<AuditDeps> = {
    ...inner,
    buildPage: inner.buildPage ?? ((url, extras) => buildPageContext(url, extras, input.fetch)),
    runPsi: input.psi ? (url, s) => input.psiLimiter.run(() => psiFn(url, s)) : async () => PSI_SKIPPED,
    // Only a page that needs a render waits for the deep render slot.
    render: (ctx) => (needsRender(ctx.html) ? input.renderLimiter.run(() => renderFn(ctx)) : renderFn(ctx)),
    chair: {
      plan: (ci, llm) => {
        // Stored and printed in the site report: redacted like the streamed events.
        captured = JSON.parse(redactSecrets(JSON.stringify(ci.findings))) as Finding[];
        return chairStage.plan(ci, llm);
      },
    },
  };
  await withPublicApiMemo(input.publicApiMemo, () =>
    runAudit({
      url: input.url,
      mode: input.ai ? "live" : "code-only",
      notice: input.notice,
      llm: input.ai ? input.llm : null,
      signal: input.signal,
      emit: (e) => events.push(JSON.parse(redactSecrets(JSON.stringify(e))) as StreamEvent),
      deps,
    }),
  );

  const fatal = events.find((e): e is Extract<StreamEvent, { type: "error" }> => e.type === "error" && e.fatal);
  const finished = events.some((e) => e.type === "done");
  const status: AuditPageOutput["status"] = input.signal.aborted ? "aborted" : fatal ? "failed" : finished ? "done" : "failed";
  const psiFacts = new Set(events.flatMap((e) => (e.type === "facts" ? e.facts.filter((f) => f.source === "psi").map((f) => f.id) : [])));
  const scores: PageScores = {};
  let siteType: SiteTypeGuess | null = null;
  for (const e of events) {
    if (e.type !== "room_finished") continue;
    const r = e.result;
    if (r.room === "scout") {
      siteType = r.siteType ?? null;
      continue;
    }
    if (typeof r.score === "number") scores[r.room] = { score: r.score, outOf: r.outOf, ...(r.grade ? { grade: r.grade } : {}), label: r.scoreLabel };
  }
  const healthy = HEALTH_ROOMS.flatMap((room) => {
    const s = scores[room];
    return s ? [Math.floor((s.score * 100) / s.outOf)] : []; // not score / outOf * 100: 57 / 100 * 100 is 56.99...
  });
  const issues: IssueCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of captured)
    if ((f.kind === "issue" || f.kind === "needs-input") && f.status === "measured" && f.severity !== "info") issues[f.severity]++;
  const plan = events.find((e): e is Extract<StreamEvent, { type: "plan" }> => e.type === "plan")?.plan ?? null;
  return {
    status,
    error: status === "failed" ? (fatal?.message ?? UNFINISHED) : null,
    events: storedEvents(events),
    findings: captured,
    psiFindingIds: captured.filter((f) => f.factIds.some((id) => psiFacts.has(id))).map((f) => f.id),
    plan,
    scores,
    siteType,
    health: healthy.length ? Math.floor(healthy.reduce((a, b) => a + b, 0) / healthy.length) : null,
    issues,
  };
}

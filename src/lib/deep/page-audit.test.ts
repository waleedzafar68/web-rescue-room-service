import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveView } from "@/app/_ui/view";
import type { ChairStage, Fact, Finding, LlmClient, PsiResult, Room, RoomResult, StreamEvent } from "@/lib/contracts";
import { createLimiter, type Limiter } from "@/lib/limit";
import { createLlmClient } from "@/lib/llm";
import type { AuditDeps } from "@/lib/pipeline";
import { critic } from "@/lib/rooms/registry";
import { room as shield } from "@/lib/rooms/shield";
import { fakePageContext, samplePsi } from "@/lib/testing";
import { aggregate } from "./aggregate";
import { auditPage, LEFT_OUT_VALUE, PAGE_EVENTS_MAX_BYTES, PSI_SKIPPED, storedEvents, type AuditPageInput } from "./page-audit";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const result = (room: RoomResult["room"], score: number | null, over: Partial<RoomResult> = {}): RoomResult => ({
  room,
  score,
  outOf: 100,
  scoreLabel: `${room} label (detail)`,
  working: null,
  findings: [],
  notes: [],
  usedLlm: false,
  ...over,
});
const finding = (room: Finding["room"], id: string, factIds: string[], over: Partial<Finding> = {}): Finding => ({
  id,
  room,
  kind: "issue",
  title: id,
  severity: "high",
  status: "measured",
  confidence: "confirmed",
  factIds,
  target: "hero_image",
  action: "change",
  effort: "hours",
  impact: "medium",
  recommendation: "Change it.",
  ...over,
});

// Rooms that record what they were given.
function rooms(seen: { psi?: PsiResult; llm?: (LlmClient | undefined)[] } = {}): Room[] {
  const llm = (seen.llm ??= []);
  return [
    { id: "scout", collect: async () => [{ id: "scout.x", value: 1, source: "html" }], interpret: async (_i, l) => (llm.push(l), result("scout", null, { siteType: { type: "saas-software", confidence: "high", signals: [] } })) },
    {
      id: "speed",
      collect: async (ctx) => {
        seen.psi = await ctx.psi;
        return [{ id: "psi.performance_score", value: 40, source: "psi" }];
      },
      interpret: async () => result("speed", 40, { findings: [finding("speed", "speed.slow", ["psi.performance_score"])] }),
    },
    { id: "access", collect: async () => [{ id: "a11y.x", value: 1, source: "html" }], interpret: async () => result("access", 10) },
    {
      id: "searchability",
      collect: async () => [{ id: "seo.title", value: "Hi", source: "html" }],
      interpret: async () =>
        result("searchability", 81, {
          findings: [finding("searchability", "searchability.title", ["seo.title"], { target: "title_tag", severity: "medium" }), finding("searchability", "searchability.ok", ["seo.title"], { kind: "strength", target: "title_tag", severity: "info" })],
        }),
    },
    { id: "shield", collect: async () => [{ id: "hdr.https", value: true, source: "headers" }], interpret: async () => result("shield", 60, { grade: "C" }) },
  ];
}

const chairSpy = (): ChairStage & { inputs: Finding[][] } => {
  const inputs: Finding[][] = [];
  return {
    inputs,
    async plan(ci) {
      inputs.push(ci.findings);
      return { now: [], next: [], later: [], summary: "This audit read one page, once.", verdict: "needs-work", working: [], by: "code" };
    },
  };
};

function input(over: Partial<AuditPageInput> = {}, deps: Partial<AuditDeps> = {}): AuditPageInput {
  return {
    url: "https://shop.example/",
    ai: false,
    psi: false,
    llm: null,
    fetch: async () => {
      throw new Error("no network in tests");
    },
    psiLimiter: createLimiter(2),
    renderLimiter: createLimiter(1),
    publicApiMemo: new Map(),
    signal: new AbortController().signal,
    deps: {
      rooms: rooms(),
      critic,
      chair: chairSpy(),
      buildPage: async (url, extras) => ({ ok: true, ctx: { ...fakePageContext({ url }), psi: extras.psi, siteType: extras.siteType, signal: extras.signal } }),
      runPsi: async () => samplePsi(),
      render: async () => ({ outcome: { status: "not-needed" } }),
      roomPhaseMs: 2_000,
      runDeadlineMs: 5_000,
      heartbeatMs: 50,
      ...deps,
    },
    ...over,
  };
}

describe("auditPage", () => {
  it("runs a code-only page with no model client and the given notice", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const seen: { llm?: (LlmClient | undefined)[] } = {};
    const client = createLlmClient({ profile: { rooms: "deepseek-flash", judge: "deepseek-flash" } });
    const close = vi.spyOn(client, "close");
    const out = await auditPage(input({ llm: client, notice: "Code checks only here." }, { rooms: rooms(seen) }));
    const run = out.events[0] as Extract<StreamEvent, { type: "run" }>;
    expect(run).toMatchObject({ type: "run", mode: "code-only", notice: "Code checks only here." });
    expect(seen.llm).toEqual([undefined]);
    expect(out.status).toBe("done");
    expect(close).not.toHaveBeenCalled(); // the runner closes it
  });

  it("gives a Standard non-key page PSI_SKIPPED, and runs PageSpeed through the limiter on a key page", async () => {
    const seen: { psi?: PsiResult } = {};
    const runPsi = vi.fn(async () => samplePsi());
    await auditPage(input({ psi: false }, { rooms: rooms(seen), runPsi }));
    expect(seen.psi).toEqual(PSI_SKIPPED);
    expect(runPsi).not.toHaveBeenCalled();
    const limiter: Limiter = createLimiter(2);
    const run = vi.spyOn(limiter, "run");
    await auditPage(input({ psi: true, psiLimiter: limiter }, { rooms: rooms(seen), runPsi }));
    expect(runPsi).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(seen.psi).toMatchObject({ ok: true });
  });

  it("never waits on the render slot for a page that needs no render", async () => {
    const renderLimiter = createLimiter(1);
    void renderLimiter.run(() => new Promise(() => undefined)); // held for ever
    const out = await auditPage(input({ renderLimiter }));
    expect(out.status).toBe("done");
  });

  it("captures the chair's input, the findings resting on Google's test, scores with labels and health", async () => {
    const chair = chairSpy();
    const out = await auditPage(input({ psi: true }, { chair }));
    expect(chair.inputs).toHaveLength(1);
    expect(out.findings.map((f) => f.id).sort()).toEqual(["searchability.ok", "searchability.title", "speed.slow"]);
    expect(out.psiFindingIds).toEqual(["speed.slow"]);
    expect(out.scores.searchability).toEqual({ score: 81, outOf: 100, label: "searchability label (detail)" });
    expect(out.scores.shield).toEqual({ score: 60, outOf: 100, grade: "C", label: "shield label (detail)" });
    expect(out.scores.scout).toBeUndefined();
    expect(out.health).toBe(70); // searchability 81 and shield 60; Speed and Access are left out
    expect(out.issues).toEqual({ critical: 0, high: 1, medium: 1, low: 0 });
    expect(out.siteType).toMatchObject({ type: "saas-software" });
    expect(out.plan).toMatchObject({ verdict: "needs-work" });
  });

  it("stores findings with secret-shaped quotes redacted, so the site report never prints them", async () => {
    const key = "AKIAABCDEFGHIJKLMNOP";
    const leaky: Room = {
      id: "searchability",
      collect: async () => [{ id: "seo.title", value: `Hi ${key}`, source: "html" }],
      interpret: async () => result("searchability", 50, { findings: [finding("searchability", "searchability.quote", ["seo.title"], { target: "title_tag", evidence: [`Use key ${key} to sign in`] })] }),
    };
    const out = await auditPage(input({}, { rooms: [leaky] }));
    expect(JSON.stringify(out.findings)).not.toContain(key);
    expect(JSON.stringify(out.events)).not.toContain(key); // the stored events, as the page view reads them
    expect(out.findings[0].evidence?.[0]).toContain("[redacted AWS access key id]");
    const agg = aggregate({ pages: [{ idx: 0, url: "https://shop.example/", findings: out.findings, psi: false, psiFindingIds: [], scores: out.scores, health: out.health, siteType: null }], homeIdx: 0 });
    expect(JSON.stringify(agg.issues)).not.toContain(key);
  });

  it("reports an unreachable page as failed with its message, and an aborted one as aborted", async () => {
    const out = await auditPage(input({}, { buildPage: async () => ({ ok: false, reason: "status", message: "The page answered with HTTP 404 instead of a normal page, so it was not scored." }) }));
    expect(out).toMatchObject({ status: "failed", error: "The page answered with HTTP 404 instead of a normal page, so it was not scored.", findings: [], plan: null });
    const ctl = new AbortController();
    ctl.abort();
    expect((await auditPage(input({ signal: ctl.signal }))).status).toBe("aborted");
  });

  it("asks DNS-over-HTTPS once per site inside one memo scope", async () => {
    let doh = 0;
    vi.stubGlobal("fetch", async (u: URL | string) => {
      const host = new URL(String(u)).hostname;
      if (host === "dns.google" || host === "cloudflare-dns.com") doh++;
      return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });
    });
    const page = (memo: AuditPageInput["publicApiMemo"]) =>
      auditPage(
        input(
          { url: "https://www.webrescue-fixture.org/", publicApiMemo: memo },
          { rooms: [shield], buildPage: async (url, extras) => ({ ok: true, ctx: { ...fakePageContext({ url }), psi: extras.psi, siteType: extras.siteType, signal: extras.signal } }) },
        ),
      );
    const memo = new Map();
    await page(memo);
    const once = doh;
    expect(once).toBeGreaterThan(0);
    await page(memo);
    expect(doh).toBe(once);
    doh = 0;
    await page(new Map());
    await page(new Map());
    expect(doh).toBe(2 * once);
  });
});

describe("storedEvents", () => {
  const facts = (list: Fact[]): StreamEvent => ({ type: "facts", t: 1, room: "speed", facts: list });
  const base: StreamEvent[] = [
    { type: "run", t: 0, runId: "r", url: "https://shop.example/", mode: "code-only", rooms: [{ id: "speed", title: "Speed" }], startedAt: "2030-01-01T00:00:00.000Z", recorded: null },
    { type: "heartbeat", t: 1 },
    { type: "room_finished", t: 2, room: "speed", result: result("speed", 40) },
    { type: "plan", t: 3, plan: { now: [], next: [], later: [], summary: "s", verdict: "needs-work", working: [], by: "code" } },
    { type: "error", t: 3, code: "deadline", message: "late", fatal: false },
    { type: "done", t: 4, llmCalls: 0 },
  ];

  it("drops heartbeats and leaves screenshots and large values out, with the same view", () => {
    const events = [
      ...base.slice(0, 2),
      facts([
        { id: "psi.screenshot", value: "data:image/jpeg;base64,AAAA", source: "psi", label: "Screenshot", evidence: "x".repeat(400) },
        { id: "psi.items", value: "y".repeat(9_000), source: "psi" },
        { id: "psi.lcp_ms", value: 2_400, source: "psi" },
      ]),
      ...base.slice(2),
    ];
    const kept = storedEvents(events);
    expect(kept.some((e) => e.type === "heartbeat")).toBe(false);
    const f = (kept.find((e) => e.type === "facts") as Extract<StreamEvent, { type: "facts" }>).facts;
    expect(f[0]).toEqual({ id: "psi.screenshot", source: "psi", label: "Screenshot", evidence: "x".repeat(300), value: LEFT_OUT_VALUE });
    expect(f[1].value).toBe(LEFT_OUT_VALUE);
    expect(f[2].value).toBe(2_400);
    const [a, b] = [deriveView(events), deriveView(kept)];
    expect(b.rooms.map((r) => r.result)).toEqual(a.rooms.map((r) => r.result));
    expect(b.plan).toEqual(a.plan);
    expect(b.fatal).toEqual(a.fatal);
  });

  it("drops every facts event when the list is still too large", () => {
    const big = Array.from({ length: 100 }, (_, i): Fact => ({ id: `psi.f${i}`, value: "z".repeat(7_000), source: "psi" }));
    const events = [...base.slice(0, 2), facts(big), ...base.slice(2)];
    const kept = storedEvents(events);
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThan(PAGE_EVENTS_MAX_BYTES);
    expect(kept.some((e) => e.type === "facts")).toBe(false);
    expect(deriveView(kept).rooms.map((r) => r.result)).toEqual(deriveView(events).rooms.map((r) => r.result));
    expect(deriveView(kept).plan).toEqual(deriveView(events).plan);
  });
});

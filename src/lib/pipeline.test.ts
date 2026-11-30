import { describe, expect, it, vi } from "vitest";
import { FACT_PREFIXES, ROOM_IDS, type AuditRoomId, type Fact, type Finding, type PageContext, type Room, type RoomResult, type SiteTypeGuess, type StreamEvent } from "./contracts";
import { RENDERER_UNAVAILABLE, type Rendered } from "./collect/render";
import { createLlmClient } from "./llm";
import { RENDERED_ROOMS, runAudit, type AuditDeps } from "./pipeline";
import { critic, chair } from "./rooms/registry";
import { fakePageContext, samplePsi } from "./testing";

function result(room: RoomResult["room"], findings: Finding[] = []): RoomResult {
  return { room, score: 80, outOf: 100, scoreLabel: "test", working: null, findings, notes: [], usedLlm: false };
}

function finding(room: Finding["room"], id: string, over: Partial<Finding>): Finding {
  return {
    id,
    room,
    kind: "issue",
    title: id,
    severity: "medium",
    status: "measured",
    confidence: "confirmed",
    factIds: [],
    target: "hero_image",
    action: "change",
    effort: "hours",
    impact: "medium",
    recommendation: "Change it.",
    ...over,
  };
}

const LOCAL: SiteTypeGuess = { type: "local-services", subtype: "clinic", confidence: "high", signals: ["Dentist schema"] };

function deps(rooms: Room[], over: Partial<AuditDeps> = {}): Partial<AuditDeps> {
  return {
    rooms,
    critic,
    chair,
    buildPage: async (url, extras) => ({ ok: true, ctx: { ...fakePageContext({ url }), psi: extras.psi, siteType: extras.siteType, signal: extras.signal } }),
    runPsi: async () => samplePsi(),
    render: async () => ({ outcome: { status: "not-needed" } }),
    roomPhaseMs: 500,
    runDeadlineMs: 5_000,
    heartbeatMs: 100,
    ...over,
  };
}

async function collect(rooms: Room[], over: Partial<AuditDeps> = {}, signal = new AbortController().signal): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  await runAudit({ url: "https://shop.example/", mode: "code-only", signal, emit: (e) => events.push(e), deps: deps(rooms, over) });
  return events;
}

describe("runAudit", () => {
  it("streams a whole run, isolates failures and enforces the contracts", async () => {
    let seenSite: SiteTypeGuess | null = null;
    let coachFacts: Fact[] = [];
    const rooms: Room[] = [
      {
        id: "scout",
        collect: async () => [{ id: "scout.schema_types", value: ["Dentist"], source: "html" }],
        interpret: async () => ({ ...result("scout"), score: null, siteType: LOCAL }),
      },
      {
        id: "searchability",
        collect: async () => [
          { id: "seo.title", value: "Hi", source: "html" },
          { id: "hdr.not_mine", value: true, source: "headers" },
        ],
        interpret: async ({ siteType }) => {
          seenSite = siteType;
          return result("searchability", [
            finding("searchability", "searchability.title", { target: "title_tag", factIds: ["seo.title"] }),
            finding("searchability", "searchability.bad", { target: "vibes" as Finding["target"], factIds: ["seo.title"] }),
            finding("searchability", "searchability.ghost", { target: "meta_description", factIds: ["seo.never_emitted"] }),
          ]);
        },
      },
      {
        id: "speed",
        collect: async (ctx) => {
          const psi = await ctx.psi;
          return [{ id: "psi.performance_score", value: psi.ok ? (psi.categories.performance?.score ?? null) : null, source: "psi" }];
        },
        interpret: async () => result("speed", [finding("speed", "hero", { severity: "high", factIds: ["psi.performance_score"] })]),
      },
      {
        id: "design-slop",
        collect: async () => [{ id: "dslop.hero_src", value: "/hero-image.jpg", source: "html" }],
        interpret: async () => result("design-slop", [finding("design-slop", "design-slop.hero", { factIds: ["dslop.hero_src"] })]),
      },
      {
        id: "shield",
        collect: async () => {
          throw new Error("boom with sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc");
        },
        interpret: async () => result("shield"),
      },
      { id: "access", collect: async () => [], interpret: () => new Promise<RoomResult>(() => undefined) },
      {
        id: "coach",
        readsAllFacts: true,
        collect: async () => [{ id: "coach.playbook", value: "local-services", source: "playbook" }],
        interpret: async ({ facts }) => {
          coachFacts = facts;
          return result("coach");
        },
      },
    ];
    const events = await collect(rooms);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("run");
    expect(types.at(-1)).toBe("done");
    expect(events.every((e, i) => i === 0 || e.t >= events[i - 1].t)).toBe(true);

    const finished = Object.fromEntries(events.flatMap((e) => (e.type === "room_finished" ? [[e.room, e.result]] : [])));
    expect(Object.keys(finished).sort()).toEqual(["access", "coach", "design-slop", "scout", "searchability", "shield", "speed"]);
    expect(finished.shield.degraded).toMatchObject({ reason: "error" });
    expect(finished.access.degraded).toMatchObject({ reason: "timeout" });
    expect(finished.speed.findings[0].id).toBe("speed.hero"); // prefixed by the pipeline
    expect(finished.searchability.findings.map((f: Finding) => f.id)).toEqual(["searchability.title", "searchability.ghost"]);

    expect(seenSite).toEqual(LOCAL);
    expect(coachFacts.map((f) => f.id)).toEqual(expect.arrayContaining(["seo.title", "psi.performance_score", "coach.playbook"]));

    const violations = events.filter((e) => e.type === "error" && e.code === "contract_violation");
    expect(violations).toHaveLength(2);
    expect(JSON.stringify(violations)).toContain("hdr.not_mine");

    const pre = events.find((e) => e.type === "prepass");
    expect(pre).toMatchObject({ counts: { dropped: 1, conflicts: 1 } }); // searchability.ghost had no recorded fact
    const conflict = events.find((e) => e.type === "conflict");
    expect(conflict).toMatchObject({ conflict: { source: "table", a: { room: "design-slop" }, b: { room: "speed" } } });
    expect(events.find((e) => e.type === "ruling")).toMatchObject({ ruling: { by: "code", outcome: "compromise" } }); // the hero_image table rule is a compromise
    const plan = events.find((e) => e.type === "plan");
    if (plan?.type !== "plan") throw new Error("no plan");
    expect(plan.plan.now.length).toBeLessThanOrEqual(3);
    expect(events.find((e) => e.type === "run")).toMatchObject({ mode: "code-only" });
  });

  it("sends the run's usage summary just before done when it has an LLM client", async () => {
    const events: StreamEvent[] = [];
    vi.stubEnv("DEEPSEEK_API_KEY", ""); // never a real provider call from a test
    const llm = createLlmClient({ profile: { rooms: "deepseek-flash", judge: "deepseek-flash" } });
    vi.unstubAllEnvs();
    await runAudit({ url: "https://shop.example/", mode: "live", llm, signal: new AbortController().signal, emit: (e) => events.push(e), deps: deps([]) });
    expect(events.slice(-2).map((e) => e.type)).toEqual(["usage", "done"]);
    expect(events.at(-2)).toMatchObject({ usage: { calls: 0, totalUsd: 0, profile: { rooms: "deepseek-flash" } } });
    expect(events.find((e) => e.type === "run")).toMatchObject({ mode: "code-only" });
  });

  it("ends an unreachable page with one fatal error and no rooms", async () => {
    const events = await collect([], {
      buildPage: async () => ({ ok: false, reason: "status", message: "The page answered with HTTP 404.", status: 404 }),
    });
    expect(events.map((e) => e.type)).toEqual(["run", "error", "done"]);
    expect(events[1]).toMatchObject({ code: "unreachable", fatal: true });
  });

  it("stops without a plan when the visitor leaves", async () => {
    const ac = new AbortController();
    const slow: Room = { id: "speed", collect: async () => [], interpret: () => new Promise(() => undefined) };
    const pending = collect([slow], { roomPhaseMs: 10_000 }, ac.signal);
    setTimeout(() => ac.abort(), 50);
    const events = await pending;
    expect(events.some((e) => e.type === "plan")).toBe(false);
  });

  describe("JavaScript rendering", () => {
    const AUDIT_IDS = ROOM_IDS.filter((id): id is AuditRoomId => id !== "critic" && id !== "chair");
    const RENDERED_HTML = '<html><body><div id="root"><h1>Rendered</h1></div></body></html>';

    // One fake room per id: it records the context it was given and reports one html fact and one note.
    function recordingRooms(seen: Map<AuditRoomId, PageContext>): Room[] {
      return AUDIT_IDS.map((id) => ({
        id,
        collect: async (ctx) => {
          seen.set(id, ctx);
          return [{ id: `${FACT_PREFIXES[id][0]}.words`, value: 3, source: "html", label: "Words of text in the server HTML" }];
        },
        interpret: async () => ({ ...result(id), notes: ["Not enough text to judge: the server HTML shows 3 words before JavaScript runs."] }),
      }));
    }

    async function run(rendered: Rendered) {
      const seen = new Map<AuditRoomId, PageContext>();
      const render = vi.fn(async () => rendered);
      const events = await collect(recordingRooms(seen), { render, roomPhaseMs: 2_000 });
      const facts = Object.fromEntries(events.flatMap((e) => (e.type === "facts" ? [[e.room, e.facts[0]]] : [])));
      const results = Object.fromEntries(events.flatMap((e) => (e.type === "room_finished" ? [[e.room, e.result]] : [])));
      return { seen, render, facts, results };
    }

    it("gives every room the rendered page, and relabels and notes it only for the rooms that judge what a visitor sees", async () => {
      const { seen, render, facts, results } = await run({ outcome: { status: "rendered", ms: 1234 }, html: RENDERED_HTML });
      expect(render).toHaveBeenCalledTimes(1);
      expect([...RENDERED_ROOMS].sort()).toEqual(["access", "coach", "content", "design-slop", "relevance", "scout", "text-slop"]);
      for (const id of AUDIT_IDS) {
        const visitor = RENDERED_ROOMS.has(id);
        // Searchability, Shield and Speed read it for some checks and label those facts themselves.
        const c = seen.get(id)!;
        expect((await (c.rendered ?? c)).renderedHtml, id).toBe(RENDERED_HTML);
        expect(facts[id], id).toMatchObject(
          visitor ? { source: "rendered", label: "Words of text in the rendered page" } : { source: "html", label: "Words of text in the server HTML" },
        );
        expect(results[id].notes, id).toEqual(
          visitor
            ? [
                "Not enough text to judge: the rendered page shows 3 words after JavaScript ran.",
                "The server sent an empty app shell, so this room read the page after its JavaScript ran (1.2 s), as a visitor's browser shows it.",
              ]
            : ["Not enough text to judge: the server HTML shows 3 words before JavaScript runs."],
        );
      }
    });

    it("starts Searchability, Shield and Speed before the render settles, so their server-side fetches do not wait", async () => {
      const started: AuditRoomId[] = [];
      const rooms: Room[] = AUDIT_IDS.map((id) => ({
        id,
        collect: async (ctx) => {
          started.push(id);
          await (ctx.rendered ?? ctx);
          return [];
        },
        interpret: async () => result(id),
      }));
      let release: ((r: Rendered) => void) | undefined;
      const pending = collect(rooms, { render: () => new Promise<Rendered>((r) => (release = r)), roomPhaseMs: 2_000 });
      await vi.waitFor(() => expect(release).toBeDefined());
      await new Promise((r) => setTimeout(r, 20));
      expect([...started].sort()).toEqual(["searchability", "shield", "speed"]);
      release!({ outcome: { status: "rendered", ms: 1 }, html: RENDERED_HTML });
      await pending;
      expect(started).toHaveLength(AUDIT_IDS.length);
    });

    it("keeps the not-enough-text path and adds the reason when a needed render failed", async () => {
      const { seen, results } = await run({ outcome: { status: "failed", reason: "the page did not finish within 15 seconds", ms: 15_000 } });
      expect(seen.get("text-slop")?.renderedHtml).toBeUndefined();
      expect(results["text-slop"].notes).toEqual([
        "Not enough text to judge: the server HTML shows 3 words before JavaScript runs.",
        "The server sent an empty app shell, and running its JavaScript failed (the page did not finish within 15 seconds), so this room read the server HTML only.",
      ]);
      expect(results.searchability.notes).toEqual(["Not enough text to judge: the server HTML shows 3 words before JavaScript runs."]);
    });

    it("runs exactly as before when the renderer is unavailable", async () => {
      const strip = (r: Awaited<ReturnType<typeof run>>) => ({ facts: r.facts, results: r.results, html: [...r.seen.values()].map((c) => c.renderedHtml) });
      const before = strip(await run({ outcome: { status: "not-needed" } }));
      const unavailable = strip(await run({ outcome: { status: "failed", reason: RENDERER_UNAVAILABLE, ms: 0 } }));
      expect(unavailable).toEqual(before);
      expect(before.html.every((h) => h === undefined)).toBe(true);
    });
  });
});

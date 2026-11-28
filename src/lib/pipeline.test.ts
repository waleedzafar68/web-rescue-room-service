import { describe, expect, it, vi } from "vitest";
import type { Fact, Finding, Room, RoomResult, SiteTypeGuess, StreamEvent } from "./contracts";
import { createLlmClient } from "./llm";
import { runAudit, type AuditDeps } from "./pipeline";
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
});

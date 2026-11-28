import { describe, expect, it } from "vitest";
import type { ActionPlan, CompareStreamEvent, PlanItem, StreamEvent } from "@/lib/contracts";
import type { ModelId } from "@/lib/models";
import { RECORDED_RUNS } from "@/lib/recorded";
import { agreedNow, deriveCompare } from "./compare-view";
import { auditCostRange, deriveView, usageLine } from "./view";

const events = RECORDED_RUNS[0].events;
const item = (findingId: string): PlanItem => ({ ...events.flatMap((e) => (e.type === "plan" ? e.plan.now : []))[0], findingId });
const withNow = (ids: string[]): StreamEvent[] =>
  events.map((e) => (e.type === "plan" ? { ...e, plan: { ...e.plan, now: ids.map(item) } satisfies ActionPlan } : e));
const tag = (model: ModelId, es: StreamEvent[]): CompareStreamEvent[] => es.map((e) => ({ ...e, model }));
// Interleave two streams the way parallel runs arrive: alternating lines.
const interleave = (a: CompareStreamEvent[], b: CompareStreamEvent[]) => Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).flat().filter(Boolean);

describe("deriveCompare", () => {
  it("demultiplexes interleaved runs into one column per model, in the order asked", () => {
    const flash = tag("deepseek-flash", withNow(["shield.csp_missing", "speed.lcp_slow"]));
    const sonnet = tag("claude-sonnet-5-5", withNow(["speed.lcp_slow", "access.alt_missing"]));
    const cv = deriveCompare(interleave(sonnet, flash), ["deepseek-flash", "claude-sonnet-5-5"]);
    expect(cv.refusal).toBeNull();
    expect(cv.columns.map((c) => c.model)).toEqual(["deepseek-flash", "claude-sonnet-5-5"]);
    // Each column is exactly the single-model view of its own events.
    expect(cv.columns[0].view.rooms).toEqual(deriveView(withNow(["shield.csp_missing", "speed.lcp_slow"])).rooms);
    expect(cv.columns.every((c) => c.settled)).toBe(true);
    expect([...cv.agreed!]).toEqual(["speed.lcp_slow"]);
  });

  it("holds the agreement back until every column has settled", () => {
    const flash = tag("deepseek-flash", withNow(["speed.lcp_slow"]));
    const sonnet = tag("claude-sonnet-5-5", withNow(["speed.lcp_slow"])).filter((e) => e.type !== "done");
    const cv = deriveCompare([...flash, ...sonnet], ["deepseek-flash", "claude-sonnet-5-5"]);
    expect(cv.columns.map((c) => c.settled)).toEqual([true, false]);
    expect(cv.agreed).toBeNull();
  });

  it("treats an event without a model as a refusal of the whole comparison", () => {
    const refusal: CompareStreamEvent = { type: "error", t: 0, code: "quota_exceeded", message: "limit is 5 a day", fatal: true };
    const cv = deriveCompare([refusal], ["deepseek-flash", "claude-opus-5-5"]);
    expect(cv.refusal?.code).toBe("quota_exceeded");
    expect(cv.columns.every((c) => c.view.run === null && !c.settled)).toBe(true);
    expect(cv.agreed).toBeNull();
  });

  it("settles a column that stopped on a fatal error, and leaves its plan out of the agreement", () => {
    const flash = tag("deepseek-flash", withNow(["speed.lcp_slow", "shield.csp_missing"]));
    const pro = tag("deepseek-v4-pro", withNow(["shield.csp_missing"]));
    const dead = tag("claude-opus-5-5", [events[0], { type: "error", t: 1, code: "unreachable", message: "gone", fatal: true }]);
    const cv = deriveCompare([...flash, ...pro, ...dead], ["deepseek-flash", "deepseek-v4-pro", "claude-opus-5-5"]);
    expect(cv.columns[2].settled).toBe(true);
    expect([...cv.agreed!]).toEqual(["shield.csp_missing"]);
  });
});

describe("agreedNow", () => {
  it("needs at least two plans", () => {
    expect(agreedNow([deriveView(withNow(["speed.lcp_slow"]))]).size).toBe(0);
  });
  it("is empty when the NOW bands share nothing", () => {
    expect(agreedNow([deriveView(withNow(["a.x"])), deriveView(withNow(["b.y"]))]).size).toBe(0);
  });
});

describe("cost and usage", () => {
  it("gives a typical cost below the worst-case reservation, dearer for dearer models", () => {
    const flash = auditCostRange({ rooms: "deepseek-flash", judge: "deepseek-flash" });
    const opus = auditCostRange({ rooms: "claude-opus-5-5", judge: "claude-opus-5-5" });
    expect(flash.low).toBeGreaterThan(0);
    expect(flash.low).toBeLessThan(flash.high);
    expect(opus.high).toBeCloseTo(1.624, 3);
    expect(opus.low).toBeGreaterThan(flash.high);
  });

  it("reads cost, calls and failed calls from the usage event", () => {
    const record = { label: "content", role: "rooms", model: "deepseek-flash", servedBy: "deepseek-flash", at: "", latencyMs: 1, usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, costUsd: 0.001 } as const;
    const usage = {
      profile: { rooms: "deepseek-flash", judge: "deepseek-flash" },
      budgetUsd: 0.07,
      totalUsd: 0.002,
      calls: 2,
      byRole: { rooms: { model: "deepseek-flash", calls: 2, costUsd: 0.002, inputTokens: 2, outputTokens: 2 }, judge: { model: "deepseek-flash", calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 } },
      records: [
        { ...record, outcome: "ok" },
        { ...record, outcome: "timeout" },
      ],
    } as const;
    const v = deriveView([...events.slice(0, -1), { type: "usage", t: 42_000, usage: structuredClone(usage) as never }, { type: "done", t: 42_000, llmCalls: 2 }]);
    expect(usageLine(v)).toEqual({ usd: 0.002, calls: 2, failed: 1, ms: 42_000 });
    expect(usageLine(deriveView(events.filter((e) => e.type !== "usage")))).toBeNull();
  });
});

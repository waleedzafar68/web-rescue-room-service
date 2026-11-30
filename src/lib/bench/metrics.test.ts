import { describe, expect, it } from "vitest";
import type { CompareStreamEvent, RoomResult } from "../contracts";
import { finding, fixtureRun } from "./fixtures";
import { jaccard, nowOverlap, percentile, runMetrics, splitByEntry, summarise } from "./metrics";

describe("runMetrics", () => {
  const messy = runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "messy"));
  const clean = runMetrics("claude-sonnet-5-5", fixtureRun("claude-sonnet-5-5", "clean"));

  it("flags fact ids that are not in the run's facts, in findings and rulings", () => {
    expect(messy.badFactIds).toEqual(["content.thin: content.invented_fact", "conflict.1: psi.made_up"]);
    expect(clean.badFactIds).toEqual([]);
  });

  it("flags quotes that are not verbatim in any fact, only in rooms that used the model", () => {
    // "We invented this" sits in the speed room, which fell back to code after the refusal.
    expect(messy.unverbatimQuotes).toEqual(["content.thin: Our award-winning team since 1990"]);
    expect(clean.unverbatimQuotes).toEqual([]); // whitespace differences still count as verbatim
  });

  it("counts logical calls, first-try validity, the retry, the refusal and the timeout", () => {
    // content (invalid then ok), speed (refused), access (timeout), critic (ok), chair (schema rejected then ok)
    expect(messy).toMatchObject({ calls: 5, answeredCalls: 3, firstTryValid: 2, retried: 1 });
    expect(messy.outcomes).toEqual({ invalid_output: 1, ok: 3, refused: 1, timeout: 1, schema_rejected: 1 });
    expect(clean).toMatchObject({ calls: 4, answeredCalls: 4, firstTryValid: 4, retried: 0 });
  });

  it("reads rooms, latency, tokens, cost, rulings and the plan", () => {
    expect(messy).toMatchObject({ rooms: 2, roomsAi: 1, completed: true, conflicts: 1, rulings: 1, criticRulings: 1, planByChair: true });
    expect(messy.latencyMs.rooms).toEqual([3000, 2000, 500, 60000]);
    expect(messy.latencyMs.judge).toEqual([8000, 100, 9000]);
    expect(messy.inputTokens).toBe(7000);
    expect(messy.outputTokens).toBe(1400);
    expect(messy.costUsd).toBeCloseTo(0.007);
    expect(messy.nowIds).toEqual(["content.thin", "speed.hero"]);
    expect(messy).toMatchObject({ entry: "deepseek-flash", profile: { rooms: "deepseek-flash", judge: "deepseek-flash" }, durationMs: 7 });
  });

  it("lists rooms the models left on code and rooms that timed out, not site-side gaps", () => {
    expect(messy.degraded).toEqual(["speed: llm_unavailable"]);
    expect(clean.degraded).toEqual([]);
    const left = (room: RoomResult["room"], reason: "timeout" | "psi_unavailable"): CompareStreamEvent => ({
      type: "room_finished",
      t: 9,
      room,
      entry: "deepseek",
      result: { room, score: null, outOf: 100, scoreLabel: "x", working: null, findings: [], notes: [], usedLlm: false, degraded: { reason, detail: "d" } },
    });
    const late = left("access", "timeout");
    const psi = left("speed", "psi_unavailable");
    const m = runMetrics("deepseek", [...fixtureRun("deepseek-flash", "clean", undefined, "", "deepseek"), late, psi]);
    expect(m).toMatchObject({ entry: "deepseek", timedOut: ["access"], degraded: [] });
  });

  it("marks a run without done as incomplete", () => {
    const events = fixtureRun("deepseek-flash", "clean").filter((e) => e.type !== "done");
    expect(runMetrics("deepseek-flash", events).completed).toBe(false);
  });
});

describe("summaries", () => {
  it("splits an interleaved compare stream by entry", () => {
    const a = fixtureRun("deepseek-flash", "clean", undefined, "", "deepseek");
    const b = fixtureRun("claude-opus-5-5", "clean", undefined, "", "all-opus");
    const mixed = a.flatMap((e, i) => [e, b[i]]);
    const by = splitByEntry([{ type: "error", t: 0, code: "quota_exceeded", message: "m", fatal: true }, ...mixed]);
    expect(Object.keys(by)).toEqual(["deepseek", "all-opus"]);
    expect(by["deepseek"]).toEqual(a);
  });

  it("aggregates rates and nearest-rank percentiles per model", () => {
    const s = summarise("deepseek-flash", [runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "messy")), runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "clean"))]);
    expect(s).toMatchObject({ audits: 2, completed: 2, refusals: 1, timeouts: 1, invalidOutputs: 1, schemaRejected: 1, badFactIds: 2, unverbatimQuotes: 1, degradedRooms: 1, timedOutRooms: 0 });
    expect(s.totalUsd).toBeCloseTo(0.007 + 0.004);
    expect(s.durationMsPerAudit).toBe(7);
    expect(s.aiRoomRate).toBeCloseTo(3 / 4);
    expect(s.firstTryValidRate).toBeCloseTo(6 / 7);
    expect(s.retryRate).toBeCloseTo(1 / 7);
    expect(s.latency.rooms).toEqual({ p50: 1500, p95: 60000 });
    expect(s.costPerAudit).toBeCloseTo((0.007 + 0.004) / 2);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([], 95)).toBeNull();
  });

  it("computes Jaccard overlap of NOW items between entries, in the order given", () => {
    expect(jaccard(["a", "b"], ["a", "c"])).toBeCloseTo(1 / 3);
    expect(jaccard([], [])).toBeNull();
    const site = {
      "deepseek-flash": runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "clean", ["x", "y"])),
      "claude-opus-5-5": runMetrics("claude-opus-5-5", fixtureRun("claude-opus-5-5", "clean", ["x", "z"])),
    };
    expect(nowOverlap([site, site], ["deepseek-flash", "claude-opus-5-5"])).toEqual({ "deepseek-flash vs claude-opus-5-5": 1 / 3 });
    expect(nowOverlap([site], ["claude-opus-5-5", "deepseek-flash", "competition"])).toEqual({ "claude-opus-5-5 vs deepseek-flash": 1 / 3 });
  });
});

describe("round 1 counters", () => {
  it("counts rooms that asked the model, and code defects in scores and plans", () => {
    const ev = fixtureRun("deepseek-flash", "clean", ["content.thin", "speed.hero"]).map((e) => {
      if (e.type === "room_finished" && e.room === "speed")
        return { ...e, result: { ...e.result, score: 95, findings: e.result.findings.map((f) => ({ ...f, severity: "high" as const })) } };
      if (e.type === "plan") return { ...e, plan: { ...e.plan, summary: "First fix content.thin, then psi.lcp_ms." } };
      return e;
    });
    // A room that never asked (no call record with its label) leaves the asked denominator.
    const extra = { type: "room_finished" as const, t: 2, room: "coach" as const, entry: "deepseek-flash", result: { room: "coach" as const, score: 2, outOf: 2, scoreLabel: "c", working: null, findings: [], notes: [], usedLlm: false } };
    // A room refused before sending (budget used up) has no record but did ask, on a live run.
    const refused = { ...extra, room: "shield" as const, result: { ...extra.result, room: "shield" as const, degraded: { reason: "llm_unavailable" as const, detail: "budget" } } };
    const m = runMetrics("deepseek-flash", [...ev.slice(0, 5), extra, refused, ...ev.slice(5)]);
    expect(m.rooms).toBe(4);
    expect(m.roomsAsked).toBe(3);
    expect(m.roomsAiOfAsked).toBe(2);
    expect(m.degradedAsked).toEqual(["shield: llm_unavailable"]);
    expect(m.scoreContradictions).toEqual(["speed: 95/100 with speed.hero high"]);
    expect(m.duplicatePlanTargets).toEqual(["body_copy: content.thin, speed.hero"]); // both plan rows carry target body_copy
    // The fixture's plan titles ("Do content.thin") name ids too.
    expect(m.internalIdsInPlanText).toEqual(["summary: content.thin", "summary: psi.lcp_ms", "content.thin title: content.thin", "speed.hero title: speed.hero"]);
    expect(summarise("deepseek-flash", [m])).toMatchObject({ askedRoomUseRate: 2 / 3, scoreContradictions: 1, duplicatePlanTargets: 1, internalIdsInPlanText: 4 });
  });
});

describe("round 2 counters", () => {
  it("counts statements the run's own facts rule out, with no model", () => {
    const ev = fixtureRun("deepseek-flash", "clean", ["content.thin"]).map((e) => {
      if (e.type === "room_finished" && e.room === "speed")
        return { ...e, result: { ...e.result, findings: [finding("speed.layout_shift", { room: "speed", target: "layout_shift", factIds: ["psi.lcp_ms"], evidence: ["Layout shift culprits: table"] })] } };
      if (e.type === "room_finished" && e.room === "content")
        return { ...e, result: { ...e.result, findings: e.result.findings.map((f) => ({ ...f, confidence: "hypothesis" as const })) } };
      if (e.type === "plan") return { ...e, plan: { ...e.plan, summary: "Nothing was left unchecked." } };
      return e;
    });
    const m = runMetrics("deepseek-flash", ev);
    expect(m.factContradictions).toEqual(["speed.layout_shift: a type name as evidence", "plan: an all-clear summary", "plan: a hypothesis in NOW (content.thin)"]);
    expect(runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "clean")).factContradictions).toEqual([]);
    expect(summarise("deepseek-flash", [m])).toMatchObject({ factContradictions: 3 });
  });

  it("counts process words and cut sentences in owner text", () => {
    const ev = fixtureRun("deepseek-flash", "clean", ["content.thin"]).map((e) =>
      e.type === "plan" ? { ...e, plan: { ...e.plan, summary: "The critic ruled for the Speed room.", now: e.plan.now.map((i) => ({ ...i, why: "Affects visitors on phones.", checkIt: "Open the page and look at the main co" })) } } : e,
    );
    expect(runMetrics("deepseek-flash", ev)).toMatchObject({ processWords: 1, cutText: 1 });
  });

  it("sees a type name after an audit title and in Lighthouse fact evidence", () => {
    let first = true;
    const ev = fixtureRun("deepseek-flash", "clean").map((e) => {
      if (e.type === "room_finished" && e.room === "speed")
        return { ...e, result: { ...e.result, findings: [finding("speed.third_party_scripts", { room: "speed", target: "third_party_scripts", factIds: ["psi.lcp_ms"], evidence: ["Issues were logged in the Issues panel: Cookie", "Browser errors were logged to the console: console.error"] })] } };
      if (e.type === "facts" && first) {
        first = false;
        return { ...e, facts: [...e.facts, { id: "psi.audit_inspector_issues", value: { score: 0 }, source: "psi" as const, label: "Issues", evidence: "Cookie" }] };
      }
      return e;
    });
    expect(runMetrics("deepseek-flash", ev).factContradictions).toEqual(["psi.audit_inspector_issues: a type name as evidence", "speed.third_party_scripts: a type name as evidence"]);
  });

  it("counts as cut only text a model or a clip can cut, and leaves refused calls out of latency", () => {
    const ev = fixtureRun("deepseek-flash", "clean").map((e) => {
      if (e.type === "room_finished" && e.room === "speed")
        return {
          ...e,
          result: {
            ...e.result,
            findings: [
              finding("shield.nosniff_missing", { room: "speed", target: "caching", factIds: ["psi.lcp_ms"], recommendation: "Add header: X-Content-Type-Options: nosniff" }),
              finding("speed.caching", { room: "speed", target: "caching", factIds: ["psi.lcp_ms"], recommendation: "Set a long cache life. Why it matters: repeat visits load faster on a phone" }),
            ],
          },
        };
      if (e.type === "usage")
        return { ...e, usage: { ...e.usage, records: [...e.usage.records, { ...e.usage.records[0], outcome: "budget_exceeded" as const, latencyMs: 0 }] } };
      return e;
    });
    const m = runMetrics("deepseek-flash", ev);
    const base = runMetrics("deepseek-flash", fixtureRun("deepseek-flash", "clean").map((e) => (e.type === "room_finished" && e.room === "speed" ? { ...e, result: { ...e.result, findings: [] } } : e)));
    expect((m.cutText ?? 0) - (base.cutText ?? 0)).toBe(1); // the cut model sentence, not the header value
    expect(m.latencyMs.rooms).not.toContain(0);
  });
});

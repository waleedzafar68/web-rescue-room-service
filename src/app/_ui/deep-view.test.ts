import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DeepStatus } from "@/lib/deep/contracts";
import { deepEstimate } from "@/lib/deep/estimate";
import { fixtureView } from "@/lib/deep/testing";
import { configProfile, MODEL_IDS, type ModelId } from "@/lib/models";
import type { Me } from "./account";
import { acceptUsd, defaultDeepChoice, estimateLines, modelChoicesForDeep, needsAccept, overAllowance, pageRowLabel, pagesLine, progressShare, statusLine } from "./deep-view";

const DEFAULT = { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" } as const;
const at = (status: DeepStatus, over: Parameters<typeof fixtureView>[0] = {}) => fixtureView({ status, report: null, ...over });

// Only the fields the deep form reads.
function me(models: Partial<Record<ModelId, { enabled?: boolean; available?: boolean }>> = {}, remaining = { todayUsd: "5.000000", monthUsd: "50.000000" }): Me {
  return {
    admin: false,
    unavailable: null,
    usage: {
      defaultProfile: { ...DEFAULT },
      remaining,
      models: MODEL_IDS.map((m) => ({ modelId: m, enabled: true, available: true, ...models[m] })),
    },
  } as unknown as Me;
}

describe("statusLine", () => {
  it("words every status, with the queue position", () => {
    expect(statusLine(at("queued", { queuePosition: 1 }))).toBe("Waiting to start: you are next.");
    expect(statusLine(at("queued", { queuePosition: 3 }))).toBe("Waiting to start: 2 ahead of you.");
    expect(statusLine(at("crawling", { progress: { found: 7, total: 0, done: 0, failed: 0, current: [] } }))).toBe("Finding pages: 7 found so far.");
    expect(statusLine(at("auditing", { progress: { found: 25, total: 25, done: 9, failed: 1, current: [] } }))).toBe("Auditing pages: 10 of 25 done.");
    expect(statusLine(at("summarising"))).toBe("Writing the site plan.");
    expect(statusLine(at("done"))).toBe("Finished.");
    expect(statusLine(at("cancelled"))).toBe("This deep audit was cancelled.");
    expect(statusLine(at("failed", { error: { code: "unreachable", message: "The start page answered with HTTP 404." } }))).toBe("The start page answered with HTTP 404.");
  });
});

describe("progressShare", () => {
  it("rises from the queue through the crawl and the pages to the plan", () => {
    const shares = [
      at("queued"),
      at("crawling", { maxPages: 10, progress: { found: 5, total: 0, done: 0, failed: 0, current: [] } }),
      at("auditing", { progress: { found: 10, total: 10, done: 5, failed: 0, current: [] } }),
      at("summarising"),
      at("done"),
    ].map(progressShare);
    expect(shares).toEqual([0, 0.05, 0.1 + 0.85 * 0.5, 0.95, 1]);
  });
});

describe("the estimate box", () => {
  const standard = deepEstimate(DEFAULT, "standard", 100);
  const full = deepEstimate(configProfile("all-opus"), "full", 100);

  it("states the worst case and how it adds up", () => {
    expect(estimateLines(standard)).toEqual([
      "Up to $4.06. This is reserved before the audit starts; you are charged what it really costs.",
      "$0.412 per AI page x 8 pages, plus $0.756 for the site plan",
    ]);
    expect(estimateLines(full)[0]).toContain("Up to $208.87.");
  });

  it("asks to accept every Full estimate and a Standard one over $5.00", () => {
    expect(needsAccept("full", deepEstimate(configProfile("deepseek"), "full", 10))).toBe(true);
    expect(needsAccept("standard", standard)).toBe(false);
    expect(needsAccept("standard", deepEstimate(configProfile("all-opus"), "standard", 10))).toBe(true);
    expect(needsAccept("standard", null)).toBe(false);
  });

  it("sends the estimate rounded up to the micro-dollar", () => {
    expect(acceptUsd({ ...standard, totalUsd: 1.2345671 })).toBe("1.234568");
    expect(acceptUsd({ ...standard, totalUsd: 2 })).toBe("2.000000");
  });

  it("warns when the estimate is more than is left of the day or the month", () => {
    expect(overAllowance(me(), standard)).toBe(false);
    expect(overAllowance(me({}, { todayUsd: "4.000000", monthUsd: "50.000000" }), standard)).toBe(true);
    expect(overAllowance(me({}, { todayUsd: "5.000000", monthUsd: "1.000000" }), standard)).toBe(true);
    expect(overAllowance(null, standard)).toBe(false);
  });
});

describe("modelChoicesForDeep", () => {
  it("offers code checks only for Standard, never for Full", () => {
    expect(modelChoicesForDeep(me(), "standard")[0]).toMatchObject({ value: "code", profile: null, disabled: false });
    expect(modelChoicesForDeep(me(), "full").some((c) => c.value === "code")).toBe(false);
  });

  it("disables a choice whose models are off for the group or have no provider", () => {
    const c = modelChoicesForDeep(me({ "claude-opus-5-5": { enabled: false }, "deepseek-v4-pro": { available: false } }), "full");
    const by = (v: string) => c.find((x) => x.value === v)!;
    expect(by("all-opus").disabled).toBe(true);
    expect(by("deepseek").disabled).toBe(true); // its judge is DeepSeek V4 Pro
    expect(by("claude-opus-5-5").disabled).toBe(true);
    expect(by("default").disabled).toBe(false);
    expect(by("competition").disabled).toBe(false);
  });

  it("preselects the service default, else code checks only, and waits for /api/me before offering AI", () => {
    expect(defaultDeepChoice(modelChoicesForDeep(me(), "standard"))).toBe("default");
    expect(defaultDeepChoice(modelChoicesForDeep(me({ "claude-sonnet-5-5": { available: false } }), "standard"))).toBe("code");
    expect(modelChoicesForDeep(null, "full").every((c) => c.disabled)).toBe(true);
    expect(defaultDeepChoice(modelChoicesForDeep(null, "full"))).toBeNull();
  });
});

describe("report lines", () => {
  it("says pages checked when the check ran on fewer pages than were audited", () => {
    expect(pagesLine({ pageCount: 8, checkedPages: 25 }, 25)).toBe("On 8 of 25 pages");
    expect(pagesLine({ pageCount: 8, checkedPages: 8 }, 25)).toBe("On 8 of 8 pages checked");
  });

  it("words a page's status", () => {
    const s = fixtureView().pages[0];
    expect(pageRowLabel(s)).toBe("Audited");
    expect(pageRowLabel({ ...s, status: "skipped" })).toBe("Left out");
    expect(pageRowLabel({ ...s, status: "failed" })).toBe("Could not be audited");
  });
});

describe("plain words", () => {
  it("has no em dash in the deep audit screens and the PDF template", () => {
    for (const f of ["./deep-room.tsx", "./deep-report.tsx", "./deep-view.ts", "../../lib/deep/report-html.ts"])
      expect(readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8"), f).not.toContain("—");
  });
});

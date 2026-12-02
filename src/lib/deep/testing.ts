// Test fixtures for the deep audit report screens and PDF: a finished three-page report whose page
// text (titles, addresses, quotes, finding text) carries markup that must come out escaped. Tests only.

import type { ActionPlan, Finding, PlanItem } from "@/lib/contracts";
import type { DeepAuditView, DeepPagePdf, DeepPageSummary, SiteIssue, SiteReport } from "./contracts";

export const NASTY = ["</title><script>alert(1)</script>", '"><img src=x onerror=alert(1)>', "javascript:alert(1)", "&amp;"] as const;

const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
  id,
  room: id.split(".")[0] as Finding["room"],
  kind: "issue",
  title: `Title of ${id}`,
  severity: "medium",
  status: "measured",
  confidence: "confirmed",
  factIds: [],
  target: "meta_description",
  action: "add",
  effort: "hours",
  impact: "medium",
  recommendation: `Fix ${id}.`,
  ...over,
});

const item = (findingId: string, title: string): PlanItem => ({
  findingId,
  room: findingId.split(".")[0] as PlanItem["room"],
  target: "meta_description",
  title,
  why: `Why ${title}`,
  checkIt: `Check ${title}`,
  severity: "high",
  effort: "hours",
  impact: "high",
  dependsOn: [],
});

const SITEWIDE: SiteIssue = {
  id: "searchability.meta_description_missing",
  memberIds: ["searchability.meta_description_missing"],
  target: "meta_description",
  action: "add",
  kind: "issue",
  rooms: ["searchability"],
  title: `Shared template issue ${NASTY[2]}`,
  recommendation: `Write a description ${NASTY[3]}`,
  severity: "high",
  confidence: "confirmed",
  status: "measured",
  effort: "hours",
  impact: "high",
  pages: [0, 1, 2].map((idx) => ({ idx, severity: "high", findingId: "searchability.meta_description_missing" })),
  pageCount: 3,
  checkedPages: 3,
  share: 1,
  sitewide: true,
  evidence: [{ idx: 1, quote: NASTY[1] }],
};

const ONE_PAGE: SiteIssue = {
  ...SITEWIDE,
  id: "access.image_alt",
  memberIds: ["access.image_alt"],
  target: "image_alt",
  rooms: ["access", "searchability"],
  title: "One page issue",
  severity: "critical",
  pages: [{ idx: 1, severity: "critical", findingId: "access.image_alt" }],
  pageCount: 1,
  share: 1 / 3,
  sitewide: false,
  evidence: [],
};

const PLAN: ActionPlan = {
  now: [item(SITEWIDE.id, `Add descriptions ${NASTY[0]}`)],
  next: [item(ONE_PAGE.id, "Add alt text")],
  later: Array.from({ length: 17 }, (_, i) => item(`content.later_${i}`, `Later item ${i}`)),
  summary: `First fix the descriptions. This deep audit read 3 pages of shop.example.`,
  verdict: "needs-work",
  working: [],
  by: "code",
};

export function fixtureSummary(idx: number, over: Partial<DeepPageSummary> = {}): DeepPageSummary {
  return {
    idx,
    url: `https://shop.example/page-${idx}?q=${encodeURIComponent(NASTY[1])}`,
    title: idx === 1 ? NASTY[0] : `Page ${idx}`,
    status: "done",
    isKey: idx === 0,
    ai: "code-only",
    psi: false,
    health: 80 - idx,
    scores: { searchability: { score: 80, outOf: 100, label: "Searchability readiness checklist" } },
    issues: { critical: idx === 1 ? 1 : 0, high: 1, medium: 0, low: 0 },
    error: null,
    ...over,
  };
}

export function fixtureReport(over: Partial<SiteReport> = {}): SiteReport {
  return {
    version: 1,
    site: "shop.example",
    startUrl: "https://shop.example/",
    mode: "standard",
    ai: "code-only",
    profile: null,
    generatedAt: "2026-12-01T10:00:00.000Z",
    siteType: null,
    counts: { found: 3, audited: 3, failed: 0, skipped: 2, notCrawled: 40 },
    skipped: [{ reason: "trap", count: 2, examples: [{ url: `https://shop.example/cart?x=${NASTY[0]}` }, { url: "https://shop.example/logout", detail: NASTY[1] }] }],
    rooms: [{ room: "searchability", average: 80, label: "Searchability readiness checklist", measuredPages: 3, otherPages: 0, worst: [{ idx: 2, url: "https://shop.example/page-2", score: 78 }] }],
    worstPages: [{ idx: 2, url: "https://shop.example/page-2", health: 78, topIssue: NASTY[0] }],
    issues: [SITEWIDE, ONE_PAGE],
    notes: [],
    strengths: [{ title: "Search engines may list the pages", pageCount: 3 }],
    plan: PLAN,
    coverage: ["No AI was used: every score and finding comes from code checks, and the plan is ordered by code rules."],
    cost: { reservedUsd: "0.000000", spentUsd: "0.000000", llmCalls: 0 },
    partial: null,
    ...over,
  };
}

export function fixtureView(over: Partial<DeepAuditView> = {}): DeepAuditView {
  return {
    id: "6f1c2f0e-1d2b-4c3a-9e8f-0a1b2c3d4e5f",
    url: "https://shop.example/",
    site: "shop.example",
    mode: "standard",
    ai: "code-only",
    profile: null,
    maxPages: 10,
    status: "done",
    notice: null,
    queuePosition: null,
    progress: { found: 3, total: 3, done: 3, failed: 0, current: [] },
    createdAt: "2026-12-01T09:50:00.000Z",
    startedAt: "2026-12-01T09:50:01.000Z",
    finishedAt: "2026-12-01T10:00:00.000Z",
    estimateUsd: "0.000000",
    costUsd: "0.000000",
    canCancel: false,
    pages: [0, 1, 2].map((i) => fixtureSummary(i)),
    report: fixtureReport(),
    error: null,
    ...over,
  };
}

// The PDF's per-page data: page 1 carries the site-wide finding (left out of its section), its own
// one-page issue, and a finding of its own whose text is markup.
export function fixturePages(): DeepPagePdf[] {
  return [0, 1, 2].map((idx) => ({
    summary: fixtureSummary(idx),
    findings: [
      finding(SITEWIDE.id, { title: "Sitewide finding on the page", severity: "high" }),
      ...(idx === 1
        ? [
            finding(ONE_PAGE.id, { title: "One page issue", target: "image_alt", severity: "critical", evidence: [NASTY[1]] }),
            finding("shield.csp_missing", { title: `Own finding ${NASTY[0]}`, recommendation: `Add a policy ${NASTY[2]}`, target: "csp_header" }),
          ]
        : []),
    ],
    plan: idx === 1 ? { ...PLAN, now: [item("shield.csp_missing", "Add a content security policy")], next: [], later: [] } : null,
    screenshot: null,
  }));
}

// Frozen contracts for deep audits (docs/ARCHITECTURE.md "Deep audits"): one crawl of a site, every
// page audited, one site report. Types, constant tables and the screenshot caption, client-safe (no
// server imports), shared by the job runner, the API routes, the report page and the PDF.

import type { Action, ActionPlan, AuditRoomId, Confidence, Effort, Finding, FindingStatus, Impact, Severity, SiteTypeGuess, StreamEvent, Target } from "@/lib/contracts";
import type { ModelId, ModelProfile } from "@/lib/models";
import type { UsdString } from "@/lib/money";

export const DEEP_MODES = ["standard", "full"] as const;
export type DeepMode = (typeof DEEP_MODES)[number];

export const DEEP_PAGE_CHOICES = [10, 25, 50, 100] as const;
export type DeepPageChoice = (typeof DEEP_PAGE_CHOICES)[number];

export const DEEP_STATUSES = ["queued", "crawling", "auditing", "summarising", "done", "failed", "cancelled"] as const;
export type DeepStatus = (typeof DEEP_STATUSES)[number];
export const ACTIVE_DEEP_STATUSES: readonly DeepStatus[] = ["queued", "crawling", "auditing", "summarising"];

export type DeepAi = "live" | "code-only";
export type DeepPageStatus = "pending" | "running" | "done" | "failed" | "skipped";

export const SKIP_REASONS = [
  "robots", "http_error", "not_html", "redirect_off_site", "duplicate", "too_complex", "fetch_failed",
  "trap", "file_type", "query", "depth", "page_cap", "time_limit", "byte_limit", "site_busy", "cancelled",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

// Plain words for the report and the PDF, after "Left out: ".
export const SKIP_LABELS: Record<SkipReason, string> = {
  robots: "robots.txt asks crawlers like this one not to visit",
  http_error: "the address answered with an error",
  not_html: "a file or data, not a web page",
  redirect_off_site: "it redirected to another site",
  duplicate: "the same page as another address",
  too_complex: "its markup was too large or too deeply nested to read safely",
  fetch_failed: "it could not be fetched",
  trap: "an address that could change something or never ends (log out, cart, search and similar)",
  file_type: "a link to a file, not a page",
  query: "an address with too many query options",
  depth: "more than five clicks from the start page",
  page_cap: "found after the page limit for this deep audit was reached",
  time_limit: "not reached before the time limit",
  byte_limit: "not reached before the download limit",
  site_busy: "not reached because the site asked us to slow down too often",
  cancelled: "not audited because the deep audit was cancelled",
};

export interface SkippedUrl {
  url: string;
  status?: number; // http_error
  detail?: string; // plain words, safe to show
}
export interface SkipSummary {
  reason: SkipReason;
  count: number;
  examples: SkippedUrl[]; // at most 10
}

// POST /api/deep
export interface DeepStartRequest {
  url: string;
  mode: DeepMode;
  maxPages: DeepPageChoice;
  profile?: ModelProfile; // default: the service default profile
  codeOnly?: boolean; // Standard only: no AI anywhere, nothing spent
  acceptUsd: UsdString; // the estimate the form showed; "0.000000" for code only
}
// 201
export interface DeepStartResponse {
  id: string;
  status: "queued";
  ai: DeepAi;
  estimateUsd: UsdString;
  href: string; // "/deep/<id>"
}

export type DeepErrorCode =
  | "invalid_request"
  | "invalid_url"
  | "unauthorized"
  | "forbidden"
  | "deep_not_allowed"
  | "deep_active"
  | "deep_busy"
  | "estimate_changed"
  | "model_unavailable"
  | "quota_exceeded"
  | "store"
  | "not_found"
  | "not_ready"
  | "not_cancellable"
  | "pdf_unavailable"
  | "pdf_busy";
export interface DeepErrorBody {
  error: DeepErrorCode;
  message: string; // plain words, safe to show
  estimateUsd?: UsdString; // estimate_changed
  activeId?: string; // deep_active
}

export interface DeepEstimate {
  byModel: Partial<Record<ModelId, number>>;
  totalUsd: number;
  aiPages: number;
  perPageUsd: number;
  sitePlanUsd: number;
}

export interface RoomScore {
  score: number;
  outOf: number;
  grade?: string;
  label: string; // the room result's scoreLabel: what the number is (Access: Lighthouse, axe-core or static checks)
}
export type PageScores = Partial<Record<AuditRoomId, RoomScore>>; // measured rooms only, scout left out
export interface IssueCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface DeepPageSummary {
  idx: number;
  url: string;
  title: string | null; // the page's <title>: untrusted page text, escape it
  status: DeepPageStatus;
  isKey: boolean;
  ai: DeepAi | null; // null until audited
  psi: boolean; // Google's lab test ran on it
  health: number | null; // 0-100 over HEALTH_ROOMS, see page-audit.ts
  scores: PageScores | null;
  issues: IssueCounts | null;
  error: string | null; // plain words when failed or skipped (the store maps a stored skip code to "Left out: <SKIP_LABELS[code]>.")
}

export interface SiteIssuePage {
  idx: number; // look the address up in DeepAuditView.pages (the report stores no URL per entry)
  severity: Severity;
  findingId: string; // the page's own finding id
}

export interface SiteIssue {
  id: string; // the representative finding's base id ("searchability.meta_description_missing"); unique per report
  memberIds: string[]; // every base id folded into it, id first
  target: Target;
  action: Action;
  kind: "issue" | "needs-input" | "advisory";
  rooms: AuditRoomId[];
  title: string;
  recommendation: string;
  severity: Severity; // the worst on any page
  confidence: Confidence;
  status: FindingStatus;
  effort: Effort;
  impact: Impact;
  pages: SiteIssuePage[]; // every affected page, worst first, then by idx
  pageCount: number;
  checkedPages: number; // pages where this check could run: those with Google's lab test when the issue rests on it, else every page audited
  share: number; // pageCount / checkedPages, 0 to 1
  sitewide: boolean; // on at least 3 pages and at least half of checkedPages: likely one shared template
  evidence: { idx: number; quote: string }[]; // at most 3, from different pages
}

export interface RoomSiteScore {
  room: AuditRoomId;
  average: number | null; // floor of the mean of floor(score / outOf * 100) over the pages scored on the room's main scale
  label: string | null; // that scale: the shared score label, cut before its first " ("; null when no page was measured
  measuredPages: number; // pages in the average
  otherPages: number; // measured pages scored another way (Access: static checks vs Lighthouse), left out of the average
  worst: { idx: number; url: string; score: number }[]; // at most 3, lowest first, from the same pages and scale
}

export interface SiteReport {
  version: 1;
  site: string; // host without "www."
  startUrl: string;
  mode: DeepMode;
  ai: DeepAi;
  profile: ModelProfile | null;
  generatedAt: string; // ISO
  siteType: SiteTypeGuess | null; // the home page's Scout result
  counts: {
    found: number; // pages kept by the crawl
    audited: number; // pages done
    failed: number;
    skipped: number; // every skip summary but page_cap, plus pages skipped during the audit
    notCrawled: number; // the page_cap count
  };
  skipped: SkipSummary[];
  rooms: RoomSiteScore[]; // ROOM_IDS order, scout left out
  worstPages: { idx: number; url: string; health: number; topIssue: string | null }[]; // at most 5, lowest health first
  issues: SiteIssue[]; // kind issue and needs-input, sorted (section 12)
  notes: SiteIssue[]; // advisories, same sort, at most 30
  strengths: { title: string; pageCount: number }[]; // at most 10
  plan: ActionPlan; // PlanItem.findingId is a SiteIssue.id
  coverage: string[]; // plain lines on what was and was not checked
  cost: { reservedUsd: UsdString; spentUsd: UsdString; llmCalls: number };
  partial: string | null; // why the report covers fewer pages than were found, or null
}

// GET /api/deep/[id]
export interface DeepAuditView {
  id: string;
  url: string;
  site: string;
  mode: DeepMode;
  ai: DeepAi;
  profile: ModelProfile | null; // null for code checks only
  maxPages: DeepPageChoice;
  status: DeepStatus;
  notice: string | null;
  queuePosition: number | null; // 1 = next to start; null unless queued
  progress: { found: number; total: number; done: number; failed: number; current: string[] }; // current: addresses being audited now
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  estimateUsd: UsdString; // what was reserved
  costUsd: UsdString | null; // settled cost; null until finished
  canCancel: boolean;
  pages: DeepPageSummary[]; // empty until the crawl finished
  report: SiteReport | null; // set once summarised (done, and cancelled with pages done)
  error: { code: string; message: string } | null; // status failed
}

// GET /api/deep
export interface DeepAuditListItem {
  id: string;
  url: string;
  site: string;
  mode: DeepMode;
  ai: DeepAi;
  status: DeepStatus;
  createdAt: string;
  finishedAt: string | null;
  pagesDone: number;
  pagesTotal: number;
  costUsd: UsdString | null;
}

// A page's first screen on a phone, from Google's PageSpeed test: always our own re-encoded JPEG
// (page-audit.ts pageShot), at most 480 px wide and 80 KB. source is the Design slop room's
// screenshot source; "final_may_show_loading" may show a loading screen.
export interface PageShot {
  uri: string; // data:image/jpeg;base64,...
  source: "final" | "first_screen" | "final_may_show_loading";
}
// The only image source the report page and the PDF print: a base64 JPEG data URI, never a URL.
export const isShotUri = (v: unknown): v is string => typeof v === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(v);

// The caption under a page's screenshot, or in its place when there is none. When the test ran, a
// missing picture may be ours (a page audited before screenshots were kept, or one pageShot dropped),
// so the caption does not blame Google.
export function shotCaption(mode: DeepMode, page: Pick<DeepPageSummary, "isKey" | "psi">, shot: PageShot | null): string {
  if (shot) return `First screen on a phone, from Google's PageSpeed test.${shot.source === "final_may_show_loading" ? " It may show the loading screen." : ""}`;
  if (mode === "standard" && !page.isKey) return "No screenshot: in Standard depth Google's test runs only on the key pages.";
  return page.psi ? "No screenshot was kept for this page." : "No screenshot: Google's test did not return one for this page.";
}

// GET /api/deep/[id]/pages/[idx]: deriveView(events) draws the page in the existing triage look.
export interface DeepPageDetail {
  summary: DeepPageSummary;
  events: StreamEvent[];
  screenshot: PageShot | null; // null for pages audited before screenshots were kept
}

// What the PDF reads per page.
export interface DeepPagePdf {
  summary: DeepPageSummary;
  findings: Finding[];
  plan: ActionPlan | null;
  screenshot: PageShot | null;
}

// MyUsage.deep and so GET /api/me usage.deep
export interface DeepAccess {
  allowed: boolean; // perDay > 0 (GET /api/me also sets it for allow-listed admins)
  perDay: number;
  usedToday: number;
  activeId: string | null;
}

export interface ModelSpend {
  usd: UsdString;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}
export type SpendByModel = Partial<Record<ModelId, ModelSpend>>;

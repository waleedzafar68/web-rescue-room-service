// The deep audit screens' words and numbers, as pure functions: the status line and progress bar of a
// running job, the estimate box of the start form, the model choices, and the pages line of a site
// issue. Client-safe and tested without a browser.

import type { DeepAuditView, DeepEstimate, DeepMode, DeepPageSummary, SiteIssue } from "@/lib/deep/contracts";
import { CONFIGS, MODEL_IDS, MODELS, modelsOf, type ConfigId, type ModelId, type ModelProfile } from "@/lib/models";
import { formatUsd, microsUp, type UsdString } from "@/lib/money";
import type { Me } from "./account";
import { usd } from "./view";

// A Standard estimate over this many dollars, and every Full one, needs the "I accept" box ticked.
export const ACCEPT_OVER_USD = 5;

export function statusLine(v: DeepAuditView): string {
  const p = v.progress;
  switch (v.status) {
    case "queued": {
      const ahead = Math.max(0, (v.queuePosition ?? 1) - 1);
      return ahead === 0 ? "Waiting to start: you are next." : `Waiting to start: ${ahead} ahead of you.`;
    }
    case "crawling":
      return `Finding pages: ${p.found} found so far.`;
    case "auditing":
      return `Auditing pages: ${p.done + p.failed} of ${p.total} done.`;
    case "summarising":
      return "Writing the site plan.";
    case "done":
      return "Finished.";
    case "cancelled":
      return "This deep audit was cancelled.";
    case "failed":
      return v.error?.message ?? "This deep audit could not finish.";
  }
}

// 0 to 1 for the progress bar: the crawl is the first tenth, the pages the next 85%, the plan the rest.
export function progressShare(v: DeepAuditView): number {
  const p = v.progress;
  switch (v.status) {
    case "queued":
      return 0;
    case "crawling":
      return 0.1 * Math.min(1, p.found / Math.max(1, v.maxPages));
    case "auditing":
      return 0.1 + 0.85 * Math.min(1, (p.done + p.failed) / Math.max(1, p.total));
    case "summarising":
      return 0.95;
    default:
      return 1;
  }
}

// The estimate box: the headline, then how it adds up.
export function estimateLines(est: DeepEstimate): [string, string] {
  return [
    `Up to ${usd(est.totalUsd)}. This is reserved before the audit starts; you are charged what it really costs.`,
    `${usd(est.perPageUsd)} per AI page x ${est.aiPages} ${est.aiPages === 1 ? "page" : "pages"}, plus ${usd(est.sitePlanUsd)} for the site plan`,
  ];
}

export const needsAccept = (mode: DeepMode, est: DeepEstimate | null): boolean => mode === "full" || (est !== null && est.totalUsd > ACCEPT_OVER_USD);

// The acceptUsd the form sends: the estimate rounded up to the micro-dollar, as the route compares it.
export const acceptUsd = (est: DeepEstimate): UsdString => formatUsd(microsUp(est.totalUsd));

// True when the estimate is more than what is left of the user's own day or month allowance.
export function overAllowance(me: Me | null, est: DeepEstimate | null): boolean {
  const r = me?.usage?.remaining;
  if (!r || !est) return false;
  const total = microsUp(est.totalUsd);
  return total > microsUp(Number(r.todayUsd)) || total > microsUp(Number(r.monthUsd));
}

export type DeepChoiceValue = "code" | "default" | ConfigId | ModelId;
export interface DeepModelChoice {
  value: DeepChoiceValue;
  label: string;
  profile: ModelProfile | null; // null: code checks only
  disabled: boolean;
}

// The AI model select of the deep audit form. "No AI" is offered for Standard only. A choice is
// disabled when one of its models is off for the user's group or has no provider right now. Before
// /api/me answers, nothing but "No AI" is known to work, so the AI choices wait.
export function modelChoicesForDeep(me: Me | null, mode: DeepMode): DeepModelChoice[] {
  const models = me?.usage?.models;
  const ok = (p: ModelProfile) => !!models && modelsOf(p).every((m) => models.some((x) => x.modelId === m && x.enabled && x.available));
  const d = me?.usage?.defaultProfile;
  const def: ModelProfile = d ? { rooms: d.rooms, judge: d.judge } : { rooms: "deepseek-flash", judge: "claude-sonnet-5-5" };
  const ai = (value: DeepChoiceValue, label: string, profile: ModelProfile): DeepModelChoice => ({ value, label, profile, disabled: !ok(profile) });
  return [
    ...(mode === "standard" ? [{ value: "code" as const, label: "No AI: code checks only (free)", profile: null, disabled: false }] : []),
    ai("default", "Service default (its standard mix)", def),
    ...CONFIGS.map((c) => ai(c.id, c.label, c.profile)),
    ...MODEL_IDS.map((m) => ai(m, MODELS[m].displayName, { rooms: m, judge: m })),
  ];
}

// The preselected choice: the service default when it can run, else code checks only (Standard), else
// the first AI choice that can run.
export function defaultDeepChoice(choices: DeepModelChoice[]): DeepChoiceValue | null {
  const open = choices.filter((c) => !c.disabled);
  return (open.find((c) => c.value === "default") ?? open.find((c) => c.value === "code") ?? open[0])?.value ?? null;
}

// "On 8 of 25 pages", or "On 8 of 8 pages checked" when the check could run on fewer pages than were audited.
export const pagesLine = (issue: Pick<SiteIssue, "pageCount" | "checkedPages">, audited: number): string =>
  `On ${issue.pageCount} of ${issue.checkedPages} pages${issue.checkedPages === audited ? "" : " checked"}`;

const PAGE_STATUS: Record<DeepPageSummary["status"], string> = {
  pending: "Waiting",
  running: "Being audited",
  done: "Audited",
  failed: "Could not be audited",
  skipped: "Left out",
};

// The status cell of the pages table.
export const pageRowLabel = (s: DeepPageSummary): string => PAGE_STATUS[s.status];

// The path of an audited address, for compact tables; the address itself when it does not parse.
export function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

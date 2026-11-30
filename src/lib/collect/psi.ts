// One keyed PageSpeed Insights call for all four Lighthouse categories (PLAN step 3): mobile
// strategy, a 90-second timeout, one retry on a fast server error, a trimmed result, and a
// labelled degraded state. The key is server-side only and never logged (it is in the URL).

import type { PsiAudit, PsiCategoryId, PsiResult } from "../contracts";

const ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const CATEGORIES = ["PERFORMANCE", "ACCESSIBILITY", "BEST_PRACTICES", "SEO"];
const TIMEOUT_MS = 90_000;
const RETRY_IF_FAILED_WITHIN_MS = 45_000;
const ITEMS_PER_AUDIT = 10;
const DROP_AUDITS = new Set(["final-screenshot", "screenshot-thumbnails", "full-page-screenshot"]);
const FULL_PAGE_MAX_CHARS = 2_000_000; // the full-page capture's data URI; a longer one is dropped

// Lighthouse's own accessibility audit weights and groups, from Lighthouse 13.6.0
// core/config/default-config.js (Apache-2.0; the manual audits, all weight 0, left out). Google's result
// reports weight 0 for an audit its test found not applicable (a page still on its loading screen), so
// Access takes the weight of a check that ran only in the audit's own browser from here.
export const LIGHTHOUSE_A11Y: Record<string, [weight: number, group: string]> = {
  accesskeys: [7, "a11y-navigation"], "aria-allowed-attr": [10, "a11y-aria"], "aria-command-name": [7, "a11y-aria"],
  "aria-conditional-attr": [7, "a11y-aria"], "aria-deprecated-role": [1, "a11y-aria"], "aria-dialog-name": [7, "a11y-aria"],
  "aria-hidden-body": [10, "a11y-aria"], "aria-hidden-focus": [7, "a11y-aria"], "aria-input-field-name": [7, "a11y-aria"],
  "aria-meter-name": [7, "a11y-aria"], "aria-progressbar-name": [7, "a11y-aria"], "aria-prohibited-attr": [7, "a11y-aria"],
  "aria-required-attr": [10, "a11y-aria"], "aria-required-children": [10, "a11y-aria"], "aria-required-parent": [10, "a11y-aria"],
  "aria-roles": [10, "a11y-aria"], "aria-text": [7, "a11y-aria"], "aria-toggle-field-name": [7, "a11y-aria"], "aria-tooltip-name": [7, "a11y-aria"],
  "aria-treeitem-name": [7, "a11y-aria"], "aria-valid-attr-value": [10, "a11y-aria"], "aria-valid-attr": [10, "a11y-aria"],
  "button-name": [10, "a11y-names-labels"], bypass: [7, "a11y-navigation"], "color-contrast": [7, "a11y-color-contrast"],
  "definition-list": [7, "a11y-tables-lists"], dlitem: [7, "a11y-tables-lists"], "document-title": [7, "a11y-names-labels"],
  "duplicate-id-aria": [10, "a11y-aria"], "form-field-multiple-labels": [3, "a11y-names-labels"], "frame-title": [7, "a11y-names-labels"],
  "heading-order": [3, "a11y-navigation"], "html-has-lang": [7, "a11y-language"], "html-lang-valid": [7, "a11y-language"],
  "html-xml-lang-mismatch": [3, "a11y-language"], "image-alt": [10, "a11y-names-labels"], "input-button-name": [10, "a11y-names-labels"],
  "input-image-alt": [10, "a11y-names-labels"], label: [10, "a11y-names-labels"], "link-in-text-block": [7, "a11y-color-contrast"],
  "link-name": [7, "a11y-names-labels"], list: [7, "a11y-tables-lists"], listitem: [7, "a11y-tables-lists"],
  "meta-refresh": [10, "a11y-best-practices"], "meta-viewport": [10, "a11y-best-practices"], "object-alt": [7, "a11y-names-labels"],
  "select-name": [10, "a11y-names-labels"], "skip-link": [3, "a11y-names-labels"], tabindex: [7, "a11y-navigation"],
  "target-size": [7, "a11y-best-practices"], "td-headers-attr": [7, "a11y-tables-lists"], "th-has-data-cells": [7, "a11y-tables-lists"],
  "valid-lang": [7, "a11y-language"], "video-caption": [10, "a11y-audio-video"], "landmark-one-main": [3, "a11y-best-practices"],
  "autocomplete-valid": [1, "a11y-best-practices"], "presentation-role-conflict": [1, "a11y-best-practices"],
  "svg-img-alt": [1, "a11y-best-practices"], "table-duplicate-name": [0, "a11y-best-practices"], "empty-heading": [0, "a11y-best-practices"],
  "aria-allowed-role": [0, "a11y-best-practices"], "image-redundant-alt": [0, "a11y-names-labels"],
  "identical-links-same-purpose": [0, "a11y-best-practices"], "label-content-name-mismatch": [0, "hidden"], "table-fake-caption": [0, "hidden"],
  "td-has-header": [0, "hidden"],
};

type Scalar = string | number | boolean | null;

function clip(v: Scalar): Scalar {
  return typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}...` : v;
}

function flattenItem(item: Record<string, unknown>): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v === undefined || k === "type") continue;
    if (v === null || typeof v !== "object") {
      out[k] = clip(v as Scalar);
      continue;
    }
    const o = v as Record<string, unknown>;
    if (o.type === "node") {
      for (const f of ["snippet", "selector", "nodeLabel", "explanation"])
        if (typeof o[f] === "string") out[`${k}.${f}`] = clip(o[f] as string);
    } else if (typeof o.url === "string") out[k] = clip(o.url);
    else if (o.value !== undefined && (o.value === null || typeof o.value !== "object")) out[k] = clip(o.value as Scalar);
  }
  return out;
}

// A checklist (an insight's named parts, such as the document check's noRedirects,
// serverResponseIsFast and usesCompression) as one row per part: { part, label, passed }.
function checklistRows(items: Record<string, unknown>): Record<string, Scalar>[] {
  return Object.entries(items)
    .filter(([, v]) => !!v && typeof v === "object" && typeof (v as { value?: unknown }).value === "boolean")
    .slice(0, ITEMS_PER_AUDIT)
    .map(([part, v]) => {
      const { label, value } = v as { label?: unknown; value: boolean };
      return { part, label: typeof label === "string" ? clip(label) : null, passed: value };
    });
}

// A list detail holds blocks, not rows (layout-shift culprits, forced reflow, LCP discovery): read each block's own rows.
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function rowsOf(entry: Record<string, unknown>, depth = 0): Record<string, Scalar>[] {
  if (depth < 2 && entry.type === "table" && Array.isArray(entry.items)) return entry.items.filter(isObj).flatMap((i) => rowsOf(i, depth + 1));
  if (depth < 2 && entry.type === "checklist" && isObj(entry.items)) return checklistRows(entry.items);
  if (depth < 2 && entry.type === "list-section" && isObj(entry.value)) return rowsOf(entry.value, depth + 1);
  return [flattenItem(entry)];
}

interface RawAudit {
  id?: string;
  title?: string;
  description?: string;
  score?: number | null;
  scoreDisplayMode?: string;
  displayValue?: string;
  numericValue?: number;
  numericUnit?: string;
  details?: { type?: string; data?: string; items?: unknown; overallSavingsMs?: number; overallSavingsBytes?: number };
}

// Keep what rooms use; drop screenshots (except the first-screen one and the full-page capture), traces and long tables.
export function trimPsi(json: unknown, requestedUrl: string): PsiResult {
  const lr = (json as { lighthouseResult?: Record<string, unknown> })?.lighthouseResult;
  if (!lr) return { ok: false, reason: "error", detail: "PageSpeed Insights returned no Lighthouse result." };
  const runtime = lr.runtimeError as { code?: string } | undefined;
  if (runtime?.code && runtime.code !== "NO_ERROR") {
    return { ok: false, reason: "blocked", detail: "Google's test browser could not load the page, so lab data is unavailable." };
  }
  const rawAudits = (lr.audits ?? {}) as Record<string, RawAudit>;
  const audits: Record<string, PsiAudit> = {};
  for (const [id, a] of Object.entries(rawAudits)) {
    if (DROP_AUDITS.has(id)) continue;
    const raw = a.details?.items;
    // A list detail's blocks are capped one by one, so a long first table cannot push out a later
    // node or checklist; a plain table is capped as a whole.
    const blocks = Array.isArray(raw) ? raw.filter(isObj).map((i) => rowsOf(i).filter((r) => Object.keys(r).length)) : [];
    const items = Array.isArray(raw)
      ? a.details?.type === "list"
        ? blocks.flatMap((b) => b.slice(0, ITEMS_PER_AUDIT)).slice(0, 3 * ITEMS_PER_AUDIT)
        : blocks.flat().slice(0, ITEMS_PER_AUDIT)
      : a.details?.type === "checklist" && raw && typeof raw === "object"
        ? checklistRows(raw as Record<string, unknown>)
        : undefined;
    audits[id] = {
      id,
      title: a.title ?? id,
      description: (a.description ?? "").slice(0, 500),
      score: typeof a.score === "number" ? a.score : null,
      scoreDisplayMode: a.scoreDisplayMode ?? "unknown",
      ...(a.displayValue !== undefined ? { displayValue: a.displayValue } : {}),
      ...(typeof a.numericValue === "number" ? { numericValue: a.numericValue } : {}),
      ...(a.numericUnit ? { numericUnit: a.numericUnit } : {}),
      ...(typeof a.details?.overallSavingsMs === "number" ? { savingsMs: a.details.overallSavingsMs } : {}),
      ...(typeof a.details?.overallSavingsBytes === "number" ? { savingsBytes: a.details.overallSavingsBytes } : {}),
      ...(items?.length ? { items } : {}),
    };
  }
  const categories: Extract<PsiResult, { ok: true }>["categories"] = {};
  const rawCats = (lr.categories ?? {}) as Record<string, { score?: number | null; auditRefs?: { id: string; weight: number; group?: string }[] }>;
  for (const id of ["performance", "accessibility", "best-practices", "seo"] as PsiCategoryId[]) {
    const c = rawCats[id];
    if (!c) continue;
    categories[id] = {
      score: typeof c.score === "number" ? Math.round(c.score * 100) : null,
      auditRefs: (c.auditRefs ?? []).map((r) => ({ id: r.id, weight: r.weight, ...(r.group ? { group: r.group } : {}) })),
    };
  }
  const shot = rawAudits["final-screenshot"]?.details?.data;
  const full = (lr.fullPageScreenshot as { screenshot?: { data?: unknown; width?: unknown; height?: unknown } } | undefined)?.screenshot;
  const fullPageScreenshot =
    full &&
    typeof full.data === "string" &&
    full.data.length <= FULL_PAGE_MAX_CHARS &&
    /^data:image\/(jpeg|png|webp);base64,/.test(full.data) &&
    typeof full.width === "number" &&
    full.width > 0 &&
    typeof full.height === "number" &&
    full.height > 0
      ? { data: full.data, width: full.width, height: full.height }
      : null;
  return {
    ok: true,
    strategy: "mobile",
    lighthouseVersion: String(lr.lighthouseVersion ?? ""),
    requestedUrl,
    finalUrl: String(lr.finalDisplayedUrl ?? lr.finalUrl ?? requestedUrl),
    fetchTime: String(lr.fetchTime ?? ""),
    categories,
    audits,
    screenshot: typeof shot === "string" && shot.startsWith("data:image/") ? shot : null,
    fullPageScreenshot,
    runWarnings: Array.isArray(lr.runWarnings) ? (lr.runWarnings as unknown[]).map(String).slice(0, 10) : [],
  };
}

const BLOCKED = /FAILED_DOCUMENT_REQUEST|ERRORED_DOCUMENT_REQUEST|DNS_FAILURE|NO_FCP|NOT_HTML|PAGE_HUNG|INSECURE_DOCUMENT_REQUEST/;

async function attempt(url: string, key: string, signal: AbortSignal): Promise<PsiResult & { retryable?: boolean }> {
  const params = new URLSearchParams({ url, strategy: "MOBILE", key });
  for (const c of CATEGORIES) params.append("category", c);
  let res: Response;
  try {
    res = await fetch(`${ENDPOINT}?${params}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === "TimeoutError" || signal.aborted)
      return { ok: false, reason: "timeout", detail: "Google's lab test did not finish in time, so lab data is unavailable." };
    return { ok: false, reason: "error", detail: "PageSpeed Insights could not be reached.", retryable: true };
  }
  if (res.ok) return trimPsi(await res.json().catch(() => null), url);
  const text = await res.text().catch(() => "");
  console.warn(`[psi] HTTP ${res.status}`);
  if (res.status === 429)
    return { ok: false, reason: "quota", detail: "Google's daily PageSpeed allowance is used up, so lab data is unavailable." };
  if (BLOCKED.test(text))
    return { ok: false, reason: "blocked", detail: "Google's test browser could not load the page, so lab data is unavailable." };
  return { ok: false, reason: "error", detail: "PageSpeed Insights returned an error, so lab data is unavailable.", retryable: res.status >= 500 };
}

// Settles, never rejects.
export async function runPsi(url: string, signal: AbortSignal): Promise<PsiResult> {
  const key = process.env.PSI_API_KEY?.trim();
  if (!key) return { ok: false, reason: "no_key", detail: "PageSpeed Insights is not configured, so Google lab data is unavailable." };
  const started = Date.now();
  let out = await attempt(url, key, signal);
  if (!out.ok && out.retryable && Date.now() - started < RETRY_IF_FAILED_WITHIN_MS && !signal.aborted) {
    out = await attempt(url, key, signal);
  }
  if (!out.ok) return { ok: false, reason: out.reason, detail: out.detail };
  return out;
}

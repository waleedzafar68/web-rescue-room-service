// Speed (PLAN step 3): Google's Lighthouse performance and best-practices results from the one
// PSI call, plus a few cause checks on the server HTML that stand alone when PSI fails. The
// score is Google's, unmodified. The app's own server-side timing is never used as a speed
// measure: it is not what a visitor on a phone experiences. The one exception is how long an empty
// app shell took to show its text in the renderer, an unscored issue labelled as measured that way.

import { load } from "cheerio";
import { z } from "zod";
import type {
  Fact,
  FactValue,
  Finding,
  PageContext,
  PsiAudit,
  Rebuttal,
  RebuttalInput,
  Room,
  RoomResult,
  ScoreLine,
  Severity,
  Target,
  LlmClient,
} from "@/lib/contracts";
import { lazySource } from "@/lib/collect/alt";
import { extractResources } from "@/lib/collect/page";
import { renderedFact } from "@/lib/collect/render";
import { byKindAndSeverity, clipSentence, sentenceFits } from "@/lib/findings";
import { severityRank } from "@/lib/score";
import { ADVICE, AUDIT_RULES, CLS, DOM_ELEMENTS, LCP_MS, METRICS, SPEED_SYSTEM, TBT_MS, heroImageAdvice, RB_URL_CAP, renderBlockingAdvice, savingsSeverity } from "./rules";

const SCRIPT_SIZE_AUDITS = new Set(["unused-javascript", "legacy-javascript", "legacy-javascript-insight", "duplicated-javascript", "duplicated-javascript-insight", "unminified-javascript"]);
const SKIP_MODES = new Set(["notApplicable", "manual", "informative", "error", "unknown"]);
const LABEL = "Google Lighthouse performance score (lab data, mobile)";
const CONTENT_WAIT_MS = 3_000; // an empty app shell's text taking longer than this to show is an issue

const snake = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

// shortcut: last two host labels (three for a two-letter country code after a short label, as in
// co.uk), not the public suffix list; upgrade if third-party counts look wrong on unusual TLDs.
export function siteOf(host: string): string {
  const p = host.toLowerCase().replace(/^www\./, "").split(".");
  const n = p.length > 2 && p[p.length - 1].length === 2 && p[p.length - 2].length <= 3 ? 3 : 2;
  return p.slice(-n).join(".");
}

function hostOf(u: string): string | null {
  try {
    return new URL(u).hostname;
  } catch {
    return null;
  }
}

function failing(a: PsiAudit | undefined): a is PsiAudit {
  return !!a && a.score !== null && a.score < 0.9 && !SKIP_MODES.has(a.scoreDisplayMode);
}

// First element snippet in an audit's rows: insight audits flatten to "snippet", older table
// audits to "node.snippet".
function firstSnippet(a: PsiAudit | undefined): string | null {
  for (const row of a?.items ?? [])
    for (const [k, v] of Object.entries(row)) if ((k === "snippet" || k.endsWith(".snippet")) && typeof v === "string" && v) return v;
  return null;
}

// The element Lighthouse timed as the main content, as its source snippet. Shared with Relevance and Content.
export function lcpSnippet(psi: Extract<Awaited<PageContext["psi"]>, { ok: true }>): string | null {
  const lcpAudit = ["lcp-breakdown-insight", "largest-contentful-paint-element", "lcp-discovery-insight"].map((id) => psi.audits[id]).find((a) => firstSnippet(a));
  return firstSnippet(lcpAudit);
}

// An address's last path segment, query and fragment removed.
const fileName = (u: string) => u.split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? u;

function elementType(snippet: string | null): "image" | "video" | "text" | "unknown" {
  if (!snippet) return "unknown";
  if (/^<(img|picture|image|svg)\b/i.test(snippet)) return "image";
  if (/^<video\b/i.test(snippet)) return "video";
  return "text";
}

// Facts from the server HTML: the plan's cause phrases that can be read without a browser.
export function htmlFacts(ctx: PageContext): Fact[] {
  const $ = load(ctx.html);
  // On an empty app shell, images and third-party scripts load after scripts run: they are read from the rendered page.
  const rendered = ctx.renderedHtml;
  const $img = rendered === undefined ? $ : load(rendered);
  const shown = (f: Fact): Fact => (rendered === undefined ? f : renderedFact(f));
  const scriptUrls = rendered === undefined ? ctx.resources.scripts : [...new Set([...ctx.resources.scripts, ...extractResources(rendered, ctx.finalUrl).scripts])];
  const site = siteOf(hostOf(ctx.finalUrl) ?? "");
  const thirdParty = [
    ...new Set(scriptUrls.map(hostOf).filter((h): h is string => !!h && siteOf(h) !== site)),
  ];
  const blocking = $("head script[src]")
    .toArray()
    .filter((el) => !$(el).is("[async], [defer], [type=module]"))
    .map((el) => $(el).attr("src") ?? "");
  const imgs = $img("img").toArray().filter((el) => !($img(el).attr("src") ?? "").startsWith("data:"));
  const unsized = imgs.filter((el) => !$img(el).attr("width") || !$img(el).attr("height"));
  // A lazy image's name is in its lazy attribute (data-src) when src is empty or a placeholder.
  const srcOf = (el: (typeof imgs)[number]) => {
    const src = ($img(el).attr("src") ?? "").trim();
    return src && !/^data:/i.test(src) ? src : ((lazySource(el) ?? "").trim().split(/[\s,]+/)[0] ?? "");
  };
  const unsizedNames = clip([...new Set(unsized.map((el) => fileName(srcOf(el))).filter(Boolean))].slice(0, 3).join(", "), 300);
  const inlineCss = $("style")
    .toArray()
    .reduce((n, el) => n + Buffer.byteLength($(el).text()), 0);
  const fonts = $('link[href*="fonts.googleapis.com/css"]')
    .toArray()
    .map((el) => $(el).attr("href") ?? "")
    .filter((h) => !/[?&]display=(swap|optional|fallback)/.test(h));
  const chain = [...ctx.redirects.map((r) => r.url), ctx.finalUrl];
  const encoding = ctx.headers["content-encoding"] ?? "";
  return [
    // shortcut: bytes are counted on the decoded text, so a legacy-charset page is off by a few percent; count raw bytes in safeFetch if the figure must be exact.
    ...(ctx.htmlTruncated ? [] : [{ id: "speed.html_bytes", value: Buffer.byteLength(ctx.html), source: "html" as const, label: "Size of the page HTML before compression (bytes)" }]),
    {
      id: "speed.html_compressed",
      value: /\b(gzip|br|deflate|zstd)\b/i.test(encoding),
      source: "headers",
      label: "The server sent the page HTML compressed",
      evidence: encoding ? clip(`content-encoding: ${encoding}`, 300) : "no content-encoding header",
    },
    { id: "speed.script_count", value: ctx.resources.scripts.length, source: "html", label: "Script files the page loads" },
    shown({ id: "speed.third_party_script_hosts", value: thirdParty.slice(0, 20), source: "html", label: "Other companies' servers the page loads scripts from" }),
    {
      id: "speed.blocking_head_scripts",
      value: blocking.length,
      source: "html",
      label: "Scripts in the page head without async or defer",
      ...(blocking[0] ? { evidence: clip(blocking[0], 300) } : {}),
    },
    shown({ id: "speed.image_count", value: imgs.length, source: "html", label: "Images in the server HTML" }),
    shown({
      id: "speed.images_without_dimensions",
      value: unsized.length,
      source: "html",
      label: "Images without width and height",
      ...(unsizedNames ? { evidence: unsizedNames } : {}),
    }),
    { id: "speed.html_element_count", value: $("*").length, source: "html", label: "Elements in the server HTML (before scripts run)" },
    { id: "speed.inline_css_bytes", value: inlineCss, source: "html", label: "Bytes of CSS inlined in the page" },
    { id: "speed.google_fonts_without_swap", value: fonts.slice(0, 5), source: "html", label: "Google Fonts links without display=swap" },
    {
      id: "speed.redirect_count",
      value: ctx.redirects.length,
      source: "headers",
      label: "Redirects before the page",
      ...(ctx.redirects.length ? { evidence: clip(chain.join(" -> "), 300) } : {}),
    },
  ];
}

function psiFacts(psi: Extract<Awaited<PageContext["psi"]>, { ok: true }>): Fact[] {
  const facts: Fact[] = [];
  const perf = psi.categories.performance;
  facts.push(
    { id: "psi.performance_score", value: perf?.score ?? null, source: "psi", label: LABEL },
    { id: "psi.best_practices_score", value: psi.categories["best-practices"]?.score ?? null, source: "psi", label: "Google Lighthouse best-practices score" },
    { id: "psi.lighthouse_version", value: psi.lighthouseVersion, source: "psi", label: "Lighthouse version and test time", evidence: psi.fetchTime },
  );
  for (const m of METRICS) {
    const a = psi.audits[m.audit];
    if (typeof a?.numericValue !== "number") continue;
    const value = m.unit === "ms" ? Math.round(a.numericValue) : Math.round(a.numericValue * 1000) / 1000;
    facts.push({ id: m.fact, value, source: "psi", label: m.label, ...(a.displayValue ? { evidence: a.displayValue } : {}) });
  }
  const breakdown = (perf?.auditRefs ?? [])
    .filter((r) => r.weight > 0)
    .map((r) => {
      const a = psi.audits[r.id];
      return { metric: r.id, title: a?.title ?? r.id, display: a?.displayValue ?? null, score: a?.score ?? null, weight: r.weight };
    });
  if (breakdown.length) facts.push({ id: "psi.score_breakdown", value: breakdown, source: "psi", label: "How Lighthouse weighs each lab metric" });

  const snippet = lcpSnippet(psi);
  if (snippet) {
    facts.push(
      { id: "psi.lcp_element", value: clip(snippet, 300), source: "psi", label: "The element Lighthouse timed as the main content", evidence: clip(snippet, 300) },
      { id: "psi.lcp_element_type", value: elementType(snippet), source: "psi", label: "Kind of main-content element" },
    );
  }
  const tp = psi.audits["third-parties-insight"] ?? psi.audits["third-party-summary"];
  const entities = [...new Set((tp?.items ?? []).map((r) => r.entity).filter((e): e is string => typeof e === "string" && !!e))];
  if (entities.length) facts.push({ id: "psi.third_party_entities", value: entities.slice(0, 10), source: "psi", label: "Third parties Lighthouse saw loading" });

  for (const [id, a] of Object.entries(psi.audits)) {
    if (!AUDIT_RULES[id] || !failing(a)) continue;
    const value: { [k: string]: FactValue } = { score: a.score };
    if (a.savingsMs !== undefined) value.savingsMs = Math.round(a.savingsMs);
    if (a.savingsBytes !== undefined) value.savingsBytes = Math.round(a.savingsBytes);
    // What Lighthouse itself flagged as blocking the first paint, so the fix can name the cause.
    if (AUDIT_RULES[id].target === "render_blocking") {
      const urls = (a.items ?? []).map((r) => r.url).filter((u): u is string => typeof u === "string" && !!u);
      if (urls.length) value.urls = urls.slice(0, RB_URL_CAP).map((u) => clip(u, 200));
    }
    // Lighthouse's own checklist of the parts that failed (the document check: noRedirects,
    // serverResponseIsFast, usesCompression), when the result carries it.
    const parts = (a.items ?? []).filter((r) => typeof r.part === "string" && typeof r.passed === "boolean");
    const failedParts = parts.filter((r) => !r.passed);
    if (parts.length) value.failedParts = failedParts.map((r) => r.part as string);
    // Lighthouse labels a failed part by the rule ("Request is discoverable"), which reads as a pass without the prefix.
    const labels = failedParts.map((r) => r.label).filter((l): l is string => typeof l === "string" && !!l);
    const partLabels = labels.length ? `Not met: ${labels.join("; ")}` : "";
    // Last resort: a named field of the first row, never an arbitrary string (a column could hold a type name).
    const row = a.items?.[0] ?? {};
    const named = [row.description, row.url, row.label, row.entity, ...Object.entries(row).filter(([k]) => k.endsWith(".nodeLabel")).map(([, v]) => v)].find(
      (v): v is string => typeof v === "string" && !!v,
    );
    const ev = [a.displayValue, partLabels].filter(Boolean).join(". ") || firstSnippet(a) || (parts.length ? "" : (named ?? ""));
    facts.push({ id: `psi.audit_${snake(id)}`, value, source: "psi", label: a.title, ...(ev ? { evidence: clip(ev, 300) } : {}) });
  }
  const doc = psi.audits["document-latency-insight"];
  if (typeof doc?.score === "number" && !SKIP_MODES.has(doc.scoreDisplayMode))
    facts.push({ id: "psi.document_test", value: doc.score >= 0.9 ? "pass" : "fail", source: "psi", label: "Google's check of the page's own request: redirects, first byte, compression" });
  // The protocol Google's Chrome used for the page itself (the app's own fetch always speaks HTTP/1.1).
  const page = (psi.audits["network-requests"]?.items ?? []).find((r) => r.resourceType === "Document" && typeof r.statusCode === "number" && r.statusCode >= 200 && r.statusCode < 300);
  if (typeof page?.protocol === "string" && page.protocol)
    facts.push({ id: "psi.document_protocol", value: page.protocol, source: "psi", label: "HTTP version Google's test browser used for the page", evidence: clip(`${page.protocol} ${page.url ?? ""}`.trim(), 300) });
  if (psi.runWarnings.length) facts.push({ id: "psi.run_warnings", value: psi.runWarnings.map((w) => clip(w, 200)), source: "psi", label: "Warnings from Google's test run" });
  return facts;
}

// shortcut: only scripts Lighthouse lists as partly unused carry a size here; read the request table in trimPsi if the heaviest file is ever missing.
function largestScript(psi: Extract<Awaited<PageContext["psi"]>, { ok: true }>, scripts: string[]): Fact | null {
  const rows = (psi.audits["unused-javascript"]?.items ?? []).filter((r): r is typeof r & { url: string; totalBytes: number } => typeof r.url === "string" && typeof r.totalBytes === "number");
  const top = rows.reduce<(typeof rows)[number] | null>((m, r) => (!m || r.totalBytes > m.totalBytes ? r : m), null);
  if (!top || top.totalBytes < 200_000) return null;
  const at = scripts.indexOf(top.url);
  // An address with no file name ("/js?id=...") prints its host and path; a script the HTML does not load names its host.
  const name = fileName(top.url).includes(".") ? fileName(top.url) : top.url.replace(/^https?:\/\//, "").split(/[?#]/)[0];
  const host = /^https?:\/\/([^/?#]+)/i.exec(top.url)?.[1];
  return {
    id: "speed.largest_script",
    value: { bytes: top.totalBytes, unusedBytes: typeof top.wastedBytes === "number" ? top.wastedBytes : null, position: at >= 0 ? at + 1 : null, of: scripts.length },
    source: "derived",
    label: "The largest script among those Google's test found partly unused",
    evidence: `${name}${at < 0 && host && !name.startsWith(host) ? ` from ${host}` : ""}, ${Math.round(top.totalBytes / 1000)} KB`,
  };
}

type Draft = Omit<Finding, "id" | "room">;

function draft(target: Target, severity: Severity, factIds: string[], over: Partial<Draft> = {}): Draft {
  const adv = ADVICE[target]!;
  return {
    kind: "issue",
    title: adv.title,
    severity,
    status: "measured",
    confidence: "confirmed",
    factIds,
    target,
    action: "change",
    effort: adv.effort,
    impact: adv.impact,
    recommendation: adv.recommendation,
    ...(adv.learnMoreUrl ? { learnMoreUrl: adv.learnMoreUrl } : {}),
    ...over,
  };
}

const num = (v: FactValue | undefined) => (typeof v === "number" ? v : null);

// The page HTML sent uncompressed, with its size when the whole page was read.
function compressionDraft(F: Record<string, Fact>, confidence: Draft["confidence"], line?: string): Draft {
  const bytes = num(F["speed.html_bytes"]?.value);
  const severity: Severity = (bytes ?? 0) >= 100_000 ? "medium" : "low";
  // The app's own request got it compressed while Google's browser did not (a host or CDN that
  // answers browsers differently): say whose request it was, and cite only what agrees.
  const ownCompressed = F["speed.html_compressed"]?.value === true;
  const size = bytes !== null && bytes >= 1000 ? `${Math.round(bytes / 1000)} KB` : null;
  return draft("compression", severity, ["psi.audit_document_latency_insight", "speed.html_bytes", ...(ownCompressed ? [] : ["speed.html_compressed"])].filter((x) => F[x]), {
    title: ownCompressed
      ? "Google's test browser received the page's HTML uncompressed"
      : size
        ? `The page's HTML is ${size} to download because it is sent uncompressed`
        : "The page's HTML is sent uncompressed",
    confidence: ownCompressed ? "likely" : confidence,
    impact: severity,
    effort: "hours",
    evidence: [line ?? F["speed.html_compressed"]?.evidence].filter((e): e is string => !!e),
  });
}
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
// Just over either mark, one decimal would print the mark itself (2542 ms as "2.5 s", 4040 ms as "4.0 s"),
// and two decimals would too from 2501 to 2504 ms, so those read at least 10 ms over the mark.
const lcpSecs = (ms: number) => {
  const mark = [LCP_MS.good, LCP_MS.poor].find((m) => ms > m && ms - m < 100);
  return mark === undefined ? secs(ms) : `${(Math.max(ms, mark + 10) / 1000).toFixed(2)} s`;
};

const HTTP_SOME_FILES = {
  title: "Some of the page's files are still served over HTTP/1.1",
  recommendation:
    "The page itself loads over a newer HTTP version, but some of its files come from a server that still uses HTTP/1.1. Serve them from your main host or a CDN that provides HTTP/2, or ask their provider to turn it on.",
};

// Lighthouse 13 insight audits carry their estimate only in the display text, such as
// "Est savings of 1,100 ms" or "Est savings of 16 KiB" (the space may be a no-break space).
// shortcut: English display text only; a localised or reworded string falls back to the table's severity.
export function parseSavings(text: string | undefined): { savingsMs?: number; savingsBytes?: number } {
  const m = /savings of\s*([\d.,]+)\s*(ms|s|KiB|MiB|kB|KB|MB)\b/i.exec(text ?? "");
  if (!m) return {};
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return {};
  const unit = m[2].toLowerCase();
  if (unit === "ms") return { savingsMs: n };
  if (unit === "s") return { savingsMs: n * 1000 };
  return { savingsBytes: n * (unit === "kib" ? 1024 : unit === "kb" ? 1000 : unit === "mib" ? 1_048_576 : 1_000_000) };
}

// The failing audit Google's test credits with the largest time saving (500 ms or more), leaving
// out the server's own checks (response time, redirects), whose saving is not the main content's.
function topSaving(F: Record<string, Fact>): { target: Target; fact: Fact; ms: number } | null {
  let best: { target: Target; fact: Fact; ms: number } | null = null;
  for (const [id, rule] of Object.entries(AUDIT_RULES)) {
    const fact = F[`psi.audit_${snake(id)}`];
    if (!fact || rule.target === "server_response" || rule.target === "redirects") continue;
    const ms = num((fact.value as { savingsMs?: FactValue } | null)?.savingsMs) ?? parseSavings(fact.evidence).savingsMs ?? 0;
    if (ms >= 500 && (!best || ms > best.ms)) best = { target: rule.target, fact, ms };
  }
  return best;
}

// Code-only findings and score working from the facts. Exported for tests.
export function analyse(facts: Fact[]): { findings: Finding[]; score: number | null; working: RoomResult["working"]; notes: string[]; psiOk: boolean; psiDetail: string } {
  const F = Object.fromEntries(facts.map((f) => [f.id, f]));
  const psiOk = F["psi.status"]?.value === "ok";
  const byTarget = new Map<Target, Draft>();
  const add = (d: Draft) => {
    const prev = byTarget.get(d.target);
    if (!prev) return void byTarget.set(d.target, d);
    prev.factIds = [...new Set([...prev.factIds, ...d.factIds])];
    prev.evidence = [...new Set([...(prev.evidence ?? []), ...(d.evidence ?? [])])].slice(0, 3);
    if (severityRank(d.severity) < severityRank(prev.severity)) Object.assign(prev, { severity: d.severity, impact: d.impact });
  };
  const notes: string[] = [];
  const rendered = F["speed.image_count"]?.source === "rendered"; // an empty app shell, read after its JavaScript ran
  // The audit's own browser waited this long for an empty app shell's text (visitors waiting;
  // searchability's client_rendered is the crawler side).
  const visibleMs = num(F["speed.content_visible_ms"]?.value);
  const slowContent = visibleMs !== null && visibleMs > CONTENT_WAIT_MS;

  const rbFact = F["psi.audit_render_blocking_insight"] ?? F["psi.audit_render_blocking_resources"];
  const urlsOf = (f: Fact | undefined) => (f?.value as { urls?: string[] } | undefined)?.urls;
  const rbUrls = urlsOf(F["psi.audit_render_blocking_insight"]) ?? urlsOf(F["psi.audit_render_blocking_resources"]);
  const head = num(F["speed.blocking_head_scripts"]?.value) ?? 0;
  if (psiOk) {
    const lcp = num(F["psi.lcp_ms"]?.value);
    if (lcp !== null && lcp > LCP_MS.good) {
      const kind = F["psi.lcp_element_type"]?.value;
      const base = ["psi.lcp_ms", ...(F["psi.lcp_element"] ? ["psi.lcp_element"] : [])];
      const evidence = [F["psi.lcp_element"]?.evidence].filter((e): e is string => !!e).map((e) => clip(e, 200));
      const severity: Severity = lcp > LCP_MS.poor ? "high" : "medium";
      if (kind === "image" || kind === "video")
        add(draft(kind === "image" ? "hero_image" : "hero_media", severity, base, { title: `The main content takes ${lcpSecs(lcp)} to appear on Google's test phone`, impact: "high", evidence }));
      else {
        // A slow text element: name a cause only when a fact supports it.
        const fcp = num(F["psi.fcp_ms"]?.value);
        const early = fcp !== null && fcp <= 1800 && lcp - fcp >= 1000;
        const over = { title: `The main content takes ${lcpSecs(lcp)} to appear on Google's test phone${early ? `, though the first content shows at ${secs(fcp)}` : ""}`, impact: "high" as const, evidence };
        const ids = [...base, ...(early ? ["psi.fcp_ms"] : [])];
        const top = rbFact || head > 0 ? null : topSaving(F);
        if (rbFact || head > 0)
          add(draft("render_blocking", severity, [...ids, ...(head > 0 ? ["speed.blocking_head_scripts"] : [])], { ...over, recommendation: renderBlockingAdvice(rbUrls, head) }));
        else if (top)
          add(
            draft(top.target, severity, [...new Set([...ids, top.fact.id, "psi.fcp_ms", "speed.blocking_head_scripts"])].filter((x) => F[x]), {
              ...over,
              confidence: "likely",
              recommendation: `Nothing in the page head was found holding up the first paint, so changing how head files load is not the fix here. Google's test puts its largest time saving (${Math.round(top.ms).toLocaleString("en-GB")} ms) on this: ${ADVICE[top.target]!.recommendation}`,
            }),
          );
        else
          // shortcut: filed under render_blocking although nothing blocks; add a target if this residual case shows up in a rerun.
          add(
            draft("render_blocking", severity, ids, {
              ...over,
              confidence: "likely",
              recommendation: `Google's test did not point to one cause. Open PageSpeed Insights and read the "Largest Contentful Paint" breakdown: it shows where the time goes.`,
            }),
          );
      }
    }
    const cls = num(F["psi.cls"]?.value);
    if (cls !== null && cls > CLS.good)
      add(draft("layout_shift", cls > CLS.poor ? "high" : "medium", ["psi.cls"], { title: `Content jumps while loading (layout shift ${cls}, lab)` }));
    const tbt = num(F["psi.tbt_ms"]?.value);
    if (tbt !== null && tbt > TBT_MS.good)
      add(
        draft("javascript_weight", tbt > TBT_MS.poor ? "medium" : "low", ["psi.tbt_ms"], {
          title: `The page is busy for ${Math.round(tbt)} ms and slow to respond to taps (lab)`,
        }),
      );
    const docProtocol = F["psi.document_protocol"]?.value;
    for (const [id, rule] of Object.entries(AUDIT_RULES)) {
      const f = F[`psi.audit_${snake(id)}`];
      if (!f) continue;
      const raw = (f.value ?? {}) as { savingsMs?: number; savingsBytes?: number; urls?: string[]; failedParts?: string[] };
      const v = raw.savingsMs === undefined && raw.savingsBytes === undefined ? parseSavings(f.evidence) : raw;
      const banded = v.savingsMs !== undefined || v.savingsBytes !== undefined;
      const severity = savingsSeverity(v.savingsMs, v.savingsBytes, rule.severity);
      // Google measured little or no shift: say images can shift, never that content jumps.
      if (rule.target === "layout_shift" && cls !== null && cls <= CLS.good) {
        if (id !== "unsized-images") continue;
        const n = num(F["speed.images_without_dimensions"]?.value) ?? 0;
        const measured = `(Google's test measured ${cls === 0 ? "no shift" : "only a small shift"})`;
        add(
          draft("layout_shift", "low", [f.id, "psi.cls", "speed.images_without_dimensions"].filter((x) => F[x]), {
            title: n > 0 ? `${n} image${n === 1 ? " has" : "s have"} no set width and height, so the page can shift as ${n === 1 ? "it loads" : "they load"} ${measured}` : `Some images have no set width and height, so the page can shift as they load ${measured}`,
            impact: "low",
            evidence: [clip(`${f.label}${f.evidence ? `: ${f.evidence}` : ""}`, 200)],
          }),
        );
        continue;
      }
      // Google's document check bundles redirects, first byte and compression: name the part that
      // failed. Lighthouse's own checklist says which; without it, a byte saving means compression,
      // and a time saving is the redirect or the first byte, so with a redirect both stay, as likely.
      if (id === "document-latency-insight") {
        const parts = Array.isArray(raw.failedParts) ? raw.failedParts : null;
        const bytesSaved = (v.savingsBytes ?? 0) > 0;
        const uncompressed = parts ? parts.includes("usesCompression") : bytesSaved;
        const redirected = parts ? parts.includes("noRedirects") : (num(F["speed.redirect_count"]?.value) ?? 0) >= 1 || !!F["psi.audit_redirects"];
        const slow = parts ? parts.includes("serverResponseIsFast") : !bytesSaved;
        const line = clip(`${f.label}${f.evidence ? `: ${f.evidence}` : ""}`, 200);
        if (uncompressed) add(compressionDraft(F, "confirmed", line));
        if (redirected)
          add(
            draft("redirects", severity, [f.id, ...["speed.redirect_count", "psi.audit_redirects"].filter((x) => F[x])], {
              title: "A redirect adds a wait before the page starts to load",
              confidence: parts ? "confirmed" : "likely",
              evidence: [F["speed.redirect_count"]?.evidence ?? F["psi.audit_redirects"]?.evidence ?? line].map((e) => clip(e, 200)),
            }),
          );
        if (!slow) continue;
        // Below: the first byte, as the generic draft. Inferred beside a redirect, it is only likely.
        if (!parts && redirected) {
          add(draft("server_response", severity, [f.id], { evidence: [line], confidence: "likely", ...(banded && severity !== "high" ? { impact: severity === "medium" ? "medium" : "low" } : {}) }));
          continue;
        }
      }
      add(
        draft(rule.target, severity, [f.id], {
          evidence: [clip(`${f.label}${f.evidence ? `: ${f.evidence}` : ""}`, 200)],
          // A measured saving sets the impact too, so a small saving never sorts as high impact.
          ...(banded && severity !== "high" ? { impact: severity === "medium" ? "medium" : "low" } : {}),
          // The fix names what Google's test flagged: scripts, stylesheets or both.
          ...(rule.target === "render_blocking" ? { recommendation: renderBlockingAdvice(rbUrls, head) } : {}),
          // Script size audits on a quiet main thread (lab Total Blocking Time at or under 200 ms).
          ...(SCRIPT_SIZE_AUDITS.has(id) && tbt !== null && tbt <= TBT_MS.good ? { title: "Scripts are larger than they need to be (Google's lab test measured little blocking)" } : {}),
          // The page itself came over a newer HTTP version: the audit is about some of its files.
          ...(rule.target === "http_version" && typeof docProtocol === "string" && !/^http\/1/i.test(docProtocol) ? { ...HTTP_SOME_FILES, factIds: [f.id, "psi.document_protocol"] } : {}),
        }),
      );
    }
    if (typeof docProtocol === "string" && /^http\/1/i.test(docProtocol))
      add(draft("http_version", "low", ["psi.document_protocol"], { evidence: [clip(F["psi.document_protocol"].evidence ?? docProtocol, 200)] }));
    notes.push(
      "Lab data from one Lighthouse run on Google's test phone, not from real visitors. After a fix, do not expect real-visitor figures to change at once.",
      "Interaction speed for real visitors (INP) needs field data; Total Blocking Time is the lab stand-in.",
    );
    if (Array.isArray(F["psi.run_warnings"]?.value)) notes.push("Google's test run reported warnings, so treat these numbers with care.");
    if (F["speed.app_shell"]?.value === true && (num(F["psi.lcp_ms"]?.value) === null || num(F["psi.performance_score"]?.value) === null))
      notes.push("Google's speed test ended while the page was still showing its loading screen, so its timings could not be measured.");
  } else {
    // Google's test did not run: say so, and report the causes visible in the server HTML.
    byTarget.set("audit_coverage", {
      kind: "advisory",
      title: "Google's speed test could not run, so there is no lab score",
      severity: "info",
      status: "not-measured",
      confidence: "confirmed",
      factIds: ["psi.status"],
      target: "audit_coverage",
      action: "change",
      effort: "hours",
      impact: "low",
      recommendation: "Run the audit again later; the checks below come from the page HTML only.",
    });
    if (head > 0)
      add(
        draft("render_blocking", head >= 3 ? "medium" : "low", ["speed.blocking_head_scripts"], {
          title: `${head} script${head > 1 ? "s" : ""} in the page head hold up the first paint`,
          confidence: "likely",
          recommendation: renderBlockingAdvice(undefined, head),
        }),
      );
    const unsized = num(F["speed.images_without_dimensions"]?.value) ?? 0;
    if (unsized > 0)
      add(
        draft("layout_shift", unsized >= 5 ? "medium" : "low", ["speed.images_without_dimensions"], {
          title: `${unsized} image${unsized > 1 ? "s have" : " has"} no width and height, so content may jump`,
          confidence: "likely",
        }),
      );
    const els = num(F["speed.html_element_count"]?.value) ?? 0;
    if (els > DOM_ELEMENTS.warn)
      add(
        draft("dom_size", els > DOM_ELEMENTS.high ? "medium" : "low", ["speed.html_element_count"], {
          title: `The page has ${els.toLocaleString("en-GB")} elements before any script runs`,
          confidence: "likely",
        }),
      );
    const hosts = Array.isArray(F["speed.third_party_script_hosts"]?.value) ? (F["speed.third_party_script_hosts"]!.value as string[]) : [];
    if (hosts.length >= 3)
      add(
        draft("third_party_scripts", hosts.length >= 6 ? "medium" : "low", ["speed.third_party_script_hosts"], {
          title: `Scripts load from ${hosts.length} other companies' servers`,
          confidence: "likely",
          evidence: hosts.slice(0, 3),
        }),
      );
    const fonts = F["speed.google_fonts_without_swap"]?.value;
    if (Array.isArray(fonts) && fonts.length) add(draft("font_loading", "low", ["speed.google_fonts_without_swap"], { confidence: "likely" }));
    notes.push(rendered ? "Google's lab test was unavailable, so these causes come from the page HTML alone." : "Google's lab test was unavailable, so these causes come from the page HTML alone, before any script runs.");
  }
  if (rendered)
    notes.push("The server sent an empty app shell, so the image and third-party script checks read the page after its JavaScript ran; the head scripts, page size and compression checks read the HTML the server sends.");

  // The app's own fetch asked for compression and got none; skipped when Google's document check
  // passed, or its checklist says compression passed.
  const docParts = (F["psi.audit_document_latency_insight"]?.value as { failedParts?: string[] } | undefined)?.failedParts;
  if (
    F["speed.html_compressed"]?.value === false &&
    (num(F["speed.html_bytes"]?.value) ?? 0) >= 20_000 &&
    F["psi.document_test"]?.value !== "pass" &&
    (!Array.isArray(docParts) || docParts.includes("usesCompression"))
  )
    add(compressionDraft(F, "likely"));

  const hops = num(F["speed.redirect_count"]?.value) ?? 0;
  if (hops >= 2)
    add(
      draft("redirects", "low", ["speed.redirect_count"], {
        title: `Visitors pass through ${hops} redirects before the page`,
        evidence: F["speed.redirect_count"]?.evidence ? [clip(F["speed.redirect_count"].evidence, 200)] : [],
      }),
    );
  const inline = num(F["speed.inline_css_bytes"]?.value) ?? 0;
  // Over ~50 KB it is bulk CSS rather than first-screen CSS, so it is not offered as a strength;
  // nor beside a failed render-blocking audit, unless every file it flagged is a script.
  const cssBlocks = !!rbFact && !(rbUrls?.length && rbUrls.every((u) => /\.m?js(?:$|[?#])/i.test(u)));
  if (inline >= 1024 && inline <= 50_000 && !cssBlocks)
    add(draft("inline_css", "info", ["speed.inline_css_bytes"], { kind: "strength", action: "keep", confidence: "likely" }));
  // Where Google's test timed the main content, the wait is evidence on that finding, not a second issue.
  const lcpDraft = [...byTarget.values()].find((d) => d.factIds.includes("psi.lcp_ms"));
  const ownWait = slowContent && !(psiOk && num(F["psi.lcp_ms"]?.value) !== null);
  notes.push(
    ownWait || (slowContent && lcpDraft)
      ? "Apart from the wait for this page's text, measured in the audit's own browser and labelled so, the audit never uses its own server's timing as a speed measure: it is not what a visitor on a phone sees."
      : "The audit never uses its own server's timing as a speed measure: it is not what a visitor on a phone sees.",
  );

  // Post-pass: each fix and evidence line rests on its own fact.
  const shift = byTarget.get("layout_shift");
  const unsized = num(F["speed.images_without_dimensions"]?.value) ?? 0;
  if (shift && unsized > 0) {
    shift.factIds = [...new Set([...shift.factIds, "speed.images_without_dimensions"])];
    const names = F["speed.images_without_dimensions"].evidence ?? "";
    if (names) shift.evidence = [`Images with no width and height in the HTML: ${names}${unsized > 3 ? ` (${unsized} in all)` : ""}`, ...(shift.evidence ?? [])].slice(0, 3);
  }
  const hero = byTarget.get("hero_image");
  if (hero) {
    const parts = (F["psi.audit_lcp_discovery_insight"]?.value as { failedParts?: string[] } | undefined)?.failedParts;
    const snippet = F["psi.lcp_element"]?.value;
    const imageAudit = ["psi.audit_image_delivery_insight", "psi.audit_modern_image_formats", "psi.audit_uses_optimized_images", "psi.audit_uses_responsive_images"].some((x) => F[x]);
    // Only the template sentence is replaced, so the slow-text branch keeps its reason for filing here.
    const advice = heroImageAdvice(Array.isArray(parts) ? parts : null, typeof snippet === "string" ? snippet : null, imageAudit);
    const t = ADVICE.hero_image!.recommendation;
    hero.recommendation = hero.recommendation.includes(t) ? hero.recommendation.replace(t, advice) : advice;
  }
  const font = byTarget.get("font_loading");
  if (font) {
    const fonts = F["speed.google_fonts_without_swap"]?.value;
    const advice = `Add font-display: swap to your web fonts${Array.isArray(fonts) && fonts.length ? " (or &display=swap to the Google Fonts link)" : ""} and preload the main face.`;
    const t = ADVICE.font_loading!.recommendation;
    font.recommendation = font.recommendation.includes(t) ? font.recommendation.replace(t, advice) : advice;
  }
  const js = byTarget.get("javascript_weight");
  const big = F["speed.largest_script"];
  if (js && big) {
    const v = big.value as { unusedBytes: number | null; position: number | null; of: number };
    js.factIds = [...new Set([...js.factIds, big.id])];
    js.evidence = [
      `Largest script Google's test found partly unused: ${big.evidence}${v.unusedBytes ? ` (about ${Math.round(v.unusedBytes / 1000)} KB unused)` : ""}${v.position ? `, script tag ${v.position} of ${v.of} in the HTML` : ""}`,
      ...(js.evidence ?? []),
    ].slice(0, 3);
    js.recommendation += v.position
      ? " Start with the largest script (named in the evidence): remove what this page does not use, or split it so the first screen loads only its own part."
      : " The largest script (named in the evidence) is not one of the page's own script tags: find which script or embed loads it before trimming anything.";
  }

  const waitEvidence = visibleMs !== null ? `This audit's browser first showed the page's text ${secs(visibleMs)} after it started loading the page` : "";
  if (slowContent && lcpDraft) {
    lcpDraft.factIds = [...new Set([...lcpDraft.factIds, "speed.content_visible_ms"])];
    lcpDraft.evidence = [...(lcpDraft.evidence ?? []).slice(0, 2), `${waitEvidence} (in its own browser, not Google's test phone)`];
  }
  // Like every other finding here, the wait leaves Google's score alone.
  const wait: Finding[] =
    ownWait && visibleMs !== null
      ? [
          {
            id: "speed.content_wait",
            room: "speed",
            kind: "issue",
            title: `Visitors wait about ${secs(visibleMs)} for the content to appear`,
            severity: "medium",
            status: "measured",
            confidence: "likely",
            factIds: ["speed.content_visible_ms"],
            target: "javascript_weight",
            action: "change",
            effort: "half-day",
            impact: "medium",
            recommendation:
              "This was measured by this audit's own browser on a server connection, with images and fonts not loaded, and the time includes the audit's own safety checks on each file the page fetched, so treat it as a rough guide; a phone on a slow network may take longer. Let the page's text show as soon as the page opens: shorten or remove any loading screen or intro animation, and load the scripts that draw the first screen before anything else.",
            evidence: [waitEvidence],
          },
        ]
      : [];

  const findings: Finding[] = [...byTarget.values()]
    .map(({ evidence, ...d }): Finding => ({ ...d, ...(evidence?.length ? { evidence } : {}), id: `speed.${d.target}`, room: "speed" as const }))
    .concat(wait)
    .sort(byKindAndSeverity());

  const score = psiOk ? num(F["psi.performance_score"]?.value) : null;
  let working: RoomResult["working"] = null;
  if (score !== null) {
    const breakdown = (Array.isArray(F["psi.score_breakdown"]?.value) ? F["psi.score_breakdown"]!.value : []) as {
      metric: string;
      title: string;
      display: string | null;
      score: number | null;
      weight: number;
    }[];
    const lines: ScoreLine[] = breakdown.map((b) => {
      const fact = METRICS.find((m) => m.audit === b.metric)?.fact;
      return {
        check: `${b.title}${b.display ? ` ${b.display}` : ""}`,
        result: b.score === null ? "not-measured" : b.score >= 0.9 ? "pass" : b.score >= 0.5 ? "partial" : "fail",
        points: b.score === null ? 0 : Math.round(b.score * b.weight * 10) / 10,
        outOf: b.weight,
        factIds: ["psi.score_breakdown", ...(fact && F[fact] ? [fact] : [])],
      };
    });
    const bp = num(F["psi.best_practices_score"]?.value);
    if (bp !== null)
      lines.push({ check: `Best practices, Google's separate score: ${bp} of 100`, result: "advisory", points: 0, factIds: ["psi.best_practices_score"] });
    working = {
      method: "Google's Lighthouse performance score, shown unmodified: each lab metric's score times its weight, summed.",
      lines,
    };
  }
  const psiDetail = F["psi.status"]?.evidence ?? "Google's lab test was unavailable.";
  return { findings, score, working, notes, psiOk, psiDetail };
}

// The helper renders facts as established by code, so page-controlled text (quoted tags, element
// snippets, attribute strings) is kept out of them: values from the page's own files and every
// evidence quote are dropped. Shared with Access.
const PAGE_SOURCES = new Set<Fact["source"]>(["html", "rendered", "headers", "robots", "sitemap", "stylesheet", "script", "image", "linked-page"]);
export function promptFacts(facts: Fact[]): Fact[] {
  return facts
    .filter((f) => f.id !== "psi.lcp_element" && f.id !== "psi.score_breakdown")
    .filter((f) => !(PAGE_SOURCES.has(f.source) && (typeof f.value === "string" || (typeof f.value === "object" && f.value !== null))))
    .map((f) => ({ id: f.id, value: f.value, source: f.source, ...(f.label ? { label: f.label } : {}) }));
}

// A "why" sentence that names an effect its own fact rules out: [pattern, fact, at or under].
const RULED_OUT: [RegExp, string, number][] = [
  [/\b(blank|white|empty) (screen|page)\b/i, "psi.fcp_ms", 1800],
  [/\b(jump|shift)/i, "psi.cls", CLS.good],
  [/\bslow\b[^.]*\btaps?\b|\btaps?\b[^.]*\bslow/i, "psi.tbt_ms", TBT_MS.good],
];
function ruledOut(sentence: string, facts: Fact[]): boolean {
  return RULED_OUT.some(([re, id, max]) => {
    const v = facts.find((f) => f.id === id)?.value;
    return typeof v === "number" && v <= max && re.test(sentence);
  });
}

// No length caps on model output: it is clipped in code (three picks, a 240-character why), so a long answer is not thrown away.
const RankSchema = z.object({
  top: z.array(z.object({ findingId: z.string(), why: z.string().min(1) })),
});

export const room: Room = {
  id: "speed",

  async collect(ctx) {
    const seen = await (ctx.rendered ?? ctx); // Google's lab test runs meanwhile
    const facts = htmlFacts(seen);
    // An empty app shell (the render was needed, whether or not it worked), and how long the
    // audit's own browser took to show its text.
    const render = seen.render;
    if (render && render.status !== "not-needed")
      facts.push({ id: "speed.app_shell", value: true, source: "html", label: "The server sent an empty app shell that scripts fill in" });
    if (render?.status === "rendered" && typeof render.contentVisibleMs === "number")
      facts.push({
        id: "speed.content_visible_ms",
        value: Math.round(render.contentVisibleMs),
        source: "rendered",
        label: "Time until the page first showed its text in this audit's own browser (ms)",
      });
    const psi = await ctx.psi;
    facts.push({
      id: "psi.status",
      value: psi.ok ? "ok" : psi.reason,
      source: "psi",
      label: "Google lab test status",
      ...(psi.ok ? {} : { evidence: psi.detail }),
    });
    if (psi.ok) {
      facts.push(...psiFacts(psi));
      const big = largestScript(psi, ctx.resources.scripts);
      if (big) facts.push(big);
    }
    return facts;
  },

  async interpret({ facts }, llm) {
    const a = analyse(facts);
    let findings = a.findings;
    let usedLlm = false;
    let llmFailure: string | null = null;
    const issues = findings.filter((f) => f.kind === "issue" && f.status === "measured");
    if (llm && issues.length) {
      const r = await llm.json({
        system: SPEED_SYSTEM,
        task: `Pick up to three of the findings below that would help a visitor on a phone most, most useful first, and say in one plain sentence why each matters (no new numbers). Your order is used only between findings of the same severity.
In "why", first say what was measured, using the time, size or count given for that finding in its row or its evidence, then who it affects. State an effect (a blank screen, slow taps, content jumping) only when a fact measures it.
Findings (id | severity | title | fix):
${issues.map((f) => `- ${f.id} | ${f.severity} | ${f.title} | fix: ${f.recommendation}`).join("\n")}
Answer with {"top":[{"findingId":"<id from the list>","why":"..."}]}. Examples show the shape and tone only; take every detail from this page's findings. Example 1: {"top":[{"findingId":"speed.example_one","why":"Google's test measured about 2 seconds of waiting on these files, which visitors on slower phones feel most."}]}. Example 2: {"top":[{"findingId":"speed.example_two","why":"The photos could be about 300 KB lighter, which saves data for visitors on mobile plans."}]}`,
        facts: promptFacts(facts),
        // Lighthouse's own wording per finding (audit titles, savings, element snippets) is evidence.
        evidence: issues
          .filter((f) => f.evidence?.length)
          .map((f) => `${f.id}: ${f.evidence!.map((q) => `"${q}"`).join(" | ")}`)
          .join("\n"),
        schema: RankSchema,
        maxTokens: 500,
      });
      if (r.ok) {
        const ids = new Set(issues.map((f) => f.id));
        const top = r.data.top.filter((t) => ids.has(t.findingId)).slice(0, 3);
        if (top.length) {
          usedLlm = true;
          const why = new Map(top.map((t) => [t.findingId, t.why.trim()]));
          const order = top.map((t) => t.findingId);
          findings = findings
            .map((f) => (why.has(f.id) && sentenceFits(why.get(f.id)!, f, facts) && !ruledOut(why.get(f.id)!, facts) ? { ...f, recommendation: `${f.recommendation} Why it matters: ${clipSentence(why.get(f.id)!, 240)}` } : f))
            .sort(byKindAndSeverity(order));
        }
      } else llmFailure = r.detail;
    }
    return {
      room: "speed",
      score: a.score,
      outOf: 100,
      scoreLabel: a.psiOk ? LABEL : "No lab score: Google's speed test did not run",
      working: a.working,
      findings,
      notes: a.notes,
      ...(!a.psiOk
        ? { degraded: { reason: "psi_unavailable" as const, detail: a.psiDetail } }
        : llmFailure
          ? { degraded: { reason: "llm_unavailable" as const, detail: llmFailure } }
          : {}),
      usedLlm,
    };
  },

  async rebut(input: RebuttalInput, llm: LlmClient): Promise<Rebuttal | null> {
    return rebuttal("speed", SPEED_SYSTEM, input, llm);
  },
};

const RebutSchema = z.object({ text: z.string().min(1), concedes: z.boolean() }); // cut to 70 words in code

// One short reply in a disagreement, at most about 60 words.
export async function rebuttal(roomId: "speed" | "access", system: string, input: RebuttalInput, llm: LlmClient): Promise<Rebuttal | null> {
  const mine = input.conflict[input.side];
  const theirs = input.conflict[input.side === "a" ? "b" : "a"];
  const r = await llm.json({
    system,
    task: `Another room disagrees with your recommendation. Reply in at most 60 plain words: defend it with the cited facts, or concede if their point protects visitors more.
Yours: ${mine.title}. ${mine.recommendation}
Theirs (${theirs.room}): ${theirs.title}. ${theirs.recommendation}
Trade-off: ${input.conflict.tradeoff}${input.conflict.rule ? `. Standing rule: ${input.conflict.rule}` : ""}
Answer with {"text":"...","concedes":false}. Example: {"text":"Keep the tag, but load it after the page is usable; that keeps measurement and cuts the delay.","concedes":true}`,
    facts: promptFacts(input.facts),
    schema: RebutSchema,
    maxTokens: 300,
  });
  if (!r.ok) return null;
  const words = r.data.text.trim().split(/\s+/);
  const text = words.length > 70 ? `${words.slice(0, 70).join(" ")}...` : words.join(" ");
  return { conflictId: input.conflict.id, room: roomId, findingId: mine.findingId, text, concedes: r.data.concedes };
}

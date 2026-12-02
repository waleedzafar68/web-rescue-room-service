// The deep audit report as one self-contained HTML document for the PDF (docs/ARCHITECTURE.md "Deep
// audits", PDF). Pure. Every value from the report goes through esc(); the only unescaped strings are
// this module's own markup and CSS. The document loads nothing: a default-src 'none' CSP that allows
// only data: images, no script, stylesheet link, font or link target, and audited addresses printed as
// text. The only images are the pages' screenshots, our own JPEG data URIs (isShotUri). Severity and
// plan bands carry words, so the PDF reads in black and white.

import { EFFORT_LABELS, ROOM_TITLES, SEVERITIES, type ActionPlan, type AuditRoomId, type Finding, type PlanItem, type Severity } from "@/lib/contracts";
import { isShotUri, shotCaption, SKIP_LABELS, type DeepAuditView, type DeepMode, type DeepPagePdf, type SiteIssue } from "./contracts";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function esc(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

const SEVERITY: Record<Severity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Note" };
const VERDICT: Record<ActionPlan["verdict"], string> = { "strong-foundation": "Strong foundation", "needs-work": "Needs work", "critical-issues": "Critical issues" };
const BANDS = { now: "Now: fix this week", next: "Next: within a month", later: "Later: the backlog" } as const;
const LATER_MAX = 15;
const ADDRESSES_MAX = 10;
const EXAMPLES_MAX = 5;

const day = (iso: string) => iso.slice(0, 10);
const base = (id: string) => id.replace(/#\d+$/, "");

const CSS = `
@page { size: A4; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 10.5pt; line-height: 1.45; color: #15232d; }
h1 { font-size: 22pt; margin: 0 0 4pt; line-height: 1.1; }
h2 { font-size: 15pt; margin: 18pt 0 6pt; border-bottom: 2px solid #15232d; padding-bottom: 2pt; }
h3 { font-size: 12pt; margin: 12pt 0 4pt; }
p { margin: 3pt 0; }
ul, ol { margin: 3pt 0; padding-left: 16pt; }
table { border-collapse: collapse; width: 100%; margin: 4pt 0; }
th, td { border-bottom: 1px solid #c4cdc8; padding: 3pt 5pt; text-align: left; vertical-align: top; }
th { border-bottom: 2px solid #15232d; }
.cover { border: 2px solid #15232d; padding: 12pt; }
.muted { color: #4b5a63; }
.small { font-size: 9pt; }
.addr { overflow-wrap: anywhere; word-break: break-word; }
.item { break-inside: avoid; margin: 0 0 8pt; }
.sev { font-weight: 700; }
.quote { border-left: 3pt solid #f4c21b; background: #f6f7f4; padding: 3pt 6pt; font-size: 9.5pt; overflow-wrap: anywhere; }
.band { font-weight: 700; padding: 3pt 6pt; margin: 10pt 0 4pt; break-after: avoid; }
.band-now { background: #c8161d; color: #fff; }
.band-next { background: #f4c21b; color: #15232d; }
.band-later { background: #1d6b43; color: #fff; }
.counts { display: flex; gap: 6pt; margin: 6pt 0; }
.counts div { border: 1px solid #15232d; padding: 4pt 6pt; flex: 1; }
.counts b { display: block; font-size: 14pt; }
.notice { border: 2px solid #15232d; border-left-width: 6pt; padding: 4pt 6pt; margin: 6pt 0; }
.page { break-before: auto; border-top: 2px solid #15232d; margin-top: 14pt; padding-top: 6pt; }
h2 + .page { border-top: 0; margin-top: 0; }
.sub { font-weight: 700; break-after: avoid; }
.pagehead { display: flex; gap: 10pt; align-items: flex-start; break-inside: avoid; }
.pagehead > div { flex: 1; min-width: 0; }
.shot { margin: 0; width: 48mm; flex: none; break-inside: avoid; }
.shot img { display: block; width: 100%; height: auto; max-height: 110mm; object-fit: contain; object-position: top; border: 1px solid #15232d; }
.shot figcaption { font-size: 8.5pt; color: #4b5a63; margin-top: 2pt; }
`;

function sev(s: Severity): string {
  return `<span class="sev">${esc(SEVERITY[s])}:</span>`;
}

function pagesText(issue: SiteIssue, audited: number): string {
  return `On ${issue.pageCount} of ${issue.checkedPages} pages${issue.checkedPages === audited ? "" : " checked"}`;
}

function planItems(items: PlanItem[], issues: Map<string, SiteIssue>, audited: number): string {
  return items
    .map((i) => {
      const issue = issues.get(i.findingId);
      const meta = [SEVERITY[i.severity], EFFORT_LABELS[i.effort], ROOM_TITLES[i.room], issue ? pagesText(issue, audited) : null].filter(Boolean).join(". ");
      return `<div class="item"><p><b>${esc(i.title)}</b></p><p>${esc(i.why)}</p><p class="small">How to check: ${esc(i.checkIt)}</p><p class="small muted">${esc(meta)}.</p></div>`;
    })
    .join("");
}

function cover(v: DeepAuditView): string {
  const r = v.report!;
  const ai = r.ai === "live" ? "AI and code checks" : "Code checks only, no AI";
  return `<div class="cover">
<h1>Website audit: ${esc(r.site)}</h1>
<p>${esc(day(r.generatedAt))}. ${esc(r.mode === "full" ? "Full" : "Standard")} deep audit. ${esc(r.counts.audited)} ${r.counts.audited === 1 ? "page" : "pages"} audited. ${esc(ai)}.</p>
<p>Started from <span class="addr">${esc(r.startUrl)}</span></p>
<p><b>Verdict: ${esc(VERDICT[r.plan.verdict])}</b></p>
${r.partial ? `<p class="notice">${esc(r.partial)}</p>` : ""}
</div>`;
}

function summary(v: DeepAuditView): string {
  const r = v.report!;
  const tiles: [string, number][] = [
    ["Pages audited", r.counts.audited],
    ["Failed", r.counts.failed],
    ["Left out", r.counts.skipped],
    ["Not visited: page limit", r.counts.notCrawled],
  ];
  const rooms = r.rooms
    .map(
      (x) =>
        `<tr><td>${esc(ROOM_TITLES[x.room])}</td><td>${x.average === null ? "Not measured" : `${esc(x.average)} of 100`}${x.label ? `<div class="small muted">${esc(x.label)}</div>` : ""}</td><td>${esc(x.measuredPages)}${x.otherPages ? `<div class="small muted">${esc(x.otherPages)} scored another way</div>` : ""}</td></tr>`,
    )
    .join("");
  const worst = r.worstPages
    .map((w) => `<li><span class="addr">${esc(w.url)}</span>: health ${esc(w.health)} of 100${w.topIssue ? `. Worst issue: ${esc(w.topIssue)}` : ""}</li>`)
    .join("");
  const left = r.skipped
    .map((s) => {
      const ex = s.examples
        .slice(0, EXAMPLES_MAX)
        .map((e) => `<li class="addr small">${esc(e.url)}${e.status ? ` (HTTP ${esc(e.status)})` : ""}${e.detail ? `: ${esc(e.detail)}` : ""}</li>`)
        .join("");
      return `<div class="item"><p><b>${esc(s.count)}</b> left out: ${esc(SKIP_LABELS[s.reason])}.</p>${ex ? `<ul>${ex}</ul>` : ""}</div>`;
    })
    .join("");
  return `<h2>Summary</h2>
<p>${esc(r.plan.summary)}</p>
<div class="counts">${tiles.map(([k, n]) => `<div><b>${esc(n)}</b>${esc(k)}</div>`).join("")}</div>
<h3>Rooms across the site</h3>
<table><thead><tr><th>Room</th><th>Average</th><th>Pages measured</th></tr></thead><tbody>${rooms}</tbody></table>
${worst ? `<h3>Pages in the worst health</h3><ol>${worst}</ol>` : ""}
<h3>What was checked</h3>
<ul>${r.coverage.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
${left ? `<h3>Left out</h3>${left}` : ""}`;
}

function sitePlan(v: DeepAuditView, issues: Map<string, SiteIssue>): string {
  const r = v.report!;
  const p = r.plan;
  const n = r.counts.audited;
  const more = p.later.length - LATER_MAX;
  return `<h2>The site plan</h2>
<p class="small muted">${p.by === "chair" ? "Written by the chair, an AI agent, then held by code to three items now." : "Planned by code: at most three items now."}</p>
<div class="band band-now">${BANDS.now}</div>${p.now.length ? planItems(p.now, issues, n) : "<p>Nothing urgent.</p>"}
<div class="band band-next">${BANDS.next}</div>${p.next.length ? planItems(p.next, issues, n) : "<p>Nothing waiting.</p>"}
<div class="band band-later">${BANDS.later}</div>${p.later.length ? planItems(p.later.slice(0, LATER_MAX), issues, n) : "<p>Nothing in the backlog.</p>"}
${more > 0 ? `<p class="muted">And ${more} more.</p>` : ""}`;
}

function siteIssues(v: DeepAuditView): string {
  const r = v.report!;
  const url = new Map(v.pages.map((p) => [p.idx, p.url]));
  const items = r.issues
    .map((i) => {
      const addrs = i.pages.slice(0, ADDRESSES_MAX).map((p) => `<li class="addr small">${esc(url.get(p.idx) ?? `page ${p.idx + 1}`)}</li>`);
      const more = i.pages.length - ADDRESSES_MAX;
      const quote = i.evidence[0] ? `<p class="quote">${esc(i.evidence[0].quote)}</p>` : "";
      return `<div class="item"><p>${sev(i.severity)} <b>${esc(i.title)}</b></p>
<p class="small">${esc(pagesText(i, r.counts.audited))}.${i.sitewide ? " Probably in a shared template: fix it once." : ""}</p>
<p>${esc(i.recommendation)}</p>${quote}<ul>${addrs.join("")}</ul>${more > 0 ? `<p class="small muted">And ${more} more.</p>` : ""}</div>`;
    })
    .join("");
  return `<h2>Site-wide issues</h2>${items || "<p>No issues were found.</p>"}`;
}

function scoreRow(scores: DeepPagePdf["summary"]["scores"]): string {
  if (!scores) return "";
  const parts = (Object.entries(scores) as [AuditRoomId, { score: number; outOf: number }][]).map(([room, s]) => `${ROOM_TITLES[room]} ${s.score} of ${s.outOf}`);
  return parts.length ? `<p class="small">${esc(parts.join(". "))}.</p>` : "";
}

const listed = (f: Finding) => f.status === "measured" && (f.kind === "issue" || f.kind === "needs-input") && f.target !== "audit_coverage";

// The page's screenshot with its caption, or the caption saying why there is none.
function shotFigure(p: DeepPagePdf, mode: DeepMode): string {
  const shot = p.screenshot && isShotUri(p.screenshot.uri) ? p.screenshot : null;
  const caption = esc(shotCaption(mode, p.summary, shot));
  if (!shot) return `<p class="small muted">${caption}</p>`;
  const alt = `First screen of ${pathOf(p.summary.url)} on a phone, from Google's PageSpeed test`;
  return `<figure class="shot"><img src="${esc(shot.uri)}" alt="${esc(alt)}"><figcaption>${caption}</figcaption></figure>`;
}

// As deep-view.ts pathOf, for the alt text; src/lib does not import from src/app.
function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function pageSection(p: DeepPagePdf, sitewide: SiteIssue[], mode: DeepMode): string {
  const s = p.summary;
  const shared = sitewide.filter((i) => i.pages.some((x) => x.idx === s.idx));
  const inShared = (f: Finding) => shared.some((i) => i.memberIds.includes(base(f.id)) || i.pages.some((x) => x.idx === s.idx && x.findingId === f.id));
  const own = p.findings.filter((f) => listed(f) && !inShared(f)).sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const now = p.plan?.now ?? [];
  const findings = own
    .map(
      (f) =>
        `<div class="item"><p>${sev(f.severity)} <b>${esc(f.title)}</b></p><p>${esc(f.recommendation)}</p>${f.evidence?.[0] ? `<p class="quote">${esc(f.evidence[0])}</p>` : ""}</div>`,
    )
    .join("");
  const head = `<h3 class="addr">${esc(s.url)}</h3>
${s.title ? `<p>${esc(s.title)}</p>` : ""}
<p class="small">${s.isKey ? "Key page. " : ""}Health ${s.health === null ? "not measured" : `${esc(s.health)} of 100`}. ${s.ai === "live" ? "AI and code checks" : "Code checks only"}. Google's lab test ${s.psi ? "ran" : "did not run"}.</p>
${scoreRow(s.scores)}`;
  const figure = shotFigure(p, mode);
  return `<div class="page">
${figure.startsWith("<figure") ? `<div class="pagehead"><div>${head}</div>${figure}</div>` : `${head}\n${figure}`}
${now.length ? `<p class="sub">Fix first on this page</p><ul>${now.map((i) => `<li>${esc(i.title)}</li>`).join("")}</ul>` : ""}
${findings ? `<p class="sub">Issues on this page</p>${findings}` : "<p>No issues of its own beyond the site-wide ones.</p>"}
${shared.length ? `<p class="small muted">Also affected by ${shared.length} site-wide ${shared.length === 1 ? "issue" : "issues"} listed above.</p>` : ""}
</div>`;
}

export function deepReportHtml(input: { view: DeepAuditView; pages: DeepPagePdf[] }): string {
  const v = input.view;
  const r = v.report;
  if (!r) throw new Error("deepReportHtml needs a finished report");
  const issues = new Map(r.issues.map((i) => [i.id, i]));
  const sitewide = r.issues.filter((i) => i.sitewide);
  const pages = [...input.pages].sort((a, b) => a.summary.idx - b.summary.idx).map((p) => pageSection(p, sitewide, r.mode));
  return `<!doctype html>
<html lang="en"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta charset="utf-8">
<title>Website audit: ${esc(r.site)}</title>
<style>${CSS}</style>
</head><body>
${cover(v)}
${summary(v)}
${sitePlan(v, issues)}
${siteIssues(v)}
<h2>Page by page</h2>
${pages.join("\n") || "<p>No page was audited.</p>"}
</body></html>`;
}

// Chromium draws these outside the page body with no stylesheet of ours, so they carry inline styles.
const BAND_STYLE = "width:100%;padding:0 14mm;font-family:system-ui,sans-serif;font-size:8px;color:#4b5a63;";

export function pdfHeaderHtml(site: string): string {
  return `<div style="${BAND_STYLE}">Website audit: ${esc(site)}</div>`;
}

export function pdfFooterHtml(): string {
  return `<div style="${BAND_STYLE}text-align:right;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>`;
}

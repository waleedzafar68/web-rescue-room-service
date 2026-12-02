// The site report from every audited page (docs/ARCHITECTURE.md "Deep audits", report): one site-wide
// issue per finding id across pages (folding cross-room twins the way the pre-pass does on one page),
// room averages over comparably scored pages, the worst pages, strengths, the site chair's input and
// the coverage lines. Pure. Page addresses and titles never go into the site chair's input.

import { ROOM_IDS, ROOM_TITLES, SEVERITIES, type AuditRoomId, type Finding, type RoomResult, type SiteTypeGuess } from "@/lib/contracts";
import { clipSentence } from "@/lib/findings";
import type { DeepAi, DeepMode, PageScores, RoomSiteScore, SiteIssue, SiteIssuePage, SiteReport } from "./contracts";

export interface AggregatePage {
  idx: number;
  url: string;
  findings: Finding[];
  psi: boolean;
  psiFindingIds: string[];
  scores: PageScores;
  health: number | null;
  siteType: SiteTypeGuess | null;
}

type Aggregated = Omit<SiteReport, "version" | "site" | "startUrl" | "mode" | "ai" | "profile" | "generatedAt" | "counts" | "skipped" | "plan" | "coverage" | "cost" | "partial"> & {
  siteFindings: Finding[];
  siteResults: RoomResult[];
};

export const DEEP_COVERAGE_SENTENCE = (audited: number, site: string): string => `This deep audit read ${audited} page${audited === 1 ? "" : "s"} of ${site}.`;
export const SINGLE_PAGE_SENTENCE = "This audit read one page, once.";

const MAX_NOTES = 30;
const MAX_STRENGTHS = 10;
const MAX_EVIDENCE = 3;
const TITLE_CHARS = 100;
const SEV = (s: Finding["severity"]) => SEVERITIES.indexOf(s);
const IMPACT = { high: 0, medium: 1, low: 2 } as const;
const EFFORT = { hours: 0, "half-day": 1, "multi-day": 2 } as const;
const ADD_IS_CHANGE = new Set(["headings", "image_alt"]);

const baseId = (id: string) => id.replace(/#\d+$/, "");
const roomsOf = (f: Finding): AuditRoomId[] => f.mergedFrom ?? [f.room];
const onHreflang = (f: Finding) => f.target === "html_lang" && f.factIds.some((id) => id.startsWith("seo.hreflang"));
const sameAction = (x: Finding, y: Finding) => x.action === y.action || (ADD_IS_CHANGE.has(x.target) && [x.action, y.action].every((a) => a === "add" || a === "change"));
// score * 100 / outOf, not score / outOf * 100: 57 / 100 * 100 is 56.99... in floating point.
const pct = (score: number, outOf: number) => Math.floor((score * 100) / outOf);
const scaleOf = (label: string) => label.split(" (")[0];

interface Hit {
  idx: number;
  f: Finding;
  psi: boolean; // this page's finding rests on Google's lab test
}
interface Group {
  base: string;
  hits: Hit[];
  rooms: Set<AuditRoomId>;
}

// Two groups are one site issue when the pre-pass would merge them on one page and some page shows
// them as twins (their rooms overlap); two different checks of one room stay apart.
function folds(a: Group, b: Group): boolean {
  const x = a.hits[0].f;
  const y = b.hits[0].f;
  return (
    x.target === y.target &&
    sameAction(x, y) &&
    (x.kind === "advisory") === (y.kind === "advisory") &&
    onHreflang(x) === onHreflang(y) &&
    x.room !== y.room &&
    [...a.rooms].some((r) => b.rooms.has(r))
  );
}

function siteIssue(groups: Group[], audited: number, psiPages: number): SiteIssue {
  const hits = groups.flatMap((g) => g.hits);
  const byPage = new Map<number, Hit>();
  for (const h of hits) {
    const prev = byPage.get(h.idx);
    if (!prev || SEV(h.f.severity) < SEV(prev.f.severity)) byPage.set(h.idx, h);
  }
  const titleCount = new Map<string, number>();
  for (const h of byPage.values()) titleCount.set(h.f.title, (titleCount.get(h.f.title) ?? 0) + 1);
  const rep = [...hits].sort((a, b) => SEV(a.f.severity) - SEV(b.f.severity) || (titleCount.get(b.f.title) ?? 0) - (titleCount.get(a.f.title) ?? 0) || a.idx - b.idx)[0];
  const id = baseId(rep.f.id);
  const rooms = [...new Set(groups.flatMap((g) => [...g.rooms]))];
  const pages: SiteIssuePage[] = [...byPage.values()]
    .sort((a, b) => SEV(a.f.severity) - SEV(b.f.severity) || a.idx - b.idx)
    .map((h) => ({ idx: h.idx, severity: h.f.severity, findingId: h.f.id }));
  const pageCount = pages.length;
  const checkedPages = hits.some((h) => h.psi) ? Math.max(pageCount, psiPages) : audited;
  const evidence: SiteIssue["evidence"] = [];
  for (const h of [...byPage.values()].sort((a, b) => a.idx - b.idx)) {
    const q = h.f.evidence?.[0];
    if (q && evidence.length < MAX_EVIDENCE) evidence.push({ idx: h.idx, quote: q });
  }
  return {
    id,
    memberIds: [id, ...groups.map((g) => g.base).filter((b) => b !== id)],
    target: rep.f.target,
    action: rep.f.action,
    kind: rep.f.kind === "strength" ? "issue" : rep.f.kind,
    rooms,
    title: rep.f.title,
    recommendation: rep.f.recommendation,
    severity: pages[0]?.severity ?? rep.f.severity,
    confidence: rep.f.confidence,
    status: rep.f.status,
    effort: rep.f.effort,
    impact: rep.f.impact,
    pages,
    pageCount,
    checkedPages,
    share: checkedPages ? Math.min(1, pageCount / checkedPages) : 0,
    sitewide: pageCount >= 3 && pageCount * 2 >= checkedPages,
    evidence,
  };
}

const issueOrder = (a: SiteIssue, b: SiteIssue) =>
  SEV(a.severity) - SEV(b.severity) || b.pageCount - a.pageCount || IMPACT[a.impact] - IMPACT[b.impact] || EFFORT[a.effort] - EFFORT[b.effort] || a.id.localeCompare(b.id);

export function aggregate(input: { pages: AggregatePage[]; homeIdx: number | null }): Aggregated {
  const pages = [...input.pages].sort((a, b) => a.idx - b.idx);
  const audited = pages.length;
  const psiPages = pages.filter((p) => p.psi).length;

  // 12.1 and 12.2: measured findings, one group per base id, folded into site issues.
  const groups = new Map<string, Group>();
  const strengths = new Map<string, { f: Finding; pages: Set<number> }>();
  for (const p of pages) {
    const psiIds = new Set(p.psiFindingIds);
    for (const f of p.findings) {
      if (f.status !== "measured" || f.target === "audit_coverage") continue;
      const base = baseId(f.id);
      if (f.kind === "strength") {
        const s = strengths.get(base) ?? { f, pages: new Set<number>() };
        s.pages.add(p.idx);
        strengths.set(base, s);
        continue;
      }
      const g = groups.get(base) ?? { base, hits: [], rooms: new Set<AuditRoomId>() };
      g.hits.push({ idx: p.idx, f, psi: psiIds.has(f.id) });
      for (const r of roomsOf(f)) g.rooms.add(r);
      groups.set(base, g);
    }
  }
  // Union-find until nothing folds: a fold widens a cluster's rooms, which can let it meet another.
  const clusters = [...groups.values()].map((g) => ({ members: [g], rooms: new Set(g.rooms), head: g }));
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < clusters.length; i++)
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        if (!folds({ ...a.head, rooms: a.rooms }, { ...b.head, rooms: b.rooms })) continue;
        a.members.push(...b.members);
        for (const r of b.rooms) a.rooms.add(r);
        clusters.splice(j, 1);
        changed = true;
        break outer;
      }
  }
  const all = clusters.map((c) => siteIssue(c.members, audited, psiPages)).sort(issueOrder);
  const issues = all.filter((i) => i.kind !== "advisory");
  const notes = all.filter((i) => i.kind === "advisory").slice(0, MAX_NOTES);

  // 12.3: room averages over the pages scored on each room's main scale.
  const homeIdx = input.homeIdx;
  const rooms: RoomSiteScore[] = ROOM_IDS.filter((id): id is AuditRoomId => id !== "scout" && id !== "critic" && id !== "chair").map((room) => {
    const scored = pages.flatMap((p) => (p.scores[room] ? [{ p, s: p.scores[room]! }] : []));
    if (!scored.length) return { room, average: null, label: null, measuredPages: 0, otherPages: 0, worst: [] };
    const scales = new Map<string, typeof scored>();
    for (const x of scored) scales.set(scaleOf(x.s.label), [...(scales.get(scaleOf(x.s.label)) ?? []), x]);
    const homeScale = scored.find((x) => x.p.idx === homeIdx);
    const main = [...scales.entries()].sort(
      ([ka, a], [kb, b]) => b.length - a.length || Number(homeScale && kb === scaleOf(homeScale.s.label)) - Number(homeScale && ka === scaleOf(homeScale.s.label)),
    )[0];
    const values = main[1].map((x) => ({ idx: x.p.idx, url: x.p.url, score: pct(x.s.score, x.s.outOf) }));
    return {
      room,
      average: Math.floor(values.reduce((a, v) => a + v.score, 0) / values.length),
      label: main[0],
      measuredPages: values.length,
      otherPages: scored.length - values.length,
      worst: [...values].sort((a, b) => a.score - b.score || a.idx - b.idx).slice(0, 3),
    };
  });

  const topIssue = (p: AggregatePage) =>
    [...p.findings]
      .filter((f) => (f.kind === "issue" || f.kind === "needs-input") && f.status === "measured" && f.target !== "audit_coverage")
      .sort((a, b) => SEV(a.severity) - SEV(b.severity))[0]?.title ?? null;
  const worstPages = pages
    .filter((p) => p.health !== null)
    .sort((a, b) => a.health! - b.health! || a.idx - b.idx)
    .slice(0, 5)
    .map((p) => ({ idx: p.idx, url: p.url, health: p.health!, topIssue: topIssue(p) }));

  const types = new Map<string, { guess: SiteTypeGuess; n: number }>();
  for (const p of pages) if (p.siteType) types.set(p.siteType.type, { guess: types.get(p.siteType.type)?.guess ?? p.siteType, n: (types.get(p.siteType.type)?.n ?? 0) + 1 });
  const siteType = pages.find((p) => p.idx === homeIdx)?.siteType ?? [...types.values()].sort((a, b) => b.n - a.n)[0]?.guess ?? null;

  // 12.5: strengths on at least half the pages.
  const kept = [...strengths.entries()]
    .filter(([, s]) => s.pages.size * 2 >= audited)
    .sort(([ia, a], [ib, b]) => b.pages.size - a.pages.size || ia.localeCompare(ib))
    .slice(0, MAX_STRENGTHS);

  // 12.4: the site chair's input. No page address or title goes into any of these fields.
  const pagesLine = (i: SiteIssue) => ` (on ${i.pageCount} of ${i.checkedPages} pages)`;
  const siteFindings: Finding[] = [
    ...issues.map(
      (i): Finding => ({
        id: i.id,
        room: i.rooms[0],
        kind: i.kind,
        title: `${clipSentence(i.title, TITLE_CHARS)}${pagesLine(i)}`,
        severity: i.severity,
        status: i.status,
        confidence: i.confidence,
        factIds: [],
        target: i.target,
        action: i.action,
        effort: i.effort,
        impact: i.impact,
        recommendation: i.recommendation,
        ...(i.evidence[0] ? { evidence: [i.evidence[0].quote] } : {}),
        ...(i.rooms.length > 1 ? { mergedFrom: i.rooms } : {}),
      }),
    ),
    ...kept.map(([base, s]): Finding => ({ ...s.f, id: base, kind: "strength", factIds: [], evidence: undefined, mergedFrom: undefined })),
  ];
  const siteResults: RoomResult[] = rooms
    .filter((r) => r.average !== null)
    .map((r) => ({ room: r.room, score: r.average, outOf: 100, scoreLabel: ROOM_TITLES[r.room], working: null, findings: [], notes: [], usedLlm: false }));

  return {
    siteType,
    rooms,
    worstPages,
    issues,
    notes,
    strengths: kept.map(([, s]) => ({ title: s.f.title, pageCount: s.pages.size })),
    siteFindings,
    siteResults,
  };
}

// 12.7: plain lines on what was and was not checked.
export function siteCoverage(x: {
  audited: number;
  site: string;
  psiPages: number;
  psiConfigured: boolean;
  ai: DeepAi;
  mode: DeepMode;
  aiPages: number;
  notCrawled: number;
  maxPages: number;
  crawlDelayMs: number;
  crawlNote: string | null;
  rooms?: RoomSiteScore[]; // for the "scored another way" lines
}): string[] {
  const out: string[] = [];
  if (!x.psiConfigured) out.push("Google's lab test is not set up on this server, so speed was not measured, and Design slop had no screenshot to read.");
  else if (x.mode === "standard")
    out.push(
      `Google's lab test ran on the ${x.psiPages} key pages only. On the other pages, Speed, the Lighthouse part of Access and the screenshot that Design slop reads for its colour and AI look checks show as not measured, and site-wide issues that rest on the test count only the pages it ran on.`,
    );
  else out.push(`Google's lab test ran on ${x.psiPages} of the ${x.audited} pages audited.`);
  if (x.ai === "code-only") out.push("No AI was used: every score and finding comes from code checks, and the plan is ordered by code rules.");
  else if (x.mode === "full") out.push("AI read every page.");
  else out.push(`AI read the ${x.aiPages} key pages. The other ${Math.max(0, x.audited - x.aiPages)} pages have code checks only.`);
  out.push(
    "Page health is the average of the Searchability, Shield, Relevance, Content, Text slop detector and Design slop detector scores. It leaves out Speed and Access, which depend on whether Google's lab test ran on the page.",
  );
  for (const r of x.rooms ?? [])
    if (r.otherPages > 0)
      out.push(`${ROOM_TITLES[r.room]}'s average uses the ${r.measuredPages} pages scored by ${r.label}; ${r.otherPages} pages were scored another way and are listed with the page.`);
  if (x.notCrawled > 0) out.push(`The crawl stopped at the limit of ${x.maxPages} pages. ${x.notCrawled} more addresses were found and not visited.`);
  if (x.crawlDelayMs > 1_000) out.push(`The site's robots.txt asks for ${Math.round(x.crawlDelayMs / 1000)} seconds between requests, so the crawl went at that pace.`);
  if (x.crawlNote) out.push(x.crawlNote);
  return out;
}

// The code-written single-page coverage sentence in a site plan's summary becomes the deep audit's.
export const withDeepSummary = (summary: string, audited: number, site: string): string => summary.replace(SINGLE_PAGE_SENTENCE, DEEP_COVERAGE_SENTENCE(audited, site));

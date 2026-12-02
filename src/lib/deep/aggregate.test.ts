import { describe, expect, it } from "vitest";
import type { Finding } from "@/lib/contracts";
import { enforceNowLimit } from "@/lib/deliberation";
import { chair } from "@/lib/rooms/registry";
import { fakeLlm } from "@/lib/testing";
import { aggregate, DEEP_COVERAGE_SENTENCE, siteCoverage, withDeepSummary, type AggregatePage } from "./aggregate";

const f = (id: string, over: Partial<Finding> = {}): Finding => ({
  id,
  room: id.split(".")[0] as Finding["room"],
  kind: "issue",
  title: `Title of ${id.replace(/#\d+$/, "")}`,
  severity: "medium",
  status: "measured",
  confidence: "confirmed",
  factIds: ["seo.x"],
  target: "meta_description",
  action: "add",
  effort: "hours",
  impact: "medium",
  recommendation: `Fix ${id}.`,
  ...over,
});
const page = (idx: number, findings: Finding[], over: Partial<AggregatePage> = {}): AggregatePage => ({
  idx,
  url: `https://secret-site.example/page-${idx}`,
  findings,
  psi: false,
  psiFindingIds: [],
  scores: {},
  health: null,
  siteType: null,
  ...over,
});
const pages = (n: number, make: (i: number) => Finding[], over: (i: number) => Partial<AggregatePage> = () => ({})) => Array.from({ length: n }, (_, i) => page(i, make(i), over(i)));

describe("site-wide issues", () => {
  it("makes the same finding on 5 of 6 pages one issue, likely a shared template", () => {
    const agg = aggregate({ pages: pages(6, (i) => (i < 5 ? [f("searchability.meta_description_missing")] : [])), homeIdx: 0 });
    expect(agg.issues).toHaveLength(1);
    expect(agg.issues[0]).toMatchObject({ id: "searchability.meta_description_missing", pageCount: 5, checkedPages: 6, sitewide: true });
    expect(agg.issues[0].share).toBeCloseTo(5 / 6);
    expect(agg.issues[0].pages[0]).toEqual({ idx: 0, severity: "medium", findingId: "searchability.meta_description_missing" });
    expect(Object.keys(agg.issues[0].pages[0])).not.toContain("url");
  });

  it("folds access.image_alt merged with Searchability on one page into searchability.image_alt elsewhere", () => {
    const merged = f("access.image_alt", { target: "image_alt", action: "add", mergedFrom: ["access", "searchability"], severity: "high" });
    const plain = (i: number) => f("searchability.image_alt", { target: "image_alt", action: "change", evidence: [`quote ${i}`] });
    const agg = aggregate({ pages: [page(0, [merged]), page(1, [plain(1)]), page(2, [plain(2)])], homeIdx: 0 });
    expect(agg.issues).toHaveLength(1);
    expect(agg.issues[0]).toMatchObject({ id: "access.image_alt", memberIds: ["access.image_alt", "searchability.image_alt"], severity: "high", pageCount: 3 });
    expect(agg.issues[0].rooms.sort()).toEqual(["access", "searchability"]);
    expect(agg.issues[0].evidence).toEqual([
      { idx: 1, quote: "quote 1" },
      { idx: 2, quote: "quote 2" },
    ]);
  });

  it("keeps two different checks of one room on the same target apart, and folds repeats (#2) of one check", () => {
    const agg = aggregate({
      pages: [page(0, [f("searchability.title_missing", { target: "title_tag" }), f("searchability.title_long", { target: "title_tag" }), f("searchability.title_long#2", { target: "title_tag" })])],
      homeIdx: 0,
    });
    expect(agg.issues.map((i) => i.id).sort()).toEqual(["searchability.title_long", "searchability.title_missing"]);
    expect(agg.issues.find((i) => i.id === "searchability.title_long")?.pageCount).toBe(1);
  });

  it("takes the worst severity, sorts by severity then pages, and sends advisories to notes", () => {
    const agg = aggregate({
      pages: [
        page(0, [f("shield.csp", { target: "csp_header", severity: "low" }), f("speed.lcp", { target: "hero_image", severity: "high" }), f("content.note", { kind: "advisory", target: "body_copy" })]),
        page(1, [f("shield.csp", { target: "csp_header", severity: "critical" }), f("searchability.h1", { target: "headings" })]),
        page(2, [f("searchability.h1", { target: "headings" }), f("content.note", { kind: "advisory", target: "body_copy" })]),
      ],
      homeIdx: 0,
    });
    expect(agg.issues.map((i) => [i.id, i.severity])).toEqual([
      ["shield.csp", "critical"],
      ["speed.lcp", "high"],
      ["searchability.h1", "medium"],
    ]);
    expect(agg.issues[0].pages.map((p) => p.idx)).toEqual([1, 0]); // worst first
    expect(agg.notes.map((i) => i.id)).toEqual(["content.note"]);
  });

  it("keeps strengths found on at least half the pages", () => {
    const strength = (id: string) => f(id, { kind: "strength", severity: "info" });
    const agg = aggregate({ pages: pages(4, (i) => [strength("shield.https"), ...(i === 0 ? [strength("speed.fast")] : [])]), homeIdx: 0 });
    expect(agg.strengths).toEqual([{ title: "Title of shield.https", pageCount: 4 }]);
  });

  it("counts an issue resting on Google's test against the pages where it ran", () => {
    const psiPage = (i: number) => i < 8;
    const agg = aggregate({
      pages: pages(
        20,
        (i) => (psiPage(i) ? [f("speed.slow", { target: "hero_image" }), f("searchability.thin", { target: "body_copy" })] : []),
        (i) => ({ psi: psiPage(i), psiFindingIds: psiPage(i) ? ["speed.slow"] : [] }),
      ),
      homeIdx: 0,
    });
    expect(agg.issues.find((i) => i.id === "speed.slow")).toMatchObject({ pageCount: 8, checkedPages: 8, sitewide: true, share: 1 });
    expect(agg.issues.find((i) => i.id === "searchability.thin")).toMatchObject({ pageCount: 8, checkedPages: 20, sitewide: false });
  });
});

describe("scores and pages", () => {
  it("averages each room over its main scale, lists the 3 worst, and counts the others apart", () => {
    const agg = aggregate({
      pages: pages(
        20,
        () => [],
        (i) => ({
          scores: {
            access: i < 3 ? { score: 90, outOf: 100, label: "Google Lighthouse accessibility score (lab)" } : { score: 50 + i, outOf: 100, label: "Static accessibility checks (fallback)" },
            relevance: { score: i % 4, outOf: 3, label: "Relevance verdict" },
          },
        }),
      ),
      homeIdx: 0,
    });
    const access = agg.rooms.find((r) => r.room === "access")!;
    expect(access).toMatchObject({ label: "Static accessibility checks", measuredPages: 17, otherPages: 3 });
    expect(access.average).toBe(Math.floor([...Array(17)].reduce((a, _, k) => a + 53 + k, 0) / 17));
    expect(access.worst.map((w) => w.idx)).toEqual([3, 4, 5]);
    expect(agg.rooms.find((r) => r.room === "relevance")?.average).toBe(Math.floor(((0 + 33 + 66 + 100) * 5) / 20));
    expect(agg.rooms.find((r) => r.room === "speed")).toMatchObject({ average: null, label: null, measuredPages: 0, worst: [] });
    expect(agg.rooms.map((r) => r.room)).toEqual(["searchability", "speed", "shield", "access", "relevance", "content", "text-slop", "design-slop", "coach"]);
  });

  it("lists the 5 least healthy pages with their worst issue, and the home page's site type", () => {
    const agg = aggregate({
      pages: pages(
        7,
        (i) => [f(`content.c${i}`, { severity: i === 2 ? "critical" : "low", target: "body_copy" })],
        (i) => ({ health: 90 - i * 10, siteType: { type: i === 1 ? "saas-software" : "local-services", confidence: "high", signals: [] } }),
      ),
      homeIdx: 1,
    });
    expect(agg.worstPages.map((p) => [p.idx, p.health])).toEqual([
      [6, 30],
      [5, 40],
      [4, 50],
      [3, 60],
      [2, 70],
    ]);
    expect(agg.worstPages[4].topIssue).toBe("Title of content.c2");
    expect(agg.siteType?.type).toBe("saas-software");
  });
});

describe("the site plan", () => {
  it("never shows the site chair a page address or title, and uses site issue ids", async () => {
    const title = "Private page title";
    const agg = aggregate({
      pages: pages(4, () => [f("searchability.meta_description_missing", { evidence: ["a quote"] }), f("shield.csp", { target: "csp_header", severity: "high" })], () => ({ health: 70 })),
      homeIdx: 0,
    });
    const llm = fakeLlm(() => ({ now: [agg.siteFindings[0].id], next: [], later: [], items: [], summary: "" }));
    const plan = await chair.plan({ findings: agg.siteFindings, rulings: [], results: agg.siteResults, siteType: { type: "other", confidence: "low", signals: [] } }, llm);
    const sent = JSON.stringify(llm.calls.map((c) => [c.system, c.task, c.evidence]));
    expect(sent).not.toContain("secret-site.example");
    expect(sent).not.toContain(title);
    expect(sent).toContain("(on 4 of 4 pages)");
    const ids = new Set(agg.issues.map((i) => i.id));
    const items = [...plan.now, ...plan.next, ...plan.later];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => ids.has(i.findingId))).toBe(true);
    const final = withDeepSummary(enforceNowLimit(plan).summary, 4, "secret-site.example");
    expect(final).toContain(DEEP_COVERAGE_SENTENCE(4, "secret-site.example"));
    expect(final).not.toContain("This audit read one page, once.");
  });
});

describe("siteCoverage", () => {
  const base = { audited: 37, site: "example.org", psiPages: 8, psiConfigured: true, ai: "live" as const, mode: "standard" as const, aiPages: 8, notCrawled: 0, maxPages: 50, crawlDelayMs: 1_000, crawlNote: null };

  it("says what was and was not checked", () => {
    expect(DEEP_COVERAGE_SENTENCE(37, "example.org")).toBe("This deep audit read 37 pages of example.org.");
    const standard = siteCoverage(base);
    expect(standard[0]).toMatch(/^Google's lab test ran on the 8 key pages only\./);
    expect(standard[1]).toBe("AI read the 8 key pages. The other 29 pages have code checks only.");
    expect(standard[2]).toMatch(/^Page health is the average of the Searchability, Shield, Relevance, Content, Text slop detector and Design slop detector scores\./);
    const full = siteCoverage({ ...base, mode: "full", psiPages: 37, aiPages: 37 });
    expect(full.slice(0, 2)).toEqual(["Google's lab test ran on 37 of the 37 pages audited.", "AI read every page."]);
    const code = siteCoverage({ ...base, ai: "code-only", psiConfigured: false, notCrawled: 12, crawlDelayMs: 5_000, crawlNote: "Only 2 pages were found." });
    expect(code).toEqual([
      "Google's lab test is not set up on this server, so speed was not measured, and Design slop had no screenshot to read.",
      "No AI was used: every score and finding comes from code checks, and the plan is ordered by code rules.",
      expect.stringMatching(/^Page health/),
      "The crawl stopped at the limit of 50 pages. 12 more addresses were found and not visited.",
      "The site's robots.txt asks for 5 seconds between requests, so the crawl went at that pace.",
      "Only 2 pages were found.",
    ]);
    const other = siteCoverage({ ...base, rooms: [{ room: "access", average: 60, label: "Static accessibility checks", measuredPages: 17, otherPages: 3, worst: [] }] });
    expect(other).toContain("Access's average uses the 17 pages scored by Static accessibility checks; 3 pages were scored another way and are listed with the page.");
    expect([...standard, ...full, ...code, ...other].join(" ")).not.toContain("—");
  });
});

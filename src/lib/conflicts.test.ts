import { describe, expect, it } from "vitest";
import type { Finding } from "./contracts";
import { detectConflicts, prepass } from "./conflicts";
import { codePlan, codeRulings, enforceNowLimit } from "./deliberation";
import { finalScore } from "./score";

function finding(over: Partial<Finding> & Pick<Finding, "id" | "room" | "target" | "action">): Finding {
  return {
    kind: "issue",
    title: over.id,
    severity: "medium",
    status: "measured",
    confidence: "likely",
    factIds: ["f.1"],
    effort: "hours",
    impact: "medium",
    recommendation: "Do it.",
    ...over,
  };
}

const facts = new Set(["f.1", "f.2", "f.3"]);

describe("prepass", () => {
  it("drops findings with no recorded evidence and strips unknown fact ids", () => {
    const r = prepass(
      [
        finding({ id: "seo.a", room: "searchability", target: "title_tag", action: "change", factIds: ["nope.x"] }),
        finding({ id: "seo.b", room: "searchability", target: "meta_description", action: "add", factIds: ["f.1", "nope.y"] }),
      ],
      facts,
    );
    expect(r.dropped).toEqual([{ findingId: "seo.a", room: "searchability", reason: expect.stringMatching(/No evidence/) }]);
    expect(r.findings[0].factIds).toEqual(["f.1"]);
    expect(r.counts).toEqual({ raised: 2, merged: 0, dropped: 1, verified: 1 });
  });

  it("merges an add and a change on one target from different rooms into one item; keep and remove stay apart", () => {
    const r = prepass(
      [
        finding({ id: "access.headings", room: "access", target: "headings", action: "change", severity: "high" }),
        finding({ id: "seo.h1_missing", room: "searchability", target: "headings", action: "add", factIds: ["f.2"] }),
        finding({ id: "relevance.h1", room: "relevance", target: "headings", action: "add", factIds: ["f.3"] }),
        finding({ id: "design.keep", room: "design-slop", target: "headings", action: "keep" }),
      ],
      facts,
    );
    expect(r.findings.map((f) => f.id)).toEqual(["access.headings", "design.keep"]);
    expect(r.findings[0]).toMatchObject({ severity: "high", mergedFrom: ["access", "searchability", "relevance"], factIds: ["f.1", "f.2", "f.3"] });
  });

  it("keeps an add and a change apart on a broad target, where they are different repairs", () => {
    const r = prepass(
      [
        finding({ id: "content.generic", room: "content", target: "body_copy", action: "change" }),
        finding({ id: "coach.you_we", room: "coach", target: "body_copy", action: "add", factIds: ["f.2"] }),
      ],
      facts,
    );
    expect(r.findings.map((f) => f.id)).toEqual(["content.generic", "coach.you_we"]);
  });

  it("merges the same target and action from two rooms into one higher-confidence item", () => {
    const r = prepass(
      [
        finding({ id: "searchability.alt", room: "searchability", target: "image_alt", action: "add", severity: "medium", factIds: ["f.1"] }),
        finding({ id: "access.alt", room: "access", target: "image_alt", action: "add", severity: "high", factIds: ["f.2"], evidence: ["<img src=a>"] }),
      ],
      facts,
    );
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ id: "access.alt", severity: "high", confidence: "confirmed", mergedFrom: ["searchability", "access"] });
    expect(r.findings[0].factIds.sort()).toEqual(["f.1", "f.2"]);
    expect(r.counts.merged).toBe(1);
  });

  it("does not merge a pair the conflict table says conflicts", () => {
    const r = prepass(
      [
        finding({ id: "design-slop.hero", room: "design-slop", target: "hero_image", action: "change" }),
        finding({ id: "speed.hero", room: "speed", target: "hero_image", action: "change", severity: "high" }),
      ],
      facts,
    );
    expect(r.findings).toHaveLength(2);
    const conflicts = detectConflicts(r.findings);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ source: "table", tradeoff: "Real photography against a lighter hero", a: { room: "design-slop" }, b: { room: "speed" } });
  });

  it("merges the coach's typeface item with design-slop's whatever the actions", () => {
    const r = prepass(
      [
        finding({ id: "coach.fonts", room: "coach", target: "typeface", action: "change" }),
        finding({ id: "design-slop.font", room: "design-slop", target: "typeface", action: "add" }),
      ],
      facts,
    );
    expect(r.findings).toHaveLength(1);
  });

  it("does not raise confidence when two rooms ran the same shared check", () => {
    const known = new Set(["a11y.img_all_empty_alt", "seo.images_all_empty_alt", "f.1"]);
    const r = prepass(
      [
        finding({ id: "access.image_alt", room: "access", target: "image_alt", action: "change", factIds: ["a11y.img_all_empty_alt"] }),
        finding({ id: "searchability.image_alt_all_empty", room: "searchability", target: "image_alt", action: "add", factIds: ["seo.images_all_empty_alt"] }),
      ],
      known,
    );
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ confidence: "likely", mergedFrom: ["access", "searchability"] });
  });

  it("keeps an hreflang finding apart from a lang-attribute finding on html_lang", () => {
    const known = new Set(["a11y.html_lang", "seo.hreflang_points_to", "seo.hreflang"]);
    const r = prepass(
      [
        finding({ id: "access.html_lang", room: "access", target: "html_lang", action: "change", severity: "high", factIds: ["a11y.html_lang"] }),
        finding({ id: "searchability.hreflang_wrong_page", room: "searchability", target: "html_lang", action: "change", factIds: ["seo.hreflang_points_to", "seo.hreflang"] }),
      ],
      known,
    );
    expect(r.findings.map((f) => f.id)).toEqual(["access.html_lang", "searchability.hreflang_wrong_page"]);
  });
});

describe("prepass: merge base and figures", () => {
  it("keeps a measured figure when two rooms' findings merge, whichever room finished first", () => {
    const len = finding({ id: "searchability.description_quality", room: "searchability", target: "meta_description", action: "change", severity: "low", confidence: "confirmed", title: "The meta description is 203 characters; 120 to 160 fits search results", recommendation: "Trim the description to 160 characters or fewer." });
    const fit = finding({ id: "relevance.description_mismatch", room: "relevance", target: "meta_description", action: "change", severity: "low", confidence: "likely", title: "The meta description talks about things the page text does not cover", recommendation: "Rewrite the description as a one-sentence summary." });
    for (const order of [[len, fit], [fit, len]]) expect(prepass(order, facts).findings[0].id).toBe("searchability.description_quality");
    const stronger = prepass([{ ...fit, severity: "medium" }, len], facts).findings[0];
    expect(stronger.recommendation).toBe("Rewrite the description as a one-sentence summary. Also: The meta description is 203 characters; 120 to 160 fits search results.");
  });

  it("adds nothing when the folded title has no number", () => {
    const a = finding({ id: "access.headings", room: "access", target: "headings", action: "change", title: "The page has no main heading", recommendation: "Add one main heading." });
    const b = finding({ id: "searchability.h1_missing", room: "searchability", target: "headings", action: "add", title: "The page has no top-level heading", factIds: ["f.2"] });
    expect(prepass([b, a], facts).findings[0].recommendation).toBe("Add one main heading.");
    // A heading's name is not a figure.
    const h1 = { ...b, title: "The page has no H1 heading" };
    expect(prepass([h1, a], facts).findings[0].recommendation).toBe("Add one main heading.");
  });

  it("keeps the same base for three merged findings whatever order the rooms finished in", () => {
    const h = (room: Finding["room"]) => finding({ id: `${room}.h`, room, target: "headings", action: "change", confidence: "likely", title: `${room} heading`, recommendation: `Fix ${room}.` });
    const [a, b, c] = [h("searchability"), h("relevance"), h("content")];
    const bases = [[a, b, c], [c, a, b], [b, c, a], [a, c, b]].map((order) => prepass(order, facts).findings[0].id);
    expect(new Set(bases)).toEqual(new Set(["content.h"]));
  });

  it("carries a merged figure into a stronger third finding", () => {
    const len = finding({ id: "searchability.description_quality", room: "searchability", target: "meta_description", action: "change", severity: "low", title: "The meta description is 203 characters; 120 to 160 fits search results", recommendation: "Trim it." });
    const fit = finding({ id: "relevance.description_mismatch", room: "relevance", target: "meta_description", action: "change", severity: "medium", title: "The description does not match the page", recommendation: "Rewrite it." });
    const third = finding({ id: "coach.description", room: "coach", target: "meta_description", action: "change", severity: "high", title: "The description does not say what you sell", recommendation: "Say what you sell." });
    const [merged] = prepass([len, fit, third], facts).findings;
    expect(merged.id).toBe("coach.description");
    expect(merged.recommendation).toContain("203 characters");
  });
});

describe("detectConflicts", () => {
  it("finds cross-target table pairs and same-target opposite actions, ignoring advisory items", () => {
    const list = [
      finding({ id: "speed.scripts", room: "speed", target: "third_party_scripts", action: "remove", severity: "high" }),
      finding({ id: "searchability.analytics", room: "searchability", target: "analytics_tag", action: "keep", kind: "strength" }),
      finding({ id: "shield.cookies", room: "shield", target: "cookie_banner", action: "add" }),
      finding({ id: "speed.cookies", room: "speed", target: "cookie_banner", action: "remove" }),
      finding({ id: "content.copy", room: "content", target: "body_copy", action: "add", kind: "advisory" }),
      finding({ id: "text-slop.copy", room: "text-slop", target: "body_copy", action: "change" }),
    ];
    const c = detectConflicts(list);
    expect(c.map((x) => x.source).sort()).toEqual(["opposing-actions", "table"]);
    expect(c[0].id).toBe("conflict.1");
    const table = c.find((x) => x.source === "table")!;
    expect(table.rule).toMatch(/analytics/);
    expect(c.some((x) => x.a.room === "content" || x.b.room === "content")).toBe(false);
  });
  it("reports no conflict when rooms agree", () => {
    expect(detectConflicts([finding({ id: "a.x", room: "access", target: "image_alt", action: "add" })])).toEqual([]);
  });
});

describe("scores and fallbacks", () => {
  it("caps by the worst measured issue and never rounds up to perfect", () => {
    expect(finalScore(99.8, [])).toEqual({ score: 99 });
    expect(finalScore(100, [])).toEqual({ score: 100 });
    const crit = finding({ id: "text-slop.chatbot", room: "text-slop", target: "chatbot_text", action: "remove", severity: "critical" });
    expect(finalScore(96, [crit])).toEqual({ score: 49, cap: { severity: "critical", max: 49, findingId: "text-slop.chatbot" } });
    expect(finalScore(96, [{ ...crit, kind: "advisory" }])).toEqual({ score: 96 });
    expect(finalScore(96, [{ ...crit, status: "not-measured" }])).toEqual({ score: 96 });
  });

  it("code plan keeps NOW to three, most damaging first, and demotes ruled-against items", () => {
    const list = ["critical", "high", "high", "medium", "medium", "low"].map((s, i) =>
      finding({ id: `shield.f${i}`, room: "shield", target: "csp_header", action: "add", severity: s as Finding["severity"] }),
    );
    const plan = codePlan(list, [], []);
    expect(plan.now.map((p) => p.findingId)).toEqual(["shield.f0", "shield.f1", "shield.f2"]);
    expect(plan.verdict).toBe("critical-issues");
    expect(plan.by).toBe("code");
    const many = enforceNowLimit({ ...plan, now: [...plan.now, ...plan.next] });
    expect(many.now).toHaveLength(3);
    expect(many.next[0].findingId).toBe(plan.next[0].findingId);
  });

  it("lists a high room score as working only without an open medium-or-worse issue from that room", () => {
    const result = (room: Finding["room"]) => ({ room, score: 100, outOf: 100, scoreLabel: "x", working: null, findings: [], notes: [], usedLlm: false });
    const plan = codePlan([finding({ id: "access.headings", room: "access", target: "headings", action: "change", severity: "high" })], [], [result("access"), result("speed")]);
    expect(plan.working).toEqual(["Speed scored 100 of 100 on the checks that ran."]);
  });

  it("code rulings let the more severe side win and quote the table rule", () => {
    const [c] = detectConflicts(
      prepass(
        [
          finding({ id: "design-slop.hero", room: "design-slop", target: "hero_image", action: "change" }),
          finding({ id: "speed.hero", room: "speed", target: "hero_image", action: "change", severity: "high" }),
        ],
        facts,
      ).findings,
    );
    const [r] = codeRulings([c]);
    expect(r).toMatchObject({ outcome: "b", by: "code", severity: "high", ruling: c.rule });
    expect(r.positions).toHaveLength(2);
  });
});

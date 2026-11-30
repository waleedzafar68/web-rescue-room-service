import { describe, expect, it } from "vitest";
import type { ChairInput, Finding, RoomResult, Ruling } from "@/lib/contracts";
import { codePlan, codeRulings, coverageLine } from "@/lib/deliberation";
import { fakeLlm, OTHER_SITE } from "@/lib/testing";
import { chair } from "./index";

function finding(over: Partial<Finding> & Pick<Finding, "id" | "room" | "target">): Finding {
  return {
    kind: "issue",
    title: `${over.id} title`,
    severity: "medium",
    status: "measured",
    confidence: "likely",
    factIds: ["x.1"],
    action: "add",
    effort: "hours",
    impact: "medium",
    recommendation: `Fix ${over.id}.`,
    ...over,
  };
}

function result(room: RoomResult["room"], score: number | null, outOf = 100): RoomResult {
  return { room, score, outOf, scoreLabel: room, working: null, findings: [], notes: [], usedLlm: false };
}

const input = (findings: Finding[], rulings: Ruling[] = [], results: RoomResult[] = []): ChairInput => ({ findings, rulings, results, siteType: OTHER_SITE });
const ids = (items: { findingId: string }[]) => items.map((i) => i.findingId);

function ruling(a: string, b: string, outcome: Ruling["outcome"], verdicts: [Ruling["positions"][number]["verdict"], Ruling["positions"][number]["verdict"]] = ["confirmed", "partial"]): Ruling {
  return {
    conflictId: "conflict.1",
    positions: [
      { side: "a", findingId: a, verdict: verdicts[0], evidence: "e", factIds: ["x.1"] },
      { side: "b", findingId: b, verdict: verdicts[1], evidence: "e", factIds: ["x.1"] },
    ],
    outcome,
    ruling: "Use a hash for the inline CSS.",
    reason: "r",
    tradeoff: "t",
    severity: "high",
    by: "code",
  };
}

const crit = finding({ id: "shield.secret", room: "shield", target: "exposed_secrets", severity: "critical", action: "remove" });
const hsts = finding({ id: "shield.hsts", room: "shield", target: "hsts_header", severity: "high" });
const lcp = finding({ id: "speed.hero", room: "speed", target: "hero_image", severity: "high", action: "change", impact: "high", effort: "half-day" });
const alt = finding({ id: "access.alt", room: "access", target: "image_alt", severity: "high", impact: "low" });
const desc = finding({ id: "searchability.desc", room: "searchability", target: "meta_description", severity: "medium" });
const llms = finding({ id: "searchability.llms", room: "searchability", target: "llms_txt", severity: "low", impact: "low" });

describe("chair, code-only", () => {
  it("puts at most three items in NOW by damage, and keeps the urgent overflow in NEXT", async () => {
    const plan = await chair.plan(input([llms, desc, alt, lcp, hsts, crit]));
    expect(ids(plan.now)).toEqual(["shield.secret", "speed.hero", "shield.hsts"]); // critical, then high by impact then effort
    expect(ids(plan.next)).toEqual(["access.alt", "searchability.desc", "searchability.llms"]);
    expect(ids(plan.later)).toEqual([]);
    expect(plan).toMatchObject({ by: "code", verdict: "critical-issues" });
    expect(plan.summary).toMatch(/First fix this: “Fix shield\.secret”, because it affects your business/);
    expect(plan.summary).toMatch(/2 more urgent items wait in NEXT/);
    expect(plan.summary).toMatch(/Verdict: critical issues\. This audit read one page, once\.$/);
  });

  it("fills NOW with a quick win only when room is left, and NEXT up to six before LATER", async () => {
    const lows = Array.from({ length: 8 }, (_, n) => finding({ id: `searchability.low${n}`, room: "searchability", target: "headings", severity: "low" }));
    const quick = finding({ id: "speed.quick", room: "speed", target: "caching", severity: "low", impact: "high" });
    const plan = await chair.plan(input([...lows, quick, desc]));
    expect(ids(plan.now)).toEqual(["searchability.desc", "speed.quick"]);
    expect(plan.next).toHaveLength(6);
    expect(ids(plan.later)).toEqual(["searchability.low6", "searchability.low7"]);
    expect(plan.summary).toMatch(/Then: “Fix speed\.quick”\. Finally, work through the 8 remaining items/);
  });

  it("writes who it affects and how to tell the fix failed", async () => {
    const merged = { ...alt, mergedFrom: ["searchability", "access"] as Finding["room"][], recommendation: "x".repeat(120) };
    const plan = await chair.plan(input([hsts, desc, merged]));
    const [h] = plan.now;
    expect(h.why).toBe("Affects every visitor and blocks the browser's built-in protections.");
    expect(h.checkIt).toMatch(/Network tab: if the header is not in the response headers, the fix failed/);
    const d = plan.now.find((i) => i.findingId === "searchability.desc")!;
    expect(d.why).toMatch(/^Improves the page being found and shown well in results for people searching/);
    const m = plan.now.find((i) => i.findingId === "access.alt")!;
    expect(m.title).toBe("access.alt title"); // long recommendation stays in why, not the title
    expect(m.why).toMatch(/What to do: x+ Two separate checks found this\.$/);
  });

  it("schedules a prerequisite before what it unblocks, even when it is minor", async () => {
    const font = finding({ id: "speed.fonts", room: "speed", target: "font_loading", severity: "low", impact: "low" });
    const typeface = finding({ id: "design-slop.type", room: "design-slop", target: "typeface", severity: "high", dependsOn: ["font_loading"] });
    const plan = await chair.plan(input([crit, typeface, font]));
    expect(ids(plan.now)).toEqual(["shield.secret", "speed.fonts", "design-slop.type"]);
    expect(plan.now[1].severity).toBe("low");
    expect(plan.now[2].dependsOn).toEqual(["speed.fonts"]);
  });

  it("fixes client-side rendering before the tags it hides", async () => {
    const shell = finding({ id: "searchability.csr", room: "searchability", target: "client_rendering", severity: "medium", impact: "low", effort: "multi-day" });
    const plan = await chair.plan(input([desc, shell]));
    expect(ids(plan.now)).toEqual(["searchability.csr", "searchability.desc"]);
    expect(plan.now[1].dependsOn).toEqual(["searchability.csr"]);
  });

  it("applies the critic: a compromise is one item, a loser waits and is demoted, a refuted point leaves", async () => {
    const cssKeep = finding({ id: "speed.inline", room: "speed", target: "inline_css", severity: "medium", action: "keep" });
    const csp = finding({ id: "shield.csp", room: "shield", target: "csp_header", severity: "high" });
    const compromise = await chair.plan(input([csp, cssKeep], [ruling("shield.csp", "speed.inline", "compromise")]));
    expect(ids(compromise.now)).toEqual(["shield.csp"]);
    expect(compromise.now[0].why).toMatch(/Balanced against a second finding: Use a hash for the inline CSS\./);

    const won = await chair.plan(input([csp, cssKeep], [ruling("speed.inline", "shield.csp", "a")]));
    const lost = [...won.now, ...won.next].find((i) => i.findingId === "shield.csp")!;
    expect(lost).toMatchObject({ severity: "medium", dependsOn: ["speed.inline"] });
    expect(ids(won.now)).toEqual(["speed.inline", "shield.csp"]);

    const refuted = await chair.plan(input([csp, cssKeep], [ruling("shield.csp", "speed.inline", "b", ["refuted", "confirmed"])]));
    expect(ids([...refuted.now, ...refuted.next, ...refuted.later])).toEqual(["speed.inline"]);

    const demoted = await chair.plan(input([csp, cssKeep], [{ ...ruling("shield.csp", "speed.inline", "compromise"), severity: "low", by: "critic" }]));
    expect(demoted.now).toEqual([]);
    expect(demoted.next[0]).toMatchObject({ findingId: "shield.csp", severity: "low" }); // the critic may demote, never promote
  });

  it("keeps a quick win out of NOW while what it depends on waits", async () => {
    const fonts = finding({ id: "speed.fonts", room: "speed", target: "font_loading", severity: "low", impact: "low", effort: "multi-day" });
    const quick = finding({ id: "speed.cache", room: "speed", target: "caching", severity: "low", impact: "high", dependsOn: ["font_loading"] });
    const plan = await chair.plan(input([fonts, quick]));
    expect(ids(plan.now)).toEqual([]);
    expect(ids(plan.next)).toEqual(["speed.fonts", "speed.cache"]);
  });

  it("leaves strengths, advisories, unmeasured checks, coverage notes and stated facts out of the plan", async () => {
    const plan = await chair.plan(
      input(
        [
          finding({ id: "shield.https", room: "shield", target: "https_redirect", kind: "strength", title: "Every page redirects to HTTPS" }),
          finding({ id: "text-slop.dash", room: "text-slop", target: "stock_phrases", kind: "advisory" }),
          finding({ id: "speed.lcp", room: "speed", target: "hero_image", status: "not-measured" }),
          finding({ id: "access.psi", room: "access", target: "audit_coverage" }),
          finding({ id: "design-slop.builder", room: "design-slop", target: "builder_defaults", severity: "info" }),
          finding({ id: "shield.secondary", room: "shield", target: "https_redirect", kind: "strength", title: "Second shield strength" }),
          finding({ id: "access.lang", room: "access", target: "html_lang", kind: "strength", title: "The page language is set" }),
        ],
        [],
        [result("shield", 92), result("speed", 40), result("relevance", 3, 3), result("access", null)],
      ),
    );
    expect([...plan.now, ...plan.next, ...plan.later]).toEqual([]);
    expect(plan.working).toEqual([
      "Every page redirects to HTTPS",
      "The page language is set",
      "Second shield strength",
      "Shield scored 92 of 100 on the checks that ran.",
      "Relevance scored 3 of 3 on the checks that ran.",
    ]);
    expect(plan.verdict).toBe("strong-foundation");
    expect(plan.summary).toMatch(/^What is working best: Every page redirects to HTTPS\. Nothing measured needs fixing this week\./);
  });

  it("never calls a site with nothing measured a strong foundation", async () => {
    expect((await chair.plan(input([]))).verdict).toBe("needs-work");
    expect((await chair.plan(input([desc]))).verdict).toBe("strong-foundation");
    expect((await chair.plan(input([desc, hsts]))).verdict).toBe("needs-work");
  });
});

describe("chair, with the LLM", () => {
  it("takes the model's buckets and wording but re-applies the hard rules", async () => {
    const font = finding({ id: "speed.fonts", room: "speed", target: "font_loading", severity: "low" });
    const typeface = finding({ id: "design-slop.type", room: "design-slop", target: "typeface", severity: "high", dependsOn: ["font_loading"] });
    const llm = fakeLlm(() => ({
      now: ["searchability.desc", "design-slop.type", "access.alt", "shield.hsts", "made.up"],
      next: ["speed.fonts"],
      later: ["shield.secret", "searchability.llms"],
      items: [{ findingId: "searchability.desc", why: "Improves your search snippet for people comparing clinics.", checkIt: "Search for your business name: if the snippet is still random text, the fix failed." }],
      summary: "Your HTTPS setup is solid. First fix the description because it is what searchers read. Then address the key and HSTS. Verdict: critical issues.",
    }));
    const plan = await chair.plan(input([llms, desc, alt, hsts, crit, font, typeface]), llm);
    expect(llm.calls).toHaveLength(1);
    expect(plan.by).toBe("chair");
    // Critical first, then the chair's own order, the fonts pulled up ahead of the typeface that needs them.
    expect(ids(plan.now)).toEqual(["shield.secret", "searchability.desc", "speed.fonts"]);
    expect(ids(plan.next)).toEqual(["design-slop.type", "access.alt", "shield.hsts"]);
    expect(ids(plan.later)).toEqual(["searchability.llms"]);
    expect(plan.now[1].why).toBe("Improves your search snippet for people comparing clinics.");
    expect(plan.next[2].why).toMatch(/^Affects every visitor/);
    // Code moved the critical item into NOW, so the model's summary no longer matches NOW and code's stands.
    expect(plan.summary).toMatch(/^The audit found no clear strengths to report\. First fix this: “Fix shield\.secret”/);
    expect(plan.verdict).toBe("critical-issues");
  });

  it("keeps the chair's order, shows it the evidence, and replaces text that names an id", async () => {
    const quoted = { ...desc, evidence: ["Welcome to our site"] };
    const llm = fakeLlm(() => ({
      now: ["access.alt", "shield.hsts"],
      next: [],
      later: [],
      items: [{ findingId: "access.alt", why: "Fix access.alt first.", checkIt: "Ask a friend with a screen reader." }],
      summary: "First fix access.alt because it blocks screen readers, then shield.hsts. Verdict: needs work.",
    }));
    const plan = await chair.plan(input([quoted, alt, hsts]), llm);
    expect(ids(plan.now)).toEqual(["access.alt", "shield.hsts", "searchability.desc"]);
    expect(llm.calls[0].evidence).toBe('searchability.desc: "Welcome to our site"');
    expect(llm.calls[0].task).not.toMatch(/code bucket/);
    expect(llm.calls[0].task).not.toContain("Welcome to our site"); // page text only in the evidence block
    expect(plan.now[0].why).not.toContain("access.alt");
    expect(plan.now[0].checkIt).toBe("Ask a friend with a screen reader.");
    expect(plan.summary).not.toMatch(/because it blocks screen readers/); // the model's summary named ids, so code's stands
  });

  it("keeps a code-confirmed finding the critic refuted, one step lower with its doubt", async () => {
    const measured = { ...hsts, confidence: "confirmed" as const };
    const refute = ruling("shield.hsts", "searchability.desc", "b", ["refuted", "confirmed"]);
    refute.positions[0].evidence = "The header is already sent with a one-year max-age";
    const plan = await chair.plan(input([measured, desc], [refute]));
    const row = [...plan.now, ...plan.next, ...plan.later].find((i) => i.findingId === "shield.hsts")!;
    expect(row.severity).toBe("medium");
    // The doubt quotes the critic's reason (the position's evidence), not the ruling meant for the winner.
    expect(row.why).toMatch(/A second review doubted this: The header is already sent with a one-year max-age\.$/);
    expect(row.why).not.toMatch(/Use a hash/);
    // A chair answer's own why keeps the doubt.
    const llm = fakeLlm(() => ({ now: ["shield.hsts"], next: ["searchability.desc"], later: [], items: [{ findingId: "shield.hsts", why: "Affects every visitor and blocks safe connections.", checkIt: "Check the headers." }], summary: "" }));
    const chaired = await chair.plan(input([measured, desc], [refute]), llm);
    const crow = [...chaired.now, ...chaired.next, ...chaired.later].find((i) => i.findingId === "shield.hsts")!;
    expect(crow.why).toBe("Affects every visitor and blocks safe connections. A second review doubted this: The header is already sent with a one-year max-age.");
    const guessed = await chair.plan(input([hsts, desc], [ruling("shield.hsts", "searchability.desc", "b", ["refuted", "confirmed"])]));
    expect([...guessed.now, ...guessed.next, ...guessed.later].some((i) => i.findingId === "shield.hsts")).toBe(false);
  });

  it("falls back to the code plan when the gateway fails", async () => {
    const plan = await chair.plan(input([desc]), fakeLlm(() => undefined));
    expect(plan.by).toBe("code");
    expect(ids(plan.now)).toEqual(["searchability.desc"]);
  });
});

describe("chair: a fault that stops the page being listed", () => {
  const hi = (id: string, room: Finding["room"], target: Finding["target"]) => finding({ id, room, target, severity: "high", impact: "high", action: "change" });
  const canon = { ...hi("searchability.canonical_elsewhere", "searchability", "canonical"), confidence: "confirmed" as const };
  const rest = [hi("speed.hero", "speed", "hero_image"), hi("access.buttons", "access", "button_names"), hi("access.headings", "access", "headings")];

  it("puts a confirmed fault that stops the page being listed first among items of the same severity", async () => {
    // Equal items fall back to id order.
    expect(ids((await chair.plan(input([crit, ...rest, canon]))).now)).toEqual(["shield.secret", "searchability.canonical_elsewhere", "access.buttons"]);
    expect(ids((await chair.plan(input([crit, ...rest, { ...canon, confidence: "likely" }]))).now)).toEqual(["shield.secret", "access.buttons", "access.headings"]);
  });

  it("keeps it in NOW when the chair model lists it later", async () => {
    const llm = fakeLlm(() => ({ now: ["speed.hero", "access.buttons", "access.headings"], next: ["searchability.canonical_elsewhere"], later: [], items: [], summary: "" }));
    expect(ids((await chair.plan(input([...rest, canon]), llm)).now)).toEqual(["searchability.canonical_elsewhere", "speed.hero", "access.buttons"]);
    expect(llm.calls[0].task).toContain("stops this page being listed in search");
  });

  it.each([
    ["searchability.client_rendered", "client_rendering"],
    ["searchability.child_canonical_home", "canonical"],
    ["searchability.robots_server_error", "robots_txt"],
  ] as const)("does not label or lift %s, which does not keep this page out of search", async (id, target) => {
    const other = { ...hi(id, "searchability", target), confidence: "confirmed" as const };
    // Targets that do not wait on the rendering fix, so only the listing rule could move it.
    const three = [hi("speed.hero", "speed", "hero_image"), hi("access.buttons", "access", "button_names"), hi("shield.hsts", "shield", "hsts_header")];
    const llm = fakeLlm(() => ({ now: ["speed.hero", "access.buttons", "shield.hsts"], next: [id], later: [], items: [], summary: "" }));
    expect(ids((await chair.plan(input([...three, other]), llm)).now)).toEqual(["speed.hero", "access.buttons", "shield.hsts"]);
    expect(llm.calls[0].task).not.toContain("stops this page being listed in search");
  });
});

describe("chair: NOW holds measured findings", () => {
  const reading = finding({ id: "content.helpful_gaps", room: "content", target: "body_copy", confidence: "hypothesis", impact: "high" });
  const m = (id: string, room: Finding["room"], target: Finding["target"]) => finding({ id, room, target, confidence: "confirmed" });
  const measured = [m("speed.caching", "speed", "caching"), m("shield.csp_missing", "shield", "csp_header"), m("access.landmarks", "access", "landmarks"), m("speed.redirects", "speed", "redirects")];

  it("keeps a reading no code check backs out of NOW, whatever the chair lists", async () => {
    expect(ids((await chair.plan(input([reading, ...measured]))).now)).not.toContain("content.helpful_gaps");
    const llm = fakeLlm(() => ({
      now: ["content.helpful_gaps", "speed.caching", "shield.csp_missing"],
      next: ["access.landmarks", "speed.redirects"],
      later: [],
      items: [],
      summary: "Your pages load over HTTPS. First fix the generic text, because visitors want proof. Then address caching and the security policy. Verdict: strong foundation.",
    }));
    const plan = await chair.plan(input([reading, ...measured]), llm);
    expect(ids(plan.now)).toEqual(["speed.caching", "shield.csp_missing", "access.landmarks"]);
    expect(ids(plan.next)[0]).toBe("content.helpful_gaps");
    expect(plan.summary).not.toMatch(/generic text/);
    expect(llm.calls[0].task).toContain("a reading, not a measurement");
  });

  it("orders equal findings the same way whatever order the rooms finished in", async () => {
    expect(ids((await chair.plan(input(measured))).now)).toEqual(ids((await chair.plan(input([...measured].reverse()))).now));
  });
});

describe("chair: the summary says what was not checked", () => {
  it("ends every summary with what was not checked, in code", async () => {
    const cov = finding({
      id: "access.audit_coverage",
      room: "access",
      target: "audit_coverage",
      kind: "advisory",
      status: "not-measured",
      severity: "info",
      title: "Not tested here: keyboard order, screen-reader announcements, zoom, hover and outlines",
    });
    const rel: RoomResult = { ...result("relevance", null, 3), degraded: { reason: "low_coverage", detail: "x" } };
    const slow = finding({ id: "speed.caching", room: "speed", target: "caching", confidence: "confirmed" });
    const llm = fakeLlm(() => ({
      now: ["speed.caching"],
      next: [],
      later: [],
      items: [],
      summary: "Your page is served over HTTPS. First fix caching, because repeat visits reload every file. Everything could be checked. Verdict: strong foundation.",
    }));
    const args = input([slow, cov], [], [rel]);
    for (const plan of [await chair.plan(args), await chair.plan(args, llm)]) {
      expect(plan.summary).toMatch(/This audit read one page, once\./);
      expect(plan.summary).toMatch(/Not checked: the reading of your message \(the page's HTML gave it too little to read\); keyboard order/);
      expect(plan.summary).not.toMatch(/everything could be checked/i);
    }
    expect(llm.calls[0].task).not.toMatch(/Rooms that could not fully check/);
  });
});

describe("chair: plan rows an owner can act on", () => {
  it("writes code-built rows in owner words, whole sentences and a check the owner can do", async () => {
    const long =
      "Rewrite the description as one sentence that says what this page offers. In plain words: search results show this line under your title. Why it matters: " +
      "a clear line earns the click. ".repeat(20);
    const meta = finding({ id: "searchability.description_quality", room: "searchability", target: "meta_description", action: "change", severity: "low", recommendation: long, mergedFrom: ["searchability", "relevance"] });
    const plan = await chair.plan(input([meta]));
    const row = [...plan.next, ...plan.later][0];
    expect(row.why.length).toBeLessThanOrEqual(400);
    expect(row.why).toMatch(/[.!?]$|\.\.\.$/);
    expect(row.why).toContain("Two separate checks found this.");
    expect(row.why).not.toMatch(/Raised by|Agreed with|critic|Searchability|Relevance/);
    expect(row.checkIt).toMatch(/View page source/);
  });

  it("does not list as working what a plan row asks to change", async () => {
    const keep = finding({ id: "text-slop.specific_copy", room: "text-slop", target: "body_copy", kind: "strength", action: "keep", severity: "info", title: "4 of 4 sampled paragraphs name a person, place, number or product" });
    const fix = finding({ id: "content.hard_to_read", room: "content", target: "body_copy", action: "change", confidence: "confirmed" });
    expect((await chair.plan(input([keep, fix]))).working).not.toContain(keep.title);
  });

  it("gives searchability rows whose target wording does not fit them their own check and lead", async () => {
    const at = async (slug: string, target: Finding["target"]) =>
      (await chair.plan(input([finding({ id: `searchability.${slug}`, room: "searchability", target, severity: "medium" })]))).now[0];
    expect((await at("nosnippet", "robots_meta")).why).not.toMatch(/in search at all/);
    expect((await at("nosnippet", "robots_meta")).checkIt).toMatch(/nosnippet/);
    expect((await at("nofollow", "robots_meta")).checkIt).toMatch(/nofollow/);
    expect((await at("dead_google_links", "contact_details")).checkIt).toMatch(/business\.site/);
    expect((await at("schema_placeholders", "structured_data")).checkIt).not.toMatch(/Rich Results Test/);
    expect((await at("same_as_missing", "structured_data")).checkIt).toMatch(/sameAs/);
  });

  it("gives the app's own checks an owner check, shows a minor row's impact as medium at most, and drops process words", async () => {
    const wordy = finding({ id: "access.wordy_button_names", room: "access", target: "button_names" });
    expect((await chair.plan(input([wordy]))).now[0].checkIt).not.toMatch(/PageSpeed/);
    const minor = finding({ id: "speed.quick", room: "speed", target: "caching", severity: "low", impact: "high" });
    expect((await chair.plan(input([minor]))).now[0].impact).toBe("medium");
    const llm = fakeLlm(() => ({ now: ["shield.hsts"], next: [], later: [], items: [{ findingId: "shield.hsts", why: "The critic ruled for Speed first.", checkIt: "" }], summary: "" }));
    expect((await chair.plan(input([hsts]), llm)).now[0].why).toBe("Affects every visitor and blocks the browser's built-in protections.");
  });
});

describe("chair: round-2 review fixes", () => {
  const access = finding({
    id: "access.audit_coverage",
    room: "access",
    target: "audit_coverage",
    kind: "advisory",
    status: "not-measured",
    severity: "info",
    title: "Not tested here: keyboard order, screen-reader announcements, zoom, hover and outlines",
  });
  const redirect = finding({
    id: "shield.redirect_untested",
    room: "shield",
    target: "audit_coverage",
    kind: "advisory",
    status: "untested",
    severity: "info",
    title: "The http:// to https:// redirect could not be checked",
  });
  const psiDown = { ...access, title: "Colour contrast and rendered-page checks did not run: Google's test was unavailable" };
  const down = (room: RoomResult["room"], reason: NonNullable<RoomResult["degraded"]>["reason"]): RoomResult => ({ ...result(room, null), degraded: { reason, detail: "x" } });

  it("words the not-checked line the same way whatever order rooms finished in, and never from a reason after a colon", () => {
    const rooms = [down("relevance", "llm_unavailable"), down("content", "llm_unavailable"), down("text-slop", "llm_unavailable"), down("design-slop", "llm_unavailable"), down("speed", "llm_unavailable")];
    const a = coverageLine([redirect, access], rooms);
    expect(a).toBe(coverageLine([access, redirect], [...rooms].reverse()));
    // Four rooms without a model still leave room for the untested areas; code-only rooms ran their checks.
    expect(a).toBe(
      "This audit read one page, once. Not checked: the reading of your message, the reading of your text and the check for generic wording (the AI reading did not run or could not be used); keyboard order, screen-reader announcements, zoom, hover and outlines.",
    );
    expect(coverageLine([psiDown], [down("access", "psi_unavailable")])).toBe("This audit read one page, once. Not checked: accessibility in a real browser (Google's test did not run).");
  });

  it("names only the scripts Shield could not scan, not the whole security check", () => {
    const shield: RoomResult = { ...result("shield", 80), degraded: { reason: "low_coverage", detail: "3 of 7 scripts were scanned for exposed keys; the rest were not checked." } };
    expect(coverageLine([], [shield, down("coach", "low_coverage")])).toBe(
      "This audit read one page, once. Not checked: the comparison with leading sites (the page's HTML gave it too little to read); exposed keys in some script files.",
    );
    const two: RoomResult = { ...shield, degraded: { reason: "low_coverage", detail: "The HSTS preload list could not be checked. 15 of 24 scripts were scanned for exposed keys; the rest were not checked" } };
    expect(coverageLine([], [two])).toBe("This audit read one page, once. Not checked: the HSTS preload list and exposed keys in some script files.");
  });

  it("keeps a reading and what must follow it out of NOW, and says what waits", async () => {
    const reading = finding({ id: "content.helpful_gaps", room: "content", target: "body_copy", confidence: "hypothesis", severity: "high", impact: "high" });
    const after = finding({ id: "speed.caching", room: "speed", target: "caching", confidence: "confirmed", severity: "low", dependsOn: ["body_copy"] });
    const plan = await chair.plan(input([reading, after]));
    expect(plan.now).toEqual([]);
    expect(plan.summary).toMatch(/work through the 2 remaining items/);
    // A ruling the reading wins makes the loser wait with it.
    const loser = finding({ id: "shield.csp_missing", room: "shield", target: "csp_header", confidence: "confirmed", severity: "high" });
    expect(ids((await chair.plan(input([reading, loser], [ruling("content.helpful_gaps", "shield.csp_missing", "a")]))).now)).toEqual([]);
    // The deliberation fallback keeps it out too, and ends with the coverage line.
    const code = codePlan([reading], [], []);
    expect(code.now).toEqual([]);
    expect(code.summary).toMatch(/This audit read one page, once\.$/);
  });

  it("frees a NOW slot only for a reading the chair itself put in NOW", async () => {
    const critical = finding({ id: "content.helpful_gaps", room: "content", target: "body_copy", confidence: "hypothesis", severity: "critical" });
    const caching = finding({ id: "speed.caching", room: "speed", target: "caching", confidence: "confirmed" });
    const csp = finding({ id: "shield.csp_missing", room: "shield", target: "csp_header", confidence: "confirmed" });
    const llm = fakeLlm(() => ({ now: ["speed.caching"], next: ["content.helpful_gaps", "shield.csp_missing"], later: [], items: [], summary: "" }));
    expect(ids((await chair.plan(input([critical, caching, csp]), llm)).now)).toEqual(["speed.caching"]);
  });

  it("keeps a merged figure in a code-built row even under long advice", async () => {
    const head = `Rewrite the description as a one-sentence summary of what is on this page. Why it matters: ${"search results show this line under your title, and a line that matches the page earns the click. ".repeat(2)}`.trim();
    const merged = finding({
      id: "searchability.description_quality",
      room: "searchability",
      target: "meta_description",
      severity: "low",
      recommendation: `${head} Also: The meta description is 203 characters; 120 to 160 fits search results.`,
      mergedFrom: ["searchability", "relevance"],
    });
    const row = [...(await chair.plan(input([merged]))).next, ...(await chair.plan(input([merged]))).later][0];
    expect(row.why).toContain("Also: The meta description is 203 characters");
    expect(row.why.length).toBeLessThanOrEqual(400);
  });

  it("ends a code-built row on the advice, not on a clipped 'Why it matters' tail", async () => {
    const f = finding({ id: "speed.image_weight", room: "speed", target: "image_weight", severity: "low", recommendation: `Serve images at the size they are shown. Why it matters: ${"lighter images save data and loading time for visitors on phones. ".repeat(5)}`.trim() });
    const row = [...(await chair.plan(input([f]))).next, ...(await chair.plan(input([f]))).later][0];
    expect(row.why).toMatch(/What to do: Serve images at the size they are shown\.$/);
  });

  it("keeps a merged figure the chair's own why left out, names the items a ruling covers, and gives the verdict in words", async () => {
    const merged = finding({ id: "access.headings", room: "access", target: "headings", recommendation: "Use one main heading. Also: The page has 5 main headings (H1).", mergedFrom: ["access", "searchability"] });
    const other = finding({ id: "shield.csp_missing", room: "shield", target: "csp_header" });
    const llm = fakeLlm(() => ({ now: ["access.headings"], next: [], later: [], items: [{ findingId: "access.headings", why: "Improves page structure for screen-reader users.", checkIt: "Check the outline." }], summary: "" }));
    const plan = await chair.plan(input([merged, other], [ruling("access.headings", "shield.csp_missing", "compromise")]), llm);
    expect(plan.now[0].why).toBe("Improves page structure for screen-reader users. Also: The page has 5 main headings (H1).");
    expect(llm.calls[0].task).toContain("- conflict.1 (compromise) about access.headings and shield.csp_missing: Use a hash");
    expect(llm.calls[0].task).toMatch(/Verdict \(computed in code; use these words\): (needs work|a strong foundation|critical issues)\./);
  });

  it("reads a tag name's digit as no figure, and keeps a long why with its figure within 400 characters", async () => {
    const merged = finding({ id: "access.headings", room: "access", target: "headings", recommendation: "Use one main heading. Also: The page has 5 main headings (H1).", mergedFrom: ["access", "searchability"] });
    const said = fakeLlm(() => ({ now: ["access.headings"], next: [], later: [], items: [{ findingId: "access.headings", why: "The page has 5 main headings, which confuses screen readers.", checkIt: "Check the outline." }], summary: "" }));
    expect((await chair.plan(input([merged]), said)).now[0].why).toBe("The page has 5 main headings, which confuses screen readers.");
    const long = fakeLlm(() => ({ now: ["access.headings"], next: [], later: [], items: [{ findingId: "access.headings", why: "Screen-reader users jump by headings. ".repeat(12).trim(), checkIt: "Check the outline." }], summary: "" }));
    const why = (await chair.plan(input([merged]), long)).now[0].why;
    expect(why.length).toBeLessThanOrEqual(400);
    expect(why).toMatch(/Also: The page has 5 main headings \(H1\)\.$/);
  });

  it("does not list 'allowed in search' as working beside a row that keeps the page out of search", async () => {
    const indexable = finding({ id: "searchability.indexable", room: "searchability", target: "robots_meta", kind: "strength", severity: "info", title: "Search engines are allowed to list this page" });
    const canonical = finding({ id: "searchability.canonical_elsewhere", room: "searchability", target: "canonical", severity: "high", confidence: "confirmed" });
    expect((await chair.plan(input([indexable, canonical]))).working).not.toContain(indexable.title);
    expect((await chair.plan(input([indexable]))).working).toContain(indexable.title);
  });

  it("writes ruling notes and merge counts in owner words, and clips a long doubt", async () => {
    const hstsLow = { ...hsts, severity: "low" as const };
    const csp = finding({ id: "shield.csp", room: "shield", target: "csp_header", severity: "high" });
    const r = { ...ruling("shield.csp", "shield.hsts", "a"), ruling: "The critic ruled for Speed first." };
    const plan = await chair.plan(input([csp, hstsLow], [r]));
    const loserRow = [...plan.now, ...plan.next, ...plan.later].find((i) => i.findingId === "shield.hsts")!;
    expect(loserRow.why).toMatch(/Do this after the related item above\.$/);
    const plain = await chair.plan(input([csp, hstsLow], [ruling("shield.csp", "shield.hsts", "a")]));
    expect([...plain.now, ...plain.next].find((i) => i.findingId === "shield.hsts")!.why).toContain("Do this after the related item above: Use a hash for the inline CSS.");
    for (const [n, word] of [[3, "Three"], [4, "Four"], [5, "Several"]] as const) {
      const f = finding({ id: "access.alt", room: "access", target: "image_alt", severity: "low", mergedFrom: ["access", "searchability", "relevance", "content", "coach"].slice(0, n) as Finding["room"][] });
      expect([...(await chair.plan(input([f]))).next, ...(await chair.plan(input([f]))).now][0].why).toContain(`${word} separate checks found this.`);
    }
    const sure = finding({
      id: "shield.hsts",
      room: "shield",
      target: "hsts_header",
      severity: "high",
      confidence: "confirmed",
      recommendation: "Send the Strict-Transport-Security header on every response, so browsers only ever reach the site over a secure connection.",
    });
    const doubt = { ...ruling("shield.hsts", "shield.csp", "b", ["refuted", "confirmed"]) };
    doubt.positions[0].evidence = `The header is sent ${"with a max-age and includeSubDomains on every response the scan saw ".repeat(8)}.`;
    const row = [...(await chair.plan(input([sure, csp], [doubt]))).now, ...(await chair.plan(input([sure, csp], [doubt]))).next].find((i) => i.findingId === "shield.hsts")!;
    expect(row.why).toMatch(/A second review doubted this: /);
    expect(row.why).toContain("What to do:");
  });

  it("never opens the code summary with a score line, and drops a capitalised process word", async () => {
    const only = finding({ id: "speed.caching", room: "speed", target: "caching", confidence: "confirmed" });
    const plan = await chair.plan(input([only], [], [result("text-slop", 95), result("coach", 93)]));
    expect(plan.summary).toMatch(/^What is working best: 2 parts of the audit scored 90 or more of 100/);
    const llm = fakeLlm(() => ({ now: ["shield.hsts"], next: [], later: [], items: [{ findingId: "shield.hsts", why: "The critic preferred this fix.", checkIt: "" }], summary: "" }));
    expect((await chair.plan(input([hsts]), llm)).now[0].why).toBe("Affects every visitor and blocks the browser's built-in protections.");
  });
});

describe("deliberation fallback rulings", () => {
  const side = (findingId: string, severity: Finding["severity"]) => ({ room: "speed" as const, findingId, target: "caching" as const, action: "change" as const, severity, title: "t", recommendation: `Do ${findingId}.`, factIds: ["x.1"] });
  it("says why in owner words: severity, a tie, or the standing rule", () => {
    const conflict = (a: Finding["severity"], b: Finding["severity"], rule?: string) => ({ id: "conflict.1", a: side("a", a), b: side("b", b), tradeoff: "t", source: "table" as const, ...(rule ? { rule } : {}) });
    const [win] = codeRulings([conflict("high", "medium")]);
    expect([win.ruling, win.reason]).toEqual(["The more serious finding (high against medium) goes first: Do a.", "Decided by a fixed rule: the more serious finding goes first."]);
    const [tie] = codeRulings([conflict("low", "low")]);
    expect([tie.outcome, tie.reason]).toEqual(["compromise", "Decided by a fixed rule: equal findings are both kept."]);
    expect(tie.ruling).toBe("Both findings are rated low, so neither change goes ahead alone: make one change to caching that meets both points.");
    const [rule] = codeRulings([conflict("high", "medium", "Specific, true detail wins over keyword volume.")]);
    expect([rule.ruling, rule.reason]).toEqual(["Specific, true detail wins over keyword volume.", "Decided by the standing rule for this pair."]);
  });
});

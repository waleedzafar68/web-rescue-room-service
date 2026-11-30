// Searchability interpret step: a weighted checklist computed in code ("score only what was
// measured": a check that could not run leaves the denominator), code findings that stand alone
// without an LLM, and one optional LLM call that only ranks the top three and drafts a title and
// description inside the plan's length gates.

import { z } from "zod";
import type {
  Fact,
  FactValue,
  Finding,
  InterpretInput,
  LlmClient,
  Rebuttal,
  RebuttalInput,
  RoomResult,
  ScoreLine,
  SiteTypeGuess,
} from "@/lib/contracts";
import { byKindAndSeverity } from "@/lib/findings";
import { isVerbatim } from "@/lib/llm";
import { finalScore, severityRank } from "@/lib/score";
import { TAG } from "./collect";

const GOOGLE = "https://developers.google.com/search/docs";
const LEARN = {
  title: `${GOOGLE}/appearance/title-link`,
  snippet: `${GOOGLE}/appearance/snippet`,
  canonical: `${GOOGLE}/crawling-indexing/consolidate-duplicate-urls`,
  noindex: `${GOOGLE}/crawling-indexing/block-indexing`,
  robots: `${GOOGLE}/crawling-indexing/robots/intro`,
  sitemap: `${GOOGLE}/crawling-indexing/sitemaps/overview`,
  structured: `${GOOGLE}/appearance/structured-data/intro-structured-data`,
  hreflang: `${GOOGLE}/specialty/international/localized-versions`,
  js: `${GOOGLE}/crawling-indexing/javascript/javascript-seo-basics`,
  images: `${GOOGLE}/appearance/google-images`,
  links: `${GOOGLE}/crawling-indexing/links-crawlable`,
  robotsMeta: `${GOOGLE}/crawling-indexing/robots-meta-tag`,
  redirects: `${GOOGLE}/crawling-indexing/301-redirects`,
  googlebot: `${GOOGLE}/crawling-indexing/googlebot`,
  og: "https://ogp.me/",
};

// Schema.org type a site of this kind most benefits from (app's own mapping).
const SUGGESTED_SCHEMA: Partial<Record<SiteTypeGuess["type"], string>> = {
  "local-services": "LocalBusiness",
  "ecommerce-retail": "Product and Organization",
  "publisher-media-blog": "Article and Organization",
  "saas-software": "SoftwareApplication and Organization",
  "education-edtech": "EducationalOrganization",
  "nonprofit-charity": "NGO",
  "government-public-sector": "GovernmentOrganization",
};

const THIN_WORDS = 200; // app's own floor for server-rendered text on a page

// Names in a title, cut to fit its length: "GPTBot, CCBot and 4 more".
function fitNames(xs: string[], room = 45): string {
  let out = xs[0] ?? "";
  let i = 1;
  for (; i < xs.length && out.length + xs[i].length + 2 <= room; i++) out += `, ${xs[i]}`;
  return i < xs.length ? `${out} and ${xs.length - i} more` : out;
}

type Draft = Omit<Finding, "id" | "room" | "kind" | "status" | "confidence" | "effort" | "impact" | "action"> &
  Partial<Pick<Finding, "kind" | "status" | "confidence" | "effort" | "impact" | "action">> & { slug: string };

function finding(d: Draft): Finding {
  const { slug, ...rest } = d;
  return {
    kind: "issue",
    status: "measured",
    confidence: "confirmed",
    effort: "hours",
    impact: "medium",
    action: "change",
    ...rest,
    id: `searchability.${slug}`,
    room: "searchability",
    evidence: rest.evidence?.filter(Boolean).map((e) => e.slice(0, 200)).slice(0, 3),
  };
}

interface Check {
  line: ScoreLine;
  weight: number;
}

type ChildPage = { url: string; title: string | null; description?: string | null; canonical: string | null; canonical_status: string };
// The inner page's canonical names the home page.
const childCanonicalHome = (c: ChildPage | null) =>
  !!c && c.canonical_status === "other_page" && !!c.canonical && new URL(c.canonical).pathname === "/" && new URL(c.url).pathname !== "/";

export function interpretSearchability(input: InterpretInput): RoomResult {
  const byId = new Map(input.facts.map((f) => [f.id, f]));
  const has = (id: string) => byId.has(id);
  const v = (id: string): FactValue | undefined => byId.get(id)?.value;
  const num = (id: string) => (typeof v(id) === "number" ? (v(id) as number) : 0);
  const str = (id: string) => (typeof v(id) === "string" ? (v(id) as string) : "");
  const list = (id: string) => (Array.isArray(v(id)) ? (v(id) as string[]) : []);
  const ev = (id: string) => byId.get(id)?.evidence;
  const ids = (...xs: string[]) => xs.filter(has);
  // An empty app shell that was rendered: body facts come from the rendered page, head tags from the server HTML.
  const renderedPage = byId.get("seo.h1_count")?.source === "rendered";
  // A head tag group missing from the server HTML that JavaScript adds is reported once, as added by JavaScript.
  const jsAdded = (tag: string) => list("seo.js_added_tags").includes(tag);

  const findings: Finding[] = [];
  const checks: Check[] = [];
  const notes: string[] = ["Rankings, traffic and backlinks are not measured: they need the owner's Search Console access."];

  // A line earns weight * fraction; not-measured and advisory lines leave the denominator.
  const line = (check: string, weight: number, fraction: number | null, factIds: string[], advisory = false) => {
    const measured = fraction !== null && !advisory;
    const points = measured ? Math.round(weight * fraction * 10) / 10 : 0;
    const result: ScoreLine["result"] = advisory ? "advisory" : !measured ? "not-measured" : fraction >= 1 ? "pass" : fraction <= 0 ? "fail" : "partial";
    checks.push({ line: { check, result, points, outOf: measured ? weight : undefined, factIds }, weight: measured ? weight : 0 });
  };

  // 1. Indexing: noindex, robots.txt blocking, robots.txt server errors.
  {
    const robotsStatus = v("robots.status");
    const robots5xx = typeof robotsStatus === "number" && (robotsStatus >= 500 || robotsStatus === 429);
    if (v("seo.noindex") === true) {
      // Only the rendered page has it: Google applies a noindex that JavaScript adds once it renders the page.
      const byScript = byId.get("seo.robots_meta")?.source === "rendered";
      findings.push(finding({
        slug: "noindex", severity: "critical", target: "robots_meta", action: "remove", impact: "high",
        title: byScript ? "JavaScript adds a noindex rule, so Google drops this page after rendering it" : "The page tells search engines not to list it",
        recommendation: byScript
          ? "Remove the script code that adds 'noindex' to the robots meta tag, unless this page is meant to stay out of search."
          : "Remove 'noindex' from the robots meta tag or X-Robots-Tag header, unless this page is meant to stay out of search.",
        factIds: ids("seo.noindex", "seo.robots_meta", "seo.x_robots_tag"), evidence: [ev("seo.robots_meta") ?? "", ev("seo.x_robots_tag") ?? ""], learnMoreUrl: LEARN.noindex,
      }));
    }
    if (v("robots.page_blocked") === true) {
      findings.push(finding({
        slug: "robots_blocks_page", severity: "critical", target: "robots_txt", impact: "high",
        title: "robots.txt stops Google from reading this page",
        recommendation: "Change the Disallow rule in robots.txt that matches this page so Googlebot may crawl it.",
        factIds: ids("robots.page_blocked", "robots.status"), evidence: [ev("robots.page_blocked") ?? ""], learnMoreUrl: LEARN.robots,
      }));
    }
    if (robots5xx) {
      findings.push(finding({
        slug: "robots_server_error", severity: "high", target: "robots_txt", impact: "high",
        title: `robots.txt answers with an error (HTTP ${robotsStatus}), so Google may pause crawling`,
        recommendation: "Make /robots.txt answer 200 with your rules, or 404 if you have none; server errors there make Google treat the whole site as blocked.",
        factIds: ids("robots.status"), learnMoreUrl: LEARN.robots,
      }));
    }
    // A rule that already blocks Google is one fix: Bing and Apple are raised only when Google may crawl.
    const googleOk = v("robots.page_blocked") !== true;
    const bing = googleOk && v("robots.page_blocked_bing") === true;
    const apple = googleOk && v("robots.page_blocked_apple") === true;
    if (bing) {
      findings.push(finding({
        slug: "robots_blocks_page_bing", severity: "high", target: "robots_txt", impact: "high",
        title: "robots.txt stops Bing from reading this page",
        recommendation: "Change the Disallow rule in robots.txt that matches this page so Bingbot may crawl it; until then the page cannot appear in Bing.",
        factIds: ids("robots.page_blocked_bing", "robots.status"), evidence: [ev("robots.page_blocked_bing") ?? ""], learnMoreUrl: LEARN.robots,
      }));
    }
    if (apple) {
      findings.push(finding({
        slug: "robots_blocks_page_apple", severity: "medium", target: "robots_txt", impact: "medium",
        title: "robots.txt stops Applebot, which feeds Siri and Spotlight, from reading this page",
        recommendation: "Change the Disallow rule in robots.txt that matches this page so Applebot may crawl it. To keep Apple from training AI on your pages, block Applebot-Extended instead.",
        factIds: ids("robots.page_blocked_apple", "robots.status"), evidence: [ev("robots.page_blocked_apple") ?? ""], learnMoreUrl: LEARN.robots,
      }));
    }
    const blocked = v("seo.noindex") === true || v("robots.page_blocked") === true || robots5xx;
    line(
      "Search engines may list this page (no noindex, not blocked by robots.txt)",
      20,
      blocked ? 0 : bing || apple ? 0.5 : 1,
      ids("seo.noindex", "robots.page_blocked", "robots.status", ...(bing || apple ? ["robots.page_blocked_bing", "robots.page_blocked_apple"] : [])),
    );
    // "noindex, nofollow" or "none" is one tag: the noindex finding covers it.
    if (v("seo.nofollow") === true && v("seo.noindex") !== true) {
      findings.push(finding({
        slug: "nofollow", severity: "medium", target: "robots_meta", action: "remove", impact: "medium",
        title: "The page tells search engines not to follow its links",
        recommendation: "Remove 'nofollow' (or 'none') from the robots meta tag or X-Robots-Tag header, so search engines follow this page's links to your other pages.",
        factIds: ids("seo.nofollow", "seo.robots_meta", "seo.x_robots_tag"), evidence: [ev("seo.robots_meta") ?? "", ev("seo.x_robots_tag") ?? ""], learnMoreUrl: LEARN.robotsMeta,
      }));
    }
    if (v("seo.nosnippet") === true) {
      findings.push(finding({
        slug: "nosnippet", severity: "medium", target: "robots_meta", action: "remove", impact: "medium",
        title: "Search results and AI answers are not allowed to quote this page",
        recommendation: "Remove nosnippet or max-snippet:0 (or the data-nosnippet around the main content) unless you want no text shown: the page stays listed, but search results and AI answers cannot quote it.",
        factIds: ids("seo.nosnippet"), evidence: [ev("seo.nosnippet") ?? ""], learnMoreUrl: LEARN.robotsMeta,
      }));
    }
    if (!blocked && !bing && !apple) {
      findings.push(finding({
        slug: "indexable", kind: "strength", severity: "info", target: "robots_meta", action: "keep", impact: "high",
        title: "Search engines are allowed to list this page",
        recommendation: "Keep the page free of noindex rules and robots.txt blocks.",
        factIds: ids("seo.noindex", "robots.page_blocked"),
      }));
    }
  }

  // 2. Server HTML carries the SEO tags (Lighthouse renders; cheerio does not).
  {
    const clientOnly = list("seo.client_rendered_tags");
    const shell = v("seo.app_shell") === true;
    const zeros = num("seo.zero_counters");
    if (clientOnly.length || shell) {
      findings.push(finding({
        slug: "client_rendered", severity: "high", target: "client_rendering", impact: "high", effort: "multi-day",
        confidence: clientOnly.length ? "confirmed" : "likely",
        // Rendered, the tags have their own finding below, and seo.word_count counts the rendered page.
        title: clientOnly.length && !renderedPage
          ? `The ${clientOnly.join(" and ")} appear only after JavaScript runs`
          : "The page is an empty shell until JavaScript runs, so crawlers may see no content",
        recommendation: "Render the title, description, headings and main text on the server (server-side rendering or prerendering) so every crawler receives them.",
        factIds: renderedPage ? ids("seo.app_shell") : ids("seo.client_rendered_tags", "seo.app_shell", "seo.word_count"), learnMoreUrl: LEARN.js,
      }));
    }
    // Lighthouse's tags and the ones the render found; seo.client_rendered_tags alone sets client_rendered's confidence.
    const added = [...new Set([...clientOnly, ...list("seo.js_added_tags")])];
    if (renderedPage && added.length) {
      const many = added.length > 1 || added[0].endsWith("s");
      findings.push(finding({
        slug: "added_by_javascript", severity: "medium", target: "client_rendering", action: "add", impact: "medium",
        title: `The ${added.length > 1 ? `${added.slice(0, -1).join(", ")} and ${added.at(-1)}` : added[0]} ${many ? "are" : "is"} added by JavaScript: Google can see ${many ? "them" : "it"} after rendering, but AI crawlers and link previews do not`,
        recommendation: `AI crawlers (GPTBot, ClaudeBot, PerplexityBot) and link previews (WhatsApp, LinkedIn, Slack) read the HTML the server sends and run no JavaScript. Put ${many ? "these tags" : "this tag"} in that HTML, for example in the page template or with prerendering.`,
        factIds: ids("seo.client_rendered_tags", "seo.js_added_tags"), learnMoreUrl: LEARN.js,
      }));
    }
    if (zeros) {
      findings.push(finding({
        slug: "zero_counters", severity: "low", target: "client_rendering", impact: "low",
        title: `${zeros} counter${zeros > 1 ? "s" : ""} read "0" until JavaScript animates them`,
        recommendation: "Put the real numbers in the HTML and animate from them, so crawlers and link previews do not show 0.",
        factIds: ids("seo.zero_counters"), evidence: [ev("seo.zero_counters") ?? ""],
      }));
    }
    const partial = v("seo.partial_html") === true;
    line("Key tags and text are in the server HTML", 5, clientOnly.length || shell ? 0 : zeros || partial ? 0.6 : 1, ids("seo.client_rendered_tags", "seo.app_shell", "seo.zero_counters", ...(partial ? ["seo.partial_html"] : [])));
  }

  // 3. Title: present, 30-60 characters, one tag (claude-seo quality gates).
  {
    const title = str("seo.title");
    const len = num("seo.title_length");
    const clientTitle = list("seo.client_rendered_tags").includes(TAG.title) || jsAdded(TAG.title);
    // A builder's default title is as good as none (geo-seo-claude agents/geo-technical.md, MIT).
    const generic = /^(home|untitled)$/i.test(title);
    if (generic) {
      findings.push(finding({
        slug: "title_generic", severity: "high", target: "title_tag", impact: "high",
        title: `The page title is just "${title}", so search results show that instead of your name`,
        recommendation: "Replace it with a title of 30 to 60 characters that names what the page offers and the business.",
        factIds: ids("seo.title"), evidence: [title], learnMoreUrl: LEARN.title,
      }));
    } else if (!title && !clientTitle) {
      findings.push(finding({
        slug: "title_missing", severity: "high", target: "title_tag", action: "add", impact: "high",
        title: "The page has no title for search results",
        recommendation: "Add a <title> of 30 to 60 characters that names what the page offers and the business.",
        factIds: ids("seo.title", "seo.title_count"), learnMoreUrl: LEARN.title,
      }));
    } else if (title && (len < 30 || len > 60)) {
      findings.push(finding({
        slug: "title_length", severity: "low", target: "title_tag", impact: "medium",
        title: `The page title is ${len} characters; 30 to 60 reads best in search results`,
        recommendation: len < 30 ? "Lengthen the title to 30-60 characters: say what the page offers and who it is for." : "Shorten the title to 60 characters or fewer so search results do not cut it off.",
        factIds: ids("seo.title", "seo.title_length"), evidence: [title], learnMoreUrl: LEARN.title,
      }));
    }
    if (num("seo.title_count") > 1) {
      findings.push(finding({
        slug: "title_multiple", severity: "low", target: "title_tag", action: "remove", impact: "low",
        title: `The page has ${num("seo.title_count")} <title> tags`,
        recommendation: "Keep one <title> in the head and remove the others.",
        factIds: ids("seo.title_count"),
      }));
    }
    const ok = title && len >= 30 && len <= 60;
    line("Title present, 30 to 60 characters", 10, clientTitle ? null : !title || generic ? 0 : ok && num("seo.title_count") <= 1 ? 1 : 0.5, ids("seo.title", "seo.title_length", "seo.title_count"));
  }

  // 4. Meta description: present, 120-160 characters, not opening with the title.
  {
    const desc = str("seo.meta_description");
    const len = num("seo.meta_description_length");
    const clientDesc = list("seo.client_rendered_tags").includes(TAG.description) || jsAdded(TAG.description);
    const repeats = v("seo.description_repeats_title") === true;
    if (!desc && !clientDesc) {
      findings.push(finding({
        slug: "description_missing", severity: "medium", target: "meta_description", action: "add", impact: "medium",
        title: "No meta description, so search engines pick their own snippet",
        recommendation: "Add a meta description of 120 to 160 characters that says what a visitor gets and why to click.",
        factIds: ids("seo.meta_description"), learnMoreUrl: LEARN.snippet,
      }));
    } else if (desc && (len < 120 || len > 160 || repeats)) {
      findings.push(finding({
        slug: "description_quality", severity: "low", target: "meta_description", impact: "low",
        title: repeats ? "The meta description opens by repeating the title" : `The meta description is ${len} characters; 120 to 160 fits search results`,
        recommendation: repeats
          ? "Rewrite the description so it adds something the title does not: the offer, the place or the proof."
          : len < 120 ? "Expand the description to 120-160 characters with what the visitor gets." : "Trim the description to 160 characters or fewer.",
        factIds: ids("seo.meta_description", "seo.meta_description_length", "seo.description_repeats_title"), evidence: [desc], learnMoreUrl: LEARN.snippet,
      }));
    }
    line("Meta description present, 120 to 160 characters, adds to the title", 8, clientDesc ? null : !desc ? 0 : len >= 120 && len <= 160 && !repeats ? 1 : 0.5, ids("seo.meta_description", "seo.meta_description_length"));
  }

  // 5. Canonical, from this page's own HTML only.
  let siteWideCanonical = false;
  {
    const status = str("seo.canonical_status");
    const canon = str("seo.canonical");
    const fIds = ids("seo.canonical_status", "seo.canonical", "seo.canonical_count");
    const evid = [ev("seo.canonical") ?? ""];
    if (status === "missing" && !jsAdded(TAG.canonical)) {
      findings.push(finding({ slug: "canonical_missing", severity: "low", target: "canonical", action: "add", impact: "low",
        title: "No canonical tag to say which address is the main one",
        recommendation: "Add <link rel=\"canonical\"> pointing to this page's own preferred address.", factIds: fIds, learnMoreUrl: LEARN.canonical }));
    } else if (status === "multiple" || status === "invalid") {
      findings.push(finding({ slug: "canonical_conflict", severity: "medium", target: "canonical", impact: "medium",
        title: status === "multiple" ? "The page has several canonical tags that disagree" : "The canonical tag does not hold a valid web address",
        recommendation: "Keep exactly one canonical tag with the page's full preferred address.", factIds: fIds, evidence: evid, learnMoreUrl: LEARN.canonical }));
    } else if (status === "other_page" && v("seo.canonical_to_home") === true) {
      // Shown to be an inner page (its og:url or a language tag gives its own address): an inner page
      // can be a real copy of a sibling, but hardly ever of the home page. Unproven, it stays medium.
      // An inner page doing the same is one site-wide repair, so it is folded in here.
      siteWideCanonical = childCanonicalHome((v("seo.child_page") ?? null) as ChildPage | null);
      findings.push(finding({ slug: "canonical_elsewhere", severity: "high", target: "canonical", impact: "high", confidence: "confirmed",
        title: "The canonical tag tells search engines this page is a copy of the home page",
        recommendation: `Point the canonical tag at this page's own address instead of the home page (${canon}); as it stands search engines are told to list the home page and leave this page out.${siteWideCanonical ? " An inner page does the same, so this is likely a site-wide setting." : ""}`,
        factIds: [...fIds, ...ids("seo.canonical_to_home"), ...(siteWideCanonical ? ids("seo.child_page") : [])], evidence: evid, learnMoreUrl: LEARN.canonical }));
    } else if (status === "other_page" || status === "other_site") {
      findings.push(finding({ slug: "canonical_elsewhere", severity: status === "other_site" ? "high" : "medium", target: "canonical", impact: "high", confidence: "likely",
        title: status === "other_site" ? "The canonical tag hands this page's credit to another site" : "The canonical tag says this page is a copy of a different page",
        recommendation: `Point the canonical tag at this page's own address instead of ${canon}, unless this page really is a duplicate.`, factIds: fIds, evidence: evid, learnMoreUrl: LEARN.canonical }));
    } else if (status === "variant") {
      findings.push(finding({ slug: "canonical_variant", severity: "low", target: "canonical", impact: "low",
        title: "The canonical points to another form of this address (www, http or a slash)",
        recommendation: `Make the canonical match the address visitors land on, or redirect that address to ${canon}.`, factIds: fIds, evidence: evid, learnMoreUrl: LEARN.canonical }));
    }
    // Where the canonical address leads, fetched once when it names another address.
    const target = (v("seo.canonical_target") ?? null) as { status: number; final_url: string; redirected: boolean; back_to_page: boolean } | null;
    // A variant (http, www, a slash) that redirects back here is the usual case, and canonical_variant already says it.
    if (target && (target.status >= 400 || target.redirected) && !(status === "variant" && target.status < 400 && target.back_to_page)) {
      const dead = target.status >= 400;
      const loop = !dead && target.back_to_page;
      findings.push(finding({ slug: "canonical_target", severity: dead || loop ? "high" : "medium", target: "canonical", impact: "high",
        title: dead ? `The address in the canonical tag answers with an error (HTTP ${target.status})`
          : loop ? "The address in the canonical tag redirects back to this page"
          : "The address in the canonical tag redirects to another address",
        recommendation: dead ? "Point the canonical tag at a page that works, normally this page's own address; as it stands search engines are sent to a page that fails."
          : loop ? "The page names that address as the main one, and that address sends visitors back here, so search engines get two opposite signals. Make the canonical tag name this page's own address."
          : `Point the canonical tag straight at the final address (${target.final_url}), not at one that redirects.`,
        factIds: ids("seo.canonical_target", "seo.canonical"), evidence: [ev("seo.canonical_target") ?? ""], learnMoreUrl: LEARN.canonical }));
    }
    line("Canonical tag points to this page", 8, !status || jsAdded(TAG.canonical) ? null : status === "self" ? 1 : status === "missing" || status === "variant" ? 0.5 : 0, fIds);
  }

  // 6. Headings: exactly one non-empty H1, no skipped levels (seo-audit; empty H1 trap).
  {
    const count = num("seo.h1_count");
    const empty = num("seo.h1_empty_count");
    const fIds = ids("seo.h1_count", "seo.h1_empty_count", "seo.h1_texts");
    if (count === 0) {
      findings.push(finding({ slug: "h1_missing", severity: "medium", target: "headings", action: "add",
        title: "No main heading (H1) in the page's own content",
        recommendation: "Add one H1 that states what the page is about in plain words.", factIds: fIds }));
    } else if (empty) {
      findings.push(finding({ slug: "h1_empty", severity: "medium", target: "headings",
        title: renderedPage ? "The main heading (H1) is empty on the rendered page" : "The main heading (H1) is empty in the HTML crawlers receive",
        recommendation: "Put the heading text in the H1 itself, not in an image or a script that fills it later.", factIds: fIds }));
    } else if (count > 1) {
      findings.push(finding({ slug: "h1_multiple", severity: "low", target: "headings", impact: "low",
        title: `The page has ${count} main headings (H1); one is clearer`,
        recommendation: "Keep one H1 for the page's main topic and turn the others into H2s.", factIds: fIds, evidence: list("seo.h1_texts").slice(0, 2) }));
    }
    line("Exactly one main heading (H1) with text", 8, count === 1 && !empty ? 1 : count > 1 && !empty ? 0.5 : 0, fIds);
    const skips = list("seo.heading_skips");
    if (skips.length) {
      findings.push(finding({ slug: "heading_skips", severity: "low", target: "headings", impact: "low",
        title: `Heading levels are skipped (${skips.slice(0, 2).join(", ")})`,
        recommendation: "Use heading levels in order (H1, then H2, then H3) so the outline makes sense.", factIds: ids("seo.heading_skips") }));
    }
    // Google's check of the finished page can see a skip the server HTML does not have yet.
    const rendered = str("seo.rendered_heading_order");
    line(
      rendered === "fail" && !skips.length ? "Heading levels in order in the HTML; Google found a skipped level on the finished page" : "Heading levels in order",
      4,
      skips.length || rendered === "fail" ? 0.5 : num("seo.heading_count") === 0 ? null : 1,
      ids("seo.heading_skips", "seo.heading_count", "seo.rendered_heading_order"),
    );
  }

  // 7. Language: html lang and hreflang.
  {
    const lang = str("seo.html_lang");
    const valid = v("seo.html_lang_valid") === true;
    if ((!lang || !valid) && !jsAdded(TAG.lang)) {
      findings.push(finding({ slug: lang ? "lang_invalid" : "lang_missing", severity: "low", target: "html_lang", action: lang ? "change" : "add", impact: "low",
        title: lang ? `The page language code "${lang.slice(0, 20)}" is not valid` : "The page does not declare its language",
        recommendation: "Set the language on the html tag, for example <html lang=\"en\">.", factIds: ids("seo.html_lang", "seo.html_lang_valid") }));
    }
    line("Page language declared", 5, jsAdded(TAG.lang) ? null : valid ? 1 : 0, ids("seo.html_lang", "seo.html_lang_valid"));
    const alts = list("seo.hreflang");
    const bad = list("seo.hreflang_invalid");
    if (bad.length) {
      findings.push(finding({ slug: "hreflang_invalid", severity: "low", target: "html_lang", impact: "low",
        title: `${bad.length} language alternate tag${bad.length > 1 ? "s have" : " has"} an invalid code or address`,
        recommendation: "Use codes like en, en-GB or x-default, each with a full address.", factIds: ids("seo.hreflang_invalid", "seo.hreflang"), evidence: bad.slice(0, 3), learnMoreUrl: LEARN.hreflang }));
    }
    const pointsTo = str("seo.hreflang_points_to");
    if (pointsTo === "home_pages" || pointsTo === "other_pages") {
      const home = pointsTo === "home_pages";
      findings.push(finding({ slug: "hreflang_wrong_page", severity: home ? "medium" : "low", target: "html_lang", impact: home ? "medium" : "low",
        title: home ? "The other-language links on this page all lead to home pages, not to this page" : "The other-language links on this page do not include the page itself",
        recommendation: "In each language tag (hreflang), give the address of this same page in that language, and add one for this page itself. If the page exists in one language only, remove the tags from it.",
        factIds: ids("seo.hreflang_points_to", "seo.hreflang"), evidence: alts.slice(0, 3), learnMoreUrl: LEARN.hreflang }));
    }
    if (alts.length)
      line("Language alternates (hreflang) are valid and point to this page", 3, bad.length || pointsTo === "home_pages" ? 0 : pointsTo === "other_pages" ? 0.5 : 1, ids("seo.hreflang", "seo.hreflang_invalid", "seo.hreflang_points_to"));
    else line("Language alternates (hreflang): none declared, needed only for multi-language sites", 0, null, ids("seo.hreflang"), true);
  }

  // 8. Image alt text (claude-seo gate: not a filename, at most 125 characters).
  {
    const total = num("seo.image_count");
    const missing = num("seo.images_missing_alt");
    const poor = num("seo.images_poor_alt");
    const fIds = ids("seo.image_count", "seo.images_missing_alt", "seo.images_poor_alt");
    if (missing) {
      findings.push(finding({ slug: "image_alt_missing", severity: missing / total >= 0.25 ? "medium" : "low", target: "image_alt", action: "add",
        title: `${missing} of ${total} image${total === 1 ? "" : "s"} ${missing === 1 ? "has" : "have"} no alt text`,
        recommendation: "Add short alt text that describes each meaningful image; use alt=\"\" only for decoration.", factIds: fIds, evidence: [ev("seo.images_missing_alt") ?? ""], learnMoreUrl: LEARN.images }));
    }
    if (poor) {
      findings.push(finding({ slug: "image_alt_poor", severity: "low", target: "image_alt", impact: "low",
        title: `${poor} image${poor > 1 ? "s have" : " has"} alt text that is a filename or too long`,
        recommendation: "Describe what each image shows in up to 125 characters, not a filename.", factIds: fIds, evidence: [ev("seo.images_poor_alt") ?? ""], learnMoreUrl: LEARN.images }));
    }
    // alt="" is right for decoration, but not for every one of several real pictures.
    const allEmpty = v("seo.images_all_empty_alt") === true && missing === 0;
    const empty = num("seo.images_empty_alt");
    if (allEmpty) {
      findings.push(finding({ slug: "image_alt_all_empty", severity: "medium", target: "image_alt", action: "add", confidence: "likely",
        title: `None of the ${total} images has alt text: all are marked as decoration`,
        recommendation: "Add short alt text to images that show something; keep alt=\"\" only for decoration.",
        factIds: ids("seo.image_count", "seo.images_empty_alt", "seo.images_all_empty_alt"), evidence: [ev("seo.images_empty_alt") ?? ""], learnMoreUrl: LEARN.images }));
    }
    // Every image carries alt="" and none has a description, but too few to call it a fault: not measured, not a pass.
    const allDecor = total > 0 && has("seo.images_described") && num("seo.images_described") === 0 && missing === 0 && poor === 0 && !allEmpty;
    if (allDecor) line(`Images have useful alt text: none of the ${total} images has any; all are marked as decoration`, 8, null, ids("seo.image_count", "seo.images_described", "seo.images_empty_alt"));
    else line("Images have useful alt text", 8, total ? Math.max(0, 1 - (missing + poor + (allEmpty ? empty : 0)) / total) : null, [...fIds, ...(allEmpty ? ids("seo.images_empty_alt", "seo.images_all_empty_alt") : [])]);
  }

  // 9. Structured data: JSON-LD that parses and carries a schema.org @type.
  {
    const invalid = num("seo.jsonld_invalid");
    const untyped = num("seo.jsonld_untyped");
    const types = [...list("seo.jsonld_types"), ...list("seo.microdata_types")];
    const fIds = ids("seo.jsonld_blocks", "seo.jsonld_invalid", "seo.jsonld_untyped", "seo.jsonld_types", "seo.microdata_types");
    const suggested = (input.siteType && SUGGESTED_SCHEMA[input.siteType.type]) ?? "Organization and WebSite";
    // Empty {} blocks are skipped in collect, so a page holding only those has no structured data.
    const none = !types.length && !invalid && !untyped;
    if (none) {
      findings.push(finding({ slug: "structured_data_missing", severity: "low", target: "structured_data", action: "add", effort: "half-day",
        title: "No structured data to tell search engines what this site is",
        recommendation: `Add JSON-LD structured data, starting with ${suggested}.`, factIds: fIds, learnMoreUrl: LEARN.structured }));
    } else if (invalid || untyped) {
      findings.push(finding({ slug: "structured_data_invalid", severity: invalid ? "medium" : "low", target: "structured_data",
        title: invalid ? `${invalid} structured data block${invalid > 1 ? "s do" : " does"} not parse, so search engines ignore it` : `${untyped} structured data block${untyped > 1 ? "s have" : " has"} no @type`,
        recommendation: "Fix the JSON-LD so it parses and names a schema.org @type; test it with Google's Rich Results Test.", factIds: fIds, evidence: [ev("seo.jsonld_invalid") ?? ""], learnMoreUrl: LEARN.structured }));
    }
    const placeholders = list("seo.jsonld_placeholders");
    const incomplete = list("seo.jsonld_incomplete");
    if (placeholders.length) {
      findings.push(finding({ slug: "schema_placeholders", severity: "high", target: "structured_data", impact: "high",
        title: `The structured data still holds template text such as "${placeholders[0].slice(0, 30)}"`,
        recommendation: "Replace the template values with your real business name, address, phone and web address; search engines can show these values exactly as written.",
        factIds: ids("seo.jsonld_placeholders"), evidence: placeholders.slice(0, 3), learnMoreUrl: LEARN.structured }));
    }
    if (incomplete.length) {
      findings.push(finding({ slug: "structured_data_incomplete", severity: "low", target: "structured_data", action: "add",
        title: "The structured data is missing details Google recommends",
        recommendation: `Add the missing properties: ${incomplete.slice(0, 3).join("; ")}. Then test the page with Google's Rich Results Test.`,
        factIds: ids("seo.jsonld_incomplete"), evidence: incomplete.slice(0, 3), learnMoreUrl: LEARN.structured }));
    }
    if (!none && !invalid && !untyped && !placeholders.length && !incomplete.length) {
      findings.push(finding({ slug: "structured_data_present", kind: "strength", severity: "info", target: "structured_data", action: "keep", impact: "medium",
        title: `Structured data found: ${types.slice(0, 4).join(", ")}`,
        recommendation: "Keep the structured data and update it when the business details change.", factIds: fIds }));
    }
    const short = placeholders.length > 0 || incomplete.length > 0;
    line("Structured data parses, names a type and has the details Google recommends", 8, none ? 0 : invalid || untyped || short ? 0.5 : 1, [...fIds, ...(short ? ids("seo.jsonld_placeholders", "seo.jsonld_incomplete") : [])]);
    const retired = list("seo.jsonld_deprecated_types");
    if (retired.length) {
      findings.push(finding({ slug: "deprecated_schema", kind: "advisory", severity: "info", target: "structured_data", action: "keep", impact: "low",
        title: `Google no longer shows a special result for ${retired.join(", ")}`,
        recommendation: "This structured data does no harm, but it will not earn a rich result in Google any more, so there is no need to pay for more of it.",
        factIds: ids("seo.jsonld_deprecated_types") }));
    }
    // Profile links on the business's own entity (geo-seo-claude geo-schema, MIT): counted, never fetched.
    const sameAs = v("seo.same_as_count");
    if (sameAs === 0) {
      findings.push(finding({ slug: "same_as_missing", severity: "low", target: "structured_data", action: "add", impact: "medium",
        title: "The business's structured data links to none of its profiles elsewhere (sameAs)",
        recommendation: "Add sameAs links to the business's Google Business Profile, Facebook, LinkedIn and Yelp pages, so search engines and AI assistants tie this site to the profiles they already know.",
        factIds: ids("seo.same_as_count"), learnMoreUrl: LEARN.structured }));
    } else if (typeof sameAs === "number" && sameAs >= 3) {
      findings.push(finding({ slug: "same_as_present", kind: "strength", severity: "info", target: "structured_data", action: "keep", impact: "medium",
        title: `The business's structured data links to ${sameAs} of its profiles elsewhere`,
        recommendation: "Keep the sameAs links current when a profile address changes.", factIds: ids("seo.same_as_count"), evidence: [ev("seo.same_as_count") ?? ""] }));
    }
  }

  // 10. Social preview: og:title, og:description, og:image, twitter:card; share image not blocked.
  {
    const og = (v("seo.open_graph") ?? {}) as Record<string, string | null>;
    // Share tags only the rendered page has are reported once, as added by JavaScript; the rest are judged here.
    const viaJs = list("seo.js_added_share");
    const judged = Object.entries({ "og:title": og.title, "og:description": og.description, "og:image": og.image, "twitter:card": v("seo.twitter_card") }).filter(([k]) => !viaJs.includes(k));
    const present = judged.filter(([, x]) => x).length;
    const lacking = judged.filter(([, x]) => !x).map(([k]) => k);
    const none = present === 0 && !viaJs.length;
    const fIds = ids("seo.open_graph", "seo.og_image", "seo.twitter_card");
    if (lacking.length) {
      findings.push(finding({ slug: "social_preview", severity: none || lacking.includes("og:image") ? "medium" : "low", target: "social_preview", action: "add", impact: none ? "medium" : "low",
        title: none ? "No share preview tags, so links shared on social media look bare" : `Share preview is missing ${lacking.join(", ")}`,
        recommendation: none
          ? "Add Open Graph tags (og:title, og:description, og:image at 1200x630) and twitter:card."
          : `Add ${lacking.join(", ")}${lacking.includes("og:image") ? " (an image of 1200x630)" : ""}.${lacking.length === 1 ? " The other share tags are already there." : ""}`,
        factIds: fIds, learnMoreUrl: LEARN.og }));
    }
    line("Share preview tags (Open Graph and Twitter)", 6, judged.length ? present / judged.length : null, fIds);
    if (v("robots.og_image_blocked") === true) {
      findings.push(finding({ slug: "og_image_blocked", severity: "medium", target: "social_preview", impact: "medium",
        title: "robots.txt blocks the share image, so previews show no picture",
        recommendation: "Allow the share image's folder in robots.txt, or move the image to a folder crawlers may read.", factIds: ids("robots.og_image_blocked", "seo.og_image"), evidence: [ev("robots.og_image_blocked") ?? ""] }));
    }
    if (v("robots.og_image_blocked") !== undefined && v("robots.og_image_blocked") !== null) line("Share image readable by crawlers", 2, v("robots.og_image_blocked") ? 0 : 1, ids("robots.og_image_blocked"));
  }

  // 11. Viewport (seo-audit on-page list).
  {
    if (!str("seo.viewport") && !jsAdded(TAG.viewport)) {
      findings.push(finding({ slug: "viewport_missing", severity: "medium", target: "viewport", action: "add", impact: "medium",
        title: "No mobile viewport tag, so phones show a shrunken desktop page",
        recommendation: "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">.", factIds: ids("seo.viewport") }));
    }
    line("Mobile viewport tag", 2, jsAdded(TAG.viewport) ? null : str("seo.viewport") ? 1 : 0, ids("seo.viewport"));
  }

  // 12. Body text crawlers can read (Searchability's side of the body_copy conflict).
  {
    const words = num("seo.word_count");
    const shell = v("seo.app_shell") === true;
    // A page scripts fill in is short in its server HTML by construction: the count says nothing there, unless it was rendered.
    const judged = renderedPage || (!shell && v("seo.partial_html") !== true);
    if (judged && words < THIN_WORDS) {
      findings.push(finding({ slug: "thin_text", severity: "low", target: "body_copy", action: "add", effort: "half-day",
        title: renderedPage ? `Only ${words} words of text on the rendered page` : `Only ${words} words of text for search engines to read`,
        recommendation: "Add a few short paragraphs in plain words about what you offer, where and for whom.", factIds: ids("seo.word_count") }));
    }
    line(`At least ${THIN_WORDS} words of readable text`, 4, judged ? Math.min(1, words / THIN_WORDS) : null, ids("seo.word_count"));
  }

  // 13. robots.txt and AI crawlers (claude-seo seo-geo: training and search reported separately).
  {
    const status = v("robots.status");
    const found = v("robots.found") === true;
    const measured = typeof status === "number";
    if (measured && !found && !(status >= 500 || status === 429)) {
      findings.push(finding({ slug: "robots_missing", severity: "low", target: "robots_txt", action: "add", impact: "low",
        title: "No robots.txt file",
        recommendation: "Add /robots.txt that allows crawling and lists your sitemap with a Sitemap: line.", factIds: ids("robots.status", "robots.found"), learnMoreUrl: LEARN.robots }));
    }
    line("robots.txt present", 5, measured ? (found ? 1 : 0.5) : null, ids("robots.status", "robots.found", "robots.fetch_error"));
    // With no sitemap at all, sitemap_missing already says to publish one and name it in robots.txt.
    if (found && has("robots.sitemaps") && !list("robots.sitemaps").length && str("sitemap.format") !== "not_found") {
      findings.push(finding({ slug: "robots_no_sitemap_line", kind: "advisory", severity: "low", target: "robots_txt", action: "add", impact: "low",
        title: "robots.txt does not say where the sitemap is",
        recommendation: `Add a line such as "Sitemap: ${str("sitemap.url") || "https://your-site/sitemap.xml"}" to robots.txt, so Bing and AI crawlers find the sitemap too.`,
        factIds: ids("robots.sitemaps", "robots.found"), learnMoreUrl: LEARN.sitemap }));
    }
    // Rules inside Cloudflare's managed robots.txt section come from a dashboard setting the owner may never have seen.
    const cf = list("robots.cloudflare_managed");
    const fromCloudflare = (bots: string[]) => {
      const mine = bots.filter((b) => cf.includes(b));
      return mine.length ? ` The block on ${mine.join(", ")} comes from Cloudflare's managed robots.txt, a Cloudflare dashboard setting, not a file you wrote: change it in your Cloudflare dashboard.` : "";
    };
    const search = list("robots.ai_search_blocked");
    if (search.length) {
      findings.push(finding({ slug: "ai_search_blocked", severity: "medium", target: "robots_txt", impact: "medium",
        title: `robots.txt blocks AI search assistants (${search.join(", ")})`,
        recommendation: `Allow AI search crawlers such as OAI-SearchBot and Claude-SearchBot so assistants can cite the site; training crawlers can stay blocked separately.${fromCloudflare(search)}`,
        factIds: ids("robots.ai_search_blocked", ...(fromCloudflare(search) ? ["robots.cloudflare_managed"] : [])),
        evidence: [ev("robots.ai_search_blocked") ?? "", fromCloudflare(search) ? ev("robots.cloudflare_managed") ?? "" : ""] }));
    }
    line("AI search assistants may read the site", 4, measured ? (search.length ? 0 : 1) : null, ids("robots.ai_search_blocked", "robots.status"));
    if (found) {
      const training = list("robots.ai_training_blocked");
      findings.push(finding({ slug: "ai_training", kind: "advisory", severity: "info", target: "robots_txt", action: "keep", impact: "low",
        title: training.length ? `AI training crawlers are blocked (${fitNames(training)})` : "AI training crawlers may read the site",
        recommendation: `Whether AI companies may train on your pages is a business choice; it does not affect search.${fromCloudflare(training)}`,
        factIds: ids("robots.ai_training_blocked", ...(fromCloudflare(training) ? ["robots.cloudflare_managed"] : [])),
        evidence: fromCloudflare(training) ? [ev("robots.cloudflare_managed") ?? ""] : undefined }));
      const users = list("robots.ai_user_blocked");
      if (users.length) {
        findings.push(finding({ slug: "ai_user_agents", kind: "advisory", severity: "info", target: "robots_txt", action: "keep", impact: "low",
          title: `AI assistants cannot open pages for a user (${users.join(", ")})`,
          recommendation: "When a customer asks ChatGPT, Claude or Perplexity to look at your site, these agents fetch the page for them; blocking them is a business choice. Some of them do not follow robots.txt, so keep private pages behind a login.",
          factIds: ids("robots.ai_user_blocked"), evidence: [ev("robots.ai_user_blocked") ?? ""] }));
      }
    }
  }

  // Unscored: llms.txt, reported only (claude-seo: no engine is shown to rely on it).
  {
    const status = v("seo.llms_txt_status");
    const missing = list("seo.llms_txt_missing");
    if (status === 404 || status === 410) {
      findings.push(finding({ slug: "llms_txt", kind: "advisory", severity: "info", target: "llms_txt", action: "keep", impact: "low",
        title: "No llms.txt file (optional: no search engine is shown to rely on it)",
        recommendation: "Nothing to fix. Some AI tools read /llms.txt as a short guide to a site; add one only if you want to, with a # title, a > summary and ## sections of - [name](address) links.",
        factIds: ids("seo.llms_txt_status") }));
    } else if (v("seo.llms_txt_html") === true) {
      findings.push(finding({ slug: "llms_txt", kind: "advisory", severity: "info", target: "llms_txt", action: "change", impact: "low",
        title: "/llms.txt returns a web page, not a text file",
        recommendation: "If you meant to publish llms.txt, serve it as plain text; if not, make /llms.txt answer 404 so tools do not read a web page as your guide.",
        factIds: ids("seo.llms_txt_status", "seo.llms_txt_html") }));
    } else if (missing.length) {
      findings.push(finding({ slug: "llms_txt", kind: "advisory", severity: "low", target: "llms_txt", action: "change", impact: "low",
        title: `llms.txt is missing ${missing.length} part${missing.length > 1 ? "s" : ""} of the usual format`,
        recommendation: `Add ${missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0]}.`,
        factIds: ids("seo.llms_txt_status", "seo.llms_txt_missing"), evidence: [ev("seo.llms_txt_missing") ?? ""] }));
    }
  }

  // 14. Sitemap: found, valid, lists the page.
  {
    const format = str("sitemap.format");
    const count = num("sitemap.url_count");
    const fIds = ids("sitemap.format", "sitemap.status", "sitemap.url_count", "sitemap.url", "sitemap.includes_page", "sitemap.child_error");
    // The sitemaps read are empty, but the fetch limit or an error kept others from being read: those may hold the pages.
    const unread = num("sitemap.unread");
    const emptySoFar = unread > 0 && has("sitemap.url_count") && count === 0;
    if (format === "not_found") {
      findings.push(finding({ slug: "sitemap_missing", severity: "low", target: "sitemap", action: "add",
        title: "No XML sitemap found",
        recommendation: "Publish /sitemap.xml listing every page you want found, and name it in robots.txt.", factIds: fIds, learnMoreUrl: LEARN.sitemap }));
    } else if (emptySoFar) {
      findings.push(finding({ slug: "sitemap_invalid", severity: "low", target: "sitemap", confidence: "likely",
        title: `The sitemaps read list no pages; ${unread} more could not be read`,
        recommendation: "Open the sitemaps named in robots.txt: if one lists your pages, take the empty ones out of robots.txt; if none does, regenerate the sitemap.", factIds: [...fIds, ...ids("robots.sitemaps", "sitemap.unread")], evidence: [str("sitemap.url")], learnMoreUrl: LEARN.sitemap }));
    } else if (format === "invalid" || (has("sitemap.url_count") && count === 0)) {
      findings.push(finding({ slug: "sitemap_invalid", severity: "medium", target: "sitemap",
        title: format === "invalid" ? "The sitemap is not a valid XML sitemap" : "The sitemap lists no pages",
        recommendation: "Regenerate the sitemap as XML with one <loc> per page.", factIds: fIds, evidence: [str("sitemap.url")], learnMoreUrl: LEARN.sitemap }));
    } else if (v("sitemap.includes_page") === false) {
      findings.push(finding({ slug: "sitemap_omits_page", severity: "low", target: "sitemap", impact: "low",
        title: "The sitemap does not list this page",
        recommendation: "Add this page's address to the sitemap.", factIds: fIds, learnMoreUrl: LEARN.sitemap }));
    }
    const fraction = !format || (format === "index" && !has("sitemap.url_count")) || emptySoFar ? null
      : format === "not_found" || format === "invalid" || count === 0 ? 0
      : v("sitemap.includes_page") === false ? 0.6 : 1;
    line("XML sitemap found and lists pages", 6, fraction, fIds);
    const read = num("sitemap.sitemaps_read");
    if (fraction === 1) {
      findings.push(finding({ slug: "sitemap_present", kind: "strength", severity: "info", target: "sitemap", action: "keep", impact: "medium",
        title: format === "index"
          ? `The sitemap index lists ${num("sitemap.child_count")} sitemaps (${count}${v("sitemap.truncated") ? "+" : ""} pages in the ${read > 1 ? `${read} read` : "first one read"})`
          : `XML sitemap${read > 1 ? "s list" : " lists"} ${count}${v("sitemap.truncated") ? "+" : ""} page${count === 1 ? "" : "s"}`,
        recommendation: "Keep the sitemap updated automatically when pages change.", factIds: [...fIds, ...ids("sitemap.child_count")] }));
    }
    // A sample of the listed pages (claude-seo seo-sitemap, MIT): unscored, each a fault in the sitemap itself.
    const checked = num("sitemap.sampled") - num("sitemap.sample_unverified");
    const dead = list("sitemap.dead_urls");
    const moved = list("sitemap.redirected_urls");
    const mismatched = num("sitemap.mismatched_locs");
    if (dead.length) {
      findings.push(finding({ slug: "sitemap_dead_urls", severity: "high", target: "sitemap", impact: "high",
        title: `${dead.length} of ${checked} sampled sitemap pages answer with an error`,
        recommendation: "Take pages that no longer exist out of the sitemap, or bring them back; a sitemap full of dead addresses makes search engines trust it less.",
        factIds: ids("sitemap.dead_urls", "sitemap.sampled"), evidence: dead.slice(0, 3), learnMoreUrl: LEARN.sitemap }));
    }
    if (moved.length) {
      findings.push(finding({ slug: "sitemap_redirects", severity: "medium", target: "sitemap", impact: "medium",
        title: `${moved.length} of ${checked} sampled sitemap pages redirect to another address`,
        recommendation: "List each page's final address in the sitemap, not one that redirects.",
        factIds: ids("sitemap.redirected_urls", "sitemap.sampled"), evidence: moved.slice(0, 3), learnMoreUrl: LEARN.sitemap }));
    }
    if (mismatched) {
      findings.push(finding({ slug: "sitemap_mismatched_urls", severity: "low", target: "sitemap", impact: "low",
        title: `${mismatched} sitemap address${mismatched > 1 ? "es are" : " is"} on another host or on http://`,
        recommendation: "List only this site's own addresses, on https:// and on the same host the site uses (with or without www).",
        factIds: ids("sitemap.mismatched_locs"), evidence: [ev("sitemap.mismatched_locs") ?? ""], learnMoreUrl: LEARN.sitemap }));
    }
  }

  // 15. Internal links: bounded HEAD sample; only 404/410 count as broken.
  {
    const sampled = num("seo.links_sampled");
    const broken = list("seo.links_broken");
    const unverified = num("seo.links_unverified");
    const checked = sampled - unverified;
    const fIds = ids("seo.links_sampled", "seo.links_broken", "seo.links_unverified");
    if (broken.length) {
      findings.push(finding({ slug: "broken_links", severity: broken.length >= 3 ? "medium" : "low", target: "internal_links",
        title: `${broken.length} of ${checked} sampled internal links lead to a missing page`,
        recommendation: "Fix or remove the links that answer 404, or redirect the old addresses to the right pages.", factIds: fIds, evidence: broken.slice(0, 3), learnMoreUrl: LEARN.links }));
    }
    line(`Sampled internal links work (${checked} checked)`, 6, checked > 0 ? 1 - broken.length / checked : null, fIds);
    if (v("seo.links_cap_reached") === true || (sampled && unverified > sampled / 2)) notes.push("Some sampled links could not be verified, so the broken-link check is incomplete.");
    const vague = num("seo.vague_link_count");
    if (vague) {
      findings.push(finding({ slug: "vague_link_text", severity: "low", target: "link_text", impact: "low",
        title: `${vague} link${vague > 1 ? "s say" : " says"} only "${list("seo.vague_link_texts")[0]}"`,
        recommendation: "Make link text say where it goes, for example \"See our prices\" instead of \"Read more\".", factIds: ids("seo.vague_link_count", "seo.vague_link_texts"), evidence: list("seo.vague_link_texts").slice(0, 3), learnMoreUrl: LEARN.links }));
    }
    line("Link text says where links go", 2, vague ? (vague > 3 ? 0 : 0.5) : 1, ids("seo.vague_link_count"));
  }

  // 16. Redirects: one host (apex or www) and a short chain.
  {
    const hv = (v("seo.host_variant") ?? null) as { url?: string; outcome?: string } | null;
    const chain = list("seo.redirect_chain");
    if (hv?.outcome === "duplicate") {
      findings.push(finding({ slug: "host_duplicate", severity: "medium", target: "redirects",
        title: `${new URL(hv.url!).hostname} shows the site without redirecting to the main address`,
        recommendation: "Redirect the other www/non-www address permanently (301) to the main one, so search engines see one site.", factIds: ids("seo.host_variant"), evidence: [ev("seo.host_variant") ?? ""], learnMoreUrl: LEARN.canonical }));
    }
    if (chain.length > 2) {
      findings.push(finding({ slug: "redirect_chain", severity: "low", target: "redirects", impact: "low",
        title: `The address redirects ${chain.length - 1} times before the page loads`,
        recommendation: "Redirect straight to the final address in one hop.", factIds: ids("seo.redirect_chain"), evidence: chain.slice(0, 3) }));
    }
    const fraction = hv?.outcome === "duplicate" ? 0 : hv?.outcome === "redirects" || hv?.outcome === "no_answer" ? (chain.length > 2 ? 0.5 : 1) : chain.length > 2 ? 0.5 : null;
    line("One main address (www or not) and a short redirect chain", 4, fraction, ids("seo.host_variant", "seo.redirect_chain"));
    const refresh = str("seo.meta_refresh");
    if (refresh) {
      const to = refresh.match(/url\s*=\s*['"]?([^'";]+)/i)?.[1]?.trim() || "the new address";
      findings.push(finding({ slug: "meta_refresh", severity: "medium", target: "meta_refresh", impact: "medium",
        title: "The page forwards visitors with a meta refresh, not a real redirect",
        recommendation: `Replace the meta refresh to ${to} with a permanent (301) redirect on the server, so search engines move the listing to the new address.`,
        factIds: ids("seo.meta_refresh"), evidence: [ev("seo.meta_refresh") ?? refresh], learnMoreUrl: LEARN.redirects }));
    }
  }

  // 17. One inner page: its own title and canonical (competitive-website-audit).
  {
    const child = (v("seo.child_page") ?? null) as ChildPage | null;
    if (child) {
      const sameTitle = !!child.title && child.title === str("seo.title");
      const flat = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const sameDesc = !!flat(child.description) && flat(child.description) === flat(str("seo.meta_description"));
      if (sameDesc) {
        findings.push(finding({ slug: "duplicate_descriptions", severity: "low", target: "meta_description", impact: "medium",
          title: "An inner page reuses this page's meta description",
          recommendation: "Write a description for each page that says what that page offers; a shared default makes every page look the same in search results.",
          factIds: ids("seo.child_page", "seo.meta_description"), evidence: [child.description!] }));
      }
      const toHome = childCanonicalHome(child);
      if (sameTitle) {
        findings.push(finding({ slug: "duplicate_titles", severity: "low", target: "title_tag", impact: "medium",
          title: "Inner pages reuse the home page's title",
          recommendation: "Give every page its own title that names its topic.", factIds: ids("seo.child_page", "seo.title"), evidence: [child.title!] }));
      }
      if (toHome && !siteWideCanonical) {
        findings.push(finding({ slug: "child_canonical_home", severity: "high", target: "canonical", impact: "high",
          title: "An inner page tells search engines it is a copy of the home page",
          recommendation: "Make each page's canonical tag point to its own address; a site-wide canonical to the home page hides the inner pages.", factIds: ids("seo.child_page"), evidence: [ev("seo.child_page") ?? ""], learnMoreUrl: LEARN.canonical }));
      }
      // A shared title and description are one cause (a default head on every page), not two.
      const same = Number(sameTitle || sameDesc) + Number(toHome);
      line("An inner page has its own title, description and canonical", 3, same === 0 ? 1 : same === 1 ? 0.5 : 0, ids("seo.child_page"));
    }
  }

  // Unscored: analytics (Searchability's "keep" side of the Speed and Shield conflicts).
  {
    const tags = list("seo.analytics_tags");
    if (tags.length) {
      findings.push(finding({ slug: "analytics_tag", kind: "strength", severity: "info", target: "analytics_tag", action: "keep", impact: "medium",
        title: `Analytics in place (${tags.slice(0, 2).join(", ")}): keep it to measure search visits`,
        recommendation: "Keep one analytics tag so you can see which searches bring visitors; load it after the page is usable.", factIds: ids("seo.analytics_tags") }));
    } else {
      // Advisory: many sites load analytics after consent from their own bundles, which raw HTML cannot show.
      findings.push(finding({ slug: "analytics_missing", kind: "advisory", severity: "info", target: "analytics_tag", action: "add", impact: "medium", confidence: "hypothesis",
        title: "No analytics tag found in the page's HTML (it may load later by script)",
        recommendation: "Check that one analytics tool and Google Search Console are set up, so you can see which searches bring visitors.", factIds: ids("seo.analytics_tags") }));
    }
  }

  // Unscored: the HTML file itself and dead Google links (claude-seo page_checks.py and gbp_deprecation_lint.py, MIT).
  {
    const meta = str("seo.charset_meta");
    const header = str("seo.charset_header");
    if (has("seo.charset_meta") && !meta && !header) {
      findings.push(finding({ slug: "charset", severity: "medium", target: "html_document", action: "add", impact: "medium",
        title: "The page does not say which character encoding it uses",
        recommendation: "Add <meta charset=\"utf-8\"> as the first tag in the head and send charset=utf-8 in the Content-Type header, so accented letters and quote marks do not turn into garbled symbols in search results.",
        factIds: ids("seo.charset_meta", "seo.charset_header") }));
    } else if (meta && header && meta !== header) {
      findings.push(finding({ slug: "charset", severity: "medium", target: "html_document", impact: "medium",
        title: "The page and the server name different character encodings",
        recommendation: "Make the page's meta charset and the server's Content-Type charset name the same encoding, normally utf-8.",
        factIds: ids("seo.charset_meta", "seo.charset_header"), evidence: [ev("seo.charset_meta") ?? "", ev("seo.charset_header") ?? ""] }));
    }
    const dupes = list("seo.duplicate_head_tags");
    if (dupes.length) {
      findings.push(finding({ slug: "duplicate_head_tags", severity: "low", target: "html_document", action: "remove", impact: "low",
        title: `The page repeats head tags (${fitNames(dupes)})`,
        recommendation: "Keep one of each and remove the copies. Two plugins writing the same tags (a theme and an SEO plugin) is the usual cause, and search engines and social apps pick one unpredictably.",
        factIds: ids("seo.duplicate_head_tags"), evidence: [ev("seo.duplicate_head_tags") ?? ""] }));
    }
    const bytes = num("seo.html_bytes");
    if (bytes > 2_000_000 || v("seo.html_truncated") === true) {
      findings.push(finding({ slug: "html_over_2mb", severity: "high", target: "html_document", impact: "high", effort: "half-day",
        title: v("seo.html_truncated") === true ? "The page's HTML is over 3 MB; Google reads only the first 2 MB" : `The page's HTML is ${(bytes / 1_000_000).toFixed(1)} MB; Google reads only the first 2 MB`,
        recommendation: "Bring the HTML under 2 MB: move images embedded as text (base64) and large inline scripts or data into separate files, so Google reads the whole page.",
        factIds: ids("seo.html_bytes", "seo.html_truncated"), learnMoreUrl: LEARN.googlebot }));
    }
    const deadGoogle = list("seo.dead_google_links");
    if (deadGoogle.length) {
      findings.push(finding({ slug: "dead_google_links", severity: "medium", target: "contact_details", impact: "medium",
        title: "The page links to Google services that shut down in 2024",
        recommendation: "Google closed business.site websites (they redirected only until June 2024) and Business Messages chat (July 2024). Point those links at this site, and offer a phone number or contact form in place of the chat.",
        factIds: ids("seo.dead_google_links"), evidence: deadGoogle.slice(0, 3) }));
    }
  }

  // Unscored: tap-to-call and the business's phone and postcode on the page, for local services only (claude-seo seo-local, MIT).
  if (input.siteType?.type === "local-services") {
    if (has("seo.tel_links") && num("seo.tel_links") === 0) {
      findings.push(finding({ slug: "tel_link_missing", severity: "low", target: "contact_details", action: "add", impact: "medium",
        title: "No tap-to-call link, so phone visitors cannot call with one tap",
        recommendation: "Make the phone number a link that starts with tel: followed by the number in international form, so a tap on a phone starts the call.",
        factIds: ids("seo.tel_links") }));
    }
    // No LocalBusiness structured data: these facts are null and nothing is raised.
    if (v("seo.schema_phone_on_page") === false) {
      findings.push(finding({ slug: "schema_phone_not_on_page", severity: "medium", target: "contact_details", impact: "medium",
        title: "The phone number in the structured data does not appear on the page",
        recommendation: `Show the same number as the structured data (${ev("seo.schema_phone_on_page")}) on the page and in its tap-to-call link, or correct the structured data; when they differ, search engines trust neither.`,
        factIds: ids("seo.schema_phone_on_page", "seo.tel_links"), evidence: [ev("seo.schema_phone_on_page") ?? ""] }));
    }
    if (v("seo.schema_postcode_on_page") === false) {
      findings.push(finding({ slug: "schema_postcode_not_on_page", severity: "low", target: "contact_details", action: "add", impact: "low",
        title: "The postcode in the structured data does not appear on the page",
        recommendation: `Show the business address with the same postcode as the structured data (${ev("seo.schema_postcode_on_page")}) on the page, for example in the footer.`,
        factIds: ids("seo.schema_postcode_on_page"), evidence: [ev("seo.schema_postcode_on_page") ?? ""] }));
    }
  }

  // Unscored: location pages (Searchability's side of the text-slop location_pages conflict).
  {
    // Only for local services: on other sites "/location" paths are usually docs or store pages (MDN's Window/location).
    const locs = num("sitemap.location_urls");
    const local = input.siteType?.type === "local-services";
    if (local && locs >= 2) {
      findings.push(finding({ slug: "location_pages", kind: "strength", severity: "info", target: "location_pages", action: "keep", impact: "medium",
        title: `The sitemap lists ${locs} location or service-area pages`,
        recommendation: "Keep location pages that say something true and specific about each place.", factIds: ids("sitemap.location_urls"), evidence: [ev("sitemap.location_urls") ?? ""] }));
    } else if (local && has("sitemap.location_urls")) {
      findings.push(finding({ slug: "location_pages_missing", severity: "low", target: "location_pages", action: "add", effort: "half-day", confidence: "likely",
        title: "No location or service-area pages found in the sitemap",
        recommendation: "Add a page for each main area you serve, with real details about the work there.", factIds: ids("sitemap.location_urls") }));
    }
  }

  // Coverage: what could not run is an audit limit, never a pass.
  {
    const gaps = [
      has("robots.fetch_error") && `robots.txt (${str("robots.fetch_error")})`,
      has("sitemap.fetch_error") && `the sitemap (${str("sitemap.fetch_error")})`,
      !has("sitemap.fetch_error") && num("sitemap.unread") > 0 && `${num("sitemap.unread")} of the sitemaps named (fetch limit or error)`,
      v("seo.links_cap_reached") === true && "part of the link sample (fetch limit reached)",
      v("seo.html_truncated") === true && "the end of the page (cut at 3 MB)",
    ].filter((x): x is string => !!x);
    if (gaps.length) {
      findings.push(finding({ slug: "coverage", kind: "advisory", severity: "info", status: "not-measured", target: "audit_coverage", action: "keep", impact: "low",
        title: `Could not check ${gaps.join(", ")}`,
        recommendation: "Re-run the audit later; these checks were left out of the score rather than counted as passes.",
        factIds: ids("robots.fetch_error", "sitemap.fetch_error", "sitemap.unread", "seo.links_cap_reached", "seo.html_truncated") }));
    }
  }

  // Lighthouse SEO as one line, unmodified, outside this score.
  {
    const lh = v("seo.lighthouse_seo_score");
    const psi = str("seo.psi_status");
    if (typeof lh === "number") {
      checks.push({ line: { check: `Google Lighthouse SEO score: ${lh}/100 (Google's, shown unmodified, not part of this score)`, result: "advisory", points: 0, factIds: ids("seo.lighthouse_seo_score") }, weight: 0 });
      const failed = list("seo.lighthouse_failed");
      if (failed.length) notes.push(`Lighthouse SEO audits not passed: ${failed.slice(0, 4).join("; ")}.`);
    } else if (has("seo.psi_status")) {
      checks.push({ line: { check: `Google Lighthouse SEO score: not measured. ${ev("seo.psi_status") ?? psi}`, result: "not-measured", points: 0, factIds: ids("seo.psi_status") }, weight: 0 });
    }
  }

  const possible = checks.reduce((s, c) => s + c.weight, 0);
  const earned = checks.reduce((s, c) => s + (c.weight ? c.line.points : 0), 0);
  const ordered = sortFindings(findings);
  const scored = possible > 0 ? finalScore((earned / possible) * 100, ordered) : null;
  notes.push(
    renderedPage
      ? "The server sent an empty app shell, so headings, image alt text, link text, word count, structured data and the link sample read the page after its JavaScript ran (as Google sees it), while the head tags (title, description, canonical, robots, share preview, language, viewport) and the empty-shell check read the HTML the server sends (as most AI crawlers and link previews see it)."
      : "Checks read the HTML the server sends; anything added later by JavaScript is not seen.",
  );
  const coverageLow = has("robots.fetch_error") || has("sitemap.fetch_error") || v("seo.links_cap_reached") === true;
  const psiDown = has("seo.psi_status") && str("seo.psi_status") !== "ok";
  return {
    room: "searchability",
    score: scored?.score ?? null,
    outOf: 100,
    scoreLabel: "Searchability readiness checklist",
    working: scored
      ? {
          method: `Each check earns the points shown; the score is points earned out of ${Math.round(possible * 10) / 10} measured, scaled to 100, rounded down and capped by the worst open issue. Checks that could not run are left out.`,
          lines: checks.map((c) => c.line),
          ...(scored.cap ? { cap: scored.cap } : {}),
        }
      : null,
    findings: ordered,
    notes,
    ...(coverageLow
      ? { degraded: { reason: "low_coverage" as const, detail: "robots.txt, the sitemap or the link sample could not be fully read." } }
      : psiDown
        ? { degraded: { reason: "psi_unavailable" as const, detail: "The Lighthouse SEO score is not available for this run; the checklist score does not depend on it." } }
        : {}),
    usedLlm: false,
  };
}

const KIND_ORDER: Record<Finding["kind"], number> = { issue: 0, "needs-input": 1, strength: 2, advisory: 3 };
function sortFindings(fs: Finding[]): Finding[] {
  return [...fs].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || severityRank(a.severity) - severityRank(b.severity));
}

// ---------------------------------------------------------------------------------------------
// Optional LLM: rank the top three and draft a title and description. Never scores.
// ---------------------------------------------------------------------------------------------

const SYSTEM = `You are the Searchability room: you judge how ready one web page is to be found in search, from facts code has already measured.
Your job: pick the three code findings that matter most for this business to be found, and draft a better page title and meta description using only words and facts from the page evidence.
Do not claim: rankings, traffic, or penalties without explicit data; PageSpeed/CrUX values without measured output; competitor facts without sources.`;

const Answer = z.object({
  top: z.array(z.string()).max(3),
  title_suggestion: z.string().nullable(),
  description_suggestion: z.string().nullable(),
});

// Numbers in a suggestion must come from the page; anything else is an invented claim.
function grounded(s: string, page: string): boolean {
  return (s.match(/\d[\d,.]*/g) ?? []).every((n) => page.includes(n)) && !/[<>{}]/.test(s);
}

export async function enrichWithLlm(result: RoomResult, facts: Fact[], siteType: SiteTypeGuess | null, llm: LlmClient): Promise<RoomResult> {
  const issues = result.findings.filter((f) => f.kind === "issue");
  if (!issues.length) return result;
  const get = (id: string) => facts.find((f) => f.id === id)?.value;
  const excerpt = String(get("seo.text_excerpt") ?? "");
  const page = [`Title: ${get("seo.title") ?? "(none)"}`, `Meta description: ${get("seo.meta_description") ?? "(none)"}`, `H1: ${(get("seo.h1_texts") as string[] | undefined)?.join(" | ") ?? "(none)"}`, `Opening text: ${excerpt}`].join("\n");
  const r = await llm.json({
    system: SYSTEM,
    task: `Findings (id | severity | title):\n${issues.map((f) => `${f.id} | ${f.severity} | ${f.title}`).join("\n")}\nSite type: ${siteType?.type ?? "unknown"}. Your order is used only between findings of the same severity.
Answer with {"top":["<finding id>", ...up to 3, most important first],"title_suggestion":"30-60 characters or null","description_suggestion":"120-160 characters or null"}.
Example: {"top":["searchability.description_missing","searchability.h1_missing"],"title_suggestion":"Family Dental Care in Leeds | Smile Studio","description_suggestion":"Gentle family dentistry in central Leeds: check-ups, hygiene and emergency appointments, with evening slots on weekdays. Book online in two minutes."}`,
    // Page text goes only in <page_evidence>, never in the <facts> block the model treats as established.
    // Text read from the rendered page can come from API responses and third-party widgets: it stays out too.
    facts: facts.filter(
      (f) => !["seo.text_excerpt", "seo.title", "seo.meta_description", "seo.h1_texts"].includes(f.id) && !(f.source === "rendered" && (typeof f.value === "string" || (typeof f.value === "object" && f.value !== null))),
    ),
    evidence: page,
    schema: Answer,
    maxTokens: 500,
  });
  if (!r.ok) return { ...result, notes: [...result.notes, `AI ranking unavailable (${r.detail}); findings are ranked by severity.`], degraded: result.degraded ?? { reason: "llm_unavailable", detail: r.detail } };
  const known = new Set(issues.map((f) => f.id));
  const top = [...new Set(r.data.top.filter((id) => known.has(id)))];
  const pageText = `${page}`;
  // A quote that ends its own sentence needs no second full stop after the closing quote mark.
  const endStop = (q: string) => (/[.!?]$/.test(q) ? "" : ".");
  const patch = (f: Finding): Finding => {
    const t = r.data.title_suggestion?.trim();
    const d = r.data.description_suggestion?.trim();
    if (t && f.target === "title_tag" && f.kind === "issue" && [...t].length >= 30 && [...t].length <= 60 && grounded(t, pageText) && !isVerbatim(t, String(get("seo.title") ?? "")))
      return { ...f, recommendation: `${f.recommendation} A starting point: "${t}"${endStop(t)}` };
    if (d && f.target === "meta_description" && f.kind === "issue" && [...d].length >= 120 && [...d].length <= 160 && grounded(d, pageText))
      return { ...f, recommendation: `${f.recommendation} A starting point: "${d}"${endStop(d)}` };
    return f;
  };
  const ranked = result.findings.map(patch).sort(byKindAndSeverity(top));
  return { ...result, findings: ranked, usedLlm: true, notes: top.length ? [...result.notes, "The top three were chosen with AI help; the score is computed in code."] : result.notes };
}

const RebuttalAnswer = z.object({ text: z.string().min(1).max(600), concedes: z.boolean() });

export async function rebutSearchability(input: RebuttalInput, llm: LlmClient): Promise<Rebuttal | null> {
  const mine = input.side === "a" ? input.conflict.a : input.conflict.b;
  const theirs = input.side === "a" ? input.conflict.b : input.conflict.a;
  const r = await llm.json({
    system: `${SYSTEM}\nNow another room disagrees with one of your recommendations. Defend it, or concede if their evidence outweighs yours for this site, in at most 60 plain words.`,
    task: `Your finding: ${mine.title}. Your recommendation: ${mine.recommendation}
Their room: ${theirs.room}. Their finding: ${theirs.title}. Their recommendation: ${theirs.recommendation}
Trade-off: ${input.conflict.tradeoff}${input.conflict.rule ? `. Standing rule: ${input.conflict.rule}` : ""}. Site type: ${input.siteType.type}.
Answer with {"text":"at most 60 words","concedes":true|false}. Example: {"text":"Keep the analytics tag: without it the owner cannot see which searches bring visitors. Load it after the page is usable so Speed loses little.","concedes":false}`,
    facts: input.facts,
    schema: RebuttalAnswer,
    maxTokens: 200,
  });
  if (!r.ok) return null;
  const words = r.data.text.trim().split(/\s+/);
  return {
    conflictId: input.conflict.id,
    room: "searchability",
    findingId: mine.findingId,
    text: words.length > 60 ? `${words.slice(0, 60).join(" ")}...` : words.join(" "),
    concedes: r.data.concedes,
  };
}

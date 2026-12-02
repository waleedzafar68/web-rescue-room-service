// Access (PLAN step 5): Google's Lighthouse accessibility category from the same PSI call is the
// headline score, shown unmodified. When PSI is unavailable, static checks of the server HTML and
// the accessibility-agents formula give a clearly labelled fallback score. The card always says
// what automation misses. The LLM only ranks and explains, and its "suggested review" notes
// never move the score.

import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import type { AxeSummary, Confidence, Fact, FactValue, Finding, PageContext, PsiAudit, Room, RoomResult, ScoreLine, Severity, Target } from "@/lib/contracts";
import { byKindAndSeverity, clipSentence, sentenceFits } from "@/lib/findings";
import { blankAlt } from "@/lib/collect/alt";
import { LIGHTHOUSE_A11Y } from "@/lib/collect/psi";
import { isVerbatim } from "@/lib/llm";
import { finalScore, severityRank } from "@/lib/score";
import { jsShellSignals } from "../content/signals";
import { blockText } from "../scout/text";
import { promptFacts, rebuttal } from "../speed";
import {
  ACCESS_SYSTEM,
  ADVICE,
  CONFIDENCE_FACTOR,
  CONFORMANCE_NOTE,
  CONTRAST_NOTE,
  COVERAGE_NOTE,
  GENERIC_LINK_TEXT,
  GROUP_TARGETS,
  LH_AUDITS,
  notTested,
  PRINCIPLE,
  SEVERITY_WEIGHT,
  THIN_HTML,
  fallbackScore,
  grade,
} from "./rules";

const LH_LABEL = "Google Lighthouse accessibility score";
const FALLBACK_LABEL = "Static accessibility checks of the page HTML (Google's test was unavailable)";
const AXE_LABEL = "Automated accessibility checks in this audit's own browser, weighted as Google Lighthouse weights them";
const AXE_NOTE =
  "This page is drawn by its scripts, so the automated checks ran in this audit's own browser after the page's content appeared, not in Google's test, which can end while such a page still shows its loading screen.";
const MAX_LIST = 25;
// Under this many words of body text, with a sign the page builds itself with scripts (Content's
// js_shell signals), the server HTML is an empty shell, so checks that rest on something being
// absent say nothing. Relevance uses 30 words too.
const THIN_WORDS = 30;

const snake = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const round1 = (n: number) => Math.round(n * 10) / 10;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

type El = Parameters<CheerioAPI>[0];

// The element's opening tag exactly as it appears in the page source.
function tagOf(html: string, el: El): string {
  const loc = (el as { sourceCodeLocation?: { startTag?: { startOffset: number; endOffset: number } } | null }).sourceCodeLocation?.startTag;
  return loc ? clip(html.slice(loc.startOffset, loc.endOffset), 300) : ""; // implied tags have no source
}

function hasNamedAttr($: CheerioAPI, el: El): boolean {
  return ["aria-label", "aria-labelledby", "title"].some((a) => ($(el).attr(a) ?? "").trim());
}

function hasName($: CheerioAPI, el: El): boolean {
  const $el = $(el);
  return (
    hasNamedAttr($, el) ||
    !!norm($el.text()) ||
    $el.find("img[alt]").toArray().some((i) => !!($(i).attr("alt") ?? "").trim()) ||
    $el.find("[aria-label]").toArray().some((i) => !!($(i).attr("aria-label") ?? "").trim()) ||
    !!norm($el.find("svg title").text())
  );
}

const TOGGLE_VERB = /^(toggle|show|hide|expand|collapse|open|close)\b/i;
// Words that make an image link's alt text a call to act (an advert line), not a long product name.
const SENTENCE_VERB = /\b(sign up|subscribe|register|join|book|buy|order|get|find out|learn|discover|download|apply|call|click|try|visit|claim|donate|now)\b/i;
// A line spoken to the reader. Not "us", which also matches "US".
const ADDRESSES_READER = /\b(you|your|yours|our|we)\b/i;
// A sentence, not a long name: eight words or more with end punctuation, a call to act or words to the reader.
const isSentence = (alt: string) => alt.split(/\s+/).filter(Boolean).length >= 8 && (/[.!?]$/.test(alt) || SENTENCE_VERB.test(alt) || ADDRESSES_READER.test(alt));
// A script's show/hide hook on a button whose state is added after load (data-menu-toggle, data-collapse-target).
const TOGGLE_ATTR = /(^|-)(toggle|collapse|accordion|expand|disclosure)(-|$)/i;
// A toggle attribute that opens a modal, tooltip or side panel is not a show/hide button.
const OVERLAY_ATTR = /modal|tooltip|popover|offcanvas|drawer/i;

// The longest run of leading words that four or more show/hide button names share, leaving at
// least one word that differs. Names of four or more words, grouped by their first three.
export function sharedOpening(names: string[]): { words: string; count: number } | null {
  const groups = new Map<string, string[][]>();
  for (const name of names) {
    const w = name.split(" ");
    if (w.length < 4 || !TOGGLE_VERB.test(name)) continue;
    const key = w.slice(0, 3).join(" ").toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), w]);
  }
  const best = [...groups.values()].sort((a, b) => b.length - a.length)[0];
  if (!best || best.length < 4) return null;
  const max = Math.min(...best.map((w) => w.length)) - 1;
  let k = 3;
  while (k < max && best.every((w) => w[k].toLowerCase() === best[0][k].toLowerCase())) k++;
  return { words: best[0].slice(0, k).join(" "), count: best.length };
}

// The plan's static rule list, read from server HTML (no JavaScript ran). `at` resolves relative
// link addresses; without it they resolve against a placeholder base.
export function htmlFacts(html: string, at?: { url: string; finalUrl: string }): Fact[] {
  const $ = load(html, { sourceCodeLocationInfo: true });
  // Hidden from assistive tech when the element or any ancestor is aria-hidden (as axe-core treats
  // it), e.g. a newsletter form's honeypot field.
  const visible = (el: El) => $(el).closest('[aria-hidden="true"]').length === 0;
  const facts: Fact[] = [];
  const push = (id: string, value: FactValue, label: string, evidence?: string) =>
    facts.push({ id: `a11y.${id}`, value, source: "html", label, ...(evidence ? { evidence: clip(evidence, 300) } : {}) });

  push("h1_count", $("h1").length, "H1 headings on the page");
  const lang = ($("html").attr("lang") ?? "").trim();
  push("html_lang", lang || null, "Page language declared on the html tag", $("html")[0] ? tagOf(html, $("html")[0]) : undefined);

  const vp = $('meta[name="viewport" i]').first();
  const vpContent = vp.length ? (vp.attr("content") ?? "") : null;
  push("viewport", vpContent, "Viewport meta tag", vp[0] ? tagOf(html, vp[0]) : undefined);
  const maxScale = vpContent ? Number(/maximum-scale\s*=\s*([\d.]+)/i.exec(vpContent)?.[1] ?? "NaN") : NaN;
  push("viewport_blocks_zoom", !!vpContent && (/user-scalable\s*=\s*(no|0)\b/i.test(vpContent) || maxScale < 5), "Viewport stops zooming");

  const imgs = $("img").toArray().filter((el) => visible(el) && !/^(presentation|none)$/i.test($(el).attr("role") ?? ""));
  const noAlt = imgs.filter((el) => $(el).attr("alt") === undefined);
  push("img_count", imgs.length, "Images in the server HTML");
  push("img_missing_alt", noAlt.length, "Images with no alt attribute", noAlt[0] ? tagOf(html, noAlt[0]) : undefined);
  push(
    "img_missing_alt_srcs",
    noAlt.slice(0, MAX_LIST).map((el) => clip($(el).attr("src") ?? $(el).attr("data-src") ?? "(no src)", 120)),
    `Images with no alt attribute (first ${MAX_LIST})`,
  );
  const alts = [...new Set(imgs.map((el) => norm($(el).attr("alt") ?? "")).filter(Boolean))].slice(0, 20).map((a) => clip(a, 120));
  push("alt_text_sample", alts, "Alt texts on the page (first 20)");
  const blank = blankAlt($, imgs);
  push("img_described", blank.described, "Images with a description (non-empty alt)");
  push("img_empty_alt", blank.blank.length, "Images marked as decoration (alt=\"\")", blank.blank[0] ? tagOf(html, blank.blank[0]) : undefined);
  push("img_empty_alt_in_links", blank.inLinks, "Images marked as decoration inside links");
  push("img_all_empty_alt", blank.allBlank, "Every image is marked as decoration and none has a description");

  const labelFor = new Set($("label[for]").toArray().map((l) => $(l).attr("for")));
  const fields = $("input, select, textarea")
    .toArray()
    .filter((el) => visible(el) && !/^(hidden|submit|button|reset|image)$/i.test($(el).attr("type") ?? ""));
  const unlabelled = fields.filter((el) => !hasNamedAttr($, el) && !labelFor.has($(el).attr("id")) && !$(el).closest("label").length);
  push("form_field_count", fields.length, "Form fields");
  push("unlabelled_fields", unlabelled.length, "Form fields with no label", unlabelled[0] ? tagOf(html, unlabelled[0]) : undefined);

  push("has_main", $("main, [role=main]").length > 0, "Page has a main landmark");

  const links = $("a[href]").toArray().filter(visible);
  const linkTexts = links.map((el) => norm($(el).text()));
  const generic = [
    ...new Set(
      links
        .filter((el, i) => !hasNamedAttr($, el) && GENERIC_LINK_TEXT.test(linkTexts[i].replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")))
        .map((el) => norm($(el).text())),
    ),
  ];
  push("generic_link_texts", generic.slice(0, 10), "Links whose text does not say where they go");
  // Block-aware, so two lines of one link read with a space between them, as the browser shows them.
  const sampleTexts = links.map((el) => norm(blockText(el, true)));
  push("link_text_sample", [...new Set(sampleTexts.filter((t) => t && t.length <= 80))].slice(0, 30), "Link texts on the page (first 30)");

  push("link_count", links.length, "Links on the page");

  const controls = [...links, ...$("button, [role=button]").toArray().filter(visible)];
  const nameless = controls.filter((el) => !hasName($, el));
  push("nameless_controls", nameless.length, "Buttons and links with no accessible name", nameless[0] ? tagOf(html, nameless[0]) : undefined);

  // Image links: when the image is the whole link, its alt text is the link's name. Left out when
  // another link shows the same words (a card's picture and its title): that alt is a name, not a line.
  const textCount = new Map<string, number>();
  for (const t of linkTexts) if (t) textCount.set(t.toLowerCase(), (textCount.get(t.toLowerCase()) ?? 0) + 1);
  const imageLinks = links.flatMap((el) => {
    const pics = $(el).find("img").toArray().filter(visible);
    const alt = pics.length === 1 ? norm($(pics[0]).attr("alt") ?? "") : "";
    const own = norm($(el).text());
    const named = ["aria-label", "aria-labelledby"].some((a) => ($(el).attr(a) ?? "").trim()); // the aria name wins over the alt
    const shown = (textCount.get(alt.toLowerCase()) ?? 0) - (own ? 1 : 0) > 0;
    return alt && !named && !shown && (!own || own.toLowerCase() === alt.toLowerCase()) ? [{ alt, entry: `${clip(alt, 120)} -> ${clip(($(el).attr("href") ?? "").trim(), 100)}` }] : [];
  });
  push("image_links", [...new Set(imageLinks.map((x) => x.entry))].slice(0, 10), "Image links: alt text and where the link goes (first 10)");
  // Tested on the whole alt: the clip's "..." would read as end punctuation.
  const sentences = [...new Set(imageLinks.filter((x) => isSentence(x.alt)).map((x) => x.entry))].sort((a, b) => b.length - a.length);
  push("image_link_sentence_count", sentences.length, "Image links whose alt text reads out a sentence");
  push("image_link_sentences", sentences.slice(0, 5), "Image links whose alt text reads out a sentence (first 5, longest first)");

  // Button names, as a screen reader would announce them.
  const buttons = $("button, [role=button], input[type=button i], input[type=submit i]").toArray().filter(visible);
  const buttonName = (el: El) => norm($(el).attr("aria-label") ?? "") || norm($(el).text()) || norm($(el).attr("value") ?? "");
  const names = [...new Set(buttons.map(buttonName).filter(Boolean))];
  push("button_name_sample", names.slice(0, 30).map((t) => clip(t, 120)), "Button names on the page (first 30)");
  // Only buttons that show or hide something: aria-expanded or aria-controls, a name that starts
  // "toggle", or a script's toggle attribute (the state is added after load). Their state says so.
  const showHide = (el: El) =>
    $(el).is("[aria-expanded], [aria-controls]") ||
    /^toggle\b/i.test(buttonName(el)) ||
    Object.entries((el as { attribs?: Record<string, string> }).attribs ?? {}).some(
      ([a, v]) => TOGGLE_ATTR.test(a) && !OVERLAY_ATTR.test(a) && (!/^data-(bs-)?toggle$/i.test(a) || /^(collapse|dropdown)$/i.test(v.trim())),
    );
  const toggleNames = [...new Set(buttons.filter(showHide).map(buttonName).filter(Boolean))];
  const opening = sharedOpening(toggleNames);
  push("button_shared_opening", opening?.words ?? null, "Words that several show/hide buttons all start with");
  push("button_shared_opening_count", opening?.count ?? 0, "Show/hide buttons that start with the same words");

  // Tabs built as links: a tab-script data attribute on two or more links in one container, each
  // opening part of this page (an in-page or empty address, or a panel the attribute names). A strip
  // of links to separate pages that marks the current one (aria-current) is navigation, not tabs.
  const tabAttr = (el: El) => Object.entries((el as { attribs?: Record<string, string> }).attribs ?? {}).filter(([a]) => /^data-tabs?(-|$)/i.test(a));
  const toggled = (el: El) => /^(tab|pill)$/i.test($(el).attr("data-toggle") ?? "");
  const inPage = (el: El) => /^(#|javascript:|$)/i.test(($(el).attr("href") ?? "").trim());
  const panelNamed = (el: El) => tabAttr(el).some(([, v]) => { const id = v.trim().replace(/^#/, ""); return !!id && /^[\w-]+$/.test(id) && $(`[id="${id}"]`).length > 0; });
  const tabby = links.filter((el) => toggled(el) || (tabAttr(el).length > 0 && (inPage(el) || panelNamed(el))));
  const strips = new Map<unknown, El[]>();
  for (const el of tabby) {
    const box = $(el).parent().closest("ul, ol, nav, div, section")[0]; // from the parent: the link's own class must not make it its own group
    strips.set(box, [...(strips.get(box) ?? []), el]);
  }
  const tabLinks = [...strips.values()].filter((s) => s.length >= 2 && !s.some((el) => $(el).is("[aria-current]:not([aria-current='false' i])"))).flat();
  push("tab_links", tabLinks.length, "Links coded as tabs (tab-script attributes, two or more together)", tabLinks[0] ? tagOf(html, tabLinks[0]) : undefined);
  push("tab_link_texts", [...new Set(tabLinks.map((el) => norm($(el).text())).filter(Boolean))].slice(0, 10).map((t) => clip(t, 80)), "Texts of the links coded as tabs (first 10)");
  push("tab_roles", $("[role=tab], [role=tablist], [role=tabpanel], [aria-selected]").length, "Elements with tab roles or aria-selected");

  // One link label, more than one address: host without www plus path, query and fragment ignored.
  const base = at?.finalUrl ?? "https://page.invalid/";
  const siteHost = new URL(base).hostname.toLowerCase().replace(/^www\./, "");
  const address = (href: string) => {
    if (/^(#|javascript:|mailto:|tel:)/i.test(href)) return null;
    try {
      const u = new URL(href, base);
      if (!/^https?:$/.test(u.protocol)) return null;
      const host = u.hostname.toLowerCase().replace(/^www\./, "");
      const path = u.pathname.replace(/\/+$/, "");
      return { key: `${host}${path}`, shown: host === siteHost ? path || "/" : `${host}${path}` };
    } catch {
      return null;
    }
  };
  const tabSet = new Set(tabby); // every tab-script link, a lone one too
  const sameLabel = new Map<string, { label: string; keys: string[]; shown: string[] }>();
  links.forEach((el, i) => {
    if (tabSet.has(el)) return;
    const label = (norm($(el).attr("aria-label") ?? "") || sampleTexts[i]).replace(/[‘’]/g, "'");
    const bare = label.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
    if (label.split(" ").length < 2 || (label.match(/\p{L}/gu) ?? []).length < 3 || GENERIC_LINK_TEXT.test(bare)) return;
    const to = address(($(el).attr("href") ?? "").trim());
    if (!to) return;
    const g = sameLabel.get(label.toLowerCase()) ?? { label, keys: [], shown: [] };
    if (!g.keys.includes(to.key)) {
      g.keys.push(to.key);
      g.shown.push(to.shown);
    }
    sameLabel.set(label.toLowerCase(), g);
  });
  const twoPlaces = [...sameLabel.values()].filter((g) => g.keys.length > 1).sort((a, b) => b.keys.length - a.keys.length);
  push("same_text_link_count", twoPlaces.length, "Link labels that lead to more than one address");
  push("same_text_links", twoPlaces.slice(0, 10).map((g) => clip(`${clip(g.label, 80)} -> ${g.shown.join(" | ")}`, 300)), "Link labels that lead to more than one address (first 10, most addresses first)");
  push("live_regions", $('[aria-live]:not([aria-live="off" i]), [role=status], [role=alert], [role=log], output').length, "Live regions that announce changes");

  // Widgets whose behaviour a scan of the HTML cannot test.
  // A menu button (aria-haspopup) is counted once, as a drop-down menu.
  const toggles = new Set([...$("[aria-expanded]").toArray(), ...buttons.filter((el) => TOGGLE_VERB.test(buttonName(el)))].filter((el) => visible(el) && !$(el).is('[aria-haspopup]:not([aria-haspopup="false" i])')));
  // Carousel roots by whole class name, so "carousel-item" or "no-carousel" is not a second carousel.
  const carousel = (el: El) => /^carousel$/i.test($(el).attr("aria-roledescription") ?? "") || ($(el).attr("class") ?? "").split(/\s+/).some((c) => /^(carousel|owl-carousel|swiper|swiper-container|slick-slider|splide)$/i.test(c));
  const carousels = $("[aria-roledescription], [class]").toArray().filter((el) => carousel(el) && visible(el) && !$(el).parents().toArray().some(carousel)).length;
  const widgets: [number, string, string][] = [
    [toggles.size, "show/hide button", "show/hide buttons"],
    [tabLinks.length || $("[role=tab]").length, "tab link", "tab links"],
    [carousels, "carousel", "carousels"],
    [$("dialog, [role=dialog], [role=alertdialog]").length, "pop-up dialog", "pop-up dialogs"],
    [$('[aria-haspopup]:not([aria-haspopup="false" i])').toArray().filter(visible).length, "drop-down menu", "drop-down menus"],
  ];
  push("widgets", widgets.filter(([k]) => k > 0).map(([k, one, many]) => plural(k, one, many)), "Interactive widgets in the server HTML");

  const auto = $("video[autoplay], audio[autoplay]").toArray().filter((el) => $(el).attr("controls") === undefined);
  const unmuted = auto.filter((el) => $(el).attr("muted") === undefined);
  push("autoplay_unmuted", unmuted.length, "Media that autoplays with sound and no controls", unmuted[0] ? tagOf(html, unmuted[0]) : undefined);
  push("autoplay_muted", auto.length - unmuted.length, "Muted media that autoplays with no controls");

  const refresh = $("meta[http-equiv]").filter((_, el) => /^refresh$/i.test($(el).attr("http-equiv") ?? "")).first();
  push("meta_refresh", refresh.length ? (refresh.attr("content") ?? "") : null, "Timed page refresh or redirect", refresh[0] ? tagOf(html, refresh[0]) : undefined);

  const posTab = $("[tabindex]").toArray().filter((el) => Number($(el).attr("tabindex")) > 0);
  push("positive_tabindex", posTab.length, "Elements with a positive tabindex", posTab[0] ? tagOf(html, posTab[0]) : undefined);
  const clicky = $("div[onclick], span[onclick]").toArray().filter((el) => !$(el).attr("role") && $(el).attr("tabindex") === undefined);
  push("click_handler_elements", clicky.length, "div or span elements with click handlers and no role", clicky[0] ? tagOf(html, clicky[0]) : undefined);
  const shellSignals = jsShellSignals(html, $);
  $("script, style, noscript, template").remove(); // last: the checks above read the full document
  const words = norm($("body").text()).split(" ").filter(Boolean).length;
  push("html_text_words", words, "Words of text in the server HTML");
  push("js_shell", words < THIN_WORDS && shellSignals.length > 0, "Server HTML is an empty shell that scripts fill in", shellSignals.join(", ") || undefined);
  return facts;
}

function lhFacts(cat: { score: number | null; auditRefs: { id: string; weight: number; group?: string }[] }, audits: Record<string, PsiAudit>): Fact[] {
  const facts: Fact[] = [{ id: "a11y.lighthouse_score", value: cat.score, source: "psi", label: LH_LABEL }];
  let total = 0;
  let passedWeight = 0;
  let passed = 0;
  for (const ref of cat.auditRefs) {
    const a = audits[ref.id];
    if (!a || a.score === null || /notApplicable|manual|informative|error/.test(a.scoreDisplayMode)) continue;
    total += ref.weight;
    if (a.score >= 1) {
      passed++;
      passedWeight += ref.weight;
      continue;
    }
    const node = a.items?.[0];
    const ev = node ? Object.entries(node).find(([k, v]) => /snippet$/.test(k) && typeof v === "string")?.[1] : undefined;
    facts.push({
      id: `a11y.lh_${snake(ref.id)}`,
      value: { audit: ref.id, group: ref.group ?? null, weight: ref.weight, nodes: a.items?.length ?? 0 },
      source: "psi",
      label: a.title,
      ...(typeof ev === "string" ? { evidence: clip(ev, 300) } : {}),
    });
  }
  facts.push(
    { id: "a11y.lh_checks_passed", value: passed, source: "psi", label: "Lighthouse accessibility checks passed" },
    { id: "a11y.lh_weight", value: { total, passed: passedWeight }, source: "psi", label: "Lighthouse check weights (all, passed)" },
    {
      id: "a11y.lh_not_applicable",
      value: cat.auditRefs.filter((r) => audits[r.id]?.scoreDisplayMode === "notApplicable").map((r) => r.id),
      source: "psi",
      label: "Lighthouse accessibility checks that found nothing to test on the page",
    },
  );
  return facts;
}

// axe-core's checks of the rendered page (the engine inside Lighthouse, same rule ids), in the shapes
// lhFacts gives, for Lighthouse's own checks only, scored the Lighthouse way: the passed share of check
// weight. Weight and group come from Google's result, or from LIGHTHOUSE_A11Y where Google's test found
// nothing to check and reported weight 0. A check axe could not decide counts as passed, as Lighthouse
// scores it (it fails only on a violation); a rule that threw never reaches here.
function axeFacts(axe: AxeSummary, cat: { auditRefs: { id: string; weight: number; group?: string }[] } | undefined): Fact[] {
  const failed = new Map(axe.violations.map((v) => [v.id, v]));
  const ran = new Set([...failed.keys(), ...axe.passes, ...axe.incomplete]);
  const refs = new Map((cat?.auditRefs ?? []).map((r) => [r.id, r]));
  const facts: Fact[] = [];
  let total = 0;
  let passedWeight = 0;
  let passed = 0;
  for (const id of new Set([...refs.keys(), ...Object.keys(LIGHTHOUSE_A11Y)])) {
    if (!ran.has(id)) continue;
    const weight = refs.get(id)?.weight || (LIGHTHOUSE_A11Y[id]?.[0] ?? 0);
    total += weight;
    const v = failed.get(id);
    if (!v) {
      passed++;
      passedWeight += weight;
      continue;
    }
    facts.push({
      id: `a11y.axe_${snake(id)}`,
      value: { audit: id, group: refs.get(id)?.group ?? LIGHTHOUSE_A11Y[id]?.[1] ?? null, weight, nodes: v.nodes },
      source: "rendered",
      label: v.help,
      ...(v.snippets[0] ? { evidence: clip(v.snippets[0], 300) } : {}),
    });
  }
  facts.push(
    { id: "a11y.axe_score", value: total ? Math.round((passedWeight / total) * 100) : null, source: "derived", label: "Accessibility score from the automated checks in this audit's browser" },
    { id: "a11y.axe_checks_passed", value: passed, source: "derived", label: "Automated accessibility checks passed in this audit's browser" },
    { id: "a11y.axe_weight", value: { total, passed: passedWeight }, source: "derived", label: "Lighthouse's weights of the automated checks that ran (all, passed)" },
    { id: "a11y.axe_needs_review", value: axe.incomplete.slice(0, MAX_LIST), source: "rendered", label: "Automated checks that could not decide and need a person to look" },
  );
  return facts;
}

interface Fail {
  severity: Severity;
  confidence: Confidence;
  title: string;
  evidence?: string[];
  recommendation?: string; // replaces the target's ADVICE wording
  advisory?: boolean; // this failure is shown as an advisory, never scored
}
interface StaticCheck {
  target: Target;
  slug?: string; // finding id access.<slug>, kept apart from the target's own finding
  check: string;
  factIds: string[];
  inLighthouse: boolean; // Lighthouse runs the same check, so its result wins when PSI worked
  advisory?: boolean; // shown, never scored (the plan's keyboard smells)
  absence?: boolean; // fails on something missing: skipped when the server HTML is an empty shell
  extra?: true; // added after the plan's list: a pass is not counted or listed, so scores of pages it passes are unchanged
  run(F: Record<string, Fact>): Fail | null;
}

const n = (F: Record<string, Fact>, id: string) => (typeof F[id]?.value === "number" ? (F[id].value as number) : 0);
const strs = (F: Record<string, Fact>, id: string) => (Array.isArray(F[id]?.value) ? (F[id].value as string[]) : []);
const ev = (F: Record<string, Fact>, id: string) => (F[id]?.evidence ? [clip(F[id].evidence!, 200)] : undefined);
const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

export const STATIC_CHECKS: StaticCheck[] = [
  {
    target: "image_alt",
    check: "Every image has an alt attribute",
    factIds: ["a11y.img_missing_alt", "a11y.img_missing_alt_srcs"],
    inLighthouse: true,
    run: (F) => {
      const k = n(F, "a11y.img_missing_alt");
      return k ? { severity: "critical", confidence: "confirmed", title: `${plural(k, "image has", "images have")} no alt text for screen readers`, evidence: ev(F, "a11y.img_missing_alt") } : null;
    },
  },
  {
    target: "form_labels",
    check: "Every form field has a label",
    factIds: ["a11y.unlabelled_fields"],
    inLighthouse: true,
    run: (F) => {
      const k = n(F, "a11y.unlabelled_fields");
      return k ? { severity: "critical", confidence: "likely", title: `${plural(k, "form field has", "form fields have")} no label a screen reader can announce`, evidence: ev(F, "a11y.unlabelled_fields") } : null;
    },
  },
  {
    target: "button_names",
    check: "Buttons and links have a name",
    factIds: ["a11y.nameless_controls"],
    inLighthouse: true,
    run: (F) => {
      const k = n(F, "a11y.nameless_controls");
      return k ? { severity: "high", confidence: "likely", title: `${plural(k, "button or link has", "buttons or links have")} no name a screen reader can announce`, evidence: ev(F, "a11y.nameless_controls") } : null;
    },
  },
  {
    target: "html_lang",
    check: "The page declares its language",
    factIds: ["a11y.html_lang"],
    inLighthouse: true,
    run: (F) => (F["a11y.html_lang"] && !F["a11y.html_lang"].value ? { severity: "high", confidence: "confirmed", title: ADVICE.html_lang!.title } : null),
  },
  {
    target: "viewport",
    check: "The viewport tag is present and allows zoom",
    factIds: ["a11y.viewport", "a11y.viewport_blocks_zoom"],
    inLighthouse: true,
    run: (F) =>
      F["a11y.viewport"] && F["a11y.viewport"].value === null
        ? { severity: "high", confidence: "confirmed", title: "The page has no viewport tag, so phones show it zoomed out" }
        : F["a11y.viewport_blocks_zoom"]?.value === true
          ? { severity: "high", confidence: "confirmed", title: "The page stops visitors zooming in on phones", evidence: ev(F, "a11y.viewport") }
          : null,
  },
  {
    target: "headings",
    check: "Exactly one H1 heading",
    factIds: ["a11y.h1_count"],
    inLighthouse: false,
    absence: true,
    run: (F) => {
      if (!F["a11y.h1_count"]) return null;
      const k = n(F, "a11y.h1_count");
      if (k === 0) return { severity: "high", confidence: "confirmed", title: "The page has no H1 main heading" };
      return k > 1 ? { severity: "low", confidence: "confirmed", title: `The page has ${k} H1 headings instead of one` } : null;
    },
  },
  {
    target: "landmarks",
    check: "A main landmark exists",
    factIds: ["a11y.has_main"],
    inLighthouse: true,
    absence: true,
    run: (F) => (F["a11y.has_main"]?.value === false ? { severity: "medium", confidence: "confirmed", title: ADVICE.landmarks!.title } : null),
  },
  {
    target: "link_text",
    check: "Link text says where the link goes",
    factIds: ["a11y.generic_link_texts"],
    inLighthouse: false,
    run: (F) => {
      const t = Array.isArray(F["a11y.generic_link_texts"]?.value) ? (F["a11y.generic_link_texts"].value as string[]) : [];
      return t.length ? { severity: "high", confidence: "likely", title: ADVICE.link_text!.title, evidence: t.slice(0, 3).map((x) => clip(x, 200)) } : null;
    },
  },
  {
    target: "media_autoplay",
    check: "No media autoplays without controls",
    factIds: ["a11y.autoplay_unmuted", "a11y.autoplay_muted"],
    inLighthouse: false,
    run: (F) =>
      n(F, "a11y.autoplay_unmuted")
        ? { severity: "high", confidence: "confirmed", title: "Video or audio plays with sound by itself, with no controls", evidence: ev(F, "a11y.autoplay_unmuted") }
        : n(F, "a11y.autoplay_muted")
          ? { severity: "low", confidence: "likely", title: "A muted video plays by itself with no pause control" }
          : null,
  },
  {
    target: "meta_refresh",
    check: "No timed refresh or redirect",
    factIds: ["a11y.meta_refresh"],
    inLighthouse: true,
    run: (F) =>
      F["a11y.meta_refresh"] && F["a11y.meta_refresh"].value !== null
        ? { severity: "high", confidence: "confirmed", title: ADVICE.meta_refresh!.title, evidence: ev(F, "a11y.meta_refresh") }
        : null,
  },
  {
    target: "keyboard_access",
    check: "Keyboard smells: positive tabindex, clickable div or span",
    factIds: ["a11y.positive_tabindex", "a11y.click_handler_elements"],
    inLighthouse: false,
    advisory: true,
    run: (F) =>
      n(F, "a11y.positive_tabindex") || n(F, "a11y.click_handler_elements")
        ? {
            severity: "low",
            confidence: "hypothesis",
            title: "Some controls may not work with a keyboard: worth a manual check",
            evidence: ev(F, "a11y.positive_tabindex") ?? ev(F, "a11y.click_handler_elements"),
          }
        : null,
  },
  {
    target: "image_alt",
    check: "Images that show something have a description",
    factIds: ["a11y.img_count", "a11y.img_described", "a11y.img_empty_alt", "a11y.img_empty_alt_in_links", "a11y.img_all_empty_alt"],
    inLighthouse: false,
    extra: true,
    run: (F) => {
      if (F["a11y.img_all_empty_alt"]?.value !== true) return null;
      const count = n(F, "a11y.img_count");
      const blank = n(F, "a11y.img_empty_alt");
      const inLinks = n(F, "a11y.img_empty_alt_in_links");
      return {
        severity: "medium",
        confidence: "likely",
        title: `None of the ${count} images has a description: ${blank === count ? "every one is" : `${blank} are`} marked as decoration`,
        recommendation: `An empty alt (alt="") tells screen readers and search engines to skip an image. That is right for decoration, but unlikely to be right for all ${blank}${inLinks ? `, and ${inLinks} of them are inside links` : ""}. Give each image that shows something a visitor needs (a product, a screenshot, a person, a chart) a short description, and keep alt="" only for decoration.`,
        evidence: ev(F, "a11y.img_empty_alt"),
      };
    },
  },
  {
    target: "button_names",
    slug: "wordy_button_names",
    check: "Show/hide buttons lead with the words that differ",
    factIds: ["a11y.button_shared_opening", "a11y.button_shared_opening_count", "a11y.button_name_sample"],
    inLighthouse: false,
    extra: true,
    run: (F) => {
      const k = n(F, "a11y.button_shared_opening_count");
      const opening = F["a11y.button_shared_opening"]?.value;
      if (k < 4 || typeof opening !== "string") return null;
      // The page's own words stay in the evidence: title and advice reach the model's task text.
      const words = opening.split(" ").length;
      return {
        severity: "low",
        confidence: "likely",
        title: `${k} show/hide buttons all start with the same ${words} words, so the useful words come last`,
        recommendation: `Put the words that differ first and drop the repeated opening. A show/hide button should announce its open or closed state (aria-expanded); that state already says it shows or hides something. A screen-reader user moving from button to button then hears the topic at once, not the same ${words} words ${k} times.`,
        evidence: strs(F, "a11y.button_name_sample").filter((t) => t.toLowerCase().startsWith(opening.toLowerCase())).slice(0, 3),
      };
    },
  },
  {
    target: "aria_usage",
    slug: "tabs_as_links",
    check: "Tabs are announced as tabs",
    factIds: ["a11y.tab_links", "a11y.tab_roles", "a11y.live_regions", "a11y.lh_not_applicable"],
    inLighthouse: false,
    extra: true,
    run: (F) => {
      const k = n(F, "a11y.tab_links");
      if (k < 2 || n(F, "a11y.tab_roles") !== 0) return null;
      // Google's browser found no element whose role needs a parent or children (as role="tab" and
      // role="tablist" do), so no script added tab roles after the HTML arrived.
      const na = strs(F, "a11y.lh_not_applicable");
      const rendered = na.includes("aria-required-parent") && na.includes("aria-required-children");
      const evidence = [...(ev(F, "a11y.tab_links") ?? []), ...strs(F, "a11y.tab_link_texts").slice(0, 2)];
      if (!rendered)
        return {
          severity: "low",
          confidence: "hypothesis",
          advisory: true,
          title: `${k} tabs look like plain links in the page code: check a screen reader calls them tabs`,
          recommendation: `The HTML the server sends has no tab roles on these links. A script may add them when the page loads, which this check could not confirm. Open the page with a screen reader and move to the tabs: it should say "tab, 1 of ${k}, selected". If it says "link", ask your developer to add tab roles or turn each tab into a normal link.`,
          evidence,
        };
      return {
        severity: "medium",
        confidence: "likely",
        title: `${k} tabs are built as plain links, so screen readers do not announce them as tabs`,
        recommendation: `Today a screen reader hears ${k} ordinary links: it is not told they are tabs or which one is open${n(F, "a11y.live_regions") === 0 ? ", and nothing on the page announces that the content below changed" : ""}. Mark them up as tabs (role="tablist" on the list, role="tab" with aria-selected on each tab, role="tabpanel" on each panel, arrow keys to move between tabs), or make each one a normal link to its own page.`,
        evidence,
      };
    },
  },
  {
    target: "link_text",
    slug: "image_link_names",
    check: "Image links have short names",
    factIds: ["a11y.image_link_sentence_count", "a11y.image_link_sentences"],
    inLighthouse: false,
    extra: true,
    run: (F) => {
      const wordy = strs(F, "a11y.image_link_sentences");
      const k = n(F, "a11y.image_link_sentence_count");
      return k
        ? {
            severity: "low",
            confidence: "likely",
            title: `${k} image link${k === 1 ? " reads" : "s read"} out a whole sentence instead of a short name`,
            recommendation:
              'When an image is the whole link, a screen reader reads its alt text as the link\'s name. Start with the name of the page or service the link opens and keep it short, such as "[service name]: sign up", instead of repeating the wording on the picture.',
            evidence: wordy.slice(0, 3).map((x) => clip(x, 200)),
          }
        : null;
    },
  },
  {
    target: "link_text",
    slug: "link_text_two_places",
    check: "The same link words lead to one place",
    factIds: ["a11y.same_text_link_count", "a11y.same_text_links"],
    inLighthouse: false,
    advisory: true,
    extra: true,
    run: (F) => {
      if (F["a11y.lh_identical_links_same_purpose"] || F["a11y.axe_identical_links_same_purpose"]) return null; // the browser check of this failed: its finding stands
      const k = n(F, "a11y.same_text_link_count");
      return k
        ? {
            severity: "low",
            confidence: "likely",
            title: `${k} link label${k === 1 ? " leads" : "s each lead"} to more than one address`,
            recommendation:
              "Links that read the same should open the same page: a visitor using a screen reader's list of links cannot tell them apart. This scan cannot tell whether these addresses are one page under two addresses or different pages, so check each. If the pages differ, give each link words that name its own page. If it is one page, link to one address everywhere.",
            evidence: strs(F, "a11y.same_text_links").slice(0, 3).map((x) => clip(x, 200)),
          }
        : null;
    },
  },
];

type Draft = Omit<Finding, "id" | "room">;

function draft(target: Target, fail: Fail, factIds: string[], over: Partial<Draft> = {}): Draft {
  const adv = ADVICE[target] ?? ADVICE.aria_usage!;
  return {
    kind: "issue",
    title: fail.title,
    severity: fail.severity,
    status: "measured",
    confidence: fail.confidence,
    factIds,
    target,
    action: "change",
    effort: adv.effort,
    // Impact follows the severity, so a low finding never outranks a medium one on impact alone.
    impact: fail.severity === "critical" || fail.severity === "high" ? "high" : fail.severity === "medium" ? "medium" : "low",
    recommendation: fail.recommendation ?? adv.recommendation,
    ...(fail.evidence?.length ? { evidence: fail.evidence } : {}),
    ...(adv.learnMoreUrl ? { learnMoreUrl: adv.learnMoreUrl } : {}),
    ...over,
  };
}

// Code-only findings, score and working. Exported for tests.
export function analyse(facts: Fact[]) {
  const F = Object.fromEntries(facts.map((f) => [f.id, f]));
  const psiOk = F["a11y.psi_status"]?.value === "ok";
  // axe-core checked the rendered page of an empty app shell: its checks stand in for Lighthouse's.
  const axe = !!F["a11y.axe_weight"];
  const auto = psiOk || axe; // a browser ran the automated checks, so they win over the same static ones
  const lists = axe ? "the automated checks list" : "Google's test lists";
  // Keyed on the finding's slug (its target unless a check names its own).
  const byTarget = new Map<string, Draft>();
  const googleTitled = new Set<Draft>(); // drafts named by Google's own audit title
  const add = (d: Draft, key: string = d.target, ownTitle = false) => {
    if (ownTitle) googleTitled.add(d);
    const prev = byTarget.get(key);
    if (!prev) return void byTarget.set(key, d);
    prev.factIds = [...new Set([...prev.factIds, ...d.factIds])];
    prev.evidence = [...new Set([...(prev.evidence ?? []), ...(d.evidence ?? [])])].slice(0, 3);
    // The more severe problem names the finding, so its title and advice match its severity.
    if (severityRank(d.severity) < severityRank(prev.severity)) {
      Object.assign(prev, { severity: d.severity, title: d.title, recommendation: d.recommendation, impact: d.impact });
      if (googleTitled.has(d)) googleTitled.add(prev);
      else googleTitled.delete(prev);
    } else if (d.severity === prev.severity && d.title !== prev.title && (googleTitled.has(d) || googleTitled.has(prev))) {
      // Fact order must not name the finding: a ruled title beats Google's own, and the other audit is named in the advice.
      const dWins = !googleTitled.has(d) || (googleTitled.has(prev) && d.title.localeCompare(prev.title) < 0);
      const [keep, other] = dWins ? [d, prev] : [prev, d];
      Object.assign(prev, { title: keep.title, recommendation: `${keep.recommendation} Also fix the elements ${lists} under "${other.title}".`, impact: keep.impact });
      if (googleTitled.has(keep)) googleTitled.add(prev);
      else googleTitled.delete(prev);
    }
  };
  const thin = F["a11y.js_shell"]?.value === true;

  if (auto) {
    for (const f of facts) {
      if (!/^a11y\.(lh|axe)_/.test(f.id) || typeof f.value !== "object" || !f.value || Array.isArray(f.value) || !("audit" in f.value)) continue;
      const v = f.value as { audit: string; group: string | null; weight?: number; nodes: number };
      // An audit with no rule of its own outside the ARIA group keeps Google's own title: its group's
      // target wording would describe a different problem.
      // Google's title is Markdown ("`<td>` elements ..."): the owner reads it without backticks or a closing full stop.
      const own = !LH_AUDITS[v.audit] && v.group !== "a11y-aria" ? (f.label ?? v.audit).replace(/`/g, "").replace(/[.\s]+$/, "") : null;
      const rule = LH_AUDITS[v.audit] ?? {
        target: GROUP_TARGETS[v.group ?? ""] ?? "aria_usage",
        severity: "medium" as Severity,
        ...(own ? { title: clipSentence(own, 90), recommendation: `Fix the elements ${lists} under "${own}".` } : {}),
      };
      const base = ADVICE[rule.target];
      // An audit Google gives no weight does not move its own score, so it is never above low here.
      const severity = v.weight === 0 && severityRank(rule.severity) < severityRank("low") ? "low" : rule.severity;
      add(
        draft(
          rule.target,
          { severity, confidence: "confirmed", title: rule.title ?? base?.title ?? clipSentence(f.label ?? v.audit, 90), ...(f.evidence ? { evidence: [clip(f.evidence, 200)] } : {}) },
          [f.id],
          rule.recommendation ? { recommendation: rule.recommendation } : {},
        ),
        undefined,
        !!own,
      );
    }
  }

  const failed: { check: StaticCheck; fail: Fail }[] = [];
  const advised: StaticCheck[] = []; // extra checks that failed as an advisory
  let passed = 0;
  for (const check of STATIC_CHECKS) {
    if (auto && check.inLighthouse) continue;
    if (thin && check.absence) continue;
    if (!check.factIds.some((id) => F[id])) continue; // facts missing: the check did not run
    const fail = check.run(F);
    if (!fail) {
      if (!check.advisory && !check.extra) passed++;
      continue;
    }
    const advisory = check.advisory || fail.advisory;
    if (!advisory) failed.push({ check, fail });
    else if (check.extra) advised.push(check);
    add(draft(check.target, fail, check.factIds.filter((id) => F[id]), advisory ? { kind: "advisory" } : {}), check.slug ?? check.target);
  }

  // Always one coverage advisory: what did not run on this page, then what no scan can test.
  if (F["a11y.psi_status"]) {
    const untested = auto ? notTested(F) : null;
    // Only a Standard deep audit's non-key page: Google's test was not asked for, not unavailable.
    const skipped = F["a11y.psi_status"]?.value === "skipped";
    byTarget.set("audit_coverage", {
      kind: "advisory",
      title: untested
        ? untested.title
        : skipped
          ? "Colour contrast and rendered-page checks did not run: Google's test ran on the key pages only"
          : "Colour contrast and rendered-page checks did not run: Google's test was unavailable",
      severity: "info",
      status: "not-measured",
      confidence: "confirmed",
      factIds: [...(untested ? untested.factIds : ["a11y.psi_status"]), ...(thin ? ["a11y.html_text_words", "a11y.js_shell"] : [])],
      target: "audit_coverage",
      action: "change",
      effort: "hours",
      impact: "low",
      recommendation: [
        ...(thin ? [auto ? THIN_HTML.psiOk : THIN_HTML.psiDown] : []),
        untested
          ? untested.recommendation
          : skipped
            ? "Google's full accessibility test ran only on the key pages of this deep audit; on this page only the HTML checks below apply."
            : "Run the audit again later for Google's full accessibility test; until then only the HTML checks below apply.",
      ].join(" "),
    });
  }

  const findings: Finding[] = [...byTarget.entries()]
    .map(([key, { evidence, ...d }]) => ({
      ...d,
      ...(axe ? { recommendation: d.recommendation.replace(/Lighthouse lists/g, "the automated checks list") } : {}), // ADVICE.aria_usage names Lighthouse
      ...(evidence?.length ? { evidence } : {}),
      id: `access.${key}`,
      room: "access" as const,
    }))
    .sort(byKindAndSeverity());

  let score: number | null = null;
  let working: RoomResult["working"] = null;
  let gradeLetter: string | undefined;
  if (auto) {
    const p = axe ? "a11y.axe_" : "a11y.lh_";
    const s = F[axe ? "a11y.axe_score" : "a11y.lighthouse_score"]?.value;
    score = typeof s === "number" ? s : null;
    const w = (F[`${p}weight`]?.value ?? {}) as { total?: number; passed?: number };
    if (score !== null && w.total) {
      const lhFails = facts.filter((f) => f.id.startsWith(p) && f.value && typeof f.value === "object" && "audit" in (f.value as object));
      const lines: ScoreLine[] = [
        {
          check: `${n(F, `${p}checks_passed`)} automated checks passed`,
          result: "pass",
          points: round1(((w.passed ?? 0) / w.total) * 100),
          outOf: round1(((w.passed ?? 0) / w.total) * 100),
          factIds: [`${p}checks_passed`, `${p}weight`],
        },
        ...lhFails.map((f) => ({
          check: f.label ?? f.id,
          result: "fail" as const,
          points: 0,
          outOf: round1((((f.value as { weight: number }).weight ?? 0) / w.total!) * 100),
          factIds: [f.id],
        })),
        // The app's own checks Google does not run: listed so a failure shows beside the score,
        // which stays Google's own (PLAN: Lighthouse scores are shown unmodified).
        ...failed.map(({ check }) => ({
          check: `${check.check} (the app's own check, not part of ${axe ? "this" : "Google's"} score)`,
          result: "fail" as const,
          points: 0,
          factIds: check.factIds.filter((id) => F[id]),
        })),
      ];
      const method = axe
        ? "axe-core, the engine behind Google's accessibility test, ran Lighthouse's checks in this audit's own browser after the page's content appeared, scored the way Lighthouse scores them: the share of check weight the page passes, with Lighthouse's own weights. As in Lighthouse, a check axe-core could not decide counts as passed and is listed for a person to look at."
        : "Google's Lighthouse accessibility score, shown unmodified: the weighted share of its automated checks the page passes.";
      working = {
        method: `${method}${failed.length ? ` The app's own HTML checks listed after it failed but do not change ${axe ? "this" : "Google's"} score.` : ""}`,
        lines,
      };
    }
  } else if (thin) {
    // No browser test and an empty shell: the HTML checks that remain cannot stand for the page.
    working = null;
  } else {
    const r = fallbackScore(
      failed.map((x) => x.fail),
      passed,
    );
    const scored = findings.filter((f) => f.kind === "issue");
    const fin = finalScore(r.raw, scored);
    score = fin.score;
    gradeLetter = grade(score);
    // An extra check is listed only when it failed, so pages it passes keep their lines.
    const listed = (c: StaticCheck) => !c.extra || advised.includes(c) || failed.some((x) => x.check === c);
    const lines: ScoreLine[] = STATIC_CHECKS.filter((c) => !c.advisory && c.factIds.some((id) => F[id]) && listed(c)).map((c) => {
      const hit = failed.find((x) => x.check === c);
      return {
        check: c.check,
        result: hit ? "fail" : advised.includes(c) ? "advisory" : "pass",
        points: hit ? -round1((SEVERITY_WEIGHT[hit.fail.severity] * CONFIDENCE_FACTOR[hit.fail.confidence] * 20) / r.checks) : 0,
        factIds: c.factIds.filter((id) => F[id]),
      };
    });
    if (F["a11y.psi_status"]) lines.push({ check: "Text colour contrast (needs a real browser)", result: "not-measured", points: 0, factIds: ["a11y.psi_status"] });
    working = {
      method: `Fallback from static HTML checks: 100 minus 20 x (severity weight x confidence, summed) / ${r.checks} checks (at least 10); critical 10, high 5, medium 2, low 1.`,
      lines,
      ...(fin.cap ? { cap: fin.cap } : {}),
    };
  }

  const issues = findings.filter((f) => f.kind === "issue");
  const count = (s: Severity) => issues.filter((f) => f.severity === s).length;
  const pour = ["Perceivable", "Operable", "Understandable", "Robust"].map((p) => `${p} ${issues.filter((f) => PRINCIPLE[f.target] === p).length}`);
  const notes = [
    `Found: ${count("critical")} critical, ${count("high")} high, ${count("medium")} medium, ${count("low")} low. By principle: ${pour.join(", ")}.`,
    COVERAGE_NOTE,
    auto ? CONTRAST_NOTE : "Google's test was unavailable, so this fallback reads the page HTML only, before any script runs, and cannot check colour contrast.",
    CONFORMANCE_NOTE,
    ...(axe ? [AXE_NOTE] : []),
  ];
  const psiDetail = F["a11y.psi_status"]?.evidence ?? "Google's accessibility test was unavailable.";
  return { findings, score, working, grade: gradeLetter, notes, psiOk, psiDetail, thin, ownFailed: failed.length, axe };
}

// No length limits here: one over-long item would void the whole answer. Code clips and slices.
const AnswerSchema = z.object({
  top: z.array(z.object({ findingId: z.string(), why: z.string() })),
  review: z.array(z.object({ target: z.enum(["image_alt", "link_text"]), quote: z.string(), note: z.string() })).default([]),
});

export const room: Room = {
  id: "access",

  async collect(ctx: PageContext) {
    const facts = htmlFacts(ctx.renderedHtml ?? ctx.html, { url: ctx.url, finalUrl: ctx.finalUrl });
    const psi = await ctx.psi;
    const cat = psi.ok ? psi.categories.accessibility : undefined;
    facts.push({
      id: "a11y.psi_status",
      value: psi.ok ? (cat ? "ok" : "error") : psi.reason,
      source: "psi",
      label: "Google accessibility test status",
      ...(psi.ok ? (cat ? {} : { evidence: "Google's result had no accessibility category." }) : { evidence: psi.detail }),
    });
    // An empty app shell that rendered: axe-core's checks of the page after its content appeared
    // replace Google's, whose test can end on the loading screen. Google's own score stays as a fact.
    const axe = ctx.render?.status === "rendered" ? ctx.render.axe : undefined;
    if (axe) {
      if (cat) facts.push({ id: "a11y.lighthouse_score", value: cat.score, source: "psi", label: LH_LABEL });
      facts.push(...axeFacts(axe, cat));
    } else if (psi.ok && cat) facts.push(...lhFacts(cat, psi.audits));
    return facts;
  },

  async interpret({ facts }, llm) {
    const a = analyse(facts);
    let findings = a.findings;
    let usedLlm = false;
    let llmFailure: string | null = null;
    const issues = findings.filter((f) => f.kind === "issue" && f.status === "measured");
    const F = Object.fromEntries(facts.map((f) => [f.id, f]));
    const list = (id: string) => (Array.isArray(F[id]?.value) ? (F[id].value as string[]) : []);
    const alts = list("a11y.alt_text_sample");
    const linkTexts = list("a11y.link_text_sample");
    const buttonNames = list("a11y.button_name_sample");
    const imageLinks = list("a11y.image_links");
    if (llm && (issues.length || alts.length || linkTexts.length)) {
      const r = await llm.json({
        system: ACCESS_SYSTEM,
        task: `1. Pick up to three of these findings that block the most visitors, most serious first, and say in one plain sentence why each matters. Your order is used only between findings of the same severity. In "why", first say what was measured for that finding (a count, an element or a check named in its row or its evidence), then who it affects. State an effect (cannot reach content, cannot use a form) only when a fact shows it.
Findings (id | severity | title | fix):
${issues.map((f) => `- ${f.id} | ${f.severity} | ${f.title} | fix: ${f.recommendation}`).join("\n") || "(none)"}
2. Optionally flag up to three alt texts or link texts from the page evidence that look unhelpful (a file name, "image", "click here"). Quote each exactly. For an image link, flag alt text that repeats an advert line or describes the picture instead of naming where the link goes.
Answer with {"top":[{"findingId":"<id from the list>","why":"..."}],"review":[{"target":"image_alt","quote":"...","note":"..."}]}. Examples show the shape and tone only; take every detail from this page's findings. Example 1: {"top":[{"findingId":"access.example_one","why":"Two photos have no description, so screen-reader users hear only that an image is there."}],"review":[]}. Example 2: {"top":[],"review":[{"target":"link_text","quote":"Read more","note":"Out of context, a screen-reader user cannot tell where this link goes."}]}`,
        facts: promptFacts(facts),
        evidence: `${issues
          .filter((f) => f.evidence?.length)
          .map((f) => `${f.id}: ${f.evidence!.map((q) => `"${q}"`).join(" | ")}`)
          .join("\n")}\n\nImage alt texts:\n${alts.map((t) => `- ${t}`).join("\n") || "(none)"}\n\nLink texts:\n${linkTexts.map((t) => `- ${t}`).join("\n") || "(none)"}\n\nImage links (alt text -> address):\n${imageLinks.map((t) => `- ${t}`).join("\n") || "(none)"}\n\nButton names:\n${buttonNames.map((t) => `- ${t}`).join("\n") || "(none)"}`.trim(),
        schema: AnswerSchema,
        maxTokens: 700,
      });
      if (r.ok) {
        const ids = new Set(issues.map((f) => f.id));
        const top = r.data.top.filter((t) => ids.has(t.findingId) && t.why.trim()).slice(0, 3);
        const why = new Map(top.map((t) => [t.findingId, t.why.trim()]));
        const order = top.map((t) => t.findingId);
        findings = findings
          .map((f) => (why.has(f.id) && sentenceFits(why.get(f.id)!, f, facts) ? { ...f, recommendation: `${f.recommendation} Why it matters: ${clipSentence(why.get(f.id)!, 240)}` } : f))
          .sort(byKindAndSeverity(order));
        // Suggested review: quoted, labelled, advisory, never scored. Invented quotes are dropped.
        // Checked per item, so a quote cannot stitch two alt or link texts together.
        const reviews = r.data.review
          .filter((v) => v.quote.trim() && v.note.trim() && (v.target === "image_alt" ? alts : linkTexts).some((t) => isVerbatim(v.quote, t)))
          .slice(0, 3);
        for (const v of reviews)
          findings.push({
            id: `access.review_${v.target}`,
            room: "access",
            kind: "advisory",
            title: clipSentence(`Suggested review: "${clipSentence(v.quote, 50)}" may not help screen-reader users`, 90),
            severity: "low",
            status: "measured",
            confidence: "hypothesis",
            factIds: [v.target === "image_alt" ? "a11y.alt_text_sample" : "a11y.link_text_sample"],
            target: v.target,
            action: "change",
            effort: "hours",
            impact: "low",
            recommendation: clipSentence(v.note, 300),
            evidence: [clip(v.quote, 200)],
          });
        usedLlm = top.length > 0 || reviews.length > 0;
      } else llmFailure = r.detail;
    }
    return {
      room: "access",
      score: a.score,
      outOf: 100,
      ...(a.grade ? { grade: a.grade } : {}),
      // The number stays Google's (or axe-core's on a rendered app shell); the label says when the app's own checks found more.
      scoreLabel: !a.psiOk && !a.axe
        ? FALLBACK_LABEL
        : `${a.axe ? AXE_LABEL : LH_LABEL}${
            a.ownFailed > 0 ? ` (${a.ownFailed} more issue${a.ownFailed > 1 ? "s" : ""} found by this audit's own checks ${a.ownFailed > 1 ? "are" : "is"} not counted in it)` : ""
          }`,
      working: a.working,
      findings,
      notes: a.notes,
      ...(!a.psiOk && !a.axe && a.thin
        ? { degraded: { reason: "low_coverage" as const, detail: `${a.psiDetail} The page's HTML is almost empty until its scripts run, so no score is shown.` } }
        : !a.psiOk && !a.axe
        ? { degraded: { reason: "psi_unavailable" as const, detail: a.psiDetail } }
        : llmFailure
          ? { degraded: { reason: "llm_unavailable" as const, detail: llmFailure } }
          : {}),
      usedLlm,
    };
  },

  async rebut(input, llm) {
    return rebuttal("access", ACCESS_SYSTEM, input, llm);
  },
};


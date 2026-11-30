// The coach's check library (PLAN step 10): the shared parameterised checks most playbooks use,
// plus the regex detector for category-specific checks. Every check runs over coach.* facts only,
// so a site-type switch re-renders from code with no new fetch and no LLM call.

import type { Fact } from "@/lib/contracts";
import type { Condition, PlaybookCheck, Scope } from "./playbooks";
import { wordCount } from "../scout/text";

export type CheckResult = "pass" | "fail" | "unknown" | "na";

export interface CheckOutcome {
  result: CheckResult;
  // What this site does, in plain words, for the "You" part of a recommendation.
  you: string;
  vars: Record<string, string | undefined>;
  factIds: string[];
  // An exact span of the page's visible text, when the check matched or quoted one.
  span?: string;
  // On a pass that measures a stand-in (a word count, not what the words say): the narrower claim.
  proves?: string;
}

export type Facts = Map<string, Fact["value"]>;

const SCOPE_FACT: Record<Scope, string> = {
  hero: "coach.hero_text",
  page: "coach.page_text",
  links: "coach.link_index",
  header: "coach.header_links",
  alts: "coach.alts",
  title: "coach.title",
};

const str = (v: Fact["value"] | undefined) => (typeof v === "string" ? v : "");
const num = (v: Fact["value"] | undefined) => (typeof v === "number" ? v : null);
const list = (v: Fact["value"] | undefined) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function scopeText(facts: Facts, scopes: Scope[]): string {
  return scopes
    .map((s) => {
      const v = facts.get(SCOPE_FACT[s]);
      return Array.isArray(v) ? list(v).join("\n") : str(v);
    })
    .join("\n");
}

const GENERIC_CTA = /^(learn more|read more|click here|submit|more|go|send|more info|enter|find out more|here|details|continue)$/i;
const GENERIC_H1 = /^(welcome|home|hello|homepage|untitled|hi)\b/i;
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Text with every name the site goes by taken out.
const withoutBrands = (text: string, brands: string[]) => brands.reduce((t, b) => (b.trim().length > 1 ? t.replace(new RegExp(escapeRe(b.trim()), "gi"), " ") : t), text);

// A name, not a title's tagline: one word (the domain, "Tasklyn") or every word capitalised ("Fernway Gardens").
const isName = (b: string) => b.trim().split(/\s+/).every((w, _, ws) => ws.length === 1 || /^[\p{Lu}\p{N}]/u.test(w));

function headlineIsGeneric(h1: string, brands: string[]): boolean {
  // "Tasklyn | Home" is a greeting too, once the name is taken out; "Acme Home Insurance" is not.
  const left = withoutBrands(h1, brands.filter(isName)).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return GENERIC_H1.test(h1) || !left || (!left.includes(" ") && GENERIC_H1.test(left)) || brands.some((b) => norm(b).length > 1 && norm(b) === norm(h1));
}
// A digit inside a name ("RT2", "3M Freight") is not a figure: names where a digit touches a letter are taken out first.
const withoutDigitBrands = (text: string, f: Facts) => withoutBrands(text, list(f.get("coach.brand_names")).filter((b) => /\p{L}\d|\d\p{L}/u.test(b)));

// HTML that scripts fill in after load shows a bare 0 where the real count goes: not a figure.
const placeholderZeros = (tokens: string[], f: Facts) => (f.get("coach.partial_html") === true ? tokens.filter((t) => t !== "0") : tokens);

// Why a check was withheld, said once per cause in the room's notes.
export const WITHHELD = {
  partial: "The page's HTML is filled in by scripts after it loads, so this was not judged from it.",
  language: "This check reads English wording, and this page is in another language, so it was not measured.",
  quoted: "Most of this page is quoted customer words, so the page's own voice was not measured.",
  menu: "Only one top menu link was found in the server HTML, so the menu was not measured.",
} as const;

const quoteOf = (s: string, max = 100) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);

type Shared = (p: Record<string, number | string | boolean>, f: Facts) => CheckOutcome;

const SHARED: Record<string, Shared> = {
  headline_words(p, f) {
    let h1 = str(f.get("coach.h1"));
    const ids = ["coach.h1"];
    if (p.fallback_h2 && (!h1 || headlineIsGeneric(h1, list(f.get("coach.brand_names"))))) {
      const h2 = str(f.get("coach.h2_first"));
      if (h2) {
        h1 = h2;
        ids.push("coach.h2_first");
      }
    }
    // No headline in the HTML is reported by Access and Searchability; here it is unknown, not a second failure.
    if (!h1) return { result: "unknown", you: "Your page has no main headline in its HTML.", vars: { n: "0", state: "missing", h1: "" }, factIds: ids };
    const n = wordCount(h1);
    const ok = n >= Number(p.min) && n <= Number(p.max);
    return {
      result: ok ? "pass" : "fail",
      you: `Your headline "${quoteOf(h1)}" is ${n} words.`,
      vars: { n: String(n), h1: quoteOf(h1, 80), state: `${n} words long` },
      factIds: ids,
      span: h1,
      ...(ok ? { proves: `Your headline is ${n} words, a length the leading sites use` } : {}),
    };
  },
  headline_not_generic(_p, f) {
    const h1 = str(f.get("coach.h1"));
    if (!h1) return { result: "unknown", you: "Your page has no main headline in its HTML.", vars: { h1: "(none)" }, factIds: ["coach.h1"] };
    const generic = headlineIsGeneric(h1, list(f.get("coach.brand_names")));
    return {
      result: generic ? "fail" : "pass",
      you: `Your headline reads "${quoteOf(h1)}".`,
      vars: { h1: quoteOf(h1, 80) },
      factIds: ["coach.h1", "coach.brand_names"],
      span: h1,
      ...(generic ? {} : { proves: "Your headline is more than your name or a greeting" }),
    };
  },
  subline(p, f) {
    const blocks = list(f.get("coach.subline")).slice(0, Number(p.blocks ?? 2));
    if (!str(f.get("coach.h1"))) return { result: "unknown", you: "There is no headline to put a line under.", vars: {}, factIds: ["coach.h1"] };
    const min = Number(p.min);
    const max = Number(p.max);
    const ok = blocks.some((b) => {
      const n = wordCount(b);
      if (n >= min && n <= max) return true;
      return Number(p.blocks ?? 2) > 1 && b.split(/(?<=[.!?])\s+/).some((s) => wordCount(s) >= min && wordCount(s) <= max);
    });
    const first = blocks[0];
    return {
      result: ok ? "pass" : "fail",
      you: first ? `The line under your headline is "${quoteOf(first)}" (${wordCount(first)} words).` : "Nothing follows your headline before the next section.",
      vars: {},
      factIds: ["coach.subline"],
      ...(first ? { span: first } : {}),
      ...(ok ? { proves: "A line of text follows your headline" } : {}),
    };
  },
  cta_label(p, f) {
    const cta = str(f.get("coach.primary_cta"));
    if (!cta) return { result: "unknown", you: "No button or link follows your headline in the HTML.", vars: {}, factIds: ["coach.primary_cta"] };
    const n = wordCount(cta);
    const verbs = typeof p.verbs === "string" ? new RegExp(p.verbs, "i") : null;
    const ok = !GENERIC_CTA.test(cta) && n <= Number(p.max_words ?? 5) && (!verbs || verbs.test(cta));
    return { result: ok ? "pass" : "fail", you: `Your first button after the headline says "${cta}".`, vars: { cta, label: cta }, factIds: ["coach.primary_cta"], span: cta };
  },
  hero_number(p, f) {
    const hero = withoutDigitBrands(str(f.get("coach.hero_text")), f).replace(/(?:©|\(c\)|copyright)\s*(?:\d{4}\s*[-–—]\s*)?\d{4}/gi, "");
    // A number token never touches a letter.
    const tokens: string[] = placeholderZeros((hero.match(/(?<![\p{L}\p{N}.])(?:[$£€]\s?)?\d[\d,.]*\s?(?:%|\+|k\b|m\b|million|billion|x\b)?(?![\p{L}\d])/giu) ?? []).map((t) => t.trim().replace(/[.,]+$/, "")), f);
    const ok = tokens.length >= Number(p.min ?? 1);
    return {
      result: ok ? "pass" : "fail",
      you: tokens.length ? `Your first screen has ${tokens.length} number(s), such as "${tokens[0].trim()}".` : "Your first screen has no numbers.",
      vars: { n: String(tokens.length) },
      factIds: ["coach.hero_text"],
      ...(tokens[0] ? { span: tokens[0].trim() } : {}),
    };
  },
  stat_count(p, f) {
    const text = withoutDigitBrands(str(f.get("coach.page_text")), f).replace(/(?:©|\(c\)|copyright)\s*(?:\d{4}\s*[-–—]\s*)?\d{4}/gi, "");
    const re = p.bare ? /(?<![\p{L}\p{N}.])\d[\d,.]*\+?(?:\s?%)?(?![\p{L}\d])/gu : /(?<![\p{L}\p{N}.])(?:\d[\d,.]*\s?(?:%|\+|[KMBT]\b|x\b)|[$£€]\s?\d[\d,.]*)/gu;
    const tokens: string[] = placeholderZeros((text.match(re) ?? []).map((t) => t.trim().replace(/[.,]+$/, "")), f);
    const ok = tokens.length >= Number(p.min ?? 3);
    return {
      result: ok ? "pass" : "fail",
      you: tokens.length ? `Your page has ${tokens.length} figure(s), such as "${tokens[0].trim()}".` : p.bare ? "Your page states no figures." : "Your page has no figures with a unit, such as a percentage or '1,200+'.",
      vars: { n: String(tokens.length) },
      factIds: ["coach.page_text"],
      ...(tokens[0] ? { span: tokens[0].trim() } : {}),
    };
  },
  nav(p, f) {
    const labels = list(f.get("coach.nav_labels"));
    if (!labels.length) return { result: "unknown", you: "No menu was found in the server HTML.", vars: {}, factIds: ["coach.nav_labels"] };
    if (labels.length < 2) return { result: "unknown", you: WITHHELD.menu, vars: {}, factIds: ["coach.nav_labels"] };
    const vague = typeof p.vague === "string" ? new RegExp(p.vague, "i") : null;
    const maxWords = Number(p.max_words ?? 99);
    const bad = labels.find((l) => wordCount(l) > maxWords || vague?.test(l));
    const ok = labels.length <= Number(p.max) && labels.length >= Number(p.min ?? 0) && !bad;
    return {
      result: ok ? "pass" : "fail",
      you: `Your top menu has ${labels.length} items: ${labels.slice(0, 8).map((l) => `"${l}"`).join(", ")}${labels.length > 8 ? "..." : ""}.`,
      vars: { n: String(labels.length), labels: labels.slice(0, 6).join(", "), label: bad ?? labels[0] },
      factIds: ["coach.nav_labels"],
    };
  },
  freshness(p, f) {
    const today = new Date(`${str(f.get("coach.fetched_at")) || new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    const newest = str(f.get("coach.newest_date"));
    const days = Number(p.days ?? 365);
    const year = num(f.get("coach.copyright_year"));
    const dateOk = newest ? (today.getTime() - new Date(`${newest}T00:00:00Z`).getTime()) / 86_400_000 <= days : false;
    const copyOk = Boolean(p.copyright) && year !== null && year >= today.getUTCFullYear() - (days >= 365 ? 1 : 0);
    const date = newest || (year ? `© ${year}` : "none found");
    return {
      result: dateOk || copyOk ? "pass" : "fail",
      you: newest ? `The newest date on your page is ${newest}.` : year ? `The page shows no dates; the footer says © ${year}.` : "The page shows no dates at all.",
      vars: { date },
      factIds: ["coach.newest_date", "coach.copyright_year"],
    };
  },
  testimonials_named(_p, f) {
    const t = f.get("coach.testimonials") as { total?: number; named?: number; unnamed_example?: string | null } | undefined;
    const total = t?.total ?? 0;
    const named = t?.named ?? 0;
    if (!total) return { result: "na", you: "No testimonials were found.", vars: {}, factIds: ["coach.testimonials"] };
    return {
      result: named === total ? "pass" : "fail",
      you: `${named} of your ${total} testimonials carry a person's name.`,
      vars: { n: String(total - named), attribution: t?.unnamed_example ?? "" },
      factIds: ["coach.testimonials"],
    };
  },
  you_over_we(p, f) {
    const you = num(f.get("coach.you_count")) ?? 0;
    const we = num(f.get("coach.we_count")) ?? 0;
    if (you + we < 6) return { result: "unknown", you: "There is too little body text to judge the voice.", vars: { you: String(you), we: String(we) }, factIds: ["coach.you_count", "coach.we_count"] };
    if ((num(f.get("coach.quoted_share")) ?? 0) > 0.5)
      return { result: "unknown", you: WITHHELD.quoted, vars: { you: String(you), we: String(we) }, factIds: ["coach.quoted_share", "coach.you_count", "coach.we_count"] };
    return {
      result: you >= Number(p.ratio ?? 1) * we ? "pass" : "fail",
      you: `Your page says "you/your" ${you} times and "we/our/us" ${we} times.`,
      vars: { you: String(you), we: String(we) },
      factIds: ["coach.you_count", "coach.we_count"],
    };
  },
  sentence_length(p, f) {
    const mean = num(f.get("coach.sentence_mean"));
    const count = num(f.get("coach.sentence_count")) ?? 0;
    if (mean === null || count < 3) return { result: "unknown", you: "There are too few paragraph sentences to measure.", vars: {}, factIds: ["coach.sentence_count"] };
    return { result: mean <= Number(p.max) ? "pass" : "fail", you: `Your paragraph sentences average ${mean} words.`, vars: { n: String(mean) }, factIds: ["coach.sentence_mean", "coach.sentence_count"] };
  },
  contact_route(_p, f) {
    const links = list(f.get("coach.link_index")).join("\n");
    const ok = /tel:|mailto:|\/contact|\bcontact\b/i.test(links);
    return { result: ok ? "pass" : "fail", you: ok ? "Your page links a phone, email or contact page." : "Your page has no phone, email or contact link.", vars: {}, factIds: ["coach.link_index"] };
  },
  hero_media(_p, f) {
    // With no headline there is no first screen to scan.
    if (!str(f.get("coach.h1"))) return { result: "unknown", you: "Your page has no main headline in its HTML, so the first screen was not measured.", vars: {}, factIds: ["coach.h1"] };
    const m = (f.get("coach.hero_media") ?? {}) as Record<string, number>;
    const total = (m.video ?? 0) + (m.picture ?? 0) + (m.product_image ?? 0) + (m.embed ?? 0);
    return { result: total ? "pass" : "fail", you: total ? "Your first screen shows video, pictures or product images." : "Your first screen shows no product image, picture or video in the HTML.", vars: {}, factIds: ["coach.hero_media"] };
  },
  font_families(p, f) {
    const v = f.get("coach.fonts");
    if (!Array.isArray(v)) return { result: "unknown", you: "Your stylesheets could not be read, so typefaces were not checked.", vars: {}, factIds: ["coach.fonts"] };
    const fonts = list(v);
    return {
      result: fonts.length <= Number(p.max) ? "pass" : "fail",
      you: fonts.length ? `Your page uses ${fonts.length} typeface(s): ${fonts.join(", ")}.` : "Your page uses the device's default fonts.",
      vars: { n: String(fonts.length), fonts: fonts.join(", ") },
      factIds: ["coach.fonts"],
    };
  },
  h1_count(_p, f) {
    const n = num(f.get("coach.h1_count")) ?? 0;
    return { result: n === 1 ? "pass" : "fail", you: `Your page has ${n} main headings (H1).`, vars: { n: String(n) }, factIds: ["coach.h1_count"] };
  },
  headlines_median(p, f) {
    const heads = list(f.get("coach.headlines"));
    if (heads.length < 3) return { result: "unknown", you: "Fewer than three story headlines were found.", vars: {}, factIds: ["coach.headlines"] };
    const counts = heads.map(wordCount).sort((a, b) => a - b);
    const median = counts[Math.floor(counts.length / 2)];
    return {
      result: median >= Number(p.min) && median <= Number(p.max) ? "pass" : "fail",
      you: `Your ${heads.length} story headlines have a median of ${median} words, for example "${quoteOf(heads[0])}".`,
      vars: { n: String(median) },
      factIds: ["coach.headlines"],
      span: heads[0],
    };
  },
  byline(_p, f) {
    const ok = f.get("coach.has_byline") === true;
    return { result: ok ? "pass" : "fail", you: ok ? "Your pages mark up author names." : "No author names are marked up on the page.", vars: {}, factIds: ["coach.has_byline"] };
  },
};

function conditionHolds(c: Condition, f: Facts): "unknown" | "na" | null {
  if (c === "nav_empty") return list(f.get("coach.nav_labels")).length ? null : "unknown";
  if (c === "footer_empty") return (num(f.get("coach.footer_link_count")) ?? 0) < 3 ? "unknown" : null;
  if ("absent" in c) return new RegExp(c.absent.pattern, "i").test(scopeText(f, c.absent.scope)) ? null : "na";
  return new RegExp(c.present.pattern, "i").test(scopeText(f, c.present.scope)) ? "unknown" : null;
}

// Checks that look for English words: every pattern check, three shared ones, and freshness when
// it has only the copyright line to go on. Number checks still run on other languages.
const WORD_CHECKS = new Set(["you_over_we", "cta_label", "contact_route"]);
const readsWords = (check: PlaybookCheck, f: Facts) =>
  !!check.detect || WORD_CHECKS.has(check.shared?.id ?? "") || (check.shared?.id === "freshness" && !str(f.get("coach.newest_date")));

export function runCheck(check: PlaybookCheck, f: Facts): CheckOutcome {
  let out: CheckOutcome;
  if (check.shared) {
    out = SHARED[check.shared.id](check.shared.params, f);
  } else if (check.detect) {
    const d = check.detect;
    const text = scopeText(f, d.scope);
    const factIds = [...new Set(d.scope.map((s) => SCOPE_FACT[s]))];
    const visible = d.scope.every((s) => s === "page" || s === "hero");
    let ok: boolean;
    let match: string | undefined;
    if (d.all) {
      ok = d.all.every((p) => new RegExp(p, d.flags).test(text));
    } else {
      const hits = [...text.matchAll(new RegExp(d.pattern!, `${d.flags}g`))];
      ok = hits.length >= d.min;
      // Quote the matched line (an exact substring of the page text), not a two-character token.
      const hit = hits[0];
      if (hit) {
        const start = text.lastIndexOf("\n", hit.index) + 1;
        const end = text.indexOf("\n", hit.index + hit[0].length);
        const line = text.slice(start, end < 0 ? undefined : end).trim();
        match = line.length <= 140 ? line : hit[0].trim();
      }
    }
    out = {
      result: ok ? "pass" : "fail",
      you: ok ? (match && visible ? `Your page has it: "${quoteOf(match)}".` : "Your page has it.") : "This scan did not find it on your page.",
      vars: match ? { match } : {},
      factIds,
      ...(match && visible ? { span: match } : {}),
    };
  } else {
    return { result: "na", you: "", vars: {}, factIds: [] };
  }
  if (out.result !== "pass") {
    for (const c of check.unknown_when) {
      const held = conditionHolds(c, f);
      if (held) return { ...out, result: held };
    }
    // A page that builds its content with JavaScript cannot be judged on its server HTML.
    if (out.result === "fail" && check.shared?.id !== "font_families") {
      if ((num(f.get("coach.word_count")) ?? 0) < 30) return { ...out, result: "unknown" };
      if (f.get("coach.partial_html") === true) return { ...out, result: "unknown", you: WITHHELD.partial, factIds: [...out.factIds, "coach.partial_html"] };
      if (f.get("coach.reads_english") === false && readsWords(check, f))
        return { ...out, result: "unknown", you: WITHHELD.language, factIds: [...out.factIds, "coach.reads_english"] };
    }
  }
  return out;
}

// Fill {placeholders} from measured values; any left over becomes a [bracketed] placeholder the
// owner fills in, never an invented value.
export function fillTemplate(template: string, vars: Record<string, string | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => (vars[k] ? vars[k] : `[${k}]`));
}

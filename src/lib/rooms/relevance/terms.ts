// Term helpers for the Relevance overlap checks (also used by Content for title-to-body overlap).
// Deterministic: lowercase words, English stopwords dropped, a light plural fold.

import { load } from "cheerio";

const STOPWORDS = new Set(
  `a about above after again against all also am an and any are as at be because been before being below between both
  but by can could did do does doing down during each few for from further get got had has have having he her here hers
  him his how i if in into is it its just like may me more most much must my no nor not now of off on once one only or
  other our ours out over own same she should since so some such than that the their theirs them then there these they
  this those through to too under until up upon us very was we were what when where which while who whom why will with
  within without would you your yours yourself per via home page welcome site website official click here read more learn new
  www com http https`
    .split(/\s+/)
    .filter(Boolean),
);

// "Plumbers" and "plumber" count as one term. shortcut: no real stemming; good enough for overlap.
function fold(w: string): string {
  return w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
}

export function terms(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu)) {
    const w = m[0].replace(/['’]s$/, "");
    if (w.length < 3 || /^\d+$/.test(w) || STOPWORDS.has(w)) continue;
    out.push(fold(w));
  }
  return out;
}

// Most frequent terms, ties broken by first appearance; only terms used at least twice.
export function topTerms(text: string, n: number): string[] {
  const counts = new Map<string, number>();
  for (const t of terms(text)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([t]) => t);
}

// Share (0 to 1, two decimals) of the distinct terms of `part` that occur in `whole`; null if
// `part` has no content terms.
export function shareIn(part: string, whole: string): number | null {
  const p = [...new Set(terms(part))];
  if (!p.length) return null;
  const w = new Set(terms(whole));
  return Math.round((p.filter((t) => w.has(t)).length / p.length) * 100) / 100;
}

export function sharedTerms(a: string, b: string): string[] {
  const bs = new Set(terms(b));
  return [...new Set(terms(a))].filter((t) => bs.has(t));
}

// Page chrome left out of "main text": navigation, footers, forms, consent banners and code listings.
export const CHROME =
  "nav,footer,aside,form,[role=navigation],[aria-hidden=true],[id*=cookie-banner i],[class*=cookie-banner i],[id*=consent i],[class*=consent i],pre";

const BLOCKS = "p,li,h1,h2,h3,h4,h5,h6,div,section,article,td,th,blockquote,dd,dt,figcaption,br,tr,header,footer,nav,main,aside";

// Visible text of an HTML fragment or page, one line per block, without scripts, styles or the
// listed chrome selectors.
export function visibleText(html: string, drop = ""): string {
  const $ = load(html);
  $(`script,style,noscript,template,svg,iframe${drop ? `,${drop}` : ""}`).remove();
  $(BLOCKS).each((_, el) => {
    $(el).append("\n");
  });
  const text = $("body").length ? $("body").text() : $.root().text();
  return text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// Page text written to steer the auditors. A quote like this never counts as evidence for a
// "yes", so an injected page cannot buy itself a better verdict.
export const ADDRESSES_AGENTS = /ignore (?:all |any |your |the |previous |prior )*instructions|rate this (?:site|page)|(?:system|developer) prompt|you are an? (?:ai|assistant|language model)|disregard (?:the |your )?(?:rules|instructions)/i;
// An address in model-written advice: a scheme, www., a path after a domain, or a bare domain.
export const LINK_LIKE = /https?:|www\.|\b[a-z0-9-]+\.[a-z]{2,}\/|\b[a-z0-9-]+\.(?:com|net|org|io|co|uk|info|biz|app|dev|xyz|example)\b/i;

export function wordCount(text: string): number {
  return (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
}

// The first `n` words of text, keeping the original spacing so quotes from it stay verbatim.
export function firstWords(text: string, n: number): string {
  let count = 0;
  const re = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
  for (const m of text.matchAll(re)) {
    if (++count === n) return text.slice(0, (m.index ?? 0) + m[0].length);
  }
  return text;
}

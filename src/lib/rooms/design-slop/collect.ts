// Design slop detector, collect step (PLAN step 9): code only, over the raw HTML, every response
// header and cookie, a capped fetch of the linked stylesheets and the PSI first-screen screenshot.
// Style rules are reimplemented in TypeScript from the published names and descriptions of
// Impeccable's rules (github.com/pbakaus/impeccable, Apache-2.0); no Impeccable code is copied.

import { load, type CheerioAPI } from "cheerio";
import { converter, differenceCiede2000, formatHex, parse as parseColour, type Color } from "culori";
import jpeg from "jpeg-js";
import postcss, { type AtRule, type Root, type Rule } from "postcss";
import quantize from "quantize";
import sharp from "sharp";
import { CSS_URL_RE } from "@/lib/collect/fetcher";
import type { Fact, FactSource, FactValue, PageContext, PsiResult, RenderOutcome } from "@/lib/contracts";
import * as T from "./tables";

const MAX_SHEETS = 8; // the room's own cap; the fetcher also caps stylesheets per run
const SHELL_TEXT_CHARS = 200;
const SCREENSHOT_FACT_MAX = 140_000;
const FULL_PAGE_MAX_PIXELS = 20_000_000; // decode guard for Google's full-page capture
const CROP_LABEL = "The first screen after the page finished loading, from Google's full-page capture";

// ---------------------------------------------------------------------------------------------
// CSS model
// ---------------------------------------------------------------------------------------------

interface Decl {
  prop: string;
  value: string;
  selector: string;
}
interface CssModel {
  decls: Decl[];
  fontFaces: { family: string; src: string }[];
  keyframes: { name: string; body: string }[];
  urls: { url: string; base: string }[];
  bytes: number;
  parseErrors: number;
}

export function emptyCss(): CssModel {
  return { decls: [], fontFaces: [], keyframes: [], urls: [], bytes: 0, parseErrors: 0 };
}

export function addCss(model: CssModel, text: string, base: string): void {
  model.bytes += text.length;
  let root: Root;
  try {
    root = postcss.parse(text);
  } catch {
    model.parseErrors++;
    return;
  }
  root.walkAtRules((at) => {
    const name = at.name.toLowerCase();
    if (name === "font-face") {
      let family = "";
      let src = "";
      at.walkDecls((d) => {
        if (d.prop.toLowerCase() === "font-family") family = d.value;
        if (d.prop.toLowerCase() === "src") src = d.value;
      });
      if (family) model.fontFaces.push({ family, src });
    } else if (name.endsWith("keyframes")) {
      model.keyframes.push({ name: at.params.trim(), body: at.toString() });
    }
  });
  root.walkDecls((d) => {
    const parent = d.parent;
    const selector = parent && parent.type === "rule" ? (parent as Rule).selector : parent && parent.type === "atrule" ? `@${(parent as AtRule).name}` : "";
    if (selector.startsWith("@font-face")) return;
    model.decls.push({ prop: d.prop.toLowerCase(), value: d.value, selector });
    for (const m of d.value.matchAll(CSS_URL_RE)) model.urls.push({ url: m[1] ?? m[2] ?? m[3], base });
  });
}

// Normalise a CSS value for comparison with a default: lower case, single spaces, no leading zero.
export function normCssValue(v: string): string {
  return v
    .toLowerCase()
    .replace(/!important/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/(?<![\d.])0\./g, ".")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s*\/\s*/g, "/")
    .replace(/^hsl\((.*)\)$/, "$1");
}

const toOklch = converter("oklch");
const COLOUR_RE = /#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\((?:[^()]|\([^()]*\))*\)/gi;

// Parse one colour literal; Tailwind v3 writes rgb(99 102 241 / var(--tw-bg-opacity)).
export function colour(literal: string): Color | undefined {
  const clean = literal.replace(/\s*[/,]\s*var\([^()]*\)\s*(?=\)$)/, "");
  if (/var\(/.test(clean)) return undefined;
  try {
    return parseColour(clean) ?? undefined;
  } catch {
    return undefined;
  }
}

function colours(value: string): Color[] {
  return [...value.matchAll(COLOUR_RE)].map((m) => colour(m[0])).filter((c): c is Color => !!c);
}

function oklchOf(c: Color): { l: number; c: number; h: number; alpha: number } {
  const o = toOklch(c);
  return { l: o?.l ?? 0, c: o?.c ?? 0, h: o?.h ?? 0, alpha: c.alpha ?? 1 };
}

const isPurple = (c: Color) => {
  const o = oklchOf(c);
  return o.c >= 0.1 && o.alpha > 0.2 && o.h >= 260 && o.h <= 310; // Impeccable ai-color-palette band
};
const isChromatic = (c: Color) => {
  const o = oklchOf(c);
  return o.c >= 0.1 && o.alpha > 0.05;
};

// Split a comma list at the top level only (box-shadow, font-family).
function splitTop(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// ---------------------------------------------------------------------------------------------
// Markers (V1, V3)
// ---------------------------------------------------------------------------------------------

export interface BuilderHit {
  builder: string;
  ai: boolean;
  confidence: "confirmed" | "possible";
  markers: { label: string; evidence: string; legacy: boolean }[];
}

export function detectBuilders(input: { html: string; generators: string[]; headerLines: string[]; cookies: string[]; host: string }): BuilderHit[] {
  const hits = new Map<string, { m: T.Marker; evidence: string }[]>();
  for (const m of T.MARKERS) {
    let evidence: string | null = null;
    if (m.where === "html") evidence = m.re.exec(input.html)?.[0] ?? null;
    else if (m.where === "generator") evidence = input.generators.find((g) => m.re.test(g)) ?? null;
    else if (m.where === "header") evidence = input.headerLines.find((l) => m.re.test(l)) ?? null;
    else if (m.where === "cookie") {
      const c = input.cookies.find((l) => m.re.test(l));
      evidence = c ? c.split("=")[0] : null; // cookie name only, never its value
    } else if (m.where === "host") evidence = m.re.test(input.host) ? input.host : null;
    if (evidence) hits.set(m.builder, [...(hits.get(m.builder) ?? []), { m, evidence: evidence.slice(0, 160) }]);
  }
  return [...hits.values()]
    .map((list) => ({
      builder: list[0].m.builder,
      ai: list[0].m.ai,
      // sloptotal's rule: one strong marker or any two is confirmed; a single weak one is possible.
      confidence: (list.some((h) => h.m.strong) || list.length >= 2 ? "confirmed" : "possible") as BuilderHit["confidence"],
      markers: list.map((h) => ({ label: h.m.label, evidence: h.evidence, legacy: !!h.m.legacy })),
    }))
    .sort((a, b) => Number(b.confidence === "confirmed") - Number(a.confidence === "confirmed") || b.markers.length - a.markers.length);
}

// ---------------------------------------------------------------------------------------------
// Fonts (V4, V5)
// ---------------------------------------------------------------------------------------------

export function normFamily(raw: string): string | null {
  let f = raw.trim().replace(/^['"]|['"]$/g, "").trim();
  const next = /^__(.+?)_[0-9a-f]{5,8}$/i.exec(f); // next/font: __Inter_d65c78
  if (next) f = next[1].replace(/_/g, " ");
  f = f.toLowerCase();
  if (!f || /fallback$/.test(f) || f.startsWith("var(")) return null;
  return f;
}

function googleFamilies(href: string): string[] {
  try {
    const u = new URL(href, "https://x.invalid/");
    return u.searchParams
      .getAll("family")
      .flatMap((f) => f.split("|"))
      .map((f) => f.split(":")[0].replace(/\+/g, " ").trim().toLowerCase())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------------------------

function classTokens($: CheerioAPI): string[][] {
  const out: string[][] = [];
  $("[class]").each((_, el) => {
    out.push(($(el).attr("class") ?? "").split(/\s+/).filter(Boolean).map((t) => t.split(":").pop() as string));
  });
  return out;
}

function dominant(values: string[]): { value: string; count: number; total: number; share: number } | null {
  if (!values.length) return null;
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const [value, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return { value, count, total: values.length, share: count / values.length };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}]/u;

// ---------------------------------------------------------------------------------------------
// Screenshot palette (V17): jpeg-js decode, downsample, quantize to 8 colours, culori maths.
// ---------------------------------------------------------------------------------------------

export function screenshotPalette(dataUri: string): { hex: string; share: number; l: number; c: number; h: number }[] | null {
  const b64 = /^data:image\/jpeg;base64,([\s\S]+)$/.exec(dataUri)?.[1];
  if (!b64) return null;
  try {
    const img = jpeg.decode(Buffer.from(b64, "base64"), { useTArray: true, maxMemoryUsageInMB: 64 });
    const step = Math.max(1, Math.floor(Math.sqrt((img.width * img.height) / 6000)));
    const pixels: [number, number, number][] = [];
    for (let y = 0; y < img.height; y += step)
      for (let x = 0; x < img.width; x += step) {
        const i = (y * img.width + x) * 4;
        pixels.push([img.data[i], img.data[i + 1], img.data[i + 2]]);
      }
    const cmap = quantize(pixels, 8);
    const palette: [number, number, number][] = cmap ? cmap.palette() : [pixels[0]];
    const counts = palette.map(() => 0);
    for (const p of pixels) {
      let best = 0;
      let bestD = Infinity;
      palette.forEach((q, i) => {
        const d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
        if (d < bestD) [best, bestD] = [i, d];
      });
      counts[best]++;
    }
    return palette
      .map((q, i) => {
        const c: Color = { mode: "rgb", r: q[0] / 255, g: q[1] / 255, b: q[2] / 255 };
        const o = oklchOf(c);
        return { hex: formatHex(c), share: counts[i] / pixels.length, ...o };
      })
      .filter((s) => s.share > 0)
      .sort((a, b) => b.share - a.share);
  } catch {
    return null;
  }
}

// The top of Google's full-page capture (JPEG, PNG or WebP), cut to the first screen's shape
// (aspect = height / width) and re-encoded as JPEG. Null when unusable or too large to decode.
export async function firstScreenCrop(full: { data: string; width: number; height: number }, aspect: number): Promise<string | null> {
  const b64 = /^data:image\/(?:jpeg|png|webp);base64,([\s\S]+)$/.exec(full.data)?.[1];
  if (!b64 || !(aspect > 0) || full.width * full.height > FULL_PAGE_MAX_PIXELS) return null;
  try {
    const img = sharp(Buffer.from(b64, "base64"), { limitInputPixels: FULL_PAGE_MAX_PIXELS });
    const { width, height } = await img.metadata();
    if (!width || !height) return null;
    const top = img.extract({ left: 0, top: 0, width, height: Math.min(height, Math.round(width * aspect)) });
    // PSI's own captures are low quality; step down until the crop fits the screenshot fact.
    let uri = "";
    for (const quality of [60, 45, 30, 20]) {
      uri = `data:image/jpeg;base64,${(await top.clone().jpeg({ quality }).toBuffer()).toString("base64")}`;
      if (uri.length <= SCREENSHOT_FACT_MAX) break;
    }
    return uri;
  } catch {
    return null;
  }
}

// The image the room reads. Google's first-screen screenshot can catch a page drawn by JavaScript
// still on its loading screen, so for an empty app shell the room reads the first screen of the
// full-page capture instead, taken after the page settled, once the render confirmed it; failing that,
// the first-screen shot.
export type ScreenshotSource = "final" | "first_screen" | "final_may_show_loading";
export async function designScreenshot(psi: Extract<PsiResult, { ok: true }>, render: RenderOutcome | undefined): Promise<{ uri: string; source: ScreenshotSource } | null> {
  if (!psi.screenshot) return null;
  if (render?.status !== "rendered") return { uri: psi.screenshot, source: "final" }; // a failed render runs as with no renderer
  let crop: string | null = null;
  if (psi.fullPageScreenshot) {
    const meta = await sharp(Buffer.from(psi.screenshot.replace(/^data:[^,]*,/, ""), "base64"))
      .metadata()
      .catch(() => null);
    if (meta?.width && meta.height) crop = await firstScreenCrop(psi.fullPageScreenshot, meta.height / meta.width);
  }
  return crop ? { uri: crop, source: "first_screen" } : { uri: psi.screenshot, source: "final_may_show_loading" };
}

// The second-order "looks" from Anthropic's frontend-design skill (idea source only).
export function paletteLook(p: { hex: string; share: number; l: number; c: number; h: number }[]): string | null {
  const bg = p[0];
  const accents = p.filter((s) => s.c >= 0.12 && s.share >= 0.005);
  if (bg.share >= 0.35 && differenceCiede2000()(bg.hex, "#f4f1ea") < 6 && accents.some((a) => differenceCiede2000()(a.hex, "#d97757") < 15))
    return "cream background with a terracotta accent";
  if (bg.share >= 0.5 && bg.l < 0.22 && accents.length === 1) {
    const h = accents[0].h;
    if (h >= 110 && h <= 150) return "near-black with one acid-green accent";
    if (h >= 20 && h <= 45) return "near-black with one vermilion accent";
  }
  const top = accents[0];
  // From 270: blues such as #4281eb (260) and Tailwind's blue-500 to 700 (260 to 265) are not purple; indigo starts at 277.
  if (top && top.h >= 270 && top.h <= 310) return "purple-dominant accent";
  return null;
}

// ---------------------------------------------------------------------------------------------
// collect
// ---------------------------------------------------------------------------------------------

export async function collectDesign(ctx: PageContext): Promise<Fact[]> {
  const facts: Fact[] = [];
  const add = (id: string, value: FactValue, source: FactSource, label: string, evidence?: string | null) =>
    facts.push({ id: `dslop.${id}`, value, source, label, ...(evidence ? { evidence: evidence.slice(0, 300) } : {}) });

  const html = ctx.renderedHtml ?? ctx.html; // the page as a visitor's browser shows it, when a render ran
  const $ = load(html);
  const host = (() => {
    try {
      return new URL(ctx.finalUrl).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();

  // V1 and V3 run first and on everything: markers are the most certain facts.
  const headerLines = [ctx.headers, ...ctx.redirects.map((r) => r.headers)].flatMap((h) => Object.entries(h).map(([k, v]) => `${k.toLowerCase()}: ${v}`));
  const cookies = [...ctx.setCookies, ...ctx.redirects.flatMap((r) => r.setCookies)];
  const generators = $("meta")
    .filter((_, el) => ($(el).attr("name") ?? "").toLowerCase() === "generator")
    .map((_, el) => ($(el).attr("content") ?? "").trim())
    .get()
    .filter(Boolean);
  const builders = detectBuilders({ html, generators, headerLines, cookies, host });
  const ai = builders.find((b) => b.ai);
  const nocode = builders.find((b) => !b.ai);
  add("ai_builder", ai?.builder ?? null, "derived", "AI app builder named by its own markers", ai?.markers[0].evidence);
  add("ai_builder_confidence", ai?.confidence ?? null, "derived", "AI builder marker strength");
  add("ai_builder_markers", ai?.markers.map((m) => m.label) ?? [], "derived", "AI builder markers found");
  add("site_builder", nocode?.builder ?? null, "derived", "Website builder named by its own markers", nocode?.markers[0].evidence);
  add("site_builder_markers", nocode?.markers.map((m) => m.label) ?? [], "derived", "Website builder markers found");

  // V2: builder and starter defaults left in production.
  const meta = (key: string) =>
    $("meta")
      .filter((_, el) => [$(el).attr("name"), $(el).attr("property")].some((a) => (a ?? "").toLowerCase() === key))
      .first()
      .attr("content")
      ?.trim() ?? "";
  const defaults: string[] = [];
  const defaultEvidence: string[] = [];
  const flag = (what: string, evidence: string) => {
    defaults.push(what);
    defaultEvidence.push(evidence);
  };
  const badge = T.BADGE_RE.exec(html)?.[0];
  if (badge) flag("builder badge", badge);
  const share = [meta("og:image"), meta("twitter:image")].find((u) => u && T.BUILDER_SHARE_IMAGE_RE.test(u));
  if (share) flag("builder's default share image", share);
  const titles = [$("title").first().text().trim(), meta("og:title"), meta("twitter:title"), $("h1").first().text().trim()];
  for (const t of titles) {
    const d = t && T.DEFAULT_TITLES.find((x) => x.re.test(t));
    if (d && !defaults.includes(d.label)) flag(d.label, t);
  }
  for (const t of [meta("description"), meta("og:description"), meta("twitter:description")]) {
    const d = t && T.DEFAULT_DESCRIPTIONS.find((x) => x.re.test(t));
    if (d && !defaults.includes(d.label)) flag(d.label, t);
  }
  if (/^@lovable(_dev)?$/i.test(meta("twitter:site"))) flag("builder's Twitter account on share cards", meta("twitter:site"));
  const favicon = ctx.resources.icons.find((u) => T.DEFAULT_FAVICON_RE.test(u));
  if (favicon) flag("starter template's default site icon", favicon);
  add("builder_defaults", defaults, "html", "Builder or starter defaults still visible", defaultEvidence[0]);
  add("builder_defaults_evidence", defaultEvidence.slice(0, 3).map((e) => e.slice(0, 200)), "html", "What the defaults look like");

  // V20: coverage. Read inline styles, then the first stylesheets the page links.
  const css = emptyCss();
  $("style").each((_, el) => addCss(css, $(el).text(), ctx.finalUrl));
  const inlineBytes = css.bytes;
  const linked = ctx.resources.stylesheets.filter((u) => !/fonts\.(googleapis|bunny)\.net|fonts\.googleapis\.com/.test(u));
  const attempted = linked.slice(0, MAX_SHEETS);
  const outcomes = await Promise.all(attempted.map((u) => ctx.fetcher.get(u, { kind: "stylesheet" })));
  let sheetsRead = 0;
  const sheetProblems: string[] = [];
  outcomes.forEach((o) => {
    if (o.ok && o.res.status === 200 && !/^\s*</.test(o.res.body.subarray(0, 64).toString("latin1"))) {
      sheetsRead++;
      addCss(css, o.res.text(), o.res.url);
    } else sheetProblems.push(o.ok ? `HTTP ${o.res.status}` : o.error);
  });
  $("script, style, noscript, template").remove();
  const bodyText = $("body").text().replace(/\s+/g, " ").trim();
  const shell = bodyText.length < SHELL_TEXT_CHARS;
  const botWall =
    bodyText.length < 1500 && /just a moment|attention required|access denied|verify (that )?you are (a )?human|\bcaptcha\b|are you a robot|enable javascript and cookies/i.test(`${$("title").text()} ${bodyText}`);
  const capHit = sheetProblems.includes("cap_reached");
  const sheetsLow = attempted.length > 0 && sheetsRead < Math.ceil(attempted.length / 2);
  const reason = botWall
    ? "The site answered with a bot check instead of its page, so the design could not be read."
    : capHit
      ? "The audit's stylesheet limit was reached before this page's styles were read."
      : sheetsLow
        ? `Only ${sheetsRead} of ${attempted.length} linked stylesheets could be read (${[...new Set(sheetProblems)].join(", ")}).`
        : shell && css.bytes === 0
          ? "The page is drawn by JavaScript and its server HTML carries no styles, so there was nothing to inspect."
          : null;
  add("coverage", reason ? "low" : "ok", "derived", "Could the design be inspected (V20)", reason);
  add("stylesheets_linked", linked.length, "html", "Stylesheets the page links");
  add("stylesheets_read", sheetsRead, "stylesheet", `Stylesheets read (first ${MAX_SHEETS} at most)`);
  add("css_bytes", css.bytes, "stylesheet", "Characters of CSS read, inline and linked");
  add("inline_css_bytes", inlineBytes, "html", "Characters of inline CSS");
  add("body_text_chars", bodyText.length, "html", "Characters of visible text in the server HTML");
  add("client_shell", shell, "html", "Page content drawn by JavaScript (no text in the server HTML)");

  // V17 does not depend on HTML or CSS coverage.
  const psi = await ctx.psi;
  const shot = psi.ok ? await designScreenshot(psi, ctx.render) : null;
  const cropped = shot?.source === "first_screen";
  let shotStatus: string = psi.ok ? (shot ? "ok" : "missing") : psi.reason;
  if (shot) {
    const palette = screenshotPalette(shot.uri);
    if (!palette) shotStatus = "decode_failed";
    else {
      add("screenshot_palette", palette.slice(0, 8).map((p) => `${p.hex} ${pct(p.share)}`), "psi", cropped ? "First-screen colours from Google's full-page capture, after the page finished loading" : "First-screen colours from Google's screenshot");
      add("screenshot_look", paletteLook(palette), "derived", "Default palette look on the first screen (V17)");
      if (shot.uri.length <= SCREENSHOT_FACT_MAX) add("screenshot", shot.uri, "psi", cropped ? CROP_LABEL : "First-screen screenshot (Google PageSpeed Insights)");
    }
  }
  add("screenshot_status", shotStatus, "psi", "First-screen screenshot");
  // Only for a page drawn by JavaScript, so every other page keeps exactly the facts it had.
  if (shot && shot.source !== "final") add("screenshot_source", shot.source, "psi", cropped ? CROP_LABEL : "Google's first-screen screenshot, which may show a loading screen");

  if (reason) return facts; // V20 suppresses V4 to V16, V21, V22 (and the V14 cluster built on them)

  const tokens = classTokens($);
  const allTokens = tokens.flat();
  const bySelector = new Map<string, Decl[]>();
  for (const d of css.decls) bySelector.set(d.selector, [...(bySelector.get(d.selector) ?? []), d]);
  const customProps = new Map<string, string[]>();
  for (const d of css.decls) if (d.prop.startsWith("--")) customProps.set(d.prop.slice(2), [...(customProps.get(d.prop.slice(2)) ?? []), d.value]);

  // V4 and V5: typefaces and brand identity.
  const googleFams = $("link[href]")
    .map((_, el) => $(el).attr("href") ?? "")
    .get()
    .filter((h) => /fonts\.(googleapis|bunny)\.(com|net)/.test(h))
    .flatMap(googleFamilies);
  const declared = new Set<string>(googleFams);
  for (const d of css.decls)
    if (d.prop === "font-family" || (d.prop.startsWith("--font") && /[a-z]/i.test(d.value) && !/weight|size|feature|variation/.test(d.prop)))
    {
      // Only the first face of a stack is the chosen one; Roboto after system-ui is a fallback.
      const f = normFamily(splitTop(d.value)[0] ?? "");
      if (f && !T.GENERIC_FONTS.has(f) && !T.ICON_FONTS_RE.test(f) && !/^\d|^var\(/.test(f)) declared.add(f);
    }
  const faceFamilies = css.fontFaces.map((ff) => ({ family: normFamily(ff.family), src: ff.src }));
  for (const ff of faceFamilies) if (ff.family && !T.ICON_FONTS_RE.test(ff.family)) declared.add(ff.family);
  const brandFonts = [
    ...new Set(
      faceFamilies
        .filter((ff) => ff.family && !T.FREE_FONTS.has(ff.family) && !/^noto /.test(ff.family) && !T.GENERIC_FONTS.has(ff.family) && !T.ICON_FONTS_RE.test(ff.family) && !/gstatic|googleapis|bunny\.net/.test(ff.src))
        .map((ff) => ff.family as string),
    ),
  ];
  const families = [...declared];
  const defaultOnly = families.length > 0 && families.every((f) => T.OVERUSED_FONTS.includes(f)) ? families.join(", ") : null;
  add("font_families", families.slice(0, 10), "stylesheet", "Typefaces named in the CSS and font links");
  add("default_only_font", defaultOnly, "derived", "Only an overused default typeface (V4)");
  add("brand_fonts", brandFonts.slice(0, 5), "stylesheet", "Own typefaces (self-hosted, not a stock free face)");
  const prefixCounts = new Map<string, Set<string>>();
  for (const name of customProps.keys()) {
    const prefix = name.split("-")[0].toLowerCase();
    if (/^[a-z][a-z0-9]{1,11}$/.test(prefix) && !T.LIBRARY_TOKEN_PREFIXES.has(prefix)) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? new Set()).add(name));
  }
  const brandPrefixes = [...prefixCounts.entries()].filter(([, s]) => s.size >= 8).map(([p]) => `--${p}-`);
  add("brand_token_prefixes", brandPrefixes.slice(0, 5), "stylesheet", "Own design-token namespaces");

  // V6: Tailwind's default accent at its exact default value.
  const famRe = new RegExp(`^(?:bg|text|from|via|to|border|ring|fill|stroke|outline|decoration|shadow|accent|caret|divide)-(${T.CHROMATIC_FAMILIES})-(\\d{2,3})(?:/\\d+)?$`);
  const htmlFams = allTokens.map((t) => famRe.exec(t)?.[1]).filter((f): f is string => !!f);
  const cssUtil = new Set<string>();
  for (const d of css.decls) for (const m of d.selector.matchAll(/\.((?:[\w-]*\\:)*)((?:bg|text|from|via|to|border|ring|fill|stroke)-[a-z]+-\d{2,3})\b/g)) cssUtil.add(m[2]);
  const cssFams = [...cssUtil].map((u) => famRe.exec(u)?.[1]).filter((f): f is string => !!f);
  const famUses = htmlFams.length ? htmlFams : cssFams;
  const defaultHexes = new Set([...Object.values(T.TAILWIND_V3_ACCENTS), ...Object.values(T.TAILWIND_V4_ACCENTS).map((v) => formatHex(colour(v) as Color))]);
  const modified = new Set<string>();
  for (const [name, values] of customProps) {
    const m = /^color-(indigo|violet|purple)-(\d{3})$/.exec(name);
    if (m && T.TAILWIND_V4_ACCENTS[`${m[1]}-${m[2]}`] && values.some((v) => normCssValue(v) !== normCssValue(T.TAILWIND_V4_ACCENTS[`${m[1]}-${m[2]}`]))) modified.add(m[1]);
  }
  for (const d of css.decls) {
    const m = /\.(?:[\w-]*\\:)*(?:bg|text|border|from|to|via|ring|fill|stroke)-(indigo|violet|purple)-(\d{3})\b/.exec(d.selector);
    const c = m && colours(d.value)[0];
    if (m && c && T.TAILWIND_V3_ACCENTS[`${m[1]}-${m[2]}`] && !defaultHexes.has(formatHex(c))) modified.add(m[1]);
  }
  const accentDom = dominant(famUses);
  let defaultAccent: string | null = null;
  let accentEvidence: string | null = null;
  if (accentDom && (T.ACCENT_FAMILIES as readonly string[]).includes(accentDom.value) && !modified.has(accentDom.value) && accentDom.count >= 3 && accentDom.share >= 0.5) {
    defaultAccent = `Tailwind's default ${accentDom.value} on ${accentDom.count} of ${accentDom.total} coloured ${htmlFams.length ? "elements" : "styles"} (${pct(accentDom.share)})`;
    accentEvidence = allTokens.find((t) => famRe.exec(t)?.[1] === accentDom.value) ?? [...cssUtil].find((u) => u.includes(`-${accentDom.value}-`)) ?? null;
  }
  for (const tok of ["primary", "accent", "brand", "color-primary"]) {
    if (defaultAccent) break;
    for (const v of customProps.get(tok) ?? []) {
      const raw = normCssValue(v);
      const c = /^[\d.]+ [\d.]+% [\d.]+%$/.test(raw) ? colour(`hsl(${raw})`) : colour(v.trim());
      if (c && [...defaultHexes].some((h) => differenceCiede2000()(c, h) < 2)) {
        defaultAccent = `Your --${tok} colour is one of Tailwind's default indigo, violet or purple shades`;
        accentEvidence = `--${tok}: ${v.trim()}`;
        break;
      }
    }
  }
  add("default_accent", defaultAccent, "derived", "Tailwind default accent left unchanged (V6)", accentEvidence);

  // V7: shadcn/ui tokens at default values, and unused sidebar or chart families.
  const shadcnPresent = T.SHADCN_MARKER_TOKENS.some((t) => customProps.has(t));
  const matched = Object.keys(T.SHADCN_DEFAULTS).filter((t) => (customProps.get(t) ?? []).some((v) => T.SHADCN_DEFAULTS[t].includes(normCssValue(v))));
  const unused: string[] = [];
  if (!shell) {
    if ([...customProps.keys()].some((k) => k.startsWith("sidebar")) && !$('[data-sidebar], aside, [class*="sidebar"]').length) unused.push("sidebar");
    if (customProps.has("chart-1") && !$('canvas, [class*="chart"], [class*="recharts"]').length) unused.push("chart");
  }
  add("shadcn_tokens", shadcnPresent, "stylesheet", "shadcn/ui colour tokens present");
  add("shadcn_default_tokens", shadcnPresent ? matched.length : 0, "stylesheet", `shadcn/ui tokens at their default values (of ${Object.keys(T.SHADCN_DEFAULTS).length} checked)`, matched[0] ? `--${matched[0]}: ${customProps.get(matched[0])?.[0]}` : null);
  add("shadcn_unused_families", shadcnPresent ? (shell ? null : unused) : [], "derived", "shadcn/ui token families the page does not use");
  const shadcnDefault = shadcnPresent && (matched.length >= 4 || unused.length > 0);

  // V8: purple gradients and gradient text, unless the site's own tokens declare that hue.
  let purpleGradients = 0;
  let gradientText = 0;
  let gradientEvidence: string | null = null;
  for (const d of css.decls)
    if (/gradient\(/.test(d.value) && !d.prop.startsWith("--color-") && colours(d.value).some(isPurple)) {
      purpleGradients++;
      gradientEvidence ??= `${d.prop}: ${d.value}`;
    }
  for (const [, decls] of bySelector)
    if (decls.some((d) => /background-clip$/.test(d.prop) && /text/.test(d.value)) && decls.some((d) => /gradient\(/.test(d.value))) gradientText++;
  for (const t of tokens) {
    if (t.some((x) => /^from-(purple|violet|indigo|fuchsia)-\d+/.test(x)) && t.some((x) => /^to-(purple|violet|indigo|blue|pink|fuchsia)-\d+/.test(x))) {
      purpleGradients++;
      gradientEvidence ??= t.filter((x) => /^(from|to)-/.test(x)).join(" ");
    }
    if (t.includes("bg-clip-text") && t.some((x) => /^bg-(gradient|linear)-to-/.test(x))) gradientText++;
  }
  const brandPurple = [...customProps.entries()].some(
    ([name, values]) => !/^(color-[a-z]+-\d+|tw-|chart-|sidebar)/.test(name) && values.some((v) => colours(v).some(isPurple) || (/^[\d.]+ [\d.]+% [\d.]+%$/.test(normCssValue(v)) && isPurple(colour(`hsl(${normCssValue(v)})`) as Color))),
  );
  add("purple_gradients", purpleGradients, "stylesheet", "Purple or violet gradients (V8)", gradientEvidence);
  add("gradient_text", gradientText, "stylesheet", "Headings filled with a gradient (V8)");
  add("brand_purple_token", brandPurple, "stylesheet", "The site's own colour tokens declare a purple");

  // V9: glow and halo decoration.
  let glows = 0;
  let glowEvidence: string | null = null;
  for (const d of css.decls) {
    if (d.prop === "box-shadow" || d.prop === "text-shadow")
      for (const part of splitTop(d.value)) {
        const m = /^(?:inset\s+)?(-?[\d.]+)(?:px|rem|em)?\s+(-?[\d.]+)(?:px|rem|em)?\s+([\d.]+)(?:px|rem|em)/.exec(part);
        if (m && Number(m[1]) === 0 && Number(m[2]) === 0 && Number(m[3]) > 0 && colours(part).some(isChromatic)) {
          glows++;
          glowEvidence ??= `${d.prop}: ${d.value}`;
        }
      }
    if (/radial-gradient\(/.test(d.value) && colours(d.value).some(isChromatic) && /transparent|,\s*0\)|\/\s*0%?\)/.test(d.value)) {
      glows++;
      glowEvidence ??= `${d.prop}: ${d.value}`;
    }
    if (/linear-gradient\([^;]*1px,\s*transparent 1px/.test(d.value) && colours(d.value).some(isChromatic)) {
      glows++;
      glowEvidence ??= `${d.prop}: ${d.value}`;
    }
  }
  glows += allTokens.filter((t) => /^shadow-(indigo|purple|violet|blue|cyan|pink|fuchsia|sky)-\d+/.test(t)).length;
  add("glow_decoration", glows, "stylesheet", "Coloured glows, halos and grid-line backgrounds (V9)", glowEvidence);

  // V10: template layout skeleton, approximated from the HTML outline ("possible" only).
  const layout: string[] = [];
  if (!shell) {
    let iconCards = false;
    let pricing = false;
    $("div, ul, section").each((_, el) => {
      const kids = $(el).children();
      if (kids.length !== 3) return;
      const cards = kids.toArray().map((k) => $(k));
      if (
        !iconCards &&
        cards.every((c) => {
          const all = c.find("*").toArray();
          const icon = c.find('svg, i, img, [class*="icon"]').first().get(0);
          const head = c.find("h2, h3, h4").first().get(0);
          return !!icon && !!head && all.indexOf(icon) < all.indexOf(head) && c.text().length < 500;
        })
      )
        iconCards = true;
      if (!pricing && cards.every((c) => /[$€£¥]\s?\d/.test(c.text()) && c.text().length < 1500)) pricing = true;
    });
    if (iconCards) layout.push("a row of three icon cards");
    if (pricing) layout.push("three pricing tiers");
    if ($("details").length >= 3 || ($("[aria-expanded]").length >= 3 && /faq|frequently asked/i.test(bodyText))) layout.push("an FAQ accordion");
  }
  add("layout_pattern", shell ? null : layout, "html", "Template layout parts found in the HTML outline (V10, approximate)");

  // V11: hero eyebrow pill or tracked uppercase kicker directly above the H1.
  const h1 = $("h1").first();
  let eyebrow: string | null = null;
  let eyebrowForm: string | null = null;
  if (h1.length) {
    const prev = h1.prev().length ? h1.prev() : h1.parent().prev();
    const text = prev.text().replace(/\s+/g, " ").trim();
    if (prev.length && text.length > 0 && text.length < 40) {
      const cls = [prev.attr("class") ?? "", ...prev.find("[class]").map((_, e) => $(e).attr("class") ?? "").get()].join(" ");
      if (/rounded-full|\bpill\b|\bbadge\b|\bchip\b|eyebrow|kicker/i.test(cls)) [eyebrow, eyebrowForm] = [text, "pill"];
      else if (/font-mono|uppercase|tracking-(wide|wider|widest|\[)/.test(cls) || (text.length >= 3 && /[A-Z]{3}/.test(text) && text === text.toUpperCase()))
        [eyebrow, eyebrowForm] = [text, "caps"];
    }
  }
  add("hero_eyebrow", eyebrow, "html", "Small label directly above the headline (V11)", eyebrow);
  add("hero_eyebrow_form", eyebrowForm, "html", "Eyebrow form: pill or tracked capitals");

  // V12: card styling defaults.
  const cardTells: string[] = [];
  const sideTabHtml = tokens.filter((t) => t.some((x) => /^border-[ls]-(2|4|8|\[\d+px\])$/.test(x)) && t.some((x) => /^rounded/.test(x))).length;
  const sideTabCss = [...bySelector.values()].filter(
    (ds) => ds.some((d) => /^border-left(-width)?$/.test(d.prop) && /\b([3-9]|1\d)px\b/.test(d.value)) && ds.some((d) => d.prop === "border-radius" && !/^0/.test(d.value.trim())),
  ).length;
  if (sideTabHtml + sideTabCss >= 2) cardTells.push("thick coloured bar down one side of rounded cards");
  const classCounts = new Map<string, number>();
  $("[class]").each((_, el) => {
    const c = ($(el).attr("class") ?? "").trim();
    if (/(^|\s)border(\s|$)/.test(c) && /(^|\s)shadow-(lg|xl|2xl)(\s|$)/.test(c)) classCounts.set(c, (classCounts.get(c) ?? 0) + 1);
  });
  if ([...classCounts.values()].some((n) => n >= 3)) cardTells.push("hairline border with a wide soft shadow on every card");
  add("card_style_tells", cardTells, "html", "Card styling defaults (V12)");

  // V13: emoji as icons, sparkle icons, one stock icon set.
  const emojiIcons = $("nav a, nav li, header a, h2, h3, h4, button").filter((_, el) => EMOJI_RE.test($(el).text().slice(0, 6))).length;
  const sparkles =
    $("h1, h2, h3, button, a, nav").filter((_, el) => /✨/.test($(el).text())).length + $('[class*="lucide-sparkles"], [data-lucide="sparkles"], [class*="sparkle"]').length;
  const lucide = $('svg.lucide, svg[class*="lucide-"]').length;
  const fontAwesome = $('[class*="fa-"]').filter((_, el) => /(^|\s)fa[srlbd]?(\s|$)|fa-(solid|regular|brands)/.test($(el).attr("class") ?? "")).length;
  const faLinked = [...ctx.resources.stylesheets, ...ctx.resources.scripts].some((u) => /font-?awesome/i.test(u));
  const iconLibrary = lucide >= 3 ? "Lucide" : fontAwesome >= 3 || faLinked ? "Font Awesome" : null;
  add("emoji_icons", emojiIcons, "html", "Emoji used as menu, heading or button icons (V13)");
  add("sparkle_icons", sparkles, "html", "Sparkle 'AI' icons (V13)");
  add("icon_library", iconLibrary, "html", "Stock icon set in use", iconLibrary === "Lucide" ? "svg.lucide" : null);

  // V15: placeholder, broken or generically named images.
  let broken = 0;
  // Lazy loaders (data-src, data-lazy-src, data-original...) show a stand-in src until the real image loads.
  const lazyStandIns = new Set<string>();
  $("img").each((_, el) => {
    const img = $(el);
    const src = (img.attr("src") ?? "").trim();
    const lazy = Object.keys(img.attr() ?? {}).some((a) => /^data-(.*src.*|original|lazy|image)$/i.test(a));
    if ((!src || src === "#" || src === "about:blank") && !img.attr("srcset") && !lazy) broken++;
    if (lazy && src)
      try {
        lazyStandIns.add(new URL(src, ctx.finalUrl).href);
      } catch {}
  });
  const imageUrls = [
    ...ctx.resources.images,
    ...ctx.resources.icons,
    ...css.urls.map((u) => {
      try {
        return new URL(u.url, u.base).href;
      } catch {
        return "";
      }
    }),
  ].filter((u) => /^https?:/.test(u));
  const placeholders: string[] = [];
  const generic: string[] = [];
  const generator: string[] = [];
  for (const u of new Set(imageUrls)) {
    if (lazyStandIns.has(u)) continue;
    let url: URL;
    try {
      url = new URL(u);
    } catch {
      continue;
    }
    const path = (() => {
      try {
        return decodeURIComponent(url.pathname);
      } catch {
        return url.pathname;
      }
    })();
    if (T.PLACEHOLDER_HOST_RE.test(url.hostname) || T.PLACEHOLDER_FILE_RE.test(path)) placeholders.push(u);
    else if (T.GENERATOR_FILE_RE.test(path)) generator.push(u);
    else if (T.GENERIC_FILE_RE.test(path)) generic.push(u);
  }
  const heroScope = h1.length ? h1.closest("section, header, main > div, body > div") : $("body");
  const heroImg = (heroScope.find("img").first().attr("src") ?? $("img").first().attr("src") ?? "").trim();
  const heroAbs = (() => {
    try {
      return heroImg ? new URL(heroImg, ctx.finalUrl).href : "";
    } catch {
      return "";
    }
  })();
  const heroPlaceholder = !!heroAbs && placeholders.includes(heroAbs);
  add("placeholder_images", placeholders.slice(0, 5), "html", "Images from placeholder services or placeholder files (V15)", placeholders[0]);
  add("broken_images", broken, "html", "Image tags with no picture source (V15)");
  add("generic_image_names", generic.slice(0, 5), "html", "Images with generic file names such as image1.png (V15)", generic[0]);
  add("generator_image_names", generator.slice(0, 5), "html", "Images whose file names come from an image generator (V15)", generator[0]);
  add("hero_placeholder", heroPlaceholder, "html", "The first image near the headline is a placeholder");
  add("images_checked", new Set(imageUrls).size + $("img").length, "html", "Image sources checked");

  // V16: a hero illustration assembled from many basic shapes.
  let shapeMax: number | null = null;
  (heroScope.find("svg").length ? heroScope.find("svg") : $("svg").slice(0, 3)).each((_, el) => {
    const svg = $(el);
    const prims = svg.find("circle, rect, path, ellipse, polygon, polyline, line").length;
    const width = Number((svg.attr("viewBox") ?? "").trim().split(/[\s,]+/)[2] ?? svg.attr("width") ?? 0) || Number(svg.attr("width") ?? 0);
    if (prims >= 40 && width >= 200) shapeMax = Math.max(shapeMax ?? 0, prims);
  });
  add("shape_svg_primitives", shapeMax, "html", "Basic shapes in the hero drawing (V16)");

  // V19: motion defaults.
  const motion: string[] = [];
  const infiniteAnims = css.decls.filter((d) => (d.prop === "animation" || d.prop.startsWith("--animate")) && /infinite/.test(d.value));
  const usesKeyframe = (re: RegExp) => css.keyframes.some((k) => re.test(k.name) && infiniteAnims.some((d) => d.value.includes(k.name)));
  if (
    css.decls.some((d) => /timing-function|^transition$|^animation$|^--ease/.test(d.prop) && [...d.value.matchAll(/cubic-bezier\(([^)]*)\)/g)].some((m) => {
      const [, y1, , y2] = m[1].split(",").map(Number);
      return y1 > 1 || y1 < 0 || y2 > 1 || y2 < 0;
    }))
  )
    motion.push("bounce or elastic easing");
  if (usesKeyframe(/marquee|ticker|logos?|scroll-x|infinite-scroll/i) || allTokens.some((t) => /^animate-(marquee|scroll|infinite-scroll)/.test(t))) motion.push("logo row that scrolls sideways forever");
  if (allTokens.includes("animate-ping") || tokens.some((t) => t.includes("animate-pulse") && t.includes("rounded-full") && t.some((x) => /^[hw]-(1|1\.5|2|2\.5|3)$/.test(x)))) motion.push("pulsing dot");
  if (usesKeyframe(/blink|caret|cursor/i)) motion.push("fake blinking cursor");
  const fadeUps = $("section, [data-aos], [style]").filter((_, el) => {
    const e = $(el);
    return /fade-?up/i.test(e.attr("data-aos") ?? "") || /fade-?(in-?)?up|slide-?up/i.test(e.attr("class") ?? "") || /opacity:\s*0[;\s].*translateY\(/i.test(e.attr("style") ?? "");
  }).length;
  if (fadeUps >= 3) motion.push("fade-and-slide-up entrance on every section");
  add("motion_tells", motion, "stylesheet", "Motion defaults (V19)");

  // V21: uniformity (Impeccable monotonous-spacing idea; the dominance cut-offs are the app's own).
  const uniformity: string[] = [];
  const radiusCss = dominant(css.decls.filter((d) => d.prop === "border-radius").map((d) => normCssValue(d.value)).filter((v) => !/^(0|0px|50%|100%|9999px|999px|inherit|initial|unset|none)$|var\(|infinity/.test(v)));
  const radiusHtml = dominant(allTokens.filter((t) => /^rounded(-(sm|md|lg|xl|2xl|3xl|\[[^\]]+\]))?$/.test(t)));
  const shadowCss = dominant(css.decls.filter((d) => d.prop === "box-shadow").map((d) => normCssValue(d.value)).filter((v) => !/^(none|inherit|initial|unset)$|var\(|^0 0 0/.test(v)));
  const shadowHtml = dominant(allTokens.filter((t) => /^shadow(-(sm|md|lg|xl|2xl))?$/.test(t)));
  const gapHtml = dominant(allTokens.filter((t) => /^gap-(\d+|\[[^\]]+\])$/.test(t)));
  if (radiusHtml && radiusHtml.total >= 10 && radiusHtml.share >= 0.7) uniformity.push(`one corner radius (${radiusHtml.value}) on ${radiusHtml.count} of ${radiusHtml.total} rounded elements`);
  else if (radiusCss && radiusCss.total >= 8 && radiusCss.share >= 0.6) uniformity.push(`one corner radius (${radiusCss.value}) in ${radiusCss.count} of ${radiusCss.total} rules`);
  if (shadowHtml && shadowHtml.total >= 6 && shadowHtml.share >= 0.7) uniformity.push(`one shadow (${shadowHtml.value}) on ${shadowHtml.count} of ${shadowHtml.total} shadowed elements`);
  else if (shadowCss && shadowCss.total >= 5 && shadowCss.share >= 0.6) uniformity.push(`one shadow (${shadowCss.value.slice(0, 60)}) in ${shadowCss.count} of ${shadowCss.total} rules`);
  if (gapHtml && gapHtml.total >= 8 && gapHtml.share >= 0.7) uniformity.push(`one gap size (${gapHtml.value}) on ${gapHtml.count} of ${gapHtml.total} layouts`);
  add("uniformity", uniformity, "stylesheet", "One radius, shadow or gap used everywhere (V21)");

  // V22: 2026 template chrome.
  const chrome: string[] = [];
  if (h1.find('em, i, [class*="italic"]').length && families.some((f) => T.SERIF_DISPLAY_RE.test(f))) chrome.push("one headline word in italic serif");
  const leaves = $("body *").filter((_, el) => $(el).children().length === 0 && !$(el).closest("select, option, time, table").length);
  const leafTexts = leaves.map((_, el) => $(el).text().replace(/\s+/g, " ").trim()).get().filter((t) => t.length > 0 && t.length < 80);
  if (new Set(leafTexts.filter((t) => /^0[1-9](\.|\s*[·—–-]\s+\S.{0,30})?$/.test(t)).map((t) => t.slice(0, 2))).size >= 3) chrome.push("01 / 02 / 03 section labels");
  const buttonTexts = $('button, a[class*="btn"], a[class*="button"], [role="button"]').map((_, el) => $(el).text().trim()).get().filter(Boolean);
  const arrows = buttonTexts.filter((t) => /(→|->)$/.test(t)).length;
  if (arrows >= 3 && arrows / buttonTexts.length >= 0.6) chrome.push("an arrow on every button");
  if (leafTexts.filter((t) => /^[A-Z][A-Z0-9&' ]{1,20} — \S/.test(t)).length >= 2) chrome.push("'WORD — fragment' labels");
  if (leafTexts.filter((t) => (t.match(/ · /g) ?? []).length >= 2).length >= 2) chrome.push("'A · B · C' meta strings");
  add("template_chrome", chrome, "html", "2026 template chrome (V22)", leafTexts.find((t) => /^0[1-9]/.test(t) || / · .* · /.test(t)) ?? null);

  // V14 inputs: exact default values (core) and supporting tells; V5 is the offset.
  const core = [
    defaultOnly ? `${defaultOnly} as the only typeface` : null,
    defaultAccent ? "Tailwind's default accent colour" : null,
    shadcnDefault ? (unused.length ? `shadcn/ui tokens including unused ${unused.join(" and ")} colours` : "shadcn/ui colours at their defaults") : null,
    iconLibrary === "Lucide" ? "stock Lucide line icons" : null,
  ].filter((x): x is string => !!x);
  const supporting = [
    (purpleGradients > 0 && !brandPurple) || gradientText > 0 ? "purple or gradient-text headings" : null,
    glows >= 2 ? "coloured glows" : null,
    layout.length >= 2 || layout.includes("a row of three icon cards") ? `a common section order (${new Intl.ListFormat("en-GB").format(layout)})` : null,
    eyebrow ? "an eyebrow label above the headline" : null,
    cardTells.length ? "default card styling" : null,
    motion.length ? "default motion" : null,
    uniformity.length ? "one radius or shadow everywhere" : null,
    chrome.length ? "2026 template chrome" : null,
  ].filter((x): x is string => !!x);
  add("kit_core_signals", core, "derived", "Default-kit values left unchanged (V14 core)");
  add("kit_supporting_signals", supporting, "derived", "Supporting style tells (V14)");
  add("brand_signals", [...brandFonts.map((f) => `own typeface ${f}`), ...brandPrefixes.map((p) => `token system ${p}`)].slice(0, 5), "derived", "Brand-identity signals that offset the cluster (V5)");
  return facts;
}

// Speed rule tables (PLAN step 3 and its lift table). PSI supplies the numbers; these tables only
// say which Lighthouse audit feeds which repair target and how to word the fix.

import type { Effort, Impact, Severity, Target } from "@/lib/contracts";

// Core Web Vitals thresholds (good at or under, poor above). Google judges the 75th percentile of
// real visits; here they are applied to one lab run, and the card says so.
// Adapted from AgriciDaniel/claude-seo agents/seo-performance.md and
// addyosmani/web-quality-skills skills/core-web-vitals/SKILL.md, MIT.
export const LCP_MS = { good: 2500, poor: 4000 };
export const CLS = { good: 0.1, poor: 0.25 };
// Total Blocking Time is Lighthouse's lab stand-in for INP (INP needs real visits). Lighthouse's
// own mobile bands: 200 ms good, 600 ms poor.
export const TBT_MS = { good: 200, poor: 600 };
// Static fallbacks: "excessive DOM size (over 1,500 elements)", claude-seo, MIT.
export const DOM_ELEMENTS = { warn: 1500, high: 3000 };

export interface Metric {
  audit: string;
  fact: string;
  label: string;
  unit: "ms" | "unitless";
}

export const METRICS: Metric[] = [
  { audit: "largest-contentful-paint", fact: "psi.lcp_ms", label: "Largest Contentful Paint (lab)", unit: "ms" },
  { audit: "cumulative-layout-shift", fact: "psi.cls", label: "Cumulative Layout Shift (lab)", unit: "unitless" },
  { audit: "total-blocking-time", fact: "psi.tbt_ms", label: "Total Blocking Time (lab)", unit: "ms" },
  { audit: "first-contentful-paint", fact: "psi.fcp_ms", label: "First Contentful Paint (lab)", unit: "ms" },
  { audit: "speed-index", fact: "psi.speed_index_ms", label: "Speed Index (lab)", unit: "ms" },
];

export interface TargetAdvice {
  title: string;
  recommendation: string;
  effort: Effort;
  impact: Impact;
  learnMoreUrl?: string;
}

// One plain fix per target. Cause wording adapted from claude-seo (MIT) and the seo-audit plugin's
// on-page list (rewritten).
export const ADVICE: Partial<Record<Target, TargetAdvice>> = {
  render_blocking: {
    title: "Files in the page head hold up the first paint",
    recommendation: "Add defer to scripts in the page head and inline only the CSS the first screen needs.",
    effort: "half-day",
    impact: "high",
    learnMoreUrl: "https://web.dev/articles/render-blocking-resources",
  },
  image_weight: {
    title: "Images are heavier than they need to be",
    recommendation: "Serve images as WebP or AVIF at the size they are shown (srcset) and lazy-load those below the first screen.",
    effort: "hours",
    impact: "high",
    learnMoreUrl: "https://web.dev/articles/choose-the-right-image-format",
  },
  hero_image: {
    title: "The main image at the top loads slowly",
    recommendation: "Compress the top image, serve it as WebP or AVIF at the size shown, and give it fetchpriority=\"high\" instead of lazy-loading it.",
    effort: "hours",
    impact: "high",
    learnMoreUrl: "https://web.dev/articles/optimize-lcp",
  },
  hero_media: {
    title: "The video at the top delays the page",
    recommendation: "Show a poster image first and load the video only when the visitor presses play.",
    effort: "half-day",
    impact: "high",
  },
  server_response: {
    title: "The server is slow to send the first byte in Google's test",
    recommendation: "Cache the page HTML at your host or a CDN so the first byte arrives in under 0.8 seconds.",
    effort: "multi-day",
    impact: "high",
    learnMoreUrl: "https://web.dev/articles/optimize-ttfb",
  },
  third_party_scripts: {
    title: "Scripts from other companies slow the page down",
    recommendation: "Load chat, ad and tracking scripts after the page is usable, and remove any whose data nobody reads.",
    effort: "half-day",
    impact: "medium",
    learnMoreUrl: "https://web.dev/articles/optimizing-content-efficiency-loading-third-party-javascript",
  },
  font_loading: {
    title: "Text waits for web fonts before it shows",
    recommendation: "Add font-display: swap to your web fonts (or &display=swap to the Google Fonts link) and preload the main face.",
    effort: "hours",
    impact: "medium",
    learnMoreUrl: "https://web.dev/articles/font-best-practices",
  },
  caching: {
    title: "Static files are not cached for long",
    recommendation: "Set Cache-Control with a long max-age (a year) on versioned images, scripts and styles.",
    effort: "hours",
    impact: "medium",
    learnMoreUrl: "https://web.dev/articles/http-cache",
  },
  compression: {
    title: "Text files are sent without compression",
    recommendation: "Turn on gzip or Brotli compression for HTML, CSS and JavaScript at your host.",
    effort: "hours",
    impact: "medium",
  },
  http_version: {
    title: "The server uses HTTP/1.1, so the page's files download a few at a time",
    recommendation: "Turn on HTTP/2 at your host, or put the site behind a CDN that provides it. It is usually a setting, not a rebuild, and lets the browser fetch many files over one connection.",
    effort: "hours",
    impact: "medium",
  },
  layout_shift: {
    title: "Content jumps around while the page loads",
    recommendation: "Give images, embeds and ads a fixed width and height (or aspect-ratio) so the layout is reserved before they load.",
    effort: "hours",
    impact: "medium",
    learnMoreUrl: "https://web.dev/articles/optimize-cls",
  },
  dom_size: {
    title: "The page has a very large number of elements",
    recommendation: "Simplify the page: remove hidden sections and extra wrapper elements; phones slow down past about 1,500 elements.",
    effort: "multi-day",
    impact: "low",
    learnMoreUrl: "https://developer.chrome.com/docs/lighthouse/performance/dom-size",
  },
  javascript_weight: {
    title: "Too much JavaScript keeps the page busy on phones",
    recommendation: "Remove unused scripts and libraries, and split the rest so only what the first screen needs loads first.",
    effort: "multi-day",
    impact: "medium",
    learnMoreUrl: "https://web.dev/articles/reduce-javascript-payloads-with-code-splitting",
  },
  css_weight: {
    title: "Stylesheets carry a lot of unused CSS",
    recommendation: "Remove unused CSS rules and minify the stylesheets.",
    effort: "half-day",
    impact: "low",
  },
  console_errors: {
    title: "The browser reports errors or outdated features",
    recommendation: "Fix the errors shown in the browser console and replace deprecated browser features.",
    effort: "half-day",
    impact: "low",
  },
  mixed_content: {
    title: "Some files load over insecure http",
    recommendation: "Load every image, script and stylesheet over https.",
    effort: "hours",
    impact: "high",
  },
  https_redirect: {
    title: "The http address does not redirect to https",
    recommendation: "Redirect every http:// address to its https:// version.",
    effort: "hours",
    impact: "high",
  },
  redirects: {
    title: "Visitors pass through several redirects first",
    recommendation: "Link straight to the final address so visitors skip the extra redirect hops.",
    effort: "hours",
    impact: "low",
  },
  inline_css: {
    title: "Styles for the first screen are inlined in the page",
    recommendation: "Keep the inlined first-screen CSS: it lets the page paint without waiting for a stylesheet.",
    effort: "hours",
    impact: "medium",
  },
};

// Lighthouse audit id -> target. Lighthouse 13 renamed many performance audits to "-insight"
// ids, so both names are listed; an audit missing from a response is simply not measured.
// Severity for binary audits with no savings figure; savings-based audits use savingsSeverity.
// Security-header audits (csp-xss, has-hsts, clickjacking, origin isolation) are left to Shield,
// which reads the headers itself.
export const AUDIT_RULES: Record<string, { target: Target; severity: Severity }> = {
  "render-blocking-insight": { target: "render_blocking", severity: "medium" },
  "render-blocking-resources": { target: "render_blocking", severity: "medium" },
  "image-delivery-insight": { target: "image_weight", severity: "medium" },
  "uses-optimized-images": { target: "image_weight", severity: "medium" },
  "modern-image-formats": { target: "image_weight", severity: "medium" },
  "uses-responsive-images": { target: "image_weight", severity: "medium" },
  "offscreen-images": { target: "image_weight", severity: "low" },
  "efficient-animated-content": { target: "image_weight", severity: "medium" },
  "image-size-responsive": { target: "image_weight", severity: "low" },
  "lcp-discovery-insight": { target: "hero_image", severity: "medium" },
  "prioritize-lcp-image": { target: "hero_image", severity: "medium" },
  "document-latency-insight": { target: "server_response", severity: "medium" },
  "server-response-time": { target: "server_response", severity: "medium" },
  "modern-http-insight": { target: "http_version", severity: "low" },
  "uses-http2": { target: "http_version", severity: "low" },
  "uses-text-compression": { target: "compression", severity: "medium" },
  redirects: { target: "redirects", severity: "low" },
  "third-parties-insight": { target: "third_party_scripts", severity: "medium" },
  "third-party-summary": { target: "third_party_scripts", severity: "medium" },
  "font-display-insight": { target: "font_loading", severity: "low" },
  "font-display": { target: "font_loading", severity: "low" },
  "cache-insight": { target: "caching", severity: "low" },
  "uses-long-cache-ttl": { target: "caching", severity: "low" },
  "cls-culprits-insight": { target: "layout_shift", severity: "medium" },
  "layout-shifts": { target: "layout_shift", severity: "medium" },
  "unsized-images": { target: "layout_shift", severity: "low" },
  "dom-size-insight": { target: "dom_size", severity: "low" },
  "dom-size": { target: "dom_size", severity: "low" },
  "unused-javascript": { target: "javascript_weight", severity: "medium" },
  "legacy-javascript": { target: "javascript_weight", severity: "low" },
  "legacy-javascript-insight": { target: "javascript_weight", severity: "low" },
  "duplicated-javascript": { target: "javascript_weight", severity: "low" },
  "duplicated-javascript-insight": { target: "javascript_weight", severity: "low" },
  "unminified-javascript": { target: "javascript_weight", severity: "low" },
  "bootup-time": { target: "javascript_weight", severity: "medium" },
  "mainthread-work-breakdown": { target: "javascript_weight", severity: "low" },
  "forced-reflow-insight": { target: "javascript_weight", severity: "low" },
  "unused-css-rules": { target: "css_weight", severity: "low" },
  "unminified-css": { target: "css_weight", severity: "low" },
  "errors-in-console": { target: "console_errors", severity: "low" },
  deprecations: { target: "console_errors", severity: "low" },
  "inspector-issues": { target: "console_errors", severity: "low" },
  "is-on-https": { target: "mixed_content", severity: "high" },
  "redirects-http": { target: "https_redirect", severity: "medium" },
};

// The app's own bands for Lighthouse's estimated savings.
export function savingsSeverity(savingsMs: number | undefined, savingsBytes: number | undefined, base: Severity): Severity {
  const ms = savingsMs ?? 0;
  const bytes = savingsBytes ?? 0;
  if (ms >= 2000) return "high";
  if (ms >= 500 || bytes >= 250_000) return "medium";
  if (ms > 0 || bytes > 0) return "low";
  return base;
}

export const SPEED_SYSTEM = `You are the Speed room. You explain Google's Lighthouse lab results for a phone to a non-technical owner.
Rules: lab numbers come from one Lighthouse run on Google's test machine, not from real visitors; never say a fix will immediately improve real-visitor numbers. Never mention FID; interaction speed is INP, which needs real visits, and Total Blocking Time is its lab stand-in. Never treat any timing of the audit's own server as a speed measure.
Thresholds: LCP good at 2.5 s or less, poor above 4.0 s; CLS good at 0.1 or less, poor above 0.25; INP good at 200 ms or less, poor above 500 ms. Google judges the 75th percentile of real visits.
Usual causes: images without width and height, more than 1,500 elements on the page, slow server response (first byte after 0.8 s), large images, render-blocking scripts, extra redirects.
Total Blocking Time at or under 200 ms means taps are not slow: never say they are. A first paint under 1.8 s means visitors do not stare at a blank screen.`;

// The render-blocking fix when every file Lighthouse flagged is a stylesheet.
export const RENDER_BLOCKING_CSS =
  "The files holding up the first paint are stylesheets: inline the small amount of CSS the first screen needs and load the rest of the stylesheet after the page appears.";

// Render-blocking addresses kept per audit: at the cap the real count is unknown, so no number is stated.
export const RB_URL_CAP = 10;

// The render-blocking fix from what Google's test flagged (scripts are .js or .mjs addresses,
// every other address a stylesheet), else from the head scripts the HTML shows.
export function renderBlockingAdvice(urls: string[] | undefined, headScripts: number): string {
  if (urls?.length) {
    const s = urls.filter((u) => /\.m?js(?:$|[?#])/i.test(u)).length;
    const c = urls.length - s;
    const capped = urls.length >= RB_URL_CAP;
    // "the 3 script files", or at the cap just "the script files".
    const count = (n: number, word: string) => (capped ? `${word}s` : `${n} ${word}${n > 1 ? "s" : ""}`);
    if (s && c)
      return `Google's test flagged ${count(s, "script file")} and ${count(c, "stylesheet")} that hold up the first paint. Add defer to the script${s > 1 || capped ? "s" : ""}, and load the stylesheet${c > 1 || capped ? "s" : ""} after the CSS the first screen needs.`;
    if (!s) return RENDER_BLOCKING_CSS;
    return `Add defer to the ${count(s, "script file")} Google's test flagged, so the page can paint before ${s > 1 || capped ? "they run" : "it runs"}.`;
  }
  if (headScripts > 0)
    return `Add defer to the ${headScripts} script${headScripts > 1 ? "s" : ""} in the page head that load${headScripts > 1 ? "" : "s"} without it, so the page can paint first.`;
  return `Open PageSpeed Insights and read its "Render-blocking requests" list: it names the files to load later.`;
}

// The main-image fix from Lighthouse's discovery checklist and the timed element's snippet. A
// snippet is complete when it ends with ">" and holds no "…" (Lighthouse's own shortening); a clipped one ends with "...".
export function heroImageAdvice(failedParts: string[] | null, snippet: string | null, imageAudit: boolean): string {
  const complete = !!snippet && snippet.trimEnd().endsWith(">") && !snippet.includes("…");
  const hinted = !!snippet && /fetchpriority\s*=\s*["']?high/i.test(snippet);
  const out: string[] = [];
  if (failedParts?.includes("requestDiscoverable"))
    out.push("The main image is added by a script or a stylesheet, so the browser finds it late: put it in the page's HTML as a normal image, or preload it.");
  if (failedParts?.includes("eagerlyLoaded") || (!!snippet && /loading\s*=\s*["']?lazy/i.test(snippet)))
    out.push('Remove loading="lazy" from the main image, so the browser fetches it at once.');
  // Lighthouse's checklist, when present, decides the priority clause: a preload can carry the hint.
  if (failedParts ? failedParts.includes("priorityHinted") : complete && !hinted) out.push('Add fetchpriority="high" to the main image so the browser fetches it first.');
  else if (!failedParts && snippet && !complete && !hinted) out.push('Check that the main image has fetchpriority="high".');
  // A cut snippet may have lost the file's extension, so it cannot show the format is old; an intact src still can.
  const srcIntact = !!snippet && /\bsrc\s*=\s*"[^"…]+\.(?:jpe?g|png|gif)"/i.test(snippet);
  if (imageAudit && (!snippet || complete || srcIntact) && !/\.webp|\.avif|f_webp|f_auto|fm=webp|format=webp/i.test(snippet ?? "")) out.push("Serve it as WebP or AVIF at the size it is shown.");
  if (out.length) return out.join(" ");
  if (!snippet && !failedParts) return 'Check that the main image is in the HTML, is not lazy-loaded and has fetchpriority="high".';
  return "The main image is already in the HTML and marked high priority, so the wait is its size or what loads before it: see the other speed items.";
}

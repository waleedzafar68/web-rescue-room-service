// Access rule tables (PLAN step 5 and its lift table).

import type { Confidence, Effort, Impact, Severity, Target } from "@/lib/contracts";

// Severity by issue, adapted from addyosmani/web-quality-skills skills/accessibility/SKILL.md, MIT:
// critical for missing form labels, missing alt text and insufficient contrast; serious (high)
// for missing page language, a missing H1, non-descriptive link text, auto-playing media and
// skip links; moderate (medium) for skipped or empty headings, ARIA and landmark regions.
// Lighthouse accessibility audit id -> target and severity. Unlisted audits fall back by
// Lighthouse group (GROUP_TARGETS). title and recommendation replace the target's ADVICE wording
// where that wording would describe a different problem (a link-name mismatch is not a missing
// form label, a skipped heading level is not a missing H1).
export const LH_AUDITS: Record<string, { target: Target; severity: Severity; title?: string; recommendation?: string }> = {
  "color-contrast": { target: "colour_contrast", severity: "critical" },
  "link-in-text-block": {
    target: "colour_contrast",
    severity: "medium",
    title: "Links inside text stand out by colour alone",
    recommendation: "Underline links inside paragraphs (or make them bold), so people who cannot tell the colours apart can still find them.",
  },
  "image-alt": { target: "image_alt", severity: "critical" },
  "input-image-alt": { target: "image_alt", severity: "critical" },
  "role-img-alt": { target: "image_alt", severity: "critical" },
  "object-alt": { target: "image_alt", severity: "high" },
  "svg-img-alt": { target: "image_alt", severity: "high" },
  "image-redundant-alt": {
    target: "image_alt",
    severity: "low",
    title: "Some image descriptions just repeat the text next to them",
    recommendation: "Describe what the image shows, or use alt=\"\" when the text beside it already says the same thing.",
  },
  label: { target: "form_labels", severity: "critical" },
  "select-name": { target: "form_labels", severity: "critical" },
  "form-field-multiple-labels": {
    target: "form_labels",
    severity: "medium",
    title: "A form field has more than one label",
    recommendation: "Give each form field exactly one label, so a screen reader announces one clear name.",
  },
  "label-content-name-mismatch": {
    target: "button_names",
    severity: "low",
    title: "A link or button's hidden name does not match the words shown on it",
    recommendation: "Start the aria-label with the exact words shown on the link or button, so people using voice control can say what they see.",
  },
  "button-name": { target: "button_names", severity: "high" },
  "link-name": { target: "button_names", severity: "high" },
  "input-button-name": { target: "button_names", severity: "high" },
  "frame-title": {
    target: "button_names",
    severity: "medium",
    title: "An embedded frame (a map, video or form) has no title",
    recommendation: "Add a title attribute to each iframe that says what it contains, such as title=\"Map of our shop\".",
  },
  "html-has-lang": { target: "html_lang", severity: "high" },
  "html-lang-valid": { target: "html_lang", severity: "high" },
  "html-xml-lang-mismatch": { target: "html_lang", severity: "medium" },
  "valid-lang": { target: "html_lang", severity: "medium" },
  "heading-order": {
    target: "headings",
    severity: "medium",
    title: "Headings skip levels",
    recommendation: "Keep headings in order: an H2 under the H1, an H3 under an H2, without skipping a level; change the heading level, not just its size.",
  },
  "empty-heading": {
    target: "headings",
    severity: "medium",
    title: "A heading on the page is empty",
    recommendation: "Put words in every heading, or remove heading tags that only hold spacing or an icon.",
  },
  bypass: { target: "landmarks", severity: "high" },
  "skip-link": { target: "landmarks", severity: "high" },
  "landmark-one-main": { target: "landmarks", severity: "medium" },
  "meta-viewport": { target: "viewport", severity: "high" },
  "meta-refresh": { target: "meta_refresh", severity: "high" },
  tabindex: { target: "keyboard_access", severity: "medium" },
  accesskeys: { target: "keyboard_access", severity: "low" },
  "target-size": {
    target: "keyboard_access",
    severity: "medium",
    title: "Some buttons or links are too small or too close together to tap",
    recommendation: "Make tap targets at least 24 by 24 pixels, or leave more space between them.",
  },
  "video-caption": { target: "media_autoplay", severity: "high" },
  "identical-links-same-purpose": {
    target: "link_text",
    severity: "low",
    title: "Links with the same words go to different places",
    recommendation: "Give links that go to different pages different words, so visitors know where each one leads.",
  },
};

// shortcut: group fallback for audits not listed above; list an audit explicitly if its
// group's target reads wrong on the card.
export const GROUP_TARGETS: Record<string, Target> = {
  "a11y-color-contrast": "colour_contrast",
  "a11y-names-labels": "button_names",
  "a11y-navigation": "keyboard_access",
  "a11y-aria": "aria_usage",
  "a11y-language": "html_lang",
  "a11y-audio-video": "media_autoplay",
  "a11y-tables-lists": "aria_usage",
  "a11y-best-practices": "aria_usage",
};

export interface TargetAdvice {
  title: string;
  recommendation: string;
  effort: Effort;
  impact: Impact;
  learnMoreUrl?: string;
}

export const ADVICE: Partial<Record<Target, TargetAdvice>> = {
  colour_contrast: {
    title: "Some text is too faint to read against its background",
    recommendation:
      "Darken the low-contrast text to at least 4.5:1, enlarge it so the 3:1 rule applies, or fix only the muted grey; changing the brand colour itself is your call.",
    effort: "hours",
    impact: "high",
    learnMoreUrl: "https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html",
  },
  image_alt: {
    title: "Images have no text description for screen readers",
    recommendation: "Add an alt attribute to every image: a short description, or alt=\"\" for purely decorative ones.",
    effort: "hours",
    impact: "high",
    learnMoreUrl: "https://www.w3.org/WAI/tutorials/images/",
  },
  form_labels: {
    title: "Form fields have no label a screen reader can announce",
    recommendation: "Give every form field a visible <label for> (or an aria-label); placeholder text is not a label.",
    effort: "hours",
    impact: "high",
    learnMoreUrl: "https://www.w3.org/WAI/tutorials/forms/labels/",
  },
  button_names: {
    title: "Buttons or links have no name a screen reader can announce",
    recommendation: "Give icon-only buttons and links an aria-label that says what they do, such as \"Open menu\".",
    effort: "hours",
    impact: "high",
  },
  html_lang: {
    title: "The page does not declare its language",
    recommendation: "Add the page language to the html tag, for example <html lang=\"en\">.",
    effort: "hours",
    impact: "medium",
  },
  headings: {
    title: "The page has no clear main heading",
    recommendation: "Use exactly one H1 for the page's main heading, with H2 and H3 below it in order.",
    effort: "hours",
    impact: "medium",
  },
  landmarks: {
    title: "The page has no main landmark for keyboard and screen-reader users",
    recommendation: "Wrap the main content in a <main> element and add a \"Skip to content\" link at the top.",
    effort: "hours",
    impact: "medium",
  },
  viewport: {
    title: "The page blocks or lacks phone zoom settings",
    recommendation: "Use <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> and do not disable zoom.",
    effort: "hours",
    impact: "high",
  },
  meta_refresh: {
    title: "The page refreshes or redirects itself on a timer",
    recommendation: "Remove the timed meta refresh; use a normal server redirect or let the visitor choose when to move on.",
    effort: "hours",
    impact: "medium",
  },
  keyboard_access: {
    title: "Some controls may be hard to reach with a keyboard",
    recommendation: "Use real buttons and links for anything clickable and remove positive tabindex values so the tab order follows the page.",
    effort: "half-day",
    impact: "medium",
  },
  media_autoplay: {
    title: "Video or audio plays by itself without controls",
    recommendation: "Stop media from autoplaying with sound, and give every video play and pause controls.",
    effort: "hours",
    impact: "medium",
  },
  link_text: {
    title: "Links say \"click here\" or \"read more\" instead of where they go",
    recommendation: "Rewrite generic link text to name the destination, such as \"Read our pricing guide\".",
    effort: "hours",
    impact: "medium",
  },
  aria_usage: {
    title: "ARIA attributes on the page are used incorrectly",
    recommendation: "Fix or remove the ARIA attributes Lighthouse lists; native HTML elements need none.",
    effort: "half-day",
    impact: "medium",
  },
};

// WCAG principle per target, for the card's Perceivable / Operable / Understandable / Robust
// grouping (accessibility-review plugin structure, rewritten).
export const PRINCIPLE: Partial<Record<Target, "Perceivable" | "Operable" | "Understandable" | "Robust">> = {
  colour_contrast: "Perceivable",
  accent_colour: "Perceivable",
  image_alt: "Perceivable",
  headings: "Perceivable",
  media_autoplay: "Perceivable",
  viewport: "Perceivable",
  landmarks: "Operable",
  keyboard_access: "Operable",
  link_text: "Operable",
  meta_refresh: "Operable",
  html_lang: "Understandable",
  form_labels: "Understandable",
  button_names: "Robust",
  aria_usage: "Robust",
};

// Fallback score, adapted from Community-Access/accessibility-agents
// skills/kb-web-severity-scoring/SKILL.md, MIT: penalty = sum of severity weight x confidence
// factor; checks = max(findings + passed checks, 10); score = 100 - (penalty / checks) x 20.
// Grades A 90+, B 80+, C 70+, D 60+, F below.
export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 10, high: 5, medium: 2, low: 1, info: 0 };
export const CONFIDENCE_FACTOR: Record<Confidence, number> = { confirmed: 1, likely: 0.7, hypothesis: 0.4 };

export function fallbackScore(failed: { severity: Severity; confidence: Confidence }[], passed: number): { raw: number; checks: number; penalty: number } {
  const penalty = failed.reduce((n, f) => n + SEVERITY_WEIGHT[f.severity] * CONFIDENCE_FACTOR[f.confidence], 0);
  const checks = Math.max(failed.length + passed, 10);
  // The donor rounds; here the raw value goes to finalScore, which rounds down so 99.5 never
  // shows as a perfect 100.
  return { raw: Math.max(0, 100 - (penalty / checks) * 20), checks, penalty };
}

export function grade(score: number): string {
  return score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
}

// Generic link text, from Bhanunamikaze/Agentic-SEO-Skill scripts/a11y_seo_checker.py, MIT.
export const GENERIC_LINK_TEXT = /^(click here|here|read more|more|learn more)$/i;

export const COVERAGE_NOTE =
  "Automated checks catch the most common problems only: in published studies they found just over half of all issues by volume but could test only about a third of the accessibility rules (Deque), so a clean result does not mean the page works for everyone (WebAIM).";

// What a passive scan cannot test, said as an advisory finding so the room card and the reader see it
// (general WCAG practice), with this page's own counts from code. Shown whatever the score, never scored.
export function notTested(F: Record<string, { value: unknown }>): { title: string; recommendation: string; factIds: string[] } {
  const num = (id: string) => (typeof F[id]?.value === "number" ? (F[id].value as number) : 0);
  const list = (id: string) => (Array.isArray(F[id]?.value) ? (F[id].value as string[]) : []);
  const widgets = list("a11y.widgets");
  const links = num("a11y.link_count");
  const fields = num("a11y.form_field_count");
  const linkCheckIdle = list("a11y.lh_not_applicable").includes("link-in-text-block");
  const tester = F["a11y.axe_weight"] ? "The automated checks measure" : "Google's test measures"; // axe-core on a rendered app shell
  const joined = widgets.length > 1 ? `${widgets.slice(0, -1).join(", ")} and ${widgets.at(-1)}` : widgets[0];
  return {
    title: "Not tested here: keyboard order, screen-reader announcements, zoom, hover and outlines",
    recommendation: [
      "Keyboard: press Tab from the top of the page. Every link, button and field should be reached in a sensible order with a visible outline, and focus should never vanish into a closed menu or section.",
      widgets.length
        ? `Screen reader: this page has ${joined}. Whether each says its name and state when used (open or closed, which tab or slide is selected) was not tested.`
        : "Screen reader: what menus, tabs and sliders announce when used was not tested.",
      "Zoom: at 200% text size and 400% zoom nothing should be cut off, hidden or need sideways scrolling.",
      "Hover: anything that appears under the mouse should also appear on keyboard focus and close with Esc.",
      `Colour: ${tester} text contrast only. Whether ${links === 1 ? "the one link is" : links ? `the ${links} links are` : "links are"} underlined or told apart by colour alone${linkCheckIdle ? " (its link check did not apply to this page)" : ""}${fields ? `, whether the outline${fields === 1 ? " of the one form field stands" : `s of the ${fields} form fields stand`} out (3:1)` : ""}, and whether the page still reads in greyscale or a high-contrast mode were not tested.`,
    ].join(" "),
    factIds: ["a11y.psi_status", "a11y.lh_checks_passed", "a11y.axe_checks_passed", "a11y.widgets", "a11y.link_count", "a11y.form_field_count", ...(linkCheckIdle ? ["a11y.lh_not_applicable"] : [])].filter((id) => F[id]),
  };
}
export const THIN_HTML = {
  psiOk: "This page's HTML is almost empty until its scripts run, so the heading and main-landmark checks on it were skipped; Google's test, which loads the page in a browser, still stands.",
  psiDown: "This page's HTML is almost empty until its scripts run, so the heading and main-landmark checks on it were skipped, and with Google's test unavailable too no accessibility score is shown.",
};
// accessibility-agents, MIT.
export const CONFORMANCE_NOTE =
  "A score is not a conformance claim: only a finding-free review against every criterion at the target level supports \"conforms\".";
export const CONTRAST_NOTE =
  "Text over images, gradients or glows is not judged by the contrast check, and animations can distort it, so a clean contrast result is a floor, not proof.";

export const ACCESS_SYSTEM = `You are the Access room. You explain automated accessibility results to a non-technical owner.
Rules: these are machine checks; they catch common failures, not every barrier, and a clean result is not a conformance claim. Severity uses one ladder: critical, high, medium, low. Contrast fixes that touch a brand colour are the owner's call: offer a darker text variant, larger text, or fixing only the muted grey. Never claim a page "conforms" or "is accessible".`;

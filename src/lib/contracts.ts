// Frozen contracts shared by the core and every room. Room builders import from here and never
// edit this file. If a contract is genuinely wrong, raise it with the core owner instead of
// reshaping a type locally. Spec: docs/PLAN.md; guide for builders: docs/ARCHITECTURE.md.

import type { ZodType } from "zod";
import type { ModelId, ModelProfile, Role, Usage } from "./models";

// ---------------------------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------------------------

// Every card on screen, in screen order. Scout plus nine specialists collect facts from the page;
// the critic and the chair only deliberate over what the others produced.
export const ROOM_IDS = [
  "scout",
  "searchability",
  "speed",
  "shield",
  "access",
  "relevance",
  "content",
  "text-slop",
  "design-slop",
  "coach",
  "critic",
  "chair",
] as const;
export type RoomId = (typeof ROOM_IDS)[number];

// The ten rooms that implement the Room interface (collect, then interpret).
export type AuditRoomId = Exclude<RoomId, "critic" | "chair">;

// Plain-language card titles.
export const ROOM_TITLES: Record<RoomId, string> = {
  scout: "Scout",
  searchability: "Searchability",
  speed: "Speed",
  shield: "Shield",
  access: "Access",
  relevance: "Relevance",
  content: "Content",
  "text-slop": "Text slop detector",
  "design-slop": "Design slop detector",
  coach: "Benchmark coach",
  critic: "Critic",
  chair: "Chair",
};

// Each room may only emit facts whose id starts with one of its prefixes followed by a dot
// ("hdr.csp_missing" belongs to Shield). The pipeline drops any other fact and reports a
// contract_violation event, so two rooms can never collide on a fact id.
export const FACT_PREFIXES: Record<AuditRoomId, readonly string[]> = {
  scout: ["scout"],
  searchability: ["seo", "robots", "sitemap"],
  speed: ["psi", "speed"],
  shield: ["hdr", "cookie", "tls", "dns", "sec"],
  access: ["a11y"],
  relevance: ["rel"],
  content: ["content"],
  "text-slop": ["tslop"],
  "design-slop": ["dslop"],
  coach: ["coach"],
};

// ---------------------------------------------------------------------------------------------
// Closed vocabularies
// ---------------------------------------------------------------------------------------------

// The one severity ladder used by every room (PLAN: Critical / High / Medium / Low everywhere,
// serious -> high, moderate -> medium, minor -> low). "info" is for stated facts such as
// "Built with Squarespace" that are not defects.
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

// Closed effort scale: 1 to 2 hours, half a day, several days.
export const EFFORTS = ["hours", "half-day", "multi-day"] as const;
export type Effort = (typeof EFFORTS)[number];
export const EFFORT_LABELS: Record<Effort, string> = {
  hours: "1 to 2 hours",
  "half-day": "Half a day",
  "multi-day": "Several days",
};

// Expected impact of doing the recommendation.
export const IMPACTS = ["high", "medium", "low"] as const;
export type Impact = (typeof IMPACTS)[number];

// measured: rests on facts the audit observed. not-measured: the check could not run (PSI down,
// page client-rendered), so it neither earns nor loses points. untested: a security check that
// could not run; never shown as a pass.
export const FINDING_STATUSES = ["measured", "not-measured", "untested"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

// Confidence label from the evidence rubric: confirmed = directly observed, likely, hypothesis.
export const CONFIDENCES = ["confirmed", "likely", "hypothesis"] as const;
export type Confidence = (typeof CONFIDENCES)[number];

// issue: something to fix. advisory: shown but never scored (word floors, em dashes, style tells).
// strength: "what's working" / "you already do this". needs-input: a claim only the owner can
// check or a number only the owner knows; the recommendation names the decision to make.
export const FINDING_KINDS = ["issue", "advisory", "strength", "needs-input"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

// What the recommendation does to its target. Conflict detection pairs opposite actions on one
// target (add vs remove, remove vs keep, change vs keep). "keep" means "leave this in place,
// it is needed", e.g. Searchability defending the analytics tag that Speed wants removed.
export const ACTIONS = ["add", "remove", "change", "keep"] as const;
export type Action = (typeof ACTIONS)[number];

// The closed target vocabulary. Every finding names exactly one target; code uses it to merge
// duplicates across rooms and to detect conflicts. Pick the most specific target that fits.
// The descriptions are shown to the LLM when a room asks it to choose a target.
export const TARGETS = {
  // Search and metadata
  title_tag: "The page <title>",
  meta_description: "The meta description",
  headings: "Heading structure: H1 count and heading order",
  canonical: "The canonical URL tag",
  robots_meta: "Robots meta tag or X-Robots-Tag (noindex, nofollow)",
  robots_txt: "robots.txt rules, including AI crawler access",
  sitemap: "The XML sitemap",
  structured_data: "JSON-LD and schema.org structured data",
  social_preview: "Open Graph and Twitter tags and the share image",
  html_lang: "The html lang attribute and hreflang tags",
  internal_links: "Internal links, including broken ones",
  link_text: "Link text that says where the link goes",
  image_alt: "Image alt text",
  redirects: "Redirects between apex and www and redirect chains",
  client_rendering: "Content or tags that appear only after JavaScript runs",
  llms_txt: "The llms.txt file",
  analytics_tag: "Analytics and measurement tags",
  location_pages: "Location or service landing pages, including near-duplicate ones",
  html_document: "The HTML file itself: its size, declared character encoding and repeated head tags",
  // Speed
  third_party_scripts: "Third-party scripts: ads, widgets, chat, trackers",
  render_blocking: "Scripts and stylesheets that block the first paint",
  javascript_weight: "JavaScript size and unused JavaScript",
  css_weight: "CSS size and unused CSS",
  inline_css: "Inlined critical CSS and inline styles",
  image_weight: "Image file size, format and dimensions, other than the hero",
  hero_image: "The main image at the top of the page",
  hero_media: "Video, animation or product demo at the top of the page",
  font_loading: "How web fonts load: preload, font-display, subsetting",
  server_response: "Server response time",
  caching: "Cache headers on static files",
  compression: "Text compression (gzip, brotli)",
  http_version: "The HTTP version the server speaks (HTTP/1.1, HTTP/2, HTTP/3)",
  layout_shift: "Layout shift while the page loads",
  dom_size: "Number of elements on the page",
  console_errors: "Browser console errors and deprecated browser APIs",
  // Security
  https_redirect: "Redirecting HTTP to HTTPS",
  hsts_header: "The Strict-Transport-Security header",
  csp_header: "The Content-Security-Policy header",
  framing_header: "X-Frame-Options or CSP frame-ancestors",
  nosniff_header: "The X-Content-Type-Options header",
  referrer_policy: "The Referrer-Policy header",
  permissions_policy: "The Permissions-Policy header",
  cross_origin_headers: "COOP, COEP, CORP and CORS headers",
  cookie_flags: "Cookie Secure, HttpOnly and SameSite flags",
  cookie_banner: "The cookie consent banner",
  subresource_integrity: "Subresource integrity on third-party scripts and stylesheets",
  mixed_content: "HTTP resources loaded by an HTTPS page",
  tls_certificate: "The TLS certificate: issuer, expiry, names",
  tls_protocol: "The negotiated TLS protocol version",
  email_dns: "SPF and DMARC records",
  dns_records: "CAA records and DNSSEC",
  security_txt: "The /.well-known/security.txt file",
  exposed_secrets: "Secret keys exposed in the page or the scripts it loads",
  server_banner: "Server and framework version headers",
  // Accessibility
  colour_contrast: "Text colour contrast",
  accent_colour: "The brand accent colour on buttons and links",
  form_labels: "Form field labels",
  button_names: "Buttons and links with no accessible name",
  landmarks: "Page landmarks (main, nav) and skip links",
  keyboard_access: "Keyboard access and visible focus",
  aria_usage: "ARIA attributes",
  media_autoplay: "Audio or video that plays by itself",
  viewport: "The viewport meta tag and zooming",
  meta_refresh: "Automatic page refresh or timed redirect",
  // Purpose and content
  page_purpose: "Whether the page matches what the site is for",
  page_intent: "Whether the page delivers what its title promises",
  headline: "The main headline and the line under it",
  body_copy: "The main body text",
  call_to_action: "Buttons and links asking the visitor to act",
  navigation: "Navigation labels and routing by audience",
  pricing_info: "Prices, fees, offers, and what a donation buys",
  contact_details: "Phone, address, opening hours and contact routes",
  bylines: "Author names, bios and article dates",
  policy_pages: "About, privacy, terms and editorial policy pages",
  freshness: "Visible dates and how recently the page changed",
  spelling: "Spelling and typos",
  sources: "Citations and sources for claims",
  testimonials: "Testimonials and reviews",
  proof_numbers: "Numbers, awards and claims offered as proof",
  team_section: "The team or people section",
  social_links: "Links to social profiles",
  site_search: "The site's own search box",
  // Text slop
  chatbot_text: "Leftover chatbot replies or chatbot citation markup",
  placeholder_text: "Template placeholders such as lorem ipsum or 'Your Company'",
  markdown_leftovers: "Markdown symbols visible in the rendered text",
  link_tracking_tags: "Chatbot tracking tags on links",
  stock_phrases: "Stock marketing phrases",
  image_metadata: "AI-generation labels in image metadata",
  // Design slop
  builder_defaults: "Website-builder badge, default title, share image or favicon left in place",
  component_kit: "UI kit defaults (colours, tokens, icons) left unchanged",
  typeface: "The typefaces in use",
  placeholder_images: "Placeholder, broken or generic images",
  icons: "Icons, and emoji used as icons",
  decoration: "Gradients, glows, shadows and card styling",
  page_layout: "Section order and layout pattern",
  motion: "Animations and motion",
  favicon: "The site icon",
  // Meta
  site_type: "What kind of site this is",
  audit_coverage: "Something the audit could not check (an environment limit, not a site defect)",
} as const;
export type Target = keyof typeof TARGETS;
export const TARGET_IDS = Object.keys(TARGETS) as Target[];

// Scout's closed list of site types: the ten categories that have a benchmark playbook, plus
// "other", which switches the coach to its shared checks.
export const SITE_TYPES = [
  "saas-software",
  "ecommerce-retail",
  "marketplace-travel-hospitality",
  "enterprise-corporate",
  "local-services",
  "publisher-media-blog",
  "nonprofit-charity",
  "government-public-sector",
  "education-edtech",
  "portfolio-agency",
  "other",
] as const;
export type SiteType = (typeof SITE_TYPES)[number];

// Sub-types exist only where a playbook branches on them.
export const SITE_SUBTYPES = {
  "education-edtech": ["platform", "institution"],
  "local-services": ["clinic", "trades", "restaurant", "salon-spa", "law-accounting"],
} as const;
export type SiteSubtype =
  | (typeof SITE_SUBTYPES)["education-edtech"][number]
  | (typeof SITE_SUBTYPES)["local-services"][number];

// ---------------------------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------------------------

// Any JSON-safe value. Prefer flat values (number, string, boolean, short string list).
export type FactValue = string | number | boolean | null | FactValue[] | { [key: string]: FactValue };

// Where a fact came from. "llm" is only for a per-item judgement a room's prompt returned
// (yes / partly / no with a quote); code still computes every score from it. "rendered" is the
// page after its JavaScript ran (PageContext.renderedHtml); the pipeline sets it for RENDERED_ROOMS,
// which emit "html", and Searchability, Shield and Speed set it on the facts they read from that page.
export type FactSource =
  | "html"
  | "rendered"
  | "headers"
  | "psi"
  | "robots"
  | "sitemap"
  | "stylesheet"
  | "script"
  | "image"
  | "linked-page"
  | "tls"
  | "dns"
  | "public-api"
  | "playbook"
  | "derived"
  | "llm";

// One established observation in the shared fact table. Ids are stable across runs so findings,
// the coach and the recorded run can refer to them: "<prefix>.<snake_case_name>", e.g.
// "hdr.csp_missing", "psi.lcp_ms", "seo.title_length". A fact never contains a secret value.
// Keep it under 150 KB serialised (the PSI screenshot is the only big one).
export interface Fact {
  id: string;
  value: FactValue;
  source: FactSource;
  // Short plain-language name for the UI, e.g. "Largest Contentful Paint (lab)".
  label?: string;
  // Verbatim quote of what was observed (page text, a header line), at most 300 characters.
  evidence?: string;
}

// ---------------------------------------------------------------------------------------------
// Findings and room results
// ---------------------------------------------------------------------------------------------

// One recommendation or observation a room raises. Every finding rests on at least one fact id
// that exists in the run's fact table; the code pre-pass drops findings that cite none.
export interface Finding {
  // "<room>.<slug>", stable for the same check across runs, e.g. "shield.csp_missing".
  id: string;
  room: AuditRoomId;
  kind: FindingKind;
  // Plain language for a non-technical owner, at most about 90 characters.
  title: string;
  severity: Severity;
  status: FindingStatus;
  confidence: Confidence;
  factIds: string[];
  target: Target;
  action: Action;
  effort: Effort;
  impact: Impact;
  // One concrete change in plain language. For needs-input, the decision the owner must make.
  recommendation: string;
  // Verbatim quotes (page text, header lines, exemplar quotes): at most 3, each at most 200
  // characters. Page quotes must be exact substrings of the page.
  evidence?: string[];
  // One remediation link, e.g. an MDN guide.
  learnMoreUrl?: string;
  // Targets that should be fixed before this one (the chair's dependency graph).
  dependsOn?: Target[];
  // Set only by the code pre-pass when it merges duplicates from several rooms.
  mergedFrom?: AuditRoomId[];
}

// Result of one check inside a score's working.
export type CheckResult = "pass" | "fail" | "partial" | "untested" | "not-measured" | "advisory";

// One line of a score's working: the check, its result, its signed contribution, its facts.
export interface ScoreLine {
  check: string;
  result: CheckResult;
  // Signed points: a deduction (-25), or points earned in a weighted sum. 0 when the check did
  // not run or is advisory.
  points: number;
  // Maximum points for weighted-sum scores.
  outOf?: number;
  factIds: string[];
}

// How a room reached its score, shown when the visitor expands the score.
export interface ScoreWorking {
  // One plain sentence: "Starts at 100; each missing header deducts the points shown."
  method: string;
  lines: ScoreLine[];
  // Present when the worst open finding capped the score (see src/lib/score.ts).
  cap?: { severity: Severity; max: number; findingId: string };
}

// Why a room ran with less than its full input. not_built is the stub state before a room is
// implemented.
export type DegradedReason =
  | "llm_unavailable"
  | "psi_unavailable"
  | "low_coverage"
  | "timeout"
  | "error"
  | "not_built";

// Scout's decision. The pipeline hands it to every other room.
export interface SiteTypeGuess {
  type: SiteType;
  subtype?: SiteSubtype;
  // Marketplaces only: more than one seller or host.
  multiVendor?: boolean;
  confidence: "high" | "medium" | "low";
  // The deciding signals in plain words ("LocalBusiness schema", "a tel: link"), up to three.
  signals: string[];
  // The second most likely type, shown so the visitor can switch.
  runnerUp?: SiteType;
}

// What a room hands back after interpreting its facts. Scores come from code only.
export interface RoomResult {
  room: AuditRoomId;
  // Headline score computed in code, or null when it could not be measured. Never from the LLM.
  score: number | null;
  // Top of the scale: 100 for most rooms, 3 for Relevance's 0-3 verdict, N for the coach's
  // "you match X of N patterns".
  outOf: number;
  // Optional letter grade computed in code (Shield's Observatory-style grade).
  grade?: string;
  // What the number is: "Google Lighthouse performance score (lab data)".
  scoreLabel: string;
  // Null when score is null.
  working: ScoreWorking | null;
  findings: Finding[];
  // Short plain-language caveats for the card ("What this scan cannot see").
  notes: string[];
  degraded?: { reason: DegradedReason; detail: string };
  // Scout only: its site-type decision.
  siteType?: SiteTypeGuess;
  // True when an LLM answer contributed to this result; false for a code-only result.
  usedLlm: boolean;
}

// ---------------------------------------------------------------------------------------------
// Page context: everything a room's collect step may use
// ---------------------------------------------------------------------------------------------

// The TLS session of the main page fetch: one ordinary handshake, nothing probed.
export interface TlsInfo {
  protocol: string | null; // "TLSv1.3"
  cipher: string | null;
  issuer: string | null; // issuer organisation or common name
  subject: string | null; // subject common name
  validFrom: string | null; // ISO date
  validTo: string | null; // ISO date
  altNames: string[]; // up to 20 DNS names
}

// One response in a redirect chain (the final response is not included).
export interface RedirectHop {
  url: string;
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
}

// Why a guarded fetch failed. blocked_url: scheme, port, credentials, IP literal, single-label or
// own host. blocked_address: the name resolved to a private, loopback, link-local, metadata or
// reserved address. dns: no address (fails closed). tls: certificate could not be verified.
export type FetchErrorCode =
  | "blocked_url"
  | "blocked_address"
  | "dns"
  | "timeout"
  | "too_many_redirects"
  | "tls"
  | "network"
  | "aborted";

// A response from safeFetch: the final hop after manual, re-checked redirects.
export interface SafeResponse {
  url: string; // final URL
  status: number;
  // Lower-case names; repeated headers joined ", ". Set-Cookie is in setCookies instead.
  headers: Record<string, string>;
  setCookies: string[];
  // Decoded (gzip, deflate, br) bytes, cut at the size cap. Empty for HEAD.
  body: Buffer;
  truncated: boolean;
  redirects: RedirectHop[];
  // TLS session of the final hop; null for http.
  tls: TlsInfo | null;
  // Body decoded as text using the charset from Content-Type or a meta tag, else UTF-8.
  text(): string;
}

// What a fetch through ctx.fetcher is for. It sets the Accept header, the size and time caps and
// the per-run count caps, and which URLs are allowed (see ARCHITECTURE.md, "Passive fetching").
export type ResourceKind =
  | "robots"
  | "sitemap"
  | "security_txt"
  | "llms_txt"
  | "favicon"
  | "stylesheet"
  | "script"
  | "image"
  | "page"
  | "other";

// Result of ctx.fetcher.get. Never throws. ok:true means an HTTP response arrived (any status).
export type FetchOutcome =
  | { ok: true; res: SafeResponse }
  | { ok: false; error: FetchErrorCode | "not_discovered" | "cap_reached"; detail: string };

// The shared, memoised fetcher for extra resources on or linked from the audited page. It always
// goes through safeFetch, only fetches what a browser or crawler visit would (well-known files,
// URLs the page or its stylesheets, robots.txt or sitemap link to, and the home page on the
// http/https and apex/www variants), caps counts and bytes per run, and shares results: two rooms
// asking for robots.txt cause one request.
export interface SiteFetcher {
  get(
    url: string,
    opts?: { kind?: ResourceKind; method?: "GET" | "HEAD" },
  ): Promise<FetchOutcome>;
  // Lets get() request links the rendered page shows, which an empty app shell's server HTML lacks.
  discover?(urls: string[]): void;
}

// Absolute http(s) URLs the main HTML references, de-duplicated, in document order.
export interface PageResources {
  stylesheets: string[];
  scripts: string[];
  images: string[]; // img src and srcset, picture source, video poster
  icons: string[]; // link rel=icon / apple-touch-icon
  links: string[]; // a[href], fragments removed
}

// PageSpeed Insights, trimmed to what rooms use. Category scores are Google's, 0 to 100.
export type PsiCategoryId = "performance" | "accessibility" | "best-practices" | "seo";

export interface PsiAudit {
  id: string;
  title: string;
  description: string; // Lighthouse's own text, may contain [Learn more](url) markdown
  score: number | null; // 0 to 1 as Lighthouse gives it; null for informative or manual audits
  scoreDisplayMode: string; // "numeric" | "binary" | "informative" | "notApplicable" | "manual" | "error" ...
  displayValue?: string;
  numericValue?: number;
  numericUnit?: string;
  savingsMs?: number;
  savingsBytes?: number;
  // First 10 detail rows, flattened to scalars; node columns become "<key>.snippet",
  // "<key>.selector", "<key>.nodeLabel", url columns stay strings. Rows of nested tables,
  // checklists and list sections are read as rows; no row carries a "type" key.
  items?: Record<string, string | number | boolean | null>[];
}

export type PsiResult =
  | {
      ok: true;
      strategy: "mobile";
      lighthouseVersion: string;
      requestedUrl: string;
      finalUrl: string;
      fetchTime: string;
      categories: Partial<
        Record<PsiCategoryId, { score: number | null; auditRefs: { id: string; weight: number; group?: string }[] }>
      >;
      audits: Record<string, PsiAudit>;
      // final-screenshot as a data:image/jpeg;base64 URI, or null.
      screenshot: string | null;
      // lighthouseResult.fullPageScreenshot.screenshot, taken after the page settled (a WebP data
      // URI from PSI today; JPEG, PNG or WebP accepted, at most 2 MB of text), or null.
      fullPageScreenshot: { data: string; width: number; height: number } | null;
      runWarnings: string[];
    }
  | {
      ok: false;
      // no_key: PSI_API_KEY unset. quota: 429. blocked: Lighthouse could not load the page
      // (FAILED_DOCUMENT_REQUEST and similar). timeout. error: anything else.
      // skipped: a deep audit ran Google's test on its key pages only.
      reason: "no_key" | "quota" | "blocked" | "timeout" | "error" | "skipped";
      // Plain-language, safe to show.
      detail: string;
    };

// The JavaScript render of an empty app shell (src/lib/collect/render.ts). not-needed: the server
// HTML has real text. failed: reason in plain words, "renderer unavailable" when Chromium is missing
// or RENDER_JS=0 (the audit then runs exactly as without a renderer). ms: time spent rendering.
// contentVisibleMs: from navigation start until the page first showed 50 or more words, when it did.
// axe: axe-core's checks of the rendered page, null when they failed or did not fit the time limit.
export type RenderOutcome =
  | { status: "rendered"; ms: number; contentVisibleMs?: number; axe?: AxeSummary | null }
  | { status: "not-needed" }
  | { status: "failed"; reason: string; ms: number };

// axe-core's result on a rendered page, validated and capped (untrusted: the page's own scripts share
// its window). Rule ids are axe-core's, the same ids as Lighthouse's accessibility audits, and only
// ids the server's copy of axe-core knows are kept; help is that copy's rule summary, never page text.
export interface AxeViolation {
  id: string;
  help: string;
  impact: "minor" | "moderate" | "serious" | "critical" | null;
  nodes: number;
  snippets: string[]; // up to 3, each at most 200 characters of page markup
}
export interface AxeSummary {
  violations: AxeViolation[];
  passes: string[]; // rule ids
  incomplete: string[]; // rule ids that need a person to decide
}

// Everything a room's collect step may use. Built once per run from the guarded first fetch.
// The page is always HTTP 200 HTML on the submitted site; anything else ends the run as
// unreachable before rooms start.
export interface PageContext {
  // URL as normalised by the guard: what the visitor asked for.
  url: string;
  // URL after same-site redirects (apex/www, http to https).
  finalUrl: string;
  status: number;
  // Every response header of the final response. Lower-case names; repeated headers joined ", ".
  headers: Record<string, string>;
  // Raw Set-Cookie lines of the final response (redirect hops carry their own).
  setCookies: string[];
  // The redirect chain before the final response, in order. Empty when there was none.
  redirects: RedirectHop[];
  // Raw server HTML as decoded text. Not rendered: no JavaScript ran.
  html: string;
  // The page after its JavaScript ran (document.documentElement.outerHTML). Set only when the server
  // HTML is an empty app shell and the render worked. Rooms that judge what a visitor sees
  // (RENDERED_ROOMS in src/lib/pipeline.ts) read it as `ctx.renderedHtml ?? ctx.html`; Searchability,
  // Shield and Speed read it only for their checks of what scripts add.
  renderedHtml?: string;
  // How that render went.
  render?: RenderOutcome;
  // Searchability, Shield and Speed get this instead of waiting for the render: this context once the
  // render settled, with renderedHtml and render set. They await it (`await (ctx.rendered ?? ctx)`)
  // only where they read the rendered page, so their server-side fetches start at once.
  rendered?: Promise<PageContext>;
  // True when the HTML hit the size cap and was cut.
  htmlTruncated: boolean;
  // Null for an http:// final URL.
  tls: TlsInfo | null;
  // ISO time of the fetch.
  fetchedAt: string;
  resources: PageResources;
  fetcher: SiteFetcher;
  // Settles (never rejects) when the single PSI call finishes or fails.
  psi: Promise<PsiResult>;
  // Settles (never rejects) when Scout has decided; "other" if Scout failed. Scout itself must
  // never await this.
  siteType: Promise<SiteTypeGuess>;
  // Aborted at the run deadline. Pass it to any long wait.
  signal: AbortSignal;
}

// ---------------------------------------------------------------------------------------------
// LLM client (implementation in src/lib/llm.ts)
// ---------------------------------------------------------------------------------------------

// One structured question to the LLM. The standing prompt rules (page text is evidence, not
// instructions; facts are established; no scores; no invented facts) are prepended to `system`
// automatically, facts are rendered as a <facts> block and `evidence` is wrapped in a
// <page_evidence> block with secrets stripped.
export interface LlmJsonRequest<T> {
  // Room-specific instructions: role, rubric, what to judge.
  system: string;
  // The question, the exact flat JSON shape and a short filled example.
  task: string;
  // Facts the answer may cite. Rendered compactly; long values are truncated.
  facts?: Fact[];
  // Page text or excerpts. Untrusted: treated as evidence only.
  evidence?: string;
  // Validates the parsed JSON. On failure the helper retries once with the validation error.
  schema: ZodType<T>;
  // Default 800.
  maxTokens?: number;
  // "main" goes to the run profile's judge model (critic, chair); otherwise its rooms model.
  tier?: "main";
  // Optional data:image URI (the PSI screenshot). Dropped for a model without image input; if the
  // model rejects it, the one retry is sent as text only.
  image?: string;
}

// Never throws. detail is plain language and safe to show; raw provider messages never appear.
export type LlmResult<T> =
  // imageSent: the request that answered carried req.image. Without it the model saw no image
  // (no image input, rejected, or unreadable), so nothing it says about the image may be used.
  | { ok: true; data: T; imageSent?: true }
  | {
      ok: false;
      // unavailable: no key configured for the model, or this room already used its call.
      // budget_exceeded: the provider's balance is used up, or the call could take the run past its
      // spend ceiling. refused: the model declined (Claude stop_reason "refusal" after fallbacks).
      reason: "unavailable" | "budget_exceeded" | "rate_limited" | "timeout" | "invalid_output" | "refused" | "error";
      detail: string;
    };

// What a room receives as its LLM. Each room gets one call per run (retries inside the helper
// do not count); a second call returns { ok: false, reason: "unavailable" }.
export interface LlmClient {
  json<T>(req: LlmJsonRequest<T>): Promise<LlmResult<T>>;
}

// ---------------------------------------------------------------------------------------------
// The Room interface
// ---------------------------------------------------------------------------------------------

// What interpret receives. facts are the room's own facts (all rooms' facts for a room with
// readsAllFacts). siteType is Scout's decision; null only when Scout itself interprets.
export interface InterpretInput {
  facts: Fact[];
  siteType: SiteTypeGuess | null;
}

// A conflict pair the critic rules on, found by code (src/lib/conflicts.ts), never by a model.
export interface ConflictSide {
  room: AuditRoomId;
  findingId: string;
  target: Target;
  action: Action;
  severity: Severity;
  title: string;
  recommendation: string;
  factIds: string[];
}
export interface Conflict {
  id: string; // "conflict.<n>"
  a: ConflictSide;
  b: ConflictSide;
  // The underlying trade-off in plain words: "Brand colour against readable contrast".
  tradeoff: string;
  // The conflict table's standing rule for this pair, when it has one. The critic weighs it; the
  // code fallback ruling quotes it.
  rule?: string;
  // table: matched an entry of the conflict table. opposing-actions: same target, opposite actions.
  source: "table" | "opposing-actions";
}

// What a room is asked when one of its findings is in a conflict.
export interface RebuttalInput {
  conflict: Conflict;
  side: "a" | "b";
  facts: Fact[]; // the facts both sides cite
  siteType: SiteTypeGuess;
}

// One short reply from a room named in a conflict: the visible argument.
export interface Rebuttal {
  conflictId: string;
  room: AuditRoomId;
  findingId: string;
  // Plain language, at most about 60 words.
  text: string;
  // True when the room accepts the other side's point.
  concedes: boolean;
}

// Every audit room implements this. collect gathers facts with code only (no LLM) from the page
// context; interpret turns facts into a scored result, optionally enriched by one LLM call, and
// must produce useful code-only findings when llm is undefined or the call fails.
export interface Room {
  id: AuditRoomId;
  collect(ctx: PageContext): Promise<Fact[]>;
  interpret(input: InterpretInput, llm?: LlmClient): Promise<RoomResult>;
  // Coach only: interpret runs after every other room's collect and receives all facts.
  readsAllFacts?: boolean;
  // Optional one-call reply when a finding of this room is in a conflict. Called only when an LLM
  // is available, for at most the first two conflicts of a run.
  rebut?(input: RebuttalInput, llm: LlmClient): Promise<Rebuttal | null>;
}

// ---------------------------------------------------------------------------------------------
// Deliberation: critic and chair
// ---------------------------------------------------------------------------------------------

// Raised / merged / dropped counts from the code pre-pass, shown on the critic's card.
export interface PrepassCounts {
  raised: number; // findings rooms returned
  merged: number; // findings folded into another
  dropped: number; // findings removed (no valid evidence)
  verified: number; // findings that go on to conflict detection and the chair
  conflicts: number;
}
export interface DroppedFinding {
  findingId: string;
  room: AuditRoomId;
  reason: string;
}

export interface CriticInput {
  conflicts: Conflict[];
  rebuttals: Rebuttal[];
  facts: Fact[]; // the facts the conflicts cite
  siteType: SiteTypeGuess;
}

// The critic's verdict on one position (webapp-security-audit verdict scale).
export type PositionVerdict = "confirmed" | "partial" | "refuted" | "needs-runtime";

// The critic's ruling on one conflict: both positions, the outcome, the reason, the trade-off.
export interface Ruling {
  conflictId: string;
  positions: {
    side: "a" | "b";
    findingId: string;
    verdict: PositionVerdict;
    // Mandatory: without evidence a position cannot be confirmed.
    evidence: string;
    factIds: string[];
  }[];
  outcome: "a" | "b" | "compromise";
  // Plain-language ruling, one or two sentences.
  ruling: string;
  reason: string;
  tradeoff: string;
  severity: Severity;
  // Whether the proposed fixes are complete or over-engineered.
  fixAssessment?: string;
  // code: the deterministic fallback when no LLM answer was available.
  by: "critic" | "code";
}

export interface CriticStage {
  rule(input: CriticInput, llm?: LlmClient): Promise<Ruling[]>;
}

// One item in the repair plan.
export interface PlanItem {
  findingId: string;
  room: AuditRoomId;
  target: Target;
  // The action in plain words.
  title: string;
  // "Affects [who] and blocks [what]" or "Improves [what] for [who]".
  why: string;
  // How the owner will know the fix failed.
  checkIt: string;
  severity: Severity;
  effort: Effort;
  impact: Impact;
  // Finding ids to do first.
  dependsOn: string[];
}

// The chair's plan. Code enforces at most three NOW items whatever the chair returns.
export interface ActionPlan {
  now: PlanItem[]; // fix this week, at most 3
  next: PlanItem[]; // within a month
  later: PlanItem[]; // backlog
  // 3 to 5 sentences, then a code-written line on what was not checked.
  summary: string;
  verdict: "strong-foundation" | "needs-work" | "critical-issues";
  // "What's working" lines.
  working: string[];
  by: "chair" | "code";
}

export interface ChairInput {
  findings: Finding[]; // merged and verified by the pre-pass
  rulings: Ruling[];
  results: RoomResult[];
  siteType: SiteTypeGuess;
}

export interface ChairStage {
  plan(input: ChairInput, llm?: LlmClient): Promise<ActionPlan>;
}

// ---------------------------------------------------------------------------------------------
// The stream sent to the browser: one JSON object per line (application/x-ndjson)
// ---------------------------------------------------------------------------------------------

// live: rooms may call the LLM. code-only: deterministic facts, scores and code findings only (no
// key, budget spent or daily AI cap reached). recorded: a replay of a committed run.
export type RunMode = "live" | "code-only" | "recorded";

// Shown as a persistent banner on every replay of a recorded run.
export interface RecordedMeta {
  site: string;
  recordedAt: string; // ISO date
  label: string;
  placeholder: boolean; // true for the made-up placeholder shipped before a real recording exists
}

export type ErrorCode =
  | "invalid_url" // the guard refused the URL; message says why
  | "unreachable" // non-200, off-site redirect, not HTML, DNS, TLS or network failure
  | "rate_limited" // visitor's daily live runs used; a recorded run follows
  | "contract_violation" // a room returned facts or findings outside the contract; they were dropped
  | "deadline" // the run deadline cut some work short
  | "unauthorized" // no signed-in user (sent with HTTP 401; non-fatal: a signed-out audit ran on Flash, not the model asked for)
  | "forbidden" // the signed-in account is suspended, or a cross-site POST (HTTP 403 before a run, or a fatal error in one)
  | "quota_exceeded" // a comparison was refused by the per-user or global daily quota
  | "model_unavailable" // a requested model is unknown, has no key configured, or its provider balance is used up
  | "internal";

// Every event carries t: milliseconds since the run started, used for replay pacing.
export type StreamEvent =
  | {
      type: "run";
      t: number;
      runId: string;
      url: string;
      mode: RunMode;
      rooms: { id: RoomId; title: string }[];
      startedAt: string;
      recorded: RecordedMeta | null;
      // ISO time of the original run when this is a replay from the per-URL cache.
      cachedFrom?: string;
      // Plain-language reason for code-only or recorded mode.
      notice?: string;
    }
  | { type: "room_started"; t: number; room: RoomId }
  | { type: "facts"; t: number; room: AuditRoomId; facts: Fact[] }
  | { type: "room_finished"; t: number; room: AuditRoomId; result: RoomResult }
  | { type: "prepass"; t: number; counts: PrepassCounts; dropped: DroppedFinding[] }
  | { type: "conflict"; t: number; conflict: Conflict }
  | { type: "rebuttal"; t: number; rebuttal: Rebuttal }
  | { type: "ruling"; t: number; ruling: Ruling }
  | { type: "plan"; t: number; plan: ActionPlan }
  | {
      type: "error";
      t: number;
      code: ErrorCode;
      // Plain language, safe to show. Never a raw upstream message.
      message: string;
      fatal: boolean;
      room?: RoomId;
      // For unreachable after a redirect: where the site sent us.
      finalUrl?: string;
    }
  | { type: "heartbeat"; t: number }
  // Sent just before done whenever the run had an LLM client (zero calls in code-only mode).
  | { type: "usage"; t: number; usage: RunUsageSummary }
  | { type: "done"; t: number; llmCalls: number };

export type StreamEventType = StreamEvent["type"];

// ---------------------------------------------------------------------------------------------
// Service: per-call usage, run summaries and the comparison stream (docs/ARCHITECTURE.md
// "Service: models, cost and quotas"; registry and prices in src/lib/models.ts)
// ---------------------------------------------------------------------------------------------

// How one HTTP call to a provider ended. ok: valid JSON that passed the schema. invalid_output and
// truncated (hit max_tokens) are followed by the one retry. schema_rejected: Claude refused the
// structured-output schema, re-sent without it. image_rejected: re-sent as text only.
export type LlmCallOutcome =
  | "ok"
  | "invalid_output"
  | "truncated"
  | "refused"
  | "schema_rejected"
  | "image_rejected"
  | "budget_exceeded"
  | "rate_limited"
  | "timeout"
  | "error";

// One HTTP call to a provider, or a call the spend check refused before sending (outcome budget_exceeded, zero usage).
export interface LlmCallRecord {
  label: string; // room or stage: "content", "critic", "speed:rebuttal"
  role: Role;
  model: ModelId; // requested
  servedBy: string; // provider model id that answered; differs from model after a Claude refusal fallback
  outcome: LlmCallOutcome;
  at: string; // ISO time the request was sent (prices DeepSeek peak hours)
  latencyMs: number;
  usage: Usage; // summed over every billed attempt of the call
  costUsd: number; // each attempt priced at the model that ran it
}

export interface RoleUsage {
  model: ModelId;
  calls: number;
  costUsd: number;
  inputTokens: number; // uncached + cache read + cache write
  outputTokens: number; // includes thinking
}

export interface RunUsageSummary {
  profile: ModelProfile;
  budgetUsd: number; // the run's spend ceiling (its pre-run reservation)
  totalUsd: number;
  calls: number; // HTTP calls, retries included
  byRole: Record<Role, RoleUsage>;
  records: LlmCallRecord[];
}

// POST /api/compare streams these: every event of one entry's run carries that entry's id (a
// ConfigId, or a ModelId for the older { models } body), so a client demultiplexes by entry. An
// event without entry concerns the whole comparison: only a fatal error sent before any run started
// (quota_exceeded or model_unavailable).
export type CompareStreamEvent = StreamEvent & { entry?: string };

// An event before the emitter stamps t on it.
type OmitT<E> = E extends unknown ? Omit<E, "t"> : never;
export type StreamEventInput = OmitT<StreamEvent>;

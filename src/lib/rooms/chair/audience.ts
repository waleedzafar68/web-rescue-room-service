// Who each target affects, what it blocks, and how an owner can tell a fix failed (PLAN "Chair":
// "Affects [who] and blocks [what]" / "Improves [what] for [who]" templates adapted from the
// accessibility-review plugin skill, and the "how would we know this failed?" line from
// AgriciDaniel/claude-seo skills/seo/references/thinking-framework-validate-act.md, MIT). The
// per-target wording is this app's own.

import { TARGET_IDS, type Target } from "@/lib/contracts";

interface Audience {
  who: string;
  what: string;
  check: string;
}

const RERUN = "Run this audit again after the change: if this item is still listed, the fix did not take.";
const HEADERS =
  "Open the page, press F12, reload, and click the page in the Network tab: if the header is not in the response headers, the fix failed.";

// Defaults by target group, in TARGETS order (the first target of each group starts it).
const GROUPS: [Target, Audience][] = [
  ["title_tag", { who: "people searching on Google and AI assistants", what: "the page being found and shown well in results", check: RERUN }],
  ["third_party_scripts", { who: "visitors on phones and slower connections", what: "the page appearing and responding quickly", check: "Run PageSpeed Insights on the mobile page: if the performance score and Largest Contentful Paint have not improved, the fix failed." }],
  ["https_redirect", { who: "every visitor", what: "the browser's built-in protections", check: HEADERS }],
  ["colour_contrast", { who: "visitors with low vision, screen readers or only a keyboard", what: "reading and using the page", check: "Run PageSpeed Insights and open its Accessibility section: if this check is still listed under failed audits, the fix failed." }],
  ["page_purpose", { who: "first-time visitors deciding whether to trust you", what: "understanding what you offer and taking the next step", check: "Ask someone who has never seen the site what it offers and what to do next after ten seconds on the page: if they cannot say, the fix failed." }],
  ["chatbot_text", { who: "visitors reading your copy", what: "trusting that the page is finished and current", check: RERUN }],
  ["builder_defaults", { who: "first-time visitors", what: "seeing a finished, distinct brand", check: RERUN }],
  ["site_type", { who: "visitors", what: "an accurate audit", check: RERUN }],
];

const PSI_LIST = "Run PageSpeed Insights on the mobile page and find this item in its list: if it is still there with about the same saving, the fix failed.";
const SOURCE = (word: string, fails: string) => `Right-click the page, choose "View page source" and search for "${word}": if ${fails}, the fix failed.`;

// Targets where the group wording is too vague.
const OVERRIDES: Partial<Record<Target, Partial<Audience>>> = {
  title_tag: { check: "Open the page and read the browser tab: if it still shows the old title, the fix failed." },
  meta_description: { check: SOURCE("description", "the old text is still there") },
  canonical: { check: SOURCE("canonical", "the address beside it is not this page's own") },
  sources: { check: "Read each number or claim on the page: if any still has no link or named source beside it, the fix failed." },
  freshness: { check: "Look for a date on the page: if the newest one is still more than a year old, the fix failed." },
  body_copy: { check: "Read the changed text aloud to someone outside the business: if they cannot repeat one specific fact from it, the fix failed." },
  css_weight: { check: PSI_LIST },
  javascript_weight: { check: PSI_LIST },
  image_weight: { check: PSI_LIST },
  caching: { check: PSI_LIST },
  font_loading: { check: PSI_LIST },
  robots_txt: { who: "search engines and AI assistants", what: "crawling and citing the site", check: "Open /robots.txt in a browser: if it still blocks the pages or crawlers you want, the fix failed." },
  sitemap: { who: "search engines", what: "finding every page", check: "Open /sitemap.xml in a browser: if it does not load or lists pages that no longer exist, the fix failed." },
  headings: { who: "screen-reader users and search engines", what: "following how the page is organised" },
  html_lang: { who: "screen-reader users and search engines", what: "reading the page in the right language" },
  link_text: { who: "screen-reader users and search engines", what: "knowing where each link goes" },
  image_alt: {
    who: "screen-reader users and search engines",
    what: "understanding what the images show",
    check: 'Right-click a picture, choose "Inspect" and look for alt=: if it is missing, or empty on a picture that shows something, the fix failed.',
  },
  html_document: { who: "search engines", what: "reading the whole page as written" },
  structured_data: { check: "Paste the page address into Google's Rich Results Test: if it reports errors or no items, the fix failed." },
  social_preview: { who: "people who share or see your link in chats and social apps", what: "a clear preview card", check: "Paste the link into a chat app or a social post draft: if no image and title appear, the fix failed." },
  internal_links: { who: "visitors and search engines", what: "reaching the pages you link to" },
  client_rendering: { what: "search engines and AI assistants reading the page without running scripts" },
  analytics_tag: { who: "you, the owner", what: "knowing how visitors use the site", check: "Visit the page, then open your analytics dashboard: if the visit does not show up within a few minutes, the fix failed." },
  hero_image: { check: "Run PageSpeed Insights on the mobile page: if Largest Contentful Paint is still above 2.5 seconds, the fix failed." },
  hero_media: { check: "Run PageSpeed Insights on the mobile page: if Largest Contentful Paint is still above 2.5 seconds, the fix failed." },
  layout_shift: {
    what: "the page holding still while it loads",
    check: "Run PageSpeed Insights on the mobile page: if it still lists images without a set width and height, or Cumulative Layout Shift is above 0.1, the fix failed.",
  },
  server_response: { check: "Run PageSpeed Insights on the mobile page: if the server response time is still above 0.8 seconds, the fix failed." },
  http_version: { check: "Open the page, press F12, reload, and show the Protocol column in the Network tab: if it still says http/1.1, the fix failed." },
  console_errors: { who: "every visitor", what: "parts of the page working as built", check: "Open the page, press F12 and look at the Console tab: if red errors remain, the fix failed." },
  https_redirect: { check: "Type the address with http:// in front: if the browser does not end up on https://, the fix failed." },
  cookie_flags: { who: "visitors who log in or buy", what: "their session staying private", check: "Open the page, press F12, and look under Application, then Cookies: if a cookie lacks Secure or HttpOnly, the fix failed." },
  cookie_banner: { who: "visitors and you, under privacy law", what: "consent being asked before tracking starts" },
  mixed_content: { check: "Open the page and click the padlock: if the browser warns that parts of the page are not secure, the fix failed." },
  tls_certificate: { what: "the site opening without a browser warning", check: "Click the padlock and view the certificate: if the expiry date has not moved or the name does not match, the fix failed." },
  tls_protocol: { check: "Run a free SSL test such as SSL Labs on the domain: if it still reports an old protocol enabled, the fix failed." },
  email_dns: { who: "people receiving your email", what: "your mail reaching inboxes and not being forged", check: "Send an email from the domain to a Gmail address and open 'Show original': if SPF or DMARC do not say PASS, the fix failed." },
  dns_records: { who: "everyone using your domain", what: "protection against certificates issued by the wrong party", check: RERUN },
  security_txt: { who: "security researchers who find a problem", what: "reporting it to you privately", check: "Open /.well-known/security.txt in a browser: if it does not load with a contact line, the fix failed." },
  server_banner: { check: "Open the page, press F12, reload, and click the page in the Network tab: if the Server or X-Powered-By header still shows a version number, the fix failed." },
  subresource_integrity: { check: SOURCE("integrity=", "a script from another company's address has none") },
  exposed_secrets: { who: "your business and its accounts", what: "keeping paid services and data under your control", check: "Revoke the key at the provider, then run this audit again: if the key type is still listed, the fix failed." },
  form_labels: { what: "filling in your forms" },
  button_names: { what: "knowing what each button does" },
  keyboard_access: { who: "visitors who use only a keyboard", check: "Press Tab repeatedly from the top of the page: if you lose sight of where you are or cannot reach a button, the fix failed." },
  media_autoplay: { who: "visitors using screen readers or with motion sensitivity", check: "Open the page with sound on: if anything plays before you press play, the fix failed." },
  viewport: { who: "visitors on phones", what: "zooming and reading on a small screen", check: "Open the page on a phone and pinch to zoom: if it does not zoom or the text is tiny, the fix failed." },
  call_to_action: { what: "contacting you or buying", check: "Open the page on a phone: if you cannot see one clear next step without scrolling, the fix failed." },
  contact_details: { what: "calling, visiting or writing to you", check: "Open the page on a phone: if the phone number and address are not visible without searching, the fix failed." },
  pricing_info: { what: "knowing what it costs before they contact you" },
  testimonials: { check: "Check each testimonial on the page: if any still has no name, role or source, the fix failed." },
  proof_numbers: { check: "Check each number on the page: if any still has no source or date beside it, the fix failed." },
  spelling: { check: "Read the changed text aloud or paste it into a spelling checker: if errors remain, the fix failed." },
  placeholder_text: { check: "Search the page for 'lorem', 'Your Company' and square brackets: if any remain, the fix failed." },
  favicon: { check: "Open the site in a new browser tab: if the tab still shows a builder's or blank icon, the fix failed." },
};

// The app's own checks that share a target with a Lighthouse audit: PageSpeed's list never shows them.
export const CHECK_BY_FINDING: Record<string, string> = {
  "access.wordy_button_names": "Read the first words of each show/hide button aloud: if several still open with the same words, the fix failed.",
  "access.tabs_as_links": 'Turn on your phone\'s screen reader and move to the tabs: if it says "link" and not "tab", the fix failed.',
  "access.image_link_names": "Read the description of each picture that is a link in your site editor: if it is still a sentence and does not name the page it opens, the fix failed.",
  "coach.gov_feedback": "Scroll to the bottom of the page: if no 'Was this page useful?' question is there, the fix failed.",
  "speed.content_wait": "Open the page on your phone and count the seconds until its text shows: if it still takes more than about 3 seconds, the fix failed.",
  // Searchability findings whose target's wording does not fit them.
  "searchability.nosnippet": 'Right-click the page, choose "View page source" and search for "nosnippet" and "max-snippet:0": if either is still there, the fix failed.',
  "searchability.nofollow": SOURCE("nofollow", "it is still in the robots meta tag"),
  "searchability.dead_google_links": 'Right-click the page, choose "View page source" and search for "business.site" and "Message us on Google": if either is still there, the fix failed.',
  "searchability.schema_placeholders": SOURCE("ld+json", "the structured data still holds a template value such as [Business Name] or REPLACE_"),
  "searchability.same_as_missing": SOURCE("sameAs", "it is not there with the addresses of your profiles"),
};

const TABLE: Record<Target, Audience> = (() => {
  const out = {} as Record<Target, Audience>;
  let current = GROUPS[0][1];
  for (const t of TARGET_IDS) {
    current = GROUPS.find(([first]) => first === t)?.[1] ?? current;
    out[t] = { ...current, ...OVERRIDES[t] };
  }
  return out;
})();

export function audienceFor(target: Target): Audience {
  return TABLE[target];
}

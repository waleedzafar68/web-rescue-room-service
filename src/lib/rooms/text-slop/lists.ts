// Dated phrase lists for the text slop detector (PLAN step 8). Every list is a dataset, not code:
// each carries a provenance line, an era label and a review date, and is recalibrated against the
// pre-2022 human baseline. Category names follow Wikipedia's "Signs of AI writing" (CC BY-SA 4.0,
// names and short phrases only, reworded); the phrases themselves are this project's own.
// None of these lists says who wrote a page: they mark text a visitor has seen on many other sites.

export interface Seed {
  label: string; // shown to the owner
  re: RegExp; // case-insensitive, matched over normalised text (straight quotes)
  era: string;
  reviewBy: string; // ISO date
}

const REVIEW = "2027-05-28";

// Check A: chatbot replies addressed to the requester, refusals and knowledge-cutoff statements.
// Provenance: Wikipedia "Communication intended for the user", historical "Prompt refusal" and
// knowledge-cutoff signs (names only). Era: 2022-2026 chat assistants. Critical: these are facts.
export const CHATBOT_PHRASES: Seed[] = [
  { label: "As an AI language model", re: /\bas an ai (?:language )?model\b/i, era: "2022-2024", reviewBy: REVIEW },
  { label: "As a large language model", re: /\bas a large language model\b/i, era: "2022-2025", reviewBy: REVIEW },
  { label: "Certainly! Here is", re: /\bcertainly[!,.]\s+here(?:'s| is| are)\b/i, era: "2023-2026", reviewBy: REVIEW },
  { label: "Sure! Here is", re: /\bsure[!,]\s+here(?:'s| is| are)\b/i, era: "2023-2026", reviewBy: REVIEW },
  { label: "I hope this helps", re: /\bi hope this helps\b/i, era: "2022-2026", reviewBy: REVIEW },
  {
    label: "Here is a revised version",
    re: /\bhere(?:'s| is) (?:a|an|the) (?:revised|rewritten|updated|polished|refined|improved) version\b/i,
    era: "2023-2026",
    reviewBy: REVIEW,
  },
  {
    label: "Chatbot refusal",
    re: /\bi(?:'m| am) (?:sorry, but i )?(?:unable to|not able to|can't|cannot) (?:assist|help) with (?:that|this) request\b|\bi cannot fulfill (?:that|this) request\b/i,
    era: "2023-2025",
    reviewBy: REVIEW,
  },
  {
    label: "Knowledge-cutoff statement",
    re: /\bas of my (?:last )?(?:knowledge (?:update|cut-?off)|training(?: data)?(?: cut-?off)?)\b|\bmy knowledge cut-?off\b/i,
    era: "2023-2025",
    reviewBy: REVIEW,
  },
  { label: "Regenerate response", re: /\bregenerate response\b/i, era: "2023", reviewBy: REVIEW },
  {
    label: "Bracketed fill-in placeholder",
    re: /\[(?:your (?:name|company(?: name)?|business(?: name)?|city|phone(?: number)?|email(?: address)?|website)|insert [^\]\n]{1,40}|company name|business name|client name|city name)\]/i,
    era: "2023-2026",
    reviewBy: REVIEW,
  },
];

// Check A, leaked citation markup. Wikipedia calls ChatGPT's contentReference[oaicite:N] markup
// "an unambiguous indicator". Era: 2024-2026 ChatGPT exports.
export const CITATION_MARKUP: Seed[] = [
  { label: "contentReference[oaicite] markup", re: /:?contentReference\[oaicite:\d+\](?:\{index=\d+\})?|\boaicite\b/i, era: "2024-2026", reviewBy: REVIEW },
  { label: "turn0search citation marker", re: /\bcite(?:turn\d+(?:search|news|view)\d+)+/i, era: "2025-2026", reviewBy: REVIEW },
  { label: "【n†source】 citation marker", re: /【\d+(?::\d+)?†[^】\n]{0,40}】/, era: "2024-2026", reviewBy: REVIEW },
];

// Literal triple backticks in rendered text (outside code and pre). Wikipedia: "most unambiguous of all".
export const CODE_FENCE = /```/g;

// Check A2: template leftovers. Provenance: Wikipedia "Phrasal templates and placeholder text" for
// date and URL placeholders; the CMS default strings have no donor and are hand-written here.
// Era: CMS and site-builder defaults, 2010-2026.
export const PLACEHOLDER_PHRASES: Seed[] = [
  { label: "Lorem ipsum", re: /\blorem ipsum\b|\bdolor sit amet\b/i, era: "any", reviewBy: REVIEW },
  { label: "Your Company Name", re: /\byour (?:company|business) name\b|\bcompany name here\b/i, era: "any", reviewBy: REVIEW },
  { label: "Placeholder text prompt", re: /\b(?:insert|add|enter|type|edit) your (?:own )?text here\b|\byour text here\b|\binsert text here\b/i, era: "any", reviewBy: REVIEW },
  { label: "Your tagline here", re: /\byour (?:tagline|slogan|logo|headline) here\b/i, era: "any", reviewBy: REVIEW },
  { label: "WordPress default tagline", re: /\bjust another wordpress site\b/i, era: "WordPress 2.x-6.x", reviewBy: REVIEW },
  { label: "WordPress default post", re: /\bwelcome to wordpress\. this is your first post\b/i, era: "WordPress 3.x-6.x", reviewBy: REVIEW },
  { label: "WordPress example page", re: /\bthis is an example page\b/i, era: "WordPress 3.x-6.x", reviewBy: REVIEW },
  { label: "WordPress default commenter", re: /\ba wordpress commenter\b/i, era: "WordPress 4.x-6.x", reviewBy: REVIEW },
  { label: "Wix default paragraph", re: /\bi'm a (?:paragraph|title)\. click here to (?:add your own text|edit)\b/i, era: "Wix 2015-2026", reviewBy: REVIEW },
  { label: "Placeholder town", re: /\banytown\b/i, era: "any", reviewBy: REVIEW },
  { label: "Date placeholder", re: /\b20\d\d-XX-XX\b|\[(?:date|insert date|publication date)\]/i, era: "2023-2026", reviewBy: REVIEW },
  { label: "URL placeholder", re: /\[(?:url|link|website url|insert link)\]/i, era: "2023-2026", reviewBy: REVIEW },
  { label: "Unfilled %%token%%", re: /%%[A-Za-z_]{2,40}%%/, era: "any", reviewBy: REVIEW },
];

// Unfilled {{ token }}. Skipped on pages that use a client-side template framework, whose server
// HTML legitimately carries {{ }} until JavaScript runs.
export const MUSTACHE_TOKEN = /\{\{\s*[\w.\- ]{1,40}\s*\}\}/;
export const CLIENT_TEMPLATE_MARKERS = /\b(?:ng-app|ng-controller|v-cloak|v-if|v-for|x-data|data-ng-app)\b/i;

// Default titles that are placeholders only when they are the whole title, heading or link text.
export const PLACEHOLDER_EXACT: Seed[] = [
  { label: "Sample Page", re: /^sample page$/i, era: "WordPress 3.x-6.x", reviewBy: REVIEW },
  { label: "Hello world!", re: /^hello world!?$/i, era: "WordPress 2.x-6.x", reviewBy: REVIEW },
  // Bare "Untitled" is a common artwork title and "My Blog" or "My Website" a real nav or bio link.
  { label: "Untitled page", re: /^untitled (?:page|document|site)$/i, era: "any", reviewBy: REVIEW },
  { label: "My Site", re: /^my site$/i, era: "Wix default site name", reviewBy: REVIEW },
];

// A2, default theme credit. Reported at medium, not critical: it is a template leftover, not a
// broken page (deviation from the plan's single Critical row, reported to the core owner).
export const THEME_CREDITS: Seed[] = [
  { label: "Proudly powered by WordPress", re: /\bproudly powered by wordpress\b/i, era: "WordPress Twenty* themes", reviewBy: REVIEW },
  { label: "Default theme credit", re: /\btheme by (?:themeisle|themegrill|colorlib|theme palace|wordpress\.org)\b/i, era: "2015-2026", reviewBy: REVIEW },
];

// Check A3: chatbot tracking tags on links. Wikipedia's "utm_source=" sign names these values.
export const CHATBOT_LINK_TAGS: { param: string; values: RegExp }[] = [
  { param: "utm_source", values: /^(?:chatgpt\.com|chat\.openai\.com|openai|copilot\.com|perplexity(?:\.ai)?|claude\.ai|gemini\.google\.com)$/i },
  { param: "referrer", values: /^grok\.com$/i },
];

// Check A4: Markdown left visible in rendered text (literal triple backticks are in A).
export const MARKDOWN_PATTERNS: { label: string; re: RegExp }[] = [
  { label: "**bold** asterisks", re: /\*\*[^*\n]{2,80}\*\*/g },
  { label: "## heading marks", re: /^#{2,6} \S[^\n]{0,80}/gm },
  { label: "[text](url) link", re: /\[[^\]\n]{1,100}\]\((?:https?:\/\/|\/|www\.)[^)\s]{1,200}\)/g },
  { label: "--- rule", re: /^-{3,}$/gm },
];

// Check B, stock marketing phrases (weight 2). Era: pre-2022 marketing copy, still current.
// Idea source: Demand Curve's marketing checklist (grandiose verbs). Not slop-score, antislop or Kobak.
export const STOCK_PHRASES: Seed[] = [
  { label: "in today's fast-paced world", re: /\bin today's (?:fast-paced|digital|ever-changing|competitive) (?:world|age|landscape|market)\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "unlock the power of", re: /\bunlock (?:the (?:full )?(?:power|potential) of|your (?:full )?potential)\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "elevate your", re: /\belevate your\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "look no further", re: /\blook no further\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "seamless", re: /\bseamless(?:ly)?\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "whether you're a ... or a ...", re: /\bwhether you're an? [a-z-]+(?: [a-z-]+){0,3},? or an? [a-z-]+/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "take it to the next level", re: /\bto the next level\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "harness the power", re: /\bharness the (?:power|potential)\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "one-stop shop", re: /\bone-stop[- ]shop\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "cutting-edge", re: /\bcutting[- ]edge\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "state-of-the-art", re: /\bstate[- ]of[- ]the[- ]art\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "game-changer", re: /\bgame[- ]chang(?:er|ing)\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "second to none", re: /\bsecond to none\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "world-class", re: /\bworld[- ]class\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "empower you", re: /\bempower(?:s|ing)? (?:you|your)\b/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
  { label: "Sound familiar?", re: /\bsound familiar\?/gi, era: "pre-2022 marketing", reviewBy: REVIEW },
];

// Check B, AI-vocabulary seeds (weight 1), dated by Wikipedia's model eras ("AI vocabulary",
// "Undue emphasis on significance", "Avoidance of basic copulatives"). Decays within 12 to 18 months.
export const ERA_VOCABULARY: Seed[] = [
  { label: "delve", re: /\bdelv(?:e|es|ed|ing)\b/gi, era: "GPT-4 era, 2023 to mid-2024", reviewBy: REVIEW },
  { label: "tapestry", re: /\btapestr(?:y|ies)\b/gi, era: "GPT-4 era, 2023 to mid-2024", reviewBy: REVIEW },
  { label: "testament", re: /\b(?:a|is a|stands as a) testament\b/gi, era: "GPT-4 era, 2023 to mid-2024", reviewBy: REVIEW },
  { label: "align with", re: /\balign(?:s|ed|ing)? with\b/gi, era: "GPT-4o era, mid-2024 to 2025", reviewBy: REVIEW },
  { label: "enhance", re: /\benhanc(?:e|es|ed|ing)\b/gi, era: "GPT-4o era, mid-2024 to 2025", reviewBy: REVIEW },
  { label: "fostering", re: /\bfoster(?:s|ing)\b/gi, era: "GPT-4o era, mid-2024 to 2025", reviewBy: REVIEW },
  { label: "leverage", re: /\bleverag(?:e|es|ed|ing)\b/gi, era: "GPT-6 era, 2026", reviewBy: REVIEW },
  { label: "multifaceted", re: /\bmultifaceted\b/gi, era: "GPT-6 era, 2026", reviewBy: REVIEW },
];

// Listed but never counted on marketing pages: Wikipedia moved promotional language (2023 to 2025)
// to "Historical indicators", and on a business page it is the genre.
export const GENRE_PHRASES: Seed[] = [
  { label: "nestled", re: /\bnestled\b/gi, era: "historical, 2023-2025", reviewBy: REVIEW },
  { label: "in the heart of", re: /\bin the heart of\b/gi, era: "historical, 2023-2025", reviewBy: REVIEW },
];

// Check C, corrective and antithetical constructions in current wording (weight 2, advisory).
// Era: 2024-2026; Wikipedia "Negative parallelisms"; Graphite's 2026 construction data for the choice.
export const CONSTRUCTIONS: Seed[] = [
  { label: "not simply", re: /\bnot simply\b/gi, era: "2024-2026", reviewBy: REVIEW },
  { label: "rather than merely", re: /\brather than (?:merely|simply|just)\b/gi, era: "2024-2026", reviewBy: REVIEW },
  { label: "less like ... more like", re: /\bless like\b[^.?!\n]{1,60}\bmore like\b/gi, era: "2025-2026", reviewBy: REVIEW },
  { label: "is not just a ... it is", re: /\b(?:is|are) not just an?\b[^.?!\n]{1,80}[,;—–-]\s*(?:it|they)(?:'s|'re| is| are)\b/gi, era: "2024-2026", reviewBy: REVIEW },
];

// Check F: generator-style image filenames, shared with step 9's V15. Era: 2023-2026 exports.
// One observed favicon was "ChatGPT_Image_Jun_5,_2026,_02_12_21_PM.png".
export const GENERATOR_FILENAME_RE =
  /(?:^|[/_-])(?:chatgpt[ _-]*image|dall[·.\-_ ]?e[ _-]|dalle[_-]?\d|gemini_generated_image|midjourney|firefly[ _-]|ideogram[ _-]|leonardo[_-]ai)/i;
export const AI_ALT_TEXT_RE = /\b(?:ai[- ]generated|generated (?:by|with|using) ai|created (?:by|with|using) (?:ai|midjourney|dall-?e|chatgpt))\b/i;
// IPTC DigitalSourceType values for generated or composite-synthetic media.
export const AI_SOURCE_TYPES = /(?:trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia|compositeSynthetic)$/;
export const GENERATOR_TOOLS =
  /\b(?:dall-?e|midjourney|stable diffusion|firefly|imagen|gpt-?image|gpt-?4o|chatgpt|openai|gemini|ideogram|leonardo|flux|sora|bing image creator|copilot designer)\b/i;

// A long paragraph counts as repeated when it is on this many sampled pages (or all of them, if fewer).
export const REPEAT_MIN_PAGES = 3;

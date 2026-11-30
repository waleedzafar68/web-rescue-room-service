# Third-party notices

This project borrows ideas, rule tables and small amounts of code from the projects below. Each entry is added when material from that project is actually ported, with the upstream copyright line and licence. Material ported from a project carries a comment in the source file naming that project.

Rule lists drawn from CC BY-SA sources (Wikipedia's "Signs of AI writing" and febbhav/signs-of-ai-design) are reimplemented as categories in our own words, not copied.

## Ported material

### sloptotal (design slop detector, V1 and V2 builder markers)

Repository: https://github.com/pablocaeg/sloptotal. Used in `src/lib/rooms/design-slop/tables.ts`: the AI app-builder marker table and its confirmation rule (one strong marker or any two is confirmed, one weak marker is possible), hand-written from `docs/SITE_FINGERPRINTS.md` with a citation on each row.

```
MIT License

Copyright (c) 2025-2026 SlopTotal

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### shadcn/ui default token values (design slop detector, V7)

Repository: https://github.com/shadcn-ui/ui. The default colour token values of the slate, gray, zinc, neutral and stone base colours (from `ui.shadcn.com/r/colors/*.json`, pulled 2026-11-28) are listed in `src/lib/rooms/design-slop/tables.ts` so the detector can tell an unchanged kit from a customised one. MIT License, Copyright (c) 2023 shadcn. The full MIT permission notice is as in the sloptotal entry above.

### Tailwind CSS default palette values (design slop detector, V6)

Repository: https://github.com/tailwindlabs/tailwindcss. The indigo, violet and purple 400 to 700 values of the v4 palette (from the installed `tailwindcss` package's `theme.css`) and of the v3 palette are listed in `src/lib/rooms/design-slop/tables.ts`. MIT License, Copyright (c) Tailwind Labs, Inc. The full MIT permission notice is as in the sloptotal entry above.

### Impeccable (design slop detector, style rules)

Repository: https://github.com/pbakaus/impeccable, Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0). No code, rule text or files are copied, and the repository has no NOTICE file at its root (checked 2026-11-28). The rules `overused-font`, `ai-color-palette` (the 260 to 310 degree hue band and its brand-token suppression), `gradient-text`, `dark-glow`, `radial-halo`, `codex-grid-background`, `hero-eyebrow-chip`, `kicker-above-heading`, `side-tab`, `gpt-thin-border-wide-shadow`, `icon-tile-stack`, `shape-assembled-illustration`, `bounce-easing`, `marquee`, `pulsing-dot`, `blinking-cursor`, `monotonous-spacing`, `italic-serif-display`, `numbered-section-labels` and `cream-palette` are reimplemented in TypeScript from their published names and descriptions in `src/lib/rooms/design-slop/collect.ts`.

### slop-score (text slop detector, check C)

Repository: https://github.com/sam-paech/slop-score. The ten stage-1 "not X, but Y" regexes from `js/regexes-stage1.js` are ported unchanged, apart from module syntax, to `src/lib/rooms/text-slop/slopScoreStage1.ts`. That file is covered by the project's MIT licence; nothing is taken from `js/wordfreq.js` (Apache-2.0), `data/large_en.msgpack.gz` (CC BY-SA 4.0) or the slop word, bigram and trigram lists.

```
MIT License

Copyright (c) 2025 Sam Paech

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Impeccable (text slop detector, em-dash threshold)

The text slop detector's advisory em-dash signal uses the threshold of Impeccable's `em-dash-overuse` rule (at least 8 em dashes at a density near one per 500 characters of body text), https://github.com/pbakaus/impeccable, Apache License 2.0. Only the threshold is used; no code or rule text is copied. It lives in `src/lib/rooms/text-slop/interpret.ts`.

### claude-seo (Scout, Searchability, Speed, Content, critic and chair)

Repository: https://github.com/AgriciDaniel/claude-seo. MIT License, Copyright (c) 2026 agricidaniel. The full MIT permission notice is as in the sloptotal entry above. Used for:

- Scout: part of the site-type signal tables (`src/lib/rooms/scout/signals.ts`).
- Searchability: the title, description and alt-text quality gates (including the 10 to 125 character alt range) and the AI crawler split between training and search bots (`src/lib/rooms/searchability/collect.ts`, `interpret.ts`).
- Speed: Core Web Vitals thresholds and cause wording (`src/lib/rooms/speed/rules.ts`).
- Content: the E-E-A-T sub-weights, word floors by page type and readability bands (`src/lib/rooms/content/checklist.ts`, `signals.ts`, `index.ts`).
- Critic and chair: the thinking framework, the validate-then-act rule and the time boxes (`src/lib/rooms/chair/audience.ts`, `index.ts`, `plan.ts`).

### Agentic-SEO-Skill (Access, Shield, Relevance, Content, chair)

Repository: https://github.com/Bhanunamikaze/Agentic-SEO-Skill. MIT License, Copyright (c) 2026 Bhanu Namikaze, and Copyright (c) 2026 agricidaniel, since it derives from claude-seo. The full MIT permission notice is as in the sloptotal entry above. Used for:

- Access: the static accessibility rule list and the generic link-text words (`src/lib/rooms/access/rules.ts`).
- Shield: the HSTS fix string "Add header: Strict-Transport-Security: max-age=31536000; includeSubDomains" and the extra flags for a short max-age or a missing includeSubDomains (`src/lib/rooms/shield/interpret.ts`).
- Relevance: the intent marker word sets (`src/lib/rooms/relevance/index.ts`).
- Content: the credential, first-hand experience and byline signal patterns (`src/lib/rooms/content/signals.ts`).
- Chair: the impact, effort and dependency rubric (`src/lib/rooms/chair/plan.ts`).

### web-quality-skills (Speed, Access, Shield, chair)

Repository: https://github.com/addyosmani/web-quality-skills. MIT License, Copyright (c) 2026 Addy Osmani. The full MIT permission notice is as in the sloptotal entry above. Used for the Core Web Vitals wording (`src/lib/rooms/speed/rules.ts`), the accessibility severity ladder (`src/lib/rooms/access/rules.ts`), the advice to prefer CSP frame-ancestors with X-Frame-Options as the fallback (`src/lib/rooms/shield/interpret.ts`), and the severity ladder and closing sequence of the plan (`src/lib/rooms/chair/plan.ts`).

### geo-seo-claude (Scout, Shield)

Repository: https://github.com/zubair-trabzada/geo-seo-claude. MIT License, Copyright (c) 2026 Zubair Trabzada. The full MIT permission notice is as in the sloptotal entry above. Used for part of the site-type signal tables (`src/lib/rooms/scout/signals.ts`) and the recommended values for X-Content-Type-Options, X-Frame-Options and Referrer-Policy (`src/lib/rooms/shield/interpret.ts`).

### accessibility-agents (Access)

Repository: https://github.com/Community-Access/accessibility-agents. MIT License, Copyright (c) 2026 Taylor Arndt. The full MIT permission notice is as in the sloptotal entry above. The fallback score formula (severity weights 10, 5, 2, 1 times confidence 1, 0.7, 0.4 over at least ten checks), its letter grades and the conformance disclaimer are ported to `src/lib/rooms/access/rules.ts` and `index.ts`.

### marketingskills (critic)

Repository: https://github.com/coreyhaines31/marketingskills. MIT License, Copyright (c) 2025 Corey Haines. The full MIT permission notice is as in the sloptotal entry above. The line "a council that agrees is a mirror, not a board" from `skills/marketing-council` is adapted in the critic's prompt (`src/lib/rooms/critic/index.ts`).

### Lighthouse (Searchability, link text)

Repository: https://github.com/GoogleChrome/lighthouse, Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0), Copyright Google LLC. The list of non-descriptive link texts from `core/audits/seo/link-text.js` is used in `src/lib/rooms/searchability/collect.ts`. Lighthouse itself is not shipped: its results arrive from Google's PageSpeed Insights API and are shown unmodified, labelled as Google's.

### MDN HTTP Observatory scoring (Shield)

The header, cookie, CORS, redirection, referrer, HSTS, subresource-integrity, X-Content-Type-Options, X-Frame-Options and CORP modifiers in `src/lib/rooms/shield/observatory.ts` were re-typed from MDN's published tests and scoring documentation and its recommendation matrix (https://developer.mozilla.org/en-US/observatory/docs/tests_and_scoring). No source file of https://github.com/mdn/mdn-http-observatory (MPL-2.0) is copied.

### Lighthouse accessibility audit weights (Access)

Repository: https://github.com/GoogleChrome/lighthouse, Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0), Copyright 2018 Google LLC. No NOTICE file ships in the npm package (checked 2026-12-01). The accessibility audit ids, weights and groups in `core/config/default-config.js` of Lighthouse 13.6.0 are listed in `src/lib/collect/psi.ts` (`LIGHTHOUSE_A11Y`), so Access weighs axe-core's checks as Lighthouse does when Google's result reports a check's weight as 0.

### Fonts

Archivo (Omnibus-Type) and Atkinson Hyperlegible Next (Braille Institute of America) are served from the app itself through `next/font/google`. Both are licensed under the SIL Open Font License 1.1 (https://openfontlicense.org).

### Runtime libraries

Installed from npm under their own licences and not modified: cheerio, robots-parser, defuddle, nspell, exifr, quantize, culori, flesch, gunning-fog, syllable, zod, postcss, @clerk/nextjs and server-only (MIT); linkedom and jsonrepair (ISC); jpeg-js (BSD-3-Clause); dictionary-en (MIT and BSD); postgres (Unlicense); axe-core (MPL-2.0, its unmodified source is injected into the rendered page). The tests and local development also use @electric-sql/pglite (Apache-2.0).

### Cited, not copied

- Google Search Central's helpful-content self-assessment questions (https://developers.google.com/search/docs/fundamentals/creating-helpful-content): paraphrased as the Content room's checklist in `src/lib/rooms/content/checklist.ts`, with the source URL cited there.
- Wikipedia: Signs of AI writing (CC BY-SA 4.0): the text slop detector's check categories, reimplemented in our own words; no example sentences or prose copied.
- The seo-audit, competitive-website-audit, accessibility-review and webapp-security-audit plugin skills (licences not recorded): their on-page check lists, false-positive traps and plan structure informed the Searchability, Speed, critic and chair rooms; the wording was rewritten, not copied.

- enthec/webappanalyzer (GPL-3.0, https://github.com/enthec/webappanalyzer): cited as the source of the no-code builder markers, the Base44 `apple-mobile-web-app-title` marker, the Lovable author meta and Hostinger Horizons; markers re-derived by hand, no JSON vendored.
- febbhav/signs-of-ai-design (CC BY-SA 4.0, https://github.com/febbhav/signs-of-ai-design): credited for the design slop tells that have no Impeccable rule, "The untouched shadcn card" (V7), "The three-card feature row" and "The cookie-cutter page order" (V10) and "Bento grid" (V18); category names only, no prose copied. The remaining V13 and V15 rules are hand-written.
- Anthropic's frontend-design skill (https://github.com/anthropics/skills) and 925 Studios' fingerprint list: idea sources for the V17 palette looks and the V22 template chrome; no text copied.

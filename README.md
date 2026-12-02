# Web Rescue Room

Paste a website address and a panel of specialist agents audits it, argues about what to fix first, and hands back one repair plan: what to do now, next and later.

This is the service copy of the app first built for the SSI Agent-A-Thon 2026. It calls DeepSeek and Anthropic directly with the owner's own keys, puts sign-in in front of every live audit, caps spend per user and per day, and can run one audit under up to five model configurations side by side to compare them. It never uses the competition's LiteLLM gateway.

## How the agents work together

```mermaid
flowchart TD
  U[Website address] --> G[Guard: sign-in, spend caps, AI budget]
  G --> F[Fetch the page and Google PageSpeed once]
  F --> C[Ten rooms collect facts in parallel, in code]
  C --> S[Scout names the site type]
  S --> R[Eight specialist rooms interpret their facts]
  R --> B[Benchmark coach compares with the best sites in that category]
  B --> P[Code merges duplicates, drops findings without evidence, finds disagreements]
  P -->|only when two rooms disagree| RB[The two rooms rebut each other]
  RB --> K[Critic rules on each disagreement]
  P -->|no disagreements| CH
  K --> CH[Chair writes one plan]
  CH --> O[NOW, at most three / NEXT / LATER]
```

Every step streams to the page as it happens, so you watch each specialist report, the critic rule and the chair write. If an AI call fails or the budget runs out, code fallbacks fill in and the page says so.

## What it checks

| Room | What it looks at |
|---|---|
| Scout | What kind of site this is, from its own page signals |
| Searchability | Titles, descriptions, headings, canonical tags, robots.txt, sitemap, structured data |
| Speed | Google PageSpeed Insights lab results |
| Shield | Passive security: response headers, TLS, DNS, exposed key types in shipped scripts |
| Access | Accessibility audits from Lighthouse, with a static fallback |
| Relevance | Whether the page matches what the site says it is for |
| Content | Google's helpful-content questions, answered with quoted evidence |
| Text slop | Leftover chatbot text, template placeholders, generic copy that could belong to any competitor |
| Design slop | Builder defaults and the untouched "AI template" look, scored on default values, not taste |
| Benchmark coach | How the best five sites in the same category handle the same thing |
| Critic | Rules on conflicts between rooms, only where code detected a real conflict |
| Chair | One plan: at most three items now, then next and later |

Scores are always computed in code. Agents interpret evidence and argue; they never set a number. Every finding quotes the text, header or audit it came from. The slop rooms report what a page reads or looks like, never who or what wrote it.

## Boundaries

- Passive checks only. The app reads what any browser visit would see. It never scans ports, guesses paths, submits forms or tries a found key.
- Public or made-up data only.
- No exemplar site is fetched while the app runs. The category playbooks in `docs/exemplars/` are built offline.

## Running it locally

Needs Node 22.18 or later (`npm run db:migrate` and the benchmark script load TypeScript with Node's type stripping).

```sh
npm install
cp .env.example .env.local
npm run dev
```

To judge client-rendered pages (an empty app shell in the server HTML) on what a visitor sees, install the headless browser once. Without it those pages are judged on their server HTML, as before:

```sh
npx playwright install chromium
```

Open http://localhost:3000. Every key is optional, and every key is server-only except `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, which Clerk puts in the browser by design. It is read when the app is built (the static pages and the proxy inline it), so set it before the build; a build without it has sign-in off until rebuilt:

- Comparisons and deep audits need a signed-in user. Live audits do too, except that a signed-out visitor may run a normal audit on DeepSeek V4.1 Flash while the Anonymous group allows it (100 a day for all such visitors together, 3 a day and one at a time each; `docs/ARCHITECTURE.md` "Audits without an account"). Sign-in is Clerk: set `CLERK_SECRET_KEY` and `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` from a Clerk application. Without them the app renders and makes no Clerk request; for local development set `DEV_AUTH_USER` to any id (for example `DEV_AUTH_USER=dev-owner`) to act as that user, and `DEV_ADMIN=1` to make it an admin. Both are honoured only when `NODE_ENV` is `development` or `test` (`next dev`, the tests). The recorded example needs no sign-in.
- `ADMIN_USER_IDS` lists the Clerk user ids allowed into the admin dashboard. An admin also needs a second factor, which comes from Cloudflare Access: an Access application on the service's domain covering `/admin`, with a policy that admits only `ADMIN_EMAILS` and requires multi-factor sign-in. The app verifies Access's signed token (`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`) on every admin request, so reaching the app another way (for example the host's own address) gets no admin. There is no switch to turn the second factor off.
- With no provider keys the app still runs every audit in code-only mode: real measurements, scores computed in code and a plan ordered by code rules, with no AI debate.
- `DEEPSEEK_API_KEY` and `ANTHROPIC_API_KEY` turn on the AI specialists, the critic and the chair. `SERVICE_DEFAULT_ROOMS_MODEL` and `SERVICE_DEFAULT_JUDGE_MODEL` choose the default models (DeepSeek Flash for the rooms and Claude Sonnet 5.5 for the critic and chair unless set).
- Spend caps are set in the admin dashboard and stored in Postgres: audits and USD per user per day, USD per user per month and a daily USD pool, each per model or for all models, globally and per group of users, plus a switch that turns all AI off. The seed allows 5 audits, $1.00 a day and $10.00 a month per user and $10.00 a day in total, with Claude Opus off for the default Free group and on for Trusted. Each run reserves its worst-case cost first and is settled with its real cost afterwards. Comparing all five configurations reserves about $4.72, so raise the group's per-user daily cap and the comparison size (`compare_max_models`, seeded at 4) to compare them all.
- `PSI_API_KEY` turns on Google's PageSpeed Insights lab results for Speed and Access. Without it those rooms say Google's data is unavailable and Access falls back to static checks.
- `DATABASE_URL` is the Postgres database (on Railway, the Postgres service's `DATABASE_URL`) that holds users, groups, limits, the spend ledger, the audit log, the result cache and the audit analytics (`/admin/analytics`: which sites are audited and by whom, with each finished single-page audit's results under 900 KB, while comparisons record the request only; signed-out visitors appear only as a keyed hash, never an IP address). Migrations in `db/migrations/` run when the server starts (retried in the background until the database answers), or with `npm run db:migrate`. Without it no run can reserve AI spend (live audits are code-only, comparisons are refused). If it is configured but cannot be read or written, live audits show the recorded example instead and comparisons are refused, since a run could not be counted. For local development and tests `DATABASE_URL=pglite:memory` (or `pglite:<directory>` to keep the data) runs an in-process Postgres with no server.
- `RECORDED_ONLY=1` serves only the recorded example and makes no live calls.
- `RENDER_JS=0` switches off the JavaScript renderer. Deployed, the root `Dockerfile` (selected by `railway.json`) builds on the official Playwright image, so Chromium is always there; declare any build-time `NEXT_PUBLIC_` variable as an `ARG` in it, since Railway passes service variables to a Docker build only that way.

Fill in `.env.local` with your own values. It is ignored by git and must never be committed. When deployed, set the same variables in the host's settings.

### Models and configurations

| Model id | Price per 1M tokens (in / out) | Note |
|---|---|---|
| `deepseek-flash` | $0.15 / $0.60 off-peak, double at peak | |
| `deepseek-v4-pro` | $0.66 / $1.98 off-peak, double at peak | no image input |
| `claude-haiku-5-5` | $0.10 / $0.50 (prompts up to 100K tokens) | no refusal fallback |
| `claude-sonnet-5-5` | $2.00 / $10.00 | |
| `claude-opus-5-5` | $4.00 / $20.00 | |

The judge is the critic and the chair; the rooms are the ten specialists. A configuration names both:

| Config id | Name | Judge | Rooms |
|---|---|---|---|
| `all-opus` | All Opus | Opus | Opus |
| `opus-sonnet` | Opus + Sonnet | Opus | Sonnet |
| `competition` | Sonnet + Haiku (budget mix) | Sonnet | Haiku |
| `deepseek` | DeepSeek | DeepSeek V4 Pro | DeepSeek Flash |
| `deepseek-opus` | Opus + DeepSeek | Opus | DeepSeek Flash |
| `fable-opus` | Fable + Opus | Claude Fable 5.2 | Opus |

Sonnet and Opus requests ask Anthropic to retry a refusal on another model. Haiku has no such fallback (the request field is an error there), so a Haiku refusal is final and that room shows its code-only result.

The audit form offers the service default, the six configurations and each single model. `/api/audit` takes an optional `"profile": {"rooms": "<model id>", "judge": "<model id>"}`.

To compare configurations on one site (needs a signed-in user and a key for each provider used):

```sh
curl -sN -X POST http://localhost:3000/api/compare -H 'content-type: application/json' \
  -d '{"url":"https://example.org","configs":["competition","deepseek"]}'
```

Every event carries `entry`, the config id it belongs to, and each run ends with a `usage` event (cost, calls, tokens) and `done`. The older body `{"url": "...", "models": ["deepseek-flash", "deepseek-v4-pro"]}` still works: each model runs both roles and its entry id is the model id. Its events are keyed by `entry` too (no longer `model`), so a reader that split the stream by `model` must switch.

### Deep audits

A deep audit examines a whole site instead of one page. It crawls the site the way a polite visitor would (robots.txt honoured, the site's own links and sitemap, at most one page a second, no log-out, cart or search addresses), runs every page it finds through the same specialists, and hands back one report: a site summary, the issues found across pages with every page they are on (and whether they probably sit in a shared template, so one fix covers them all), one repair plan for the site, and each page's own plan and evidence, with a picture of its first screen on a phone wherever Google's PageSpeed test ran. The report can be downloaded as a PDF.

Start one at `/deep` (signed in). Choose Standard (code checks on every page, AI and Google's lab test on up to 8 key pages) or Full (AI on every page), 10 to 100 pages, and a model, or code checks only, which costs nothing. The form shows the most the audit can cost before it starts, and that amount is reserved; you pay what it really costs. The job runs on the server: close the page and come back, and the report page picks up where it is. Deep audits are off unless an admin allows them: the "Deep audits" number on `/admin/limits` or a group's page (seeded at 2 a day for Trusted, 0 elsewhere).

Worst case per deep audit (what is reserved):

| Profile | Standard (8 AI pages) | Full 10 | Full 25 | Full 100 |
|---|---|---|---|---|
| Service default (Flash rooms, Sonnet judge) | $4.06 | $4.88 | $11.07 | $42.00 |
| `deepseek` | $1.34 | $1.64 | $3.92 | $15.28 |
| `competition` | $3.99 | $4.80 | $10.87 | $41.20 |
| `deepseek-opus` | $5.90 | $7.14 | $16.38 | $62.61 |
| `opus-sonnet` | $12.74 | $15.68 | $37.75 | $148.07 |
| `all-opus` | $17.60 | $21.76 | $52.95 | $208.87 |
| `fable-opus` | $19.40 | $24.03 | $58.79 | $232.56 |
| Code checks only | $0 | | | |

One deep audit may reserve at most half of what is left of the service's daily AI budget, so with the seeded $10.00 day one default Standard deep audit fits a day. `docs/ARCHITECTURE.md`, "Deep audits", has the crawl rules, the job lifecycle and the API.

### Benchmark

```sh
node scripts/benchmark.mjs --dry-run --sites a.org,b.org --repeats 1
node --env-file=.env.local scripts/benchmark.mjs --sites a.org,b.org --max-usd 30
```

The dry run calls nothing and prints each configuration's worst-case cost and the limits the app must allow. A real run needs `npm run dev` with `DEV_AUTH_USER` and `DATABASE_URL`, compares every configuration on each site through `/api/compare`, has a blind judge grade the answers, and refuses to start if the worst case is over `--max-usd`. Flags: `--configs`, `--models` (instead of configs), `--sites`, `--repeats`, `--judges`, `--max-usd`, `--out`. Reports go to `~/web-rescue-bench` by default and never into the repo, since they describe other people's sites.

Checks:

```sh
npx tsc --noEmit
npm run lint
npm test
npm run build
```

### Recording the example run

"Try the recorded example" replays a committed run from `src/data/recorded/`. Until a real run is recorded it replays `placeholder.json`, made-up data that the screen labels as a placeholder. To record a real run once the keys are set:

```sh
npm run dev
npm run record -- https://example.org
```

Run the app with `DEV_AUTH_USER` and `DATABASE_URL` set (`pglite:memory` is enough), since live audits need a signed-in user and a ledger to reserve spend in. The second command runs the audit through the app's own `/api/audit` route, saves `src/data/recorded/<site>-<timestamp>.json` with a labelled banner, and regenerates `src/data/recorded/index.ts` so the newest real recording is the one replayed. Use `--base http://localhost:3123` if the app runs on another port. Run `npm test` afterwards: it checks every recording.

## Documents

- `docs/PLAN.md`: the implementation plan, including what was borrowed from prior work and why
- `docs/ARCHITECTURE.md`: the contracts every room codes against, and the service's models, cost and comparison stream, and the accounts, limits and audit log contracts the admin dashboard and account page build on, and the deep audit's crawl, job and report
- `docs/research/`: the research behind the plan, with sources
- `docs/exemplars/`: the ten category playbooks used by the benchmark coach

## Status

All twelve rooms are built and wired into one streamed run: Scout, Searchability, Speed, Shield, Access, Relevance, Content, the text and design slop detectors, the benchmark coach, the critic and the chair. The screen shows the repair plan as a triage tag (red now, yellow next, green later), the disagreements code found with the critic's rulings, and each specialist's score with its working and quoted evidence.

Verified on 28 November 2026, with no AI key and no PageSpeed key (code-only):

- Type checks, lint, the test suite and the production build pass.
- Full audits of six public sites of different types (a government portal, a software product, a publisher, a charity, an online shop and an AI-builder portfolio) each finished in 9 to 18 seconds, against a 240-second internal deadline.
- PageSpeed Insights unavailability degrades cleanly: Speed shows Google's data as unavailable and Access uses its static checks.
- Refused and unreachable addresses (a private address, an IP literal, a 404 page) end with a plain message and nothing scored.

Deep audits, verified on 2 December 2026 on a local server with no AI key and no PageSpeed key (code checks only, nothing spent):

- Type checks, lint, the test suite and the production build pass.
- Standard deep audits of http://info.cern.ch (10 pages) and https://www.smashingmagazine.com (25 pages, 5,051 more addresses found and not visited) finished with a full report; the larger one took 106 s, about 3 s a page.
- A deep audit started from the form showed its progress while crawling and auditing, kept it across a page reload, and turned into the report when it finished.
- A server stopped mid-run resumed the job on restart with the pages already done kept; a cancel ended it with a partial report covering the pages done.
- The PDF of both reports downloaded (27 and 21 pages) with nothing blocked; in the PDF's browser context JavaScript stays off and an external image and stylesheet are aborted.
- The report page has no sideways scroll at 390 px wide.

Not yet verified:

- A deep audit with AI (Standard key pages or Full) against real models, its run time on slower models, and its peak memory on Railway.
- Any run with a real DeepSeek or Anthropic key, or a PageSpeed key. The AI paths are covered by tests with a stubbed DeepSeek API and a fake Claude client only, and the PageSpeed path only by a sample response.
- Sign-in with a real Clerk application, a real Cloudflare Access token for admins, and the ledger on a real Postgres server. Both are covered by tests with a fake Clerk directory and an in-process PGlite database only. The ledger's locks, its lock timeout and the restricted database role were checked once by hand on a local Postgres 16 server (docs/ARCHITECTURE.md, "Tests"), not on Railway's.
- A deployment on Railway, including the five-minute streamed response, the third-party lookups (DNS over HTTPS, hstspreload.org) from Railway's network, which headers Railway's edge sets behind the proxied Cloudflare domain (`X-Real-IP`, and whether a client-sent `X-Railway-Request-Id` is replaced), and that runs aborted on SIGTERM settle within the deploy's drain window (`RAILWAY_DEPLOYMENT_DRAINING_SECONDS`).
- The recorded example is still the made-up placeholder until a real run is recorded.

## Licence and credits

See `THIRD_PARTY_NOTICES.md` for the open-source work this project borrows from.

- AgriciDaniel/claude-seo, https://github.com/AgriciDaniel/claude-seo, MIT License: source of Searchability check rules (schema placeholders, retired schema types, required schema properties, canonical and sitemap probes, meta refresh, charset, duplicate head tags, the 2 MB HTML limit, dead Google Business links, local phone and postcode checks).
- zubair-trabzada/geo-seo-claude, https://github.com/zubair-trabzada/geo-seo-claude, MIT License: source of Searchability check rules (generic titles, the wider AI crawler list, Cloudflare's managed robots.txt section, sameAs profile links, the llms.txt format check).

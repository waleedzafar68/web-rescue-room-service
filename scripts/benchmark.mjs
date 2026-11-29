#!/usr/bin/env node
// Benchmark the models on real sites through the running app's POST /api/compare.
//
//   node scripts/benchmark.mjs --dry-run                         (plan and worst-case cost; calls nothing)
//   npm run dev                                                  (another terminal; DEV_AUTH_USER, DATABASE_URL
//                                                                 and the raised limits the dry run prints)
//   node --env-file=.env.local scripts/benchmark.mjs --max-usd 20 (judge keys come from this process)
//
// Options: --base http://localhost:3000, --sites a.com,b.org, --models id,id, --repeats 1,
// --judge claude-opus-5-5 | none, --judge2 deepseek-v4-pro, --max-usd N (required for a real run),
// --within 5 (recommendation: quality points from the best), --seed 1, --dry-run.
// Writes reports/benchmark-<timestamp>.md, .json (metrics, verdicts) and .events.ndjson (raw streams).
// Metric, judge and report code: src/lib/bench/ (tested with vitest).

import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Node runs the TypeScript modules natively (type stripping); this resolves their extensionless
// relative imports to .ts and marks .ts files as ES modules.
registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (err) {
      if (/^\.\.?\//.test(spec) && !/\.[cm]?[jt]s$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw err;
    }
  },
  load(url, ctx, next) {
    return url.endsWith(".ts") ? next(url, { ...ctx, format: "module-typescript" }) : next(url, ctx);
  },
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { MODEL_IDS, isModelId } = await import("../src/lib/models.ts");
const { DEFAULT_SITES, runBenchmark } = await import("../src/lib/bench/run.ts");
const { markdownReport, planText, summariseBenchmark } = await import("../src/lib/bench/report.ts");

function fail(msg) {
  console.error(`benchmark: ${msg}`);
  process.exit(1);
}

const { values: a } = parseArgs({
  options: {
    base: { type: "string", default: process.env.BENCH_BASE_URL || "http://localhost:3000" },
    sites: { type: "string" },
    models: { type: "string" },
    repeats: { type: "string", default: "1" },
    judge: { type: "string", default: "claude-opus-5-5" },
    judge2: { type: "string" },
    "max-usd": { type: "string" },
    within: { type: "string", default: "5" },
    seed: { type: "string", default: "1" },
    "dry-run": { type: "boolean", default: false },
  },
});

const list = (s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
const models = list(a.models) ?? [...MODEL_IDS];
const judges = [a.judge === "none" ? undefined : a.judge, a.judge2].filter(Boolean);
for (const m of [...models, ...judges]) if (!isModelId(m)) fail(`unknown model "${m}". Known: ${MODEL_IDS.join(", ")}.`);
if (new Set(models).size !== models.length || models.length > 4) fail("--models takes one to four different ids.");
if (new Set(judges).size !== judges.length) fail("--judge2 must differ from --judge.");
const num = (name, v, min) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) fail(`--${name} must be a number >= ${min}.`);
  return n;
};
const config = {
  base: a.base.replace(/\/+$/, ""),
  sites: list(a.sites) ?? DEFAULT_SITES,
  models,
  repeats: Math.floor(num("repeats", a.repeats, 1)),
  judges,
  maxUsd: a["max-usd"] === undefined ? Infinity : num("max-usd", a["max-usd"], 0),
  seed: Math.floor(num("seed", a.seed, 0)),
  withinPoints: num("within", a.within, 0),
};

console.log(planText(config));
if (a["dry-run"]) process.exit(0);
if (!Number.isFinite(config.maxUsd)) fail("a real run spends the owner's credits: pass --max-usd (see the worst case above).");

async function compare(site, ids) {
  let res;
  try {
    res = await fetch(`${config.base}/api/compare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: site, models: ids }) });
  } catch {
    throw new Error(`could not reach ${config.base}. Start the app first with npm run dev.`);
  }
  const events = (await res.text())
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((e) => e.type !== "heartbeat");
  if (res.status === 401) fail("the app answered 401: set DEV_AUTH_USER for next dev (or sign in).");
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${events[0]?.message ?? "no body"}`);
  return events;
}

const { createLlmClient } = await import("../src/lib/llm.ts");
const judgeClient = (model, budgetUsd) => createLlmClient({ profile: { rooms: model, judge: model }, budgetUsd });
// Checked before any spend, so a missing judge key never wastes the comparisons.
for (const j of judges) if (!judgeClient(j, 0).available) fail(`no API key in this process for the judge ${j}. Run with node --env-file=.env.local, or --judge none.`);

const result = await runBenchmark(config, { compare, judgeClient, log: (m) => console.log(m) });
const summary = summariseBenchmark(result);
const stamp = result.startedAt.slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
const dir = join(ROOT, "reports");
mkdirSync(dir, { recursive: true });
const base = join(dir, `benchmark-${stamp}`);
writeFileSync(`${base}.json`, `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(`${base}.events.ndjson`, result.siteRuns.map((s) => JSON.stringify({ site: s.site, repeat: s.repeat, error: s.error, events: s.events })).join("\n") + "\n");
writeFileSync(`${base}.md`, markdownReport(summary));
console.log(`\nSpent $${summary.spend.totalUsd.toFixed(4)}. ${summary.recommendation.model ? `Recommended: ${summary.recommendation.model}.` : summary.recommendation.reason}`);
console.log(`Wrote reports/benchmark-${stamp}.md, .json and .events.ndjson.`);

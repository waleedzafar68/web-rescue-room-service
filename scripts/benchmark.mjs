#!/usr/bin/env node
// Benchmark the model configurations on real sites through the running app's POST /api/compare.
//
//   node scripts/benchmark.mjs --dry-run                         (plan and worst-case cost; calls nothing)
//   npm run dev                                                  (another terminal; DEV_AUTH_USER, DATABASE_URL
//                                                                 and the raised limits the dry run prints)
//   node --env-file=.env.local scripts/benchmark.mjs --sites a.org,b.org --max-usd 30
//                                                                (judge keys come from this process)
//
// Options: --base http://localhost:3000, --sites a.com,b.org, --configs id,id (default: all in
// CONFIGS), --models id,id (instead of --configs: each model for both roles), --repeats 1,
// --judges claude-opus-5-5[,deepseek-v4-pro] | none, --max-usd N (required for a real run: it refuses
// to start when the worst case is over it, and stops before a step that could pass it),
// --within 5 (recommendation: quality points from the best), --seed 1,
// --out DIR (default ~/web-rescue-bench; never inside this repo), --dry-run.
// Writes DIR/benchmark-<timestamp>.md, .json (metrics, verdicts) and .events.ndjson (raw streams).
// They describe third-party sites, so they stay out of the repo.
// Metric, judge and report code: src/lib/bench/ (tested with vitest).

import { appendFileSync, existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
const { CONFIG_IDS, CONFIGS, MAX_COMPARE_ENTRIES, MODEL_IDS, isConfigId, isModelId, modelConfig } = await import("../src/lib/models.ts");
const { DEFAULT_SITES, estimate, runBenchmark } = await import("../src/lib/bench/run.ts");
const { consoleSummary, markdownReport, planText, summariseBenchmark } = await import("../src/lib/bench/report.ts");

function fail(msg) {
  console.error(`benchmark: ${msg}`);
  process.exit(1);
}

const { values: a } = parseArgs({
  options: {
    base: { type: "string", default: process.env.BENCH_BASE_URL || "http://localhost:3000" },
    sites: { type: "string" },
    configs: { type: "string" },
    models: { type: "string" },
    repeats: { type: "string", default: "1" },
    judges: { type: "string", default: "claude-opus-5-5" },
    "max-usd": { type: "string" },
    within: { type: "string", default: "5" },
    seed: { type: "string", default: "1" },
    out: { type: "string", default: join(homedir(), "web-rescue-bench") },
    "dry-run": { type: "boolean", default: false },
  },
});

const list = (s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
if (a.configs && a.models) fail("pass --configs or --models, not both: one comparison takes one kind.");
const ids = list(a.models) ?? list(a.configs) ?? [...CONFIG_IDS];
// list() returns [] (not undefined) for "," or " ", so an empty list is caught here rather than defaulted.
if (!ids.length) fail(`--${a.models ? "models" : "configs"} takes one to ${MAX_COMPARE_ENTRIES} different ids.`);
const known = a.models ? isModelId : isConfigId;
for (const id of ids) if (!known(id)) fail(`unknown ${a.models ? "model" : "config"} "${id}". Known: ${(a.models ? MODEL_IDS : CONFIG_IDS).join(", ")}.`);
if (new Set(ids).size !== ids.length || ids.length > MAX_COMPARE_ENTRIES) fail(`--${a.models ? "models" : "configs"} takes one to ${MAX_COMPARE_ENTRIES} different ids.`);
const entries = a.models ? ids.map(modelConfig) : ids.map((id) => CONFIGS.find((c) => c.id === id));
const judges = a.judges === "none" ? [] : (list(a.judges) ?? []);
if (a.judges !== "none" && !judges.length) fail("--judges takes one or two model ids, or none.");
for (const j of judges) if (!isModelId(j)) fail(`unknown judge "${j}". Known: ${MODEL_IDS.join(", ")}.`);
if (new Set(judges).size !== judges.length || judges.length > 2) fail("--judges takes one or two different model ids, or none.");
const num = (name, v, min) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) fail(`--${name} must be a number >= ${min}.`);
  return n;
};
const out = resolve(a.out);
// Through symlinks: the nearest existing ancestor of out, resolved, against the resolved repo root.
let near = out;
while (!existsSync(near)) near = dirname(near);
const rel = relative(realpathSync(ROOT), join(realpathSync(near), relative(near, out)));
if (rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..")) fail(`--out ${out} is inside the repo; reports describe third-party sites, so write them elsewhere.`);
const config = {
  base: a.base.replace(/\/+$/, ""),
  sites: list(a.sites) ?? DEFAULT_SITES,
  entries,
  repeats: Math.floor(num("repeats", a.repeats, 1)),
  judges,
  maxUsd: a["max-usd"] === undefined ? Infinity : num("max-usd", a["max-usd"], 0),
  seed: Math.floor(num("seed", a.seed, 0)),
  withinPoints: num("within", a.within, 0),
};

if (!config.sites.length) fail("--sites takes one or more sites.");
console.log(planText(config));
console.log(`Reports would go to ${out}`);
if (a["dry-run"]) process.exit(0);
if (!Number.isFinite(config.maxUsd)) fail("a real run spends the owner's credits: pass --max-usd (see the worst case above).");
const worst = estimate(config).totalUsd;
if (worst > config.maxUsd) fail(`the worst case $${worst.toFixed(2)} is over --max-usd $${config.maxUsd.toFixed(2)}. Raise it, or run fewer configs, sites or judges.`);

// Before any spend: the output folder must exist and take a file, or the results would be lost.
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
const base = join(out, `benchmark-${stamp}`);
try {
  mkdirSync(out, { recursive: true });
  writeFileSync(`${base}.probe`, "");
  unlinkSync(`${base}.probe`);
} catch (err) {
  fail(`cannot write to --out ${out} (${err.code ?? err.message}). Nothing was spent.`);
}

// Each comparison's events go to the .events.ndjson as it finishes, so a crash or Ctrl-C keeps them;
// the file is rewritten with repeats and errors at the end.
async function compare(site, list) {
  const events = await compareOnce(site, list);
  appendFileSync(`${base}.events.ndjson`, `${JSON.stringify({ site, events })}\n`);
  return events;
}

async function compareOnce(site, list) {
  const body = a.models ? { url: site, models: list.map((e) => e.id) } : { url: site, configs: list.map((e) => e.id) };
  let res;
  try {
    res = await fetch(`${config.base}/api/compare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error(`could not reach ${config.base}. Start the app first with npm run dev.`);
  }
  const events = (await res.text())
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((e) => e.type !== "heartbeat");
  if (res.status === 401) fail("the app answered 401: set DEV_AUTH_USER for next dev (or sign in).");
  // A refusal before the stream (its body is one fatal error event) spent nothing; return it as the comparison's events.
  if (!res.ok) return events[0]?.type === "error" ? events : [{ type: "error", t: 0, code: `http_${res.status}`, message: "no body", fatal: true }];
  return events;
}

const { createLlmClient } = await import("../src/lib/llm.ts");
const judgeClient = (model, budgetUsd) => createLlmClient({ profile: { rooms: model, judge: model }, budgetUsd });
// Checked before any spend, so a missing judge key never wastes the comparisons.
for (const j of judges) if (!judgeClient(j, 0).available) fail(`no API key in this process for the judge ${j}. Run with node --env-file=.env.local, or --judges none.`);

const result = await runBenchmark(config, { compare, judgeClient, log: (m) => console.log(m) });
const summary = summariseBenchmark(result);
writeFileSync(`${base}.json`, `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(`${base}.events.ndjson`, result.siteRuns.map((s) => JSON.stringify({ site: s.site, repeat: s.repeat, error: s.error, events: s.events })).join("\n") + "\n");
writeFileSync(`${base}.md`, markdownReport(summary));
console.log(`\n${consoleSummary(summary)}`);
console.log(`\nSpent $${summary.spend.totalUsd.toFixed(4)}. ${summary.recommendation.entry ? `Recommended: ${summary.recommendation.entry}.` : summary.recommendation.reason}`);
console.log(`Wrote ${base}.md, .json and .events.ndjson.`);

#!/usr/bin/env node
// Benchmark the model configurations on real sites through the running app's POST /api/compare.
//
//   node scripts/benchmark.mjs --dry-run                         (plan and worst-case cost; calls nothing)
//   npm run dev                                                  (another terminal; DEV_AUTH_USER, DATABASE_URL
//                                                                 and the raised limits the dry run prints)
//   node --env-file=.env.local scripts/benchmark.mjs --sites a.org,b.org --max-usd 30
//                                                                (judge keys come from this process)
//
// Options: --base http://localhost:3000, --sites a.com,b.org, --configs id,id (default: the five
// baseline configs, DEFAULT_CONFIG_IDS; fable-opus is opt-in; up to MAX_COMPARE_ENTRIES), --models
// id,id (instead of --configs: each model for both roles), --repeats 1,
// --judges claude-opus-5-5[,deepseek-v4-pro] | none, --max-usd N (required for a real run: it refuses
// to start when the worst case is over it, and stops before a step that could pass it),
// --within 5 (recommendation: quality points from the best), --seed 1,
// --rubric 1 | 2 | 1,2 (judge rubric; 1 is the baseline's and stays unchanged, 2 runs beside it),
// --from-events FILE.events.ndjson (replay saved comparisons: no audits, only the judges spend;
// verdicts in the sibling FILE.json from judges and rubrics not re-run are kept, so --judges none
// reproduces the old quality and adds the new columns), --compare-to OLD.json (per-config change
// in quality with its noise band), --answer-key KEY.json (repeatable; a room scored in code against
// the owner's key), --out DIR (default ~/web-rescue-bench), --dry-run. Every file path given must
// be outside this repo.
// Writes DIR/benchmark-<timestamp>.md, .json (metrics, verdicts) and .events.ndjson (raw streams).
// They describe third-party sites, so they stay out of the repo.
// Metric, judge and report code: src/lib/bench/ (tested with vitest).

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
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
const { DEFAULT_CONFIG_IDS, DEFAULT_SITES, estimate, runBenchmark } = await import("../src/lib/bench/run.ts");
const { parseAnswerKey } = await import("../src/lib/bench/answerKey.ts");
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
    rubric: { type: "string", default: "1" },
    "from-events": { type: "string" },
    "compare-to": { type: "string" },
    "answer-key": { type: "string", multiple: true, default: [] },
    out: { type: "string", default: join(homedir(), "web-rescue-bench") },
    "dry-run": { type: "boolean", default: false },
  },
});

// Through symlinks: the nearest existing ancestor of p, resolved, against the resolved repo root.
function insideRepo(p) {
  let near = p;
  while (!existsSync(near)) near = dirname(near);
  const rel = relative(realpathSync(ROOT), join(realpathSync(near), relative(near, p)));
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}
const outsideFile = (flag, p) => {
  const abs = resolve(p);
  if (insideRepo(abs)) fail(`--${flag} ${abs} is inside the repo; benchmark files describe third-party sites (and answer keys stay private), so keep them elsewhere.`);
  if (!existsSync(abs)) fail(`--${flag} ${abs} does not exist.`);
  return abs;
};
const readJson = (flag, p) => {
  try {
    return JSON.parse(readFileSync(outsideFile(flag, p), "utf8"));
  } catch (err) {
    fail(`--${flag} ${p}: ${err.message}`);
  }
};

// A replay reads the saved comparisons: one {site, repeat, error, events} line each.
const replayLines = a["from-events"]
  ? readFileSync(outsideFile("from-events", a["from-events"]), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .map((l) => ({ ...l, repeat: l.repeat ?? 1 }))
  : null;
const recordedIds = replayLines ? [...new Set(replayLines.flatMap((l) => l.events.map((e) => e.entry).filter(Boolean)))] : [];

const list = (s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
const range = `one to ${MAX_COMPARE_ENTRIES} different ids`;
if (a.configs && a.models) fail("pass --configs or --models, not both: one comparison takes one kind.");
const recordedModels = replayLines && !a.configs && recordedIds.length && recordedIds.every(isModelId);
const ids =
  list(a.models) ??
  list(a.configs) ??
  (replayLines ? [...CONFIGS.map((c) => c.id).filter((id) => recordedIds.includes(id)), ...MODEL_IDS.filter((id) => recordedIds.includes(id))] : [...DEFAULT_CONFIG_IDS]);
const byModel = a.models || recordedModels;
// list() returns [] (not undefined) for "," or " ", so an empty list is caught here rather than defaulted.
if (!ids.length) fail(`--${byModel ? "models" : "configs"} takes ${range}.`);
const known = byModel ? isModelId : isConfigId;
for (const id of ids) if (!known(id)) fail(`unknown ${byModel ? "model" : "config"} "${id}". Known: ${(byModel ? MODEL_IDS : CONFIG_IDS).join(", ")}.`);
if (new Set(ids).size !== ids.length || ids.length > MAX_COMPARE_ENTRIES) fail(`--${byModel ? "models" : "configs"} takes ${range}.`);
if (replayLines) for (const id of ids) if (!recordedIds.includes(id)) fail(`--from-events holds no run of "${id}". Recorded: ${recordedIds.join(", ")}.`);
const entries = byModel ? ids.map(modelConfig) : ids.map((id) => CONFIGS.find((c) => c.id === id));
const rubrics = [...new Set((list(a.rubric) ?? []).map(Number))];
if (!rubrics.length || rubrics.some((r) => r !== 1 && r !== 2)) fail("--rubric takes 1, 2 or 1,2.");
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
if (insideRepo(out)) fail(`--out ${out} is inside the repo; reports describe third-party sites, so write them elsewhere.`);
const answerKeys = a["answer-key"].map((p) => {
  try {
    return parseAnswerKey(readJson("answer-key", p));
  } catch (err) {
    fail(err.message);
  }
});
const before = a["compare-to"] ? { label: a["compare-to"].split(sep).at(-1), verdicts: readJson("compare-to", a["compare-to"]).verdicts ?? [] } : undefined;
const config = {
  base: a.base.replace(/\/+$/, ""),
  sites: replayLines ? [...new Set(replayLines.map((l) => l.site))].filter((s) => !list(a.sites) || list(a.sites).includes(s)) : (list(a.sites) ?? DEFAULT_SITES),
  entries,
  repeats: replayLines ? Math.max(...replayLines.map((l) => l.repeat)) : Math.floor(num("repeats", a.repeats, 1)),
  judges,
  maxUsd: a["max-usd"] === undefined ? Infinity : num("max-usd", a["max-usd"], 0),
  seed: Math.floor(num("seed", a.seed, 0)),
  withinPoints: num("within", a.within, 0),
  rubrics,
  ...(replayLines ? { replay: true } : {}),
};

// Verdicts the replayed run already has, from judges and rubrics this replay does not re-run, on
// the sites and repeats this replay covers (--sites narrows both).
const sibling = a["from-events"]?.replace(/\.events\.ndjson$/, ".json");
const priorVerdicts =
  sibling && sibling !== a["from-events"] && existsSync(resolve(sibling))
    ? (readJson("from-events", sibling).verdicts ?? []).filter(
        (v) =>
          !(judges.includes(v.judge) && rubrics.includes(v.rubric ?? 1)) &&
          ids.some((id) => v.candidates.some((c) => c.entry === id)) &&
          config.sites.includes(v.site) &&
          v.repeat <= config.repeats,
      )
    : [];
if (!config.sites.length) fail("--sites takes one or more sites.");
console.log(planText(config));
if (replayLines) console.log(`Replaying ${replayLines.length} saved comparisons from ${resolve(a["from-events"])}; ${priorVerdicts.length} earlier verdicts kept.`);
if (answerKeys.length) console.log(`Answer keys: ${answerKeys.map((k) => `${k.room} on ${k.site} (${k.rows.length} rows)`).join("; ")}.`);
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
async function compare(site, list, repeat) {
  if (replayLines) {
    // Only the chosen entries' events, so a narrower replay judges and reports just those.
    const line = replayLines.find((l) => l.site === site && l.repeat === repeat);
    if (!line) throw new Error(`no saved comparison of ${site} (repeat ${repeat}).`);
    const keep = new Set(list.map((e) => e.id));
    return line.events.filter((e) => !e.entry || keep.has(e.entry));
  }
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
// No server-side refusal fallback: a fallback model's verdict would be recorded as this judge's.
const judgeClient = (model, budgetUsd) => createLlmClient({ profile: { rooms: model, judge: model }, budgetUsd, serverFallback: false });
// Checked before any spend, so a missing judge key never wastes the comparisons.
for (const j of judges) if (!judgeClient(j, 0).available) fail(`no API key in this process for the judge ${j}. Run with node --env-file=.env.local, or --judges none.`);

const result = await runBenchmark(config, { compare, judgeClient, log: (m) => console.log(m), priorVerdicts });
const summary = summariseBenchmark(result, { before, answerKeys });
writeFileSync(`${base}.json`, `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(`${base}.events.ndjson`, result.siteRuns.map((s) => JSON.stringify({ site: s.site, repeat: s.repeat, error: s.error, events: s.events })).join("\n") + "\n");
writeFileSync(`${base}.md`, markdownReport(summary));
console.log(`\n${consoleSummary(summary)}`);
console.log(`\nSpent $${summary.spend.totalUsd.toFixed(4)}. ${summary.recommendation.entry ? `Recommended: ${summary.recommendation.entry}.` : summary.recommendation.reason}`);
console.log(`On the rooms that asked the model: ${summary.recommendationV2.entry ? `recommended ${summary.recommendationV2.entry}.` : summary.recommendationV2.reason}`);
console.log(`Wrote ${base}.md, .json and .events.ndjson.`);

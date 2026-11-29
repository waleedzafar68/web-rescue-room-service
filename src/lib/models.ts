// The service's model registry and cost maths (docs/ARCHITECTURE.md "Service: models, cost and
// quotas"). Prices are USD per 1M tokens, checked 2026-11-29: DeepSeek from
// https://api-docs.deepseek.com/quick_start/pricing, Claude from Anthropic's model docs.
// Pure: no network, no environment reads except defaultProfile().

export const MODEL_IDS = ["deepseek-flash", "deepseek-v4-pro", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"] as const;
export type ModelId = (typeof MODEL_IDS)[number];
export type Provider = "deepseek" | "anthropic";

// rooms: the ten rooms and their rebuttals. judge: the critic and the chair (requests with tier "main").
export const ROLES = ["rooms", "judge"] as const;
export type Role = (typeof ROLES)[number];

// Which model answers each role in one audit run.
export interface ModelProfile {
  rooms: ModelId;
  judge: ModelId;
}

export interface Price {
  input: number; // uncached input (DeepSeek: cache miss)
  cacheRead: number; // cached input (DeepSeek: cache hit)
  cacheWrite: number; // Claude 5-minute cache write; DeepSeek has none, so it is the input price
  output: number; // includes thinking tokens
}

// Token counts of one billed attempt, in the provider-neutral shape costUsd prices.
export interface Usage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface RoleSettings {
  // max_tokens sent is max(request maxTokens, this). Thinking counts against it on Claude and on
  // DeepSeek with thinking on, so it carries the headroom; it is also the budgeting cap per call.
  maxTokens: number;
  // Claude: output_config.effort. DeepSeek: reasoning_effort, only when thinking is on.
  effort?: "low" | "medium" | "high";
  // DeepSeek only: thinking {type: enabled|disabled}. Claude 5.5 models always think adaptively.
  thinking?: boolean;
  timeoutMs: number;
}

export interface ModelSpec {
  id: ModelId;
  provider: Provider;
  apiModel: string; // the id sent to the provider
  displayName: string;
  images: boolean; // an image request to a model without image input goes text-only
  price: Price; // DeepSeek: off-peak
  peakPrice?: Price; // DeepSeek only: see isPeak
  // Haiku only: a prompt over overTokens input tokens (cached included) bills every token at price.
  longPrompt?: { overTokens: number; price: Price };
  roles: Record<Role, RoleSettings>;
  // Claude only: the request asks for Anthropic's server-side refusal fallback. Haiku 5.5 has none
  // (a "fallbacks" field is a 400), so its refusal is final.
  serverFallback: boolean;
}

const DEEPSEEK_ROLES: Record<Role, RoleSettings> = {
  rooms: { maxTokens: 1_000, thinking: false, timeoutMs: 60_000 },
  judge: { maxTokens: 8_192, thinking: true, effort: "low", timeoutMs: 150_000 },
};
const CLAUDE_ROLES: Record<Role, RoleSettings> = {
  rooms: { maxTokens: 3_000, effort: "low", timeoutMs: 90_000 },
  judge: { maxTokens: 6_000, effort: "medium", timeoutMs: 150_000 },
};

export const MODELS: Record<ModelId, ModelSpec> = {
  "deepseek-flash": {
    id: "deepseek-flash",
    provider: "deepseek",
    apiModel: "deepseek-flash",
    displayName: "DeepSeek V4.1 Flash",
    images: true,
    price: { input: 0.15, cacheRead: 0.003, cacheWrite: 0.15, output: 0.6 },
    peakPrice: { input: 0.3, cacheRead: 0.006, cacheWrite: 0.3, output: 1.2 },
    roles: DEEPSEEK_ROLES,
    serverFallback: false,
  },
  "deepseek-v4-pro": {
    id: "deepseek-v4-pro",
    provider: "deepseek",
    apiModel: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    images: false,
    price: { input: 0.66, cacheRead: 0.022, cacheWrite: 0.66, output: 1.98 },
    peakPrice: { input: 1.32, cacheRead: 0.044, cacheWrite: 1.32, output: 3.96 },
    roles: DEEPSEEK_ROLES,
    serverFallback: false,
  },
  "claude-haiku-5-5": {
    id: "claude-haiku-5-5",
    provider: "anthropic",
    apiModel: "claude-haiku-5-5",
    displayName: "Claude Haiku 5.5",
    images: true,
    // Prompts up to 100K tokens (ours are about 4K); longer prompts bill $0.50 / $2.50.
    price: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    longPrompt: { overTokens: 100_000, price: { input: 0.5, cacheRead: 0.05, cacheWrite: 0.625, output: 2.5 } },
    roles: CLAUDE_ROLES,
    serverFallback: false,
  },
  "claude-sonnet-5-5": {
    id: "claude-sonnet-5-5",
    provider: "anthropic",
    apiModel: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    images: true,
    price: { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
    roles: CLAUDE_ROLES,
    serverFallback: true,
  },
  "claude-opus-5-5": {
    id: "claude-opus-5-5",
    provider: "anthropic",
    apiModel: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    images: true,
    price: { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
    roles: CLAUDE_ROLES,
    serverFallback: true,
  },
  // Thinking always on, no prefill or sampling parameters (as for every Claude model here). Server-side
  // fallback support is not documented for it, so a refusal is final rather than risking a 400.
  "claude-fable-5-2": {
    id: "claude-fable-5-2",
    provider: "anthropic",
    apiModel: "claude-fable-5-2",
    displayName: "Claude Fable 5.2",
    images: true,
    price: { input: 8, cacheRead: 0.2, cacheWrite: 10, output: 40 },
    roles: CLAUDE_ROLES,
    serverFallback: false,
  },
};

// Models a Claude server-side refusal fallback ("fallbacks": "default") can answer with. Billing
// follows the model that answered; an unknown one is billed at the dearest of these.
const FALLBACK_PRICES: Record<string, Price> = {
  "claude-sonnet-5": { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 10 },
  "claude-opus-5": { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  "claude-opus-4-8": { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
};
const DEAREST = FALLBACK_PRICES["claude-opus-5"];

export function isModelId(v: unknown): v is ModelId {
  return typeof v === "string" && (MODEL_IDS as readonly string[]).includes(v);
}

// DeepSeek peak: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. DeepSeek bills Chinese public
// holidays off-peak; they are treated as peak here on purpose, so a holiday is over-charged, never under.
export function isPeak(at: Date): boolean {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const m = at.getUTCHours() * 60 + at.getUTCMinutes();
  return (m >= 60 && m < 240) || (m >= 360 && m < 600);
}

function priceFor(model: string, at: Date, inputTokens: number): Price {
  const spec = isModelId(model) ? MODELS[model] : undefined;
  if (!spec) return FALLBACK_PRICES[model] ?? DEAREST;
  if (spec.longPrompt && inputTokens > spec.longPrompt.overTokens) return spec.longPrompt.price;
  return spec.peakPrice && isPeak(at) ? spec.peakPrice : spec.price;
}

// Cost of one billed attempt. model is a registry id, or the provider model id that answered (a
// Claude refusal fallback). at is when the request was made (DeepSeek peak pricing).
export function costUsd(model: ModelId | string, usage: Usage, at: Date): number {
  const p = priceFor(model, at, usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens);
  return (
    (usage.inputTokens * p.input + usage.cacheReadTokens * p.cacheRead + usage.cacheWriteTokens * p.cacheWrite + usage.outputTokens * p.output) /
    1_000_000
  );
}

// One attempt with every input token uncached and every allowed output token used, at the peak price.
function attemptUsd(model: ModelId, inputTokens: number, maxTokens: number): number {
  const spec = MODELS[model];
  const p = spec.longPrompt && inputTokens > spec.longPrompt.overTokens ? spec.longPrompt.price : (spec.peakPrice ?? spec.price);
  return (inputTokens * p.input + maxTokens * p.output) / 1_000_000;
}

// The second attempt a server-side refusal fallback bills, at the dearest fallback model's price.
const fallbackUsd = (model: ModelId, inputTokens: number, maxTokens: number, fallback = MODELS[model].serverFallback): number =>
  fallback ? (inputTokens * DEAREST.input + maxTokens * DEAREST.output) / 1_000_000 : 0;

// The most one call can cost. A server-side refusal fallback bills the declined attempt and then a
// second attempt at the fallback model's (possibly dearer) price, so that attempt is counted too.
// fallback false: the request asks for no fallback (the benchmark judge), so none is billed.
export function worstCallUsd(model: ModelId, inputTokens: number, maxTokens: number, fallback = MODELS[model].serverFallback): number {
  return attemptUsd(model, inputTokens, maxTokens) + fallbackUsd(model, inputTokens, maxTokens, fallback);
}

// Assumptions behind a run's worst case. Measured on 2026-11-29 (three public sites, code-only):
// every prompt was 3,000 to 10,000 characters, about 1,000 to 3,000 tokens; 4,000 adds room for the
// screenshot and a retry's longer transcript.
const ASSUMED_INPUT_TOKENS = 4_000;
// rooms: ten rooms, up to four rebuttals and two retries. judge: critic, chair and one retry.
const CALLS_PER_RUN: Record<Role, number> = { rooms: 16, judge: 3 };
// Calls one run has in flight at once: the run client's default concurrency for the rooms; the
// critic and the chair run one after the other.
export const RUN_CONCURRENCY = 3;
const IN_FLIGHT: Record<Role, number> = { rooms: RUN_CONCURRENCY, judge: 1 };

// The pre-run reservation for one audit with this profile: every call answering in one attempt,
// plus a refusal fallback's second attempt for each call that can be in flight at once. It is also
// the run's spend ceiling: the run client admits a call only if that call's worstCallUsd (fallback
// included) still fits next to the calls in flight, so a run never costs more than this, and with
// no fallback billed every call this estimate counts is admitted.
export function runEstimateUsd(profile: ModelProfile): number {
  return Object.values(estimateByModel(profile)).reduce((a, b) => a + b, 0);
}

// runEstimateUsd split by the model each role uses (one entry when both roles use the same model):
// what the ledger reserves against each model's caps.
export function estimateByModel(profile: ModelProfile): Partial<Record<ModelId, number>> {
  const out: Partial<Record<ModelId, number>> = {};
  for (const role of ROLES) {
    const model = profile[role];
    const { maxTokens } = MODELS[model].roles[role];
    out[model] =
      (out[model] ?? 0) + CALLS_PER_RUN[role] * attemptUsd(model, ASSUMED_INPUT_TOKENS, maxTokens) + IN_FLIGHT[role] * fallbackUsd(model, ASSUMED_INPUT_TOKENS, maxTokens);
  }
  return out;
}

// estimateByModel summed per model over several profiles: what the ledger reserves for a comparison.
export function compareEstimateByModel(profiles: readonly ModelProfile[]): Partial<Record<ModelId, number>> {
  const out: Partial<Record<ModelId, number>> = {};
  for (const p of profiles) for (const [m, usd] of Object.entries(estimateByModel(p)) as [ModelId, number][]) out[m] = (out[m] ?? 0) + usd;
  return out;
}

// SERVICE_DEFAULT_ROOMS_MODEL / SERVICE_DEFAULT_JUDGE_MODEL, else deepseek-flash rooms and a
// claude-sonnet-5-5 judge. An unknown id in the environment falls back to the default.
export function defaultProfile(): ModelProfile {
  const rooms = process.env.SERVICE_DEFAULT_ROOMS_MODEL?.trim();
  const judge = process.env.SERVICE_DEFAULT_JUDGE_MODEL?.trim();
  return { rooms: isModelId(rooms) ? rooms : "deepseek-flash", judge: isModelId(judge) ? judge : "claude-sonnet-5-5" };
}

// A profile from a request body, or null when it is not one.
export function parseProfile(v: unknown): ModelProfile | null {
  const p = v as Partial<Record<Role, unknown>> | null;
  return p && typeof p === "object" && isModelId(p.rooms) && isModelId(p.judge) ? { rooms: p.rooms, judge: p.judge } : null;
}

export function providersOf(profile: ModelProfile): Provider[] {
  return [...new Set(ROLES.map((r) => MODELS[profile[r]].provider))];
}

// A named profile: what the audit picker offers, one comparison column, one benchmark entry.
export interface ModelConfig {
  id: string;
  label: string;
  profile: ModelProfile;
}

// Six, so one comparison can run every config in CONFIGS; compare_max_models may lower it.
export const MAX_COMPARE_ENTRIES = 6;

export const CONFIG_IDS = ["all-opus", "opus-sonnet", "competition", "deepseek", "deepseek-opus", "fable-opus"] as const;
export type ConfigId = (typeof CONFIG_IDS)[number];

export const CONFIGS: readonly (ModelConfig & { id: ConfigId })[] = [
  { id: "all-opus", label: "All Opus", profile: { rooms: "claude-opus-5-5", judge: "claude-opus-5-5" } },
  { id: "opus-sonnet", label: "Opus + Sonnet", profile: { rooms: "claude-sonnet-5-5", judge: "claude-opus-5-5" } },
  { id: "competition", label: "Sonnet + Haiku (competition mix)", profile: { rooms: "claude-haiku-5-5", judge: "claude-sonnet-5-5" } },
  { id: "deepseek", label: "DeepSeek", profile: { rooms: "deepseek-flash", judge: "deepseek-v4-pro" } },
  { id: "deepseek-opus", label: "Opus + DeepSeek", profile: { rooms: "deepseek-flash", judge: "claude-opus-5-5" } },
  { id: "fable-opus", label: "Fable + Opus", profile: { rooms: "claude-opus-5-5", judge: "claude-fable-5-2" } },
];

export function isConfigId(v: unknown): v is ConfigId {
  return typeof v === "string" && (CONFIG_IDS as readonly string[]).includes(v);
}

// The key of a set of configs (an audit of one, a comparison of several): the ids in CONFIGS order, joined by "+".
export const planKey = (ids: readonly ConfigId[]): string => CONFIGS.filter((c) => ids.includes(c.id)).map((c) => c.id).join("+");

export function configProfile(id: ConfigId): ModelProfile {
  return CONFIGS.find((c) => c.id === id)!.profile;
}

// One model for both roles, labelled with its name (a single-model choice or comparison column).
export const modelConfig = (m: ModelId): ModelConfig => ({ id: m, label: MODELS[m].displayName, profile: { rooms: m, judge: m } });

// The models a profile uses, rooms first, each once.
export const modelsOf = (profile: ModelProfile): ModelId[] => [...new Set(ROLES.map((r) => profile[r]))];

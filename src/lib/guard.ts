// The guard chain before any spend (PLAN "Rate limits and the spend cap", service edition): URL
// normalisation, the per-URL result cache keyed by URL and model profile, per-user daily quotas
// (audits, and AI spend reserved before a run and settled with its real cost afterwards), a global
// daily AI spend cap, the per-provider "balance used up" flag, and RECORDED_ONLY mode.
//
// Storage: Upstash Redis when UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set.
// Otherwise an in-memory fallback, which is per instance and resets on restart, so it is not a real
// daily cap: in production, and whenever a configured Upstash fails, a reservation that would spend
// is refused ("store") and the run goes code-only. Free (code-only) runs still count in memory.

import { createHash } from "node:crypto";
import { Redis } from "@upstash/redis";
import type { RunMode, StreamEvent } from "./contracts";
import type { ModelProfile, Provider } from "./models";
import { assertFetchableUrl, SafeFetchError } from "./safeFetch";

const CACHE_TTL_LIVE_S = 24 * 3600;
const CACHE_TTL_CODE_ONLY_S = 3600;
const BUDGET_FLAG_TTL_S = 3600;
const MAX_CACHED_BYTES = 900_000; // Upstash free tier caps a request at 1 MB

// ---------------------------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------------------------

export type NormalisedUrl = { ok: true; url: string; host: string } | { ok: false; reason: string };

// Accept what a visitor types ("example.com", "https://Example.com/about#team"); return a
// canonical absolute URL or a plain-language reason. The same static rules run again on every
// fetch and redirect hop inside safeFetch.
export function normalizeUrl(input: unknown): NormalisedUrl {
  if (typeof input !== "string" || !input.trim()) return { ok: false, reason: "Enter a website address." };
  const raw = input.trim();
  if (raw.length > 2048) return { ok: false, reason: "That address is too long." };
  // "example.com:443/x" has no scheme; "javascript:..." and "ftp://..." do (and are then refused).
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(javascript|data|file|mailto|about|blob|vbscript):/i.test(raw);
  const withScheme = hasScheme ? raw : `https://${raw}`;
  try {
    const url = assertFetchableUrl(withScheme);
    url.hash = "";
    if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) url.port = "";
    return { ok: true, url: url.href, host: url.hostname };
  } catch (err) {
    return { ok: false, reason: err instanceof SafeFetchError ? err.message : "That is not a valid web address." };
  }
}

function siteHost(u: string | URL): string {
  return new URL(String(u)).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

// Same site for the plan's purposes: the same host, ignoring a leading "www." and the scheme.
// A redirect anywhere else makes the page unreachable.
export function sameSite(a: string | URL, b: string | URL): boolean {
  try {
    return siteHost(a) === siteHost(b);
  } catch {
    return false;
  }
}

export function recordedOnly(): boolean {
  return /^(1|true|yes)$/i.test(process.env.RECORDED_ONLY?.trim() ?? "");
}

// ---------------------------------------------------------------------------------------------
// Storage: Upstash or in-memory
// ---------------------------------------------------------------------------------------------

let redis: Redis | null | undefined;
function getRedis(): Redis | null {
  if (redis === undefined) {
    const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
    const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
    redis = url && token ? new Redis({ url, token }) : null;
  }
  return redis;
}

const memCache = new Map<string, { expires: number; value: string }>();

// ---------------------------------------------------------------------------------------------
// Per-user daily quotas and the global daily spend cap
// ---------------------------------------------------------------------------------------------

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Read at call time so a redeploy with new values takes effect without code changes.
export function quotaLimits() {
  return {
    auditsPerUser: envNumber("SERVICE_AUDITS_PER_USER_PER_DAY", 5), // a comparison of N models counts N
    userUsd: envNumber("SERVICE_USER_DAILY_USD", 1),
    globalUsd: envNumber("SERVICE_DAILY_USD", 10),
  };
}

export type QuotaRefusal = "audits" | "user_spend" | "global_spend" | "store";
// What a reservation took, so settle can give back the difference to the same day and store.
export interface Reservation {
  day: string; // UTC date
  user: string; // hashed user id
  micros: number; // reserved spend in millionths of a dollar
  store: "redis" | "memory";
}

const QUOTA_TTL_S = 2 * 86_400;
const micros = (usd: number) => Math.ceil(Math.max(0, usd) * 1_000_000);
// Hashed so a user id never appears in a storage key.
const userKey = (userId: string) => createHash("sha256").update(userId).digest("hex").slice(0, 32);
const quotaKeys = (day: string, user: string) => [`wrr:q:${day}:audits:${user}`, `wrr:q:${day}:usd:${user}`, `wrr:q:${day}:usd:global`];

// Check all three limits and take all three in one atomic step; 0 = taken, 1/2/3 = which refused.
const RESERVE_LUA = `
local a = tonumber(redis.call('GET', KEYS[1]) or '0')
local u = tonumber(redis.call('GET', KEYS[2]) or '0')
local g = tonumber(redis.call('GET', KEYS[3]) or '0')
local n = tonumber(ARGV[1])
local usd = tonumber(ARGV[2])
if a + n > tonumber(ARGV[3]) then return 1 end
if u + usd > tonumber(ARGV[4]) then return 2 end
if g + usd > tonumber(ARGV[5]) then return 3 end
redis.call('INCRBY', KEYS[1], n)
redis.call('INCRBY', KEYS[2], usd)
redis.call('INCRBY', KEYS[3], usd)
for i = 1, 3 do redis.call('EXPIRE', KEYS[i], ARGV[6]) end
return 0`;

let memDay = "";
const memQuota = new Map<string, number>();
function memReserve(keys: string[], args: number[], day: string): number {
  if (memDay !== day) {
    memQuota.clear(); // a new UTC day starts every counter at zero
    memDay = day;
  }
  const [a, u, g] = keys.map((k) => memQuota.get(k) ?? 0);
  const [n, usd, maxA, maxU, maxG] = args;
  if (a + n > maxA) return 1;
  if (u + usd > maxU) return 2;
  if (g + usd > maxG) return 3;
  memQuota.set(keys[0], a + n);
  memQuota.set(keys[1], u + usd);
  memQuota.set(keys[2], g + usd);
  return 0;
}

const REFUSALS: Record<number, QuotaRefusal> = { 1: "audits", 2: "user_spend", 3: "global_spend" };

// Reserve `runs` audits and `estimateUsd` of AI spend for today (UTC), all or nothing. The estimate
// is the runs' worst case (runEstimateUsd), which the run client never exceeds.
export async function reserve(
  userId: string,
  runs: number,
  estimateUsd: number,
  at = new Date(),
): Promise<{ ok: true; reservation: Reservation } | { ok: false; reason: QuotaRefusal }> {
  const day = at.toISOString().slice(0, 10);
  const user = userKey(userId);
  const keys = quotaKeys(day, user);
  const lim = quotaLimits();
  const args = [runs, micros(estimateUsd), lim.auditsPerUser, micros(lim.userUsd), micros(lim.globalUsd)];
  let code: number | null = null;
  let store: Reservation["store"] = "redis";
  const r = getRedis();
  if (r) {
    try {
      code = Number(await r.eval(RESERVE_LUA, keys, [...args, QUOTA_TTL_S]));
    } catch (err) {
      console.warn(`[guard] quota store failed (${(err as Error).name})`);
    }
  }
  // Fresh memory counters would hand every user a new allowance: never spend against them in
  // production or when Upstash is configured but failing.
  if (code === null && args[1] > 0 && (r || process.env.NODE_ENV === "production")) return { ok: false, reason: "store" };
  if (code === null) {
    store = "memory";
    code = memReserve(keys, args, day);
  }
  return code === 0 ? { ok: true, reservation: { day, user, micros: args[1], store } } : { ok: false, reason: REFUSALS[code] ?? "global_spend" };
}

// Replace a reservation's estimate with the real cost (from the run summary). Audits stay counted.
export async function settle(res: Reservation, actualUsd: number): Promise<void> {
  const delta = micros(actualUsd) - res.micros;
  if (delta === 0) return;
  const [, userUsd, globalUsd] = quotaKeys(res.day, res.user);
  if (res.store === "memory") {
    if (memDay !== res.day) return; // that day's counters are already gone
    for (const k of [userUsd, globalUsd]) memQuota.set(k, Math.max(0, (memQuota.get(k) ?? 0) + delta));
    return;
  }
  const r = getRedis();
  await Promise.all([r?.incrby(userUsd, delta), r?.incrby(globalUsd, delta)]).catch((err) =>
    console.warn(`[guard] quota settle failed (${(err as Error).name})`),
  );
}

// The request body as text, or null when it is over maxBytes. Stops reading at the limit, so a huge
// body (with or without a content-length) never sits in memory. An unreadable body reads as "".
export async function readBody(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return "";
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------------------------
// Provider balance flag
// ---------------------------------------------------------------------------------------------

const memBudgetFlagUntil = new Map<Provider, number>();
const budgetKey = (provider: Provider) => `wrr:flag:budget:${provider}`;

// True while a provider recently answered "insufficient balance": its models run code-only.
export async function budgetExhausted(provider: Provider): Promise<boolean> {
  const r = getRedis();
  if (r) {
    try {
      return (await r.get(budgetKey(provider))) !== null;
    } catch {
      /* fall through */
    }
  }
  return (memBudgetFlagUntil.get(provider) ?? 0) > Date.now();
}

// Set when a provider says its balance is used up, so later runs skip it for an hour.
export async function flagBudgetExhausted(provider: Provider): Promise<void> {
  memBudgetFlagUntil.set(provider, Date.now() + BUDGET_FLAG_TTL_S * 1000);
  const r = getRedis();
  if (r) await r.set(budgetKey(provider), "1", { ex: BUDGET_FLAG_TTL_S }).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Per-URL result cache: the same URL and model profile show the same result for the cache lifetime
// ---------------------------------------------------------------------------------------------

export interface CachedRun {
  at: string; // ISO time of the original run
  mode: RunMode;
  events: StreamEvent[];
}

function cacheKey(url: string, profile: ModelProfile): string {
  return `wrr:run:v2:${createHash("sha256").update(`${url}\n${profile.rooms}\n${profile.judge}`).digest("hex")}`;
}

export async function readCache(url: string, profile: ModelProfile): Promise<CachedRun | null> {
  const key = cacheKey(url, profile);
  const r = getRedis();
  if (r) {
    try {
      const v = await r.get<CachedRun | string>(key);
      if (v) return typeof v === "string" ? (JSON.parse(v) as CachedRun) : v;
      return null;
    } catch {
      /* fall through */
    }
  }
  const m = memCache.get(key);
  if (!m || m.expires <= Date.now()) return null;
  return JSON.parse(m.value) as CachedRun;
}

// Cache a finished run: a day for live runs, an hour for code-only ones so a later AI run can
// replace them. Runs over the size limit are not cached.
export async function writeCache(url: string, profile: ModelProfile, run: CachedRun): Promise<void> {
  const value = JSON.stringify(run);
  if (value.length > MAX_CACHED_BYTES) return;
  const ttl = run.mode === "live" ? CACHE_TTL_LIVE_S : CACHE_TTL_CODE_ONLY_S;
  const key = cacheKey(url, profile);
  const r = getRedis();
  if (r) {
    try {
      await r.set(key, value, { ex: ttl });
      return;
    } catch {
      /* fall through */
    }
  }
  if (memCache.size >= 50) memCache.delete(memCache.keys().next().value as string);
  memCache.set(key, { expires: Date.now() + ttl * 1000, value });
}

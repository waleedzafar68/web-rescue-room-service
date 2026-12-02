// The guard chain before any spend (PLAN "Rate limits and the spend cap", service edition): URL
// normalisation, the request body limit, the per-URL result cache keyed by URL and model profile,
// the per-provider "balance used up" flag, and RECORDED_ONLY mode. Spend caps and quotas live in the
// Postgres ledger (src/lib/ledger.ts), configured in the admin dashboard.
//
// The result cache is the result_cache table when DATABASE_URL is set; otherwise, or when the
// database fails, one instance's memory. A cache costs nothing to get wrong, so it never blocks.

import { createHash } from "node:crypto";
import type { RunMode, StreamEvent } from "./contracts";
import { getDb, type Db } from "./db";
import type { ModelProfile, Provider } from "./models";
import { assertFetchableUrl, SafeFetchError } from "./safeFetch";

const CACHE_TTL_LIVE_S = 24 * 3600;
const CACHE_TTL_CODE_ONLY_S = 3600;
const BUDGET_FLAG_TTL_S = 3600;
export const MAX_CACHED_BYTES = 900_000; // one run; larger runs are not cached
const MAX_CACHE_TOTAL_BYTES = 50_000_000; // the whole table; the oldest entries go first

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

// The request body as text, or null when it is over maxBytes. Stops reading at the limit, so a huge
// body (with or without a content-length) never sits in memory. An unreadable body reads as "".
// A browser POST from another site (or a sibling subdomain, which the session cookie's SameSite=Lax
// does not stop): its Origin host differs from the app's host, x-forwarded-host else host, the rule
// Next.js applies to server actions. A request without Origin (a script, curl) is not a browser's.
export function crossOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return false;
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host");
  try {
    return new URL(origin).host !== host;
  } catch {
    return true; // "null" (a sandboxed frame) or garbage
  }
}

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

// shortcut: per instance, so each instance learns of a used-up balance from its own first refused
// call (a 402, which bills nothing); move it to the database if instances multiply.
// On globalThis, as the db handle is: the build may bundle this module once per entry (the routes and
// the deep audit runner), and a flag set by one must be seen by the others.
const gFlags = globalThis as { __wrrBudgetFlags?: Map<Provider, number> };
const memBudgetFlagUntil = (gFlags.__wrrBudgetFlags ??= new Map<Provider, number>());

// True while a provider recently answered "insufficient balance": its models run code-only.
export async function budgetExhausted(provider: Provider): Promise<boolean> {
  return (memBudgetFlagUntil.get(provider) ?? 0) > Date.now();
}

// Set when a provider says its balance is used up, so later runs skip it for an hour.
export async function flagBudgetExhausted(provider: Provider): Promise<void> {
  memBudgetFlagUntil.set(provider, Date.now() + BUDGET_FLAG_TTL_S * 1000);
}

// ---------------------------------------------------------------------------------------------
// Per-URL result cache: the same URL and model profile show the same result for the cache lifetime
// ---------------------------------------------------------------------------------------------

export interface CachedRun {
  at: string; // ISO time of the original run
  mode: RunMode;
  events: StreamEvent[];
}

const memCache = new Map<string, { expires: number; value: string }>();

function cacheKey(url: string, profile: ModelProfile): string {
  return `wrr:run:v2:${createHash("sha256").update(`${url}\n${profile.rooms}\n${profile.judge}`).digest("hex")}`;
}

export async function readCache(url: string, profile: ModelProfile, db: Db | null = getDb()): Promise<CachedRun | null> {
  const key = cacheKey(url, profile);
  if (db) {
    try {
      const [r] = await db`select run from result_cache where key = ${key} and expires_at > now()`;
      return r ? (r.run as CachedRun) : null;
    } catch (err) {
      console.warn(`[guard] cache read failed (${(err as Error)?.name ?? "error"})`);
    }
  }
  const m = memCache.get(key);
  if (!m || m.expires <= Date.now()) return null;
  return JSON.parse(m.value) as CachedRun;
}

// Cache a finished run: a day for live runs, an hour for code-only ones so a later AI run can
// replace them. Runs over the size limit are not cached, and the table keeps its newest 50 MB.
export async function writeCache(url: string, profile: ModelProfile, run: CachedRun, db: Db | null = getDb()): Promise<void> {
  const value = JSON.stringify(run);
  const bytes = Buffer.byteLength(value);
  if (bytes > MAX_CACHED_BYTES) return;
  const ttl = run.mode === "live" ? CACHE_TTL_LIVE_S : CACHE_TTL_CODE_ONLY_S;
  const key = cacheKey(url, profile);
  if (db) {
    try {
      await db`
        insert into result_cache (key, run, bytes, expires_at)
        values (${key}, ${value}::text::jsonb, ${bytes}, now() + make_interval(secs => ${ttl}::int))
        on conflict (key) do update set run = excluded.run, bytes = excluded.bytes, created_at = now(), expires_at = excluded.expires_at`;
      await db`
        delete from result_cache where expires_at <= now() or key in (
          select key from (select key, sum(bytes) over (order by created_at desc, key) as running from result_cache) t
          where running > ${MAX_CACHE_TOTAL_BYTES})`;
      return;
    } catch (err) {
      console.warn(`[guard] cache write failed (${(err as Error)?.name ?? "error"})`);
    }
  }
  if (memCache.size >= 50) memCache.delete(memCache.keys().next().value as string);
  memCache.set(key, { expires: Date.now() + ttl * 1000, value });
}

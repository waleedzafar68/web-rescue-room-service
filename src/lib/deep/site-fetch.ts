// Every request a deep audit makes (docs/ARCHITECTURE.md "Deep audits", politeness): the crawl, each
// page's rooms and the renderer all fetch through one SiteFetch. It enforces robots.txt (one parser
// per origin, fail closed) and the trap rules on every request to the audited site, memoises answers
// for the whole deep audit, spaces HTML documents to the site (1 s, or the robots crawl delay), caps
// requests in flight, backs off on 429 and 503, and stops at a byte cap. Everything still goes
// through safeFetch (the SSRF guard).

import robotsParser from "robots-parser";
import type { SafeResponse } from "@/lib/contracts";
import { sameSite } from "@/lib/guard";
import { decodeText, safeFetch, SafeFetchError, type SafeFetchOptions } from "@/lib/safeFetch";
import { isTrapUrl } from "./url-rules";

export type FetchImpl = (url: string, opts: SafeFetchOptions) => Promise<SafeResponse>;
export type RobotsView = { ok: true; allowed: (url: string) => boolean; delayMs: number; sitemaps: string[] } | { ok: false; message: string };

export interface SiteFetch {
  fetch: FetchImpl; // every deep-audit request: crawl, rooms' fetchers, the renderer
  robots(origin: string): Promise<RobotsView>; // one read per origin (scheme, host, port), memoised for the job
  stopped(): boolean; // true after MAX_SLOWDOWNS 429/503 answers in a row from the site
  bytes(): number; // network bytes so far (initialBytes included)
  counts(): { documents: number; other: number; memoHits: number; slowdowns: number };
}

export const DEEP_MAX_BYTES = 250_000_000;
export const MEMO_MAX_BYTES = 100_000_000;
export const CRAWL_DELAY_MAX_MS = 60_000;
export const BACKOFF_MAX_MS = 120_000;
export const MAX_SLOWDOWNS = 5;

export const USER_AGENT_TOKEN = "WebRescueRoom"; // the product token of USER_AGENT in src/lib/safeFetch.ts
const MIN_DOC_DELAY_MS = 1_000;
const PER_BUCKET = 4;
const IN_FLIGHT = 6;
const SHARED_MIN_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 2_000_000; // safeFetch's own default
const DEFAULT_TIMEOUT_MS = 15_000;
const KEPT_REFUSALS = new Set(["blocked_url", "blocked_address", "too_many_redirects"]);

export const ROBOTS_BLOCKED = "robots.txt asks crawlers like this one not to visit this address.";
export const TRAP_BLOCKED = "A deep audit does not open addresses that could change something or never end, such as log out, cart or search.";
const SLOWED = "The site asked the deep audit to slow down too often, so it stopped reading the site.";
const BYTE_CAP = "The deep audit reached its download limit.";
export const ROBOTS_UNREADABLE = "robots.txt could not be read, so the site was not crawled.";

export const bucketOf = (url: string): string => new URL(url).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

// robots.txt of one origin, read through fetch (RFC 9309): 4xx allows everything, 5xx or no answer
// disallows everything. A URL on any other origin is not allowed by this parser (it answers undefined).
export async function readRobots(fetch: FetchImpl, origin: string, signal: AbortSignal): Promise<RobotsView> {
  const url = `${origin}/robots.txt`;
  let res: SafeResponse;
  try {
    res = await fetch(url, { accept: "text/plain,*/*;q=0.8", maxBytes: 512_000, timeoutMs: 8_000, signal });
  } catch {
    return { ok: false, message: ROBOTS_UNREADABLE };
  }
  if (res.status >= 400 && res.status < 500) return { ok: true, allowed: () => true, delayMs: 0, sitemaps: [] };
  if (res.status < 200 || res.status >= 300) return { ok: false, message: ROBOTS_UNREADABLE };
  const parser = robotsParser(url, res.text());
  const delay = parser.getCrawlDelay(USER_AGENT_TOKEN) ?? parser.getCrawlDelay("*");
  return {
    ok: true,
    allowed: (u: string) => parser.isAllowed(u, USER_AGENT_TOKEN) === true,
    delayMs: typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? Math.round(delay * 1000) : 0,
    sitemaps: parser.getSitemaps(),
  };
}

// Retry-After in seconds or as an HTTP date, in ms from now; null when absent or unreadable.
function retryAfterMs(v: string | undefined, now: number): number | null {
  if (!v) return null;
  if (/^\s*\d+\s*$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}

interface Stored {
  res: SafeResponse;
  maxBytes: number;
}
interface Entry {
  get?: Stored;
  range?: Stored;
  head?: Stored;
  refusal?: SafeFetchError;
}
interface Bucket {
  lastDoc: number;
  delay: number;
  pausedUntil: number;
  active: number;
  run: number; // 429/503 answers in a row
  line: object[]; // documents waiting for this site, first come first served
}
interface Flight {
  p: Promise<SafeResponse>;
  maxBytes: number;
  started: Promise<void>; // the request left the gate
  callers: number;
  gone: () => void; // every caller left: drop the request if it has not started
}

function withoutHash(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SafeFetchError("blocked_url", "That is not a valid web address.");
  }
  u.hash = "";
  return u;
}

function cut(res: SafeResponse, max: number, head: boolean): SafeResponse {
  if (head) return { ...res, body: Buffer.alloc(0), truncated: false, text: () => "" };
  if (res.body.length <= max) return res;
  const body = res.body.subarray(0, max);
  return { ...res, body, truncated: true, text: () => decodeText(body, res.headers["content-type"]) };
}

export function createSiteFetch(opts: {
  fetchImpl?: FetchImpl;
  signal: AbortSignal;
  siteUrl: string;
  maxBytes: number;
  initialBytes?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): SiteFetch {
  const fetchImpl = opts.fetchImpl ?? safeFetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepFor;
  const job = opts.signal;
  const memo = new Map<string, Entry>();
  const inflight = new Map<string, Flight>();
  const robotsMemo = new Map<string, Promise<RobotsView>>();
  const buckets = new Map<string, Bucket>();
  let wakers: (() => void)[] = [];
  let active = 0;
  let total = opts.initialBytes ?? 0;
  let memoBytes = 0;
  let stopped = false;
  const counts = { documents: 0, other: 0, memoHits: 0, slowdowns: 0 };

  const bucket = (name: string) => {
    let b = buckets.get(name);
    if (!b) buckets.set(name, (b = { lastDoc: -Infinity, delay: MIN_DOC_DELAY_MS, pausedUntil: 0, active: 0, run: 0, line: [] }));
    return b;
  };
  const wake = () => {
    const w = wakers;
    wakers = [];
    for (const f of w) f();
  };
  const aborted = () => new SafeFetchError("aborted", "The request was cancelled.");

  // Waits for the gate, runs fn, frees the gate. Site requests obey the bucket's rules; others only the overall cap.
  // drop ends the wait of a request nobody waits for any more.
  async function gated(site: Bucket | null, doc: boolean, drop: AbortSignal, fn: () => Promise<SafeResponse>): Promise<SafeResponse> {
    const stop = AbortSignal.any([job, drop]);
    const line = site && doc ? site.line : null;
    const ticket = {};
    line?.push(ticket);
    try {
      for (;;) {
        if (stop.aborted) throw aborted();
        if (line && line[0] !== ticket) {
          await new Promise<void>((r) => wakers.push(r));
          continue;
        }
        const t = now();
        const wait = site ? Math.max(site.pausedUntil - t, doc ? site.lastDoc + site.delay - t : 0) : 0;
        if (wait > 0) {
          await sleep(wait, stop);
          continue;
        }
        if (active >= IN_FLIGHT || (site && !doc && site.active >= PER_BUCKET)) {
          await new Promise<void>((r) => wakers.push(r));
          continue;
        }
        break;
      }
    } finally {
      if (line) {
        line.splice(line.indexOf(ticket), 1);
        wake();
      }
    }
    active++;
    if (site) {
      if (doc) site.lastDoc = now();
      else site.active++;
    }
    try {
      return await fn();
    } finally {
      active--;
      if (site && !doc) site.active--;
      wake();
    }
  }

  const store = (key: string, kind: "get" | "range" | "head", res: SafeResponse, maxBytes: number) => {
    const size = res.body.length;
    if (memoBytes + size > MEMO_MAX_BYTES) return;
    memoBytes += size;
    const e = memo.get(key) ?? {};
    e[kind] = { res, maxBytes };
    memo.set(key, e);
  };

  function fromMemo(key: string, head: boolean, range: boolean, want: number): SafeResponse | null {
    const e = memo.get(key);
    if (!e) return null;
    if (e.refusal) throw e.refusal;
    const g = e.get;
    if (head) return g ? cut(g.res, 0, true) : e.head ? e.head.res : null;
    if (g && (!g.res.truncated || g.maxBytes >= want)) return cut(g.res, want, false);
    if (range && e.range && e.range.maxBytes >= want) return cut(e.range.res, want, false);
    return null;
  }

  // robots.txt skips the gate: a redirect hop reads it while its own request holds a gate slot.
  const robotsFetch: FetchImpl = async (url, o) => {
    const key = withoutHash(url).href;
    const want = o.maxBytes ?? DEFAULT_MAX_BYTES;
    const hit = fromMemo(key, false, false, want);
    if (hit) return hit;
    counts.other++;
    const res = await fetchImpl(key, { ...o, signal: job });
    total += res.body.length;
    store(key, "get", res, want);
    return res;
  };

  async function robots(origin: string): Promise<RobotsView> {
    let p = robotsMemo.get(origin);
    if (!p) {
      p = readRobots(robotsFetch, origin, job).then((v) => {
        if (v.ok) {
          const b = bucket(bucketOf(origin));
          b.delay = Math.max(b.delay, Math.min(CRAWL_DELAY_MAX_MS, Math.max(MIN_DOC_DELAY_MS, v.delayMs)));
        }
        return v;
      });
      robotsMemo.set(origin, p);
    }
    return p;
  }

  // robots.txt and the trap rules, for a request and for each redirect hop of it.
  async function check(u: URL, doc: boolean): Promise<void> {
    if (!sameSite(u, opts.siteUrl) || (u.pathname === "/robots.txt" && !u.search)) return;
    const r = await robots(u.origin);
    if (!r.ok || !r.allowed(u.href)) throw new SafeFetchError("blocked_url", ROBOTS_BLOCKED);
    if (doc && isTrapUrl(u.href)) throw new SafeFetchError("blocked_url", TRAP_BLOCKED);
  }

  // The caller's own signal and time limit end its wait, not the shared fetch. Its time limit starts
  // when the request leaves the gate, so time queued behind the site's document delay does not count.
  function forCaller(f: Flight, o: SafeFetchOptions, want: number, head: boolean): Promise<SafeResponse> {
    const ends: Promise<never>[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let settled = false;
    f.callers++;
    if (o.signal) {
      const s = o.signal;
      ends.push(
        new Promise<never>((_, reject) => {
          if (s.aborted) return reject(aborted());
          onAbort = () => reject(aborted());
          s.addEventListener("abort", onAbort, { once: true });
        }),
      );
    }
    ends.push(
      new Promise<never>((_, reject) => {
        void f.started.then(() => {
          if (!settled) timer = setTimeout(() => reject(new SafeFetchError("timeout", "The site did not answer in time.")), o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        });
      }),
    );
    return Promise.race([f.p.then((r) => cut(r, want, head)), ...ends]).finally(() => {
      settled = true;
      clearTimeout(timer);
      if (onAbort) o.signal?.removeEventListener("abort", onAbort);
      if (--f.callers === 0) f.gone();
    });
  }

  async function siteFetch(url: string, o: SafeFetchOptions = {}): Promise<SafeResponse> {
    const u = withoutHash(url);
    const key = u.href;
    const method = o.method ?? "GET";
    const head = method === "HEAD";
    const range = !head && !!o.rangeRead;
    const want = o.maxBytes ?? DEFAULT_MAX_BYTES;
    const doc = (o.accept ?? "").startsWith("text/html");
    const onSite = sameSite(u, opts.siteUrl);
    await check(u, doc);
    const hit = fromMemo(key, head, range, want);
    if (hit) {
      counts.memoHits++;
      return hit;
    }
    const flightKey = `${method}|${range ? 1 : 0}|${key}`;
    const shared = inflight.get(flightKey);
    if (shared && shared.maxBytes >= want) return forCaller(shared, o, want, head);
    if (onSite && stopped) throw new SafeFetchError("network", SLOWED);
    if (total >= opts.maxBytes) throw new SafeFetchError("network", BYTE_CAP);

    const site = onSite ? bucket(bucketOf(key)) : null;
    const drop = new AbortController();
    let begun = false;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const p = gated(site, doc, drop.signal, () => {
      begun = true;
      markStarted();
      if (doc) counts.documents++;
      else counts.other++;
      // Each redirect hop safeFetch follows obeys robots.txt and the trap rules too.
      const beforeRedirect = (next: URL) => check(withoutHash(next.href), doc);
      return fetchImpl(key, { ...o, signal: job, timeoutMs: Math.max(o.timeoutMs ?? DEFAULT_TIMEOUT_MS, SHARED_MIN_TIMEOUT_MS), beforeRedirect });
    }).then(
      (res) => {
        total += res.body.length;
        if (site) {
          if (res.status === 429 || res.status === 503) {
            counts.slowdowns++;
            site.run++;
            site.delay = Math.min(CRAWL_DELAY_MAX_MS, site.delay * 2);
            site.pausedUntil = now() + Math.min(BACKOFF_MAX_MS, retryAfterMs(res.headers["retry-after"], now()) ?? site.delay);
            if (site.run >= MAX_SLOWDOWNS) stopped = true;
          } else site.run = 0;
        }
        if (head) store(key, "head", res, 0);
        else {
          store(key, range ? "range" : "get", res, want);
          const final = withoutHash(res.url).href;
          // The final address, fetched directly, would have no redirect chain of its own.
          if (!range && final !== key) store(final, "get", { ...res, redirects: [] }, want);
        }
        return res;
      },
      (err: unknown) => {
        if (err instanceof SafeFetchError && KEPT_REFUSALS.has(err.code)) memo.set(key, { ...memo.get(key), refusal: err });
        throw err instanceof SafeFetchError ? err : new SafeFetchError("network", "The request failed.");
      },
    );
    const clear = () => {
      if (inflight.get(flightKey) === entry) inflight.delete(flightKey);
    };
    const entry: Flight = {
      p,
      maxBytes: want,
      started,
      callers: 0,
      gone: () => {
        if (begun) return;
        clear();
        drop.abort();
        wake();
      },
    };
    inflight.set(flightKey, entry);
    p.then(clear, clear);
    return forCaller(entry, o, want, head);
  }

  return {
    fetch: siteFetch,
    robots,
    stopped: () => stopped,
    bytes: () => total,
    counts: () => ({ ...counts }),
  };
}

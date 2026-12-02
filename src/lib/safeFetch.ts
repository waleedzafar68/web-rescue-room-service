// The single guarded fetcher for every request whose URL comes from the visitor or from the
// audited page (OWASP SSRF guidance, PLAN "Request forgery through the visitor's URL"):
// http/https only, no credentials, ports 80 and 443 only, no IP-literal, single-label or own
// hosts; every resolved address must be public (fails closed on an empty answer and on any
// private address in a mixed answer); the socket connects to the address that was checked, so
// DNS rebinding cannot swap it; redirects are manual and each hop is checked again; body size,
// hop count and total time are capped. Rooms use ctx.fetcher, which wraps this.

import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import type { FetchErrorCode, RedirectHop, SafeResponse, TlsInfo } from "./contracts";

export class SafeFetchError extends Error {
  constructor(
    readonly code: FetchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SafeFetchError";
  }
}

// Honest, browser-compatible user agent: identifies the app as an audit, like a crawler does.
export const USER_AGENT = "Mozilla/5.0 (compatible; WebRescueRoom/0.1; passive site audit)";

// Standard non-public ranges (IANA special-purpose registries, RFC 6890 and successors).
const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT (also Alibaba metadata 100.100.100.200)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments (Oracle metadata 192.0.0.192)
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, including broadcast
];
const BLOCKED_V6: [string, number][] = [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["64:ff9b::", 96], // NAT64 well-known prefix
  ["64:ff9b:1::", 48], // NAT64 local use
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments, including Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
  ["5f00::", 16], // SRv6 SIDs
  ["fc00::", 7], // unique local (AWS metadata fd00:ec2::254)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];

const blockList = new net.BlockList();
for (const [a, p] of BLOCKED_V4) blockList.addSubnet(a, p, "ipv4");
for (const [a, p] of BLOCKED_V6) blockList.addSubnet(a, p, "ipv6");
// IPv6 outside global unicast (2000::/3) is never public, e.g. ::ffff:0:a.b.c.d (IPv4-translated).
const globalUnicastV6 = new net.BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

// True for anything that is not a public unicast address, including non-IP strings.
export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return blockList.check(ip, "ipv4");
  if (family !== 6) return true;
  let canonical: string;
  try {
    canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return true; // zone ids and other oddities
  }
  // IPv4-mapped (::ffff:a.b.c.d) is judged by the IPv4 it carries.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return isBlockedAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return !globalUnicastV6.check(canonical, "ipv6") || blockList.check(canonical, "ipv6");
}

function ownHosts(): string[] {
  return [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.RAILWAY_PUBLIC_DOMAIN]
    .filter((h): h is string => !!h)
    .map((h) => h.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase());
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".arpa", ".home"];

// Static checks on one URL, before any DNS. Throws SafeFetchError("blocked_url").
export function assertFetchableUrl(input: string | URL, ports: readonly number[] = [80, 443]): URL {
  let url: URL;
  try {
    url = new URL(String(input));
  } catch {
    throw new SafeFetchError("blocked_url", "That is not a valid web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new SafeFetchError("blocked_url", "Only http and https addresses can be audited.");
  if (url.username || url.password)
    throw new SafeFetchError("blocked_url", "Addresses with a user name or password are not fetched.");
  if (url.port && !ports.includes(Number(url.port)))
    throw new SafeFetchError("blocked_url", "Only the standard web ports (80 and 443) are fetched.");
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  if (host.startsWith("[") || net.isIP(host))
    throw new SafeFetchError("blocked_url", "Addresses given as an IP number are not fetched; use the site's name.");
  if (!host.includes(".")) throw new SafeFetchError("blocked_url", "That address has no domain name.");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) || ownHosts().includes(host))
    throw new SafeFetchError("blocked_url", "That address is not a public website.");
  url.hostname = host;
  return url;
}

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface SafeFetchDeps {
  lookup: LookupFn;
  isBlocked: (ip: string) => boolean;
  ports: readonly number[];
}

export interface SafeFetchOptions {
  method?: "GET" | "HEAD";
  accept?: string;
  // Decoded body cap; the body is cut there and truncated is set. Default 2 MB.
  maxBytes?: number;
  // Send "Range: bytes=0-(maxBytes-1)": a ranged read such as the first 64 KB of an image.
  rangeRead?: boolean;
  // Total time for every hop together. Default 15 s.
  timeoutMs?: number;
  // Default 5.
  maxRedirects?: number;
  // Runs before each redirect hop is requested; throw to refuse the hop (the deep audit's robots.txt and trap rules).
  beforeRedirect?: (next: URL) => Promise<void> | void;
  signal?: AbortSignal;
}

async function resolveChecked(host: string, deps: SafeFetchDeps, signal: AbortSignal): Promise<{ address: string; family: 4 | 6 }> {
  let answers: { address: string; family: number }[];
  // The time cap covers DNS too: a slow name server cannot hold the fetch past timeoutMs.
  const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  try {
    answers = await Promise.race([deps.lookup(host), aborted]);
  } catch (err) {
    if (signal.aborted) throw err;
    throw new SafeFetchError("dns", `The name ${host} could not be found.`);
  }
  if (!answers.length) throw new SafeFetchError("dns", `The name ${host} has no address.`);
  if (answers.some((a) => deps.isBlocked(a.address)))
    throw new SafeFetchError("blocked_address", `${host} points to a private or reserved network address.`);
  const pick = answers.find((a) => a.family === 4) ?? answers[0];
  return { address: pick.address, family: pick.family === 6 ? 6 : 4 };
}

function flattenHeaders(res: IncomingMessage): { headers: Record<string, string>; setCookies: string[] } {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) {
    if (k === "set-cookie" || v === undefined) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  return { headers, setCookies: res.headers["set-cookie"] ?? [] };
}

function toIso(d: string | undefined): string | null {
  const t = d ? Date.parse(d) : NaN;
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function readTls(socket: unknown): TlsInfo | null {
  const s = socket as TLSSocket | null;
  if (!s || typeof s.getPeerCertificate !== "function") return null;
  const cert = s.getPeerCertificate();
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;
  return {
    protocol: s.getProtocol() ?? null,
    cipher: s.getCipher()?.name ?? null,
    issuer: first(cert?.issuer?.O) ?? first(cert?.issuer?.CN),
    subject: first(cert?.subject?.CN),
    validFrom: toIso(cert?.valid_from),
    validTo: toIso(cert?.valid_to),
    altNames: (cert?.subjectaltname ?? "")
      .split(/,\s*/)
      .filter((n) => n.startsWith("DNS:"))
      .map((n) => n.slice(4))
      .slice(0, 20),
  };
}

export function decodeText(body: Buffer, contentType: string | undefined): string {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType ?? "")?.[1];
  if (!charset) charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

const TLS_CODE = /^(CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH)/;

function mapError(err: unknown, timedOut: boolean): SafeFetchError {
  if (err instanceof SafeFetchError) return err;
  if (timedOut) return new SafeFetchError("timeout", "The site did not answer in time.");
  const e = err as { code?: string; name?: string };
  if (e?.name === "AbortError" || e?.code === "ABORT_ERR") return new SafeFetchError("aborted", "The request was cancelled.");
  if (e?.code && TLS_CODE.test(e.code))
    return new SafeFetchError("tls", `The site's security certificate could not be verified (${e.code}).`);
  return new SafeFetchError("network", `The connection failed${e?.code ? ` (${e.code})` : ""}.`);
}

interface HopResult {
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: Buffer;
  truncated: boolean;
  tls: TlsInfo | null;
}

function requestOnce(
  url: URL,
  pinned: { address: string; family: 4 | 6 },
  method: "GET" | "HEAD",
  opts: SafeFetchOptions,
  maxBytes: number,
  signal: AbortSignal,
): Promise<HopResult> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const headers: Record<string, string> = {
      "user-agent": USER_AGENT,
      accept: opts.accept ?? "*/*",
      "accept-language": "en-US,en;q=0.9",
      "accept-encoding": "gzip, deflate, br",
    };
    if (opts.rangeRead) headers.range = `bytes=0-${maxBytes - 1}`;
    // Connect only to the address that was checked: no second DNS lookup can happen.
    const lookup = ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
      if (options?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
      else cb(null, pinned.address, pinned.family);
    }) as unknown as net.LookupFunction;
    const req = (isHttps ? https : http).request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
        lookup,
        signal,
        ...(isHttps ? { servername: url.hostname } : {}),
      },
      (res) => {
        const { headers: h, setCookies } = flattenHeaders(res);
        const status = res.statusCode ?? 0;
        const tls = readTls(res.socket);
        const isRedirect = status >= 300 && status < 400 && !!h.location;
        if (method === "HEAD" || isRedirect) {
          resolve({ status, headers: h, setCookies, body: Buffer.alloc(0), truncated: false, tls });
          req.destroy(); // not resume(): a redirect body that never ends would keep the socket after the time cap
          return;
        }
        const enc = (h["content-encoding"] ?? "").trim().toLowerCase();
        const flush = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
        const decoder =
          enc === "gzip" || enc === "x-gzip"
            ? zlib.createGunzip(flush)
            : enc === "deflate"
              ? zlib.createInflate(flush)
              : enc === "br"
                ? zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
                : null;
        const stream: NodeJS.ReadableStream = decoder ? res.pipe(decoder) : res;
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const finish = (truncated: boolean) => {
          if (settled) return;
          settled = true;
          resolve({ status, headers: h, setCookies, body: Buffer.concat(chunks), truncated, tls });
          if (truncated) req.destroy();
        };
        stream.on("data", (chunk: Buffer) => {
          if (settled) return;
          const room = maxBytes - size;
          if (chunk.length >= room) {
            chunks.push(chunk.subarray(0, room));
            size = maxBytes;
            finish(true);
          } else {
            chunks.push(chunk);
            size += chunk.length;
          }
        });
        stream.on("end", () => finish(false));
        stream.on("error", (err) => (settled ? undefined : reject(err)));
        res.on("error", (err) => (settled ? undefined : reject(err)));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// Build a guarded fetcher. Production code uses `safeFetch`; tests build one that resolves
// fixture names to a local server.
export function createSafeFetch(deps: SafeFetchDeps) {
  return async function guardedFetch(input: string | URL, opts: SafeFetchOptions = {}): Promise<SafeResponse> {
    const maxBytes = opts.maxBytes ?? 2_000_000;
    const maxRedirects = opts.maxRedirects ?? 5;
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), opts.timeoutMs ?? 15_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timer.signal]) : timer.signal;
    const redirects: RedirectHop[] = [];
    let method = opts.method ?? "GET";
    let url = assertFetchableUrl(input, deps.ports);
    try {
      for (;;) {
        if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        const pinned = await resolveChecked(url.hostname, deps, signal);
        const hop = await requestOnce(url, pinned, method, opts, maxBytes, signal);
        const location = hop.headers.location;
        if (hop.status >= 300 && hop.status < 400 && location) {
          if (redirects.length >= maxRedirects)
            throw new SafeFetchError("too_many_redirects", `The site redirected more than ${maxRedirects} times.`);
          redirects.push({ url: url.href, status: hop.status, headers: hop.headers, setCookies: hop.setCookies });
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            throw new SafeFetchError("network", "The site sent a redirect to an invalid address.");
          }
          url = assertFetchableUrl(next, deps.ports); // every hop is checked again
          await opts.beforeRedirect?.(url);
          if (hop.status === 303) method = method === "HEAD" ? "HEAD" : "GET";
          continue;
        }
        const finalUrl = url.href;
        return {
          url: finalUrl,
          status: hop.status,
          headers: hop.headers,
          setCookies: hop.setCookies,
          body: hop.body,
          truncated: hop.truncated,
          redirects,
          tls: hop.tls,
          text() {
            return decodeText(hop.body, hop.headers["content-type"]);
          },
        };
      }
    } catch (err) {
      throw mapError(err, timer.signal.aborted && !opts.signal?.aborted);
    } finally {
      clearTimeout(timeout);
    }
  };
}

export const safeFetch = createSafeFetch({
  lookup: (host) => dnsLookup(host, { all: true, verbatim: true }),
  isBlocked: isBlockedAddress,
  ports: [80, 443],
});

// Shield's collect step: code only, passive only. It reads the headers, cookies, redirects and TLS
// session the page fetch already has, makes one plain request to the http:// home page, fetches
// security.txt and the site's own scripts through ctx.fetcher, and asks the fixed public APIs
// (DNS-over-HTTPS, hstspreload.org) through fetchPublicJson. Secrets are recorded by type only.

import { load, type CheerioAPI } from "cheerio";
import type { Fact, FactValue, PageContext } from "@/lib/contracts";
import { extractResources } from "@/lib/collect/page";
import { fetchPublicJson } from "@/lib/collect/publicApi";
import { decodeJwtPayload, findSecretTypes, redactSecrets, SECRET_PATTERNS } from "@/lib/secrets";
import { parseSetCookie, type RedirectOutcome, type ScriptSummary } from "./observatory";

// RFC 2606 / 6761 names never resolve, so public lookups for them are skipped (and tests stay offline).
const RESERVED_TLD = /\.(example|test|invalid|localhost|local)$/i;

export const baseHost = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
// The site and its subdomains count as first party.
export const firstParty = (host: string, base: string) => host === base || host.endsWith(`.${base}`);

const MAX_SCRIPTS = 15;
// Evidence quotes a header or a URL, which can carry a key (e.g. a script src with ?key=); never keep it.
const cut = (raw: string, n = 300) => {
  const s = redactSecrets(raw);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

// Who terminates TLS, read from ordinary response headers. More than one can appear.
export function detectTerminators(h: Record<string, string>): string[] {
  const server = h["server"]?.toLowerCase() ?? "";
  const via = h["via"]?.toLowerCase() ?? "";
  const out: string[] = [];
  if (server.includes("cloudflare") || h["cf-ray"]) out.push("Cloudflare");
  if (h["x-amz-cf-id"] || via.includes("cloudfront")) out.push("Amazon CloudFront");
  if (h["x-azure-ref"]) out.push("Azure Front Door");
  if (h["x-fastly-request-id"] || /\bcache-[a-z]{3}\d/.test(h["x-served-by"] ?? "") || server.includes("fastly")) out.push("Fastly");
  if (server.includes("akamaighost") || Object.keys(h).some((k) => k.startsWith("x-akamai"))) out.push("Akamai");
  if (h["x-vercel-id"] || server === "vercel") out.push("Vercel");
  if (h["x-nf-request-id"] || server === "netlify") out.push("Netlify");
  if (h["x-github-request-id"] && server.includes("github")) out.push("GitHub");
  return out;
}

// Server and framework headers that name a product and version.
const BANNER_HEADERS = ["server", "x-powered-by", "x-aspnet-version", "x-aspnetmvc-version", "x-generator"];

// ---- Secret-type scan ------------------------------------------------------------------------

// Known-safe patterns: what it is, why it is safe, and what would make it a real finding.
export const KNOWN_SAFE = {
  "Supabase anon key": {
    why: "Supabase's anon key is meant to be public; the database's row-level security decides what it can read",
    trigger: "its payload says role service_role, or tables lack row-level security",
  },
  "Google API key": {
    why: "browser keys for Maps or Firebase are meant to be visible in the page",
    trigger: "the key has no website or API restriction in Google Cloud Console",
  },
  "JSON Web Token": {
    why: "some services issue signed tokens for public, read-only access",
    trigger: "the token grants write or admin access",
  },
} as const;

const JWT_RE = SECRET_PATTERNS.find((p) => p.type === "JSON Web Token")!.re;

// Types found in one text: exposed (real secrets) and public-by-design. Values are never returned.
export function scanSecrets(text: string): { exposed: string[]; publicKeys: string[] } {
  const exposed = new Set<string>();
  const publicKeys = new Set<string>();
  for (const { type } of findSecretTypes(text)) {
    if (type === "JSON Web Token") continue; // classified by role below
    if (type === "Google API key") publicKeys.add(type);
    else exposed.add(type);
  }
  for (const token of text.match(new RegExp(JWT_RE.source, "g")) ?? []) {
    const role = decodeJwtPayload(token)?.role; // decoded locally; the token is never used
    if (role === "service_role") exposed.add("Supabase service_role key");
    else if (role === "anon" || role === "authenticated") publicKeys.add("Supabase anon key");
    else publicKeys.add("JSON Web Token");
  }
  return { exposed: [...exposed], publicKeys: [...publicKeys] };
}

// ---- DNS over HTTPS -------------------------------------------------------------------------

interface DohAnswer {
  Status: number;
  AD?: boolean;
  Answer?: { type: number; data: string }[];
}

async function doh(name: string, type: "TXT" | "CAA" | "A", signal: AbortSignal): Promise<DohAnswer | null> {
  const q = `name=${encodeURIComponent(name)}&type=${type}`;
  for (const url of [`https://dns.google/resolve?${q}`, `https://cloudflare-dns.com/dns-query?${q}`]) {
    const res = await fetchPublicJson(url, { signal, timeoutMs: 5_000 });
    const d = res.ok ? (res.data as DohAnswer | null) : null;
    // 0 NOERROR, 3 NXDOMAIN are answers; anything else tries the other resolver.
    if (res.ok && res.status === 200 && d && (d.Status === 0 || d.Status === 3)) return d;
  }
  return null;
}

// TXT data comes quoted and sometimes split into several strings.
const txt = (data: string) => data.replace(/"\s+"/g, "").replace(/^"|"$/g, "");

// Cloudflare may answer CAA in RFC 3597 generic form ("\# 22 00 05 69 73 73 75 65 ...").
export function caaText(data: string): string {
  const m = data.match(/^\\#\s+\d+\s+([0-9a-f\s]+)$/i);
  if (!m) return data;
  const bytes = Buffer.from(m[1].replace(/\s+/g, ""), "hex");
  const tagLen = bytes[1];
  return `${bytes[0]} ${bytes.subarray(2, 2 + tagLen).toString()} "${bytes.subarray(2 + tagLen).toString()}"`;
}

async function dnsFacts(host: string, signal: AbortSignal): Promise<Fact[]> {
  const domain = baseHost(host);
  const labels = domain.split(".");
  // shortcut: no public-suffix list; DMARC falls back to the parent only for 3+ label names whose
  // parent's first label is longer than 3 characters (skips co.uk, com.au). Upgrade with a PSL.
  const parent = labels.length >= 3 && labels[1].length > 3 ? labels.slice(1).join(".") : null;
  const [spfQ, dmarcQ, caaQ, aQ, dmarcParentQ] = await Promise.all([
    doh(domain, "TXT", signal),
    doh(`_dmarc.${domain}`, "TXT", signal),
    doh(domain, "CAA", signal),
    doh(domain, "A", signal),
    parent ? doh(`_dmarc.${parent}`, "TXT", signal) : Promise.resolve(null),
  ]);
  const facts: Fact[] = [{ id: "dns.domain", value: domain, source: "derived", label: "Domain looked up in public DNS" }];
  const txts = (q: DohAnswer | null) => (q?.Answer ?? []).filter((a) => a.type === 16).map((a) => txt(a.data));
  if (spfQ) {
    const spf = txts(spfQ).find((t) => /^v=spf1\b/i.test(t)) ?? null;
    facts.push({ id: "dns.spf", value: spf, source: "dns", label: "SPF record", ...(spf ? { evidence: cut(spf) } : {}) });
  } else facts.push({ id: "dns.spf", value: "untested", source: "dns", label: "SPF record" });
  if (dmarcQ) {
    const dmarc = txts(dmarcQ).find((t) => /^v=DMARC1\b/i.test(t)) ?? txts(dmarcParentQ).find((t) => /^v=DMARC1\b/i.test(t)) ?? null;
    facts.push({ id: "dns.dmarc", value: dmarc, source: "dns", label: "DMARC record", ...(dmarc ? { evidence: cut(dmarc) } : {}) });
  } else facts.push({ id: "dns.dmarc", value: "untested", source: "dns", label: "DMARC record" });
  facts.push({
    id: "dns.caa",
    value: caaQ ? (caaQ.Answer ?? []).filter((a) => a.type === 257).map((a) => caaText(a.data)).slice(0, 10) : "untested",
    source: "dns",
    label: "CAA records (which authorities may issue certificates)",
  });
  facts.push({ id: "dns.dnssec", value: aQ ? aQ.AD === true : "untested", source: "dns", label: "DNSSEC validated by the public resolver" });
  return facts;
}

// ---- HTTP to HTTPS redirect -----------------------------------------------------------------

async function redirectFacts(ctx: PageContext): Promise<Fact> {
  const label = "What the http:// address does";
  const final = new URL(ctx.finalUrl);
  const mk = (outcome: RedirectOutcome, evidence?: string): Fact => ({
    id: "hdr.http_redirect",
    value: outcome,
    source: "headers",
    label,
    ...(evidence ? { evidence: cut(evidence) } : {}),
  });
  if (final.protocol === "http:") return mk(ctx.redirects.length ? "not_https" : "missing", `final address ${ctx.finalUrl}`);

  let start: string;
  let hops: { url: string; status: number; headers: Record<string, string> }[];
  let finalUrl: string;
  if (new URL(ctx.url).protocol === "http:") {
    start = ctx.url;
    hops = ctx.redirects;
    finalUrl = ctx.finalUrl;
  } else {
    start = `http://${new URL(ctx.url).host}/`;
    const out = await ctx.fetcher.get(start, { kind: "page" });
    if (!out.ok) {
      if (out.error === "tls") return mk("invalid_cert", `${start} redirect hit a certificate error`);
      if (out.error === "network" || out.error === "dns") return mk("no_http", `${start} did not accept a connection`);
      return mk("untested", `${start} could not be checked (${out.error})`);
    }
    hops = out.res.redirects;
    finalUrl = out.res.url;
  }
  if (hops.length === 0) return mk(finalUrl.startsWith("https:") ? "to_https" : "missing", `${start} answered without redirecting`);
  const first = hops[0];
  let loc: URL | null = null;
  try {
    loc = new URL(first.headers["location"] ?? "", first.url);
  } catch {
    /* no usable Location */
  }
  const ev = `${first.url} → ${first.status} location: ${first.headers["location"] ?? "(none)"}`;
  if (!finalUrl.startsWith("https:")) return mk("not_https", ev);
  if (!loc || loc.protocol !== "https:") return mk("initial_http", ev);
  return mk(loc.hostname === new URL(start).hostname ? "to_https" : "off_host", ev);
}

// ---- collect --------------------------------------------------------------------------------

export async function collectShield(ctx: PageContext): Promise<Fact[]> {
  const h = ctx.headers;
  const final = new URL(ctx.finalUrl);
  const https = final.protocol === "https:";
  const base = baseHost(final.hostname);
  const $ = load(ctx.html);
  const header = (id: string, name: string, label: string): Fact => ({
    id,
    value: h[name] ?? null,
    source: "headers",
    label,
    evidence: h[name] ? cut(`${name}: ${h[name]}`) : `no ${name} header`,
  });

  const facts: Fact[] = [
    { id: "hdr.https", value: https, source: "headers", label: "Page served over HTTPS", evidence: ctx.finalUrl },
    header("hdr.csp", "content-security-policy", "Content-Security-Policy header"),
    { id: "hdr.csp_report_only", value: "content-security-policy-report-only" in h, source: "headers", label: "CSP report-only header present" },
    header("hdr.hsts", "strict-transport-security", "Strict-Transport-Security header"),
    header("hdr.x_frame_options", "x-frame-options", "X-Frame-Options header"),
    header("hdr.x_content_type_options", "x-content-type-options", "X-Content-Type-Options header"),
    header("hdr.referrer_policy", "referrer-policy", "Referrer-Policy header"),
    header("hdr.permissions_policy", "permissions-policy", "Permissions-Policy header"),
    header("hdr.coop", "cross-origin-opener-policy", "Cross-Origin-Opener-Policy header"),
    header("hdr.coep", "cross-origin-embedder-policy", "Cross-Origin-Embedder-Policy header"),
    header("hdr.corp", "cross-origin-resource-policy", "Cross-Origin-Resource-Policy header"),
    header("hdr.cors_allow_origin", "access-control-allow-origin", "Access-Control-Allow-Origin header"),
    header("hdr.cors_allow_credentials", "access-control-allow-credentials", "Access-Control-Allow-Credentials header"),
  ];

  const metaCsp = $('meta[http-equiv="Content-Security-Policy" i]').attr("content")?.trim() || null;
  facts.push({ id: "hdr.csp_meta", value: metaCsp, source: "html", label: "CSP set in a meta tag", ...(metaCsp ? { evidence: cut(metaCsp) } : {}) });
  const metaRef = $('meta[name="referrer" i]').attr("content")?.trim() || null;
  facts.push({ id: "hdr.referrer_meta", value: metaRef, source: "html", label: "Referrer policy set in a meta tag" });

  const banners = BANNER_HEADERS.filter((n) => h[n]).map((n) => `${n}: ${h[n]}`.slice(0, 120));
  facts.push({ id: "hdr.server_banner", value: banners, source: "headers", label: "Server and framework headers", ...(banners.length ? { evidence: cut(banners.join("; ")) } : {}) });
  facts.push({ id: "hdr.cdn", value: detectTerminators(h), source: "headers", label: "Edge network in front of the site (from response headers)" });

  // The server-side checks start before the render is awaited. Caught here so a failure while waiting
  // is not an unhandled rejection; it is still thrown at the await below.
  const offline = RESERVED_TLD.test(final.hostname);
  const network = Promise.all([
    redirectFacts(ctx),
    hstsPreload(final.hostname, offline, ctx.signal),
    offline ? Promise.resolve<Fact[]>([{ id: "dns.domain", value: baseHost(final.hostname), source: "derived" }]) : dnsFacts(final.hostname, ctx.signal),
    securityTxtFact(ctx),
  ]);
  network.catch(() => undefined);
  const { renderedHtml } = await (ctx.rendered ?? ctx);

  // On an empty app shell the rendered page is read too: scripts injected at runtime are real exposure.
  const shown = renderedHtml === undefined ? null : load(renderedHtml);
  const tags = (doc: CheerioAPI, runtime: boolean) => doc("script[src]").toArray().map((el) => ({ raw: (doc(el).attr("src") ?? "").trim(), integrity: doc(el).attr("integrity"), runtime }));
  const serverTags = tags($, false);
  const inServer = new Set(serverTags.map((t) => t.raw));
  // The server's tags stay in the rendered page: only the ones scripts added are counted from it.
  const scriptTags = [...serverTags, ...(shown ? tags(shown, true).filter((t) => !inServer.has(t.raw)) : [])];

  // Scripts and subresource integrity, from the raw src attributes (protocol-relative matters).
  const scripts: ScriptSummary = { total: 0, external: 0, external_with_sri: 0, insecure: 0, with_sri: 0 };
  let insecureExample: string | null = null;
  // Third-party scripts only the rendered page has: often a tag manager's, which the owner changes in that tool.
  const runtimeHosts = new Set<string>();
  scriptTags.forEach(({ raw, integrity, runtime }) => {
    let u: URL;
    try {
      u = new URL(raw, ctx.finalUrl);
    } catch {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    const sri = Boolean(integrity?.trim());
    scripts.total++;
    if (sri) scripts.with_sri++;
    if (!firstParty(u.hostname.toLowerCase(), base)) {
      scripts.external++;
      if (sri) scripts.external_with_sri++;
      if (runtime) runtimeHosts.add(u.hostname);
      if (u.protocol === "http:" || (raw.startsWith("//") && !https)) {
        scripts.insecure++;
        insecureExample ??= raw;
      }
    }
  });
  facts.push({
    id: "hdr.scripts",
    value: { ...scripts },
    source: shown ? "rendered" : "html",
    label: `Script tags, third-party scripts and integrity hashes${shown ? " (server HTML and rendered page)" : ""}`,
    ...(insecureExample || runtimeHosts.size
      ? {
          evidence: cut(
            [insecureExample && `<script src="${insecureExample}">`, runtimeHosts.size && `added at runtime by other scripts: ${[...runtimeHosts].join(", ")}`].filter(Boolean).join("; "),
          ),
        }
      : {}),
  });

  // Mixed content: http:// resources on an https page.
  if (https) {
    const seen = renderedHtml === undefined ? null : extractResources(renderedHtml, ctx.finalUrl);
    const all = (k: "scripts" | "stylesheets" | "images" | "icons") => [...new Set([...ctx.resources[k], ...(seen?.[k] ?? [])])];
    const active = [...all("scripts"), ...all("stylesheets")].filter((u) => u.startsWith("http:"));
    const passive = [...all("images"), ...all("icons")].filter((u) => u.startsWith("http:"));
    facts.push({
      id: "hdr.mixed_content",
      value: { active: active.length, passive: passive.length },
      source: shown ? "rendered" : "html",
      label: `Insecure http:// scripts, styles and images on the HTTPS page${shown ? " (server HTML and rendered page)" : ""}`,
      ...(active[0] || passive[0] ? { evidence: cut(active[0] ?? passive[0]) } : {}),
    });
  }

  // Cookies from the final response and every redirect hop. Names and flags only, never values.
  const now = new Date(ctx.fetchedAt);
  const lines = [...ctx.redirects.flatMap((r) => r.setCookies), ...ctx.setCookies];
  const cookies = lines.map((l) => parseSetCookie(l, now)).filter((c) => c !== null);
  facts.push({ id: "cookie.cookies", value: cookies.slice(0, 40).map((c) => ({ ...c })), source: "headers", label: "Cookies set by the page (names and flags)" });

  // TLS: the one ordinary handshake of the page fetch.
  if (ctx.tls) {
    const t = ctx.tls;
    const daysLeft = t.validTo ? Math.floor((Date.parse(t.validTo) - now.getTime()) / 86_400_000) : null;
    facts.push(
      { id: "tls.protocol", value: t.protocol, source: "tls", label: "TLS protocol negotiated", ...(t.protocol ? { evidence: t.protocol } : {}) },
      { id: "tls.cipher", value: t.cipher, source: "tls", label: "Cipher negotiated" },
      { id: "tls.issuer", value: t.issuer, source: "tls", label: "Certificate issuer" },
      { id: "tls.valid_to", value: t.validTo, source: "tls", label: "Certificate expiry" },
      { id: "tls.days_left", value: daysLeft, source: "tls", label: "Days until the certificate expires" },
    );
  }

  const [[redirect, preload, dns, securityTxt], secrets] = await Promise.all([network, secretFacts(ctx, base, renderedHtml)]);
  if (offline) for (const id of ["dns.spf", "dns.dmarc", "dns.caa", "dns.dnssec"]) dns.push({ id, value: "untested", source: "dns" });
  return [...facts, redirect, preload, ...dns, securityTxt, ...secrets];
}

async function hstsPreload(host: string, offline: boolean, signal: AbortSignal): Promise<Fact> {
  const fact = (value: FactValue): Fact => ({ id: "hdr.hsts_preload", value, source: "public-api", label: "On the browsers' HSTS preload list (hstspreload.org)" });
  if (offline) return fact("untested");
  const res = await fetchPublicJson(`https://hstspreload.org/api/v2/status?domain=${encodeURIComponent(host)}`, { signal, timeoutMs: 5_000 });
  const status = res.ok && res.status === 200 ? (res.data as { status?: unknown } | null)?.status : undefined;
  return fact(typeof status === "string" ? status.slice(0, 20) : "untested");
}

async function securityTxtFact(ctx: PageContext): Promise<Fact> {
  const url = new URL("/.well-known/security.txt", ctx.finalUrl).href;
  const label = "/.well-known/security.txt";
  const out = await ctx.fetcher.get(url, { kind: "security_txt" });
  if (!out.ok) return { id: "sec.security_txt", value: "untested", source: "derived", label, evidence: `${url}: ${out.error}` };
  const body = out.res.status === 200 ? out.res.text() : "";
  const isTxt = !/^\s*</.test(body); // an HTML page served for every path is not a security.txt
  const contact = isTxt && /^contact:\s*\S+/im.test(body);
  const expires = isTxt ? (body.match(/^expires:\s*(\S+)/im)?.[1] ?? null) : null;
  return {
    id: "sec.security_txt",
    value: { present: contact, expires, expired: expires ? Date.parse(expires) < Date.parse(ctx.fetchedAt) : false },
    source: "derived",
    label,
    evidence: `${url} answered ${out.res.status}`,
  };
}

// renderedHtml: an empty app shell's rendered page, whose inline scripts and markup are scanned too; nothing more is fetched.
async function secretFacts(ctx: PageContext, base: string, renderedHtml: string | undefined): Promise<Fact[]> {
  const exposed = new Set<string>();
  const publicKeys = new Set<string>();
  const add = (t: string) => {
    const s = scanSecrets(t);
    s.exposed.forEach((x) => exposed.add(x));
    s.publicKeys.forEach((x) => publicKeys.add(x));
  };
  add(ctx.html);
  // The scripts the page itself loads, the site's own first (sites often serve their bundles from a
  // separate asset domain), up to 15 so other rooms keep some of the run's 20 script fetches.
  const isOwn = (u: string) => firstParty(new URL(u).hostname.toLowerCase(), base);
  const own = ctx.resources.scripts.filter(isOwn);
  const queue = [...own, ...ctx.resources.scripts.filter((u) => !isOwn(u))].slice(0, MAX_SCRIPTS);
  const outs = await Promise.all(queue.map((u) => ctx.fetcher.get(u, { kind: "script" })));
  let scanned = 0;
  let failed = 0;
  let capped = 0;
  let truncated = 0;
  for (const o of outs) {
    if (o.ok && o.res.status === 200) {
      scanned++;
      if (o.res.truncated) truncated++;
      add(o.res.text());
    } else if (!o.ok && o.error === "cap_reached") capped++;
    else failed++;
  }
  const beforeRender = new Set(exposed);
  if (renderedHtml !== undefined) add(renderedHtml);
  const renderedOnly = [...exposed].filter((x) => !beforeRender.has(x));
  return [
    {
      id: "sec.exposed_secret_types",
      value: [...exposed],
      source: renderedOnly.length ? "rendered" : "script",
      label: "Secret key types found in the page or its scripts (values never shown)",
      ...(renderedOnly.length ? { evidence: `Found only in the page after its JavaScript ran: ${renderedOnly.join(", ")}` } : {}),
    },
    { id: "sec.public_key_types", value: [...publicKeys], source: "script", label: "Public-by-design key types found" },
    {
      id: "sec.secret_scan",
      value: {
        html_truncated: ctx.htmlTruncated,
        scripts_total: ctx.resources.scripts.length,
        scripts_own: own.length,
        scripts_scanned: scanned,
        scripts_failed: failed,
        scripts_capped: capped,
        scripts_truncated: truncated,
        scripts_not_scanned: ctx.resources.scripts.length - queue.length,
      },
      source: "derived",
      label: "Coverage of the exposed-key scan",
    },
  ];
}

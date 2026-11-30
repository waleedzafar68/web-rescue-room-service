// Shield's interpret step: Observatory's method over the header facts, then the app's own weights
// for HTTPS, TLS, email DNS, mixed content and exposed keys. Every score line and finding cites
// the facts it rests on. The optional LLM call only ranks the top three issues.

import { z } from "zod";
import type { Fact, FactValue, Finding, InterpretInput, LlmClient, RoomResult, ScoreLine, Target } from "@/lib/contracts";
import { byKindAndSeverity, clipSentence, sentenceFits } from "@/lib/findings";
import { finalScore, severityRank } from "@/lib/score";
import { KNOWN_SAFE } from "./collect";
import {
  evalCookies,
  evalCorp,
  evalCors,
  evalCsp,
  evalHsts,
  evalRedirect,
  evalReferrer,
  evalSri,
  evalXcto,
  evalXfo,
  grade,
  hstsMaxAge,
  observatoryScore,
  type CookieInfo,
  type RedirectOutcome,
  type ScriptSummary,
  type TestResult,
} from "./observatory";

const MDN = "https://developer.mozilla.org/en-US/docs/Web/Security/Practical_implementation_guides/";

type F = Omit<Finding, "id" | "room" | "status" | "confidence"> &
  Partial<Pick<Finding, "status" | "confidence">> & { slug: string };

const str = (v: FactValue | undefined): string | null => (typeof v === "string" ? v : null);

export async function interpretShield({ facts, siteType }: InterpretInput, llm?: LlmClient): Promise<RoomResult> {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const has = (id: string) => byId.has(id);
  const val = (id: string) => byId.get(id)?.value;
  const ev = (...ids: string[]) =>
    ids
      .map((id) => byId.get(id)?.evidence)
      .filter((e): e is string => Boolean(e))
      .map((e) => e.slice(0, 200))
      .slice(0, 3);
  const cite = (...ids: string[]) => ids.filter(has);

  const findings: Finding[] = [];
  const add = (f: F) => {
    const { slug, ...rest } = f;
    const factIds = rest.factIds.filter(has);
    if (!factIds.length) return;
    const evidence = rest.evidence?.length ? rest.evidence : undefined;
    findings.push({ status: "measured", confidence: "confirmed", ...rest, factIds, evidence, id: `shield.${slug}`, room: "shield" });
  };
  const strength = (slug: string, title: string, target: Target, factIds: string[]) =>
    add({ slug, kind: "strength", title, severity: "info", target, action: "keep", effort: "hours", impact: "low", recommendation: "Keep this setting in place.", factIds });

  const lines: ScoreLine[] = [];
  const https = val("hdr.https") === true;
  const cdn = (Array.isArray(val("hdr.cdn")) ? (val("hdr.cdn") as string[]) : []).filter((x) => typeof x === "string");
  const atEdge = cdn.length ? ` Remediate at the terminator: change this in ${cdn.join(" or ")}, which serves the site, not on the origin server.` : "";

  // ---- Observatory tests over the header facts -------------------------------------------------
  const csp = evalCsp(str(val("hdr.csp")), str(val("hdr.csp_meta")), val("hdr.csp_report_only") === true);
  const hstsVal = str(val("hdr.hsts"));
  const preloadRaw = str(val("hdr.hsts_preload"));
  const hsts = evalHsts(hstsVal, https, preloadRaw === "preloaded");
  const cookieList = (Array.isArray(val("cookie.cookies")) ? val("cookie.cookies") : []) as unknown as CookieInfo[];
  const cookies = evalCookies(cookieList, https, (hstsMaxAge(hstsVal) ?? 0) > 0);
  const redirectOutcome = (str(val("hdr.http_redirect")) ?? "untested") as RedirectOutcome;
  const redirect = evalRedirect(redirectOutcome);
  const referrer = evalReferrer(str(val("hdr.referrer_policy")), str(val("hdr.referrer_meta")));
  const scripts = val("hdr.scripts") as unknown as ScriptSummary | undefined;
  const sri = scripts ? evalSri(scripts) : null;
  const xcto = evalXcto(str(val("hdr.x_content_type_options")));
  const xfo = evalXfo(str(val("hdr.x_frame_options")), csp.frameAncestors);
  const cors = evalCors(str(val("hdr.cors_allow_origin")), str(val("hdr.cors_allow_credentials")));
  const corp = evalCorp(str(val("hdr.corp")));

  const tests: [string, TestResult | null, string[]][] = [
    ["Content-Security-Policy", csp, ["hdr.csp", "hdr.csp_meta", "hdr.csp_report_only"]],
    ["Cookies", cookies, ["cookie.cookies", "hdr.hsts"]],
    ["Cross-origin resource sharing", cors, ["hdr.cors_allow_origin", "hdr.cors_allow_credentials"]],
    ["HTTP to HTTPS redirect", redirect, ["hdr.http_redirect"]],
    ["Referrer-Policy", referrer, ["hdr.referrer_policy", "hdr.referrer_meta"]],
    ["Strict-Transport-Security", hsts, ["hdr.hsts", "hdr.hsts_preload", "hdr.https"]],
    ["Subresource integrity", sri, ["hdr.scripts"]],
    ["X-Content-Type-Options", xcto, ["hdr.x_content_type_options"]],
    ["X-Frame-Options", xfo, ["hdr.x_frame_options", "hdr.csp"]],
    ["Cross-Origin-Resource-Policy", corp, ["hdr.corp"]],
  ];
  const scored = tests.filter(([, t]) => t !== null).map(([, t]) => t!);
  const obs = observatoryScore(scored);
  for (const [name, t, ids] of tests) {
    if (!t) continue;
    const bonusSkipped = t.modifier > 0 && !obs.bonusApplied;
    lines.push({
      check: `${name} (Observatory: ${t.code})${bonusSkipped ? ", bonus not applied below 90" : ""}`,
      result: t.state,
      points: bonusSkipped ? 0 : t.modifier,
      factIds: cite(...ids),
    });
  }
  lines.push({ check: "Cross-Origin-Opener-Policy (shown, not scored by Observatory)", result: "advisory", points: 0, factIds: cite("hdr.coop") });

  // ---- Findings for the Observatory tests ------------------------------------------------------
  if (csp.code === "csp-not-implemented" || csp.code === "csp-not-implemented-but-reporting-enabled" || csp.code === "csp-header-invalid")
    add({
      slug: "csp_missing",
      kind: "issue",
      title: csp.code === "csp-header-invalid" ? "The Content-Security-Policy header cannot be read" : "No Content-Security-Policy header is set",
      severity: "medium",
      target: "csp_header",
      action: "add",
      effort: "half-day",
      impact: "medium",
      recommendation:
        "Add a Content-Security-Policy header, starting in report-only mode, e.g. Content-Security-Policy: default-src 'self'; object-src 'none'; frame-ancestors 'self'.",
      factIds: ["hdr.csp", "hdr.csp_meta", "hdr.csp_report_only"],
      evidence: ev("hdr.csp"),
      learnMoreUrl: `${MDN}CSP`,
    });
  else if (csp.modifier < 0) {
    // A policy with no script rule at all (only frame-ancestors, say) does not allow 'unsafe-inline':
    // it sets nothing for scripts, and the fix is to add a rule, not to replace one. A comma joins
    // two policies sent as separate headers.
    const noScriptRule = ![str(val("hdr.csp")), str(val("hdr.csp_meta"))].some((p) => p && /(^|[;,])\s*(script-src|default-src)\b/i.test(p));
    add({
      slug: "csp_unsafe",
      kind: "issue",
      title:
        csp.code === "csp-implemented-with-unsafe-eval"
          ? "The Content-Security-Policy allows 'unsafe-eval'"
          : csp.code.includes("insecure-scheme")
            ? "The Content-Security-Policy allows loading over plain http"
            : noScriptRule
              ? "The security policy sets no rule for which scripts may run"
              : "The Content-Security-Policy allows inline or any-source scripts",
      severity: "low",
      target: "csp_header",
      action: "change",
      effort: "multi-day",
      impact: "medium",
      recommendation: noScriptRule
        ? "Add a script rule to the existing Content-Security-Policy (a list of where scripts may load from, such as script-src 'self' plus the services you use) and object-src 'none'; try it in report-only mode first."
        : "Tighten script-src: replace 'unsafe-inline' and broad sources (*, https:, data:) with nonces or hashes, and set object-src 'none'.",
      factIds: ["hdr.csp", "hdr.csp_meta"],
      evidence: ev("hdr.csp", "hdr.csp_meta"),
      learnMoreUrl: `${MDN}CSP`,
    });
  } else if (csp.modifier > 0) strength("csp_strong", "Content-Security-Policy blocks inline and any-source scripts", "csp_header", ["hdr.csp"]);

  if (hsts.code === "hsts-not-implemented" || hsts.code === "hsts-header-invalid")
    add({
      slug: "hsts_missing",
      kind: "issue",
      title: hsts.code === "hsts-header-invalid" ? "The Strict-Transport-Security header cannot be read" : "Browsers are not told to always use HTTPS (no HSTS header)",
      severity: "medium",
      target: "hsts_header",
      action: "add",
      effort: "hours",
      impact: "medium",
      // Fix string adapted from Agentic-SEO-Skill scripts/security_headers.py, MIT.
      recommendation: "Add the header Strict-Transport-Security: max-age=31536000; includeSubDomains to every HTTPS response.",
      factIds: ["hdr.hsts", "hdr.https"],
      evidence: ev("hdr.hsts"),
      learnMoreUrl: `${MDN}TLS#http_strict_transport_security`,
    });
  else if (hsts.code === "hsts-implemented-max-age-less-than-six-months")
    add({
      slug: "hsts_short",
      kind: "issue",
      title: "The HSTS header lasts less than six months",
      severity: "low",
      target: "hsts_header",
      action: "change",
      effort: "hours",
      impact: "low",
      recommendation: "Raise max-age to at least 31536000 (one year): send Strict-Transport-Security: max-age=31536000; includeSubDomains on every HTTPS response.",
      factIds: ["hdr.hsts"],
      evidence: ev("hdr.hsts"),
      learnMoreUrl: `${MDN}TLS#http_strict_transport_security`,
    });
  else if (hsts.modifier >= 0 && https)
    strength(
      "hsts_set",
      hsts.code === "hsts-preloaded" ? "The site is on the browsers' HSTS preload list" : "Browsers are told to always use HTTPS for six months or more",
      "hsts_header",
      ["hdr.hsts", "hdr.hsts_preload"],
    );
  // Extra flags from Agentic-SEO-Skill security_headers.py (MIT): under one year, or no includeSubDomains. Unscored.
  const underYear = (hstsMaxAge(hstsVal) ?? 0) < 31_536_000;
  const noSubdomains = !/includesubdomains/i.test(hstsVal ?? "");
  if (hsts.code === "hsts-implemented-max-age-at-least-six-months" && (underYear || noSubdomains))
    add({
      slug: "hsts_weak_flags",
      kind: "advisory",
      title: underYear && noSubdomains ? "The HSTS header lasts under one year and does not cover subdomains" : underYear ? "The HSTS header lasts under one year" : "The HSTS header does not cover subdomains",
      severity: "info",
      target: "hsts_header",
      action: "change",
      effort: "hours",
      impact: "low",
      recommendation: "Use Strict-Transport-Security: max-age=31536000; includeSubDomains once every subdomain serves HTTPS.",
      factIds: ["hdr.hsts"],
      evidence: ev("hdr.hsts"),
      learnMoreUrl: `${MDN}TLS#http_strict_transport_security`,
    });
  if (preloadRaw === "untested" && https)
    add({
      slug: "hsts_preload_untested",
      kind: "advisory",
      status: "untested",
      title: "The HSTS preload list could not be checked",
      severity: "info",
      target: "audit_coverage",
      action: "add",
      effort: "hours",
      impact: "low",
      recommendation: "Check the domain on hstspreload.org; the preload bonus was not counted.",
      factIds: ["hdr.hsts_preload"],
    });

  if (!https)
    add({
      slug: "no_https",
      kind: "issue",
      title: "The site is served without HTTPS",
      severity: "critical",
      target: "https_redirect",
      action: "add",
      effort: "half-day",
      impact: "high",
      recommendation: "Install a TLS certificate (free from Let's Encrypt or your host) and redirect every http:// address to https://.",
      factIds: ["hdr.https", "hdr.http_redirect"],
      evidence: ev("hdr.https"),
      learnMoreUrl: `${MDN}TLS`,
    });
  else if (redirect.modifier < 0)
    add({
      slug: "http_redirect",
      kind: "issue",
      title:
        redirectOutcome === "missing"
          ? "The http:// address does not redirect to HTTPS"
          : redirectOutcome === "invalid_cert"
            ? "The redirect to HTTPS hits a certificate error"
            : redirectOutcome === "off_host"
              ? "The http:// address redirects to a different host first"
              : "The http:// address does not go straight to HTTPS",
      severity: redirectOutcome === "missing" || redirectOutcome === "not_https" || redirectOutcome === "invalid_cert" ? "high" : "low",
      target: "https_redirect",
      action: "change",
      effort: "hours",
      impact: redirectOutcome === "missing" ? "high" : "low",
      recommendation: `Make the http:// address answer with a 301 redirect straight to the https:// address on the same host.${atEdge}`,
      factIds: ["hdr.http_redirect", "hdr.cdn"],
      evidence: ev("hdr.http_redirect"),
      learnMoreUrl: `${MDN}TLS`,
    });
  else if (redirectOutcome === "untested")
    add({
      slug: "http_redirect_untested",
      kind: "advisory",
      status: "untested",
      title: "The http:// to https:// redirect could not be checked",
      severity: "info",
      target: "audit_coverage",
      action: "add",
      effort: "hours",
      impact: "low",
      recommendation: "Open the http:// address in a browser and confirm it lands on https://.",
      factIds: ["hdr.http_redirect"],
      evidence: ev("hdr.http_redirect"),
    });
  else if (redirectOutcome === "to_https") strength("http_redirect_ok", "Plain http:// visits are sent straight to HTTPS", "https_redirect", ["hdr.http_redirect"]);

  if (xfo.modifier < 0)
    add({
      slug: "framing_missing",
      kind: "issue",
      title: "Other sites can embed this page in a frame",
      severity: "medium",
      target: "framing_header",
      action: "add",
      effort: "hours",
      impact: "medium",
      recommendation: "Add CSP frame-ancestors 'self' (preferred), with X-Frame-Options: SAMEORIGIN as the fallback for old browsers.",
      factIds: ["hdr.x_frame_options", "hdr.csp"],
      evidence: ev("hdr.x_frame_options"),
      learnMoreUrl: `${MDN}Clickjacking`,
    });
  else if (xfo.modifier > 0) strength("framing_set", "Other sites cannot frame this page", "framing_header", ["hdr.x_frame_options", "hdr.csp"]);

  if (xcto.modifier < 0)
    add({
      slug: "nosniff_missing",
      kind: "issue",
      title: "The X-Content-Type-Options: nosniff header is missing",
      severity: "low",
      target: "nosniff_header",
      action: "add",
      effort: "hours",
      impact: "low",
      recommendation: "Add the header X-Content-Type-Options: nosniff to every response.",
      factIds: ["hdr.x_content_type_options"],
      evidence: ev("hdr.x_content_type_options"),
      learnMoreUrl: `${MDN}MIME_types`,
    });

  if (referrer.modifier < 0)
    add({
      slug: "referrer_unsafe",
      kind: "issue",
      title: "The Referrer-Policy can leak full page addresses to other sites",
      severity: "low",
      target: "referrer_policy",
      action: "change",
      effort: "hours",
      impact: "low",
      recommendation: "Set Referrer-Policy: strict-origin-when-cross-origin (or stricter).",
      factIds: ["hdr.referrer_policy", "hdr.referrer_meta"],
      evidence: ev("hdr.referrer_policy"),
      learnMoreUrl: `${MDN}Referrer_policy`,
    });

  if (cookies.modifier < 0) {
    const sessionNoSecure = cookies.code.startsWith("cookies-session-without-secure");
    add({
      slug: "cookie_flags",
      kind: "issue",
      title: sessionNoSecure
        ? "A session cookie is sent without the Secure flag"
        : cookies.code === "cookies-session-without-httponly-flag"
          ? "A session cookie can be read by page scripts (no HttpOnly)"
          : cookies.code.includes("samesite") || cookies.code.includes("anticsrf")
            ? "A cookie's SameSite setting is missing or invalid"
            : "Cookies are set without the Secure flag",
      severity: cookies.modifier <= -40 ? "high" : cookies.modifier <= -20 ? "medium" : "low",
      target: "cookie_flags",
      action: "change",
      effort: "hours",
      impact: cookies.modifier <= -30 ? "high" : "medium",
      recommendation: "Set every cookie with Secure and SameSite=Lax (or Strict), and add HttpOnly to session cookies.",
      factIds: ["cookie.cookies", "hdr.hsts"],
      evidence: cookieList
        .filter((c) => !c.secure || (c.session && !c.httpOnly) || c.sameSite === null)
        .slice(0, 3)
        .map((c) => `cookie ${c.name}: Secure ${c.secure ? "yes" : "no"}, HttpOnly ${c.httpOnly ? "yes" : "no"}, SameSite ${c.sameSite ?? "not set"}`.slice(0, 200)),
      learnMoreUrl: `${MDN}Cookies`,
    });
  } else if (cookieList.length) strength("cookies_ok", "Cookies use the Secure flag and sessions are HttpOnly", "cookie_flags", ["cookie.cookies"]);

  if (sri && sri.modifier < 0)
    add({
      slug: "sri_missing",
      kind: "issue",
      title: sri.modifier <= -20 ? "Third-party scripts load over insecure http://" : "Third-party scripts load without integrity checks",
      severity: sri.modifier <= -50 ? "high" : sri.modifier <= -20 ? "medium" : "low",
      target: "subresource_integrity",
      action: "add",
      effort: "half-day",
      impact: sri.modifier <= -20 ? "high" : "low",
      recommendation:
        (sri.modifier <= -20
          ? "Load every third-party script over https://, and add integrity hashes to the ones with fixed versions."
          : "Add integrity=\"sha384-…\" and crossorigin=\"anonymous\" to third-party scripts with fixed versions; self-host the rest.") +
        (byId.get("hdr.scripts")?.source === "rendered"
          ? " Some of these scripts are added at runtime by other scripts, such as a tag manager: change those in that tool, not in your code."
          : ""),
      factIds: ["hdr.scripts"],
      evidence: ev("hdr.scripts"),
      learnMoreUrl: `${MDN}SRI`,
    });

  if (cors.modifier < 0)
    add({
      slug: "cors_universal",
      kind: "issue",
      title: "Any site may read this page with the visitor's credentials (CORS)",
      severity: "high",
      target: "cross_origin_headers",
      action: "change",
      effort: "hours",
      impact: "high",
      recommendation: "Remove Access-Control-Allow-Credentials, or allow only named origins instead of * or null.",
      factIds: ["hdr.cors_allow_origin", "hdr.cors_allow_credentials"],
      evidence: ev("hdr.cors_allow_origin", "hdr.cors_allow_credentials"),
      learnMoreUrl: `${MDN}CORS`,
    });

  if (val("hdr.permissions_policy") === null)
    add({
      slug: "permissions_policy_missing",
      kind: "advisory",
      title: "No Permissions-Policy header limits camera, microphone and location use",
      severity: "info",
      target: "permissions_policy",
      action: "add",
      effort: "hours",
      impact: "low",
      recommendation: "Optionally add Permissions-Policy: camera=(), microphone=(), geolocation=() for features the site never uses.",
      factIds: ["hdr.permissions_policy"],
    });

  // ---- The app's own weights ------------------------------------------------------------------
  const own = (check: string, result: ScoreLine["result"], points: number, ids: string[]) =>
    lines.push({ check: `${check} (app's own weight)`, result, points, factIds: cite(...ids) });

  own("Served over HTTPS", https ? "pass" : "fail", https ? 0 : -30, ["hdr.https"]);

  // Exposed secrets.
  const exposed = (Array.isArray(val("sec.exposed_secret_types")) ? (val("sec.exposed_secret_types") as string[]) : []).filter((x) => typeof x === "string");
  const publicKeys = (Array.isArray(val("sec.public_key_types")) ? (val("sec.public_key_types") as string[]) : []).filter((x) => typeof x === "string");
  const scan = (val("sec.secret_scan") ?? {}) as Record<string, number | boolean>;
  const scanGaps = Number(scan.scripts_failed ?? 0) + Number(scan.scripts_capped ?? 0) + Number(scan.scripts_not_scanned ?? 0);
  if (has("sec.exposed_secret_types")) {
    own("No secret keys in the page or its own scripts", exposed.length ? "fail" : scanGaps ? "partial" : "pass", exposed.length ? -50 : 0, ["sec.exposed_secret_types", "sec.secret_scan"]);
    if (exposed.length)
      add({
        slug: "exposed_secrets",
        kind: "issue",
        title: `A secret key is visible in the page or its scripts: ${exposed.join(", ")}`.slice(0, 120),
        severity: "critical",
        target: "exposed_secrets",
        action: "remove",
        effort: "half-day",
        impact: "high",
        recommendation:
          "Revoke and replace the key with its provider now, then move it to server-side code or an environment variable that never reaches the browser. Treat the old key as already copied.",
        factIds: ["sec.exposed_secret_types", "sec.secret_scan"],
      });
    else if (!scanGaps)
      strength(
        "no_exposed_secrets",
        Number(scan.scripts_scanned ?? 0) ? `No secret keys found in the page or the ${scan.scripts_scanned} scripts it loads` : "No secret keys found in the page", "exposed_secrets", ["sec.exposed_secret_types", "sec.secret_scan"]);
    for (const t of publicKeys) {
      const safe = KNOWN_SAFE[t as keyof typeof KNOWN_SAFE];
      if (!safe) continue;
      add({
        slug: `public_key_${t.toLowerCase().replace(/[^a-z]+/g, "_")}`,
        kind: "needs-input",
        title: `A ${t} is visible in the page; confirm it is a public, restricted key`,
        severity: "low",
        status: "measured",
        confidence: "likely",
        target: "exposed_secrets",
        action: "change",
        effort: "hours",
        impact: "medium",
        recommendation: `Usually fine: ${safe.why}. It becomes a real problem if ${safe.trigger}; check that and restrict the key.`,
        factIds: ["sec.public_key_types"],
      });
    }
    if (scanGaps || scan.html_truncated === true || Number(scan.scripts_truncated ?? 0) > 0)
      add({
        slug: "secret_scan_partial",
        kind: "advisory",
        status: "untested",
        title: `${scan.scripts_scanned ?? 0} of ${scan.scripts_total ?? "?"} scripts were scanned for exposed keys; the rest were not checked`,
        severity: "info",
        target: "audit_coverage",
        action: "add",
        effort: "hours",
        impact: "low",
        recommendation: "Search your built JavaScript for API keys before each release; this scan covered only what it could fetch.",
        factIds: ["sec.secret_scan"],
      });
  }

  // Mixed content.
  const mixed = val("hdr.mixed_content") as { active?: number; passive?: number } | undefined;
  if (mixed) {
    const active = Number(mixed.active ?? 0);
    const passive = Number(mixed.passive ?? 0);
    own("No http:// scripts or styles on the HTTPS page", active ? "fail" : passive ? "partial" : "pass", active ? -10 : 0, ["hdr.mixed_content"]);
    if (active || passive)
      add({
        slug: "mixed_content",
        kind: "issue",
        title: active ? "The HTTPS page loads scripts or styles over plain http://" : "The HTTPS page loads images over plain http://",
        severity: active ? "high" : "low",
        target: "mixed_content",
        action: "change",
        effort: "hours",
        impact: active ? "high" : "low",
        recommendation: "Change every http:// resource address on the page to https:// (browsers block insecure scripts and styles outright).",
        factIds: ["hdr.mixed_content"],
        evidence: ev("hdr.mixed_content"),
      });
  }

  // TLS from the one handshake.
  if (https && has("tls.protocol")) {
    const proto = str(val("tls.protocol"));
    const old = proto !== null && /^(SSLv|TLSv1(\.[01])?$)/.test(proto);
    own("Modern TLS protocol (1.2 or 1.3)", proto === null ? "untested" : old ? "fail" : "pass", old ? -20 : 0, ["tls.protocol"]);
    if (old)
      add({
        slug: "tls_protocol_old",
        kind: "issue",
        title: `The connection used an outdated protocol (${proto})`,
        severity: "high",
        target: "tls_protocol",
        action: "change",
        effort: "hours",
        impact: "high",
        recommendation: `Turn off TLS 1.0 and 1.1 and allow TLS 1.2 and 1.3 only.${atEdge}`,
        factIds: ["tls.protocol", "hdr.cdn"],
        evidence: ev("tls.protocol"),
        learnMoreUrl: `${MDN}TLS`,
      });
    else if (proto === "TLSv1.3") strength("tls13", "The connection uses TLS 1.3, the current protocol", "tls_protocol", ["tls.protocol"]);

    const days = typeof val("tls.days_left") === "number" ? (val("tls.days_left") as number) : null;
    const soon = days !== null && days <= 14;
    own("Certificate valid for more than 14 days", days === null ? "untested" : soon ? "fail" : "pass", soon ? (days <= 7 ? -10 : -5) : 0, ["tls.days_left", "tls.valid_to"]);
    if (soon)
      add({
        slug: "tls_cert_expiring",
        kind: "issue",
        title: `The site's certificate expires in ${Math.max(0, days)} days`,
        severity: days <= 7 ? "high" : "medium",
        target: "tls_certificate",
        action: "change",
        effort: "hours",
        impact: "high",
        recommendation: `Renew the certificate now and confirm automatic renewal works, or visitors will see a security warning.${atEdge}`,
        factIds: ["tls.days_left", "tls.valid_to", "tls.issuer", "hdr.cdn"],
      });
  }

  // Email DNS (SPF, DMARC), CAA and DNSSEC.
  const spf = val("dns.spf");
  const dmarc = val("dns.dmarc");
  if (spf === "untested" || dmarc === "untested" || !has("dns.spf")) {
    own("Email sender records (SPF, DMARC)", "untested", 0, ["dns.spf", "dns.dmarc"]);
    add({
      slug: "dns_untested",
      kind: "advisory",
      status: "untested",
      title: "Public DNS could not be checked for email and certificate records",
      severity: "info",
      target: "audit_coverage",
      action: "add",
      effort: "hours",
      impact: "low",
      recommendation: "Check SPF and DMARC with your domain registrar or email provider; this check did not run.",
      factIds: cite("dns.spf", "dns.dmarc", "dns.domain"),
    });
  } else {
    own("SPF record", spf ? "pass" : "fail", spf ? 0 : -5, ["dns.spf"]);
    const policy = typeof dmarc === "string" ? (dmarc.match(/\bp\s*=\s*(\w+)/i)?.[1]?.toLowerCase() ?? "none") : null;
    own("DMARC record", !dmarc ? "fail" : policy === "none" ? "partial" : "pass", !dmarc ? -5 : policy === "none" ? -2 : 0, ["dns.dmarc"]);
    if (!spf)
      add({
        slug: "spf_missing",
        kind: "issue",
        title: "No SPF record says which servers may send email for this domain",
        severity: "low",
        target: "email_dns",
        action: "add",
        effort: "hours",
        impact: "medium",
        recommendation: "Add a TXT record listing your mail senders, e.g. v=spf1 include:<your email provider> -all (or v=spf1 -all if the domain sends no email).",
        factIds: ["dns.spf", "dns.domain"],
      });
    if (!dmarc || policy === "none")
      add({
        slug: "dmarc_weak",
        kind: "issue",
        title: !dmarc ? "No DMARC record, so others can send email that looks like yours" : "DMARC only monitors (p=none); spoofed email is still delivered",
        severity: !dmarc ? "medium" : "low",
        target: "email_dns",
        action: !dmarc ? "add" : "change",
        effort: "hours",
        impact: "medium",
        recommendation: "Publish a TXT record at _dmarc.<your domain>: v=DMARC1; p=quarantine; rua=mailto:<your address>, and move to p=reject once reports are clean.",
        factIds: ["dns.dmarc", "dns.domain"],
        evidence: ev("dns.dmarc"),
      });
    if (spf && dmarc && policy !== "none") strength("email_dns_ok", "SPF and an enforcing DMARC policy protect the domain's email", "email_dns", ["dns.spf", "dns.dmarc"]);
    const caa = val("dns.caa");
    const dnssec = val("dns.dnssec");
    if ((Array.isArray(caa) && caa.length === 0) || dnssec === false)
      add({
        slug: "dns_records",
        kind: "advisory",
        title: [Array.isArray(caa) && caa.length === 0 ? "no CAA record" : "", dnssec === false ? "DNSSEC not validated" : ""].filter(Boolean).join(" and ").replace(/^./, (c) => c.toUpperCase()),
        severity: "info",
        target: "dns_records",
        action: "add",
        effort: "hours",
        impact: "low",
        recommendation: "Optional hardening: a CAA record names the certificate authorities allowed for the domain; DNSSEC signs its DNS answers. Both are set at your DNS provider.",
        factIds: cite("dns.caa", "dns.dnssec"),
      });
  }

  // security.txt and server banners: shown, not scored.
  const sectxt = val("sec.security_txt");
  if (sectxt && typeof sectxt === "object" && !Array.isArray(sectxt) && (sectxt.present !== true || sectxt.expired === true))
    add({
      slug: "security_txt",
      kind: "advisory",
      title: sectxt.present === true ? "The security.txt file has expired" : "No security.txt tells researchers how to report a problem",
      severity: "info",
      target: "security_txt",
      action: sectxt.present === true ? "change" : "add",
      effort: "hours",
      impact: "low",
      recommendation: "Publish /.well-known/security.txt with a Contact: line and an Expires: date (see securitytxt.org).",
      factIds: ["sec.security_txt"],
    });
  const banners = (Array.isArray(val("hdr.server_banner")) ? (val("hdr.server_banner") as string[]) : []).filter((b) => typeof b === "string" && /\d+\.\d+/.test(b));
  if (banners.length)
    add({
      slug: "server_banner",
      kind: "issue",
      title: "Response headers reveal the server or framework version",
      severity: "low",
      target: "server_banner",
      action: "remove",
      effort: "hours",
      impact: "low",
      recommendation: "Remove version numbers from the Server and X-Powered-By headers in the server or framework settings.",
      factIds: ["hdr.server_banner"],
      evidence: banners.slice(0, 3).map((b) => b.slice(0, 200)),
    });

  // ---- Score ----------------------------------------------------------------------------------
  const ownPoints = lines.filter((l) => l.check.endsWith("(app's own weight)")).reduce((s, l) => s + l.points, 0);
  const raw = obs.score + ownPoints;
  const { score, cap } = finalScore(raw, findings);
  // The letter follows Observatory's bands on the raw total; any cap but a low one pulls it down,
  // so a low-severity cap (99) does not turn an A+ into an A, but "94, A+" never shows.
  const letter = grade(cap && cap.severity !== "low" ? score : raw);
  const order = (a: Finding, b: Finding) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || severityRank(a.severity) - severityRank(b.severity);
  findings.sort(order);

  const notes = [
    `Only ${has("dns.domain") ? String(val("dns.domain")) : "the submitted host"} was assessed; subdomains were not.`,
    "Non-intrusive: one page visit, one http:// visit, security.txt, the site's own scripts and public DNS lookups. Nothing was probed or submitted.",
    "What this scan cannot see: server code, admin areas, database rules and anything behind a login.",
    ...(cdn.length ? [`The site is served through ${cdn.join(" and ")}, which handles its TLS connection; TLS settings are changed there.`] : []),
    ...(byId.get("hdr.scripts")?.source === "rendered"
      ? ["The server sent an empty app shell, so the script, integrity, mixed-content and exposed-key checks also read the page after its JavaScript ran; headers, cookies, TLS and DNS are what the server sends."]
      : []),
  ];
  const untested = findings.filter((f) => f.status === "untested");
  const result: RoomResult = {
    room: "shield",
    score,
    outOf: 100,
    grade: letter,
    scoreLabel: "Security score: Mozilla Observatory's method for headers, plus the app's own weights for TLS, email DNS and exposed keys",
    working: {
      method:
        "Starts at 100; Observatory's published penalties are deducted, its bonuses count only if the result is 90 or more, then the app's own weights are deducted.",
      lines,
      ...(cap ? { cap } : {}),
    },
    findings,
    notes,
    usedLlm: false,
    ...(untested.length ? { degraded: { reason: "low_coverage" as const, detail: untested.map((f) => f.title).join(". ") } } : {}),
  };

  if (!llm) return result;
  return rankWithLlm(result, facts, siteType?.type ?? "other", llm);
}

const LOGIN = /\b(log(s|ged|ging)?[ -]?in|login|sign(s|ed|ing)?[ -]?in)\b/i;
const KIND_ORDER: Record<Finding["kind"], number> = { issue: 0, "needs-input": 1, advisory: 2, strength: 3 };

// One LLM call ranks the top three issues for this kind of site and says why in plain words. The
// code order stays when the call fails or names unknown findings. It never changes a score.
async function rankWithLlm(result: RoomResult, facts: Fact[], siteType: string, llm: LlmClient): Promise<RoomResult> {
  const issues = result.findings.filter((f) => f.kind === "issue" || f.kind === "needs-input");
  if (issues.length < 2) return result;
  // No length caps on model strings: they are clipped in code below, so a long answer is not thrown away.
  const schema = z.object({ top: z.array(z.object({ findingId: z.string(), plain: z.string().default(""), why: z.string() })) });
  const cited = new Set(issues.flatMap((f) => f.factIds));
  const r = await llm.json({
    system:
      "You are the Shield room of a website audit. Rank the security issues by how much they matter to this site's owner and visitors, given the site type. Use only the listed findings. Write each reason in one plain sentence for a non-technical owner, without jargon and without saying the site is vulnerable.",
    task: `Site type (a guess; do not state it as fact): ${siteType}. Your order is used only between findings of the same severity. Findings (id | severity | title | fix):\n${issues.map((f) => `- ${f.id} | ${f.severity} | ${f.title} | fix: ${f.recommendation}`).join("\n")}
For each pick give "plain": the title said again in everyday words with no abbreviations or header names, and "why": who it affects and what could happen, in one sentence, based only on its row.
Answer with {"top":[{"findingId":"<id from the list>","plain":"<everyday words>","why":"<one sentence>"}]} with at most 3 items, most important first. Examples show the shape and tone only; take every detail from this site's findings. Example: {"top":[{"findingId":"shield.example_one","plain":"Your contact form can be shown inside other websites","why":"Another site could frame your form and trick visitors into typing into it."}]}`,
    facts: facts.filter((f) => cited.has(f.id)),
    schema,
    maxTokens: 400,
  });
  if (!r.ok) return { ...result, degraded: result.degraded ?? { reason: "llm_unavailable", detail: r.detail } };
  const ids = new Set(issues.map((f) => f.id));
  const top = r.data.top.filter((t, i, a) => ids.has(t.findingId) && a.findIndex((x) => x.findingId === t.findingId) === i).slice(0, 3);
  if (!top.length) return result;
  // Each model sentence goes in only when it adds no number, address or agent instruction, and
  // speaks of logging in only when the finding itself does (the site type is a guess).
  const fitsFor = (f: Finding) => (x: string) => sentenceFits(x, f, facts) && (!LOGIN.test(x) || LOGIN.test(`${f.title} ${f.recommendation}`));
  // The model's plain words reach the finding (and so the plan and the reader), not only the notes.
  const said = new Map(top.map((t) => [t.findingId, t]));
  const findings = result.findings
    .map((f) => {
      const t = said.get(f.id);
      if (!t) return f;
      const fits = fitsFor(f);
      const plain = t.plain.trim() && fits(t.plain) ? `In plain words: ${clipSentence(t.plain, 200).replace(/[.!?]?$/, ".")} ` : "";
      const why = fits(t.why) ? `Why it matters: ${clipSentence(t.why, 240)}` : "";
      return plain || why ? { ...f, recommendation: `${f.recommendation} ${plain}${why}`.trim() } : f;
    })
    .sort(byKindAndSeverity(top.map((t) => t.findingId)));
  const byId = new Map(result.findings.map((f) => [f.id, f]));
  const notes = [
    ...top.map((t, i) => {
      const f = byId.get(t.findingId)!;
      return `Priority ${i + 1}: ${f.title}.${fitsFor(f)(t.why) ? ` ${clipSentence(t.why, 240)}` : ""}`;
    }),
    ...result.notes,
  ];
  return { ...result, findings, notes, usedLlm: true };
}

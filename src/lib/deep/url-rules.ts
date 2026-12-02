// Which addresses a deep audit may crawl (docs/ARCHITECTURE.md "Deep audits", crawl rules): one
// normal form per page, same site only, no files, no addresses that change something or never end
// (log out, cart, search, calendars), and few query variants. Pure.

import { sameSite } from "@/lib/guard";

export const TRACKING_PARAM = /^(utm_[a-z0-9_]+|gclid|gbraid|wbraid|dclid|fbclid|msclkid|yclid|twclid|ttclid|li_fat_id|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi|hsctatracking|mkt_tok|igshid|ref|ref_src|spm|srsltid|vero_id|oly_anon_id|oly_enc_id|wickedid|s_cid|cmpid)$/i;
export const TRAP_PATH = /(^|\/)(log-?out|sign-?out|log-?off|cart|basket|checkout|add-to-cart|wishlist|my-account|account|login|log-?in|sign-?in|sign-?up|register|password|reset-password|unsubscribe|subscribe|cancel|delete|remove|confirm|verify|search|wp-admin|wp-login\.php|xmlrpc\.php|admin|cgi-bin|print|share|feed|rss|calendar|ical|download)(\/|\.|$)/i;
export const TRAP_PARAM = /^(add-to-cart|add_to_cart|remove_item|action|do|logout|s|q|query|search|keyword|keywords|replytocom|share|print|format|output|sort|order|orderby|filter|filters|view|display|limit|per_page|session|sid|phpsessid|jsessionid|token|redirect|return|returnurl|return_to|next|ical|outlook-ical)$/i;
export const FILE_EXT = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|css|js|mjs|json|xml|rss|atom|txt|csv|zip|gz|tgz|rar|7z|dmg|exe|msi|apk|mp3|wav|ogg|mp4|m4v|mov|avi|webm|docx?|xlsx?|pptx?|odt|ods|woff2?|ttf|otf|eot)$/i;
export const SESSION_PATH_PARAM = /;jsessionid=[^/?#]*/gi;

const MAX_URL_CHARS = 512;
const MAX_SEGMENTS = 10;
const MAX_QUERY_VARIANTS = 2;

export type UrlVerdict = { ok: true; url: string } | { ok: false; reason: "off_site" | "file_type" | "trap" | "query" };

// One form per page address, or null when it is not a fetchable page address.
export function normalisePageUrl(raw: string, base: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  u.hostname = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!u.hostname) return null;
  u.hash = "";
  u.pathname = u.pathname.replace(SESSION_PATH_PARAM, "").replace(/\/{2,}/g, "/") || "/";
  const params = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k));
  params.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  u.search = params.length ? new URLSearchParams(params).toString() : "";
  return u.href;
}

// The crawl's "seen" key: /about and /about/ are one page; the root keeps its slash.
export function dedupeKey(url: string): string {
  try {
    const u = new URL(url);
    if (u.pathname !== "/" && u.pathname.endsWith("/")) u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    return u.href;
  } catch {
    return url;
  }
}

// An address that could change something or never ends.
export function isTrapUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return true;
  }
  if (url.length > MAX_URL_CHARS || TRAP_PATH.test(u.pathname)) return true;
  if ([...u.searchParams.keys()].some((k) => TRAP_PARAM.test(k))) return true;
  const segments = u.pathname.split("/").filter(Boolean);
  if (segments.length > MAX_SEGMENTS) return true;
  const seen = new Map<string, number>();
  for (const s of segments) if ((seen.set(s, (seen.get(s) ?? 0) + 1).get(s) ?? 0) >= 3) return true;
  return false;
}

// The first rule that applies wins. A passing address with a query counts as one of its path's
// variants in queryVariants (call it once per address queued).
export function checkCandidate(raw: string, base: string, startUrl: string, queryVariants: Map<string, number>): UrlVerdict {
  const url = normalisePageUrl(raw, base);
  if (!url || !sameSite(url, startUrl)) return { ok: false, reason: "off_site" };
  const u = new URL(url);
  if (FILE_EXT.test(u.pathname)) return { ok: false, reason: "file_type" };
  if (isTrapUrl(url)) return { ok: false, reason: "trap" };
  const n = [...u.searchParams.keys()].length;
  if (n > 1) return { ok: false, reason: "query" };
  if (n === 1) {
    const path = dedupeKey(`${u.origin}${u.pathname}`);
    const used = queryVariants.get(path) ?? 0;
    if (used >= MAX_QUERY_VARIANTS) return { ok: false, reason: "query" };
    queryVariants.set(path, used + 1);
  }
  return { ok: true, url };
}

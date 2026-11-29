// Cloudflare Access is the admin dashboard's second factor. An Access application on the service's
// own domain covers /admin; its policy admits only ADMIN_EMAILS and requires multi-factor sign-in.
// Access then forwards a signed token in the Cf-Access-Jwt-Assertion header. The app verifies that
// token itself, because a request can reach the app without passing Access (Railway's own
// *.up.railway.app address skips Cloudflare entirely). Without a valid token there is no admin.

import "server-only";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export type AccessResult =
  | { ok: true; email: string }
  // missing: no token (the request did not come through Access). invalid: wrong signature,
  // audience, issuer or expiry, or no email. not_configured: CF_ACCESS_* unset. unverified: the
  // signing keys could not be fetched, so nothing could be checked.
  | { ok: false; reason: "missing" | "invalid" | "not_configured" | "unverified" };

export interface AccessConfig {
  team: string; // e.g. myteam.cloudflareaccess.com
  aud: string; // the Access application's AUD tag
}

export function accessConfig(): AccessConfig | null {
  const team = process.env.CF_ACCESS_TEAM_DOMAIN?.trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const aud = process.env.CF_ACCESS_AUD?.trim();
  return team && aud ? { team, aud } : null;
}

// One key set per team domain; jose caches the keys and refetches on an unknown key id.
const keySets = new Map<string, JWTVerifyGetKey>();
function keysFor(team: string): JWTVerifyGetKey {
  let k = keySets.get(team);
  if (!k) keySets.set(team, (k = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`), { timeoutDuration: 5_000 })));
  return k;
}

// Failing to reach the key endpoint is "unverified" (try again), not "invalid".
function keyFetchFailed(err: unknown): boolean {
  if (err instanceof errors.JWKSNoMatchingKey || err instanceof errors.JWKSMultipleMatchingKeys) return false;
  // ERR_JOSE_GENERIC: the key endpoint answered with something other than 200.
  return err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid || !(err instanceof errors.JOSEError) || err.code === "ERR_JOSE_GENERIC";
}

// Verifies the request's Access token: RS256 signature from the team's published keys, this
// application's audience, the team as issuer, not expired. Returns the signed-in email, lowercased.
export async function verifyAccess(req: Request | undefined, getKey?: JWTVerifyGetKey, cfg = accessConfig()): Promise<AccessResult> {
  if (!cfg) return { ok: false, reason: "not_configured" };
  const token = req?.headers.get("cf-access-jwt-assertion")?.trim();
  if (!token) return { ok: false, reason: "missing" };
  try {
    const { payload } = await jwtVerify(token, getKey ?? keysFor(cfg.team), {
      issuer: `https://${cfg.team}`,
      audience: cfg.aud,
      algorithms: ["RS256"],
      clockTolerance: 30,
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    return email ? { ok: true, email } : { ok: false, reason: "invalid" };
  } catch (err) {
    return { ok: false, reason: keyFetchFailed(err) ? "unverified" : "invalid" };
  }
}

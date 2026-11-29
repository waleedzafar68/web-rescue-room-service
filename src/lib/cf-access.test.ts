import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyAccess } from "./cf-access";

const cfg = { team: "team.cloudflareaccess.com", aud: "aud-admin" };
const req = (token?: string) => new Request("https://svc.example/admin", { headers: token ? { "cf-access-jwt-assertion": token } : {} });

let keys: JWTVerifyGetKey;
let sign: (claims: Record<string, unknown>, opts?: { iss?: string; aud?: string; exp?: string | number; kid?: string }) => Promise<string>;
let otherSign: typeof sign;

beforeAll(async () => {
  const mk = async (kid: string) => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256" };
    const s: typeof sign = (claims, o = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: o.kid ?? kid })
        .setIssuer(o.iss ?? `https://${cfg.team}`)
        .setAudience(o.aud ?? cfg.aud)
        .setIssuedAt()
        .setExpirationTime(o.exp ?? "5m")
        .sign(privateKey);
    return { jwk, s };
  };
  const ours = await mk("k1");
  const theirs = await mk("k2");
  keys = createLocalJWKSet({ keys: [ours.jwk] });
  sign = ours.s;
  otherSign = theirs.s;
});

describe("verifyAccess", () => {
  it("accepts a token signed by the team for this application and returns the email, lowercased", async () => {
    expect(await verifyAccess(req(await sign({ email: " Owner@Example.com " })), keys, cfg)).toEqual({ ok: true, email: "owner@example.com" });
  });

  it("needs the token and the configuration", async () => {
    expect(await verifyAccess(req(), keys, cfg)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyAccess(undefined, keys, cfg)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyAccess(req(await sign({ email: "a@b.c" })), keys, null)).toEqual({ ok: false, reason: "not_configured" });
  });

  it("rejects another application's audience, another issuer, an expired token and one with no email", async () => {
    const cases = [
      await sign({ email: "a@b.c" }, { aud: "aud-other-app" }),
      await sign({ email: "a@b.c" }, { iss: "https://evil.cloudflareaccess.com" }),
      await sign({ email: "a@b.c" }, { exp: Math.floor(Date.now() / 1000) - 120 }),
      await sign({}),
    ];
    for (const t of cases) expect(await verifyAccess(req(t), keys, cfg)).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects a token signed by a key the team did not publish, an unsigned token and garbage", async () => {
    expect(await verifyAccess(req(await otherSign({ email: "a@b.c" })), keys, cfg)).toEqual({ ok: false, reason: "invalid" });
    expect(await verifyAccess(req(await otherSign({ email: "a@b.c" }, { kid: "k1" })), keys, cfg)).toEqual({ ok: false, reason: "invalid" });
    const [, body] = (await sign({ email: "a@b.c" })).split(".");
    const none = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${body}.`;
    expect(await verifyAccess(req(none), keys, cfg)).toEqual({ ok: false, reason: "invalid" });
    expect(await verifyAccess(req("not.a.token"), keys, cfg)).toEqual({ ok: false, reason: "invalid" });
  });

  it("reports unverified, not invalid, when the signing keys cannot be fetched", async () => {
    const down: JWTVerifyGetKey = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await verifyAccess(req(await sign({ email: "a@b.c" })), down, cfg)).toEqual({ ok: false, reason: "unverified" });
  });
});

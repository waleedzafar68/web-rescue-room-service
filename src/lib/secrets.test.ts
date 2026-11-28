import { describe, expect, it } from "vitest";
import { decodeJwtPayload, findSecretTypes, redactSecrets } from "./secrets";

// Made-up, non-working values shaped like real keys.
const STRIPE = "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc";
const AWS = "AKIA" + "IOSFODNN7EXAMPLE";
const payload = Buffer.from(JSON.stringify({ iss: "supabase", role: "service_role" })).toString("base64url");
const JWT = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${payload}.c2lnbmF0dXJlLW5vdC1yZWFs`;

describe("secrets", () => {
  it("finds types and counts, never values", () => {
    const found = findSecretTypes(`const a="${STRIPE}"; const b='${AWS}'; key: "${JWT}"`);
    expect(found).toEqual([
      { type: "AWS access key id", count: 1 },
      { type: "Stripe secret key", count: 1 },
      { type: "JSON Web Token", count: 1 },
    ]);
    expect(JSON.stringify(found)).not.toContain(STRIPE);
  });

  it("redacts every match", () => {
    const out = redactSecrets(`x ${STRIPE} y ${JWT} z`);
    expect(out).toBe("x [redacted Stripe secret key] y [redacted JSON Web Token] z");
  });

  it("decodes a JWT payload locally", () => {
    expect(decodeJwtPayload(JWT)).toMatchObject({ role: "service_role" });
    expect(decodeJwtPayload("not.a-jwt")).toBeNull();
  });

  it("scans a crafted 1 MB script in linear time", () => {
    const hostile = "eyJ-".repeat(250_000); // quadratic backtracking under the old \b start
    const started = Date.now();
    expect(findSecretTypes(hostile)).toEqual([]);
    expect(redactSecrets(hostile)).toBe(hostile);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(findSecretTypes(`token="${JWT}"`)).toEqual([{ type: "JSON Web Token", count: 1 }]);
  });

  it("redacts a DeepSeek-shaped key", () => {
    const key = "sk-" + "0123456789abcdef".repeat(2);
    expect(redactSecrets(`DEEPSEEK_KEY="${key}"`)).toBe('DEEPSEEK_KEY="[redacted DeepSeek API key]"');
    expect(findSecretTypes(key)).toEqual([{ type: "DeepSeek API key", count: 1 }]);
  });

  it("leaves ordinary text alone", () => {
    const text = "Call us on 555-0100. Our sk-team builds sites.";
    expect(redactSecrets(text)).toBe(text);
    expect(findSecretTypes(text)).toEqual([]);
  });
});

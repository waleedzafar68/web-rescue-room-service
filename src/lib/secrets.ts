// Secret-shaped strings: Shield reports their type only, and everything else strips them. The
// pipeline runs redactSecrets over every streamed event and the LLM helper over every prompt, so a
// key found in a page never reaches the screen, a log or a model (PLAN step 4).
// Owner: the Shield builder may extend SECRET_PATTERNS; every other module only imports.
// The pattern list is the app's own and unverified beyond these shapes.

export interface SecretPattern {
  type: string; // shown to the visitor, e.g. "Stripe secret key"
  re: RegExp; // must be global (g)
}

// Order matters: more specific shapes first (an Anthropic key also looks like an OpenAI one).
export const SECRET_PATTERNS: SecretPattern[] = [
  // Requires a base64 body, so a crypto library's literal BEGIN/END marker strings do not match.
  { type: "private key", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[A-Za-z0-9+/=\s\\]{100,}-----END (?:[A-Z]+ )?PRIVATE KEY-----/g },
  { type: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: "Stripe secret key", re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g },
  { type: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // "sk-" and 32 lower-case hex characters: too short for the OpenAI shape below.
  { type: "DeepSeek API key", re: /\bsk-[a-f0-9]{32}\b/g },
  // Prefixed project keys, or a legacy key of 40+ letters and digits; bare "sk-" CSS class names
  // such as spinner kits ("sk-fading-circle") do not match.
  { type: "OpenAI API key", re: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{40,}\b)/g },
  { type: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { type: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { type: "Slack webhook", re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g },
  { type: "SendGrid API key", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  // Starts only where a token starts: with \b, "eyJ-eyJ-eyJ-..." retried from every "eyJ" and
  // backtracked quadratically, freezing the instance on a crafted page or script.
  { type: "JSON Web Token", re: /(?<![\w-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
];

// Which secret types occur in a text, with counts. Never returns the values.
export function findSecretTypes(text: string): { type: string; count: number }[] {
  const found: { type: string; count: number }[] = [];
  let rest = text;
  for (const { type, re } of SECRET_PATTERNS) {
    const n = rest.match(re)?.length ?? 0;
    if (n) {
      found.push({ type, count: n });
      rest = rest.replace(re, " "); // do not count one string under two types
    }
  }
  return found;
}

// Replace every secret-shaped string with "[redacted <type>]".
export function redactSecrets(text: string): string {
  let out = text;
  for (const { type, re } of SECRET_PATTERNS) out = out.replace(re, `[redacted ${type}]`);
  return out;
}

// Decode a JWT's payload locally (no network, no signature check) so Shield can read its role,
// e.g. a Supabase key whose payload says "role":"service_role". Never use or test the token.
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

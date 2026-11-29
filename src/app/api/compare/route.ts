// POST /api/compare: the same audit run once per entry on identical facts, streamed as
// newline-delimited JSON CompareStreamEvents (src/lib/contracts.ts): every event of one entry's run
// carries "entry", its id. Body: { "url": "example.com", "configs": ["competition", "deepseek"] }
// (1 to 5 distinct ConfigIds from CONFIGS), or the older { "url", "models": ["deepseek-flash"] }
// (1 to 5 distinct ModelIds, each one model for both roles, entry id = model id). Refusals before
// streaming: 403 for a cross-site browser POST, 400 for a bad body, URL or list, 401 without a
// signed-in user, 403 for a suspended account. A quota or availability refusal arrives as one fatal
// error event without an entry. No result cache: every comparison runs fresh.

import { actorFor } from "@/lib/audit-log";
import { getUser } from "@/lib/auth";
import { parseEntries, runComparison } from "@/lib/compare";
import type { CompareStreamEvent, ErrorCode } from "@/lib/contracts";
import { crossOrigin, normalizeUrl, readBody } from "@/lib/guard";
import { redactSecrets } from "@/lib/secrets";

export const maxDuration = 300;

const MAX_BODY_BYTES = 4_096;

const HEADERS = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
  "x-content-type-options": "nosniff",
};

function line(e: CompareStreamEvent): string {
  return `${redactSecrets(JSON.stringify(e))}\n`;
}

function oneShot(status: number, message: string, code: ErrorCode = "invalid_url"): Response {
  const headers = status === 401 ? { ...HEADERS, "content-type": "application/json; charset=utf-8" } : HEADERS;
  return new Response(line({ type: "error", t: 0, code, message, fatal: true }), { status, headers });
}

export async function POST(request: Request): Promise<Response> {
  if (crossOrigin(request)) return oneShot(403, "Start comparisons from this site.", "forbidden");
  const raw = await readBody(request, MAX_BODY_BYTES);
  if (raw === null) return oneShot(413, "The request is too large.");
  let body: { url?: unknown; configs?: unknown; models?: unknown } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    return oneShot(400, "The request was not valid JSON.");
  }
  const norm = normalizeUrl(body.url);
  if (!norm.ok) return oneShot(400, norm.reason);
  const user = await getUser(request);
  if (!user) return oneShot(401, "Sign in to compare models.", "unauthorized");
  if (user.status === "suspended") return oneShot(403, "This account is suspended, so it cannot run comparisons.", "forbidden");
  const entries = parseEntries(body);
  if (!entries) return oneShot(400, "Choose one to five different configurations (or models) to compare.", "model_unavailable");

  const encoder = new TextEncoder();
  const abort = new AbortController();
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (e: CompareStreamEvent) => {
        try {
          controller.enqueue(encoder.encode(line(e)));
        } catch {
          abort.abort(); // the browser went away: stop spending
        }
      };
      try {
        await runComparison({ url: norm.url, entries, userId: user.id, signal: abort.signal, emit, actor: actorFor("user", user.id, request) });
      } catch (err) {
        console.error(`[compare] ${(err as Error)?.name ?? "error"}`);
        emit({ type: "error", t: 0, code: "internal", message: "Something went wrong while running the comparison.", fatal: true });
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, { headers: HEADERS });
}

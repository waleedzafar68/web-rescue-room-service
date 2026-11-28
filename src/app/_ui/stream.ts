// POST a JSON body and read the newline-delimited JSON reply in batches as it arrives. A refusal
// (any non-2xx status) is one error line sent before any run: it is returned, not streamed.

type Line = { type: string };

export type StreamResult<E extends Line> = { ok: true } | { ok: false; status: number; refusal: Extract<E, { type: "error" }> | null };

export async function postStream<E extends Line>(path: string, body: unknown, signal: AbortSignal, onBatch: (batch: E[]) => void): Promise<StreamResult<E>> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (!res.ok) {
    const first = (await res.text().catch(() => "")).split("\n")[0];
    let refusal: E | null = null;
    try {
      refusal = first ? (JSON.parse(first) as E) : null;
    } catch {
      /* not one of ours, e.g. a proxy's HTML error page */
    }
    return { ok: false, status: res.status, refusal: refusal?.type === "error" ? (refusal as Extract<E, { type: "error" }>) : null };
  }
  if (!res.body) throw new Error("no body");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    const batch = lines.filter((l) => l.trim()).map((l) => JSON.parse(l) as E);
    if (batch.length) onBatch(batch);
  }
  return { ok: true };
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { postStream } from "./stream";

type E = { type: "run" } | { type: "done" } | { type: "error"; code: string; message: string };

afterEach(() => vi.unstubAllGlobals());

describe("postStream", () => {
  it("hands over complete lines in batches, across chunk boundaries", async () => {
    const chunks = ['{"type":"run"}\n{"ty', 'pe":"done"}\n'];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const s of chunks) c.enqueue(new TextEncoder().encode(s));
        c.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const seen: E[][] = [];
    expect(await postStream<E>("/api/audit", {}, new AbortController().signal, (b) => seen.push(b))).toEqual({ ok: true });
    expect(seen).toEqual([[{ type: "run" }], [{ type: "done" }]]);
  });

  it("returns a 401 refusal instead of streaming it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"type":"error","code":"unauthorized","message":"Sign in"}\n', { status: 401 })));
    const onBatch = vi.fn();
    const r = await postStream<E>("/api/compare", {}, new AbortController().signal, onBatch);
    expect(r).toEqual({ ok: false, status: 401, refusal: { type: "error", code: "unauthorized", message: "Sign in" } });
    expect(onBatch).not.toHaveBeenCalled();
  });

  it("survives a non-JSON error page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>502</html>", { status: 502 })));
    expect(await postStream<E>("/api/audit", {}, new AbortController().signal, () => {})).toEqual({ ok: false, status: 502, refusal: null });
  });
});

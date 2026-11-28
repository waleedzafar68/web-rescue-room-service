import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const post = (body: unknown) => POST(new Request("https://app.example/api/audit", { method: "POST", body: JSON.stringify(body) }));

describe("POST /api/audit", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("answers 401 with a plain JSON message when nobody is signed in", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    const res = await post({ url: "example.com" });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(JSON.parse(await res.text())).toMatchObject({ type: "error", code: "unauthorized", fatal: true, message: expect.stringMatching(/Sign in/) });
  });

  it("keeps the recorded example public", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    const res = await post({ sample: true });
    expect(res.status).toBe(200);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    const { value } = await reader.read();
    expect(JSON.parse(value!.split("\n")[0])).toMatchObject({ type: "run", mode: "recorded" });
    await reader.cancel();
  });

  it("answers 413 to an oversized body, streamed without a content-length", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1_024).fill(32));
      },
    });
    const res = await POST(new Request("https://app.example/api/audit", { method: "POST", body, duplex: "half" } as RequestInit));
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(10); // stopped at the 4 KB limit instead of reading the whole body
  });

  it("refuses an unknown model profile", async () => {
    vi.stubEnv("DEV_AUTH_USER", "dev-user");
    const res = await post({ url: "example.com", profile: { rooms: "gpt-9", judge: "claude-sonnet-5-5" } });
    expect(res.status).toBe(400);
    expect(JSON.parse(await res.text())).toMatchObject({ code: "invalid_url", fatal: true });
  });
});

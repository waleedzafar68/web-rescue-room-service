import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const post = (body: unknown) => POST(new Request("https://app.example/api/compare", { method: "POST", body: JSON.stringify(body) }));

describe("POST /api/compare", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("answers 401 with a plain JSON message when nobody is signed in", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    const res = await post({ url: "example.com", models: ["deepseek-flash"] });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(JSON.parse(await res.text())).toMatchObject({ type: "error", code: "unauthorized", fatal: true });
  });

  it("refuses a bad model list and a bad URL before streaming", async () => {
    vi.stubEnv("DEV_AUTH_USER", "dev-user");
    expect((await post({ url: "example.com", models: ["deepseek-flash", "deepseek-flash"] })).status).toBe(400);
    expect((await post({ url: "http://10.0.0.1/", models: ["deepseek-flash"] })).status).toBe(400);
  });

  it("streams one untagged fatal error when a model has no key", async () => {
    vi.stubEnv("DEV_AUTH_USER", "dev-user");
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const res = await post({ url: "example.com", models: ["deepseek-flash"] });
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([expect.objectContaining({ type: "error", code: "model_unavailable", fatal: true })]);
    expect(lines[0].model).toBeUndefined();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { getUser } from "./auth";

const req = () => new Request("https://app.example/api/audit", { method: "POST" });

describe("getUser", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("returns nobody until an auth provider is wired in", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    expect(await getUser(req())).toBeNull();
  });
  it("returns DEV_AUTH_USER under development or test only", async () => {
    vi.stubEnv("DEV_AUTH_USER", "owner@example.com");
    expect(await getUser(req())).toEqual({ id: "owner@example.com", email: "owner@example.com" });
    vi.stubEnv("NODE_ENV", "production");
    expect(await getUser(req())).toBeNull();
    vi.stubEnv("NODE_ENV", "staging"); // any value but development or test
    expect(await getUser(req())).toBeNull();
    vi.stubEnv("NODE_ENV", "development");
    expect(await getUser(req())).toMatchObject({ id: "owner@example.com" });
  });
});

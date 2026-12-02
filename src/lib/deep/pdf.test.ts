import { afterEach, describe, expect, it, vi } from "vitest";
import { sharedBrowser } from "@/lib/collect/render";
import { htmlToPdf } from "./pdf";
import { deepRenderSlot } from "./runner";

vi.mock("@/lib/collect/render", async (orig) => ({
  ...(await orig<typeof import("@/lib/collect/render")>()),
  sharedBrowser: vi.fn(async () => {
    throw new Error("no browser in tests");
  }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("htmlToPdf", () => {
  it("waits for the deep audit's one render slot, so deep renders and PDFs never hold both renderer slots", async () => {
    vi.useFakeTimers();
    vi.stubEnv("RENDER_JS", "1");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let release!: () => void;
    void deepRenderSlot().run(() => new Promise<void>((r) => (release = r))); // a deep render holds the slot
    const busy = htmlToPdf("<p>x</p>", { headerHtml: "", footerHtml: "" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await busy).toBeNull();
    expect(sharedBrowser).not.toHaveBeenCalled();
    release();
    const next = htmlToPdf("<p>x</p>", { headerHtml: "", footerHtml: "" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await next).toBeNull(); // the fake browser throws
    expect(sharedBrowser).toHaveBeenCalledTimes(1);
  });
});

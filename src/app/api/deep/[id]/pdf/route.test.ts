import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";
import { htmlToPdf } from "@/lib/deep/pdf";
import { fixturePages, fixtureReport } from "@/lib/deep/testing";
import { ensureUser } from "@/lib/ledger";
import { GET } from "./route";

// connection() needs a Next request scope; the route only uses it to opt out of prerendering.
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => undefined }));
// The real htmlToPdf (RENDER_JS=0 in tests, so it returns null), wrapped so one test can hold it open.
vi.mock("@/lib/deep/pdf", async (orig) => {
  const m = await orig<typeof import("@/lib/deep/pdf")>();
  return { ...m, htmlToPdf: vi.fn(m.htmlToPdf) };
});

const g = globalThis as { __wrrDb?: Db | null };
let t: { db: Db; close: () => Promise<void> };
let done: string;
let running: string;

async function job(userId: string, status: string, report: object | null): Promise<string> {
  const [r] = await t.db`
    insert into deep_audits (user_id, url, site, mode, ai, max_pages, status, estimate_usd, cost_usd, report, finished_at)
    values (${userId}, 'https://shop.example/', 'shop.example', 'standard', 'code-only', 10, ${status}, 0, ${status === "done" ? "0" : null}, ${report ? t.db.json(report) : null}, ${status === "done" ? new Date() : null})
    returning id::text as id`;
  return r.id;
}

beforeAll(async () => {
  t = await testDb();
  g.__wrrDb = t.db;
  for (const u of ["user_pdf", "user_other"]) await t.db.begin((tx) => ensureUser(tx, u));
  done = await job("user_pdf", "done", fixtureReport());
  for (const p of fixturePages())
    await t.db`
      insert into deep_audit_pages (deep_audit_id, idx, url, title, depth, source, status, ai, health, scores, issues, findings, plan)
      values (${done}::uuid, ${p.summary.idx}, ${p.summary.url}, ${p.summary.title}, 0, 'link', 'done', 'code-only', ${p.summary.health},
              ${t.db.json(p.summary.scores!)}, ${t.db.json(p.summary.issues!)}, ${t.db.json(p.findings)}, ${p.plan ? t.db.json(p.plan) : null})`;
  running = await job("user_other", "auditing", null);
});
afterAll(async () => {
  g.__wrrDb = undefined;
  await t.close();
});
afterEach(() => vi.unstubAllEnvs());

const get = (id: string) => GET(new Request(`https://app.example/api/deep/${id}/pdf`), { params: Promise.resolve({ id }) });

describe("GET /api/deep/[id]/pdf", () => {
  it("answers 401 when nobody is signed in", async () => {
    vi.stubEnv("DEV_AUTH_USER", "");
    expect((await get(done)).status).toBe(401);
  });

  it("answers 404 for another user's report and 409 before a report exists", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_other");
    expect(await (await get(done)).json()).toMatchObject({ error: "not_found" });
    const res = await get(running);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "not_ready" });
  });

  it("answers 503 pdf_unavailable when the renderer is off (RENDER_JS=0)", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_pdf");
    const res = await get(done);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "pdf_unavailable", message: "The PDF cannot be made on this server right now. The report page has the same content." });
  });

  it("makes one PDF at a time per user, and names the file after the site and day", async () => {
    vi.stubEnv("DEV_AUTH_USER", "user_pdf");
    let printing = false;
    let release: (v: { pdf: Buffer; blocked: number }) => void = () => undefined;
    vi.mocked(htmlToPdf).mockImplementationOnce(() => {
      printing = true;
      return new Promise((r) => (release = r));
    });
    const first = get(done);
    await vi.waitFor(() => expect(printing).toBe(true)); // the first request is printing
    const second = await get(done);
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: "pdf_busy" });
    release({ pdf: Buffer.from("%PDF-1.7 test"), blocked: 0 });
    const res = await first;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="deep-audit-shop.example-2026-12-01.pdf"');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("%PDF-1.7 test");
    expect((await get(done)).status).toBe(503); // freed: the next one runs (and the renderer is off again)
  });
});

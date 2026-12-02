// The deep audit routes' own protections: owner checks, admin checks and same-site POSTs.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as ADMIN_PAGE } from "@/app/admin/deep/[id]/pages/[idx]/route";
import { GET as ADMIN_PDF } from "@/app/admin/deep/[id]/pdf/route";
import { POST as CANCEL } from "@/app/api/deep/[id]/cancel/route";
import { GET as PAGE } from "@/app/api/deep/[id]/pages/[idx]/route";
import { GET as ONE } from "@/app/api/deep/[id]/route";
import { POST as START } from "@/app/api/deep/route";
import type { Db } from "@/lib/db";
import { testDb } from "@/lib/db/testing";
import { ensureUser } from "@/lib/ledger";
import type { DeepPageDetail } from "./contracts";
import { finishPage, getDeepPdfData } from "./store";
import { fixturePages, fixtureReport } from "./testing";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => undefined }));

const g = globalThis as { __wrrDb?: Db | null };
let t: { db: Db; close: () => Promise<void> };
let id: string;

beforeAll(async () => {
  t = await testDb();
  g.__wrrDb = t.db;
  for (const u of ["user_owner", "user_other"]) await t.db.begin((tx) => ensureUser(tx, u));
  const [r] = await t.db`
    insert into deep_audits (user_id, url, site, mode, ai, max_pages, status, estimate_usd, cost_usd, report, finished_at)
    values ('user_owner', 'https://shop.example/', 'shop.example', 'standard', 'code-only', 10, 'done', 0, 0, ${t.db.json(fixtureReport())}, now())
    returning id::text as id`;
  id = r.id;
  const p = fixturePages()[0];
  await t.db`
    insert into deep_audit_pages (deep_audit_id, idx, url, title, depth, source, status, ai, health, scores, issues, findings, events)
    values (${id}::uuid, 0, ${p.summary.url}, ${p.summary.title}, 0, 'link', 'done', 'code-only', ${p.summary.health},
            ${t.db.json(p.summary.scores!)}, ${t.db.json(p.summary.issues!)}, ${t.db.json(p.findings)}, '[]'::jsonb)`;
});
afterAll(async () => {
  g.__wrrDb = undefined;
  await t.close();
});
afterEach(() => vi.unstubAllEnvs());

const as = (user: string, admin = false) => {
  vi.stubEnv("DEV_AUTH_USER", user);
  vi.stubEnv("DEV_ADMIN", admin ? "1" : "");
};
const req = (path: string, init: RequestInit = {}) => new Request(`https://app.example${path}`, { ...init, headers: { host: "app.example", ...init.headers } });
const params = <T extends object>(p: T) => ({ params: Promise.resolve(p) });

describe("deep audit routes", () => {
  it("show a deep audit and its pages to the owner only", async () => {
    as("user_owner");
    expect((await ONE(req(`/api/deep/${id}`), params({ id }))).status).toBe(200);
    expect((await PAGE(req(`/api/deep/${id}/pages/0`), params({ id, idx: "0" }))).status).toBe(200);
    as("user_other");
    expect((await ONE(req(`/api/deep/${id}`), params({ id }))).status).toBe(404);
    expect((await PAGE(req(`/api/deep/${id}/pages/0`), params({ id, idx: "0" }))).status).toBe(404);
  });

  it("refuse the admin page and PDF routes to a user who is not an admin", async () => {
    as("user_other");
    expect((await ADMIN_PAGE(req(`/admin/deep/${id}/pages/0`), params({ id, idx: "0" }))).status).toBe(403);
    expect((await ADMIN_PDF(req(`/admin/deep/${id}/pdf`), params({ id }))).status).toBe(403);
    as("user_other", true);
    expect((await ADMIN_PAGE(req(`/admin/deep/${id}/pages/0`), params({ id, idx: "0" }))).status).toBe(200);
  });

  it("save a page's screenshot with its result, and give it to the owner and an admin only; a page saved before has none", async () => {
    const shot = { uri: `data:image/jpeg;base64,${Buffer.from("not really a jpeg").toString("base64")}`, source: "final_may_show_loading" as const };
    await t.db`update deep_audits set lease_owner = 'test-runner' where id = ${id}::uuid`;
    await t.db`insert into deep_audit_pages (deep_audit_id, idx, url, depth, source, status) values (${id}::uuid, 1, 'https://shop.example/about', 1, 'link', 'running')`;
    expect(await finishPage(t.db, id, 1, "test-runner", { status: "done", error: null, events: [], findings: [], screenshot: shot }, {})).toBe(true);
    await t.db`update deep_audits set lease_owner = null where id = ${id}::uuid`;
    as("user_owner");
    const body = async (r: Response) => (await r.json()) as DeepPageDetail;
    expect((await body(await PAGE(req(`/api/deep/${id}/pages/1`), params({ id, idx: "1" })))).screenshot).toEqual(shot);
    expect((await body(await PAGE(req(`/api/deep/${id}/pages/0`), params({ id, idx: "0" })))).screenshot).toBeNull(); // null columns
    expect((await getDeepPdfData(t.db, id, { userId: "user_owner" }))!.pages.map((p) => p.screenshot)).toEqual([null, shot]);
    expect(JSON.stringify(await (await ONE(req(`/api/deep/${id}`), params({ id }))).json())).not.toContain("data:image"); // not in the report JSON
    as("user_other");
    expect((await PAGE(req(`/api/deep/${id}/pages/1`), params({ id, idx: "1" }))).status).toBe(404);
    expect((await ADMIN_PAGE(req(`/admin/deep/${id}/pages/1`), params({ id, idx: "1" }))).status).toBe(403);
    as("user_other", true);
    expect((await body(await ADMIN_PAGE(req(`/admin/deep/${id}/pages/1`), params({ id, idx: "1" })))).screenshot).toEqual(shot);
  });

  it("refuse a start or a cancel posted from another site", async () => {
    as("user_owner");
    const cross = { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" };
    expect((await START(req("/api/deep", cross))).status).toBe(403);
    expect((await CANCEL(req(`/api/deep/${id}/cancel`, cross), params({ id }))).status).toBe(403);
  });
});

// The admin check for every admin page and server action. The proxy's sign-in redirect is only a
// convenience: each page body and each action calls requireAdmin() itself, on the server, with the
// request's headers (so the audit row for a denial gets the path, request id and IP hash).

import "server-only";
import { headers } from "next/headers";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import { requireAdmin, type AdminCheck } from "@/lib/auth";

type Admitted = Extract<AdminCheck, { ok: true }>;

// connection(): admin pages always render per request (requireAdmin makes request ids and reads the
// clock), never in a prerender or a prefetch.
async function request(path: string): Promise<Request> {
  await connection();
  return new Request(new URL(path, "http://admin.invalid"), { headers: new Headers(await headers()) });
}

// Pages: a denied visitor (signed out, not an admin, no Access second factor) gets the plain 404 page, which
// says nothing about the dashboard. It streams inside Suspense, so its HTTP status is 200 (with
// noindex): the status cannot hide what the public repo and proxy.ts's /admin redirect already show.
export async function adminPage(path: string): Promise<Admitted> {
  const a = await requireAdmin(await request(path));
  if (!a.ok) notFound();
  return a;
}

// Server actions: null when denied; the action then answers with NOT_FOUND and changes nothing.
export async function adminAction(name: string): Promise<Admitted | null> {
  const a = await requireAdmin(await request(`/admin/actions/${name}`));
  return a.ok ? a : null;
}

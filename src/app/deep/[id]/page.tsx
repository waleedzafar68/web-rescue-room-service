// /deep/[id]: one deep audit for its owner, its progress while it runs and then the site report. The user
// comes only from getUser() (the session); getDeepAudit reads the job for that user alone, so another
// user's audit, an unknown id and a malformed id all show the 404 page. proxy.ts redirects a signed-out
// visitor first, but this page checks again.

import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { getUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { getDeepAudit } from "@/lib/deep/store";
import { AccountNavLive } from "../../_ui/account-nav";
import { DeepReport } from "../../_ui/deep-report";

export const metadata: Metadata = { title: "Deep audit report · Web Rescue Room" };

async function Body({ params }: { params: Promise<{ id: string }> }) {
  await connection(); // per user, at request time
  const { id } = await params;
  const user = await getUser();
  if (!user) redirect(`/sign-in?redirect_url=${encodeURIComponent(`/deep/${id}`)}`);
  const db = getDb();
  const view = db ? await getDeepAudit(db, id, { userId: user.id }) : null;
  if (!view) notFound();
  return <DeepReport initial={view} base={`/api/deep/${view.id}`} pdfHref={`/api/deep/${view.id}/pdf`} />;
}

export default function DeepReportPage({ params }: PageProps<"/deep/[id]">) {
  return (
    <div className="mx-auto w-full max-w-[84rem] px-4 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b-2 border-ink py-3">
        <Link href="/" className="sign text-2xl text-red sm:text-3xl">
          Web Rescue Room
        </Link>
        <nav aria-label="Main" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-bold">
          <Link href="/" className="underline">
            Audit one page
          </Link>
          <AccountNavLive />
        </nav>
      </header>
      <main className="py-6">
        <Suspense fallback={<p role="status">Loading the deep audit…</p>}>
          <Body params={params} />
        </Suspense>
      </main>
    </div>
  );
}

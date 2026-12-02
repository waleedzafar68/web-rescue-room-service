"use client";

// The account corner of the header, and the hook that reads GET /api/me for it and for the pickers.
// Clerk's user button renders only when Clerk is configured (under DEV_AUTH_USER it is not).

import { UserButton } from "@clerk/nextjs";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Me } from "./account";

// at: when /api/me answered, the "now" that reset times are counted from. anonymous: a signed-out
// visitor may run an audit without an account (DeepSeek V4.1 Flash only).
export type MeState = { status: "loading" } | { status: "signed-out"; anonymous: boolean } | { status: "signed-in"; me: Me; at: number };

const clerkOn = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim());

export function useMe(): { state: MeState; me: Me | null; at: Date; refresh: () => void } {
  const [state, setState] = useState<MeState>({ status: "loading" });
  const refresh = useCallback(() => {
    fetch("/api/me", { cache: "no-store" })
      .then(async (r) => {
        if (r.status === 401) return setState({ status: "signed-out", anonymous: ((await r.json().catch(() => null)) as { anonymous?: unknown } | null)?.anonymous === true });
        if (!r.ok) throw new Error(String(r.status));
        setState({ status: "signed-in", me: (await r.json()) as Me, at: Date.now() });
      })
      // Unknown: behave as before /api/me existed; the server still decides every run.
      .catch(() => setState({ status: "loading" }));
  }, []);
  useEffect(refresh, [refresh]);
  const signedIn = state.status === "signed-in";
  return { state, me: signedIn ? state.me : null, at: new Date(signedIn ? state.at : 0), refresh };
}

// For server-rendered pages that have no /api/me state of their own.
export function AccountNavLive() {
  return <AccountNav state={useMe().state} />;
}

// A state that stops live runs, in words, above a form. Text carries it; the border only repeats it.
export function BlockNotice({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="status" className="rounded-[4px] border-2 border-l-8 border-ink border-l-red bg-sheet px-4 py-3">
      <span className="font-bold">Live AI runs are off for you right now. </span>
      {text}
    </p>
  );
}

export function AccountNav({ state }: { state: MeState }) {
  if (state.status === "loading") return null;
  if (state.status === "signed-out")
    return (
      <Link href="/sign-in" prefetch={false} className="underline">
        Sign in
      </Link>
    );
  return (
    <>
      {state.me.usage?.deep.allowed && (
        <Link href="/deep" prefetch={false} className="underline">
          Deep audit
        </Link>
      )}
      <Link href="/account" prefetch={false} className="underline">
        Your account
      </Link>
      {state.me.admin && (
        <Link href="/admin" prefetch={false} className="underline">
          Admin
        </Link>
      )}
      {clerkOn && <UserButton />}
    </>
  );
}

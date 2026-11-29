// The frame around Clerk's sign-in and sign-up forms, in the triage look: paper, ink, a red sign.
// Without a Clerk publishable key it explains that sign-in is not set up instead of loading Clerk.

import Link from "next/link";
import type { ReactNode } from "react";

// Clerk's components themed with the triage tokens from globals.css.
export const clerkAppearance = {
  variables: {
    colorPrimary: "#15232d",
    colorPrimaryForeground: "#ffffff",
    colorDanger: "#c8161d",
    colorForeground: "#15232d",
    colorMutedForeground: "#4b5a63",
    colorBackground: "#ffffff",
    colorInput: "#ffffff",
    colorInputForeground: "#15232d",
    colorBorder: "#15232d",
    colorRing: "#f4c21b",
    fontFamily: "var(--ff-body), system-ui, sans-serif",
    borderRadius: "4px",
  },
};

export const clerkKeyConfigured = () => Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim());

export function AuthShell({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-[84rem] px-4 sm:px-6 lg:px-8">
      <header className="flex items-center justify-between gap-4 border-b-2 border-ink py-3">
        <Link href="/" className="sign text-2xl text-red no-underline sm:text-3xl">
          Web Rescue Room
        </Link>
      </header>
      <section aria-labelledby="auth-h" className="mx-auto max-w-xl py-10">
        <h1 id="auth-h" className="sign text-5xl">
          {title}
        </h1>
        <p className="mt-3 text-ink-soft">{lead}</p>
        <div className="mt-6">
          {clerkKeyConfigured() ? (
            children
          ) : (
            <div role="status" className="rounded-[4px] border-2 border-ink bg-sheet p-5">
              <p className="font-bold">Sign-in is not set up on this server.</p>
              <p className="mt-2">
                {process.env.NODE_ENV === "development"
                  ? "For local development, set DEV_AUTH_USER in .env.local to act as a signed-in user, and DEV_ADMIN=1 to make that user an admin."
                  : "The recorded example still works for everyone."}
              </p>
              <Link href="/" className="btn btn-ink mt-4">
                Back to the audit
              </Link>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

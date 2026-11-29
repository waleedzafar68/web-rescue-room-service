import { SignUp } from "@clerk/nextjs";
import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthShell } from "../../_ui/auth-shell";

export const metadata: Metadata = { title: "Create an account · Web Rescue Room" };

export default function SignUpPage() {
  return (
    <AuthShell title="Create an account" lead="An account gets a daily allowance of live AI audits. The recorded example needs no account.">
      <Suspense>
        <SignUp signInUrl="/sign-in" />
      </Suspense>
    </AuthShell>
  );
}

import { SignIn } from "@clerk/nextjs";
import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthShell } from "../../_ui/auth-shell";

export const metadata: Metadata = { title: "Sign in · Web Rescue Room" };

export default function SignInPage() {
  return (
    <AuthShell title="Sign in" lead="Live audits and model comparisons call paid AI models, so they need an account. The recorded example stays open to everyone.">
      <Suspense>
        <SignIn signUpUrl="/sign-up" />
      </Suspense>
    </AuthShell>
  );
}

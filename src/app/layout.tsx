import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata, Viewport } from "next";
import { Archivo, Atkinson_Hyperlegible_Next } from "next/font/google";
import { clerkAppearance, clerkKeyConfigured } from "./_ui/auth-shell";
import "./globals.css";

// Archivo at a condensed width for signage-style headings; Atkinson Hyperlegible Next, drawn for
// low-vision readers, for everything people read.
const display = Archivo({ variable: "--ff-display", subsets: ["latin"], axes: ["wdth"] });
// Next has no metric overrides for this face, so no size-adjusted fallback is generated.
const body = Atkinson_Hyperlegible_Next({ variable: "--ff-body", subsets: ["latin"], adjustFontFallback: false, fallback: ["system-ui", "sans-serif"] });

export const metadata: Metadata = {
  title: "Web Rescue Room",
  description: "Paste a website address: specialist agents audit it, argue about what to fix first, and hand back one repair plan.",
};

export const viewport: Viewport = { themeColor: "#F6F7F4", colorScheme: "light" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable}`}>
      <body>
        {/* Without a publishable key Clerk is not rendered at all, so it makes no network calls. */}
        {clerkKeyConfigured() ? (
          <ClerkProvider appearance={clerkAppearance} signInUrl="/sign-in" signUpUrl="/sign-up">
            {children}
          </ClerkProvider>
        ) : (
          children
        )}
      </body>
    </html>
  );
}

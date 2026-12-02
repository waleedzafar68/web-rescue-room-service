// Runs before every matched request. With Clerk configured it is Clerk's middleware, which auth()
// in route handlers and server components needs. Its only check of its own is a convenience: a
// signed-out visitor to /account, /admin or /deep is sent to /sign-in. It is not the security boundary:
// every page and route under them calls getUser() or requireAdmin() itself.

import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";

const PRIVATE = /^\/(account|admin|deep)(\/|$)/;

function toSignIn(req: NextRequest): NextResponse {
  const url = new URL("/sign-in", req.url);
  url.searchParams.set("redirect_url", `${req.nextUrl.pathname}${req.nextUrl.search}`);
  return NextResponse.redirect(url);
}

const clerk = clerkMiddleware(async (auth, req) => {
  if (PRIVATE.test(req.nextUrl.pathname) && !(await auth()).userId) return toSignIn(req);
});

export default function proxy(req: NextRequest, event: NextFetchEvent) {
  if (process.env.CLERK_SECRET_KEY?.trim() && process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim()) return clerk(req, event);
  // Without Clerk keys only DEV_AUTH_USER (development) is ever signed in. Clerk is never called,
  // so it cannot create a keyless development instance.
  const dev = process.env.NODE_ENV === "development" && process.env.DEV_AUTH_USER?.trim();
  if (PRIVATE.test(req.nextUrl.pathname) && !dev) return toSignIn(req);
  return NextResponse.next();
}

export const config = {
  matcher: [
    // Clerk's recommended matcher: skip Next.js internals and static files, always run for API routes.
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
    "/__clerk/(.*)",
  ],
};

// The user directory: Clerk's Backend API behind a small interface, so the admin library and the
// admin check can be tested with a fake one. Without CLERK_SECRET_KEY there is no directory (null):
// the admin list then reads the database only. (The admin second factor is Cloudflare Access,
// src/lib/cf-access.ts, not Clerk.)

import "server-only";

export interface DirectoryUser {
  id: string;
  email: string | null; // primary email address
  name: string | null;
  createdAt: number | null; // Unix ms
  lastSignInAt: number | null;
  twoFactorEnabled: boolean;
  banned: boolean;
  locked: boolean;
}

export interface UserDirectory {
  getUser(id: string): Promise<DirectoryUser | null>; // null when Clerk has no such user
  listUsers(opts: { limit: number; offset: number; query?: string }): Promise<{ users: DirectoryUser[]; totalCount: number }>;
}

interface ClerkUserLike {
  id: string;
  primaryEmailAddress?: { emailAddress: string } | null;
  emailAddresses?: { emailAddress: string }[];
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  createdAt?: number | null;
  lastSignInAt?: number | null;
  twoFactorEnabled?: boolean;
  banned?: boolean;
  locked?: boolean;
}

function fromClerk(u: ClerkUserLike): DirectoryUser {
  return {
    id: u.id,
    email: u.primaryEmailAddress?.emailAddress ?? u.emailAddresses?.[0]?.emailAddress ?? null,
    name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || null,
    createdAt: u.createdAt ?? null,
    lastSignInAt: u.lastSignInAt ?? null,
    twoFactorEnabled: u.twoFactorEnabled === true,
    banned: u.banned === true,
    locked: u.locked === true,
  };
}

export function clerkConfigured(): boolean {
  return Boolean(process.env.CLERK_SECRET_KEY?.trim() && process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim());
}

// Clerk is loaded only when it is configured, so the app runs (and tests import this) without it.
export function clerkDirectory(): UserDirectory | null {
  if (!clerkConfigured()) return null;
  const client = async () => (await import("@clerk/nextjs/server")).clerkClient();
  return {
    async getUser(id) {
      try {
        return fromClerk(await (await client()).users.getUser(id));
      } catch (err) {
        if ((err as { status?: number }).status === 404) return null;
        throw err;
      }
    },
    async listUsers({ limit, offset, query }) {
      const r = await (await client()).users.getUserList({ limit, offset, orderBy: "-created_at", ...(query ? { query } : {}) });
      return { users: r.data.map(fromClerk), totalCount: r.totalCount };
    },
  };
}

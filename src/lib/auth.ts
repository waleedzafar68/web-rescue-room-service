// The auth seam. Every live audit and every comparison needs a signed-in user (the recorded example
// stays public), because each one spends the owner's provider credits. No auth provider is chosen
// yet (Clerk, Auth0 or another): replace the body of getUser with the provider's server-side
// session check and keep the signature, and the routes and quotas need no change.

export interface User {
  id: string; // stable per person; quotas are counted against it
  email?: string;
}

// shortcut: no provider yet, so nobody is signed in except DEV_AUTH_USER under next dev or tests
// (NODE_ENV development or test only). Swap in the chosen provider's session check before opening
// the service, and gate account creation (invite list, verified email or payment): the per-user
// caps only bind while accounts are scarce.
export async function getUser(req: Request): Promise<User | null> {
  void req; // the provider's check will read the session cookie or Authorization header from it
  const dev = process.env.DEV_AUTH_USER?.trim();
  if (!dev || (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test")) return null;
  return dev.includes("@") ? { id: dev, email: dev } : { id: dev };
}

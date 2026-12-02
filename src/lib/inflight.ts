// Live audits and comparisons in flight on this instance. Each user may have MAX_IN_FLIGHT_PER_USER
// at once, checked before any database work, so one account's burst cannot queue the shared
// connection pool behind its reservations. On shutdown every run is aborted, so its route settles
// the real spend before the process exits instead of leaving the reservation counted.
// shortcut: per instance, so N instances allow N times the cap; move it to the database if instances multiply.

import "server-only";

export const MAX_IN_FLIGHT_PER_USER = 3;

const perUser = new Map<string, number>();
const runs = new Set<AbortController>();

// A slot for this user's request (or a signed-out visitor's, with max 1), or null when they already
// have max. Call the returned release once the response is finished (calling it again does nothing).
export function acquireSlot(userId: string, max = MAX_IN_FLIGHT_PER_USER): (() => void) | null {
  const n = perUser.get(userId) ?? 0;
  if (n >= max) return null;
  perUser.set(userId, n + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (perUser.get(userId) ?? 1) - 1;
    if (left > 0) perUser.set(userId, left);
    else perUser.delete(userId);
  };
}

// Registers a run's abort controller until the returned function is called.
export function trackRun(abort: AbortController): () => void {
  runs.add(abort);
  return () => runs.delete(abort);
}

// Aborts every tracked run (SIGTERM). Returns how many were running.
export function abortAllRuns(): number {
  const n = runs.size;
  for (const a of runs) a.abort();
  return n;
}

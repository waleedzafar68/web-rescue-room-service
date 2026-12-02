// Node.js-only start-up work for src/instrumentation.ts (kept apart so the Edge build never sees it).

const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 300_000;

export async function startServer() {
  const { getDb } = await import("./db");
  const db = getDb();
  if (!db) return;
  const { abortAllRuns } = await import("./inflight");
  process.once("SIGTERM", () => {
    const n = abortAllRuns();
    if (n) console.log(`[shutdown] aborted ${n} run(s) so they settle before exit`);
  });

  const { migrate } = await import("./db/migrate");
  const { closeAbandonedRuns } = await import("./ledger");
  const owner = process.env.MIGRATE_DATABASE_URL?.trim();
  const attempt = async () => {
    const sql = owner ? (await import("postgres")).default(owner, { max: 1, connect_timeout: 10, onnotice: () => undefined }) : db;
    try {
      const applied = await migrate(sql);
      if (applied.length) console.log(`[db] applied ${applied.join(", ")}`);
    } finally {
      if (owner) await sql.end().catch(() => undefined);
    }
    const closed = await closeAbandonedRuns(db);
    if (closed) console.log(`[db] closed ${closed} abandoned run(s)`);
    // Deep audits run in this process once the schema is current (crash-only: nothing on SIGTERM).
    const { startDeepRunner } = await import("./deep/runner");
    startDeepRunner();
  };
  const tryUntilDone = async (wait: number): Promise<void> => {
    try {
      await attempt();
    } catch (err) {
      console.error(`[db] migrations failed (${(err as Error)?.name ?? "error"}): ${(err as Error)?.message ?? ""}`.slice(0, 300) + `; retrying in ${wait / 1000} s`);
      setTimeout(() => void tryUntilDone(Math.min(wait * 2, RETRY_MAX_MS)), wait).unref();
    }
  };
  await tryUntilDone(RETRY_FIRST_MS);
}

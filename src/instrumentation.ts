// Runs once when a server instance starts: applies pending database migrations, as the role in
// MIGRATE_DATABASE_URL when set (the tables' owner, so the app's own DATABASE_URL role can be one
// that owns nothing and cannot switch the audit log's trigger off), then closes runs left
// "running" by an instance that died. A failure is logged and retried in the background with
// backoff (5 s doubling to 5 min) while the server runs; until then the ledger refuses every
// reservation. On SIGTERM every live run is aborted, so its route settles the real spend while
// Next.js drains the open responses.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startServer } = await import("./lib/server-start");
  await startServer();
}

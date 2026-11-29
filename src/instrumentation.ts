// Runs once when a server instance starts: applies pending database migrations, as the role in
// MIGRATE_DATABASE_URL when set (the tables' owner, so the app's own DATABASE_URL role can be one
// that owns nothing and cannot switch the audit log's trigger off). A failure is logged and the
// server still starts; the ledger then refuses AI spend until the schema is current.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { getDb } = await import("./lib/db");
  const db = getDb();
  if (!db) return;
  const { migrate } = await import("./lib/db/migrate");
  const owner = process.env.MIGRATE_DATABASE_URL?.trim();
  const sql = owner ? (await import("postgres")).default(owner, { max: 1, connect_timeout: 10, onnotice: () => undefined }) : db;
  try {
    const applied = await migrate(sql);
    if (applied.length) console.log(`[db] applied ${applied.join(", ")}`);
  } catch (err) {
    console.error(`[db] migrations failed (${(err as Error)?.name ?? "error"}): ${(err as Error)?.message ?? ""}`.slice(0, 300));
  } finally {
    if (owner) await sql.end().catch(() => undefined);
  }
}

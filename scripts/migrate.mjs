#!/usr/bin/env node
// Apply pending database migrations (db/migrations) to MIGRATE_DATABASE_URL, else DATABASE_URL, the
// same step the server runs at start. Usage: DATABASE_URL=postgres://... npm run db:migrate
// (or: node --env-file=.env.local scripts/migrate.mjs). Needs Node's TypeScript type stripping (Node 22.18+).

import postgres from "postgres";
import { migrate } from "../src/lib/db/migrate.ts";

const url = process.env.MIGRATE_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
if (!url || url.startsWith("pglite:")) {
  console.error("Set MIGRATE_DATABASE_URL or DATABASE_URL to a Postgres connection string (pglite: databases are migrated by next dev itself).");
  process.exit(1);
}
const sql = postgres(url, { max: 1, onnotice: () => undefined });
try {
  const applied = await migrate(sql);
  console.log(applied.length ? `Applied ${applied.join(", ")}.` : "The schema is current.");
} catch (err) {
  console.error(`Migration failed: ${err?.message ?? err}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}

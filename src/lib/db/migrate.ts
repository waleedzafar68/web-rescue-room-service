// Plain numbered SQL migrations (db/migrations/NNNN_name.sql), each applied once, in its own
// transaction, and recorded in schema_migrations. An advisory lock serialises runners, so two
// instances starting together apply each file once. Runs at server start (src/instrumentation.ts)
// and from `npm run db:migrate`. It imports nothing from the app, so scripts/migrate.mjs can load
// this file with Node's type stripping.

import { readdir } from "node:fs/promises";
import path from "node:path";
import type { Sql } from "postgres";

// Returns the files applied by this call, in order; an empty list when the schema was current. The
// paths stay literal under process.cwd() so the build traces only db/migrations.
export async function migrate(sql: Sql): Promise<string[]> {
  const files = (await readdir(path.join(process.cwd(), "db", "migrations"))).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  for (const name of files) {
    const ran = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(7317001)`;
      await tx`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
      if ((await tx`select 1 from schema_migrations where name = ${name}`).length) return false;
      await tx.file(path.join(process.cwd(), "db", "migrations", name)).simple();
      await tx`insert into schema_migrations (name) values (${name})`;
      return true;
    });
    if (ran) applied.push(name);
  }
  return applied;
}

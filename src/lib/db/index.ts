// The app's Postgres handle (Railway Postgres through DATABASE_URL). Every store function takes it
// as a parameter, so tests pass a PGlite-backed one (src/lib/db/testing.ts) and need no server.
// Queries are postgres.js tagged templates only: values are always bound parameters, never
// concatenated into SQL text.

import postgres, { type Sql, type TransactionSql } from "postgres";
import { pgliteSql } from "./pglite";

export type Db = Sql;
// A query function: the pool or an open transaction.
export type Q = Sql | TransactionSql;

const g = globalThis as { __wrrDb?: Db | null };

const devOrTest = () => process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

// The pool, or null when DATABASE_URL is unset: then live runs are code-only and comparisons are
// refused, in every environment. Under next dev and tests only, DATABASE_URL=pglite:memory (or
// pglite:<directory>) runs an in-process PGlite instead of a server, for screens and screenshots.
export function getDb(): Db | null {
  if (g.__wrrDb !== undefined) return g.__wrrDb;
  const url = process.env.DATABASE_URL?.trim();
  if (!url) return (g.__wrrDb = null);
  if (url.startsWith("pglite:")) {
    if (!devOrTest()) {
      console.error("[db] DATABASE_URL=pglite: is for next dev and tests only; running without a database");
      return (g.__wrrDb = null);
    }
    const dir = url.slice("pglite:".length);
    g.__wrrDb = pgliteSql(async () => {
      const { PGlite } = await import("@electric-sql/pglite");
      return new PGlite(dir && dir !== "memory" ? dir : undefined);
    });
    return g.__wrrDb;
  }
  // Pool sized for one instance; query_timeout ends a query whose server has gone silent.
  g.__wrrDb = postgres(url, { max: 10, idle_timeout: 30, connect_timeout: 10, query_timeout: 20, onnotice: () => undefined });
  return g.__wrrDb;
}

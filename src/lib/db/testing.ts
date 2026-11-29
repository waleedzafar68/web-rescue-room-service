// A fresh, migrated in-process Postgres per call (PGlite), reached through postgres.js like the real
// database. Tests only; nothing here needs a server or a network.

import { PGlite } from "@electric-sql/pglite";
import type { Db } from ".";
import { migrate } from "./migrate";
import { pgliteSql } from "./pglite";

export async function testDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const pg = new PGlite();
  const db = pgliteSql(pg, { max: 8 });
  await migrate(db);
  return {
    db,
    async close() {
      await db.end();
      await pg.close();
    },
  };
}

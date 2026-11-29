import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import { pgliteSql } from "./pglite";

describe("postgres.js over PGlite", () => {
  const pg = new PGlite();
  const sql = pgliteSql(pg, { max: 4 });
  afterAll(async () => {
    await sql.end();
    await pg.close();
  });

  it("runs parameterised queries, multi-statement simple queries and transactions", async () => {
    expect(await sql`select ${1}::int + 1 as n, ${"a"}::text as s, now() as at`).toMatchObject([{ n: 2, s: "a", at: expect.any(Date) }]);
    await sql`create table t (id int primary key, v numeric(12,6)); insert into t values (1, 0.1);`.simple();
    await sql.begin(async (tx) => {
      await tx`insert into t values (${2}, ${"0.2"})`;
    });
    await expect(
      sql.begin(async (tx) => {
        await tx`insert into t values (${3}, ${"0.3"})`;
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    expect(await sql`select id, v::text as v from t order by id`).toEqual([
      { id: 1, v: "0.100000" },
      { id: 2, v: "0.200000" },
    ]);
  });

  it("keeps one connection's transaction to itself while others queue", async () => {
    await sql`create table c (n int)`;
    const order: string[] = [];
    await Promise.all([
      sql.begin(async (tx) => {
        await tx`insert into c values (1)`;
        order.push("a1");
        await new Promise((r) => setTimeout(r, 30));
        await tx`insert into c values (2)`;
        order.push("a2");
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        const [{ n }] = await sql`select count(*)::int as n from c`;
        order.push(`b${n}`);
      })(),
    ]);
    expect(order).toEqual(["a1", "a2", "b2"]);
  });
});

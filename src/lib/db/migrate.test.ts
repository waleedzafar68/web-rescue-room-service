import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate";
import { pgliteSql } from "./pglite";

describe("migrations", () => {
  const pg = new PGlite();
  const db = pgliteSql(pg, { max: 4 });
  afterAll(async () => {
    await db.end();
    await pg.close();
  });

  it("apply once, and a second run (or two at once) applies nothing", async () => {
    expect(await migrate(db)).toEqual(["0001_accounts.sql", "0002_seed.sql", "0003_model_units.sql", "0004_free_description.sql", "0005_deep_audits.sql", "0006_deep_page_screenshots.sql"]);
    expect(await migrate(db)).toEqual([]);
    expect(await Promise.all([migrate(db), migrate(db)])).toEqual([[], []]);
    expect((await db`select name from schema_migrations order by name`).map((r) => r.name)).toEqual(["0001_accounts.sql", "0002_seed.sql", "0003_model_units.sql", "0004_free_description.sql", "0005_deep_audits.sql", "0006_deep_page_screenshots.sql"]);
  });

  it("seed Free as the one default group, with Opus off for it and on for Trusted", async () => {
    const groups = await db`select name, is_default from groups order by name`;
    expect(groups).toEqual([
      { name: "Free", is_default: true },
      { name: "Trusted", is_default: false },
    ]);
    await expect(db`insert into groups (name, is_default) values ('Second default', true)`).rejects.toThrow(/groups_one_default/);
    // 0004 dropped the stale Opus figure from Free's seeded description.
    expect((await db`select description from groups where name = 'Free'`)[0].description).toBe("Everyone who signs up. Claude Opus is off: one Opus run reserves more than the $1.00 day.");
    const opus = await db`
      select g.name, l.enabled from limits l join groups g on g.id = l.group_id where l.model_id = 'claude-opus-5-5' order by g.name`;
    expect(opus).toEqual([
      { name: "Free", enabled: false },
      { name: "Trusted", enabled: true },
    ]);
    const [global] = await db`
      select audits_per_user_day, usd_per_user_day::text, usd_per_user_month::text, usd_total_day::text
      from limits where scope = 'global' and model_id is null`;
    expect(global).toEqual({ audits_per_user_day: 5, usd_per_user_day: "1.000000", usd_per_user_month: "10.000000", usd_total_day: "10.000000" });
    expect(await db`select key, value from settings order by key`).toEqual([
      { key: "ai_enabled", value: true },
      { key: "compare_max_models", value: 4 },
      { key: "new_user_group_id", value: null },
    ]);
  });

  it("allow one limit row per (scope, group, model), nulls included", async () => {
    await expect(db`insert into limits (scope) values ('global')`).rejects.toThrow(/duplicate key/);
    await expect(db`insert into limits (scope, group_id) values ('global', (select id from groups where name = 'Free'))`).rejects.toThrow(/check/);
  });

  it("make the audit log append-only: update, delete and truncate are rejected", async () => {
    await db`insert into audit_log (actor_type, actor_id, action) values ('system', null, 'test.append')`;
    await expect(db`update audit_log set action = 'test.changed'`).rejects.toThrow(/append-only/);
    await expect(db`delete from audit_log`).rejects.toThrow(/append-only/);
    await expect(db`truncate audit_log`).rejects.toThrow(/append-only/);
    expect(await db`select action from audit_log`).toEqual([{ action: "test.append" }]);
  });
});

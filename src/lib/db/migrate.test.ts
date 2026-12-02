import { PGlite } from "@electric-sql/pglite";
import path from "node:path";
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
    expect(await migrate(db)).toEqual(["0001_accounts.sql", "0002_seed.sql", "0003_model_units.sql", "0004_free_description.sql", "0005_deep_audits.sql", "0006_deep_page_screenshots.sql", "0007_anonymous_tier.sql", "0008_audit_analytics.sql"]);
    expect(await migrate(db)).toEqual([]);
    expect(await Promise.all([migrate(db), migrate(db)])).toEqual([[], []]);
    expect((await db`select name from schema_migrations order by name`).map((r) => r.name)).toEqual(["0001_accounts.sql", "0002_seed.sql", "0003_model_units.sql", "0004_free_description.sql", "0005_deep_audits.sql", "0006_deep_page_screenshots.sql", "0007_anonymous_tier.sql", "0008_audit_analytics.sql"]);
  });

  it("seed Free as the one default group, with Opus off for it and on for Trusted", async () => {
    const groups = await db`select name, is_default from groups where not anonymous order by name`;
    expect(groups).toEqual([
      { name: "Free", is_default: true },
      { name: "Trusted", is_default: false },
    ]);
    await expect(db`insert into groups (name, is_default) values ('Second default', true)`).rejects.toThrow(/groups_one_default/);
    // 0004 dropped the stale Opus figure from Free's seeded description.
    expect((await db`select description from groups where name = 'Free'`)[0].description).toBe("Everyone who signs up. Claude Opus is off: one Opus run reserves more than the $1.00 day.");
    const opus = await db`
      select g.name, l.enabled from limits l join groups g on g.id = l.group_id where l.model_id = 'claude-opus-5-5' and not g.anonymous order by g.name`;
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

  it("seed the Anonymous group, its limits and its system user once, even when the file runs again", async () => {
    const state = async () => ({
      groups: await db`select name, description, is_default, anonymous from groups order by name`,
      limits: await db`
        select l.model_id, l.enabled, l.audits_per_user_day, l.usd_per_user_day::text, l.usd_per_user_month::text, l.usd_total_day::text
        from limits l join groups g on g.id = l.group_id where g.anonymous order by l.model_id nulls first`,
      users: await db`select u.id, u.status, g.name from users u join groups g on g.id = u.group_id`,
    });
    const first = await state();
    expect(first.groups).toContainEqual({ name: "Anonymous", description: "Visitors who are not signed in. DeepSeek V4.1 Flash only, normal audits only.", is_default: false, anonymous: true });
    expect(first.limits[0]).toEqual({ model_id: null, enabled: true, audits_per_user_day: 100, usd_per_user_day: "8.000000", usd_per_user_month: "100.000000", usd_total_day: null });
    // Every model but Flash is off; Flash inherits the group's Enabled.
    expect(first.limits.slice(1).map((r) => [r.model_id, r.enabled])).toEqual([
      ["claude-fable-5-2", false],
      ["claude-haiku-5-5", false],
      ["claude-opus-5-5", false],
      ["claude-sonnet-5-5", false],
      ["deepseek-v4-pro", false],
    ]);
    expect(first.users).toEqual([{ id: "anonymous", status: "active", name: "Anonymous" }]);
    await db.begin((tx) => tx.file(path.join(process.cwd(), "db", "migrations", "0007_anonymous_tier.sql")).simple());
    expect(await state()).toEqual(first);
    await expect(db`insert into groups (name, anonymous) values ('Second anonymous', true)`).rejects.toThrow(/groups_one_anonymous/);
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

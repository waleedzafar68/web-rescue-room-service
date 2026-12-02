-- Audits without an account (docs/ARCHITECTURE.md "Audits without an account"). Every signed-out
-- visitor's audit is recorded against one system user, 'anonymous', in a built-in Anonymous group,
-- so the ordinary limits and ledger cap them: that user's audits per day is the cap for all such
-- visitors together. The group runs DeepSeek V4.1 Flash only. Idempotent: a second run changes
-- nothing, and an existing group or user is never changed (a group already named Anonymous, or a user
-- already called 'anonymous', leaves the tier unseeded, which keeps it off).

alter table groups add column if not exists anonymous boolean not null default false;
create unique index if not exists groups_one_anonymous on groups (anonymous) where anonymous;

insert into groups (name, description, anonymous)
select 'Anonymous', 'Visitors who are not signed in. DeepSeek V4.1 Flash only, normal audits only.', true
where not exists (select 1 from groups where anonymous)
on conflict (name) do nothing;

-- 100 audits a day for every anonymous visitor together, $8.00 a day and $100.00 a month. $8.00 covers
-- 100 Flash audits even at their worst case ($0.0715 each), so the audit count is the cap that binds.
-- Their spend also counts toward the service's daily pool.
insert into limits (scope, group_id, model_id, enabled, audits_per_user_day, usd_per_user_day, usd_per_user_month, updated_by)
select 'group', id, null, true, 100, 8.00, 100.00, 'seed' from groups where anonymous
on conflict (scope, group_id, model_id) do nothing;

-- Every model but Flash off. Flash inherits the group's Enabled, so that one switch turns the tier off.
insert into limits (scope, group_id, model_id, enabled, updated_by)
select 'group', g.id, m, false, 'seed'
from groups g, unnest(array['deepseek-v4-pro', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']) as m
where g.anonymous
on conflict (scope, group_id, model_id) do nothing;

insert into users (id, group_id)
select 'anonymous', id from groups where anonymous
on conflict (id) do nothing;

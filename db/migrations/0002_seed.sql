-- Starting groups, limits and settings. Global defaults are the old environment defaults
-- (SERVICE_AUDITS_PER_USER_PER_DAY 5, SERVICE_USER_DAILY_USD 1.00, SERVICE_DAILY_USD 10.00), plus a
-- $10.00 month per user. Free leaves Claude Opus off: one Opus run reserves $1.62, more than its
-- $1.00 day. Trusted turns Opus on with higher per-user caps. Change them in the admin dashboard.

insert into groups (name, description, is_default) values
  ('Free', 'Everyone who signs up. Claude Opus is off: one Opus run reserves $1.62, more than the $1.00 day.', true),
  ('Trusted', 'People trusted with bigger runs: Claude Opus on, $5.00 a day and $50.00 a month each.', false);

insert into limits (scope, group_id, model_id, enabled, audits_per_user_day, usd_per_user_day, usd_per_user_month, usd_total_day, updated_by)
values ('global', null, null, true, 5, 1.00, 10.00, 10.00, 'seed');

insert into limits (scope, group_id, model_id, enabled, updated_by)
select 'group', id, 'claude-opus-5-5', false, 'seed' from groups where name = 'Free';

insert into limits (scope, group_id, model_id, audits_per_user_day, usd_per_user_day, usd_per_user_month, updated_by)
select 'group', id, null, 20, 5.00, 50.00, 'seed' from groups where name = 'Trusted';

insert into limits (scope, group_id, model_id, enabled, updated_by)
select 'group', id, 'claude-opus-5-5', true, 'seed' from groups where name = 'Trusted';

insert into settings (key, value, updated_by) values
  ('ai_enabled', 'true', 'seed'),
  ('compare_max_models', '4', 'seed'),
  ('new_user_group_id', 'null', 'seed'); -- null: the default group

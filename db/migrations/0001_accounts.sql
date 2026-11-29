-- Accounts, limits, the spend ledger, the audit log and the per-URL result cache.
-- Contract: docs/ARCHITECTURE.md, "Accounts, limits and audit log". Money is numeric(14,6), USD to
-- the micro-dollar; the app reads it back as text and does arithmetic on integer micro-dollars.

create table groups (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (length(name) between 1 and 60),
  description text not null default '' check (length(description) <= 500),
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
-- At most one default group. The seed creates it and the app never clears the flag or deletes that
-- group, so there is always exactly one.
create unique index groups_one_default on groups (is_default) where is_default;

create table users (
  id text primary key, -- Clerk user id (DEV_AUTH_USER under next dev and the tests)
  email text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  group_id uuid not null references groups (id),
  status text not null default 'active' check (status in ('active', 'suspended')),
  status_reason text check (length(status_reason) <= 500)
);
create index users_group on users (group_id);

-- One row per (scope, group, model); a null knob inherits (docs: "How a limit is resolved").
create table limits (
  scope text not null check (scope in ('global', 'group')),
  group_id uuid references groups (id) on delete cascade,
  model_id text, -- null: every model
  enabled boolean,
  audits_per_user_day integer check (audits_per_user_day >= 0),
  usd_per_user_day numeric(14, 6) check (usd_per_user_day >= 0),
  usd_per_user_month numeric(14, 6) check (usd_per_user_month >= 0),
  usd_total_day numeric(14, 6) check (usd_total_day >= 0),
  updated_at timestamptz not null default now(),
  updated_by text,
  check ((scope = 'global') = (group_id is null)),
  unique nulls not distinct (scope, group_id, model_id)
);

create table settings (
  key text primary key check (key in ('ai_enabled', 'compare_max_models', 'new_user_group_id')),
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by text
);

-- The spend ledger: one row per live-audit or comparison request, refused ones included.
create table runs (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references users (id),
  group_id uuid references groups (id) on delete set null, -- the user's group when the run started
  kind text not null check (kind in ('audit', 'compare')),
  url text not null,
  models text[] not null,
  mode text not null check (mode in ('live', 'code-only')),
  units integer not null check (units >= 0), -- audits it counts: 1 per audit, N per comparison of N models
  status text not null check (status in ('running', 'done', 'failed', 'refused')),
  reserved_usd numeric(14, 6) not null default 0,
  cost_usd numeric(14, 6), -- null until settled; spend counts coalesce(cost_usd, reserved_usd)
  calls integer not null default 0,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  error_code text -- refusal reason, the reason a live audit went code-only, or why it failed
);
create index runs_started on runs (started_at);
create index runs_user_started on runs (user_id, started_at);

create table run_model_costs (
  run_id uuid not null references runs (id) on delete cascade,
  model_id text not null,
  reserved_usd numeric(14, 6) not null,
  cost_usd numeric(14, 6),
  calls integer not null default 0,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  primary key (run_id, model_id)
);
create index run_model_costs_model on run_model_costs (model_id);

create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('admin', 'user', 'system')),
  actor_id text,
  action text not null,
  target_type text,
  target_id text,
  before jsonb,
  after jsonb,
  request_id text,
  ip_hash text
);
create index audit_log_target on audit_log (target_type, target_id);
create index audit_log_actor on audit_log (actor_id);
create index audit_log_action on audit_log (action);

create function audit_log_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only';
end
$$;
create trigger audit_log_no_update_or_delete before update or delete on audit_log
  for each row execute function audit_log_append_only();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function audit_log_append_only();

-- Finished runs replayed for the same URL and model profile until they expire.
create table result_cache (
  key text primary key, -- sha256 of the URL and the model profile
  run jsonb not null,
  bytes integer not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index result_cache_expires on result_cache (expires_at);

-- Deep audits: one crawl of a site, every page audited, one site report. Contract:
-- docs/ARCHITECTURE.md "Deep audits". A deep audit is one runs row (kind 'deep') holding the whole
-- job's reservation; its pages and report live in deep_audits and deep_audit_pages.

alter table runs drop constraint runs_kind_check;
alter table runs add constraint runs_kind_check check (kind in ('audit', 'compare', 'deep'));

-- Deep audits a user may start per UTC day. Read on a level's all-models row only; null inherits; 0 is off.
-- Trusted is found by the name 0002_seed.sql gave it; a renamed group gets nothing here (set it on its admin page).
alter table limits add column deep_audits_per_user_day integer check (deep_audits_per_user_day >= 0);
update limits set deep_audits_per_user_day = 0 where scope = 'global' and model_id is null;
insert into limits (scope, group_id, model_id, deep_audits_per_user_day, updated_by)
select 'group', id, null, 2, 'seed' from groups where name = 'Trusted'
on conflict (scope, group_id, model_id) do update set deep_audits_per_user_day = excluded.deep_audits_per_user_day;

create table deep_audits (
  id uuid primary key default gen_random_uuid(), -- unguessable: the report's address
  user_id text not null references users (id),
  run_id uuid references runs (id) on delete set null,
  url text not null, -- the normalised start address
  site text not null, -- host without "www."
  mode text not null check (mode in ('standard', 'full')),
  ai text not null check (ai in ('live', 'code-only')),
  rooms_model text, -- null for code checks only
  judge_model text,
  max_pages integer not null check (max_pages in (10, 25, 50, 100)),
  status text not null check (status in ('queued', 'crawling', 'auditing', 'summarising', 'done', 'failed', 'cancelled')),
  notice text,
  estimate_usd numeric(14, 6) not null,
  cost_usd numeric(14, 6), -- set when finalised
  pages_found integer not null default 0,
  pages_total integer not null default 0,
  pages_done integer not null default 0,
  pages_failed integer not null default 0,
  skipped jsonb not null default '[]', -- SkipSummary[]
  crawl_delay_ms integer not null default 1000,
  crawl_note text, -- a plain sentence for the coverage lines (an app shell with few links), else null
  bytes bigint not null default 0,
  report jsonb, -- SiteReport
  site_cost jsonb not null default '{}', -- SpendByModel of the site chair
  site_plan_started boolean not null default false,
  site_plan_lost boolean not null default false,
  error_code text,
  message text,
  cancel_requested boolean not null default false,
  lease_owner text,
  lease_until timestamptz,
  attempts integer not null default 0, -- every claim, for the log
  stalls integer not null default 0, -- claims in a row that found no page finished since the previous claim
  finished_at_claim integer not null default 0, -- pages done, failed or skipped when last claimed
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index deep_audits_user on deep_audits (user_id, created_at desc);
create index deep_audits_run on deep_audits (run_id);
create index deep_audits_queue on deep_audits (created_at) where status in ('queued', 'crawling', 'auditing', 'summarising');
-- One queued or running deep audit per user.
create unique index deep_audits_one_active on deep_audits (user_id) where status in ('queued', 'crawling', 'auditing', 'summarising');

create table deep_audit_pages (
  deep_audit_id uuid not null references deep_audits (id) on delete cascade,
  idx integer not null, -- crawl order, 0 is the start page
  url text not null,
  title text, -- untrusted page text, at most 200 characters
  depth integer not null,
  source text not null check (source in ('start', 'sitemap', 'link')),
  key_rank integer, -- null: not a key page; 0: the home page
  status text not null check (status in ('pending', 'running', 'done', 'failed', 'skipped')),
  ai text check (ai in ('live', 'code-only')),
  psi boolean not null default false,
  health integer,
  issues jsonb, -- IssueCounts
  scores jsonb, -- PageScores
  site_type text,
  findings jsonb, -- Finding[]: the chair's input on this page
  psi_findings jsonb not null default '[]', -- ids of those findings that rest on a fact from Google's lab test
  plan jsonb, -- ActionPlan
  events jsonb, -- StreamEvent[] after storedEvents()
  cost jsonb not null default '{}', -- SpendByModel, added over attempts
  attempts integer not null default 0,
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  primary key (deep_audit_id, idx),
  unique (deep_audit_id, url)
);

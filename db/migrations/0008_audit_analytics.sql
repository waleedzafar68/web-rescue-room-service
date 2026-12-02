-- Audit analytics (docs/ARCHITECTURE.md "Audit analytics"): one row per audit or comparison request
-- that named a real URL, whatever became of it (cached replays and refusals included), and a
-- permanent copy of each finished fresh run's redacted stream. No IP address is stored: a signed-out
-- visitor is only the keyed hash visitorKey gives (src/lib/anonymous.ts).

create table audit_requests (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null check (kind in ('audit', 'compare')),
  url text not null, -- the normalised URL
  host text not null, -- lower-case host name, for grouping
  user_id text not null, -- the signed-in user, or the anonymous system user; no foreign key, so a row never fails on it
  visitor text, -- a signed-out visitor's keyed hash (visitorKey); null when signed in
  models text[] not null,
  outcome text not null check (outcome in ('live', 'code-only', 'cached', 'visitor-limit', 'refused', 'failed')),
  run_id uuid references runs (id) on delete set null -- the request's runs row, when the ledger wrote one
);
create index audit_requests_at on audit_requests (at);
create index audit_requests_host_at on audit_requests (host, at); -- for per-host lookups by hand; topHosts reads by at
create index audit_requests_visitor_at on audit_requests (visitor, at) where visitor is not null; -- the per-visitor row cap (src/lib/analytics.ts)

create table run_results (
  run_id uuid primary key references runs (id) on delete cascade,
  events jsonb not null, -- StreamEvent[], redacted as streamed
  bytes integer not null,
  created_at timestamptz not null default now()
);

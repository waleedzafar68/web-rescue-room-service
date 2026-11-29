-- Audits per model: a comparison runs one pipeline per entry, and several entries can use the same
-- model, so each model's row counts the entries that use it (a per-model audits cap sums this).
alter table run_model_costs add column units integer not null default 1;

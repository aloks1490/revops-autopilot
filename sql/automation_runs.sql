-- Audit log for every Autopilot run. Run once in the Supabase SQL editor
-- (public schema; n8n's own tables live in the separate "n8n" schema).

-- Schema for n8n's own database tables (Render + Supabase setup).
create schema if not exists n8n;
create table if not exists automation_runs (
  id bigint generated always as identity primary key,
  workflow text not null,
  deal_id text,
  status text not null check (status in ('success', 'skipped', 'blocked', 'error')),
  detail jsonb,
  run_at timestamptz default now()
);

create index if not exists automation_runs_run_at_idx on automation_runs (run_at desc);
create index if not exists automation_runs_deal_idx on automation_runs (deal_id);

-- Handy for the Loom / stretch goal: daily flagged-deal trend from WF1.
create or replace view pipeline_health_daily as
select date_trunc('day', run_at at time zone 'Asia/Kolkata')::date as day,
       max((detail->>'deals_flagged')::int) as deals_flagged
from automation_runs
where workflow = 'wf1_pipeline_hygiene'
group by 1
order by 1;

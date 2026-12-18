-- Worked examples (Plans/worked-examples-plan.md): every example the Teacher shows with show_example, per item, with the
-- user's answers per step. Gives restore after a reload and the item's earlier examples (get_item, start_teaching).
-- Applied with `npm run migrate -- --apply`.
-- RLS on, no public policies: only the server (service-role key) can access the table.
create table public.worked_examples (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  teaching_run_id uuid references public.teaching_runs(id) on delete set null,
  created_at timestamptz not null default now(),
  content jsonb not null,                          -- show_example's args: {title, task, kind, columns?, steps}
  state jsonb not null default '[]'                -- per step {pause_answer?, verdict?, feedback?, skipped?, choice?, questions: [{q, a}]}
);
create index worked_examples_item on public.worked_examples (item_id, created_at desc);
create index worked_examples_run on public.worked_examples (teaching_run_id);

alter table public.worked_examples enable row level security;

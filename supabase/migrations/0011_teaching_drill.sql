-- Teaching flow (Plans/teaching-flow.md): a drill started from the Teacher's item-done box is linked to the teaching run.
alter table public.drill_runs
  add column teaching_run_id uuid references public.teaching_runs(id) on delete set null;
create index drill_runs_teaching_run on public.drill_runs (teaching_run_id);

-- Drill mode: light drill runs; drill links + difficulty on exercises/attempts/mastery/difficulties.
-- Apply by hand in the Supabase SQL editor (after 0009).
create table public.drill_runs (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  item_ids uuid[] not null,
  difficulty text not null check (difficulty in ('easy', 'medium', 'hard', 'exam')),  -- start level
  started_at timestamptz not null default now()
);
alter table public.drill_runs enable row level security;

alter table public.exercises
  add column drill_run_id uuid references public.drill_runs(id) on delete set null,
  add column difficulty text check (difficulty in ('easy', 'medium', 'hard', 'exam'));
alter table public.exercise_attempts
  add column drill_run_id uuid references public.drill_runs(id) on delete set null;

alter table public.quiz_attempts
  add column drill_run_id uuid references public.drill_runs(id) on delete cascade,
  add column difficulty text check (difficulty in ('easy', 'medium', 'hard', 'exam'));
alter table public.quiz_attempts drop constraint quiz_attempts_one_run;
alter table public.quiz_attempts
  add constraint quiz_attempts_one_run check (num_nonnulls(run_id, teaching_run_id, drill_run_id) = 1);
create index quiz_attempts_drill_run on public.quiz_attempts (drill_run_id);
create index exercise_attempts_drill_run on public.exercise_attempts (drill_run_id);

alter table public.item_mastery add column drill_run_id uuid references public.drill_runs(id) on delete set null;
alter table public.item_difficulties add column drill_run_id uuid references public.drill_runs(id) on delete set null;

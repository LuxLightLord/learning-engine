-- Step 5, the Grader (Plans/grader.md): grading runs (tenta check, mock exam, free grading) and graded problems,
-- grading-run links on mastery and difficulties. Applied with `npm run migrate -- --apply`.
-- RLS on, no public policies: only the server (service-role key) can access the tables.
create table public.grading_runs (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  kind text not null check (kind in ('tenta_check', 'mock', 'free')),
  teaching_run_id uuid references public.teaching_runs(id) on delete cascade,   -- tenta_check
  exam_id uuid references public.exams(id) on delete set null,                  -- mock
  problem_numbers int[],                                                       -- mock subset; null = whole exam
  duration_s int, elapsed_s int not null default 0, timer_started_at timestamptz, -- mock timer
  writing_ended_at timestamptz,                                                -- mock: "Avsluta skrivningen" (upload phase)
  status text not null default 'active' check (status in ('active', 'writing', 'submitted', 'finished')),
  score numeric, max_points numeric, grade_estimate text, summary text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index grading_runs_teaching on public.grading_runs (teaching_run_id);
create index grading_runs_exam on public.grading_runs (exam_id);

create table public.graded_problems (
  id uuid primary key default gen_random_uuid(),
  grading_run_id uuid not null references public.grading_runs(id) on delete cascade,
  exam_id uuid references public.exams(id) on delete set null,   -- real exam problem
  problem_number int,
  problem_text text not null,        -- exam text, generated problem, or the free problem as stated/transcribed
  solution text,                     -- generated key (tenta fallback); null for real problems (official solution in exam_problems)
  generated boolean not null default false,
  item_ids uuid[] not null default '{}',
  transcription text,                -- null = "Vet inte" / nothing handed in
  parts jsonb not null,              -- [{part, exam_problem_id?, max_points, points, comment}]
  points numeric not null, max_points numeric not null,
  feedback text,                     -- where it went wrong, what was missing
  unclear jsonb not null default '[]', -- ["läste som … ?"]
  graded_at timestamptz not null default now(),
  regraded_at timestamptz
);
create index graded_problems_run on public.graded_problems (grading_run_id);
create index graded_problems_exam on public.graded_problems (exam_id, problem_number);

alter table public.item_mastery add column grading_run_id uuid references public.grading_runs(id) on delete set null;
alter table public.item_difficulties add column grading_run_id uuid references public.grading_runs(id) on delete set null;
alter table public.grading_runs enable row level security;
alter table public.graded_problems enable row level security;

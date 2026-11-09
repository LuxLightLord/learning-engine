-- Step 4 (course graph + Teacher): reserved exams, teaching runs/notes, topic progress,
-- exercises + attempts, teaching-run links on quiz attempts / mastery / difficulties.
-- Apply by hand in the Supabase SQL editor (after 0003).
-- RLS on, no public policies: only the server (service-role key) can access the tables.

-- ---------- reserved exams (kept for final validation; hidden from the Quizzer/Teacher) ----------
alter table public.exams
  add column reserved boolean not null default false,
  add column reserved_by text check (reserved_by in ('extractor', 'user')),
  add column reserved_reason text;

-- ---------- teaching runs (one topic per run) ----------
create table public.teaching_runs (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  topic_id uuid not null references public.topics(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'finished')),
  plan jsonb not null default '[]',                -- [{item_id, status: pending|active|done|skipped}]
  outcome text check (outcome in ('done', 'stopped')),
  summary text,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
-- at most one active run per (subject, topic)
create unique index teaching_runs_one_active on public.teaching_runs (subject_id, topic_id) where status = 'active';

-- running notes + per-item summaries (the record if the chat closes abruptly)
create table public.teaching_notes (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.teaching_runs(id) on delete cascade,
  item_id uuid references public.items(id) on delete set null,
  kind text not null check (kind in ('note', 'item_summary')),
  text text not null,
  created_at timestamptz not null default now()
);
create index teaching_notes_run on public.teaching_notes (run_id);

-- ---------- topic progress (node done in the course graph) ----------
create table public.topic_progress (
  subject_id uuid not null references public.subjects(id) on delete cascade,
  topic_id uuid not null references public.topics(id) on delete cascade,
  done boolean not null default false,
  done_at timestamptz,
  run_id uuid references public.teaching_runs(id) on delete set null,
  primary key (subject_id, topic_id)
);

-- ---------- exercises (generated or real exam parts; stored for reuse) ----------
create table public.exercises (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  teaching_run_id uuid references public.teaching_runs(id) on delete set null,
  exam_problem_id uuid references public.exam_problems(id) on delete set null,
  problem text not null,
  hints jsonb not null default '[]',               -- [string]
  answer_spec jsonb not null,                      -- {type, ...} checked by the SymPy helper
  answer_display text not null,
  solution text not null,
  created_at timestamptz not null default now()
);
create index exercises_item on public.exercises (item_id);
create index exercises_exam_problem on public.exercises (exam_problem_id);

create table public.exercise_attempts (
  id uuid primary key default gen_random_uuid(),
  exercise_id uuid not null references public.exercises(id) on delete cascade,
  teaching_run_id uuid references public.teaching_runs(id) on delete set null,
  answer text,                                     -- null = "Vet inte"
  confidence int check (confidence between 0 and 100),
  hints_used int not null default 0,
  correct boolean,                                 -- null = "Vet inte" or not judged yet
  checked_by text check (checked_by in ('sympy', 'ai')),
  check_note text,
  asked_at timestamptz not null,
  answered_at timestamptz not null default now(),
  answer_ms int
);
create index exercise_attempts_exercise on public.exercise_attempts (exercise_id);
create index exercise_attempts_run on public.exercise_attempts (teaching_run_id);

-- ---------- quiz attempts: from a calibration run OR a teaching run ----------
alter table public.quiz_attempts alter column run_id drop not null;
alter table public.quiz_attempts
  add column teaching_run_id uuid references public.teaching_runs(id) on delete cascade;
alter table public.quiz_attempts
  add constraint quiz_attempts_one_run check (num_nonnulls(run_id, teaching_run_id) = 1);
create index quiz_attempts_teaching_run on public.quiz_attempts (teaching_run_id);

-- ---------- mastery + difficulties: which teaching run set them ----------
alter table public.item_mastery
  add column teaching_run_id uuid references public.teaching_runs(id) on delete set null;
alter table public.item_difficulties
  add column teaching_run_id uuid references public.teaching_runs(id) on delete set null;

-- ---------- RLS ----------
alter table public.teaching_runs enable row level security;
alter table public.teaching_notes enable row level security;
alter table public.topic_progress enable row level security;
alter table public.exercises enable row level security;
alter table public.exercise_attempts enable row level security;

-- Step 2 (Quizzer): calibration runs, quiz attempts, mastery per item × level, difficulties.
-- Apply by hand in the Supabase SQL editor (after 0002).
-- RLS on, no public policies: only the server (service-role key) can access the tables.

-- ---------- calibration runs ----------
create table public.calibration_runs (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  topic_id uuid not null references public.topics(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'finished')),
  summary text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
-- at most one active run per (subject, topic)
create unique index calibration_runs_one_active on public.calibration_runs (subject_id, topic_id) where status = 'active';

-- ---------- attempts (one row per answered or flagged card) ----------
create table public.quiz_attempts (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.calibration_runs(id) on delete cascade,
  item_id uuid not null references public.items(id) on delete cascade,
  level int not null check (level between 1 and 3),   -- 1 känner till, 2 förstår, 3 kan tillämpa
  question text not null,
  options jsonb not null,                               -- [string], 3–5
  correct_index int not null,
  explanation text,
  answer_index int,                                     -- null = "Vet inte" (or flagged without answer)
  confidence int check (confidence between 0 and 100),  -- null for "Vet inte"
  correct boolean,                                      -- null for "Vet inte"
  flagged boolean not null default false,
  flag_comment text,
  asked_at timestamptz not null,
  answered_at timestamptz not null default now(),
  answer_ms int
);
create index quiz_attempts_run on public.quiz_attempts (run_id);
create index quiz_attempts_item on public.quiz_attempts (item_id);

-- ---------- mastery: item × level (no row = untested) ----------
create table public.item_mastery (
  item_id uuid not null references public.items(id) on delete cascade,
  level int not null check (level between 1 and 3),
  reached boolean not null,
  basis text not null check (basis in ('tested', 'inferred')),
  note text,
  run_id uuid references public.calibration_runs(id) on delete set null,
  attempt_ids uuid[] not null default '{}',
  assessed_at timestamptz not null default now(),
  primary key (item_id, level)
);

-- ---------- difficulties (rendered into the item note's Svårigheter block) ----------
create table public.item_difficulties (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  text text not null,
  run_id uuid references public.calibration_runs(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index item_difficulties_item on public.item_difficulties (item_id);

-- ---------- RLS ----------
alter table public.calibration_runs enable row level security;
alter table public.quiz_attempts enable row level security;
alter table public.item_mastery enable row level security;
alter table public.item_difficulties enable row level security;

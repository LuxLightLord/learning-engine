-- Step 1 (Extractor): subjects, knowledge graph, documents, exams, jobs.
-- Apply by hand in the Supabase SQL editor (after 0001).
-- RLS on, no public policies: only the server (service-role key) can access the tables.

-- ---------- subjects (= courses) ----------
create table public.subjects (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,                       -- e.g. TMA976
  name text,
  canvas_course_ids int[] not null default '{}',
  exam_dates date[] not null default '{}',
  exam_info jsonb,                                 -- {format, total_points, grade_limits, aids, notes}
  learning_objectives text,
  required_proofs jsonb,                           -- [{text, refs}] as written by the course
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.weekly_reference (
  subject_id uuid not null references public.subjects(id) on delete cascade,
  week int not null,
  dates text,
  readings text,
  exercise_refs text,
  primary key (subject_id, week)
);

-- ---------- knowledge graph (global) ----------
create table public.topics (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  summary text,
  created_at timestamptz not null default now()
);
create unique index topics_name_ci on public.topics (lower(name));

create table public.items (
  id uuid primary key default gen_random_uuid(),
  topic_id uuid not null references public.topics(id),
  name text not null,
  kind text not null check (kind in ('definition', 'theorem', 'method')),
  summary text,
  aliases text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index items_name_ci on public.items (lower(name));
create index items_topic on public.items (topic_id);

create table public.item_prerequisites (
  item_id uuid not null references public.items(id) on delete cascade,
  prerequisite_id uuid not null references public.items(id) on delete cascade,
  primary key (item_id, prerequisite_id),
  check (item_id <> prerequisite_id)
);
create index item_prerequisites_prereq on public.item_prerequisites (prerequisite_id);

create table public.subject_items (
  subject_id uuid not null references public.subjects(id) on delete cascade,
  item_id uuid not null references public.items(id) on delete cascade,
  role text not null check (role in ('content', 'prerequisite')),
  proof_required boolean not null default false,
  primary key (subject_id, item_id)
);
create index subject_items_item on public.subject_items (item_id);

create table public.week_items (
  subject_id uuid not null references public.subjects(id) on delete cascade,
  week int not null,
  item_id uuid not null references public.items(id) on delete cascade,
  primary key (subject_id, week, item_id)
);

-- ---------- documents + sources ----------
create table public.documents (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  kind text not null check (kind in ('lecture_notes', 'book', 'exam', 'exam_solutions', 'course_page', 'photos', 'other')),
  title text not null,
  origin text not null check (origin in ('canvas', 'upload')),
  canvas_course_id int,
  canvas_file_id int,
  canvas_updated_at timestamptz,
  material_path text,                              -- vault-relative file (or folder for photo sets)
  page_count int,
  extracted_at timestamptz,
  created_at timestamptz not null default now()
);
create index documents_subject on public.documents (subject_id);
create index documents_canvas_file on public.documents (canvas_file_id);

-- ---------- imports + jobs ----------
create table public.imports (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  report text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  import_id uuid not null references public.imports(id) on delete cascade,
  kind text not null check (kind in ('document', 'graph')),
  document_id uuid references public.documents(id) on delete cascade,
  solutions_document_id uuid references public.documents(id) on delete set null,
  page_from int,
  page_to int,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'paused')),
  error text,
  report text,
  host text,
  attempts int not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index jobs_import on public.jobs (import_id);
create index jobs_status on public.jobs (status);

-- job_id: which job wrote the row, so re-running a (page-range) job replaces only its own rows.
create table public.item_sources (
  item_id uuid not null references public.items(id) on delete cascade,
  document_id uuid not null references public.documents(id) on delete cascade,
  location text not null default '',
  job_id uuid references public.jobs(id) on delete set null,
  primary key (item_id, document_id, location)
);
create index item_sources_document on public.item_sources (document_id);
create index item_sources_job on public.item_sources (job_id);

-- ---------- past exams ----------
create table public.exams (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.subjects(id) on delete cascade,
  document_id uuid not null unique references public.documents(id) on delete cascade,
  solutions_document_id uuid references public.documents(id) on delete set null,
  label text,
  date date,
  total_points numeric,
  language text,
  created_at timestamptz not null default now()
);

create table public.exam_problems (
  id uuid primary key default gen_random_uuid(),
  exam_id uuid not null references public.exams(id) on delete cascade,
  number int not null,
  part text,                                       -- null = no parts
  stem_sv text,                                    -- shared stem of the problem (same for all parts)
  text_sv text not null,
  text_original text,                              -- set when translated
  points numeric,
  answer_sv text,
  solution_sv text,
  solution_original text,
  page int,
  has_figure boolean not null default false,
  uncertain text,
  unique nulls not distinct (exam_id, number, part)
);

create table public.problem_items (
  problem_id uuid not null references public.exam_problems(id) on delete cascade,
  item_id uuid not null references public.items(id) on delete cascade,
  primary key (problem_id, item_id)
);
create index problem_items_item on public.problem_items (item_id);

-- frequency × points per subject and item ("Mest examinerat")
create view public.item_exam_weight with (security_invoker = true) as
select e.subject_id,
       pi.item_id,
       count(*)::int as parts,
       coalesce(sum(p.points), 0) as points
from public.problem_items pi
join public.exam_problems p on p.id = pi.problem_id
join public.exams e on e.id = p.exam_id
group by e.subject_id, pi.item_id;

-- ---------- RLS ----------
alter table public.subjects enable row level security;
alter table public.weekly_reference enable row level security;
alter table public.week_items enable row level security;
alter table public.topics enable row level security;
alter table public.items enable row level security;
alter table public.item_prerequisites enable row level security;
alter table public.subject_items enable row level security;
alter table public.documents enable row level security;
alter table public.item_sources enable row level security;
alter table public.exams enable row level security;
alter table public.exam_problems enable row level security;
alter table public.problem_items enable row level security;
alter table public.imports enable row level security;
alter table public.jobs enable row level security;

-- Step 6, Memorera (Plans/memorera.md): flashcards generated from the knowledge graph (CardMaker), FSRS state
-- per card and a full review log, card jobs in the existing job queue, and card links on the Grader's tables.
-- Applied with `npm run migrate -- --apply`.
-- RLS on, no public policies: only the server (service-role key) can access the tables.
create table public.cards (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  kind text not null check (kind in ('definition', 'statement', 'proof_steps', 'proof', 'formula', 'method')),
  prompt text not null,                 -- Markdown + LaTeX
  answer text not null,                 -- shown after Visa svar / the check
  reference text,                       -- the course's version (proofs: the course proof), "Referens" expander
  source text,                          -- e.g. "PB1 Kap 8.6 Sats 2"
  check_spec jsonb,                     -- {parts: [{label, answer_type, spec, expected}]} for SymPy; null = self-graded
  write boolean not null default false, -- write on paper; hand-in possible
  after_id uuid references public.cards(id) on delete set null,  -- ladder: introduced after this card is learned
  position int not null default 0,      -- order within the item
  points numeric not null check (points > 0),
  job_id uuid references public.jobs(id) on delete set null,
  fsrs jsonb,                           -- ts-fsrs Card; null = new
  introduced_at timestamptz,
  paused_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index cards_item on public.cards (item_id);

create table public.card_reviews (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.cards(id) on delete cascade,
  rating int not null check (rating between 1 and 4),
  fsrs_before jsonb,                    -- for the optimizer / undo
  reviewed_at timestamptz not null default now(),
  answer text,                          -- typed answer (SymPy cards)
  auto_result text check (auto_result in ('correct', 'incorrect', 'undecided', 'overridden')),
  graded_problem_id uuid references public.graded_problems(id) on delete set null
);
create index card_reviews_card on public.card_reviews (card_id, reviewed_at);
create index card_reviews_time on public.card_reviews (reviewed_at);

-- card jobs in the existing queue
alter table public.imports add column kind text not null default 'extract' check (kind in ('extract', 'cards'));
alter table public.jobs drop constraint jobs_kind_check;
alter table public.jobs add constraint jobs_kind_check check (kind in ('document', 'graph', 'cards'));
alter table public.jobs add column topic_id uuid references public.topics(id) on delete cascade;
alter table public.jobs add column card_scope jsonb;   -- {items: uuid[] | null, kinds: text[] | null}; null = all items without cards

-- Grader hand-ins of cards
alter table public.grading_runs drop constraint grading_runs_kind_check;
alter table public.grading_runs add constraint grading_runs_kind_check check (kind in ('tenta_check', 'mock', 'free', 'card'));
alter table public.graded_problems add column card_id uuid references public.cards(id) on delete set null;

alter table public.cards enable row level security;
alter table public.card_reviews enable row level security;

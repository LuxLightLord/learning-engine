-- Points per card (pause reminder) + app settings. Apply by hand in the Supabase SQL editor.
alter table public.exercises add column points numeric check (points > 0);
alter table public.quiz_attempts add column points numeric check (points > 0);

create table public.app_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
-- key 'pause': {"threshold": 10, "taken_at": "<ISO>" | null}

alter table public.app_settings enable row level security;

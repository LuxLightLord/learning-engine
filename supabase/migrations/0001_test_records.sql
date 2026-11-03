-- Foundation test table. Apply by hand in the Supabase SQL editor.
create table if not exists public.test_records (
  id uuid primary key default gen_random_uuid(),
  text text not null,
  machine text,
  created_at timestamptz default now()
);

-- RLS on, no public policies: only the server (service-role key) can access it.
alter table public.test_records enable row level security;

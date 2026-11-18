-- Memorera card groups (Plans/card-groups.md): named, global, hand-picked sets of cards that can be ticked in
-- the Memorera filter (OR'ed with the normal filter). Deleting a group never deletes cards; deleting a card
-- removes its memberships. jobs.card_scope may carry an optional group_id (no schema change needed).
-- Applied with `npm run migrate -- --apply`.
-- RLS on, no public policies: only the server (service-role key) can access the tables.
create table public.card_groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) > 0),
  created_at timestamptz not null default now()
);
create unique index card_groups_name on public.card_groups (lower(btrim(name)));

create table public.card_group_cards (
  group_id uuid not null references public.card_groups(id) on delete cascade,
  card_id uuid not null references public.cards(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (group_id, card_id)
);
create index card_group_cards_card on public.card_group_cards (card_id);

alter table public.card_groups enable row level security;
alter table public.card_group_cards enable row level security;

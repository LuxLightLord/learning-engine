-- Memorera scheduler switch (Plans/sm2-switch.md): every card keeps an SM-2 state (Lin_Alg's scheduler) next to
-- its FSRS state; both update on every review and the setting app_settings 'memorize'.scheduler picks the
-- active one. sm2 null = new. Existing cards get their SM-2 state by replaying card_reviews
-- (`npm run backfill-sm2 -- --apply`, once, after this migration).
-- Applied with `npm run migrate -- --apply`.
alter table public.cards add column sm2 jsonb;          -- SM-2 state; null = new
alter table public.card_reviews add column sm2_before jsonb;

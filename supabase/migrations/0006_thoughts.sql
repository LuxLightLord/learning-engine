-- Voice mode: the user's spoken/typed reasoning per card (null = none). Apply by hand in the Supabase SQL editor.
alter table public.quiz_attempts add column thoughts text;
alter table public.exercise_attempts add column thoughts text;

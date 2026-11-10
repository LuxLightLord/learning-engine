-- Hints (Ledtråd) removed from exercise cards. Apply by hand in the Supabase SQL editor, after the new Engine code runs.
alter table public.exercises drop column hints;
alter table public.exercise_attempts drop column hints_used;

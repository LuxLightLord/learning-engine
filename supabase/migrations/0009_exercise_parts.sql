-- Exercise cards with 1+ answer parts. Apply by hand in the Supabase SQL editor.
alter table public.exercises add column answer_parts jsonb;
update public.exercises
  set answer_parts = jsonb_build_array(jsonb_build_object('label', null, 'spec', answer_spec, 'display', answer_display));
alter table public.exercises alter column answer_parts set not null;
alter table public.exercises drop column answer_spec;
alter table public.exercises drop column answer_display;

alter table public.exercise_attempts add column parts jsonb;
update public.exercise_attempts
  set parts = jsonb_build_array(jsonb_build_object('answer', answer, 'correct', correct, 'checked_by', checked_by, 'note', check_note))
  where answer is not null;
-- parts is null for a whole-card "Vet inte".

alter table public.tasks alter column subject_id drop not null;

-- Task reminders carry the same optional subject as their source task.
alter table public.notifications alter column subject_id drop not null;

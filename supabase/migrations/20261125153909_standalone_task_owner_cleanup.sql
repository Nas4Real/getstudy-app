-- Tasks without a subject still belong to an account and must be deleted with it.
alter table public.tasks
  add constraint tasks_owner_fkey foreign key (owner_id)
    references auth.users (id) on delete cascade;

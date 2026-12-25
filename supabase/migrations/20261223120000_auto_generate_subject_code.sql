-- Auto-generate public.subjects.code on insert when omitted by the client.
create or replace function public.auto_generate_subject_code()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  base_letters text;
  prefix text;
  seq_num integer;
  candidate text;
begin
  if new.code is not null and char_length(btrim(new.code)) > 0 then
    new.code := upper(btrim(new.code));
    return new;
  end if;

  base_letters := regexp_replace(upper(coalesce(new.name, '')), '[^A-Z]', '', 'g');
  if char_length(base_letters) >= 3 then
    prefix := left(base_letters, 3);
  elsif char_length(base_letters) > 0 then
    prefix := rpad(base_letters, 3, 'X');
  else
    prefix := 'SUB';
  end if;

  select count(*)::integer + 101
    into seq_num
    from public.subjects s
   where s.owner_id = new.owner_id
     and s.code like (prefix || '-%');

  candidate := prefix || '-' || seq_num::text;
  if exists (
    select 1
      from public.subjects s
     where s.owner_id = new.owner_id
       and s.code = candidate
  ) then
    candidate := prefix || '-' || upper(left(replace(coalesce(new.id, pg_catalog.gen_random_uuid())::text, '-', ''), 4));
  end if;

  new.code := candidate;
  return new;
end;
$$;

drop trigger if exists trg_subjects_auto_code on public.subjects;
create trigger trg_subjects_auto_code
  before insert on public.subjects
  for each row
  execute function public.auto_generate_subject_code();

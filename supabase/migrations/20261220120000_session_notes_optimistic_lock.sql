-- Add optimistic concurrency control (notes_version) and an atomic owner-scoped
-- RPC for saving session notes so concurrent tabs cannot silently overwrite edits.

alter table public.calendar_events
  add column if not exists notes_version integer not null default 0,
  add constraint calendar_events_notes_version_nonneg check (notes_version >= 0);

-- Retire direct unversioned note updates from authenticated clients;
-- note mutations must go through public.save_session_notes().
revoke update (notes) on public.calendar_events from authenticated;

create or replace function public.save_session_notes(
  p_event_id uuid,
  p_notes text[],
  p_expected_version integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_owner uuid := (select auth.uid());
  v_current_notes text[];
  v_current_version integer;
begin
  if v_owner is null then
    raise exception using errcode = '42501', message = 'Authentication required';
  end if;

  if p_event_id is null or p_expected_version is null or p_expected_version < 0 then
    raise exception using errcode = '22023', message = 'Invalid session note save parameters';
  end if;

  if not public.calendar_notes_valid(p_notes) then
    raise exception using errcode = '23514', message = 'Invalid session notes payload';
  end if;

  select notes, notes_version
    into v_current_notes, v_current_version
  from public.calendar_events
  where id = p_event_id
    and owner_id = v_owner
  for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_current_version <> p_expected_version then
    return jsonb_build_object(
      'status', 'conflict',
      'notes', to_jsonb(v_current_notes),
      'notesVersion', v_current_version
    );
  end if;

  update public.calendar_events
     set notes = p_notes,
         notes_version = v_current_version + 1
   where id = p_event_id
     and owner_id = v_owner
     and notes_version = p_expected_version
  returning notes, notes_version
    into v_current_notes, v_current_version;

  return jsonb_build_object(
    'status', 'saved',
    'notes', to_jsonb(v_current_notes),
    'notesVersion', v_current_version
  );
end;
$$;

revoke all on function public.save_session_notes(uuid, text[], integer) from public, anon, authenticated;
grant execute on function public.save_session_notes(uuid, text[], integer) to authenticated;

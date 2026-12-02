create or replace function document_internal.require_upload_reservation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  student_id uuid := auth.uid();
  -- SECURITY DEFINER changes current_user. The role setting still identifies
  -- a caller using SET ROLE, including anonymous requests via Storage.
  caller_role text := coalesce(nullif(current_setting('role', true), 'none'), session_user::text);
begin
  -- The managed Storage role finalizes the object without access to public.documents.
  -- Lock the reservation until the object write commits, including for service writes.
  perform 1
  from public.documents d
  where d.storage_path = new.name
    and case when student_id is not null then d.owner_id = student_id
             else caller_role in ('supabase_storage_admin', 'service_role')
        end
  for key share;

  if not found then
    raise exception using errcode = '23503', message = 'Document upload reservation not found';
  end if;
  return new;
end;
$$;

revoke all on function document_internal.require_upload_reservation() from public, anon, authenticated;

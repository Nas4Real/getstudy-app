create table public.document_folders (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  parent_id uuid,
  name text not null,
  constraint document_folders_name_valid check (
    char_length(name) between 1 and 120 and name = btrim(name)
    and name not in ('.', '..') and name !~ '[[:cntrl:]]'
    and strpos(name, '/') = 0 and strpos(name, chr(92)) = 0
  ),
  unique (owner_id, id),
  unique nulls not distinct (owner_id, parent_id, name),
  constraint document_folders_parent_fkey foreign key (owner_id, parent_id)
    references public.document_folders (owner_id, id)
);

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete restrict,
  subject_id uuid,
  folder_id uuid,
  title text not null,
  file_name text not null,
  category text not null,
  storage_path text generated always as (owner_id::text || '/' || id::text) stored unique,
  created_at timestamptz not null default now(),
  constraint documents_title_valid check (char_length(btrim(title)) between 1 and 240),
  constraint documents_file_name_valid check (
    char_length(btrim(file_name)) between 1 and 240
    and file_name not in ('.', '..') and file_name !~ '[[:cntrl:]]'
    and strpos(file_name, '/') = 0 and strpos(file_name, chr(92)) = 0
  ),
  constraint documents_category_valid check (category in ('course_notes', 'problem_set', 'past_exam', 'summary')),
  constraint documents_subject_fkey foreign key (owner_id, subject_id)
    references public.subjects (owner_id, id) on delete set null (subject_id),
  constraint documents_folder_fkey foreign key (owner_id, folder_id)
    references public.document_folders (owner_id, id)
);

create index documents_folder_idx on public.documents (owner_id, folder_id, created_at desc, id);
create index documents_subject_idx on public.documents (owner_id, subject_id);

alter table public.document_folders enable row level security;
alter table public.documents enable row level security;
create policy document_folders_owner on public.document_folders for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy documents_owner on public.documents for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

revoke all on public.document_folders, public.documents from public, anon, authenticated;
grant select, delete on public.document_folders, public.documents to authenticated;
grant insert (parent_id, name), update (name) on public.document_folders to authenticated;
grant insert (subject_id, folder_id, title, file_name, category),
  update (subject_id, folder_id, title, category) on public.documents to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('study-documents', 'study-documents', false, 52428800, array[
  'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain', 'application/x-tex', 'text/x-tex', 'image/png', 'image/jpeg'
]);

create schema document_internal;
revoke all on schema document_internal from public;

create function document_internal.require_upload_reservation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- Storage can authorize and finalize an upload in separate transactions.
  -- Hold the reservation until the final object write commits.
  perform 1 from public.documents where storage_path = new.name for key share;
  if not found then
    raise exception using errcode = '23503', message = 'Document upload reservation not found';
  end if;
  return new;
end;
$$;

revoke all on function document_internal.require_upload_reservation() from public, anon, authenticated;
create trigger getstudy_require_upload_reservation
  before insert or update of bucket_id, name on storage.objects
  for each row when (new.bucket_id = 'study-documents')
  execute function document_internal.require_upload_reservation();

create policy study_documents_object_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'study-documents'
    and exists (
      select 1 from public.documents d where d.storage_path = name
        and d.owner_id = (select auth.uid())
    )
  );
create policy study_documents_object_select on storage.objects for select to authenticated
  using (
    bucket_id = 'study-documents'
    and split_part(name, '/', 1) = (select auth.uid())::text
  );
create policy study_documents_object_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'study-documents'
    and split_part(name, '/', 1) = (select auth.uid())::text
  );

create function document_internal.require_file_removed()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if exists (
    select 1 from storage.objects
    where bucket_id = 'study-documents' and name = old.storage_path
  ) then
    raise exception using errcode = '23514', message = 'Remove the document file from Storage first';
  end if;
  return old;
end;
$$;

revoke all on function document_internal.require_file_removed() from public, anon, authenticated;
create trigger documents_require_file_removed before delete on public.documents
  for each row execute function document_internal.require_file_removed();

create view public.library_documents with (security_invoker = true) as
  select d.*, (o.metadata ->> 'size')::bigint as size_bytes, o.metadata ->> 'mimetype' as mime_type
  from public.documents d
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path;

revoke all on public.library_documents from public, anon, authenticated;
grant select on public.library_documents to authenticated;

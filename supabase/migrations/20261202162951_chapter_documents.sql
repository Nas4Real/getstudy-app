alter table public.chapters
  add constraint chapters_owner_id_key unique (owner_id, id);

alter table public.documents
  add constraint documents_owner_id_key unique (owner_id, id);

create table public.chapter_documents (
  owner_id uuid not null default auth.uid(),
  chapter_id uuid not null,
  document_id uuid not null,
  primary key (owner_id, chapter_id, document_id),
  constraint chapter_documents_chapter_fkey foreign key (owner_id, chapter_id)
    references public.chapters (owner_id, id) on delete cascade,
  constraint chapter_documents_document_fkey foreign key (owner_id, document_id)
    references public.documents (owner_id, id) on delete cascade
);

create index chapter_documents_document_idx on public.chapter_documents (owner_id, document_id);

alter table public.chapter_documents enable row level security;
create policy chapter_documents_owner on public.chapter_documents for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

revoke all on public.chapter_documents from public, anon, authenticated;
grant select, delete on public.chapter_documents to authenticated;
grant insert (chapter_id, document_id) on public.chapter_documents to authenticated;

create view public.chapter_library_documents with (security_invoker = true) as
  select cd.chapter_id, cd.document_id, d.title, d.file_name, d.storage_path, d.mime_type, d.size_bytes
  from public.chapter_documents cd
  join public.library_documents d on d.owner_id = cd.owner_id and d.id = cd.document_id;

revoke all on public.chapter_library_documents from public, anon, authenticated;
grant select on public.chapter_library_documents to authenticated;

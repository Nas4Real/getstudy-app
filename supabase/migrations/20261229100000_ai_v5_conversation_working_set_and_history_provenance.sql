-- GetStudy AI Core v5.1 (PR 2A):
--   F04: Versioned Server-Owned Conversation Working Set with Per-Document Page Scopes,
--        Required Optimistic Concurrency Preconditions, and Atomic Invalidation Triggers.
--   F05: Authoritative Server-Owned Conversation Turn Provenance (Zero Raw Text Storage,
--        Service-Role-Only Recording, Atomic Revocation on Delete/Replace/Hide/Privacy-Epoch,
--        and Option-A General-Mode Course-History Exclusion).
--
-- Security & Privacy Invariants:
--   1. Both new tables live in `course_ai` with `ENABLE` + `FORCE ROW LEVEL SECURITY` and
--      zero direct privileges for `public`, `anon`, or `authenticated`.
--   2. Composite PK `(owner_id, conversation_id)` eliminates cross-tenant existence oracles.
--   3. All public wrappers are `SECURITY INVOKER` (`authenticated` for student read/upsert/verify,
--      `service_role` ONLY for `record_assistant_turn_provenance`), matching `course_ai.test.sql`.
--   4. Every working-set document version and SHA-256 is resolved server-side from live
--      `public.documents` + `storage.objects` + `document_internal.page_evidence` (never client-trusted).
--   5. Zero conversation text is persisted in Postgres — only SHA-256 content digests,
--      `input_manifest_sha256`, document versions, and `privacy_epoch`.
--   6. Cascade-deleted automatically via `owner_id REFERENCES auth.users(id) ON DELETE CASCADE`.

-- ============================================================================
-- 1. PER-DOCUMENT WORKING SET VALIDATOR (F04)
-- ============================================================================

create or replace function course_ai.validate_working_set_documents(
  p_scope_kind text,
  p_documents jsonb,
  p_active_chapter_id uuid
) returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_len integer;
  v_elem jsonb;
  v_doc_id text;
  v_ver text;
  v_sha text;
  v_pages jsonb;
  v_page_elem jsonb;
  v_page_int integer;
  v_prev_page integer;
  v_seen_docs text[] := '{}';
  v_key text;
begin
  if p_scope_kind is null or p_scope_kind not in ('none', 'document', 'chapter', 'multi_document') then
    return false;
  end if;

  if p_documents is null or jsonb_typeof(p_documents) <> 'array' then
    return false;
  end if;

  v_len := jsonb_array_length(p_documents);
  if v_len < 0 or v_len > 4 then
    return false;
  end if;

  if p_scope_kind = 'none' then
    return v_len = 0 and p_active_chapter_id is null;
  elsif p_scope_kind = 'document' then
    if v_len <> 1 or p_active_chapter_id is not null then
      return false;
    end if;
  elsif p_scope_kind = 'chapter' then
    if p_active_chapter_id is null then
      return false;
    end if;
  elsif p_scope_kind = 'multi_document' then
    if v_len < 2 or p_active_chapter_id is not null then
      return false;
    end if;
  end if;

  for v_elem in select * from jsonb_array_elements(p_documents) loop
    if jsonb_typeof(v_elem) <> 'object' then
      return false;
    end if;

    -- Closed key allowlist: { documentId, version, sha256, pages }
    for v_key in select jsonb_object_keys(v_elem) loop
      if v_key not in ('documentId', 'version', 'sha256', 'pages') then
        return false;
      end if;
    end loop;

    if jsonb_typeof(v_elem->'documentId') <> 'string'
       or jsonb_typeof(v_elem->'version') <> 'string'
       or jsonb_typeof(v_elem->'sha256') <> 'string' then
      return false;
    end if;

    v_doc_id := v_elem->>'documentId';
    if v_doc_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return false;
    end if;
    if v_doc_id = any(v_seen_docs) then
      return false;
    end if;
    v_seen_docs := array_append(v_seen_docs, v_doc_id);

    v_ver := v_elem->>'version';
    if length(v_ver) > 128 then
      return false;
    end if;

    v_sha := v_elem->>'sha256';
    if v_sha <> '' and v_sha !~ '^[0-9a-f]{64}$' then
      return false;
    end if;

    v_pages := v_elem->'pages';
    if v_pages is not null and jsonb_typeof(v_pages) <> 'null' then
      if jsonb_typeof(v_pages) <> 'array' then
        return false;
      end if;
      if jsonb_array_length(v_pages) not between 1 and 3 then
        return false;
      end if;
      v_prev_page := 0;
      for v_page_elem in select * from jsonb_array_elements(v_pages) loop
        if jsonb_typeof(v_page_elem) <> 'number' then
          return false;
        end if;
        if (v_page_elem::text) !~ '^[0-9]+$' then
          return false;
        end if;
        v_page_int := (v_page_elem::text)::integer;
        if v_page_int < 1 or v_page_int > 500 or v_page_int <= v_prev_page then
          return false;
        end if;
        v_prev_page := v_page_int;
      end loop;
    end if;
  end loop;

  return true;
end;
$$;

revoke all on function course_ai.validate_working_set_documents(text, jsonb, uuid)
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 2. TABLES: CONVERSATION WORKING SETS (F04) & TURN PROVENANCE (F05)
-- ============================================================================

create table course_ai.conversation_working_sets (
  owner_id            uuid not null references auth.users(id) on delete cascade,
  conversation_id     uuid not null,
  working_set_version bigint not null default 1 check (working_set_version >= 1),
  scope_kind          text not null check (scope_kind in ('none', 'document', 'chapter', 'multi_document')),
  active_chapter_id   uuid references public.chapters(id) on delete set null,
  documents           jsonb not null default '[]'::jsonb,
  active_document_ids uuid[] not null default '{}',
  privacy_epoch       bigint not null default 0 check (privacy_epoch >= 0),
  updated_at          timestamptz not null default clock_timestamp(),
  primary key (owner_id, conversation_id),
  constraint conversation_working_sets_docs_valid
    check (course_ai.validate_working_set_documents(scope_kind, documents, active_chapter_id))
);

create index course_ai_working_sets_doc_ids_gin
  on course_ai.conversation_working_sets using gin (active_document_ids);

create index course_ai_working_sets_chapter_idx
  on course_ai.conversation_working_sets (active_chapter_id)
  where active_chapter_id is not null;

create index course_ai_working_sets_owner_epoch_idx
  on course_ai.conversation_working_sets (owner_id, privacy_epoch);

alter table course_ai.conversation_working_sets enable row level security;
alter table course_ai.conversation_working_sets force row level security;

revoke all on table course_ai.conversation_working_sets
  from public, anon, authenticated;

create table course_ai.conversation_turn_provenance (
  turn_id               uuid primary key default gen_random_uuid(),
  owner_id              uuid not null references auth.users(id) on delete cascade,
  conversation_id       uuid not null,
  turn_seq              bigint not null check (turn_seq >= 1),
  role                  text not null check (role in ('user', 'assistant')),
  grounding_kind        text not null check (grounding_kind in ('course_grounded', 'general_no_evidence', 'local')),
  content_sha256        text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  input_manifest_sha256 text not null check (input_manifest_sha256 ~ '^[0-9a-f]{64}$'),
  source_documents      jsonb not null default '[]'::jsonb
    check (jsonb_typeof(source_documents) = 'array' and jsonb_array_length(source_documents) <= 8),
  source_document_ids   uuid[] not null default '{}',
  privacy_epoch         bigint not null default 0 check (privacy_epoch >= 0),
  revoked_at            timestamptz,
  created_at            timestamptz not null default clock_timestamp(),
  unique (owner_id, conversation_id, turn_seq)
);

create index course_ai_turn_prov_owner_conv_idx
  on course_ai.conversation_turn_provenance (owner_id, conversation_id, turn_seq desc);

create index course_ai_turn_prov_doc_ids_gin
  on course_ai.conversation_turn_provenance using gin (source_document_ids);

create index course_ai_turn_prov_owner_epoch_idx
  on course_ai.conversation_turn_provenance (owner_id, privacy_epoch)
  where revoked_at is null;

alter table course_ai.conversation_turn_provenance enable row level security;
alter table course_ai.conversation_turn_provenance force row level security;

revoke all on table course_ai.conversation_turn_provenance
  from public, anon, authenticated;

-- ============================================================================
-- 3. ATOMIC INVALIDATION TRIGGERS (DOC DELETE/REPLACE, CHAPTER DELETE, EPOCH)
-- ============================================================================

create or replace function course_ai.invalidate_conversation_state_for_document(
  p_owner_id uuid,
  p_document_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if p_owner_id is null or p_document_id is null then
    return;
  end if;

  update course_ai.conversation_working_sets
     set scope_kind = 'none',
         active_chapter_id = null,
         documents = '[]'::jsonb,
         active_document_ids = '{}',
         working_set_version = working_set_version + 1,
         updated_at = v_now
   where owner_id = p_owner_id
     and active_document_ids @> array[p_document_id];

  update course_ai.conversation_turn_provenance
     set revoked_at = v_now
   where owner_id = p_owner_id
     and revoked_at is null
     and source_document_ids @> array[p_document_id];
end;
$$;

revoke all on function course_ai.invalidate_conversation_state_for_document(uuid, uuid)
  from public, anon, authenticated, service_role;

create or replace function course_ai.trg_invalidate_conv_state_on_document_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    perform course_ai.invalidate_conversation_state_for_document(old.owner_id, old.id);
    return old;
  end if;

  if tg_op = 'UPDATE' and new.storage_path is distinct from old.storage_path then
    perform course_ai.invalidate_conversation_state_for_document(old.owner_id, old.id);
  end if;
  return new;
end;
$$;

revoke all on function course_ai.trg_invalidate_conv_state_on_document_change()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_documents_invalidate_ai_conversation_state on public.documents;
create trigger trg_documents_invalidate_ai_conversation_state
  after delete or update of storage_path on public.documents
  for each row execute function course_ai.trg_invalidate_conv_state_on_document_change();

create or replace function course_ai.trg_invalidate_conv_state_on_chapter_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update course_ai.conversation_working_sets
     set scope_kind = 'none',
         active_chapter_id = null,
         documents = '[]'::jsonb,
         active_document_ids = '{}',
         working_set_version = working_set_version + 1,
         updated_at = clock_timestamp()
   where owner_id = old.owner_id
     and active_chapter_id = old.id;
  return old;
end;
$$;

revoke all on function course_ai.trg_invalidate_conv_state_on_chapter_delete()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_chapters_invalidate_ai_working_set on public.chapters;
create trigger trg_chapters_invalidate_ai_working_set
  before delete on public.chapters
  for each row execute function course_ai.trg_invalidate_conv_state_on_chapter_delete();

create or replace function course_ai.trg_invalidate_conv_state_on_chapter_doc_unlink()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update course_ai.conversation_working_sets
     set scope_kind = 'none',
         active_chapter_id = null,
         documents = '[]'::jsonb,
         active_document_ids = '{}',
         working_set_version = working_set_version + 1,
         updated_at = clock_timestamp()
   where owner_id = old.owner_id
     and active_chapter_id = old.chapter_id
     and active_document_ids @> array[old.document_id];
  return old;
end;
$$;

revoke all on function course_ai.trg_invalidate_conv_state_on_chapter_doc_unlink()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_chapter_documents_invalidate_ai_working_set on public.chapter_documents;
create trigger trg_chapter_documents_invalidate_ai_working_set
  after delete on public.chapter_documents
  for each row execute function course_ai.trg_invalidate_conv_state_on_chapter_doc_unlink();

create or replace function course_ai.trg_invalidate_conv_state_on_storage_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_doc record;
begin
  if old.bucket_id <> 'study-documents' then
    return coalesce(new, old);
  end if;

  if tg_op = 'UPDATE'
     and new.id is not distinct from old.id
     and new.version is not distinct from old.version
     and new.bucket_id is not distinct from old.bucket_id
     and new.name is not distinct from old.name then
    return new;
  end if;

  for v_doc in
    select d.owner_id, d.id
      from public.documents d
     where d.storage_path = old.name
  loop
    perform course_ai.invalidate_conversation_state_for_document(v_doc.owner_id, v_doc.id);
  end loop;

  return coalesce(new, old);
end;
$$;

revoke all on function course_ai.trg_invalidate_conv_state_on_storage_change()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_storage_objects_invalidate_ai_conv_state on storage.objects;
create trigger trg_storage_objects_invalidate_ai_conv_state
  after delete or update of id, version, bucket_id, name on storage.objects
  for each row execute function course_ai.trg_invalidate_conv_state_on_storage_change();

create or replace function course_ai.trg_invalidate_conv_state_on_privacy_epoch()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if tg_op = 'UPDATE'
     and new.privacy_epoch is not distinct from old.privacy_epoch
     and new.memory_enabled is not distinct from old.memory_enabled then
    return new;
  end if;

  if tg_op = 'INSERT' or new.privacy_epoch is distinct from old.privacy_epoch then
    update course_ai.conversation_working_sets
       set scope_kind = 'none',
           active_chapter_id = null,
           documents = '[]'::jsonb,
           active_document_ids = '{}',
           privacy_epoch = new.privacy_epoch,
           working_set_version = working_set_version + 1,
           updated_at = v_now
     where owner_id = new.owner_id
       and privacy_epoch <> new.privacy_epoch
       and scope_kind <> 'none';

    update course_ai.conversation_turn_provenance
       set revoked_at = v_now
     where owner_id = new.owner_id
       and revoked_at is null
       and privacy_epoch <> new.privacy_epoch;
  end if;

  return new;
end;
$$;

revoke all on function course_ai.trg_invalidate_conv_state_on_privacy_epoch()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_owner_privacy_state_invalidate_ai_conv_state on course_ai.owner_privacy_state;
create trigger trg_owner_privacy_state_invalidate_ai_conv_state
  after insert or update of privacy_epoch, memory_enabled on course_ai.owner_privacy_state
  for each row execute function course_ai.trg_invalidate_conv_state_on_privacy_epoch();

-- ============================================================================
-- 4. WORKING SET READ & VERSION-CHECKED UPSERT RPCs (F04)
-- ============================================================================

create or replace function course_ai.get_valid_conversation_working_set(
  p_conversation_id uuid
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '2500ms'
set lock_timeout = '1500ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_live_epoch bigint;
  v_row course_ai.conversation_working_sets;
  v_elem jsonb;
  v_doc_id uuid;
  v_expected_ver text;
  v_expected_sha text;
  v_doc_ok boolean;
  v_chapter_ok boolean;
  v_invalidated boolean := false;
  v_enriched_docs jsonb := '[]'::jsonb;
  v_doc_title text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'session_revoked');
  end if;

  if p_conversation_id is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  v_live_epoch := course_ai.get_live_owner_privacy_epoch();

  select *
    into v_row
    from course_ai.conversation_working_sets
   where owner_id = v_uid
     and conversation_id = p_conversation_id
   for update;

  if not found then
    return jsonb_build_object(
      'ok', true,
      'exists', false,
      'conversationId', p_conversation_id,
      'workingSetVersion', 0,
      'scopeKind', 'none',
      'activeChapterId', null,
      'documents', '[]'::jsonb,
      'privacyEpoch', v_live_epoch,
      'invalidated', false
    );
  end if;

  if v_row.scope_kind = 'none' then
    return jsonb_build_object(
      'ok', true,
      'exists', true,
      'conversationId', p_conversation_id,
      'workingSetVersion', v_row.working_set_version,
      'scopeKind', 'none',
      'activeChapterId', null,
      'documents', '[]'::jsonb,
      'privacyEpoch', v_live_epoch,
      'invalidated', false
    );
  end if;

  -- Defense-in-depth live revalidation of privacy epoch, chapter, and every document version/visibility/sha256.
  if v_row.privacy_epoch is distinct from v_live_epoch then
    v_invalidated := true;
  end if;

  if not v_invalidated and v_row.active_chapter_id is not null then
    select exists (
      select 1
        from public.chapters c
       where c.id = v_row.active_chapter_id
         and c.owner_id = v_uid
    ) into v_chapter_ok;
    if not coalesce(v_chapter_ok, false) then
      v_invalidated := true;
    end if;
  end if;

  if not v_invalidated then
    for v_elem in select * from jsonb_array_elements(v_row.documents) loop
      v_doc_id := (v_elem->>'documentId')::uuid;
      v_expected_ver := nullif(btrim(coalesce(v_elem->>'version', '')), '');
      v_expected_sha := nullif(btrim(coalesce(v_elem->>'sha256', '')), '');
      v_doc_title := null;

      if v_expected_sha is not null then
        select d.title
          into v_doc_title
          from public.documents d
          join storage.objects o
            on o.bucket_id = 'study-documents'
           and o.name = d.storage_path
          join document_internal.page_evidence e
            on e.document_id = d.id
           and e.owner_id = v_uid
           and e.storage_object_id = o.id
           and e.storage_version is not distinct from o.version
         where d.id = v_doc_id
           and d.owner_id = v_uid
           and course_ai.workspace_visible(d.storage_path)
           and (v_expected_ver is null or o.version is not distinct from v_expected_ver)
           and e.source_sha256 = v_expected_sha
           and (
             v_row.active_chapter_id is null
             or exists (
               select 1
                 from public.chapter_documents cd
                where cd.owner_id = v_uid
                  and cd.chapter_id = v_row.active_chapter_id
                  and cd.document_id = d.id
             )
           )
         limit 1;
      else
        select d.title
          into v_doc_title
          from public.documents d
          join storage.objects o
            on o.bucket_id = 'study-documents'
           and o.name = d.storage_path
         where d.id = v_doc_id
           and d.owner_id = v_uid
           and course_ai.workspace_visible(d.storage_path)
           and (v_expected_ver is null or o.version is not distinct from v_expected_ver)
           and (
             v_row.active_chapter_id is null
             or exists (
               select 1
                 from public.chapter_documents cd
                where cd.owner_id = v_uid
                  and cd.chapter_id = v_row.active_chapter_id
                  and cd.document_id = d.id
             )
           )
         limit 1;
      end if;

      v_doc_ok := found;
      if not v_doc_ok then
        v_invalidated := true;
        exit;
      end if;

      v_enriched_docs := v_enriched_docs || jsonb_build_array(
        jsonb_build_object(
          'documentId', v_doc_id,
          'title', v_doc_title,
          'version', coalesce(v_expected_ver, ''),
          'sha256', coalesce(v_expected_sha, ''),
          'pages', coalesce(v_elem->'pages', 'null'::jsonb)
        )
      );
    end loop;
  end if;

  if v_invalidated then
    update course_ai.conversation_working_sets
       set scope_kind = 'none',
           active_chapter_id = null,
           documents = '[]'::jsonb,
           active_document_ids = '{}',
           privacy_epoch = v_live_epoch,
           working_set_version = working_set_version + 1,
           updated_at = clock_timestamp()
     where owner_id = v_uid
       and conversation_id = p_conversation_id
     returning * into v_row;

    return jsonb_build_object(
      'ok', true,
      'exists', true,
      'conversationId', p_conversation_id,
      'workingSetVersion', v_row.working_set_version,
      'scopeKind', 'none',
      'activeChapterId', null,
      'documents', '[]'::jsonb,
      'privacyEpoch', v_live_epoch,
      'invalidated', true
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'exists', true,
    'conversationId', p_conversation_id,
    'workingSetVersion', v_row.working_set_version,
    'scopeKind', v_row.scope_kind,
    'activeChapterId', v_row.active_chapter_id,
    'documents', v_enriched_docs,
    'privacyEpoch', v_row.privacy_epoch,
    'invalidated', false
  );
end;
$$;

revoke all on function course_ai.get_valid_conversation_working_set(uuid)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.get_valid_conversation_working_set(uuid)
  to authenticated;

create or replace function public.get_assistant_conversation_working_set(
  p_conversation_id uuid
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select course_ai.get_valid_conversation_working_set(p_conversation_id);
$$;

revoke all on function public.get_assistant_conversation_working_set(uuid)
  from public, anon, service_role;
grant execute on function public.get_assistant_conversation_working_set(uuid)
  to authenticated;

create or replace function course_ai.upsert_conversation_working_set(
  p_conversation_id uuid,
  p_scope_kind text,
  p_documents jsonb default '[]'::jsonb,
  p_active_chapter_id uuid default null,
  p_expected_version bigint default null
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '2500ms'
set lock_timeout = '1500ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_live_epoch bigint;
  v_existing course_ai.conversation_working_sets;
  v_has_existing boolean := false;
  v_elem jsonb;
  v_doc_id uuid;
  v_pages_raw jsonb;
  v_clean_pages jsonb;
  v_pages_arr integer[];
  v_live_ver text;
  v_live_sha text;
  v_doc_title text;
  v_canonical_docs jsonb := '[]'::jsonb;
  v_enriched_docs jsonb := '[]'::jsonb;
  v_doc_ids uuid[] := '{}';
  v_seen_ids uuid[] := '{}';
  v_next_version bigint;
  v_chapter_ok boolean;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'session_revoked');
  end if;

  if p_conversation_id is null
     or p_scope_kind is null
     or p_scope_kind not in ('none', 'document', 'chapter', 'multi_document')
     or p_documents is null
     or jsonb_typeof(p_documents) <> 'array'
     or jsonb_array_length(p_documents) > 4 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  -- Enforce DB emergency kill switches for non-detach mutations (detaching to 'none' remains allowed).
  if p_scope_kind <> 'none' then
    v_block := course_ai.is_ai_action_blocked(v_uid);
    if v_block is not null then
      return jsonb_build_object('ok', false, 'error', v_block);
    end if;
  end if;

  if p_expected_version is not null and p_expected_version < 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  -- Lock existing row (if any) and enforce REQUIRED optimistic concurrency precondition (F04).
  select *
    into v_existing
    from course_ai.conversation_working_sets
   where owner_id = v_uid
     and conversation_id = p_conversation_id
   for update;
  v_has_existing := found;

  if v_has_existing then
    if p_expected_version is null or p_expected_version <> v_existing.working_set_version then
      return jsonb_build_object(
        'ok', false,
        'error', 'version_conflict',
        'currentVersion', v_existing.working_set_version
      );
    end if;
    v_next_version := v_existing.working_set_version + 1;
  else
    if p_expected_version is not null and p_expected_version <> 0 then
      return jsonb_build_object(
        'ok', false,
        'error', 'version_conflict',
        'currentVersion', 0
      );
    end if;
    v_next_version := 1;
  end if;

  v_live_epoch := course_ai.get_live_owner_privacy_epoch();

  if p_scope_kind = 'chapter' then
    if p_active_chapter_id is null then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    select exists (
      select 1
        from public.chapters c
       where c.id = p_active_chapter_id
         and c.owner_id = v_uid
    ) into v_chapter_ok;
    if not coalesce(v_chapter_ok, false) then
      return jsonb_build_object('ok', false, 'error', 'unauthorized_scope');
    end if;
  elsif p_active_chapter_id is not null then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_scope_kind = 'none' then
    if jsonb_array_length(p_documents) <> 0 then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
  elsif p_scope_kind = 'document' and jsonb_array_length(p_documents) <> 1 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  elsif p_scope_kind = 'multi_document' and jsonb_array_length(p_documents) < 2 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  -- Resolve canonical live version, visibility, and sha256 directly from DB (never client-supplied).
  for v_elem in select * from jsonb_array_elements(p_documents) loop
    if jsonb_typeof(v_elem) <> 'object' or jsonb_typeof(v_elem->'documentId') <> 'string' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    if (v_elem->>'documentId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    v_doc_id := (v_elem->>'documentId')::uuid;
    if v_doc_id = any(v_seen_ids) then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    v_seen_ids := array_append(v_seen_ids, v_doc_id);

    -- Validate optional per-document pages (null OR 1..3 ints in 1..500, deduplicated + sorted).
    v_pages_raw := v_elem->'pages';
    if v_pages_raw is null or jsonb_typeof(v_pages_raw) = 'null' then
      v_clean_pages := 'null'::jsonb;
    elsif jsonb_typeof(v_pages_raw) = 'array' then
      if jsonb_array_length(v_pages_raw) not between 1 and 3 then
        return jsonb_build_object('ok', false, 'error', 'invalid_request');
      end if;
      if exists (
        select 1
          from jsonb_array_elements(v_pages_raw) pe
         where jsonb_typeof(pe) <> 'number'
            or (pe::text) !~ '^[0-9]+$'
            or (pe::text)::integer not between 1 and 500
      ) then
        return jsonb_build_object('ok', false, 'error', 'invalid_request');
      end if;
      select array_agg(distinct (pe::text)::integer order by (pe::text)::integer)
        into v_pages_arr
        from jsonb_array_elements(v_pages_raw) pe;
      if v_pages_arr is null or cardinality(v_pages_arr) not between 1 and 3 then
        return jsonb_build_object('ok', false, 'error', 'invalid_request');
      end if;
      v_clean_pages := to_jsonb(v_pages_arr);
    else
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;

    select d.title,
           coalesce(o.version, ''),
           coalesce((
             select e.source_sha256
               from document_internal.page_evidence e
              where e.document_id = d.id
                and e.owner_id = v_uid
                and e.storage_object_id = o.id
                and e.storage_version is not distinct from o.version
              limit 1
           ), '')
      into v_doc_title, v_live_ver, v_live_sha
      from public.documents d
      join storage.objects o
        on o.bucket_id = 'study-documents'
       and o.name = d.storage_path
     where d.id = v_doc_id
       and d.owner_id = v_uid
       and course_ai.workspace_visible(d.storage_path)
       and (
         p_active_chapter_id is null
         or exists (
           select 1
             from public.chapter_documents cd
            where cd.owner_id = v_uid
              and cd.chapter_id = p_active_chapter_id
              and cd.document_id = d.id
         )
       )
     limit 1;

    if not found then
      return jsonb_build_object('ok', false, 'error', 'unauthorized_scope');
    end if;

    v_doc_ids := array_append(v_doc_ids, v_doc_id);
    v_canonical_docs := v_canonical_docs || jsonb_build_array(
      jsonb_build_object(
        'documentId', v_doc_id,
        'version', v_live_ver,
        'sha256', v_live_sha,
        'pages', v_clean_pages
      )
    );
    v_enriched_docs := v_enriched_docs || jsonb_build_array(
      jsonb_build_object(
        'documentId', v_doc_id,
        'title', v_doc_title,
        'version', v_live_ver,
        'sha256', v_live_sha,
        'pages', v_clean_pages
      )
    );
  end loop;

  if not course_ai.validate_working_set_documents(p_scope_kind, v_canonical_docs, p_active_chapter_id) then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if v_has_existing then
    update course_ai.conversation_working_sets
       set scope_kind = p_scope_kind,
           active_chapter_id = p_active_chapter_id,
           documents = v_canonical_docs,
           active_document_ids = v_doc_ids,
           privacy_epoch = v_live_epoch,
           working_set_version = v_next_version,
           updated_at = clock_timestamp()
     where owner_id = v_uid
       and conversation_id = p_conversation_id;
  else
    insert into course_ai.conversation_working_sets (
      owner_id,
      conversation_id,
      working_set_version,
      scope_kind,
      active_chapter_id,
      documents,
      active_document_ids,
      privacy_epoch,
      updated_at
    ) values (
      v_uid,
      p_conversation_id,
      v_next_version,
      p_scope_kind,
      p_active_chapter_id,
      v_canonical_docs,
      v_doc_ids,
      v_live_epoch,
      clock_timestamp()
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'conversationId', p_conversation_id,
    'workingSetVersion', v_next_version,
    'scopeKind', p_scope_kind,
    'activeChapterId', p_active_chapter_id,
    'documents', v_enriched_docs,
    'privacyEpoch', v_live_epoch
  );
end;
$$;

revoke all on function course_ai.upsert_conversation_working_set(uuid, text, jsonb, uuid, bigint)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.upsert_conversation_working_set(uuid, text, jsonb, uuid, bigint)
  to authenticated;

create or replace function public.upsert_assistant_conversation_working_set(
  p_conversation_id uuid,
  p_scope_kind text,
  p_documents jsonb default '[]'::jsonb,
  p_active_chapter_id uuid default null,
  p_expected_version bigint default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select course_ai.upsert_conversation_working_set(
    p_conversation_id,
    p_scope_kind,
    p_documents,
    p_active_chapter_id,
    p_expected_version
  );
$$;

revoke all on function public.upsert_assistant_conversation_working_set(uuid, text, jsonb, uuid, bigint)
  from public, anon, service_role;
grant execute on function public.upsert_assistant_conversation_working_set(uuid, text, jsonb, uuid, bigint)
  to authenticated;

-- ============================================================================
-- 5. AUTHORITATIVE SERVER TURN PROVENANCE RECORD & HISTORY VERIFY RPCs (F05)
-- ============================================================================

-- Service-role ONLY: untrusted clients can NEVER forge turn provenance or relabel course turns as general!
create or replace function course_ai.record_conversation_turn_provenance(
  p_owner_id uuid,
  p_conversation_id uuid,
  p_role text,
  p_grounding_kind text,
  p_content_sha256 text,
  p_input_manifest_sha256 text,
  p_source_documents jsonb default '[]'::jsonb,
  p_privacy_epoch bigint default 0
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '2500ms'
set lock_timeout = '1500ms'
as $$
declare
  v_elem jsonb;
  v_doc_id uuid;
  v_ver text;
  v_sha text;
  v_clean_docs jsonb := '[]'::jsonb;
  v_doc_ids uuid[] := '{}';
  v_seen uuid[] := '{}';
  v_next_seq bigint;
  v_turn_id uuid;
begin
  if p_owner_id is null
     or p_conversation_id is null
     or p_role not in ('user', 'assistant')
     or p_grounding_kind not in ('course_grounded', 'general_no_evidence', 'local')
     or p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$'
     or p_input_manifest_sha256 is null or p_input_manifest_sha256 !~ '^[0-9a-f]{64}$'
     or p_source_documents is null or jsonb_typeof(p_source_documents) <> 'array'
     or jsonb_array_length(p_source_documents) > 8
     or p_privacy_epoch is null or p_privacy_epoch < 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_grounding_kind = 'general_no_evidence' and jsonb_array_length(p_source_documents) > 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  for v_elem in select * from jsonb_array_elements(p_source_documents) loop
    if jsonb_typeof(v_elem) <> 'object' or jsonb_typeof(v_elem->'documentId') <> 'string' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    if (v_elem->>'documentId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    v_doc_id := (v_elem->>'documentId')::uuid;
    if v_doc_id = any(v_seen) then
      continue;
    end if;
    v_seen := array_append(v_seen, v_doc_id);
    v_ver := left(coalesce(v_elem->>'version', ''), 128);
    v_sha := coalesce(v_elem->>'sha256', '');
    if v_sha <> '' and v_sha !~ '^[0-9a-f]{64}$' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    v_doc_ids := array_append(v_doc_ids, v_doc_id);
    v_clean_docs := v_clean_docs || jsonb_build_array(
      jsonb_build_object('documentId', v_doc_id, 'version', v_ver, 'sha256', v_sha)
    );
  end loop;

  -- Serialize turn_seq assignment per (owner_id, conversation_id) via transaction-scoped advisory lock.
  perform pg_advisory_xact_lock(
    hashtext('course_ai.turn_prov'),
    hashtext(p_owner_id::text || ':' || p_conversation_id::text)
  );

  select coalesce(max(turn_seq), 0) + 1
    into v_next_seq
    from course_ai.conversation_turn_provenance
   where owner_id = p_owner_id
     and conversation_id = p_conversation_id;

  insert into course_ai.conversation_turn_provenance (
    owner_id,
    conversation_id,
    turn_seq,
    role,
    grounding_kind,
    content_sha256,
    input_manifest_sha256,
    source_documents,
    source_document_ids,
    privacy_epoch
  ) values (
    p_owner_id,
    p_conversation_id,
    v_next_seq,
    p_role,
    p_grounding_kind,
    p_content_sha256,
    p_input_manifest_sha256,
    v_clean_docs,
    v_doc_ids,
    p_privacy_epoch
  )
  returning turn_id into v_turn_id;

  -- Retain a bounded window of recent provenance rows per conversation (keep latest 64).
  delete from course_ai.conversation_turn_provenance
   where owner_id = p_owner_id
     and conversation_id = p_conversation_id
     and turn_seq <= v_next_seq - 64;

  return jsonb_build_object(
    'ok', true,
    'turnId', v_turn_id,
    'turnSeq', v_next_seq
  );
end;
$$;

revoke all on function course_ai.record_conversation_turn_provenance(uuid, uuid, text, text, text, text, jsonb, bigint)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.record_conversation_turn_provenance(uuid, uuid, text, text, text, text, jsonb, bigint)
  to service_role;

create or replace function public.record_assistant_turn_provenance(
  p_owner_id uuid,
  p_conversation_id uuid,
  p_role text,
  p_grounding_kind text,
  p_content_sha256 text,
  p_input_manifest_sha256 text,
  p_source_documents jsonb default '[]'::jsonb,
  p_privacy_epoch bigint default 0
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select course_ai.record_conversation_turn_provenance(
    p_owner_id,
    p_conversation_id,
    p_role,
    p_grounding_kind,
    p_content_sha256,
    p_input_manifest_sha256,
    p_source_documents,
    p_privacy_epoch
  );
$$;

revoke all on function public.record_assistant_turn_provenance(uuid, uuid, text, text, text, text, jsonb, bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.record_assistant_turn_provenance(uuid, uuid, text, text, text, text, jsonb, bigint)
  to service_role;

-- Authenticated read-only verification of candidate client history turns against authoritative server provenance (F05).
-- Enforces:
--   - Option A in `general_no_evidence`: if the conversation has EVER had any `course_grounded` turn
--     (or revoked turn), exclude ALL course-derived turns and exclude unverified client history.
--   - Every assistant turn MUST match an unrevoked server provenance row at live `privacy_epoch`
--     with live-valid `public.documents` + `storage.objects.version` + `workspace_visible` + `source_sha256`.
--   - Forged, tampered, unknown, or revoked assistant turns are STRICTLY excluded (fail-closed).
create or replace function course_ai.verify_conversation_history_provenance(
  p_conversation_id uuid,
  p_turns jsonb,
  p_target_grounding_mode text
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '2500ms'
set lock_timeout = '1500ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_live_epoch bigint;
  v_conv_has_course boolean := false;
  v_conv_has_revoked boolean := false;
  v_idx integer := 0;
  v_turn jsonb;
  v_role text;
  v_hash text;
  v_prov course_ai.conversation_turn_provenance;
  v_doc_elem jsonb;
  v_doc_id uuid;
  v_exp_ver text;
  v_exp_sha text;
  v_doc_valid boolean;
  v_all_docs_valid boolean;
  v_allowed_indices jsonb := '[]'::jsonb;
  v_excluded_count integer := 0;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'session_revoked');
  end if;

  if p_conversation_id is null
     or p_turns is null
     or jsonb_typeof(p_turns) <> 'array'
     or jsonb_array_length(p_turns) > 8
     or p_target_grounding_mode not in ('course_grounded', 'general_no_evidence') then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  v_live_epoch := course_ai.get_live_owner_privacy_epoch();

  select exists (
           select 1
             from course_ai.conversation_turn_provenance p
            where p.owner_id = v_uid
              and p.conversation_id = p_conversation_id
              and (p.grounding_kind = 'course_grounded' or cardinality(p.source_document_ids) > 0)
         ),
         exists (
           select 1
             from course_ai.conversation_turn_provenance p
            where p.owner_id = v_uid
              and p.conversation_id = p_conversation_id
              and p.revoked_at is not null
         )
    into v_conv_has_course, v_conv_has_revoked;

  for v_turn in select * from jsonb_array_elements(p_turns) loop
    v_role := v_turn->>'role';
    v_hash := v_turn->>'contentSha256';

    if v_role not in ('user', 'assistant') or v_hash is null or v_hash !~ '^[0-9a-f]{64}$' then
      v_excluded_count := v_excluded_count + 1;
      v_idx := v_idx + 1;
      continue;
    end if;

    -- Option A (F05): Under general_no_evidence, NEVER replay any turn from a conversation that
    -- has ever had course-grounded provenance or revoked turns.
    if p_target_grounding_mode = 'general_no_evidence' and (v_conv_has_course or v_conv_has_revoked) then
      v_excluded_count := v_excluded_count + 1;
      v_idx := v_idx + 1;
      continue;
    end if;

    -- Match the latest unrevoked server provenance row for this (owner, conversation, role, hash, live_epoch).
    select *
      into v_prov
      from course_ai.conversation_turn_provenance p
     where p.owner_id = v_uid
       and p.conversation_id = p_conversation_id
       and p.role = v_role
       and p.content_sha256 = v_hash
       and p.revoked_at is null
       and p.privacy_epoch = v_live_epoch
     order by p.turn_seq desc
     limit 1;

    if not found then
      -- Fail closed: unverified assistant turns NEVER pass; under general_no_evidence unverified
      -- turns also fail closed unless matched by server provenance (or zero prior course turns for user).
      if v_role = 'user' and p_target_grounding_mode = 'course_grounded' and not v_conv_has_revoked then
        -- Student-authored user turns in course_grounded mode are allowed only when the conversation
        -- has zero revoked provenance and this turn has no revoked/stale-epoch record.
        if not exists (
          select 1
            from course_ai.conversation_turn_provenance p
           where p.owner_id = v_uid
             and p.conversation_id = p_conversation_id
             and p.role = 'user'
             and p.content_sha256 = v_hash
             and (p.revoked_at is not null or p.privacy_epoch <> v_live_epoch)
        ) then
          v_allowed_indices := v_allowed_indices || jsonb_build_array(v_idx);
        else
          v_excluded_count := v_excluded_count + 1;
        end if;
      else
        v_excluded_count := v_excluded_count + 1;
      end if;
      v_idx := v_idx + 1;
      continue;
    end if;

    if p_target_grounding_mode = 'general_no_evidence' then
      if v_prov.grounding_kind <> 'general_no_evidence' or cardinality(v_prov.source_document_ids) > 0 then
        v_excluded_count := v_excluded_count + 1;
        v_idx := v_idx + 1;
        continue;
      end if;
      v_allowed_indices := v_allowed_indices || jsonb_build_array(v_idx);
      v_idx := v_idx + 1;
      continue;
    end if;

    -- course_grounded target: re-verify every live source document referenced by this turn!
    v_all_docs_valid := true;
    for v_doc_elem in select * from jsonb_array_elements(v_prov.source_documents) loop
      v_doc_id := (v_doc_elem->>'documentId')::uuid;
      v_exp_ver := nullif(btrim(coalesce(v_doc_elem->>'version', '')), '');
      v_exp_sha := nullif(btrim(coalesce(v_doc_elem->>'sha256', '')), '');

      if v_exp_sha is not null then
        select exists (
          select 1
            from public.documents d
            join storage.objects o
              on o.bucket_id = 'study-documents'
             and o.name = d.storage_path
            join document_internal.page_evidence e
              on e.document_id = d.id
             and e.owner_id = v_uid
             and e.storage_object_id = o.id
             and e.storage_version is not distinct from o.version
           where d.id = v_doc_id
             and d.owner_id = v_uid
             and course_ai.workspace_visible(d.storage_path)
             and (v_exp_ver is null or o.version is not distinct from v_exp_ver)
             and e.source_sha256 = v_exp_sha
        ) into v_doc_valid;
      else
        select exists (
          select 1
            from public.documents d
            join storage.objects o
              on o.bucket_id = 'study-documents'
             and o.name = d.storage_path
           where d.id = v_doc_id
             and d.owner_id = v_uid
             and course_ai.workspace_visible(d.storage_path)
             and (v_exp_ver is null or o.version is not distinct from v_exp_ver)
        ) into v_doc_valid;
      end if;

      if not coalesce(v_doc_valid, false) then
        v_all_docs_valid := false;
        update course_ai.conversation_turn_provenance
           set revoked_at = clock_timestamp()
         where turn_id = v_prov.turn_id
           and revoked_at is null;
        exit;
      end if;
    end loop;

    if v_all_docs_valid then
      v_allowed_indices := v_allowed_indices || jsonb_build_array(v_idx);
    else
      v_excluded_count := v_excluded_count + 1;
    end if;

    v_idx := v_idx + 1;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'livePrivacyEpoch', v_live_epoch,
    'conversationHasCourseProvenance', v_conv_has_course,
    'conversationHasRevokedTurns', v_conv_has_revoked,
    'allowedIndices', v_allowed_indices,
    'excludedCount', v_excluded_count
  );
end;
$$;

revoke all on function course_ai.verify_conversation_history_provenance(uuid, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.verify_conversation_history_provenance(uuid, jsonb, text)
  to authenticated;

create or replace function public.verify_assistant_conversation_history(
  p_conversation_id uuid,
  p_turns jsonb,
  p_target_grounding_mode text
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select course_ai.verify_conversation_history_provenance(
    p_conversation_id,
    p_turns,
    p_target_grounding_mode
  );
$$;

revoke all on function public.verify_assistant_conversation_history(uuid, jsonb, text)
  from public, anon, service_role;
grant execute on function public.verify_assistant_conversation_history(uuid, jsonb, text)
  to authenticated;

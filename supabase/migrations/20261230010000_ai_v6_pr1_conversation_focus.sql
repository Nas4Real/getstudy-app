-- GetStudy Conversational Core v6 (PR 1):
--   Additive, rolling-deploy-safe server-owned conversation focus metadata on
--   `course_ai.conversation_working_sets`, versioned `upsert_assistant_conversation_working_set_v2`
--   with `p_preserve_scope` (so local calendar/profile/clarify turns share the exact CAS lifecycle
--   without overwriting available PDF scope), and strict local-history privacy + transitive
--   source-document reporting in `verify_assistant_conversation_history`.
--
-- Security & Privacy Invariants:
--   1. Zero raw chat or PDF prose persisted — only closed-enum focus domain, optional
--      clarification kind, UUID turn ID, and a sanitized <=120-char topic reference label.
--   2. Document delete/replace, chapter delete/unlink, and privacy_epoch bump triggers
--      atomically clear `active_topic_ref`, `pending_clarification_kind`, and course/stale focus.
--   3. Existing 5-arg `public.upsert_assistant_conversation_working_set` remains intact for
--      rolling deployment compatibility and preserves existing focus metadata.
--   4. New `public.upsert_assistant_conversation_working_set_v2` is `SECURITY INVOKER` with
--      `EXECUTE` granted strictly to `authenticated` (revoked from `public`, `anon`, `service_role`).
--   5. `verify_conversation_history_provenance` NEVER replays `local` turns (calendar/tasks/profile)
--      to external LLM providers and returns `allowedSourceDocuments` so callers bind transitive
--      history dependencies into Fence 1/2 manifests and derived turn provenance.

-- ============================================================================
-- 1. ADDITIVE FOCUS COLUMNS ON course_ai.conversation_working_sets
-- ============================================================================

alter table course_ai.conversation_working_sets
  add column if not exists last_turn_id uuid,
  add column if not exists last_focus_domain text not null default 'none',
  add column if not exists pending_clarification_kind text,
  add column if not exists active_topic_ref text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'conversation_working_sets_last_focus_domain_check'
       and conrelid = 'course_ai.conversation_working_sets'::regclass
  ) then
    alter table course_ai.conversation_working_sets
      add constraint conversation_working_sets_last_focus_domain_check
      check (last_focus_domain in (
        'none', 'course', 'general', 'calendar', 'tasks', 'exams',
        'profile', 'proposal', 'workflow', 'clarify'
      ));
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'conversation_working_sets_pending_clarification_check'
       and conrelid = 'course_ai.conversation_working_sets'::regclass
  ) then
    alter table course_ai.conversation_working_sets
      add constraint conversation_working_sets_pending_clarification_check
      check (
        pending_clarification_kind is null
        or pending_clarification_kind in (
          'ambiguous_reference', 'ambiguous_entity', 'missing_required_argument'
        )
      );
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'conversation_working_sets_active_topic_ref_check'
       and conrelid = 'course_ai.conversation_working_sets'::regclass
  ) then
    alter table course_ai.conversation_working_sets
      add constraint conversation_working_sets_active_topic_ref_check
      check (
        active_topic_ref is null
        or (length(active_topic_ref) between 1 and 120 and active_topic_ref !~ '[\r\n\t]')
      );
  end if;
end;
$$;

-- ============================================================================
-- 2. INVALIDATION TRIGGERS ALSO CLEAR STALE COURSE FOCUS & TOPIC REFS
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
         last_focus_domain = case when last_focus_domain = 'course' then 'none' else last_focus_domain end,
         pending_clarification_kind = null,
         active_topic_ref = null,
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
         last_focus_domain = case when last_focus_domain = 'course' then 'none' else last_focus_domain end,
         pending_clarification_kind = null,
         active_topic_ref = null,
         working_set_version = working_set_version + 1,
         updated_at = clock_timestamp()
   where owner_id = old.owner_id
     and active_chapter_id = old.id;
  return old;
end;
$$;

revoke all on function course_ai.trg_invalidate_conv_state_on_chapter_delete()
  from public, anon, authenticated, service_role;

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
         last_focus_domain = case when last_focus_domain = 'course' then 'none' else last_focus_domain end,
         pending_clarification_kind = null,
         active_topic_ref = null,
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
           last_turn_id = null,
           last_focus_domain = 'none',
           pending_clarification_kind = null,
           active_topic_ref = null,
           privacy_epoch = new.privacy_epoch,
           working_set_version = working_set_version + 1,
           updated_at = v_now
     where owner_id = new.owner_id
       and privacy_epoch <> new.privacy_epoch
       and (
         scope_kind <> 'none'
         or last_focus_domain <> 'none'
         or active_topic_ref is not null
         or pending_clarification_kind is not null
       );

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

-- ============================================================================
-- 3. UPDATED READ RPC RETURNING SERVER-OWNED FOCUS METADATA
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
      'invalidated', false,
      'lastTurnId', null,
      'lastFocusDomain', 'none',
      'pendingClarificationKind', null,
      'activeTopicRef', null
    );
  end if;

  -- Check privacy epoch even when scope_kind = 'none' so stale focus/topic refs cannot survive epoch bump.
  if v_row.privacy_epoch is distinct from v_live_epoch then
    v_invalidated := true;
  end if;

  if not v_invalidated and v_row.scope_kind = 'none' then
    return jsonb_build_object(
      'ok', true,
      'exists', true,
      'conversationId', p_conversation_id,
      'workingSetVersion', v_row.working_set_version,
      'scopeKind', 'none',
      'activeChapterId', null,
      'documents', '[]'::jsonb,
      'privacyEpoch', v_live_epoch,
      'invalidated', false,
      'lastTurnId', v_row.last_turn_id,
      'lastFocusDomain', v_row.last_focus_domain,
      'pendingClarificationKind', v_row.pending_clarification_kind,
      'activeTopicRef', v_row.active_topic_ref
    );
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
           last_turn_id = case when privacy_epoch is distinct from v_live_epoch then null else last_turn_id end,
           last_focus_domain = case
             when privacy_epoch is distinct from v_live_epoch or last_focus_domain = 'course' then 'none'
             else last_focus_domain
           end,
           pending_clarification_kind = null,
           active_topic_ref = null,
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
      'invalidated', true,
      'lastTurnId', v_row.last_turn_id,
      'lastFocusDomain', v_row.last_focus_domain,
      'pendingClarificationKind', v_row.pending_clarification_kind,
      'activeTopicRef', v_row.active_topic_ref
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
    'invalidated', false,
    'lastTurnId', v_row.last_turn_id,
    'lastFocusDomain', v_row.last_focus_domain,
    'pendingClarificationKind', v_row.pending_clarification_kind,
    'activeTopicRef', v_row.active_topic_ref
  );
end;
$$;

revoke all on function course_ai.get_valid_conversation_working_set(uuid)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.get_valid_conversation_working_set(uuid)
  to authenticated;

-- ============================================================================
-- 4. ADDITIVE v2 WORKING SET + FOCUS UPSERT RPC (CAS + p_preserve_scope)
-- ============================================================================

create or replace function course_ai.upsert_conversation_working_set_v2(
  p_conversation_id uuid,
  p_scope_kind text default null,
  p_documents jsonb default '[]'::jsonb,
  p_active_chapter_id uuid default null,
  p_expected_version bigint default null,
  p_preserve_scope boolean default false,
  p_last_turn_id uuid default null,
  p_last_focus_domain text default null,
  p_pending_clarification_kind text default null,
  p_active_topic_ref text default null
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
  v_target_scope_kind text;
  v_target_chapter_id uuid;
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
  v_next_focus text;
  v_next_turn_id uuid;
  v_next_clarification text;
  v_next_topic_ref text;
  v_invalidated boolean := false;
  v_epoch_changed boolean := false;
  v_expected_ver text;
  v_expected_sha text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'session_revoked');
  end if;

  if p_conversation_id is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_expected_version is not null and p_expected_version < 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_last_focus_domain is not null
     and p_last_focus_domain not in (
       'none', 'course', 'general', 'calendar', 'tasks', 'exams',
       'profile', 'proposal', 'workflow', 'clarify'
     ) then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_pending_clarification_kind is not null
     and p_pending_clarification_kind not in (
       'ambiguous_reference', 'ambiguous_entity', 'missing_required_argument'
     ) then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_active_topic_ref is not null then
    v_next_topic_ref := nullif(btrim(regexp_replace(p_active_topic_ref, '[\r\n\t]+', ' ', 'g')), '');
    if v_next_topic_ref is not null and length(v_next_topic_ref) > 120 then
      v_next_topic_ref := left(v_next_topic_ref, 120);
    end if;
  else
    v_next_topic_ref := null;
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

  -- Determine target scope: either preserve existing live-validated scope (for local/general focus updates)
  -- or validate the newly supplied scope.
  if coalesce(p_preserve_scope, false) then
    if v_has_existing and v_existing.privacy_epoch is distinct from v_live_epoch then
      v_invalidated := true;
      v_epoch_changed := true;
      v_target_scope_kind := 'none';
      v_target_chapter_id := null;
      v_canonical_docs := '[]'::jsonb;
      v_enriched_docs := '[]'::jsonb;
      v_doc_ids := '{}';
    elsif v_has_existing then
      v_target_scope_kind := v_existing.scope_kind;
      v_target_chapter_id := v_existing.active_chapter_id;
      v_canonical_docs := v_existing.documents;
      v_doc_ids := v_existing.active_document_ids;

      -- Defense-in-depth live revalidation matching get_valid_conversation_working_set:
      -- verify chapter ownership, chapter_documents membership, workspace_visible, storage version,
      -- AND document_internal.page_evidence.source_sha256 whenever sha256 is pinned!
      if v_target_scope_kind <> 'none' then
        if v_target_chapter_id is not null then
          select exists (
            select 1 from public.chapters c
             where c.id = v_target_chapter_id and c.owner_id = v_uid
          ) into v_chapter_ok;
          if not coalesce(v_chapter_ok, false) then
            v_invalidated := true;
          end if;
        end if;

        if not v_invalidated then
          for v_elem in select * from jsonb_array_elements(v_canonical_docs) loop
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
                   v_target_chapter_id is null
                   or exists (
                     select 1
                       from public.chapter_documents cd
                      where cd.owner_id = v_uid
                        and cd.chapter_id = v_target_chapter_id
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
                   v_target_chapter_id is null
                   or exists (
                     select 1
                       from public.chapter_documents cd
                      where cd.owner_id = v_uid
                        and cd.chapter_id = v_target_chapter_id
                        and cd.document_id = d.id
                   )
                 )
               limit 1;
            end if;

            if not found then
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
          v_target_scope_kind := 'none';
          v_target_chapter_id := null;
          v_canonical_docs := '[]'::jsonb;
          v_enriched_docs := '[]'::jsonb;
          v_doc_ids := '{}';
        end if;
      end if;
    else
      v_target_scope_kind := 'none';
      v_target_chapter_id := null;
      v_canonical_docs := '[]'::jsonb;
      v_enriched_docs := '[]'::jsonb;
      v_doc_ids := '{}';
    end if;
  else
    v_target_scope_kind := coalesce(p_scope_kind, 'none');
    v_target_chapter_id := p_active_chapter_id;

    if v_target_scope_kind not in ('none', 'document', 'chapter', 'multi_document')
       or p_documents is null
       or jsonb_typeof(p_documents) <> 'array'
       or jsonb_array_length(p_documents) > 4 then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;

    if v_target_scope_kind <> 'none' then
      v_block := course_ai.is_ai_action_blocked(v_uid);
      if v_block is not null then
        return jsonb_build_object('ok', false, 'error', v_block);
      end if;
    end if;

    if v_target_scope_kind = 'chapter' then
      if v_target_chapter_id is null then
        return jsonb_build_object('ok', false, 'error', 'invalid_request');
      end if;
      select exists (
        select 1 from public.chapters c
         where c.id = v_target_chapter_id and c.owner_id = v_uid
      ) into v_chapter_ok;
      if not coalesce(v_chapter_ok, false) then
        return jsonb_build_object('ok', false, 'error', 'unauthorized_scope');
      end if;
    elsif v_target_chapter_id is not null then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;

    if v_target_scope_kind = 'none' then
      if jsonb_array_length(p_documents) <> 0 then
        return jsonb_build_object('ok', false, 'error', 'invalid_request');
      end if;
    elsif v_target_scope_kind = 'document' and jsonb_array_length(p_documents) <> 1 then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    elsif v_target_scope_kind = 'multi_document' and jsonb_array_length(p_documents) < 2 then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;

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
           v_target_chapter_id is null
           or exists (
             select 1
               from public.chapter_documents cd
              where cd.owner_id = v_uid
                and cd.chapter_id = v_target_chapter_id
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

    if not course_ai.validate_working_set_documents(v_target_scope_kind, v_canonical_docs, v_target_chapter_id) then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
  end if;

  -- Never inherit stale focus/turn/topic metadata across a privacy_epoch bump or scope invalidation!
  v_next_focus := coalesce(
    p_last_focus_domain,
    case
      when v_epoch_changed then 'none'
      when v_invalidated and v_has_existing and v_existing.last_focus_domain = 'course' then 'none'
      when v_has_existing then v_existing.last_focus_domain
      else 'none'
    end
  );
  v_next_turn_id := coalesce(
    p_last_turn_id,
    case
      when v_epoch_changed then null
      when v_has_existing then v_existing.last_turn_id
      else null
    end
  );
  v_next_clarification := case
    when v_invalidated then null
    else p_pending_clarification_kind
  end;
  if p_active_topic_ref is null
     and coalesce(p_preserve_scope, false)
     and v_has_existing
     and not v_invalidated
     and not v_epoch_changed then
    v_next_topic_ref := v_existing.active_topic_ref;
  elsif v_invalidated and p_active_topic_ref is null then
    v_next_topic_ref := null;
  end if;

  if v_has_existing then
    update course_ai.conversation_working_sets
       set scope_kind = v_target_scope_kind,
           active_chapter_id = v_target_chapter_id,
           documents = v_canonical_docs,
           active_document_ids = v_doc_ids,
           last_turn_id = v_next_turn_id,
           last_focus_domain = v_next_focus,
           pending_clarification_kind = v_next_clarification,
           active_topic_ref = v_next_topic_ref,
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
      last_turn_id,
      last_focus_domain,
      pending_clarification_kind,
      active_topic_ref,
      privacy_epoch,
      updated_at
    ) values (
      v_uid,
      p_conversation_id,
      v_next_version,
      v_target_scope_kind,
      v_target_chapter_id,
      v_canonical_docs,
      v_doc_ids,
      v_next_turn_id,
      v_next_focus,
      v_next_clarification,
      v_next_topic_ref,
      v_live_epoch,
      clock_timestamp()
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'exists', true,
    'conversationId', p_conversation_id,
    'workingSetVersion', v_next_version,
    'scopeKind', v_target_scope_kind,
    'activeChapterId', v_target_chapter_id,
    'documents', v_enriched_docs,
    'privacyEpoch', v_live_epoch,
    'invalidated', v_invalidated,
    'lastTurnId', v_next_turn_id,
    'lastFocusDomain', v_next_focus,
    'pendingClarificationKind', v_next_clarification,
    'activeTopicRef', v_next_topic_ref
  );
end;
$$;

revoke all on function course_ai.upsert_conversation_working_set_v2(
  uuid, text, jsonb, uuid, bigint, boolean, uuid, text, text, text
) from public, anon, authenticated, service_role;
grant execute on function course_ai.upsert_conversation_working_set_v2(
  uuid, text, jsonb, uuid, bigint, boolean, uuid, text, text, text
) to authenticated;

create or replace function public.upsert_assistant_conversation_working_set_v2(
  p_conversation_id uuid,
  p_scope_kind text default null,
  p_documents jsonb default '[]'::jsonb,
  p_active_chapter_id uuid default null,
  p_expected_version bigint default null,
  p_preserve_scope boolean default false,
  p_last_turn_id uuid default null,
  p_last_focus_domain text default null,
  p_pending_clarification_kind text default null,
  p_active_topic_ref text default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select course_ai.upsert_conversation_working_set_v2(
    p_conversation_id,
    p_scope_kind,
    p_documents,
    p_active_chapter_id,
    p_expected_version,
    p_preserve_scope,
    p_last_turn_id,
    p_last_focus_domain,
    p_pending_clarification_kind,
    p_active_topic_ref
  );
$$;

revoke all on function public.upsert_assistant_conversation_working_set_v2(
  uuid, text, jsonb, uuid, bigint, boolean, uuid, text, text, text
) from public, anon, service_role;
grant execute on function public.upsert_assistant_conversation_working_set_v2(
  uuid, text, jsonb, uuid, bigint, boolean, uuid, text, text, text
) to authenticated;

-- ============================================================================
-- 5. HARDEN HISTORY VERIFICATION: EXCLUDE LOCAL TURNS & REPORT TRANSITIVE DOCS
-- ============================================================================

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
  v_allowed_docs jsonb := '[]'::jsonb;
  v_seen_allowed_doc_keys text[] := '{}';
  v_doc_key text;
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
      if v_role = 'user' and p_target_grounding_mode = 'course_grounded' and not v_conv_has_revoked then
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

    -- v6 PR 1: Local sensitive data (calendar, tasks, profile, proposals) MUST stay local and
    -- never be replayed into external provider history!
    if v_prov.grounding_kind = 'local' then
      v_excluded_count := v_excluded_count + 1;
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
      for v_doc_elem in select * from jsonb_array_elements(v_prov.source_documents) loop
        v_doc_key := (v_doc_elem->>'documentId') || '|' || coalesce(v_doc_elem->>'version', '') || '|' || coalesce(v_doc_elem->>'sha256', '');
        if not (v_doc_key = any(v_seen_allowed_doc_keys)) then
          v_seen_allowed_doc_keys := array_append(v_seen_allowed_doc_keys, v_doc_key);
          v_allowed_docs := v_allowed_docs || jsonb_build_array(v_doc_elem);
        end if;
      end loop;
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
    'allowedSourceDocuments', v_allowed_docs,
    'excludedCount', v_excluded_count
  );
end;
$$;

revoke all on function course_ai.verify_conversation_history_provenance(uuid, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.verify_conversation_history_provenance(uuid, jsonb, text)
  to authenticated;

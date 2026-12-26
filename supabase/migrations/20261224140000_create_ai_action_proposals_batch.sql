-- Stage 3 (Slice 3B.1 — C12, C45 / Fault #9):
-- Serialized per-owner proposal cap enforcement (lock 552) shared by BOTH
-- legacy single public.create_ai_action_proposal and new atomic public.create_ai_action_proposals_batch.
-- Guarantees:
--   1. Concurrent batches and single inserts for the same owner serialize on lock 552 -> pending count <= 25 always.
--   2. Idempotent replays are checked BEFORE enforcing cap for new inserts (so replay succeeds even at cap = 25).
--   3. All-or-nothing batch semantics via PL/pgSQL subtransaction rollback on any invalid item.
--   4. Strictly authenticated-only, server-derived live_account_actor(), DB kill-switch respected, bounded batch <= 10.

create or replace function public.create_ai_action_proposal(
  p_action_kind text,
  p_payload jsonb,
  p_summary text,
  p_client_request_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '3500ms'
set lock_timeout = '2000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
begin
  if v_uid is null then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  -- Shared per-owner cap-enforcement lock (C45 / Fault #9)
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 552));

  return course_ai._create_ai_action_proposal_impl(
    p_action_kind, p_payload, p_summary, p_client_request_id
  );
end $$;

revoke all on function public.create_ai_action_proposal(text, jsonb, text, text)
  from public, anon, service_role;
grant execute on function public.create_ai_action_proposal(text, jsonb, text, text)
  to authenticated;

create or replace function public.create_ai_action_proposals_batch(
  p_batch_idempotency_key text,
  p_items jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := statement_timestamp();
  v_block text;
  v_batch_key text := btrim(coalesce(p_batch_idempotency_key, ''));
  v_item_count integer;
  v_idx integer;
  v_item jsonb;
  v_action_kind text;
  v_payload jsonb;
  v_summary text;
  v_req_id text;
  v_seen_keys text[] := array[]::text[];
  v_new_count integer := 0;
  v_pending_count integer := 0;
  v_res jsonb;
  v_proposals jsonb := '[]'::jsonb;
  v_created_count integer := 0;
  v_reused_count integer := 0;
  v_failed_error text;
  v_failed_index integer;
begin
  if v_uid is null then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  if char_length(v_batch_key) < 8 or char_length(v_batch_key) > 110 or v_batch_key !~ '^[A-Za-z0-9._:-]+$' then
    return jsonb_build_object('error', 'invalid_batch_idempotency_key');
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    return jsonb_build_object('error', 'invalid_batch_items');
  end if;

  v_item_count := jsonb_array_length(p_items);
  if v_item_count < 1 or v_item_count > 10 then
    return jsonb_build_object('error', 'invalid_batch_size');
  end if;

  -- Serialize all single and batch proposal mutations per owner before reading/counting (C45 / Fault #9).
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 552));

  -- Expire overdue pending proposals once under lock 552.
  update public.ai_action_proposals
     set status = 'expired'
   where owner_id = v_uid
     and status = 'pending'
     and expires_at <= v_now;

  -- Pre-validate batch structure, duplicate item keys, and count truly NEW items vs idempotent replays.
  for v_idx in 0..(v_item_count - 1) loop
    v_item := p_items -> v_idx;
    if v_item is null or jsonb_typeof(v_item) <> 'object' then
      return jsonb_build_object('error', 'invalid_batch_item', 'failedIndex', v_idx);
    end if;

    v_req_id := btrim(coalesce(v_item ->> 'clientRequestId', v_batch_key || ':' || v_idx::text));
    if char_length(v_req_id) < 8 or char_length(v_req_id) > 128 or v_req_id !~ '^[A-Za-z0-9._:-]+$' then
      return jsonb_build_object('error', 'invalid_client_request_id', 'failedIndex', v_idx);
    end if;

    if v_req_id = any(v_seen_keys) then
      return jsonb_build_object('error', 'duplicate_batch_item_key', 'failedIndex', v_idx);
    end if;
    v_seen_keys := array_append(v_seen_keys, v_req_id);

    if not exists (
      select 1
        from public.ai_action_proposals
       where owner_id = v_uid
         and client_request_id = v_req_id
    ) then
      v_new_count := v_new_count + 1;
    end if;
  end loop;

  -- Enforce 25-pending cap across the COMPLETE batch before inserting any row (replays pass even at 25).
  select count(*)::integer into v_pending_count
    from public.ai_action_proposals
   where owner_id = v_uid
     and status = 'pending'
     and expires_at > v_now;

  if v_new_count > 0 and (v_pending_count + v_new_count) > 25 then
    return jsonb_build_object(
      'error', 'too_many_pending_proposals',
      'pendingCount', v_pending_count,
      'requestedNew', v_new_count,
      'maxPending', 25
    );
  end if;

  -- Execute all items atomically inside a subtransaction so any single item error rolls back the entire batch.
  begin
    for v_idx in 0..(v_item_count - 1) loop
      v_item := p_items -> v_idx;
      v_action_kind := v_item ->> 'actionKind';
      v_payload := v_item -> 'payload';
      v_summary := v_item ->> 'summary';
      v_req_id := btrim(coalesce(v_item ->> 'clientRequestId', v_batch_key || ':' || v_idx::text));

      v_res := course_ai._create_ai_action_proposal_impl(
        v_action_kind,
        v_payload,
        v_summary,
        v_req_id
      );

      if v_res is null or (v_res ? 'error') then
        v_failed_error := coalesce(v_res ->> 'error', 'batch_item_failed');
        v_failed_index := v_idx;
        raise exception using errcode = 'P0002', message = v_failed_error;
      end if;

      v_proposals := v_proposals || jsonb_build_array(v_res);
      if coalesce((v_res ->> 'reused')::boolean, false) then
        v_reused_count := v_reused_count + 1;
      else
        v_created_count := v_created_count + 1;
      end if;
    end loop;
  exception when sqlstate 'P0002' then
    return jsonb_build_object(
      'error', coalesce(v_failed_error, 'batch_item_failed'),
      'failedIndex', coalesce(v_failed_index, 0)
    );
  end;

  select count(*)::integer into v_pending_count
    from public.ai_action_proposals
   where owner_id = v_uid
     and status = 'pending'
     and expires_at > v_now;

  return jsonb_build_object(
    'proposals', v_proposals,
    'createdCount', v_created_count,
    'reusedCount', v_reused_count,
    'pendingCount', v_pending_count
  );
end $$;

revoke all on function public.create_ai_action_proposals_batch(text, jsonb)
  from public, anon, service_role;
grant execute on function public.create_ai_action_proposals_batch(text, jsonb)
  to authenticated;

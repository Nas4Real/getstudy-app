-- D3: Plan-justified indexes and single-RPC notification count aggregation.
-- EXPLAIN (ANALYZE, BUFFERS) across 25 synthetic accounts showed:
--   1. public.documents search fell back to documents_subject_idx + Heap Scan + Sort (created_at DESC, id DESC).
--   2. public.notifications counts ran 4 parallel HTTP requests scanning dismissed rows via the unique reminder index.

create index if not exists documents_owner_created_idx
  on public.documents (owner_id, created_at desc, id desc);

create index if not exists notifications_owner_active_category_idx
  on public.notifications (owner_id, category, is_read)
  where not dismissed;

create or replace function public.get_notification_counts()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'all', count(*)::integer,
    'unread', count(*) filter (where not is_read)::integer,
    'exam', count(*) filter (where category = 'exam')::integer,
    'task', count(*) filter (where category = 'task')::integer
  )
  from public.notifications
  where owner_id = (select auth.uid())
    and not dismissed;
$$;

revoke all on function public.get_notification_counts() from public, anon, authenticated;
grant execute on function public.get_notification_counts() to authenticated;

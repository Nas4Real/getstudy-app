-- Supabase creates this event trigger function when automatic RLS is enabled.
-- The trigger needs no direct EXECUTE grants for API or database client roles.
do $$
begin
  if exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'rls_auto_enable'
      and p.pronargs = 0
      and p.prorettype = 'event_trigger'::regtype
      and exists (select 1 from pg_event_trigger e where e.evtfoid = p.oid)
  ) then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end
$$;

create extension if not exists pgmq;
select pgmq.create('getstudy_pdf_index');

revoke all on pgmq.q_getstudy_pdf_index, pgmq.a_getstudy_pdf_index from public, anon, authenticated;
grant usage on schema pgmq to service_role;
grant select, update, delete on pgmq.q_getstudy_pdf_index to service_role;
grant select, insert on pgmq.a_getstudy_pdf_index to service_role;

create function document_internal.enqueue_pdf_index()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  document_id uuid;
begin
  if tg_op = 'UPDATE' then
    if (old.id, old.bucket_id, old.name, old.version, old.metadata ->> 'mimetype')
        is not distinct from (new.id, new.bucket_id, new.name, new.version, new.metadata ->> 'mimetype') then
      return new;
    end if;
  end if;

  select d.id into document_id from public.documents d where d.storage_path = new.name;
  if found then
    perform pgmq.send('getstudy_pdf_index', jsonb_build_object(
      'document_id', document_id,
      'storage_object_id', new.id,
      'storage_version', new.version
    ));
  end if;
  return new;
end;
$$;

revoke all on function document_internal.enqueue_pdf_index() from public, anon, authenticated, service_role;

create trigger study_documents_enqueue_pdf_index
after insert or update of id, bucket_id, name, version, metadata on storage.objects
for each row
when (new.bucket_id = 'study-documents' and new.metadata ->> 'mimetype' = 'application/pdf')
execute function document_internal.enqueue_pdf_index();

create function public.claim_pdf_index_job()
returns table (job_id bigint, attempt integer, document_id uuid, storage_object_id uuid, storage_version text)
language sql security invoker set search_path = ''
as $$
  select job.msg_id, job.read_ct, (job.message ->> 'document_id')::uuid,
    (job.message ->> 'storage_object_id')::uuid, job.message ->> 'storage_version'
  from pgmq.read('getstudy_pdf_index', 180, 1) job;
$$;

revoke all on function public.claim_pdf_index_job() from public, anon, authenticated, service_role;
grant execute on function public.claim_pdf_index_job() to service_role;

create function public.finish_pdf_index_job(p_job_id bigint, p_attempt integer, p_outcome text)
returns boolean
language plpgsql security invoker set search_path = ''
as $$
begin
  if p_outcome is null or p_outcome not in ('done', 'retry', 'failed') then
    raise exception using errcode = '22023', message = 'Invalid PDF index outcome';
  end if;

  -- A worker holding an old lease must not finish a job that another worker has reclaimed.
  perform 1 from pgmq.q_getstudy_pdf_index q
  where q.msg_id = p_job_id and q.read_ct = p_attempt and q.vt > clock_timestamp()
  for update;
  if not found then
    return false;
  end if;

  if p_outcome = 'done' then
    return pgmq.delete('getstudy_pdf_index', p_job_id);
  elsif p_outcome = 'failed' or p_attempt >= 3 then
    return pgmq.archive('getstudy_pdf_index', p_job_id);
  end if;

  -- The message remains invisible until the current visibility timeout expires.
  return true;
end;
$$;

revoke all on function public.finish_pdf_index_job(bigint, integer, text) from public, anon, authenticated, service_role;
grant execute on function public.finish_pdf_index_job(bigint, integer, text) to service_role;

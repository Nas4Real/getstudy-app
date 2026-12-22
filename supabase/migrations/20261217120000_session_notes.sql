-- Persist session notes in PostgreSQL on public.calendar_events with strict
-- bounds, least-privilege column grants, and GDPR account export inclusion.

create or replace function public.calendar_notes_valid(p_notes text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_notes is not null
    and (array_ndims(p_notes) is null or array_ndims(p_notes) = 1)
    and coalesce(array_length(p_notes, 1), 0) <= 50
    and pg_column_size(p_notes) <= 16000
    and not exists (
      select 1
      from unnest(p_notes) as item
      where item is null
        or char_length(btrim(item)) = 0
        or char_length(item) > 1000
        or item ~ E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]'
    );
$$;

revoke all on function public.calendar_notes_valid(text[]) from public, anon, authenticated;
grant execute on function public.calendar_notes_valid(text[]) to authenticated;

alter table public.calendar_events
  add column if not exists notes text[] not null default '{}',
  add constraint calendar_events_notes_valid check (public.calendar_notes_valid(notes));

grant insert (notes), update (notes) on public.calendar_events to authenticated;

create or replace function course_ai.account_export(p_after text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  actor_id uuid := course_ai.actor();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  sections constant text[] := array['subjects','chapters','tasks','subtasks','calendar_events',
    'exam_chapters','notifications','document_folders','documents','chapter_documents','runs','run_jobs'];
  section_name text;
  start_at integer := 1;
  key_id uuid;
  link_id uuid;
  cursor_parts text[];
  last_key text;
  more boolean := false;
  account jsonb;
  prefs jsonb;
  records jsonb := '{}';
  page refcursor;
  item record;
  rows_json jsonb[];
  page_limit integer;
  row_data jsonb;
  row_count integer := 0;
  used_bytes integer;
begin
  if actor_id is null then return null; end if;
  if p_after is not null then
    if octet_length(p_after)>96 then return '{"error":"invalid_request"}'; end if;
    cursor_parts := string_to_array(p_after,':');
    start_at := array_position(sections,cursor_parts[1]);
    if start_at is null or cardinality(cursor_parts) <>
      (case when cursor_parts[1] in ('exam_chapters','chapter_documents') then 3 else 2 end)
      then return '{"error":"invalid_request"}'; end if;
    begin
      key_id := cursor_parts[2]::uuid;
      link_id := cursor_parts[3]::uuid;
    exception when invalid_text_representation then return '{"error":"invalid_request"}';
    end;
    if p_after<>concat_ws(':',cursor_parts[1],key_id,link_id)
      then return '{"error":"invalid_request"}'; end if;
  end if;

  select jsonb_build_object('id',u.id,'email',u.email,'time_zone',p.time_zone,
    'full_name',case when jsonb_typeof(u.raw_user_meta_data->'full_name')='string'
      then u.raw_user_meta_data->>'full_name' end)
    into account from auth.users u left join public.profiles p on p.id=u.id where u.id=actor_id;
  select to_jsonb(pref) into prefs from (
    select exam_48h,exam_morning,class_15m,assignment_24h,assignment_2h,ai_digest,drive_sync,sound_effects
    from public.notification_preferences where owner_id=actor_id
  ) pref;
  used_bytes := octet_length(account::text)+coalesce(octet_length(prefs::text),0);
  if used_bytes>1048576 then return '{"error":"record_too_large"}'; end if;

  for i in start_at..cardinality(sections) loop
    section_name := sections[i];
    page_limit := 101-row_count;
    rows_json := '{}';
    case section_name
      when 'subjects' then open page for
        select id,name,color,code,professor,coefficient from public.subjects
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'chapters' then open page for
        select id,subject_id,number,title,description,level,difficulty,estimated_hours,last_studied_at
        from public.chapters where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'tasks' then open page for
        select id,subject_id,title,due_date,priority,description,completed,created_at,updated_at
        from public.tasks where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'subtasks' then open page for
        select id,task_id,position,text,completed from public.subtasks
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'calendar_events' then open page for
        select id,subject_id,title,kind,starts_at,ends_at,time_zone,room,professor,description,
          notes,attended,coefficient,allowed_material,format_guidelines
        from public.calendar_events where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'exam_chapters' then open page for
        select subject_id,exam_id,chapter_id from public.exam_chapters
        where owner_id=actor_id and (key_id is null or (exam_id,chapter_id)>(key_id,link_id))
        order by exam_id,chapter_id limit page_limit;
      when 'notifications' then open page for
        select id,category,reminder_kind,source_id,subject_id,title,message,target_at,created_at,is_read,dismissed
        from public.notifications where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'document_folders' then open page for
        select id,parent_id,name from public.document_folders
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'documents' then open page for
        select l.id,l.subject_id,l.folder_id,l.title,l.file_name,l.category,l.created_at,l.size_bytes,l.mime_type,
          coalesce(u.mode,'saved') as mode,
          case when s.id is not null then jsonb_build_object(
            'documentId',l.id,'sourceVersion',s.id,'sha256',s.digest) end as file
        from public.library_documents l
        left join course_ai.uploads u on u.document_id=l.id and u.owner_id=actor_id
        left join course_ai.sources s on s.document_id=l.id and s.owner_id=actor_id
          and course_ai.source(l.id)->>'sourceVersion'=s.id::text
        where l.owner_id=actor_id and (key_id is null or l.id>key_id) and course_ai.evidence_allowed(l.id,sid)
          and (course_ai.workspace_visible(l.storage_path) or s.id is not null)
        order by l.id limit page_limit;
      when 'chapter_documents' then open page for
        select c.chapter_id,c.document_id from public.chapter_documents c
        join public.library_documents d on d.owner_id=c.owner_id and d.id=c.document_id
        where c.owner_id=actor_id and (key_id is null or (c.chapter_id,c.document_id)>(key_id,link_id))
          and course_ai.workspace_visible(d.storage_path)
        order by c.chapter_id,c.document_id limit page_limit;
      when 'runs' then open page for
        select j.id as "runId",s.document_id as "documentId",s.id as "sourceVersion",
          j.admitted_at as "admittedAt",'completed'::text as state,j.outcome
        from course_ai.runs j join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
        where j.owner_id=actor_id and (key_id is null or j.id>key_id)
          and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
        order by j.id limit page_limit;
      when 'run_jobs' then open page for
        select j.id as "runId",s.document_id as "documentId",s.id as "sourceVersion",
          j.admitted_at as "admittedAt",j.state,j.outcome
        from course_ai.run_jobs j join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
        where j.owner_id=actor_id and (key_id is null or j.id>key_id)
          and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
        order by j.id limit page_limit;
    end case;

    loop
      fetch page into item;
      exit when not found;
      if row_count=100 then
        more := true;
        exit;
      end if;
      row_data := to_jsonb(item);
      if section_name='runs' then
        row_data := row_data || jsonb_build_object('citations',course_ai.snapshot(item."runId")->'citations');
        if row_data->>'citations' is null then return null; end if;
      end if;
      used_bytes := used_bytes+octet_length(row_data::text);
      if used_bytes>1048576 then
        if row_count=0 then return '{"error":"record_too_large"}'; end if;
        more := true;
        exit;
      end if;
      rows_json := array_append(rows_json,row_data);
      row_count := row_count+1;
      case section_name
        when 'exam_chapters' then last_key := concat_ws(':',section_name,item.exam_id,item.chapter_id);
        when 'chapter_documents' then last_key := concat_ws(':',section_name,item.chapter_id,item.document_id);
        when 'runs','run_jobs' then last_key := concat_ws(':',section_name,item."runId");
        else last_key := concat_ws(':',section_name,item.id);
      end case;
    end loop;
    close page;
    if cardinality(rows_json)>0 then
      records := jsonb_set(records,array[section_name],to_jsonb(rows_json));
    end if;
    exit when more;
    key_id := null;
    link_id := null;
  end loop;
  return jsonb_build_object('format','getstudy-account-v1','account',account,
    'notification_preferences',prefs,'records',records,
    'next',case when more then last_key end);
end $$;

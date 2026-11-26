begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(37);

insert into auth.users (id)
values ('00000000-0000-4000-8000-000000000001'),
       ('00000000-0000-4000-8000-000000000002');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000001';

select lives_ok(
  $$insert into public.subjects (name, color) values ('Analyse', '#06b6d4')$$,
  'A student can create a subject'
);

select set_config('getstudy.test_subject_id', (
  select id::text from public.subjects where name = 'Analyse'
), true);

select lives_ok(
  $$select public.save_task(
    current_setting('getstudy.test_subject_id')::uuid,
    'Problem set', (now() at time zone 'UTC')::date, 'high',
    '[{"text":"Read the question"},{"text":"Write the proof"}]'::jsonb
  )$$,
  'A student can create a task with subtasks'
);

select results_eq(
  $$select text from public.subtasks order by position$$,
  $$values ('Read the question'::text), ('Write the proof'::text)$$,
  'Subtasks retain their submitted order'
);

select throws_ok(
  $$select public.save_task(
    current_setting('getstudy.test_subject_id')::uuid,
    'Invalid task', (now() at time zone 'UTC')::date, 'low',
    '[{"text":"Valid step"},{"text":" "}]'::jsonb
  )$$,
  '23514', null, 'A blank subtask rejects the entire task'
);

select is_empty(
  $$select id from public.tasks where title = 'Invalid task'$$,
  'The rejected task leaves no partial row'
);

select is(
  (select public.get_task_dashboard() ->> 'pendingCount'),
  '1', 'The dashboard counts the new task as pending'
);

select is(
  (select public.list_tasks(p_completed => true) ->> 'pendingCount'),
  '1', 'Filtering the list preserves the workspace pending count'
);

select is(
  jsonb_array_length(public.list_tasks(
    p_due_from => (now() at time zone 'UTC')::date,
    p_due_through => (now() at time zone 'UTC')::date
  ) -> 'items'),
  1, 'Both ends of the due-date filter are inclusive'
);

select is(
  jsonb_array_length(public.get_task_dashboard() -> 'todayTasks'),
  1, 'A task due on the workspace date appears in today’s tasks'
);

select set_config('getstudy.test_subtask_id', (
  select id::text from public.subtasks where position = 0
), true);

select lives_ok(
  $$select public.save_task(
    subject_id, title, due_date, priority,
    jsonb_build_array(jsonb_build_object(
      'id', current_setting('getstudy.test_subtask_id'), 'text', 'Read the prompt'
    )), p_task_id => id
  ) from public.tasks where title = 'Problem set'$$,
  'A student can edit a task and its subtasks together'
);

select results_eq(
  $$select text from public.subtasks where id::text = current_setting('getstudy.test_subtask_id')$$,
  $$values ('Read the prompt'::text)$$,
  'Editing a subtask preserves its ID'
);

select is(
  (select count(*) from public.subtasks), 1::bigint,
  'A subtask removed from the submitted list is deleted'
);

select throws_ok(
  $$select public.save_task(
    subject_id, 'Invalid edit', due_date, priority, '[{"text":" "}]'::jsonb, p_task_id => id
  ) from public.tasks where title = 'Problem set'$$,
  '23514', null, 'Invalid subtasks reject an edit'
);

select is(
  (select title from public.tasks), 'Problem set',
  'A rejected edit leaves the original task unchanged'
);

select throws_ok(
  $$select public.save_task(
    subject_id, title, due_date, priority, p_task_id => id
  ) from public.tasks where title = 'Problem set'$$,
  '22023', null, 'An edit must explicitly provide its desired subtask list'
);

select lives_ok(
  $$select public.save_task(
    subject_id, 'Later task', due_date + 1, priority
  ) from public.tasks where title = 'Problem set'$$,
  'Creating a task can omit subtasks'
);

select is(
  public.list_tasks(p_limit => 1) ->> 'pendingCount',
  '2', 'The list count includes tasks outside the current page'
);

select is(
  public.list_tasks(
    p_after_due_date => (public.list_tasks(p_limit => 1) #>> '{nextCursor,dueDate}')::date,
    p_after_id => (public.list_tasks(p_limit => 1) #>> '{nextCursor,id}')::uuid,
    p_limit => 1
  ) #>> '{items,0,title}',
  'Later task', 'The cursor resumes after the last task in the previous page'
);

delete from public.tasks where title = 'Later task';

insert into public.profiles (time_zone)
select case
  when (now() at time zone 'UTC')::date <> (now() at time zone 'Pacific/Kiritimati')::date
    then 'Pacific/Kiritimati'
  else 'Etc/GMT+12'
end;

select is(
  (public.list_tasks() ->> 'workspaceDate')::date,
  (select (now() at time zone time_zone)::date from public.profiles),
  'Task grouping uses the configured workspace time zone'
);

select is(
  public.get_task_dashboard() ->> 'workspaceDate',
  public.list_tasks() ->> 'workspaceDate',
  'Calendar date agrees between task and dashboard reads'
);

update public.tasks set completed = true where title = 'Problem set';

select is(
  (select public.get_task_dashboard() ->> 'completedCount'),
  '1', 'The dashboard reflects task completion'
);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000002';

select is_empty($$select id from public.subjects$$, 'Another student cannot see the subject');
select is_empty($$select id from public.tasks$$, 'Another student cannot see the task');
select is_empty($$select id from public.subtasks$$, 'Another student cannot see the subtasks');

select is_empty(
  $$update public.tasks set title = 'Overwritten' where title = 'Problem set' returning id$$,
  'Another student cannot update the task'
);

select throws_ok(
  $$select public.save_task(
    current_setting('getstudy.test_subject_id')::uuid,
    'Linked task', (now() at time zone 'UTC')::date, 'low', '[]'::jsonb
  )$$,
  '23503', null, 'A task cannot link to a subject owned by another student'
);

delete from public.tasks where title = 'Problem set';

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000001';

select is(
  (select count(*) from public.tasks where title = 'Problem set'),
  1::bigint, 'A different student cannot delete the task'
);

select ok(
  not has_table_privilege('anon', 'public.tasks', 'SELECT'),
  'Public clients without a session cannot read task rows'
);

select ok(
  not has_column_privilege('authenticated', 'public.subjects', 'id', 'INSERT'),
  'Subject IDs are assigned by the database'
);

select ok(
  not has_function_privilege('anon', 'public.get_task_dashboard()', 'EXECUTE'),
  'Public clients without a session cannot read the dashboard'
);

select lives_ok(
  $$select public.save_task(null, 'Standalone task', (now() at time zone 'UTC')::date, 'low',
    '[{"text":"Standalone step"}]'::jsonb)$$,
  'A student can create a task without a subject'
);
select is(
  (select subject_id from public.tasks where title = 'Standalone task'), null::uuid,
  'The standalone task has no subject'
);
select ok(
  exists (select 1 from jsonb_array_elements(public.list_tasks() -> 'items') as item
    where item ->> 'title' = 'Standalone task'),
  'The task list includes tasks without a subject'
);
select lives_ok(
  $$select public.save_task(null, title, due_date, priority, '[]'::jsonb, p_task_id => id)
    from public.tasks where title = 'Problem set'$$,
  'A student can clear the subject from an existing task'
);
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000002';
select is_empty($$select id from public.tasks$$, 'Standalone tasks keep the same owner isolation');

reset role;
delete from auth.users where id = '00000000-0000-4000-8000-000000000001';
select is_empty(
  $$select id from public.tasks where owner_id = '00000000-0000-4000-8000-000000000001'$$,
  'Deleting a student also deletes tasks without subjects'
);
select is_empty(
  $$select id from public.subtasks where owner_id = '00000000-0000-4000-8000-000000000001'$$,
  'Deleting a student cascades to subtasks of standalone tasks'
);

select * from finish();
rollback;

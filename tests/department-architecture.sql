begin;
set local plpgsql.check_asserts=on;
do $$
declare org uuid; branch uuid; manager uuid:=gen_random_uuid(); hall_staff uuid:=gen_random_uuid();
  bar_staff uuid:=gen_random_uuid(); moderator uuid:=gen_random_uuid(); worker uuid; hall uuid; bar uuid; hp bigint; bp bigint;
  closed_period bigint; closed_revision bigint; closed_version bigint; previous_closed bigint; done_copy bigint; token uuid:=gen_random_uuid();
  base bigint; snapshot bigint; hv bigint; bv bigint; d date:=(now() at time zone 'Asia/Bishkek')::date+10;
  rules jsonb; result jsonb; closes timestamptz; task_id bigint;
begin
  insert into public.organizations(name) values('Department contract fixture') returning id into org;
  insert into public.branches(organization_id,name) values(org,'Department fixture') returning id into branch;
  insert into public.organization_modules values(org,'schedule',true),(org,'tasks',true),(org,'zones',true);
  foreach worker in array array[manager,hall_staff,bar_staff] loop
    insert into auth.users(id) values(worker);
    insert into auth.sessions(id,user_id) values(worker,worker);
    insert into public.profiles(id,name,role) values(worker,'Department fixture','staff');
    insert into public.branch_members(organization_id,branch_id,user_id,role,active)
      values(org,branch,worker,case when worker=manager then 'branch_admin' else 'staff' end,true);
  end loop;
  insert into auth.users(id) values(moderator);
  insert into auth.sessions(id,user_id) values(moderator,moderator);
  insert into public.organization_members(organization_id,user_id,role,active) values(org,moderator,'org_moderator',true);
  select id into hall from public.departments where branch_id=branch and legacy_default;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',manager,'session_id',manager)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  set local role authenticated;
  bar:=public.create_department('Бар');
  perform public.set_employee_department(bar_staff,bar,'Бариста');
  hp:=public.create_department_period(hall,'Зал',d,d+2);
  bp:=public.create_department_period(bar,'Бар',d,d+2);
  rules:='{"ordinary":{"minimum":0,"target":1},"peak":{"minimum":0,"target":2},"peak_weekdays":[6,7],"timezone":"Asia/Bishkek","cutoff":"00:00"}';
  perform public.save_department_schedule_settings(bar,null,rules);
  base:=public.save_department_schedule_settings(hall,null,rules);
  snapshot:=public.save_period_settings(hp,null,jsonb_build_object(
    'default','{"target":3}'::jsonb,
    'ordinary','{"intervals":{"extra":{"minimum":0,"target":1}}}'::jsonb,
    'peak','{"intervals":{"extra":{"minimum":0,"target":1}}}'::jsonb,'ranges',jsonb_build_array(jsonb_build_object('from',d,'through',d+1,'values','{"target":4,"intervals":{"evening":{"minimum":0,"target":2}},"closing":"18:00"}'::jsonb)),
    'dates',jsonb_build_array(jsonb_build_object('day',d,'values','{"target":5,"opening":"16:00","intervals":{"morning":{"minimum":0,"target":1}}}'::jsonb))));
  result:=public.period_settings(hp);
  assert result->'settings'->'days'->d::text->>'target'='5';
  assert result->'settings'->'days'->d::text->>'opening'='16:00';
  assert result->'settings'->'days'->d::text->>'closing'='18:00';
  assert result->'settings'->'days'->d::text->'intervals'->'morning'->>'target'='1';
  assert result->'settings'->'days'->d::text->'intervals'->'evening'->>'target'='2';
  assert result->'settings'->'days'->(d+1)::text->>'target'='4';
  assert result->'settings'->'days'->(d+2)::text->>'target'='3';
  assert result->'settings'->'days'->(d+2)::text->'intervals'->'extra'->>'target'='1';
  perform public.save_department_schedule_settings(hall,base,jsonb_set(rules,'{ordinary,target}','2'));
  assert (public.period_settings(hp)->'settings'->>'cutoff')='00:00';
  begin
    perform public.save_period_settings(hp,snapshot,jsonb_build_object('ranges',jsonb_build_array(
      jsonb_build_object('from',d,'through',d+1,'values','{}'::jsonb),
      jsonb_build_object('from',d+1,'through',d+2,'values','{}'::jsonb))));
    raise exception 'Overlapping exceptions accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.publish_department_schedule(hp,'[]',null,gen_random_uuid(),null,null);
    raise exception 'Stale period settings accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.save_venue_schedule_settings(branch,null,'{}');
    raise exception 'Manager changed privileged venue settings';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',moderator,'session_id',moderator)::text,true);
  perform public.save_venue_schedule_settings(branch,(public.venue_schedule_settings(branch)->>'revision')::bigint,
    '{"opening":"10:00","closing":"00:00","timezone":"Asia/Bishkek","cutoff":"01:00","peak_weekdays":[4,5,6,7]}');
  assert public.venue_schedule_settings(branch)->>'cutoff'='01:00';
  perform set_config('request.jwt.claims',jsonb_build_object('sub',manager,'session_id',manager)::text,true);
  assert public.period_settings(hp)->'settings'->>'cutoff'='00:00';
  closed_period:=public.create_department_period(hall,'Закрытый период',d+10,d+11);
  begin
    perform public.publish_department_schedule(closed_period,'[]',null,gen_random_uuid(),null,null);
    raise exception 'Unfilled schedule accepted';
  exception when invalid_parameter_value then null; end;
  closed_revision:=public.save_period_settings(closed_period,null,'{"default":{"closed":true}}');
  closed_version:=public.publish_department_schedule(closed_period,'[]',null,token,null,closed_revision);
  assert closed_version=public.publish_department_schedule(closed_period,'[]',null,token,null,closed_revision);
  assert (select count(*) from public.schedule_versions where period_id=closed_period)=1;
  assert (select venue_closed and period_settings_revision=closed_revision from public.schedule_versions where id=closed_version);
  assert not exists(select from public.assignments where version_id=closed_version);
  assert not exists(select from public.task_items where version_id=closed_version);
  assert not exists(select from public.zone_assignments where version_id=closed_version);
  reset role;
  insert into public.task_items(version_id,day,shift,title,user_id,done,completed_at,assignment_mode)
    values(closed_version,d+10,'д','Completed fixture',hall_staff,true,clock_timestamp(),'manual')
    returning id into done_copy;
  set local role authenticated;
  previous_closed:=closed_version;
  closed_version:=public.publish_department_schedule(closed_period,'[]',previous_closed,gen_random_uuid(),null,closed_revision);
  assert (select count(*) from public.task_items where version_id=closed_version and
    origin_task_id=done_copy and done and user_id=hall_staff and completed_at is not null)=1;
  assert (select count(*) from public.task_items where version_id=previous_closed and id=done_copy)=1;
  reset role;
  insert into public.schedule_versions(period_id,created_by) values(closed_period,manager) returning id into previous_closed;
  insert into public.task_items(version_id,day,shift,title,user_id,assignment_mode)
    values(previous_closed,d+10,'д','Protected fixture',hall_staff,'manual');
  set local role authenticated;
  begin
    perform public.publish_department_schedule(closed_period,'[]',previous_closed,gen_random_uuid(),null,closed_revision);
    raise exception 'Protected work silently cleared';
  exception when sqlstate 'PT409' then null; end;
  assert (select count(*) from public.schedule_versions where period_id=closed_period)=3;
  perform public.set_department_capability(hall,hall_staff,'schedule.prepare',true);
  assert (select count(*) from public.periods where id in(hp,bp))=2;
  reset role;
  insert into public.schedule_versions(period_id,created_by) values(hp,manager) returning id into hv;
  insert into public.schedule_versions(period_id,created_by) values(bp,manager) returning id into bv;
  assert (select period_settings_revision from public.schedule_versions where id=hv)=snapshot;
  assert (select period_settings_revision from public.schedule_versions where id=bv) is not null;
  select closes_at into closes from public.task_operating_window(hv,d,hall_staff);
  assert ((d+1)+time '00:00') at time zone 'Asia/Bishkek'=closes;
  assert ((d+time '23:59') at time zone 'Asia/Bishkek') < closes;
  assert not ((((d+1)+time '00:00') at time zone 'Asia/Bishkek') < closes);
  begin
    insert into public.assignments(version_id,day,shift,user_id) values(hv,d,'д',bar_staff);
    raise exception 'Cross-department assignment accepted';
  exception when invalid_parameter_value then null; end;
  insert into public.assignments(version_id,day,shift,user_id) values (hv,d,'д',hall_staff),(bv,d,'д',bar_staff);
  insert into public.task_items(version_id,day,shift,title,user_id) values(hv,d-20,'д','Истёкшая задача',hall_staff)
    returning id into task_id;
  set constraints all immediate;
  assert not exists(select from public.portal_notifications where recipient=hall_staff and event_key='schedule:'||bv);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',hall_staff,'session_id',hall_staff)::text,true);
  set local role authenticated;
  assert (select count(*) from public.periods where id in(hp,bp))=1;
  assert public.has_department_capability(hall,'schedule.prepare');
  assert not public.has_department_capability(bar,'schedule.prepare');
  assert not public.version_department_access(bv);
  assert (select count(*) from public.assignments where version_id in(hv,bv))=1;
  assert not exists(select from public.branch_directory() where id=bar_staff);
  assert not exists(select from public.branch_revisions where branch_id=branch);
  assert not exists(select from public.staff_active_tasks() where id=task_id);
  begin
    perform public.complete_task(task_id,true);
    raise exception 'Staff completed an expired task';
  exception when insufficient_privilege then null; end;
  begin
    perform assignment_mode from public.task_items where id=task_id;
    raise exception 'Staff selected private provenance';
  exception when insufficient_privilege then null; end;
  begin
    perform public.manager_task_assignments(hv,d);
    raise exception 'Staff accessed manager metadata';
  exception when insufficient_privilege then null; end;
end $$;
rollback;

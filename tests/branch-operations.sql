begin;
set local plpgsql.check_asserts=on;
do $$
declare org uuid; branch uuid; neighboring uuid; other_org uuid; foreign_branch uuid;
  admin_id uuid:=gen_random_uuid(); worker_a uuid:=gen_random_uuid(); worker_b uuid:=gen_random_uuid();
  revision bigint; published bigint; p bigint; service_day date:=current_date+12; request_id uuid:=gen_random_uuid();
  night text:='s-11111111111111111111111111111111';
  second_type text:='s-22222222222222222222222222222222';
  config jsonb; roster jsonb; initial_zone text; other_zone text; streak_revision bigint;
  one_off bigint; released_one_off bigint; day_today date:=(now() at time zone 'Asia/Bishkek')::date;
  template jsonb; assigned_task bigint;
  rotation_day date:=current_date+35; timings timestamptz;
  required_worker jsonb; manual_ids bigint[];
  first_task_user uuid; first_zone_code text; round_day date;
begin
  insert into public.organizations(name) values('Custom service fixture') returning id into org;
  insert into public.organizations(name) values('Other service fixture') returning id into other_org;
  insert into public.branches(organization_id,name) values(org,'Custom layout') returning id into branch;
  insert into public.branches(organization_id,name) values(org,'Neighbor') returning id into neighboring;
  insert into public.branches(organization_id,name) values(other_org,'Foreign') returning id into foreign_branch;
  assert not exists(select from public.zone_definitions where branch_id=branch);
  insert into public.organization_modules values(org,'schedule',true),(org,'zones',true),(org,'tasks',true);
  insert into auth.users(id) values(admin_id),(worker_a),(worker_b);
  insert into auth.sessions(id,user_id) values(admin_id,admin_id),(worker_a,worker_a),(worker_b,worker_b);
  insert into public.profiles(id,name,role) values(admin_id,'Admin','staff'),(worker_a,'Worker A','staff'),(worker_b,'Worker B','staff');
  insert into public.branch_members values(org,branch,admin_id,'branch_admin',true),
    (org,neighboring,admin_id,'branch_admin',true),(org,branch,worker_a,'staff',true),(org,branch,worker_b,'staff',true);
  config := jsonb_build_object(
    'intervals','[{"id":"late","name":"After dark","minimum":1,"target":2}]'::jsonb,
    'shifts',jsonb_build_array(
      jsonb_build_object('id',night,'label','N','name','Night','start','22:00','end','03:15','active',true,'color','#99ddd1','intervals','["late"]'::jsonb),
      jsonb_build_object('id',second_type,'label','L','name','Late','start','19:45','end','23:30','active',true,'color','#99aaaa','intervals','["late"]'::jsonb)),
    'spaces','[{"id":"hall","name":"Hall","items":["window","counter"],"active":true,"seasonal":false},{"id":"roof","name":"Roof","items":["north"],"active":false,"seasonal":true}]'::jsonb,
    'zones','[{"id":"z-window","name":"Window","space":"hall","items":["window"]},{"id":"z-counter","name":"Counter","space":"hall","items":["counter"]},{"id":"z-roof","name":"Roof","space":"roof","items":["north"]}]'::jsonb,
    'schemes','[{"interval":"late","zones":["z-window"]},{"interval":"late","zones":["z-window","z-counter"]}]'::jsonb,
    'rules','{"maxDays":5,"maxConsecutive":3,"daysOff":0,"wishes":"preferred","overlap":false,"balance":true,"transitions":[]}'::jsonb
  );
  execute 'set local role authenticated';
  perform set_config('request.jwt.claims',jsonb_build_object('sub',admin_id,'session_id',admin_id)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  begin
    perform public.save_branch_operations(jsonb_set(config,'{schemes,1,zones}','["z-window","z-window"]'),null);
    raise exception 'Duplicate zone accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.save_branch_operations(jsonb_set(config,'{task_policy}','{"minimum":3,"target":1,"rules":[]}'),null);
    raise exception 'Invalid future task limits accepted';
  exception when invalid_parameter_value then null; end;
  revision:=public.save_branch_operations(config,null);
  assert public.branch_operations()#>'{operations,shifts}'=config->'shifts';
  insert into public.periods(name,start_date,end_date) values('Custom fixture',service_day,service_day) returning id into p;
  roster:=jsonb_build_array(jsonb_build_object('user_id',worker_a,'day',service_day,'shift',night),
    jsonb_build_object('user_id',worker_b,'day',service_day,'shift',second_type));
  published:=public.publish_schedule_once(p,roster,null,request_id,revision);
  assert (select service_snapshot->'shifts'->0->>'end' from public.schedule_versions where id=published)='03:15';
  assert (select count(distinct zone_code) from public.zone_assignments where version_id=published)=2;
  select zone_code into initial_zone from public.zone_assignments where version_id=published and user_id=worker_a;
  select zone_code into other_zone from public.zone_assignments where version_id=published and user_id=worker_b;
  perform public.assign_service_zone(published,service_day,'late',worker_a,other_zone,initial_zone,worker_b);
  assert (select zone_code from public.zone_assignments where version_id=published and user_id=worker_b)=initial_zone;
  perform public.assign_service_zone(published,service_day,'late',worker_a,'z-roof',other_zone,null);
  assert (select zone_code from public.zone_assignments where version_id=published and user_id=worker_a)='z-roof';
  roster:=jsonb_build_array(roster->0);
  begin
    perform public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
    raise exception 'Inactive protected zone should stop publication';
  exception when sqlstate 'PT409' then null;
  end;
  perform public.assign_service_zone(published,service_day,'late',worker_a,other_zone,'z-roof',null);
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  assert (select zone_code from public.zone_assignments where version_id=published)=other_zone;
  assert not exists(select from public.zone_assignments where zone_code='z-roof');

  -- Simulate a revision saved before removal of the consecutive-day rule.
  reset role;
  insert into public.branch_settings_versions(branch_id,created_by,settings)
    values(branch,admin_id,jsonb_build_object('operations',
      jsonb_set(config,'{rules,maxConsecutive}','1')))
    returning branch_settings_versions.revision into streak_revision;
  set local role authenticated;
  assert public.branch_operations()#>'{operations,rules,maxConsecutive}' is null;
  insert into public.periods(name,start_date,end_date)
    values('Consecutive days fixture',service_day+2,service_day+3) returning id into p;
  roster:=jsonb_build_array(
    jsonb_build_object('user_id',worker_a,'day',service_day+2,'shift',night),
    jsonb_build_object('user_id',worker_a,'day',service_day+3,'shift',night));
  published:=public.publish_schedule_once(p,roster,null,gen_random_uuid(),streak_revision);
  assert (select count(*) from public.assignments where version_id=published)=2;
  revision:=public.save_branch_operations(config #- '{rules,maxConsecutive}',streak_revision);
  reset role;
  assert (select settings#>>'{operations,rules,maxConsecutive}' from public.branch_settings_versions
    where branch_id=branch and branch_settings_versions.revision=streak_revision)='1';
  assert (select settings#>'{operations,rules,maxConsecutive}' from public.branch_settings_versions
    where branch_id=branch order by branch_settings_versions.revision desc limit 1) is null;
  set local role authenticated;

  revision:=public.save_task_configuration(revision,jsonb_build_object(
    'title','Closing stock','description','Record stock before leaving',
    'active',true,'shifts',jsonb_build_array(night),'mode','auto',
    'frequency','daily','executors',2,'required',true,'priority',10,'conditions','[]'::jsonb),null);
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  perform public.generate_tasks_for_version(published);
  assert (select count(*) from public.task_items where version_id=published and template_id is not null)=2;
  assert (select count(*) from public.task_items where version_id=published and user_id=worker_a)=2;
  assert (select count(*) from public.task_items where version_id=published and description='Record stock before leaving')=2;
  assert public.generate_tasks_for_version(published)=0;
  one_off:=public.manage_task(published,null,service_day+2,night,'One off','Description',worker_a,null);
  assert (select count(*) from public.task_assignment_history where branch_id=branch and title='One off')=1;
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  assert (select count(*) from public.task_items where version_id=published)=3;
  assert (select count(*) from public.task_assignment_history where branch_id=branch and title='One off')=1;
  roster:=jsonb_set(roster,'{0,user_id}',to_jsonb(worker_b));
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  assert (select count(*) from public.task_items where version_id=published and day=service_day+2 and user_id=worker_b)=1;
  assert (select user_id=worker_a and m.issue is not null from public.task_items q
    join public.manager_task_assignments(published,service_day+2) m on m.id=q.id
    where version_id=published and origin_task_id=one_off);
  assert (select user_id=worker_a from public.task_items where id=one_off);

  insert into public.periods(name,start_date,end_date) values('Today tasks fixture',day_today,day_today) returning id into p;
  roster:=jsonb_build_array(jsonb_build_object('user_id',worker_a,'day',day_today,'shift',night));
  published:=public.publish_schedule_once(p,roster,null,gen_random_uuid(),revision);
  select id into assigned_task from public.task_items where version_id=published and user_id=worker_a;
  assert assigned_task is not null;
  assert (select source from public.manager_task_assignments(published,day_today) where id=assigned_task)='automatic';
  perform public.manage_task(published,assigned_task,null,null,null,null,worker_a,worker_a);
  assert (select source from public.manager_task_assignments(published,day_today) where id=assigned_task)='manual';
  perform public.release_task_assignment(published,assigned_task,worker_a);
  assert exists(select from public.task_assignment_history where task_id=assigned_task
    and previous_source='manual' and source='automatic' and actor_id=admin_id);
  released_one_off:=public.manage_task(published,null,day_today,night,'Released one off','Description',worker_a,null);
  perform public.release_task_assignment(published,released_one_off,worker_a);
  template:=public.branch_operations()#>'{operations,task_policy,rules,0}';
  perform set_config('request.jwt.claims',jsonb_build_object('sub',worker_a,'session_id',worker_a)::text,true);
  assert not exists(select from pg_catalog.pg_publication_tables
    where pubname='supabase_realtime' and schemaname='public'
      and tablename not in ('branch_revisions','portal_notifications'));
  assert (select count(*) from public.task_items where version_id=published)=2;
  assert not exists(select from public.task_assignment_history);
  assert not exists(select from public.zone_assignment_history);
  assert not exists(select from jsonb_array_elements(public.portal_notification_inbox(true)->'items') n
    where n ?| array['source','assignment_source','assignment_mode','previous_source','actor_id']
      or coalesce(n->>'title','') ~* 'вручную|автоназначение|legacy_unknown'
      or coalesce(n->>'body','') ~* 'вручную|автоназначение|legacy_unknown');
  begin perform assignment_mode from public.task_items; raise exception 'Staff read task source';
  exception when insufficient_privilege then null; end;
  begin perform assignment_issue from public.task_items; raise exception 'Staff read administrative reason';
  exception when insufficient_privilege then null; end;
  begin perform assignment_source from public.zone_assignments; raise exception 'Staff read zone source';
  exception when insufficient_privilege then null; end;
  begin perform public.manager_task_assignments(published,day_today); raise exception 'Staff called task metadata RPC';
  exception when insufficient_privilege then null; end;
  begin perform public.manager_zone_assignments(published,day_today); raise exception 'Staff called zone metadata RPC';
  exception when insufficient_privilege then null; end;
  begin perform public.release_task_assignment(published,assigned_task,worker_a); raise exception 'Staff released task';
  exception when insufficient_privilege then null; end;
  begin perform public.release_zone_assignment(published,day_today,'late',worker_a,'z-window'); raise exception 'Staff released zone';
  exception when insufficient_privilege then null; end;
  perform public.complete_task(assigned_task,true);
  perform public.complete_task(released_one_off,true);
  assert (select completed_at is not null from public.task_items where id=assigned_task);
  begin perform public.save_task_configuration(revision,template,null); raise exception 'Staff changed a template';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',admin_id,'session_id',admin_id)::text,true);
  revision:=public.save_task_configuration(revision,template||'{"active":false,"title":"Archived stock"}'::jsonb,null);
  roster:=jsonb_set(roster,'{0,user_id}',to_jsonb(worker_b));
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  assert (select user_id=worker_a and done and completed_at is not null and title='Closing stock' from public.task_items
    where version_id=published and origin_task_id=assigned_task);
  assert public.generate_tasks_for_version(published)=0;
  reset role;
  assert (select closes_at=((day_today+1)+time '03:15') at time zone 'Asia/Bishkek'
    from public.task_operating_window(published,day_today,worker_b));
  assert public.task_rule_applies('{"frequency":"weekly","weekdays":[1,3]}','2026-12-09');
  assert not public.task_rule_applies('{"frequency":"weekly","weekdays":[1,3]}','2026-12-10');
  assert public.task_rule_applies('{"frequency":"dates","dates":["2026-12-23"]}','2026-12-23');
  assert not public.task_rule_applies('{"frequency":"dates","dates":["2026-12-23"]}','2026-12-24');
  assert public.task_rule_applies('{"frequency":"interval","anchor":"2026-12-09","every":7}','2026-12-23');
  assert not public.task_rule_applies('{"frequency":"interval","anchor":"2026-12-09","every":7}','2026-12-08');
  assert not public.task_condition_matches('{"attribute":"declared_gender","value":"ж"}',worker_a,night,config);
  assert public.match_assignment_slots(
    '{"flex":["required","extra"],"narrow":["required"]}',array['flex','narrow'])
    = '{"required":"narrow","extra":"flex"}'::jsonb;
  assert public.match_assignment_slots(
    '{"flex":["required","extra"],"narrow":["required"]}',array['narrow','flex'])
    = '{"required":"narrow","extra":"flex"}'::jsonb;
  set local role authenticated;

  template:=(template-'template_id')||jsonb_build_object('active',true,'title','Flexible rotation',
    'shifts',jsonb_build_array(night,second_type));
  required_worker:=jsonb_build_array(jsonb_build_object('attribute','member','strength','required','value',worker_b));
  revision:=public.save_task_configuration(revision,template,1);
  revision:=public.save_task_configuration(revision,template||jsonb_build_object(
    'title','Constrained rotation','conditions',required_worker),null);
  insert into public.periods(name,start_date,end_date) values('Rotation fixture',rotation_day,rotation_day+4) returning id into p;
  select jsonb_agg(jsonb_build_object('user_id',crew,'day',rotation_day+offset_day,'shift',night))
  into roster from unnest(array[0,1,3,4]) offset_day cross join unnest(array[worker_a,worker_b]) crew;
  -- Set the minimum to zero on the day off while keeping two workers on workdays.
  config:=public.branch_operations()->'operations';
  config:=jsonb_set(config,'{intervals,0,exceptions}',jsonb_build_array(
    jsonb_build_object('day',rotation_day+2,'minimum',0,'target',0)));
  revision:=public.save_branch_operations(config,revision);
  timings:=clock_timestamp();
  published:=public.publish_schedule_once(p,roster,null,gen_random_uuid(),revision);
  raise notice 'Rotation fixture publication: % ms',round(extract(epoch from clock_timestamp()-timings)*1000,2);
  assert (select count(*)=10 from public.task_items where version_id=published);
  assert (select count(*)=2 from public.task_items q join public.manager_task_assignments(published,rotation_day+2) m on m.id=q.id
    where version_id=published and day=rotation_day+2 and user_id is null and m.issue is not null);
  assert (select count(*)=4 from public.task_items where version_id=published and user_id=worker_a);
  assert (select count(*)=4 from public.task_items where version_id=published and user_id=worker_b and title='Constrained rotation');
  assert (select count(*)=4 and count(distinct zone_code)=2 from public.zone_assignments
    where version_id=published and user_id=worker_a);
  assert (select array_agg(zone_code order by day) from public.zone_assignments
    where version_id=published and user_id=worker_a) in (
      array['z-window','z-counter','z-window','z-counter'],array['z-counter','z-window','z-counter','z-window']);
  manual_ids:=public.create_manual_task(published,rotation_day,night,'Two staff','Both assigned',array[worker_a,worker_b]);
  assert cardinality(manual_ids)=2;
  reset role;
  assert (select count(distinct manual_group_id)=1 from public.task_items where id=any(manual_ids));
  set local role authenticated;
  timings:=clock_timestamp();
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  raise notice 'Rotation fixture unchanged republication: % ms',round(extract(epoch from clock_timestamp()-timings)*1000,2);
  assert (select count(*)=2 from public.task_items where version_id=published and origin_task_id=any(manual_ids));

  select r into template from jsonb_array_elements(public.branch_operations()#>'{operations,task_policy,rules}') r
    where r->>'title'='Constrained rotation';
  revision:=public.save_task_configuration(revision,template||'{"conditions":[]}',null);
  foreach round_day in array array[rotation_day+8,rotation_day+10] loop
    insert into public.periods(name,start_date,end_date) values('Cross-period rotation',round_day,round_day) returning id into p;
    select jsonb_agg(jsonb_build_object('user_id',crew,'day',round_day,'shift',night))
    into roster from unnest(array[worker_b,worker_a]) crew;
    published:=public.publish_schedule_once(p,roster,null,gen_random_uuid(),revision);
    if first_task_user is null then
      select user_id into strict first_task_user from public.task_items where version_id=published and title='Flexible rotation';
      select zone_code into strict first_zone_code from public.zone_assignments where version_id=published and user_id=worker_a;
    else
      assert (select user_id<>first_task_user from public.task_items where version_id=published and title='Flexible rotation');
      assert (select zone_code<>first_zone_code from public.zone_assignments where version_id=published and user_id=worker_a);
    end if;
  end loop;

  perform set_config('request.headers',jsonb_build_object('x-branch-id',neighboring)::text,true);
  assert public.branch_operations()->>'operations' is null;
  begin perform public.manager_task_assignments(published,day_today); raise exception 'Cross-branch task sources';
  exception when insufficient_privilege then null; end;
  begin perform public.manager_zone_assignments(published,day_today); raise exception 'Cross-branch zone sources';
  exception when insufficient_privilege then null; end;
  assert not exists(select from public.task_assignment_history);
  assert not exists(select from public.zone_assignment_history);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',foreign_branch)::text,true);
  begin perform public.save_branch_operations(config,null); raise exception 'Cross-tenant write';
  exception when insufficient_privilege then null; end;
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',worker_a,'session_id',worker_a)::text,true);
  assert public.branch_operations()#>'{operations,rules}' is null;
  assert public.branch_operations()#>'{operations,intervals,0,minimum}' is null;
  begin perform public.save_branch_operations(config,revision); raise exception 'Staff write';
  exception when insufficient_privilege then null; end;
end $$;

-- Existing B4 definitions and swap continue to use the legacy distribution.
reset role;
do $$
declare org constant uuid:='b4000000-0000-4000-8000-000000000001';
  branch constant uuid:='b4000000-0000-4000-8000-000000000004';
  admin_id uuid:=gen_random_uuid(); users uuid[]:=array[gen_random_uuid(),gen_random_uuid(),gen_random_uuid()];
  person uuid; expected_rev bigint; published bigint; period_id bigint;
  roster jsonb; day_value date:=current_date+16; first_zone text; second_zone text;
begin
  foreach person in array (users||admin_id) loop
    insert into auth.users(id) values(person);
    insert into auth.sessions(id,user_id) values(person,person);
    insert into public.profiles(id,name,role) values(person,'B4 fixture','staff');
    insert into public.branch_members values(org,branch,person,
      case when person=admin_id then 'branch_admin' else 'staff' end,true);
  end loop;
  insert into public.zone_definitions(branch_id,code,title,tables_label)
  values(branch,'hall3_1','Hall 1','1'),(branch,'hall3_2','Hall 2','2'),(branch,'hall3_3','Hall 3','3')
  on conflict do nothing;
  insert into public.task_templates(branch_id,title,morning_days)
  select branch,'B4 workload fixture '||n,array[extract(isodow from day_value)::smallint]
  from generate_series(1,4) n;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',admin_id,'session_id',admin_id)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  execute 'set local role authenticated';
  insert into public.periods(name,start_date,end_date) values('B4 fixture',day_value,day_value)
    returning id into period_id;
  expected_rev := (public.get_branch_staffing()->>'revision')::bigint;
  select jsonb_agg(jsonb_build_object('user_id',uid,'day',day_value,'shift','у')) into roster from unnest(users) uid;
  published:=public.publish_schedule_once(period_id,roster,null,gen_random_uuid(),expected_rev);
  assert (select array_agg(zone_code order by zone_code) from public.zone_assignments where version_id=published)
    =array['hall3_1','hall3_2','hall3_3'], format('B4 hall zones: %s',
      (select array_agg(zone_code order by zone_code) from public.zone_assignments where version_id=published));
  assert (select count(*)=4 and count(distinct user_id)=3 from public.task_items
    where version_id=published and title like 'B4 workload fixture %');
  select zone_code into first_zone from public.zone_assignments where version_id=published and user_id=users[1];
  select zone_code into second_zone from public.zone_assignments where version_id=published and user_id=users[2];
  perform public.swap_employee_zones(published,day_value,'morning',users[1],users[2],first_zone,second_zone);
  assert (select zone_code from public.zone_assignments where version_id=published and user_id=users[1])=second_zone;
  assert (select count(*) from public.manager_zone_assignments(published,day_value) where source='manual')=2;
  assert (select count(*) from public.zone_assignment_history where version_id=published
    and previous_source='automatic' and source='manual' and actor_id=admin_id)=2;
  perform public.release_zone_assignment(published,day_value,'morning',users[1],second_zone);
  assert (select count(*) from public.manager_zone_assignments(published,day_value) where source='manual')=1;
  published:=public.publish_schedule_once(period_id,roster,published,gen_random_uuid(),expected_rev);
  assert (select count(*) from public.manager_zone_assignments(published,day_value) where source='manual')=1;
  execute 'reset role';
end $$;
rollback;

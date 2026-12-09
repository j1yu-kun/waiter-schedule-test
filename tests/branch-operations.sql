begin;
set local plpgsql.check_asserts=on;
do $$
declare org uuid; branch uuid; neighboring uuid; other_org uuid; foreign_branch uuid;
  admin_id uuid:=gen_random_uuid(); worker_a uuid:=gen_random_uuid(); worker_b uuid:=gen_random_uuid();
  revision bigint; published bigint; p bigint; service_day date:=current_date+12; request_id uuid:=gen_random_uuid();
  night text:='s-11111111111111111111111111111111';
  second_type text:='s-22222222222222222222222222222222';
  config jsonb; roster jsonb; initial_zone text; other_zone text;
begin
  insert into public.organizations(name) values('Custom service fixture') returning id into org;
  insert into public.organizations(name) values('Other service fixture') returning id into other_org;
  insert into public.branches(organization_id,name) values(org,'Custom layout') returning id into branch;
  insert into public.branches(organization_id,name) values(org,'Neighbor') returning id into neighboring;
  insert into public.branches(organization_id,name) values(other_org,'Foreign') returning id into foreign_branch;
  assert not exists(select from public.zone_definitions where branch_id=branch);
  insert into public.organization_modules values(org,'schedule',true),(org,'zones',true);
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
  published:=public.publish_schedule_once(p,roster,published,gen_random_uuid(),revision);
  assert (select zone_code from public.zone_assignments where version_id=published)='z-window';
  assert (select count(*) from public.zone_assignments where zone_code='z-roof')=1;

  perform set_config('request.headers',jsonb_build_object('x-branch-id',neighboring)::text,true);
  assert public.branch_operations()->>'operations' is null;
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
  perform set_config('request.jwt.claims',jsonb_build_object('sub',admin_id,'session_id',admin_id)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  execute 'set local role authenticated';
  insert into public.periods(name,start_date,end_date) values('B4 fixture',day_value,day_value)
    returning id into period_id;
  expected_rev := (public.get_branch_staffing()->>'revision')::bigint;
  select jsonb_agg(jsonb_build_object('user_id',uid,'day',day_value,'shift','у')) into roster from unnest(users) uid;
  published:=public.publish_schedule_once(period_id,roster,null,gen_random_uuid(),expected_rev);
  assert (select array_agg(zone_code order by zone_code) from public.zone_assignments where version_id=published)
    =array['hall3_1','hall3_2','hall3_3'];
  select zone_code into first_zone from public.zone_assignments where version_id=published and user_id=users[1];
  select zone_code into second_zone from public.zone_assignments where version_id=published and user_id=users[2];
  perform public.swap_employee_zones(published,day_value,'morning',users[1],users[2],first_zone,second_zone);
  assert (select zone_code from public.zone_assignments where version_id=published and user_id=users[1])=second_zone;
  execute 'reset role';
end $$;
rollback;

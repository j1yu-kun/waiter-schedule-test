begin;
set local plpgsql.check_asserts=on;
do $$
declare org uuid; branch uuid; admin_id uuid:=gen_random_uuid(); staff uuid[]; uid uuid;
  early constant text:='s-11111111111111111111111111111111';
  late constant text:='s-22222222222222222222222222222222';
  start_day date:=(now() at time zone 'Asia/Bishkek')::date+100;
  config jsonb; zones jsonb; revision bigint; period_id bigint; version bigint; round int;
  roster jsonb; payload jsonb; start_at timestamptz; plan json; i int; service_day date;
begin
  insert into public.organizations(name) values('Synthetic service volume') returning id into org;
  insert into public.branches(organization_id,name) values(org,'Eight employees per day') returning id into branch;
  insert into public.organization_modules values(org,'schedule',true),(org,'zones',true),(org,'tasks',true);
  select array_agg(gen_random_uuid()) into staff from generate_series(1,12);
  foreach uid in array staff||admin_id loop
    insert into auth.users(id) values(uid);
    insert into auth.sessions(id,user_id) values(uid,uid);
    insert into public.profiles(id,name,role) values(uid,'Synthetic user','staff');
    insert into public.branch_members values(org,branch,uid,case when uid=admin_id then 'branch_admin' else 'staff' end,true);
  end loop;
  select jsonb_agg(jsonb_build_object('id','zone-'||j,'name','Zone '||j,
    'space',case when j=4 then 'roof' else 'hall' end,'items',jsonb_build_array(j::text)) order by j)
  into zones from generate_series(1,4) j;
  config:=jsonb_build_object(
    'intervals','[{"id":"opening","name":"Opening","minimum":4,"target":4},{"id":"closing","name":"Closing","minimum":4,"target":4}]'::jsonb,
    'shifts',jsonb_build_array(
      jsonb_build_object('id',early,'label','E','name','Early','start','09:00','end','16:00','active',true,'color','#99ddd1','intervals','["opening"]'::jsonb),
      jsonb_build_object('id',late,'label','L','name','Late','start','16:00','end','23:00','active',true,'color','#99aaaa','intervals','["closing"]'::jsonb)),
    'spaces','[{"id":"hall","name":"Hall","items":["1","2","3"],"active":true,"seasonal":false},{"id":"roof","name":"Roof","items":["4"],"active":true,"seasonal":true}]'::jsonb,
    'zones',zones,'schemes','[{"interval":"opening","zones":["zone-1","zone-2","zone-3","zone-4"]},{"interval":"closing","zones":["zone-1","zone-2","zone-3","zone-4"]},{"interval":"opening","zones":["zone-1","zone-2","zone-3"]},{"interval":"closing","zones":["zone-1","zone-2","zone-3"]}]'::jsonb,
    'rules','{"maxDays":7,"daysOff":0,"wishes":"ignore","overlap":false,"balance":true,"transitions":[]}'::jsonb);
  execute 'set local role authenticated';
  perform set_config('request.jwt.claims',jsonb_build_object('sub',admin_id,'session_id',admin_id)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  revision:=public.save_branch_operations(config,null);
  for i in 1..12 loop
    payload:=jsonb_build_object('title','Daily task '||i,'description','', 'shifts',jsonb_build_array(case when i<=6 then early else late end),
      'mode','auto','frequency','daily','executors',1,'priority',0,'active',true,'required',true,'conditions','[]'::jsonb);
    revision:=public.save_task_configuration(revision,payload,1);
  end loop;
  for round in 0..1 loop
    insert into public.periods(name,start_date,end_date) values('Volume period '||round,start_day+28*round,start_day+28*round+27)
      returning id into period_id;
    select jsonb_agg(jsonb_build_object('user_id',staff[j],'day',start_day+28*round+d,'shift',case when j<=4 then early else late end))
      into roster from generate_series(0,27) d cross join generate_series(1,8) j;
    start_at:=clock_timestamp();
    version:=public.publish_schedule_once(period_id,roster,null,gen_random_uuid(),revision);
    raise notice 'Volume period % publication: % ms',round,round(extract(epoch from clock_timestamp()-start_at)*1000,2);
    assert (select count(*) from public.task_items where version_id=version)=336;
    assert (select count(*) from public.zone_assignments where version_id=version)=224;
    assert (select count(distinct zone_code) from public.zone_assignments
      where version_id=version and user_id=staff[1] and day<start_day+28*round+4)=4;
    assert (select zone_code from public.zone_assignments where version_id=version and user_id=staff[1] and day=start_day+28*round)=
      (select zone_code from public.zone_assignments where version_id=version and user_id=staff[1] and day=start_day+28*round+4);
  end loop;
  start_at:=clock_timestamp();
  version:=public.publish_schedule_once(period_id,roster,version,gen_random_uuid(),revision);
  raise notice 'Volume unchanged republication: % ms',round(extract(epoch from clock_timestamp()-start_at)*1000,2);
  select jsonb_agg(case when r->>'user_id'=staff[1]::text and (r->>'day')::date=start_day+28 then
    jsonb_set(r,'{user_id}',to_jsonb(staff[9])) else r end)
    into roster from jsonb_array_elements(roster) r;
  start_at:=clock_timestamp();
  version:=public.publish_schedule_once(period_id,roster,version,gen_random_uuid(),revision);
  raise notice 'Volume publication with one worker replaced: % ms',round(extract(epoch from clock_timestamp()-start_at)*1000,2);
  assert (select count(*) from public.task_items where version_id=version and day=start_day+28 and user_id=staff[9])>=1;
  execute format('explain (analyze, buffers, format json) select id,title,user_id from public.task_items where version_id=%s and day=%L order by id',
    version,start_day+28) into plan;
  raise notice 'Volume task calendar plan %, indexes %; planning % ms; execution % ms',
    plan#>>'{0,Plan,Node Type}',jsonb_path_query_array(plan::jsonb,'$.**."Index Name"'),
    plan#>>'{0,Planning Time}',plan#>>'{0,Execution Time}';
  execute 'explain (analyze, buffers, format json) select title,day,member from public.task_assignment_history order by id desc limit 100' into plan;
  raise notice 'Volume journal plan %, indexes %; planning % ms; execution % ms',
    plan#>>'{0,Plan,Node Type}',jsonb_path_query_array(plan::jsonb,'$.**."Index Name"'),
    plan#>>'{0,Planning Time}',plan#>>'{0,Execution Time}';
  config:=public.branch_operations()->'operations';
  for i in 3..4 loop
    service_day:=start_day+60+i;
    config:=jsonb_set(config,'{spaces,1,active}',to_jsonb(i=4));
    payload:=jsonb_build_array(jsonb_build_object('day',service_day,'minimum',i,'target',i));
    config:=jsonb_set(jsonb_set(config,'{intervals,0,exceptions}',payload),'{intervals,1,exceptions}',payload);
    revision:=public.save_branch_operations(config,revision);
    insert into public.periods(name,start_date,end_date) values('Season fixture '||i,service_day,service_day)
      returning id into period_id;
    select jsonb_agg(jsonb_build_object('user_id',staff[j],'day',service_day,'shift',case when j<=4 then early else late end))
      into roster from generate_series(1,8) j where i=4 or j not in (4,8);
    version:=public.publish_schedule_once(period_id,roster,null,gen_random_uuid(),revision);
    assert (select count(*) from public.zone_assignments where version_id=version)=2*i;
    assert (select count(*) from public.zone_assignments where version_id=version and zone_code='zone-4')=
      case when i=4 then 2 else 0 end;
  end loop;
end $$;
rollback;

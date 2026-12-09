begin;
set local plpgsql.check_asserts=on;
do $$
declare org uuid; branch uuid; actor uuid:=gen_random_uuid(); staff uuid[]; uid uuid; d date:=current_date+20;
  p bigint; next_period bigint; legacy bigint; converted bigint; following bigint; revision bigint;
  a text; b text; expected text; split_zone text; payload jsonb; config jsonb; zone_ids jsonb; amended bigint;
  rotation_snapshot jsonb;
  start_at timestamptz;
begin
  insert into public.organizations(name) values('Zone transition fixture') returning id into org;
  insert into public.branches(organization_id,name) values(org,'Legacy zone layout fixture') returning id into branch;
  insert into public.organization_modules values(org,'schedule',true),(org,'zones',true),(org,'tasks',true);
  select array_agg(gen_random_uuid()) into staff from generate_series(1,4);
  foreach uid in array staff||actor loop
    insert into auth.users(id) values(uid);
    insert into auth.sessions(id,user_id) values(uid,uid);
    insert into public.profiles(id,name,role) values(uid,'Transition fixture employee','staff');
    insert into public.branch_members values(org,branch,uid,case when uid=actor then 'branch_admin' else 'staff' end,true);
  end loop;
  insert into public.zone_definitions(branch_id,code,title,tables_label)
  select branch,code,coalesce((select z.title from public.zone_definitions z
      where z.branch_id='b4000000-0000-4000-8000-000000000004' and z.code=source.code),code),
    coalesce((select z.tables_label from public.zone_definitions z
      where z.branch_id='b4000000-0000-4000-8000-000000000004' and z.code=source.code),label)
  from (values ('hall3_1','1'),('hall3_2','2'),('hall3_3','3'),('hall4_4','4'),('terrace_all','5')) source(code,label);
  insert into public.zone_presets(code,title,tables_label)
  select code,title,tables_label from public.zone_definitions z
  where z.branch_id=branch and not exists(select from public.zone_presets p where p.code=z.code);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',actor,'session_id',actor)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch)::text,true);
  set local role authenticated;
  insert into public.periods(name,start_date,end_date) values('Legacy edition',d,d) returning id into p;
  select jsonb_agg(jsonb_build_object('user_id',member,'day',d,'shift','у')) into payload
    from unnest(staff[1:3]) member;
  legacy:=public.publish_schedule_once(p,payload,null,gen_random_uuid(),null);
  select zone_code into strict a from public.zone_assignments where version_id=legacy and user_id=staff[1];
  select zone_code into strict b from public.zone_assignments where version_id=legacy and user_id=staff[2];
  perform public.swap_employee_zones(legacy,d,'morning',staff[1],staff[2],a,b);
  assert (select count(*) from jsonb_array_elements(public.branch_zone_catalog()))=5;
  assert (public.branch_zone_transition_risks(array['hall3_1','hall3_2'])#>>'{0,assignments}')::int=1;
  config:=jsonb_build_object(
    'intervals','[{"id":"morning","name":"Opening","minimum":0,"target":4}]'::jsonb,
    'shifts','[{"id":"у","name":"Early","label":"У","start":"","end":"","active":true,"color":"#dddddd","wish":"morning","intervals":["morning"]}]'::jsonb,
    'spaces','[{"id":"hall","name":"Hall","items":["1","2","3","4"],"active":true,"seasonal":false},{"id":"terrace","name":"Terrace","items":["5"],"active":false,"seasonal":true}]'::jsonb,
    'zones','[{"id":"hall3_1","name":"New title","space":"hall","items":["1"]},{"id":"hall3_2","name":"Second","space":"hall","items":["2"]},{"id":"hall3_3","name":"Third","space":"hall","items":["3"]},{"id":"hall4_4","name":"Fourth","space":"hall","items":["4"]},{"id":"terrace_all","name":"Terrace","space":"terrace","items":["5"]}]'::jsonb,
    'schemes','[{"interval":"morning","zones":["hall3_1","hall3_2","terrace_all"]},{"interval":"morning","zones":["hall3_1","hall3_2","hall3_3"]},{"interval":"morning","zones":["hall3_1","hall3_2","hall3_3","hall4_4"]}]'::jsonb,
    'rules','{"maxDays":7,"daysOff":0,"wishes":"ignore","overlap":false,"balance":true,"transitions":[]}'::jsonb);
  start_at:=clock_timestamp();
  revision:=public.save_branch_operations(config,null);
  converted:=public.publish_schedule_once(p,payload,legacy,gen_random_uuid(),revision);
  raise notice 'Zone transition save and first publication: % ms',round(extract(epoch from clock_timestamp()-start_at)*1000,2);
  reset role;
  assert (select count(*) from public.zone_assignments q join public.zone_definitions z
    on z.branch_id=q.branch_id and z.code=q.zone_code where q.version_id=converted and q.manual_override)=2;
  assert (select z.logical_id from public.zone_assignments q join public.zone_definitions z
    on z.branch_id=q.branch_id and z.code=q.zone_code where q.version_id=converted and q.user_id=staff[1])=b;
  assert (select zone_code from public.zone_assignments where version_id=legacy and user_id=staff[1])=b;
  assert exists(select from public.zone_definitions where branch_id=branch and code='hall3_1' and logical_id='hall3_1');
  assert exists(select from public.zone_definitions where branch_id=branch and code<>'hall3_1' and logical_id='hall3_1');
  set local role authenticated;

  insert into public.periods(name,start_date,end_date) values('Follow-on edition',d+1,d+1) returning id into next_period;
  select jsonb_agg(jsonb_build_object('user_id',member,'day',d+1,'shift','у')) into payload
    from unnest(staff[1:3]) member;
  following:=public.publish_schedule_once(next_period,payload,null,gen_random_uuid(),revision);
  expected:=case b when 'hall3_1' then 'hall3_2' when 'hall3_2' then 'hall3_3' else 'hall3_1' end;
  reset role;
  assert (select z.logical_id from public.zone_assignments q join public.zone_definitions z
    on z.branch_id=q.branch_id and z.code=q.zone_code where q.version_id=following and q.user_id=staff[1])=expected;
  set local role authenticated;
  assert (select count(*) from public.zone_assignments where version_id=following)=3;
  select jsonb_object_agg(user_id,zone_code) into rotation_snapshot
    from public.zone_assignments where version_id=following;
  following:=public.publish_schedule_once(next_period,payload,following,gen_random_uuid(),revision);
  assert (select jsonb_object_agg(user_id,zone_code) from public.zone_assignments
    where version_id=following)=rotation_snapshot;

  config:=public.branch_operations()->'operations';
  config:=jsonb_set(config,'{spaces,1,active}','true');
  revision:=public.save_branch_operations(config,revision);
  following:=public.publish_schedule_once(next_period,payload,following,gen_random_uuid(),revision);
  assert exists(select from public.zone_assignments q where q.version_id=following and q.zone_code like 'terrace_all%');
  config:=jsonb_set(config,'{spaces,1,active}','false');
  revision:=public.save_branch_operations(config,revision);
  select jsonb_agg(jsonb_build_object('user_id',member,'day',d+1,'shift','у')) into payload
    from unnest(staff) member;
  following:=public.publish_schedule_once(next_period,payload,following,gen_random_uuid(),revision);
  assert (select count(*) from public.zone_assignments where version_id=following)=4;

  config:=public.branch_operations()->'operations';
  config:=jsonb_set(jsonb_set(config,'{spaces,0,items}','["1","2","3","4","6"]'),
    '{zones,0,items}','["1","6"]');
  config:=jsonb_set(config,'{schemes,1,zones}','["hall3_2","hall3_1","hall3_3"]');
  revision:=public.save_branch_operations(config,revision);
  select jsonb_agg(jsonb_build_object('user_id',member,'day',d,'shift','у')) into payload from unnest(staff[1:3]) member;
  amended:=public.publish_schedule_once(p,payload,converted,gen_random_uuid(),revision);
  reset role;
  assert (select count(*) from public.zone_assignments old
    join public.zone_assignments fresh on fresh.user_id=old.user_id and fresh.version_id=amended
    join public.zone_definitions a on a.branch_id=old.branch_id and a.code=old.zone_code
    join public.zone_definitions b on b.branch_id=fresh.branch_id and b.code=fresh.zone_code
    where old.version_id=converted and a.logical_id=b.logical_id)=3;
  set local role authenticated;

  -- A split or merge requires separate IDs; replacing a protected zone blocks publication.
  config:=public.branch_operations()->'operations';
  zone_ids:=config->'zones';
  split_zone:='z-split-new';
  config:=jsonb_set(config,'{zones}',(select jsonb_agg(
    case when z->>'id'=b then z-'code'||jsonb_build_object('id',split_zone,'name','New zone') else z end)
    from jsonb_array_elements(zone_ids) z));
  config:=jsonb_set(config,'{schemes}',(select jsonb_agg(jsonb_set(s,'{zones}',
    (select jsonb_agg(case when id=b then split_zone else id end order by position)
      from jsonb_array_elements_text(s->'zones') with ordinality zones(id,position))))
    from jsonb_array_elements(config->'schemes') s));
  revision:=public.save_branch_operations(config,revision);
  select jsonb_agg(jsonb_build_object('user_id',member,'day',d,'shift','у')) into payload from unnest(staff[1:3]) member;
  begin
    perform public.publish_schedule_once(p,payload,amended,gen_random_uuid(),revision);
    raise exception 'Missing protected zone went unnoticed';
  exception when sqlstate 'PT409' then null; end;
  assert (select max(id) from public.schedule_versions where period_id=p)=amended;
  assert (select count(*) from public.zone_assignments where version_id=legacy)=3;
  assert (select count(*) from public.zone_assignments where version_id=converted)=3;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',staff[1],'session_id',staff[1])::text,true);
  begin perform public.branch_zone_catalog(); raise exception 'Staff read admin catalog';
  exception when insufficient_privilege then null; end;
  begin perform public.branch_zone_transition_risks('{}'); raise exception 'Staff read admin transition preview';
  exception when insufficient_privilege then null; end;
end $$;
rollback;

begin;
set local plpgsql.check_asserts=on;
do $$
declare
  org1 uuid; org2 uuid; branch_a uuid; branch_b uuid; branch_c uuid;
  admin_id uuid := gen_random_uuid(); staff_id uuid := gen_random_uuid();
  moderator_id uuid := gen_random_uuid(); platform_id uuid := gen_random_uuid();
  initial jsonb := '{"week":[[1,2,1,3],[1,2,1,3],[1,2,1,3],[1,2,1,3],[1,2,1,3],[1,2,1,3],[1,2,1,3]],"dates":{"2045-01-01":[2,4,1,3]}}';
  revised jsonb; rev1 bigint; rev2 bigint; p bigint; published bigint;
  request_id uuid := gen_random_uuid(); assignments jsonb;
begin
  insert into public.organizations(name) values('Staffing fixture 1') returning id into org1;
  insert into public.organizations(name) values('Staffing fixture 2') returning id into org2;
  insert into public.branches(organization_id,name) values(org1,'A') returning id into branch_a;
  insert into public.branches(organization_id,name) values(org1,'B') returning id into branch_b;
  insert into public.branches(organization_id,name) values(org2,'C') returning id into branch_c;
  insert into public.organization_modules values(org1,'schedule',true);
  insert into auth.users(id) values(admin_id),(staff_id),(moderator_id),(platform_id);
  insert into auth.sessions(id,user_id) values(admin_id,admin_id),(staff_id,staff_id),
    (moderator_id,moderator_id),(platform_id,platform_id);
  insert into public.profiles(id,name,role) values(admin_id,'Admin','staff'),(staff_id,'Staff','staff'),
    (moderator_id,'Moderator','staff'),(platform_id,'Support','staff');
  insert into public.platform_admins values(platform_id);
  insert into public.organization_members values(org1,moderator_id,'org_moderator',true);
  insert into public.branch_members values(org1,branch_a,admin_id,'branch_admin',true),
    (org1,branch_b,admin_id,'branch_admin',true),(org1,branch_a,staff_id,'staff',true);
  assert (select settings#>'{staffing,week,5}' from public.branch_settings_versions
    where branch_id='b4000000-0000-4000-8000-000000000004') = '[5,5,4,4]'::jsonb;
  assert not has_function_privilege('anon','public.get_branch_staffing()','execute');
  assert not has_function_privilege('anon','public.save_branch_staffing(jsonb,bigint)','execute');

  execute 'set local role authenticated';
  perform set_config('request.jwt.claims',jsonb_build_object('sub',admin_id,'session_id',admin_id)::text,true);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch_a)::text,true);
  assert public.get_branch_staffing()->>'staffing' is null;
  begin
    perform public.save_branch_staffing(jsonb_set(initial,'{week,0}','[3,2,1,3]'),null);
    raise exception 'Invalid minimum accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.save_branch_staffing(jsonb_set(initial,'{dates}','{"2045-02-30":[0,0,0,0]}'),null);
    raise exception 'Invalid date accepted';
  exception when invalid_parameter_value then null; end;
  rev1 := public.save_branch_staffing(initial,null);
  assert (select created_by from public.branch_settings_versions where revision=rev1)=admin_id;

  insert into public.periods(name,start_date,end_date) values('Staffing fixture',current_date+1,current_date+1)
    returning id into p;
  assignments := jsonb_build_array(jsonb_build_object('day',current_date+1,'user_id',staff_id,'shift','д'));
  published := public.publish_schedule_once(p,assignments,null,request_id,rev1);
  revised := jsonb_set(initial,'{week,0}','[1,4,1,3]');
  rev2 := public.save_branch_staffing(revised,rev1);
  assert rev1 <> rev2;
  assert (select settings_revision=rev1 and staffing_snapshot =
    jsonb_build_object('dates',jsonb_build_object(to_char(current_date+1,'YYYY-MM-DD'),'[1,2,1,3]'::jsonb))
    from public.schedule_versions where id=published);
  assert public.publish_schedule_once(p,assignments,null,request_id,rev1)=published;
  begin
    perform public.publish_schedule_once(p,assignments,published,gen_random_uuid(),rev1);
    raise exception 'Stale settings accepted when publishing';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.save_branch_staffing(initial,rev1);
    raise exception 'Stale settings accepted when saving';
  exception when serialization_failure then null; end;
  perform public.save_branch_rules('{"future_rule":true}');
  assert public.get_branch_staffing()->'staffing'=revised;

  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch_b)::text,true);
  assert public.get_branch_staffing()->>'staffing' is null;
  assert not exists(select from public.branch_settings_versions where branch_id=branch_a);
  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch_c)::text,true);
  begin perform public.get_branch_staffing(); raise exception 'Cross-organization read';
  exception when insufficient_privilege then null; end;
  begin perform public.save_branch_staffing(initial,null); raise exception 'Cross-organization write';
  exception when insufficient_privilege then null; end;

  perform set_config('request.headers',jsonb_build_object('x-branch-id',branch_a)::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',staff_id,'session_id',staff_id)::text,true);
  begin perform public.get_branch_staffing(); raise exception 'Staff settings read';
  exception when insufficient_privilege then null; end;
  begin perform public.save_branch_staffing(initial,rev2); raise exception 'Staff settings write';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',moderator_id,'session_id',moderator_id)::text,true);
  begin perform public.save_branch_staffing(initial,rev2); raise exception 'Moderator settings write';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',platform_id,'session_id',platform_id)::text,true);
  begin perform public.save_branch_staffing(initial,rev2); raise exception 'Support context bypass';
  exception when insufficient_privilege then null; end;
  perform public.enter_support_branch(branch_a);
  rev2 := public.save_branch_staffing(initial,(public.get_branch_staffing()->>'revision')::bigint);
  assert (select created_by from public.branch_settings_versions where revision=rev2)=platform_id;
  assert exists(select from public.audit_platform_settings_read()
    where branch_id=branch_a and actor_id=platform_id and action='branch_settings_versions.INSERT');
end $$;
rollback;

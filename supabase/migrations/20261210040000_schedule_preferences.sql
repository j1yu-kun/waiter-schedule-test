begin;

-- Keep earlier revisions intact while retiring their obsolete publication constraints.
do $$
declare definition text:=pg_get_functiondef('public.validate_configured_schedule()'::regprocedure);
  first_block text:='    select exists(';
  next_block text:='    if exists(';
  block_start integer;
  block_end integer;
begin
  block_start:=strpos(definition,first_block);
  block_end:=strpos(substr(definition,block_start),next_block);
  if block_start=0 or block_end=0 or strpos(substr(definition,block_start,block_end),'p.choice')=0 then
    raise exception 'Unexpected availability validation definition';
  end if;
  definition:=overlay(definition placing '' from block_start for block_end-1);
  block_start:=strpos(definition,'    if exists('||chr(10)||'      select from jsonb_to_recordset(roster) a(user_id uuid,day date)');
  block_end:=strpos(substr(definition,block_start),'    if exists('||chr(10)||'      select from jsonb_to_recordset(roster) a(user_id uuid,day date,shift text)');
  if block_start=0 or block_end=0 or strpos(substr(definition,block_start,block_end),'daysOff')=0 then
    raise exception 'Unexpected working day validation definition';
  end if;
  definition:=overlay(definition placing '' from block_start for block_end-1);
  block_start:=strpos(definition,'      if rules->>''overlap''=''false'' and problem.actual>problem.target then');
  block_end:=strpos(substr(definition,block_start),'      end if;');
  if block_start=0 or block_end=0 then raise exception 'Unexpected staffing target validation definition'; end if;
  definition:=overlay(definition placing '' from block_start for block_end-1+length('      end if;'));
  execute definition;
end $$;

-- A historical department can add exceptions before adopting new permanent settings.
do $$
declare definition text:=pg_get_functiondef('public.save_period_settings(bigint,bigint,jsonb)'::regprocedure);
  old_guard text:='if base.id is null then raise invalid_parameter_value using message=''Сохраните постоянные настройки подразделения''; end if;';
begin
  if strpos(definition,old_guard)=0 then raise exception 'Unexpected period settings definition'; end if;
  execute replace(definition,old_guard,$replacement$
  if base.id is null then
    if period.department_id is distinct from public.legacy_department(period.branch_id) then
      raise invalid_parameter_value using message='Сохраните постоянные настройки подразделения';
    end if;
    base.settings:=jsonb_build_object(
      'timezone','Asia/Bishkek','cutoff',(select left(legacy_cutoff::text,5) from public.departments where id=period.department_id),
      'ordinary',jsonb_build_object(),'peak',jsonb_build_object(),'peak_weekdays',jsonb_build_array(6,7));
  end if;$replacement$);
end $$;
create function public.manager_department_roster()
returns table(user_id uuid, department_id uuid)
language sql stable security definer set search_path='' as $$
  select m.user_id,m.department_id from public.branch_members m
  where public.is_admin() and m.branch_id=public.current_branch() and m.active and m.role='staff'
$$;

create function public.approve_department_registration(p_user uuid,p_department uuid,p_title text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if not public.is_admin() or nullif(btrim(p_title),'') is null
    or not exists(select from public.departments where branch_id=public.current_branch() and id=p_department) then
    raise insufficient_privilege;
  end if;
  perform public.approve_registration(p_user,'staff');
  perform public.set_employee_department(p_user,p_department,p_title);
end $$;
revoke all on function public.manager_department_roster(),public.approve_department_registration(uuid,uuid,text)
  from public,anon,authenticated;
grant execute on function public.manager_department_roster(),public.approve_department_registration(uuid,uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;

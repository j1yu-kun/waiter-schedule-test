begin;
create or replace function public.notify_schedule_publication() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous bigint; person uuid;
begin
 select max(v.id) into previous from public.schedule_versions v
 where v.branch_id=new.branch_id and v.period_id=new.period_id and v.id<new.id;
 for person in
   select m.user_id from public.branch_members m
   join public.periods p on p.id=new.period_id and p.branch_id=m.branch_id and p.department_id=m.department_id
   where previous is null and m.active and m.role='staff'
   union
   select coalesce(a.user_id,b.user_id) from
     (select user_id,day,shift from public.assignments where version_id=new.id) a
     full join (select user_id,day,shift from public.assignments where version_id=previous) b using(user_id,day,shift)
   join public.branch_members m on m.branch_id=new.branch_id and m.user_id=coalesce(a.user_id,b.user_id)
   join public.periods p on p.id=new.period_id and p.department_id=m.department_id
   where previous is not null and m.active and m.role='staff' and (a.user_id is null or b.user_id is null)
 loop
   perform public.emit_branch_notification(new.branch_id,person,'staff','schedule:'||new.id,
     case when previous is null then 'Опубликован график' else 'Изменилась ваша смена' end,
     'Откройте график, чтобы проверить смены.','home','schedule');
 end loop;
 return null;
end $$;

create policy branch_revisions_department_privacy on public.branch_revisions as restrictive
for select to authenticated using (public.is_admin());

create function public.scope_legacy_service_snapshot() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists(select from public.periods p where p.id=new.period_id
    and p.department_id<>public.legacy_department(p.branch_id)) then
    new.service_snapshot:=new.service_snapshot-array['zones','schemes','spaces'];
    new.staffing_snapshot:=null;
  end if;
  return new;
end $$;
revoke all on function public.scope_legacy_service_snapshot() from public,anon,authenticated;
create trigger zz_scope_legacy_service_snapshot before insert on public.schedule_versions
for each row execute function public.scope_legacy_service_snapshot();
-- A branch-wide legacy configuration belongs to its original department only.
do $$
declare definition text;
begin
  definition:=pg_get_functiondef('public.generate_schedule_tasks(bigint,bigint,boolean)'::regprocedure);
  if strpos(definition,'and x.active and not x.archived')=0 then raise exception 'Unexpected interval task generator definition'; end if;
  execute replace(definition,'and x.active and not x.archived',
    'and x.department_id=(select p.department_id from public.schedule_versions v join public.periods p on p.id=v.period_id where v.id=p_version) and x.active and not x.archived');
  definition:=pg_get_functiondef('public.generate_configured_tasks(bigint,bigint,boolean)'::regprocedure);
  if strpos(definition,'where id=v.period_id;')=0 then raise exception 'Unexpected configured task generator definition'; end if;
  execute replace(definition,'where id=v.period_id;',
    'where id=v.period_id; if p.department_id is distinct from public.legacy_department(v.branch_id) then return 0; end if;');
  definition:=pg_get_functiondef('public.generate_zones_for_version(bigint)'::regprocedure);
  if strpos(definition,'then return 0; end if;')=0 then raise exception 'Unexpected zone generator definition'; end if;
  execute replace(definition,'then return 0; end if;',
    'then return 0; end if; if not exists(select from public.periods p where p.id=version.period_id and p.department_id=public.legacy_department(version.branch_id)) then return 0; end if;');
end $$;
-- Do not send future changes to a worker who has moved out of the period's department.
create function public.active_period_worker(p_version bigint,p_user uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from public.schedule_versions v join public.periods p on p.id=v.period_id
    join public.branch_members m on m.branch_id=p.branch_id and m.department_id=p.department_id
    where v.id=p_version and m.user_id=p_user and m.active and m.role='staff')
$$;
revoke all on function public.active_period_worker(bigint,uuid) from public,anon,authenticated;
do $$
declare definition text;
begin
  definition:=pg_get_functiondef('public.notify_task_change()'::regprocedure);
  execute replace(replace(definition,'if new.user_id is not null then',
    'if public.active_period_worker(new.version_id,new.user_id) then'),
    'if previous.user_id is not null and previous.user_id is distinct from new.user_id then',
    'if previous.user_id is distinct from new.user_id and public.active_period_worker(new.version_id,previous.user_id) then');
  definition:=pg_get_functiondef('public.notify_zone_change()'::regprocedure);
  execute replace(definition,'if final_code is distinct from new.previous_code then',
    'if final_code is distinct from new.previous_code and public.active_period_worker(new.version_id,new.user_id) then');
end $$;
notify pgrst,'reload schema';
commit;

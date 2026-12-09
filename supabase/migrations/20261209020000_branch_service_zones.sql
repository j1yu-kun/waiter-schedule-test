begin;

alter function public.generate_zones_for_version(bigint) rename to generate_legacy_zones_for_version;
revoke all on function public.generate_legacy_zones_for_version(bigint) from public,anon,authenticated,service_role;

create function public.generate_zones_for_version(p_version bigint) returns integer
language plpgsql security definer set search_path='' as $$
declare version public.schedule_versions; previous public.schedule_versions;
  local_today date := (now() at time zone 'Asia/Bishkek')::date;
  service_day date; interval_row jsonb; crew uuid[]; zone_list jsonb; made int := 0; inserted int;
begin
  select * into version from public.schedule_versions where id=p_version;
  if not found or not public.is_admin() or version.branch_id is distinct from public.current_branch() then
    raise insufficient_privilege;
  end if;
  if not public.module_active(version.branch_id,'zones') then return 0; end if;
  if coalesce(version.service_snapshot->'schemes','[]')='[]'::jsonb then
    if version.branch_id='b4000000-0000-4000-8000-000000000004' or exists(
      select from public.zone_definitions d join public.zone_presets p on p.code=d.code where d.branch_id=version.branch_id
    ) then
      return public.generate_legacy_zones_for_version(p_version);
    end if;
    return 0;
  end if;
  perform pg_advisory_xact_lock(8501,1);
  if p_version is distinct from public.latest_schedule_version(version.period_id) then
    raise exception 'Нужна актуальная версия графика';
  end if;
  select * into previous from public.schedule_versions
  where period_id=version.period_id and id<p_version order by id desc limit 1;
  insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code)
  select version.branch_id,p_version,day,shift,user_id,zone_code from public.zone_assignments
  where version_id=previous.id and day<local_today on conflict do nothing;
  for service_day in select distinct day from public.assignments where version_id=p_version and day>=local_today order by day loop
    for interval_row in select * from jsonb_array_elements(version.service_snapshot->'intervals') loop
      crew := public.schedule_shift_members(p_version,service_day,interval_row->>'id');
      if cardinality(crew)=0 then continue; end if;
      if previous.id is not null
        and previous.service_snapshot - 'shifts' is not distinct from version.service_snapshot - 'shifts'
        and crew=public.schedule_shift_members(previous.id,service_day,interval_row->>'id')
      then
        insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code)
        select version.branch_id,p_version,day,shift,user_id,zone_code from public.zone_assignments
        where version_id=previous.id and day=service_day and shift=interval_row->>'id' on conflict do nothing;
        get diagnostics inserted=row_count;
        made := made+inserted;
        if exists(select from public.zone_assignments where version_id=p_version and day=service_day and shift=interval_row->>'id') then
          continue;
        end if;
      end if;
      select scheme->'zones' into zone_list
      from jsonb_array_elements(version.service_snapshot->'schemes') scheme
      where scheme->>'interval'=interval_row->>'id' and jsonb_array_length(scheme->'zones')=cardinality(crew)
        and not exists(
          select from jsonb_array_elements(version.service_snapshot->'zones') z
          join jsonb_array_elements(version.service_snapshot->'spaces') space on space->>'id'=z->>'space'
          where scheme->'zones' ? (z->>'id') and space->>'active'='false'
        )
      limit 1;
      if zone_list is null then
        raise exception 'Нет активной схемы зон для интервала «%», дата %, сотрудников %',
          interval_row->>'name',service_day,cardinality(crew);
      end if;
      insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code)
      select version.branch_id,p_version,service_day,interval_row->>'id',members.user_id,coalesce(zone->>'code',z.code)
      from unnest(crew) with ordinality members(user_id,n)
      join jsonb_array_elements_text(zone_list) with ordinality z(code,n) using(n)
      join jsonb_array_elements(version.service_snapshot->'zones') zone on zone->>'id'=z.code
      on conflict do nothing;
      get diagnostics inserted=row_count;
      made := made+inserted;
    end loop;
  end loop;
  return made;
end $$;

create function public.assign_service_zone(p_version bigint,p_day date,p_interval text,p_member uuid,
  p_zone text,p_previous text,p_occupant uuid) returns void
language plpgsql security definer set search_path='' as $$
declare version public.schedule_versions; source text; occupant uuid; zone jsonb; other_zone jsonb;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(8501,1);
  select * into version from public.schedule_versions where id=p_version and public.scope_allows(branch_id,'zones');
  if not found then raise insufficient_privilege; end if;
  if p_day<(now() at time zone 'Asia/Bishkek')::date
    or p_version is distinct from public.latest_schedule_version(version.period_id) then
    raise exception 'Менять можно только актуальный график на сегодня или будущую дату';
  end if;
  if not (p_member=any(public.schedule_shift_members(p_version,p_day,p_interval))) then
    raise exception 'Сотрудник не работает в этом интервале';
  end if;
  select x into zone from jsonb_array_elements(version.service_snapshot->'zones') x where coalesce(x->>'code',x->>'id')=p_zone;
  if zone is null then raise exception 'Зона отсутствует в опубликованной планировке'; end if;
  select zone_code into source from public.zone_assignments
  where version_id=p_version and day=p_day and shift=p_interval and user_id=p_member;
  select user_id into occupant from public.zone_assignments
  where version_id=p_version and day=p_day and shift=p_interval and zone_code=p_zone;
  if source is distinct from p_previous or occupant is distinct from p_occupant then
    raise sqlstate 'PT409' using message='Назначения изменились. Обновите список зон.';
  end if;
  if occupant=p_member then return; end if;
  if occupant is not null and source is null then
    raise exception 'Зона занята, а у выбранного сотрудника нет зоны для обмена';
  end if;
  for other_zone in
    select x from jsonb_array_elements(version.service_snapshot->'zones') x
    join public.zone_assignments a on a.zone_code=coalesce(x->>'code',x->>'id')
    where a.version_id=p_version and a.day=p_day and a.shift=p_interval
      and a.user_id<>p_member and a.user_id is distinct from occupant
  loop
    if zone->>'space'=other_zone->>'space' and exists(
      select from jsonb_array_elements_text(zone->'items') t where other_zone->'items' ? t
    ) then raise exception 'Часть участков этой зоны уже назначена'; end if;
  end loop;
  insert into public.zone_assignments(branch_id,version_id,day,shift,zone_code,user_id)
  values(version.branch_id,p_version,p_day,p_interval,p_zone,p_member)
  on conflict(version_id,day,shift,user_id) do update set zone_code=excluded.zone_code;
  if occupant is not null then
    update public.zone_assignments set zone_code=source
    where version_id=p_version and day=p_day and shift=p_interval and user_id=occupant;
  end if;
end $$;

-- Legacy templates and B4 zone schemes still address morning/evening intervals.
-- Resolve membership through the snapshot, including new codes in those intervals.
do $$
declare name text; body text; rewritten text;
begin
  foreach name in array array[
    'public.generate_schedule_tasks(bigint,bigint,boolean)',
    'public.internal_reassign_task(bigint,bigint,uuid,uuid)',
    'public.complete_task(bigint,boolean)',
    'public.generate_legacy_zones_for_version(bigint)'
  ] loop
    if to_regprocedure(name) is null then continue; end if;
    body := pg_get_functiondef(to_regprocedure(name));
    rewritten := regexp_replace(body,
      '\(\(?([a-z_]+)\.shift\s*=\s*''morning''\s+and\s+a\.shift\s+in\s*\(''у'',\s*''у/в'',\s*''д''\)\)\s+or\s+\(\1\.shift\s*=\s*''evening''\s+and\s+a\.shift\s+in\s*\(''в'',\s*''у/в'',\s*''д''\)\)\)?',
      '(a.user_id = any(public.schedule_shift_members(a.version_id,a.day,\1.shift)))','gi');
    if rewritten<>body then execute rewritten; end if;
  end loop;
end $$;

create function public.staff_member_for_task(version_id bigint, task_day date, task_interval text) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select from public.schedule_versions v
    where v.id=staff_member_for_task.version_id and public.scope_allows(v.branch_id,'tasks')
    and v.id in (select public.readable_schedule_versions())
    and task_day=(now() at time zone 'Asia/Bishkek')::date
    and auth.uid()=any(public.schedule_shift_members(v.id,task_day,task_interval)))
$$;
alter policy task_items_staff_read_v2 on public.task_items
using(public.staff_member_for_task(version_id,day,shift));

revoke all on function public.generate_zones_for_version(bigint),
  public.assign_service_zone(bigint,date,text,uuid,text,text,uuid),
  public.staff_member_for_task(bigint,date,text) from public,anon,authenticated;
grant execute on function public.assign_service_zone(bigint,date,text,uuid,text,text,uuid),
  public.staff_member_for_task(bigint,date,text) to authenticated;
notify pgrst,'reload schema';
commit;

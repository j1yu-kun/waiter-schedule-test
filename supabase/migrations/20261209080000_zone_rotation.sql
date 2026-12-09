begin;

alter table public.zone_assignments add column manual_override boolean not null default false;
create index zone_rotation_history on public.zone_assignments(branch_id,user_id,shift,day desc);

create function public.allocate_zone_interval(version public.schedule_versions,previous_id bigint,
  service_day date,interval_id text,crew uuid[],zone_list jsonb)
returns integer language plpgsql set search_path='' as $$
declare made int:=0; inserted int; edges jsonb; requests text[]; assigned_zones jsonb;
begin
  -- Keep surviving assignments in the affected interval, including protected hand edits.
  insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code,manual_override)
  select version.branch_id,version.id,service_day,interval_id,z.user_id,z.zone_code,z.manual_override
  from public.zone_assignments z
  where z.version_id=previous_id and z.day=service_day and z.shift=interval_id
    and z.user_id=any(crew) and exists(
      select from jsonb_array_elements(version.service_snapshot->'zones') def
      where coalesce(def->>'code',def->>'id')=z.zone_code
        and (zone_list ? (def->>'id') or z.manual_override and exists(
          select from jsonb_array_elements(version.service_snapshot->'spaces') s
          where s->>'id'=def->>'space' and s->>'active'='true')))
  on conflict do nothing;
  get diagnostics inserted=row_count;
  made:=made+inserted;

  with available as materialized (
    select coalesce(z->>'code',z->>'id') code, slots.n::int n
    from jsonb_array_elements_text(zone_list) with ordinality slots(id,n)
    join jsonb_array_elements(version.service_snapshot->'zones') z on z->>'id'=slots.id
  ), already as materialized (
    select user_id,zone_code from public.zone_assignments q
    where q.version_id=version.id and q.day=service_day and q.shift=interval_id
  ), latest as materialized (
    select distinct on (period_id) id from public.schedule_versions
    where branch_id=version.branch_id order by period_id,id desc
  ), history as materialized (
    select q.user_id,q.zone_code,q.day,q.shift
    from public.zone_assignments q join latest sv on sv.id=q.version_id
    where q.branch_id=version.branch_id and q.user_id=any(crew) and q.day<service_day
  ), eligible as (
    select worker, jsonb_agg(a.code order by
      case when prior.n is not null and last_size.n=jsonb_array_length(zone_list)
        then mod(a.n-prior.n-1+jsonb_array_length(zone_list),jsonb_array_length(zone_list)) end nulls last,
      (select count(*) from history h where h.user_id=worker and h.zone_code=a.code),
      (select max(h.day) from history h where h.user_id=worker and h.zone_code=a.code) nulls first,
      a.n) as candidates
    from unnest(crew) worker cross join available a
    left join lateral (select h.day,h.zone_code,h.shift from history h where h.user_id=worker
      order by h.day desc,(h.shift=interval_id) desc,h.shift limit 1) last on true
    left join available prior on prior.code=last.zone_code
    left join lateral (select count(*) n from public.zone_assignments q
      join latest sv on sv.id=q.version_id
      where q.branch_id=version.branch_id and q.day=last.day and q.shift=last.shift
        and q.zone_code in (select code from available)) last_size on true
    where not exists(select from already r where r.user_id=worker or r.zone_code=a.code)
    group by worker
  )
  select coalesce(jsonb_object_agg(worker,candidates),'{}'),coalesce(array_agg(worker::text order by worker),'{}')
  into edges,requests from eligible;
  assigned_zones:=public.match_assignment_slots(edges,requests);
  insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code)
  select version.branch_id,version.id,service_day,interval_id,value::uuid,key
  from jsonb_each_text(assigned_zones);
  get diagnostics inserted=row_count;
  made := made+inserted;
  return made;
end $$;

revoke all on function public.allocate_zone_interval(public.schedule_versions,bigint,date,text,uuid[],jsonb)
  from public,anon,authenticated,service_role;

create or replace function public.generate_zones_for_version(p_version bigint) returns integer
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
  insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code,manual_override)
  select version.branch_id,p_version,day,shift,user_id,zone_code,manual_override from public.zone_assignments
  where version_id=previous.id and day<local_today on conflict do nothing;
  for service_day in select distinct day from public.assignments where version_id=p_version and day>=local_today order by day loop
    for interval_row in select * from jsonb_array_elements(version.service_snapshot->'intervals') loop
      crew := public.schedule_shift_members(p_version,service_day,interval_row->>'id');
      if cardinality(crew)=0 then continue; end if;
      if previous.id is not null
        and previous.service_snapshot - 'shifts' is not distinct from version.service_snapshot - 'shifts'
        and crew=public.schedule_shift_members(previous.id,service_day,interval_row->>'id')
      then
        insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code,manual_override)
        select version.branch_id,p_version,day,shift,user_id,zone_code,manual_override from public.zone_assignments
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
      made:=made+public.allocate_zone_interval(version,previous.id,service_day,interval_row->>'id',crew,zone_list);
    end loop;
  end loop;
  return made;
end $$;

create or replace function public.assign_service_zone(p_version bigint,p_day date,p_interval text,p_member uuid,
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
  insert into public.zone_assignments(branch_id,version_id,day,shift,zone_code,user_id,manual_override)
  values(version.branch_id,p_version,p_day,p_interval,p_zone,p_member,true)
  on conflict(version_id,day,shift,user_id) do update set zone_code=excluded.zone_code,manual_override=true;
  if occupant is not null then
    update public.zone_assignments set zone_code=source,manual_override=true
    where version_id=p_version and day=p_day and shift=p_interval and user_id=occupant;
  end if;
end $$;


commit;

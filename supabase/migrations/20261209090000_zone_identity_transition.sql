begin;

alter table public.zone_definitions add column logical_id text;
-- Existing rows lack provenance. New writes have a reliable manual_override marker.
alter table public.zone_assignments add column source_recorded boolean not null default false;
alter table public.zone_assignments alter column source_recorded set default true;

-- Previously recorded links come from settings snapshots, not from labels or name matching.
do $$
begin
  if exists (
    select from public.branch_settings_versions v
    cross join jsonb_array_elements(v.settings#>'{operations,zones}') z
    group by v.branch_id,z->>'code' having count(distinct z->>'id')>1
  ) then raise exception 'Противоречивые ссылки на версии зон'; end if;
end $$;

with saved as (
  select distinct v.branch_id,z->>'code' code,z->>'id' logical_id
  from public.branch_settings_versions v
  cross join jsonb_array_elements(v.settings#>'{operations,zones}') z
  where z ? 'code'
)
update public.zone_definitions d set logical_id=saved.logical_id
from saved where d.branch_id=saved.branch_id and d.code=saved.code;
update public.zone_definitions set logical_id=code where logical_id is null;
alter table public.zone_definitions alter column logical_id set not null;
create index zone_definitions_identity on public.zone_definitions(branch_id,logical_id);

create function public.initialize_zone_identity() returns trigger
language plpgsql set search_path='' as $$
begin
  new.logical_id:=coalesce(new.logical_id,new.code);
  return new;
end $$;
create trigger initialize_zone_identity before insert on public.zone_definitions
for each row execute function public.initialize_zone_identity();

create function public.branch_zone_catalog() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare branch uuid:=public.current_branch();
begin
  if not public.is_admin() or not public.scope_allows(branch,'zones') then raise insufficient_privilege; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id',d.logical_id,'name',d.title,'tables',d.tables_label) order by d.title,d.logical_id)
    from public.zone_definitions d where d.branch_id=branch and d.code=d.logical_id
  ),'[]'::jsonb);
end $$;
revoke all on function public.initialize_zone_identity(),public.branch_zone_catalog() from public,anon,authenticated,service_role;
grant execute on function public.branch_zone_catalog() to authenticated;

create function public.branch_zone_transition_risks(active_zones text[]) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare branch uuid:=public.current_branch();
begin
  if not public.is_admin() or not public.scope_allows(branch,'zones') then raise insufficient_privilege; end if;
  return coalesce((
    select jsonb_agg(to_jsonb(affected) order by affected.day,affected.shift)
    from (
      select q.day,q.shift,count(*) as assignments
      from (select distinct on (period_id) id from public.schedule_versions
        where branch_id=branch order by period_id,id desc) latest
      join public.zone_assignments q on q.version_id=latest.id and q.branch_id=branch
      join public.zone_definitions z on z.branch_id=q.branch_id and z.code=q.zone_code
      where q.day>=(now() at time zone 'Asia/Bishkek')::date
        and not (z.logical_id=any(coalesce(active_zones,array[]::text[])))
      group by q.day,q.shift order by q.day,q.shift limit 10
    ) affected
  ),'[]'::jsonb);
end $$;
revoke all on function public.branch_zone_transition_risks(text[]) from public,anon,authenticated,service_role;
grant execute on function public.branch_zone_transition_risks(text[]) to authenticated;

create or replace function public.save_branch_operations(value jsonb, expected_revision bigint) returns bigint
language plpgsql security definer set search_path='' as $$
declare branch uuid := public.current_branch(); previous public.branch_settings_versions;
  saved bigint; row_value jsonb; field text; item text; requirement jsonb;
  physical_code text; latest_zones jsonb := '[]'; expected_operations jsonb;
  intervals text[]; shifts text[]; spaces text[]; zones text[];
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  if jsonb_typeof(value) is distinct from 'object' or octet_length(value::text)>65536
  then raise exception 'Некорректные настройки филиала' using errcode='22023'; end if;
  value := value #- '{rules,maxConsecutive}';
  foreach field in array array['intervals','shifts','spaces','zones','schemes'] loop
    if jsonb_typeof(value->field) is distinct from 'array' then
      raise exception 'Неверный список настроек: %',field using errcode='22023';
    end if;
    if jsonb_array_length(value->field)>100 then
      raise exception 'Слишком много записей в разделе настроек' using errcode='22023';
    end if;
  end loop;
  if value - array['intervals','shifts','spaces','zones','schemes','rules','task_policy'] <> '{}'::jsonb then
    raise exception 'Неизвестный раздел настроек' using errcode='22023';
  end if;
  select array_agg(x->>'id') into intervals from jsonb_array_elements(value->'intervals') x;
  select array_agg(x->>'id') into shifts from jsonb_array_elements(value->'shifts') x;
  select array_agg(x->>'id') into spaces from jsonb_array_elements(value->'spaces') x;
  select array_agg(x->>'id') into zones from jsonb_array_elements(value->'zones') x;
  foreach field in array array['intervals','shifts','spaces','zones'] loop
    if exists(select from jsonb_array_elements(value->field) x
      where coalesce(x->>'id','') !~ '^[a-zа-я0-9/_-]{1,40}$'
        or length(trim(coalesce(x->>'name',''))) not between 1 and 100)
      or (select count(*) <> count(distinct x->>'id') from jsonb_array_elements(value->field) x)
    then raise exception 'Проверьте названия и уникальность записей' using errcode='22023'; end if;
  end loop;
  for row_value in select * from jsonb_array_elements(value->'shifts') loop
    if coalesce(row_value->>'id','') !~ '^(s-[a-f0-9]{32}|у|в|д|у/в)$'
      or length(trim(coalesce(row_value->>'label',''))) not between 1 and 12
      or coalesce(row_value->>'color','') !~ '^#[a-fA-F0-9]{6}$'
      or coalesce(row_value->>'start','') !~ '^($|([01][0-9]|2[0-3]):[0-5][0-9])$'
      or coalesce(row_value->>'end','') !~ '^($|([01][0-9]|2[0-3]):[0-5][0-9])$'
      or jsonb_typeof(row_value->'active') is distinct from 'boolean'
      or jsonb_typeof(row_value->'intervals') is distinct from 'array'
      or (row_value ? 'maxPerDay' and coalesce(row_value->>'maxPerDay','') !~ '^[0-9]{1,3}$')
    then raise exception 'Неверные параметры типа смены' using errcode='22023'; end if;
    if row_value->>'id' like 's-%' and (coalesce(row_value->>'start','')='' or
      coalesce(row_value->>'end','')='' or row_value->>'start'=row_value->>'end')
    then raise exception 'Укажите разное время начала и окончания' using errcode='22023'; end if;
    if not (row_value->'intervals' <@ to_jsonb(coalesce(intervals,array[]::text[])))
      or (row_value->>'active'='true' and row_value->'intervals'='[]'::jsonb)
    then raise exception 'Укажите рабочие интервалы активной смены' using errcode='22023'; end if;
  end loop;
  for row_value in select * from jsonb_array_elements(value->'intervals') loop
    if jsonb_typeof(row_value->'minimum') is distinct from 'number'
      or jsonb_typeof(row_value->'target') is distinct from 'number'
      or coalesce(row_value->>'minimum','') !~ '^[0-9]{1,3}$'
      or coalesce(row_value->>'target','') !~ '^[0-9]{1,3}$'
    then raise exception 'Укажите численность интервала' using errcode='22023'; end if;
    if (row_value->>'minimum')::int>(row_value->>'target')::int then
      raise exception 'Минимум больше цели' using errcode='22023';
    end if;
    if row_value ? 'week' then
      if jsonb_typeof(row_value->'week') is distinct from 'array' then
        raise exception 'Укажите нормы интервала на семь дней' using errcode='22023';
      end if;
      if jsonb_array_length(row_value->'week')<>7 then
        raise exception 'Укажите нормы интервала на семь дней' using errcode='22023';
      end if;
      for requirement in select * from jsonb_array_elements(row_value->'week') loop
        if requirement::text !~ '^\[[0-9]{1,3}, [0-9]{1,3}\]$' then
          raise exception 'Проверьте числа в недельной норме' using errcode='22023';
        end if;
        if (requirement->>0)::int>(requirement->>1)::int then
          raise exception 'Минимум больше цели' using errcode='22023';
        end if;
      end loop;
    end if;
    if row_value ? 'exceptions' then
      if jsonb_typeof(row_value->'exceptions') is distinct from 'array' then
        raise exception 'Проверьте особые даты интервала' using errcode='22023';
      end if;
      if exists(select from jsonb_array_elements(row_value->'exceptions') x group by x->>'day' having count(*)>1) then
        raise exception 'Дата должна встречаться один раз в интервале' using errcode='22023';
      end if;
      for requirement in select * from jsonb_array_elements(row_value->'exceptions') loop
        if coalesce(requirement->>'day','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          or not pg_input_is_valid(requirement->>'day','date')
          or coalesce(requirement->>'minimum','') !~ '^[0-9]{1,3}$'
          or coalesce(requirement->>'target','') !~ '^[0-9]{1,3}$'
        then raise exception 'Проверьте особые даты интервала' using errcode='22023'; end if;
        if (requirement->>'minimum')::int>(requirement->>'target')::int then
          raise exception 'Минимум больше цели' using errcode='22023';
        end if;
      end loop;
    end if;
  end loop;
  if exists(select from jsonb_array_elements(value->'shifts') x
    group by lower(trim(x->>'label')) having count(*)>1) then
    raise exception 'Короткие обозначения смен должны различаться' using errcode='22023';
  end if;
  for row_value in select * from jsonb_array_elements(value->'spaces') loop
    if jsonb_typeof(row_value->'active') is distinct from 'boolean'
      or jsonb_typeof(row_value->'seasonal') is distinct from 'boolean'
      or jsonb_typeof(row_value->'items') is distinct from 'array'
    then raise exception 'Проверьте параметры пространства' using errcode='22023'; end if;
    if exists(select from jsonb_array_elements_text(row_value->'items') x where length(trim(x)) not between 1 and 80)
      or (select count(*)<>count(distinct x) from jsonb_array_elements_text(row_value->'items') x)
    then raise exception 'Участки пространства должны иметь уникальные названия' using errcode='22023'; end if;
  end loop;
  for row_value in select * from jsonb_array_elements(value->'zones') loop
    if not coalesce(row_value->>'space'=any(spaces),false)
      or jsonb_typeof(row_value->'items') is distinct from 'array' then
      raise exception 'Выберите пространство и участки зоны' using errcode='22023';
    end if;
    if row_value->'items'='[]'::jsonb or not exists(
      select from jsonb_array_elements(value->'spaces') x
      where x->>'id'=row_value->>'space' and (row_value->'items') <@ (x->'items')
    ) then raise exception 'Участок отсутствует в пространстве' using errcode='22023'; end if;
  end loop;
  for row_value in select * from jsonb_array_elements(value->'schemes') loop
    if not coalesce(row_value->>'interval'=any(intervals),false)
      or jsonb_typeof(row_value->'zones') is distinct from 'array'
    then raise exception 'Укажите интервал и зоны схемы' using errcode='22023'; end if;
    if row_value->'zones'='[]'::jsonb or not row_value->'zones'<@to_jsonb(coalesce(zones,array[]::text[]))
      or (select count(*)<>count(distinct x) from jsonb_array_elements_text(row_value->'zones') x)
    then raise exception 'Зоны схемы должны быть различными' using errcode='22023'; end if;
    if exists(
      select from jsonb_array_elements(value->'zones') z
      cross join lateral jsonb_array_elements_text(z->'items') t
      where row_value->'zones' ? (z->>'id')
      group by z->>'space',t having count(*)>1
    ) then raise exception 'Участок назначен двум зонам одной схемы' using errcode='22023'; end if;
  end loop;
  if jsonb_typeof(value->'rules') is distinct from 'object'
    or coalesce(value#>>'{rules,maxDays}','') !~ '^[1-7]$'
    or coalesce(value#>>'{rules,daysOff}','') !~ '^([0-9]|[1-5][0-9]|60)$'
    or coalesce(value#>>'{rules,wishes}','') not in ('required','preferred','ignore')
    or jsonb_typeof(value#>'{rules,overlap}') is distinct from 'boolean'
    or jsonb_typeof(value#>'{rules,balance}') is distinct from 'boolean'
    or jsonb_typeof(value#>'{rules,transitions}') is distinct from 'array'
  then raise exception 'Проверьте правила графика' using errcode='22023'; end if;
  for row_value in select * from jsonb_array_elements(value#>'{rules,transitions}') loop
    if not coalesce(row_value->>'from'=any(shifts) and row_value->>'to'=any(shifts),false)
      or coalesce(row_value->>'mode','') not in ('required','preferred')
    then raise exception 'Проверьте ограничение последовательности смен' using errcode='22023'; end if;
  end loop;

  perform 1 from public.branches where id=branch for no key update;
  select * into previous from public.branch_settings_versions where branch_id=branch order by revision desc limit 1;
  select settings->'operations' into expected_operations from public.branch_settings_versions
  where branch_id=branch and revision=expected_revision;
  if previous.revision is distinct from expected_revision
    and (previous.settings->'operations') #- '{rules,maxConsecutive}'
      is distinct from expected_operations #- '{rules,maxConsecutive}' then
    raise exception 'Настройки изменились в другом окне' using errcode='40001';
  end if;
  if exists (select from jsonb_array_elements(previous.settings#>'{operations,shifts}') x
    where not (x->>'id'=any(coalesce(shifts,array[]::text[])))) then
    raise exception 'Использованные типы смен можно деактивировать' using errcode='22023';
  end if;
  -- Logical zone identifiers stay stable in schemes. Each distinct label and
  -- set of places gets an immutable definition key for historical assignments.
  for row_value in select * from jsonb_array_elements(value->'zones') loop
    item := row_value->>'id';
    if exists(select from public.zone_definitions where branch_id=branch and code=item and logical_id<>item) then
      raise exception 'Выберите исходную зону из каталога филиала' using errcode='22023';
    end if;
    physical_code := item;
    if exists(select from public.zone_definitions where branch_id=branch and code=physical_code and
        (title,tables_label) is distinct from (row_value->>'name',row_value->>'items')) then
      physical_code := item || '-' || md5(jsonb_build_array(row_value->'name',row_value->'space',row_value->'items')::text);
    end if;
    insert into public.zone_definitions(branch_id,code,title,tables_label,logical_id)
    values(branch,physical_code,row_value->>'name',row_value->>'items',item) on conflict do nothing;
    latest_zones := latest_zones || jsonb_build_array(row_value||jsonb_build_object('code',physical_code));
  end loop;
  value := jsonb_set(value,'{zones}',latest_zones);
  insert into public.branch_settings_versions(branch_id,created_by,settings)
  values(branch,auth.uid(),coalesce(previous.settings,'{}')||jsonb_build_object('operations',value))
  returning revision into saved;
  return saved;
end $$;

create or replace function public.allocate_zone_interval(version public.schedule_versions,previous_id bigint,
  service_day date,interval_id text,crew uuid[],zone_list jsonb)
returns integer language plpgsql set search_path='' as $$
declare made int:=0; inserted int; edges jsonb; requests text[]; assigned_zones jsonb; legacy_source boolean; conflicts int;
begin
  select coalesce(service_snapshot->'schemes','[]')='[]'::jsonb into legacy_source
    from public.schedule_versions where id=previous_id and branch_id=version.branch_id;

  -- Protect pre-transition rows conservatively: legacy automatically and manually set
  -- zones have the same representation. Keep the old publication on any conflict.
  with candidates as (
    select q.user_id,def->>'id' logical_id,def->>'space' space,def->'items' items,
      q.manual_override or not q.source_recorded or coalesce(legacy_source,false) as protected
    from public.zone_assignments q
    join public.zone_definitions origin on origin.branch_id=q.branch_id and origin.code=q.zone_code
    left join lateral (select x def from jsonb_array_elements(version.service_snapshot->'zones') x
      where x->>'id'=origin.logical_id) target on true
    where q.version_id=previous_id and q.branch_id=version.branch_id
      and q.day=service_day and q.shift=interval_id and q.user_id=any(crew)
  )
  select count(*) into conflicts from candidates c where c.protected and (
    c.logical_id is null or not exists(
      select from jsonb_array_elements(version.service_snapshot->'spaces') s
      where s->>'id'=c.space and s->>'active'='true')
    or (legacy_source and not zone_list ? c.logical_id)
    or exists(select from candidates r where r.protected and r.user_id<>c.user_id and r.space=c.space
      and exists(select from jsonb_array_elements_text(r.items) t where c.items ? t))
  );
  if conflicts>0 then
    raise sqlstate 'PT409' using message=format(
      'Конфликт зон на %s, интервал %s: %s защищённых назначений. Согласуйте схему или измените назначения в текущем графике.',
      service_day,interval_id,conflicts);
  end if;

  insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code,manual_override,source_recorded)
  select version.branch_id,version.id,service_day,interval_id,q.user_id,
    coalesce(def->>'code',def->>'id'),q.manual_override,q.source_recorded
  from public.zone_assignments q
  join public.zone_definitions origin on origin.branch_id=q.branch_id and origin.code=q.zone_code
  join jsonb_array_elements(version.service_snapshot->'zones') def on def->>'id'=origin.logical_id
  where q.version_id=previous_id and q.branch_id=version.branch_id and q.day=service_day
    and q.shift=interval_id and q.user_id=any(crew)
    and (zone_list ? (def->>'id') or q.manual_override or not q.source_recorded)
    and (q.manual_override or not q.source_recorded or coalesce(legacy_source,false) or not exists(
      select from public.zone_assignments locked
      join public.zone_definitions original on original.branch_id=locked.branch_id and original.code=locked.zone_code
      join jsonb_array_elements(version.service_snapshot->'zones') target on target->>'id'=original.logical_id
      where locked.version_id=previous_id and locked.branch_id=version.branch_id
        and locked.day=service_day and locked.shift=interval_id and locked.user_id<>q.user_id
        and locked.user_id=any(crew) and (locked.manual_override or not locked.source_recorded)
        and target->>'space'=def->>'space'
        and exists(select from jsonb_array_elements_text(target->'items') t where (def->'items') ? t)
    ))
  on conflict do nothing;
  get diagnostics inserted=row_count;
  made:=made+inserted;

  with available as materialized (
    select coalesce(z->>'code',z->>'id') code, z->>'id' logical_id, z->>'space' space, z->'items' items, slots.n::int n
    from jsonb_array_elements_text(zone_list) with ordinality slots(id,n)
    join jsonb_array_elements(version.service_snapshot->'zones') z on z->>'id'=slots.id
  ), already as materialized (
    select q.user_id,q.zone_code,z->>'space' space,z->'items' items from public.zone_assignments q
    left join lateral (select x z from jsonb_array_elements(version.service_snapshot->'zones') x
      where coalesce(x->>'code',x->>'id')=q.zone_code) def on true
    where q.version_id=version.id and q.day=service_day and q.shift=interval_id
  ), latest as materialized (
    select distinct on (period_id) id from public.schedule_versions
    where branch_id=version.branch_id order by period_id,id desc
  ), history as materialized (
    select q.user_id,z.logical_id,q.day,q.shift
    from public.zone_assignments q join latest sv on sv.id=q.version_id
    join public.zone_definitions z on z.branch_id=q.branch_id and z.code=q.zone_code
    where q.branch_id=version.branch_id and q.user_id=any(crew) and q.day<service_day
  ), eligible as (
    select worker, jsonb_agg(a.code order by
      case when prior.n is not null and last_size.n=jsonb_array_length(zone_list)
        then mod(a.n-prior.n-1+jsonb_array_length(zone_list),jsonb_array_length(zone_list)) end nulls last,
      (select count(*) from history h where h.user_id=worker and h.logical_id=a.logical_id),
      (select max(h.day) from history h where h.user_id=worker and h.logical_id=a.logical_id) nulls first,
      a.n) as candidates
    from unnest(crew) worker cross join available a
    left join lateral (select h.day,h.logical_id,h.shift from history h where h.user_id=worker
      order by h.day desc,(h.shift=interval_id) desc,h.shift limit 1) last on true
    left join available prior on prior.logical_id=last.logical_id
    left join lateral (select count(*) n from public.zone_assignments q
      join latest sv on sv.id=q.version_id
      where q.branch_id=version.branch_id and q.day=last.day and q.shift=last.shift
        and exists(select from public.zone_definitions zd join available aa on aa.logical_id=zd.logical_id
          where zd.branch_id=q.branch_id and zd.code=q.zone_code)) last_size on true
    where not exists(select from already r where r.user_id=worker or r.zone_code=a.code or
      (r.space=a.space and exists(select from jsonb_array_elements_text(r.items) t where a.items ? t)))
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
  if (select count(*) from public.zone_assignments q
    where q.version_id=version.id and q.day=service_day and q.shift=interval_id)<>cardinality(crew) then
    raise sqlstate 'PT409' using message=format('Невозможно распределить зоны на %s, интервал %s: проверьте схему и закреплённые зоны.',service_day,interval_id);
  end if;
  return made;
end $$;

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
    if exists (
      select from public.zone_assignments q join public.schedule_versions s on s.id=q.version_id
      where s.id=(select max(prior.id) from public.schedule_versions prior
        where prior.period_id=version.period_id and prior.id<version.id)
        and s.service_snapshot->'schemes'<>'[]'::jsonb and q.day>=local_today
        and (q.manual_override or not q.source_recorded)
    ) then
      raise sqlstate 'PT409' using message='В текущем графике есть закреплённые зоны. Сохраните совместимые схемы перед публикацией.';
    end if;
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
  insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code,manual_override,source_recorded)
  select version.branch_id,p_version,day,shift,user_id,zone_code,manual_override,source_recorded from public.zone_assignments
  where version_id=previous.id and day<local_today on conflict do nothing;
  for service_day in select distinct day from public.assignments where version_id=p_version and day>=local_today order by day loop
    for interval_row in select * from jsonb_array_elements(version.service_snapshot->'intervals') loop
      crew := public.schedule_shift_members(p_version,service_day,interval_row->>'id');
      if cardinality(crew)=0 then continue; end if;
      if previous.id is not null
        and previous.service_snapshot - 'shifts' is not distinct from version.service_snapshot - 'shifts'
        and crew=public.schedule_shift_members(previous.id,service_day,interval_row->>'id')
      then
        insert into public.zone_assignments(branch_id,version_id,day,shift,user_id,zone_code,manual_override,source_recorded)
        select version.branch_id,p_version,day,shift,user_id,zone_code,manual_override,source_recorded from public.zone_assignments
        where version_id=previous.id and day=service_day and shift=interval_row->>'id' on conflict do nothing;
        get diagnostics inserted=row_count;
        made := made+inserted;
        if exists(select from public.zone_assignments where version_id=p_version and day=service_day and shift=interval_row->>'id') then
          continue;
        end if;
      end if;
      select scheme->'zones' into zone_list
      from jsonb_array_elements(version.service_snapshot->'schemes') with ordinality entry(scheme,position)
      where scheme->>'interval'=interval_row->>'id' and jsonb_array_length(scheme->'zones')=cardinality(crew)
        and not exists(
          select from jsonb_array_elements(version.service_snapshot->'zones') z
          join jsonb_array_elements(version.service_snapshot->'spaces') space on space->>'id'=z->>'space'
          where scheme->'zones' ? (z->>'id') and space->>'active'='false'
        )
      order by position limit 1;
      if zone_list is null then
        raise exception 'Нет активной схемы зон для интервала «%», дата %, сотрудников %',
          interval_row->>'name',service_day,cardinality(crew);
      end if;
      made:=made+public.allocate_zone_interval(version,previous.id,service_day,interval_row->>'id',crew,zone_list);
    end loop;
  end loop;
  return made;
end $$;

notify pgrst,'reload schema';
commit;

begin;

alter table public.schedule_versions add column service_snapshot jsonb;
alter table public.assignments drop constraint assignments_shift_check;
alter table public.assignments add constraint assignments_shift_check
  check (shift in ('у','в','у/в','д') or shift ~ '^s-[a-f0-9]{32}$');
alter table public.availability drop constraint availability_choice_check;
alter table public.availability add constraint availability_choice_check
  check (choice in ('off','morning','evening','both','day') or choice ~ '^s-[a-f0-9]{32}$');
drop trigger seed_zones on public.branches;

create function public.branch_operations() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare branch uuid := public.current_branch(); rules jsonb; rev bigint;
begin
  if branch is null then raise insufficient_privilege; end if;
  select settings->'operations', revision into rules, rev
  from public.branch_settings_versions where branch_id=branch order by revision desc limit 1;
  if public.is_admin() then return jsonb_build_object('revision',rev,'operations',rules); end if;
  return jsonb_build_object('operations',case when rules is not null then
    jsonb_build_object(
      'shifts',(select coalesce(jsonb_agg(x-'maxPerDay'),'[]') from jsonb_array_elements(rules->'shifts') x),
      'intervals',(select coalesce(jsonb_agg(x-array['minimum','target','week','exceptions']),'[]')
        from jsonb_array_elements(rules->'intervals') x)) end);
end $$;

create function public.save_branch_operations(value jsonb, expected_revision bigint) returns bigint
language plpgsql security definer set search_path='' as $$
declare branch uuid := public.current_branch(); previous public.branch_settings_versions;
  saved bigint; row_value jsonb; field text; item text; requirement jsonb;
  physical_code text; latest_zones jsonb := '[]'; expected_operations jsonb;
  intervals text[]; shifts text[]; spaces text[]; zones text[];
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  if jsonb_typeof(value) is distinct from 'object' or octet_length(value::text)>65536
  then raise exception 'Некорректные настройки филиала' using errcode='22023'; end if;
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
      where coalesce(x->>'id','') !~ '^[a-zа-я0-9/-]{1,40}$'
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
    or coalesce(value#>>'{rules,maxConsecutive}','') !~ '^([1-9]|[1-5][0-9]|60)$'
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
    and previous.settings->'operations' is distinct from expected_operations then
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
    physical_code := item;
    if exists(select from public.zone_definitions where branch_id=branch and code=physical_code and
        (title,tables_label) is distinct from (row_value->>'name',row_value->>'items')) then
      physical_code := item || '-' || md5(jsonb_build_array(row_value->'name',row_value->'space',row_value->'items')::text);
    end if;
    insert into public.zone_definitions(branch_id,code,title,tables_label)
    values(branch,physical_code,row_value->>'name',row_value->>'items') on conflict do nothing;
    latest_zones := latest_zones || jsonb_build_array(row_value||jsonb_build_object('code',physical_code));
  end loop;
  value := jsonb_set(value,'{zones}',latest_zones);
  insert into public.branch_settings_versions(branch_id,created_by,settings)
  values(branch,auth.uid(),coalesce(previous.settings,'{}')||jsonb_build_object('operations',value))
  returning revision into saved;
  return saved;
end $$;

create function public.snapshot_service_configuration() returns trigger
language plpgsql security definer set search_path='' as $$
declare operations jsonb; period_row public.periods; interval_snapshot jsonb;
begin
  select settings->'operations' into operations from public.branch_settings_versions
  where branch_id=new.branch_id and revision=new.settings_revision;
  new.service_snapshot := operations - array['rules','task_policy'];
  if operations is not null then
    select * into strict period_row from public.periods where id=new.period_id and branch_id=new.branch_id;
    select coalesce(jsonb_agg(case when x ? 'exceptions' then jsonb_set(x,'{exceptions}',
      (select coalesce(jsonb_agg(d),'[]') from jsonb_array_elements(x->'exceptions') d
        where (d->>'day')::date between period_row.start_date and period_row.end_date))
      else x end order by ordinal),'[]') into interval_snapshot
    from jsonb_array_elements(operations->'intervals') with ordinality i(x,ordinal);
    new.service_snapshot := jsonb_set(new.service_snapshot,'{intervals}',interval_snapshot);
  end if;
  return new;
end $$;
create trigger snapshot_service before insert on public.schedule_versions
for each row when (new.settings_revision is not null)
execute function public.snapshot_service_configuration();

create function public.shift_intervals(configuration jsonb, code text) returns setof text
language sql immutable set search_path='' as $$
  select jsonb_array_elements_text(x->'intervals')
  from jsonb_array_elements(configuration->'shifts') x where x->>'id'=code
  union all
  select legacy.interval from (values ('у','morning'),('в','evening'),
    ('д','morning'),('д','evening'),('у/в','morning'),('у/в','evening')) legacy(code,interval)
  where configuration is null and legacy.code=shift_intervals.code
$$;

create or replace function public.schedule_shift_members(p_version bigint, p_day date, p_shift text) returns uuid[]
language sql stable security definer set search_path='' as $$
  select coalesce(array_agg(distinct a.user_id order by a.user_id), array[]::uuid[])
  from public.assignments a join public.schedule_versions v on a.version_id=v.id
  where a.version_id=p_version and a.day=p_day and
    p_shift in (select public.shift_intervals(v.service_snapshot,a.shift))
$$;

create function public.check_configured_assignment() returns trigger
language plpgsql security definer set search_path='' as $$
declare configuration jsonb;
begin
  select service_snapshot into configuration from public.schedule_versions where id=new.version_id;
  if configuration is null then
    if new.shift not in ('у','в','д','у/в') then raise exception 'Сначала настройте типы смен филиала'; end if;
  elsif not exists (select from jsonb_array_elements(configuration->'shifts') x
      where x->>'id'=new.shift and x->>'active'='true') then
    raise exception 'Тип смены неактивен или недоступен в филиале';
  end if;
  return new;
end $$;
create trigger configured_assignment before insert or update on public.assignments
for each row execute function public.check_configured_assignment();

revoke all on function public.branch_operations(),public.save_branch_operations(jsonb,bigint),
  public.snapshot_service_configuration(),public.shift_intervals(jsonb,text),
  public.check_configured_assignment() from public,anon,authenticated;
grant execute on function public.branch_operations(),public.save_branch_operations(jsonb,bigint) to authenticated;
notify pgrst,'reload schema';
commit;

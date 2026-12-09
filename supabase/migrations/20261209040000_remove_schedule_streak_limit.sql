begin;

create or replace function public.branch_operations() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare branch uuid := public.current_branch(); rules jsonb; rev bigint;
begin
  if branch is null then raise insufficient_privilege; end if;
  select settings->'operations', revision into rules, rev
  from public.branch_settings_versions where branch_id=branch order by revision desc limit 1;
  if public.is_admin() then return jsonb_build_object('revision',rev,'operations',rules #- '{rules,maxConsecutive}'); end if;
  return jsonb_build_object('operations',case when rules is not null then
    jsonb_build_object(
      'shifts',(select coalesce(jsonb_agg(x-'maxPerDay'),'[]') from jsonb_array_elements(rules->'shifts') x),
      'intervals',(select coalesce(jsonb_agg(x-array['minimum','target','week','exceptions']),'[]')
        from jsonb_array_elements(rules->'intervals') x)) end);
end $$;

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

create or replace function public.validate_configured_schedule() returns trigger
language plpgsql security definer set search_path='' as $$
declare version public.schedule_versions; period_row public.periods; settings jsonb; rules jsonb;
  problem record; invalid boolean; roster jsonb;
begin
  for version in select v.* from public.schedule_versions v
    where v.id in (select distinct version_id from inserted_assignments) and v.service_snapshot is not null
  loop
    select * into strict period_row from public.periods where id=version.period_id;
    select settings_row.settings->'operations' into strict settings
    from public.branch_settings_versions settings_row
    where settings_row.branch_id=version.branch_id and settings_row.revision=version.settings_revision;
    rules := settings->'rules';
    select jsonb_agg(jsonb_build_object('day',day,'user_id',user_id,'shift',shift)) into roster
    from (
      select a.day,a.user_id,a.shift from inserted_assignments a where a.version_id=version.id
      union all
      (select distinct on (a.user_id,a.day) a.day,a.user_id,a.shift
      from public.assignments a
      join public.schedule_versions v on v.id=a.version_id
      where a.branch_id=version.branch_id and v.period_id<>version.period_id
        and a.day between period_row.start_date-60 and period_row.end_date+60
        and a.day not between period_row.start_date and period_row.end_date
        and not exists(select from public.schedule_versions newer where newer.period_id=v.period_id and newer.id>v.id)
      order by a.user_id,a.day,a.version_id desc)
    ) rows_for_validation;

    select exists(
      select from inserted_assignments a
      left join public.availability p on p.period_id=version.period_id and p.user_id=a.user_id and p.day=a.day
      join jsonb_array_elements(settings->'shifts') shift_type on shift_type->>'id'=a.shift
      where a.version_id=version.id and (p.choice='off' or
        (rules->>'wishes'='required' and not coalesce(p.choice in (a.shift,shift_type->>'wish'),false)))
    ) into invalid;
    if invalid then raise exception 'Назначение нарушает доступность или обязательное пожелание сотрудника'; end if;
    if exists(
      select from inserted_assignments a
      join jsonb_array_elements(settings->'shifts') s on s->>'id'=a.shift
      where a.version_id=version.id and coalesce((s->>'maxPerDay')::int,0)>0
      group by a.day,a.shift,s->>'maxPerDay' having count(*)>(s->>'maxPerDay')::int
    ) then raise exception 'Превышен дневной лимит для типа смены'; end if;

    if exists(
      select from jsonb_to_recordset(roster) a(user_id uuid,day date)
      group by a.user_id,date_trunc('week',a.day)
      having bool_or(a.day between period_row.start_date and period_row.end_date) and count(*)>(rules->>'maxDays')::int
    ) then raise exception 'Превышен недельный лимит рабочих дней'; end if;

    if exists(
      select from jsonb_to_recordset(roster) a(user_id uuid,day date)
      where a.day between period_row.start_date and period_row.end_date group by a.user_id
      having period_row.end_date-period_row.start_date+1-count(*)<(rules->>'daysOff')::int
    ) then raise exception 'Недостаточно выходных за период'; end if;

    if exists(
      select from jsonb_to_recordset(roster) a(user_id uuid,day date,shift text)
      join jsonb_to_recordset(roster) b(user_id uuid,day date,shift text) on b.user_id=a.user_id and b.day=a.day+1
      cross join jsonb_array_elements(rules->'transitions') rule
      where rule->>'mode'='required' and rule->>'from'=a.shift and rule->>'to'=b.shift
        and (a.day between period_row.start_date and period_row.end_date or b.day between period_row.start_date and period_row.end_date)
    ) then raise exception 'Нарушена обязательная последовательность смен'; end if;

    if exists(
      select from jsonb_to_recordset(roster) a(user_id uuid,day date,shift text)
      join jsonb_to_recordset(roster) b(user_id uuid,day date,shift text) on b.user_id=a.user_id and b.day=a.day+1
      join jsonb_array_elements(settings->'shifts') x on x->>'id'=a.shift
      join jsonb_array_elements(settings->'shifts') y on y->>'id'=b.shift
      where nullif(x->>'end','') < nullif(x->>'start','') and nullif(y->>'start','') < nullif(x->>'end','')
        and (a.day between period_row.start_date and period_row.end_date or b.day between period_row.start_date and period_row.end_date)
    ) then raise exception 'Ночная смена пересекается со следующей сменой сотрудника'; end if;

    for problem in
      select tested.*, cardinality(public.schedule_shift_members(version.id,tested.day,tested.interval_id)) as actual
      from (
        select service_day as day, i->>'id' as interval_id, i->>'name' as label,
          coalesce(
            (version.staffing_snapshot->'dates'->to_char(service_day,'YYYY-MM-DD')->>
              (case i->>'id' when 'morning' then 0 when 'evening' then 2 end))::int,
            (exception->>'minimum')::int, (i->'week'->(extract(isodow from service_day)::int-1)->>0)::int,
            (i->>'minimum')::int) as minimum,
          coalesce(
            (version.staffing_snapshot->'dates'->to_char(service_day,'YYYY-MM-DD')->>
              (case i->>'id' when 'morning' then 1 when 'evening' then 3 end))::int,
            (exception->>'target')::int, (i->'week'->(extract(isodow from service_day)::int-1)->>1)::int,
            (i->>'target')::int) as target
        from (select period_row.start_date+g as service_day
          from generate_series(0,period_row.end_date-period_row.start_date) g) days
        cross join jsonb_array_elements(settings->'intervals') i
        left join lateral (select x as exception from jsonb_array_elements(i->'exceptions') x
          where x->>'day'=to_char(service_day,'YYYY-MM-DD')) date_override on true
      ) tested
    loop
      if problem.actual<problem.minimum then
        raise exception 'Недостаточно сотрудников: %, %, назначено %, минимум %',
          problem.day,problem.label,problem.actual,problem.minimum;
      end if;
      if rules->>'overlap'='false' and problem.actual>problem.target then
        raise exception 'Превышена цель по численности: %, %, назначено %, цель %',
          problem.day,problem.label,problem.actual,problem.target;
      end if;
    end loop;
  end loop;
  return null;
end $$;

commit;

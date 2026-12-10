begin;

create table public.department_schedule_settings (
  id bigint generated always as identity primary key,
  branch_id uuid not null, department_id uuid not null,
  settings jsonb not null, actor_id uuid not null, created_at timestamptz not null default clock_timestamp(),
  foreign key(branch_id,department_id) references public.departments(branch_id,id)
);
create index department_settings_latest on public.department_schedule_settings(department_id,id desc);
create table public.period_settings_versions (
  id bigint generated always as identity primary key,
  period_id bigint not null references public.periods(id), base_revision bigint references public.department_schedule_settings(id),
  settings jsonb not null, actor_id uuid not null, created_at timestamptz not null default clock_timestamp(),
  unique(period_id,id)
);
create index period_settings_latest on public.period_settings_versions(period_id,id desc);
alter table public.department_schedule_settings enable row level security;
alter table public.period_settings_versions enable row level security;
revoke all on public.department_schedule_settings,public.period_settings_versions from public,anon,authenticated;
alter table public.schedule_versions add column period_settings_revision bigint,
  add foreign key(period_id,period_settings_revision) references public.period_settings_versions(period_id,id);

create function public.validate_schedule_setting_values(value jsonb) returns void
language plpgsql set search_path='' as $$
declare item jsonb;
begin
  if jsonb_typeof(value) is distinct from 'object'
    or value-array['minimum','target','closed','disabled_shifts']<>'{}'::jsonb
    or (value ? 'closed' and jsonb_typeof(value->'closed')<>'boolean')
    or (value ? 'minimum' and coalesce(value->>'minimum','') !~ '^[0-9]{1,3}$')
    or (value ? 'target' and coalesce(value->>'target','') !~ '^[0-9]{1,3}$')
    or (value ? 'disabled_shifts' and jsonb_typeof(value->'disabled_shifts')<>'array')
  then raise invalid_parameter_value using message='Недопустимые настройки потребности'; end if;
  for item in select * from jsonb_array_elements(value->'disabled_shifts') loop
    if jsonb_typeof(item)<>'string' or length(item#>>'{}') not between 1 and 40 then raise invalid_parameter_value; end if;
  end loop;
end $$;

create function public.resolve_period_requirements(p_base jsonb,p_patch jsonb,p_start date,p_end date)
returns jsonb language plpgsql set search_path='' as $$
declare entry jsonb; day_value date; settings jsonb; combined jsonb; result jsonb:='{}';
  date_bounds daterange[]:='{}'; span_bounds daterange[]:='{}'; bounds daterange;
  first_day date; last_day date; special_dates jsonb; spans jsonb;
begin
  if p_start is null or p_end is null or p_end-p_start not between 0 and 30 then raise invalid_parameter_value; end if;
  if jsonb_typeof(p_patch) is distinct from 'object'
    or p_patch-array['default','dates','ranges']<>'{}'::jsonb
    or octet_length(p_patch::text)>32768 then raise invalid_parameter_value; end if;
  perform public.validate_schedule_setting_values(coalesce(p_patch->'default','{}'));
  special_dates:=coalesce(p_patch->'dates','[]');
  spans:=coalesce(p_patch->'ranges','[]');
  if jsonb_typeof(special_dates)<>'array' or jsonb_typeof(spans)<>'array' then raise invalid_parameter_value; end if;
  for entry in select * from jsonb_array_elements(special_dates) loop
    first_day:=(entry->>'day')::date;
    if first_day is null or first_day not between p_start and p_end then raise invalid_parameter_value; end if;
    bounds:=daterange(first_day,first_day,'[]');
    if exists(select from unnest(date_bounds) b where b && bounds) then
      raise sqlstate 'PT409' using message='Повторяется особая дата';
    end if;
    date_bounds:=array_append(date_bounds,bounds);
    perform public.validate_schedule_setting_values(entry->'values');
  end loop;
  for entry in select * from jsonb_array_elements(spans) loop
    first_day:=(entry->>'from')::date;
    last_day:=(entry->>'through')::date;
    if first_day is null or last_day is null or first_day<p_start or last_day>p_end or first_day>last_day
      then raise invalid_parameter_value; end if;
    bounds:=daterange(first_day,last_day,'[]');
    if exists(select from unnest(span_bounds) b where b && bounds) then
      raise sqlstate 'PT409' using message='Пересекаются диапазоны исключений одного уровня';
    end if;
    span_bounds:=array_append(span_bounds,bounds);
    perform public.validate_schedule_setting_values(entry->'values');
  end loop;
  for day_value in select p_start+i from generate_series(0,p_end-p_start) i loop
    combined:=coalesce(p_base->'ordinary','{}');
    if p_base->'peak_weekdays' @> jsonb_build_array(extract(isodow from day_value)::int)
      then combined:=combined||coalesce(p_base->'peak','{}'); end if;
    combined:=combined||coalesce(p_patch->'default','{}');
    select x->'values' into settings from jsonb_array_elements(spans) x
      where day_value between (x->>'from')::date and (x->>'through')::date;
    combined:=combined||coalesce(settings,'{}');
    select x->'values' into settings from jsonb_array_elements(special_dates) x where (x->>'day')::date=day_value;
    combined:=combined||coalesce(settings,'{}');
    if coalesce((combined->>'minimum')::int,0)>coalesce((combined->>'target')::int,0) then
      raise invalid_parameter_value using message='Минимум превышает цель на одну из дат';
    end if;
    result:=result||jsonb_build_object(day_value,combined);
  end loop;
  return result;
end $$;

create function public.save_department_schedule_settings(p_department uuid,p_expected bigint,p_settings jsonb)
returns bigint language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch(); previous bigint; result bigint; d jsonb;
begin
  if not public.is_admin() or not public.current_module('schedule') or not exists(select from public.departments
    where branch_id=branch and id=p_department) then raise insufficient_privilege; end if;
  if jsonb_typeof(p_settings) is distinct from 'object' or octet_length(p_settings::text)>16384
    or p_settings-array['ordinary','peak','peak_weekdays','timezone','cutoff']<>'{}'::jsonb
    or coalesce(p_settings->>'cutoff','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    or not exists(select from pg_catalog.pg_timezone_names where name=p_settings->>'timezone')
    or jsonb_typeof(p_settings->'peak_weekdays') is distinct from 'array' then raise invalid_parameter_value; end if;
  for d in select * from jsonb_array_elements(p_settings->'peak_weekdays') loop
    if d::text !~ '^[1-7]$' then raise invalid_parameter_value; end if;
  end loop;
  perform public.validate_schedule_setting_values(p_settings->'ordinary');
  perform public.validate_schedule_setting_values(p_settings->'peak');
  perform 1 from public.branches where id=branch for no key update;
  perform pg_advisory_xact_lock(8501,1);
  select max(id) into previous from public.department_schedule_settings where department_id=p_department;
  if previous is distinct from p_expected then raise sqlstate 'PT409'; end if;
  insert into public.department_schedule_settings(branch_id,department_id,settings,actor_id)
    values(branch,p_department,p_settings,auth.uid()) returning id into result;
  return result;
end $$;

create function public.save_period_settings(p_period bigint,p_expected bigint,p_settings jsonb)
returns bigint language plpgsql security definer set search_path='' as $$
declare period public.periods; previous public.period_settings_versions; base public.department_schedule_settings; result bigint;
begin
  select * into period from public.periods where id=p_period and public.scope_allows(branch_id,'schedule');
  if not found or not public.is_admin() then raise insufficient_privilege; end if;
  perform 1 from public.branches where id=period.branch_id for no key update;
  perform pg_advisory_xact_lock(8501,1);
  select * into previous from public.period_settings_versions where period_id=p_period order by id desc limit 1;
  if previous.id is distinct from p_expected then raise sqlstate 'PT409'; end if;
  if previous.id is null then
    select * into base from public.department_schedule_settings where department_id=period.department_id order by id desc limit 1;
  else
    select * into base from public.department_schedule_settings where id=previous.base_revision;
  end if;
  if base.id is null then raise invalid_parameter_value using message='Сохраните постоянные настройки подразделения'; end if;
  insert into public.period_settings_versions(period_id,base_revision,settings,actor_id)
    values(p_period,base.id,jsonb_build_object('timezone',base.settings->>'timezone','cutoff',base.settings->>'cutoff',
      'days',public.resolve_period_requirements(base.settings,p_settings,period.start_date,period.end_date),
      'overrides',p_settings),auth.uid()) returning id into result;
  return result;
end $$;

create function public.period_settings(p_period bigint) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.is_admin() or not exists(select from public.periods where id=p_period
    and public.scope_allows(branch_id,'schedule')) then raise insufficient_privilege; end if;
  return (select jsonb_build_object('revision',id,'base_revision',base_revision,'settings',settings)
    from public.period_settings_versions where period_id=p_period order by id desc limit 1);
end $$;

create function public.pin_period_settings() returns trigger
language plpgsql security definer set search_path='' as $$
declare period public.periods; base public.department_schedule_settings;
begin
  select max(id) into new.period_settings_revision from public.period_settings_versions where period_id=new.period_id;
  if new.period_settings_revision is not null then return new; end if;
  select * into strict period from public.periods where id=new.period_id;
  select * into base from public.department_schedule_settings where department_id=period.department_id order by id desc limit 1;
  if base.id is not null then
    insert into public.period_settings_versions(period_id,base_revision,settings,actor_id)
      values(period.id,base.id,jsonb_build_object('timezone',base.settings->>'timezone','cutoff',base.settings->>'cutoff',
        'days',public.resolve_period_requirements(base.settings,'{}',period.start_date,period.end_date),'overrides','{}'::jsonb),
        new.created_by) returning id into new.period_settings_revision;
  elsif period.department_id is distinct from public.legacy_department(period.branch_id) then
    raise invalid_parameter_value using message='Сохраните постоянные настройки подразделения';
  end if;
  return new;
end $$;
create trigger pin_period_settings before insert on public.schedule_versions
for each row execute function public.pin_period_settings();

create function public.validate_period_settings_publication() returns trigger
language plpgsql set search_path='' as $$
declare snapshot record;
begin
  for snapshot in select v.id,s.settings from public.schedule_versions v
    join public.period_settings_versions s on s.id=v.period_settings_revision
    where v.id in (select distinct version_id from inserted_assignments)
  loop
    if exists(select from inserted_assignments a where a.version_id=snapshot.id
      and (snapshot.settings->'days'->a.day::text->>'closed'='true'
        or (snapshot.settings->'days'->a.day::text->'disabled_shifts') ? a.shift)) then
      raise invalid_parameter_value using message='Смена отключена в настройках периода';
    end if;
    if exists(select from jsonb_each(snapshot.settings->'days') d(day,rule)
      where rule->>'closed' is distinct from 'true'
        and coalesce((rule->>'minimum')::int,0)>(select count(distinct user_id) from inserted_assignments a
          where a.version_id=snapshot.id and a.day=d.day::date)) then
      raise invalid_parameter_value using message='Не соблюдена минимальная потребность периода';
    end if;
  end loop;
  return null;
end $$;
create trigger ab_validate_period_settings after insert on public.assignments
referencing new table as inserted_assignments for each statement execute function public.validate_period_settings_publication();

revoke all on function public.validate_schedule_setting_values(jsonb),public.resolve_period_requirements(jsonb,jsonb,date,date),
  public.pin_period_settings(), public.validate_period_settings_publication(),
  public.save_department_schedule_settings(uuid,bigint,jsonb), public.save_period_settings(bigint,bigint,jsonb),
  public.period_settings(bigint) from public,anon,authenticated;
grant execute on function public.save_department_schedule_settings(uuid,bigint,jsonb),
  public.save_period_settings(bigint,bigint,jsonb),public.period_settings(bigint) to authenticated;
-- Closed days skip inherited interval minima. They still reject submitted assignments.
do $$
declare definition text:=pg_get_functiondef('public.validate_configured_schedule()'::regprocedure);
begin
  if strpos(definition,') date_override on true')=0 then
    raise exception 'Unexpected configured schedule validation definition';
  end if;
  execute replace(definition,') date_override on true',
    ') date_override on true
      where not exists(select from public.period_settings_versions r where r.id=version.period_settings_revision
        and r.settings->''days''->to_char(service_day,''YYYY-MM-DD'')->>''closed''=''true'')');
end $$;

create function public.publish_department_schedule(p_period bigint,p_rows jsonb,p_expected_version bigint,
  p_request_id uuid,p_branch_revision bigint,p_period_revision bigint) returns bigint
language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch(); actual_revision bigint;
begin
  if not public.is_admin() or not public.current_module('schedule') or not exists(
    select from public.periods where id=p_period and branch_id=branch) then raise insufficient_privilege; end if;
  perform 1 from public.branches where id=branch for no key update;
  if not exists(select from public.schedule_publication_requests where request_id=p_request_id) then
    select max(id) into actual_revision from public.period_settings_versions where period_id=p_period;
    if actual_revision is distinct from p_period_revision then
      raise sqlstate 'PT409' using message='Настройки периода изменились. Проверьте график перед публикацией.';
    end if;
  end if;
  return public.publish_schedule_once(p_period,p_rows,p_expected_version,p_request_id,p_branch_revision);
end $$;
revoke all on function public.publish_department_schedule(bigint,jsonb,bigint,uuid,bigint,bigint) from public,anon,authenticated;
grant execute on function public.publish_department_schedule(bigint,jsonb,bigint,uuid,bigint,bigint) to authenticated;
notify pgrst,'reload schema';
commit;

begin;

alter table public.branch_settings_versions add column created_by uuid;
alter table public.schedule_versions add column staffing_snapshot jsonb;

-- Only the legacy branch inherits the existing scheduling targets.
insert into public.branch_settings_versions (branch_id, settings)
select b.id, coalesce(previous.settings, '{}') || jsonb_build_object('staffing', jsonb_build_object(
  'week', jsonb_build_array(
    '[4,4,4,4]'::jsonb, '[4,4,4,4]'::jsonb, '[4,4,4,4]'::jsonb,
    '[4,4,4,4]'::jsonb, '[4,4,4,4]'::jsonb, '[5,5,4,4]'::jsonb, '[5,5,4,4]'::jsonb),
  'dates', '{}'::jsonb))
from public.branches b
left join lateral (
  select settings from public.branch_settings_versions
  where branch_id=b.id order by revision desc limit 1
) previous on true
where b.id = 'b4000000-0000-4000-8000-000000000004';

create or replace function public.snapshot_branch_rules() returns trigger
language plpgsql security definer set search_path='' as $$
declare staffing jsonb; branch_rules jsonb; network_rules jsonb;
begin
  select revision, settings into new.settings_revision, branch_rules
  from public.branch_settings_versions
  where branch_id = new.branch_id order by revision desc limit 1;
  select v.settings into network_rules from public.organization_settings_versions v
  join public.branches b on b.organization_id=v.organization_id
  where b.id=new.branch_id order by v.revision desc limit 1;
  new.rules_snapshot := (coalesce(network_rules,'{}') || coalesce(branch_rules,'{}')) - array['staffing','operations'];
  staffing := branch_rules->'staffing';
  if staffing is not null then
    select jsonb_build_object('dates', coalesce(jsonb_object_agg(day_key, counts), '{}'::jsonb))
      into new.staffing_snapshot
    from (
      select to_char(day_value, 'YYYY-MM-DD') as day_key,
        coalesce(staffing->'dates'->to_char(day_value, 'YYYY-MM-DD'),
          staffing->'week'->(extract(isodow from day_value)::int - 1)) as counts
      from public.periods p
      cross join lateral (select p.start_date + offset_day as day_value
        from generate_series(0, p.end_date - p.start_date) offset_day) days
      where p.id=new.period_id and p.branch_id=new.branch_id
    ) staffing_days;
  end if;
  return new;
end $$;

create function public.get_branch_staffing() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare branch uuid := public.current_branch(); result jsonb;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  select jsonb_build_object('revision', revision, 'staffing', settings->'staffing') into result
  from public.branch_settings_versions where branch_id = branch order by revision desc limit 1;
  return coalesce(result, jsonb_build_object('revision', null, 'staffing', null));
end $$;

create function public.save_branch_staffing(staffing_value jsonb, expected_revision bigint) returns bigint
language plpgsql security definer set search_path='' as $$
declare
  branch uuid := public.current_branch();
  previous public.branch_settings_versions;
  result bigint;
  item jsonb;
  expected_staffing jsonb;
  date_key text;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  if jsonb_typeof(staffing_value) is distinct from 'object'
    or octet_length(staffing_value::text) > 32768
    or jsonb_typeof(staffing_value->'week') is distinct from 'array'
    or jsonb_typeof(staffing_value->'dates') is distinct from 'object'
    or staffing_value - array['week','dates'] <> '{}'::jsonb
  then raise exception 'Некорректная потребность в сотрудниках' using errcode='22023'; end if;
  if jsonb_array_length(staffing_value->'week') <> 7
  then raise exception 'Укажите потребность для всех дней недели' using errcode='22023'; end if;

  for date_key in select jsonb_object_keys(staffing_value->'dates') loop
    if date_key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or not pg_input_is_valid(date_key, 'date')
    then raise exception 'Некорректная дата исключения' using errcode='22023'; end if;
  end loop;

  for item in
    select value from jsonb_array_elements(staffing_value->'week')
    union all select value from jsonb_each(staffing_value->'dates')
  loop
    if item::text !~ '^\[(0|[1-9][0-9]{0,2}), (0|[1-9][0-9]{0,2}), (0|[1-9][0-9]{0,2}), (0|[1-9][0-9]{0,2})\]$'
    then raise exception 'Численность должна быть целым числом от 0 до 999' using errcode='22023'; end if;
    if (item->>0)::int > (item->>1)::int or (item->>2)::int > (item->>3)::int
    then raise exception 'Минимум должен быть целым неотрицательным числом и не превышать цель' using errcode='22023'; end if;
  end loop;

  perform 1 from public.branches where id=branch for no key update;
  select * into previous from public.branch_settings_versions
  where branch_id=branch order by revision desc limit 1;
  select settings->'staffing' into expected_staffing from public.branch_settings_versions
  where branch_id=branch and revision=expected_revision;
  if previous.revision is distinct from expected_revision
    and previous.settings->'staffing' is distinct from expected_staffing then
    raise exception 'Настройки изменились в другом окне. Загрузите текущую версию после проверки своих правок.'
      using errcode='40001';
  end if;
  insert into public.branch_settings_versions(branch_id, settings, created_by)
  values(branch, coalesce(previous.settings,'{}') || jsonb_build_object('staffing',staffing_value), auth.uid())
  returning revision into result;
  return result;
end $$;

-- Preserve the staffing configuration when a legacy caller saves other rules.
create or replace function public.save_branch_rules(settings_value jsonb) returns bigint
language plpgsql security definer set search_path='' as $$
declare
  branch uuid := public.current_branch();
  protected_settings jsonb;
  result bigint;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  if jsonb_typeof(settings_value) is distinct from 'object' or settings_value ?| array['staffing','operations']
    or octet_length(settings_value::text)>65536 then raise exception 'Некорректные настройки'; end if;
  perform 1 from public.branches where id=branch for no key update;
  select jsonb_strip_nulls(jsonb_build_object('staffing',settings->'staffing','operations',settings->'operations'))
  into protected_settings from public.branch_settings_versions
  where branch_id=branch order by revision desc limit 1;
  settings_value := settings_value || coalesce(protected_settings,'{}');
  insert into public.branch_settings_versions(branch_id,settings,created_by)
  values(branch,settings_value,auth.uid()) returning revision into result;
  return result;
end $$;

create function public.publish_schedule_once(
  p_period_id bigint, p_rows jsonb, p_expected_version bigint, p_request_id uuid,
  p_staffing_revision bigint
) returns bigint
language plpgsql security definer set search_path='' as $$
declare branch uuid := public.current_branch(); actual_revision bigint;
begin
  if not public.is_admin() or not exists (
    select from public.periods where id=p_period_id and branch_id=branch
  ) then raise insufficient_privilege; end if;
  perform 1 from public.branches where id=branch for no key update;
  -- Successful retries still return their original receipt after a settings change.
  if not exists (select from public.schedule_publication_requests where request_id=p_request_id) then
    select max(revision) into actual_revision
    from public.branch_settings_versions where branch_id=branch;
    if actual_revision is distinct from p_staffing_revision then
      raise sqlstate 'PT409' using message='Потребность изменилась. Проверьте черновик перед публикацией.';
    end if;
  end if;
  return public.publish_schedule_once(p_period_id,p_rows,p_expected_version,p_request_id);
end $$;

revoke all on function public.get_branch_staffing(), public.save_branch_staffing(jsonb,bigint)
  from public, anon, authenticated;
grant execute on function public.get_branch_staffing(), public.save_branch_staffing(jsonb,bigint)
  to authenticated;
revoke all on function public.publish_schedule_once(bigint,jsonb,bigint,uuid,bigint) from public, anon, authenticated;
grant execute on function public.publish_schedule_once(bigint,jsonb,bigint,uuid,bigint) to authenticated;
notify pgrst,'reload schema';
commit;

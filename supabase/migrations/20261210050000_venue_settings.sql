begin;
create function public.venue_schedule_settings(p_branch uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare branch public.branches; settings jsonb; revision bigint; cutoff time;
begin
  select * into branch from public.branches where id=p_branch;
  if not found or not (public.platform_access() or public.moderates(branch.organization_id)
    or (public.is_admin() and public.current_branch()=branch.id)) then raise insufficient_privilege; end if;
  select s.settings,s.id,d.legacy_cutoff into settings,revision,cutoff
  from public.departments d left join lateral (
    select r.settings,r.id from public.department_schedule_settings r where r.department_id=d.id order by r.id desc limit 1
  ) s on true where d.branch_id=p_branch and d.legacy_default;
  return jsonb_build_object('revision',revision,'opening',settings->>'opening','closing',settings->>'closing',
    'timezone',coalesce(settings->>'timezone','Asia/Bishkek'),
    'cutoff',coalesce(settings->>'cutoff',left(cutoff::text,5)),
    'peak_weekdays',coalesce(settings->'peak_weekdays','[6,7]'));
end $$;

create function public.save_venue_schedule_settings(p_branch uuid,p_expected bigint,p_value jsonb)
returns bigint language plpgsql security definer set search_path='' as $$
declare branch public.branches; department uuid; previous public.department_schedule_settings; revision bigint;
begin
  select * into branch from public.branches where id=p_branch for no key update;
  if not found or not (public.platform_access() or public.moderates(branch.organization_id)) then raise insufficient_privilege; end if;
  if jsonb_typeof(p_value) is distinct from 'object' or octet_length(p_value::text)>1024
    or p_value-array['opening','closing','timezone','cutoff','peak_weekdays']<>'{}'::jsonb
    or coalesce(p_value->>'opening','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    or coalesce(p_value->>'closing','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    or coalesce(p_value->>'cutoff','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    or not exists(select from pg_catalog.pg_timezone_names where name=p_value->>'timezone')
    or jsonb_typeof(p_value->'peak_weekdays') is distinct from 'array' then raise invalid_parameter_value; end if;
  if exists(select from jsonb_array_elements(p_value->'peak_weekdays') d where d::text !~ '^[1-7]$')
    or (select count(*)<>count(distinct d) from jsonb_array_elements(p_value->'peak_weekdays') d) then
    raise invalid_parameter_value;
  end if;
  perform pg_advisory_xact_lock(8501,1);
  department:=public.legacy_department(p_branch);
  select * into previous from public.department_schedule_settings where department_id=department order by id desc limit 1;
  if previous.id is distinct from p_expected then
    raise sqlstate 'PT409' using message='Параметры филиала уже изменены. Откройте форму заново.';
  end if;
  insert into public.department_schedule_settings(branch_id,department_id,settings,actor_id)
    values(p_branch,department,coalesce(previous.settings,'{"ordinary":{},"peak":{}}')||p_value,auth.uid())
    returning id into revision;
  return revision;
end $$;
revoke all on function public.venue_schedule_settings(uuid),public.save_venue_schedule_settings(uuid,bigint,jsonb)
  from public,anon,authenticated;
grant execute on function public.venue_schedule_settings(uuid),public.save_venue_schedule_settings(uuid,bigint,jsonb) to authenticated;
-- Local dates can record different venue hours without altering existing shift identities.
do $$
declare definition text:=pg_get_functiondef('public.validate_schedule_setting_values(jsonb)'::regprocedure);
  keys text:='''minimum'',''target'',''closed'',''disabled_shifts''';
begin
  if strpos(definition,keys)=0 then raise exception 'Unexpected schedule setting keys'; end if;
  definition:=replace(definition,keys,keys||',''opening'',''closing'',''intervals''');
  definition:=replace(definition,'  for item in', $validation$
  if (value ? 'opening' and coalesce(value->>'opening','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
    or (value ? 'closing' and coalesce(value->>'closing','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') then
    raise invalid_parameter_value using message='Укажите часы в формате ЧЧ:ММ';
  end if;
  if value ? 'intervals' then
    if jsonb_typeof(value->'intervals') is distinct from 'object' then raise invalid_parameter_value; end if;
    for item in select rule from jsonb_each(value->'intervals') x(interval,rule) loop
      if jsonb_typeof(item) is distinct from 'object' or item-array['minimum','target']<>'{}'::jsonb
        or coalesce(item->>'minimum','') !~ '^[0-9]{1,3}$' or coalesce(item->>'target','') !~ '^[0-9]{1,3}$'
        or (item->>'minimum')::int>(item->>'target')::int then
        raise invalid_parameter_value using message='Укажите для интервала минимум и цель';
      end if;
    end loop;
  end if;
  for item in$validation$);
  execute definition;
end $$;
do $$
declare definition text:=pg_get_functiondef('public.save_department_schedule_settings(uuid,bigint,jsonb)'::regprocedure);
  marker text:='  for d in select * from jsonb_array_elements';
begin
  if strpos(definition,marker)=0 then raise exception 'Unexpected department settings definition'; end if;
  execute replace(definition,marker,$guard$
  if not (public.platform_access() or public.moderates((select organization_id from public.branches where id=branch))) then
    if exists(select from public.venue_schedule_settings(branch) as v
      where (v->>'timezone',v->>'cutoff',v->'peak_weekdays') is distinct from
      (p_settings->>'timezone',p_settings->>'cutoff',p_settings->'peak_weekdays')) then
      raise insufficient_privilege using message='Часы и дни повышенной нагрузки задаёт модератор организации';
    end if;
  end if;
  for d in select * from jsonb_array_elements$guard$);
end $$;

do $$
declare definition text:=pg_get_functiondef('public.resolve_period_requirements(jsonb,jsonb,date,date)'::regprocedure);
begin
  execute replace(definition,'combined:=coalesce(p_base->''ordinary'',''{}'');',
    'combined:=jsonb_strip_nulls(jsonb_build_object(''opening'',p_base->''opening'',''closing'',p_base->''closing''))
      ||coalesce(p_base->''ordinary'',''{}'');');
end $$;
create function public.merge_period_rules(base jsonb,override_rule jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select base||override_rule||case when base ? 'intervals' or override_rule ? 'intervals' then
    jsonb_build_object('intervals',coalesce(base->'intervals','{}')||coalesce(override_rule->'intervals','{}'))
    else '{}'::jsonb end
$$;
revoke all on function public.merge_period_rules(jsonb,jsonb) from public,anon,authenticated;

do $$
declare definition text:=pg_get_functiondef('public.resolve_period_requirements(jsonb,jsonb,date,date)'::regprocedure);
begin
  definition:=replace(definition,$old$combined:=combined||coalesce(p_base->'peak','{}');$old$,
    $new$combined:=public.merge_period_rules(combined,coalesce(p_base->'peak','{}'));$new$);
  definition:=replace(definition,$old$combined:=combined||coalesce(p_patch->'default','{}');$old$,
    $new$combined:=public.merge_period_rules(combined,coalesce(p_patch->'default','{}'));$new$);
  definition:=replace(definition,$old$combined:=combined||coalesce(settings,'{}');$old$,
    $new$combined:=public.merge_period_rules(combined,coalesce(settings,'{}'));$new$);
  definition:=replace(definition,$old$p_patch-array['default','dates','ranges']$old$,
    $new$p_patch-array['default','ordinary','peak','dates','ranges']$new$);
  definition:=replace(definition,$old$  special_dates:=coalesce$old$,$new$
  perform public.validate_schedule_setting_values(coalesce(p_patch->'ordinary','{}'));
  perform public.validate_schedule_setting_values(coalesce(p_patch->'peak','{}'));
  special_dates:=coalesce$new$);
  execute replace(definition,$old$    select x->'values' into settings from jsonb_array_elements(spans)$old$,$new$
    combined:=public.merge_period_rules(combined,coalesce(p_patch->case
      when p_base->'peak_weekdays' @> jsonb_build_array(extract(isodow from day_value)::int)
      then 'peak' else 'ordinary' end,'{}'));
    select x->'values' into settings from jsonb_array_elements(spans)$new$);
end $$;

do $$
declare definition text:=pg_get_functiondef('public.validate_configured_schedule()'::regprocedure);
  minimum_marker text:='(version.staffing_snapshot->''dates''->to_char(service_day,''YYYY-MM-DD'')->>'||chr(10)||'              (case i->>''id'' when ''morning'' then 0 when ''evening'' then 2 end))::int,';
begin
  if strpos(definition,minimum_marker)=0 then raise exception 'Unexpected staffing validation definition'; end if;
  definition:=replace(definition,'coalesce('||chr(10)||'            '||minimum_marker,
    $replacement$coalesce(
            (select (r.settings->'days'->to_char(service_day,'YYYY-MM-DD')->'intervals'->(i->>'id')->>'minimum')::int
              from public.period_settings_versions r where r.id=version.period_settings_revision),
            $replacement$||minimum_marker);
  definition:=replace(definition,
    $old$and r.settings->'days'->to_char(service_day,'YYYY-MM-DD')->>'closed'='true')$old$,
    $new$and (r.settings->'days'->to_char(service_day,'YYYY-MM-DD')->>'closed'='true'
          or (jsonb_array_length(coalesce(r.settings->'days'->to_char(service_day,'YYYY-MM-DD')->'disabled_shifts','[]'))>0
            and not exists(select from jsonb_array_elements(version.service_snapshot->'shifts') s
              where s->>'active'='true' and (s->'intervals') ? (i->>'id')
                and not ((r.settings->'days'->to_char(service_day,'YYYY-MM-DD')->'disabled_shifts') ? (s->>'id'))))))$new$);
  execute definition;
end $$;
alter table public.schedule_drafts add column period_settings_revision bigint,
  add foreign key(period_id,period_settings_revision) references public.period_settings_versions(period_id,id);
notify pgrst,'reload schema';
commit;

begin;

create function public.validate_configured_schedule() returns trigger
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

    if exists (
      select from (
        select user_id,day,day-row_number() over(partition by user_id order by day)::int as streak
        from jsonb_to_recordset(roster) a(user_id uuid,day date)
      ) runs group by user_id,streak
      having bool_or(day between period_row.start_date and period_row.end_date) and count(*)>(rules->>'maxConsecutive')::int
    ) then raise exception 'Превышено допустимое число рабочих дней подряд'; end if;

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

create trigger aa_validate_configured_schedule after insert on public.assignments
referencing new table as inserted_assignments for each statement
execute function public.validate_configured_schedule();

create function public.validate_branch_task_policy() returns trigger
language plpgsql set search_path='' as $$
declare policy jsonb := new.settings#>'{operations,task_policy}'; rule jsonb; c jsonb;
begin
  if policy is null then return new; end if;
  if jsonb_typeof(policy) is distinct from 'object'
    or policy-array['minimum','target','maximum','rules']<>'{}'::jsonb
    or coalesce(policy->>'minimum','') !~ '^[0-9]{1,3}$'
    or coalesce(policy->>'target','') !~ '^[0-9]{1,3}$'
    or (policy ? 'maximum' and coalesce(policy->>'maximum','') !~ '^[0-9]{1,3}$')
    or jsonb_typeof(policy->'rules') is distinct from 'array'
  then raise exception 'Некорректный контракт распределения задач' using errcode='22023'; end if;
  if (policy->>'minimum')::int>(policy->>'target')::int
    or (policy->>'target')::int>(policy->>'maximum')::int then
    raise exception 'Проверьте пределы нагрузки по задачам' using errcode='22023';
  end if;
  for rule in select * from jsonb_array_elements(policy->'rules') loop
    if jsonb_typeof(rule) is distinct from 'object'
      or coalesce(rule->>'frequency','') not in ('per_interval','daily','weekly')
      or jsonb_typeof(rule->'conditions') is distinct from 'array'
      or coalesce(rule->>'template_id','') !~ '^[1-9][0-9]{0,17}$'
      or not exists(select from public.task_templates t where t.branch_id=new.branch_id and t.id::text=rule->>'template_id')
    then raise exception 'Некорректное правило задачи или шаблон вне филиала' using errcode='22023'; end if;
    for c in select * from jsonb_array_elements(rule->'conditions') loop
      if coalesce(c->>'strength','') not in ('required','preferred')
        or coalesce(c->>'attribute','') not in ('interval','shift','member','declared_gender')
        or length(trim(coalesce(c->>'value',''))) not between 1 and 80
      then raise exception 'Некорректное условие задачи' using errcode='22023'; end if;
      if c->>'attribute'='declared_gender' and length(trim(coalesce(c->>'basis',''))) not between 1 and 500 then
        raise exception 'Укажите основание требования к исполнителю' using errcode='22023';
      end if;
    end loop;
  end loop;
  return new;
end $$;
create trigger validate_branch_task_policy before insert on public.branch_settings_versions for each row
execute function public.validate_branch_task_policy();
revoke all on function public.validate_configured_schedule(),public.validate_branch_task_policy()
  from public,anon,authenticated;
commit;

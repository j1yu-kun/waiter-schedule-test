begin;

create or replace function public.validate_branch_task_policy() returns trigger
language plpgsql set search_path='' as $$
declare policy jsonb := new.settings#>'{operations,task_policy}'; rule jsonb; c jsonb; x text;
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
  if exists(select from jsonb_array_elements(policy->'rules') r
    group by r->>'template_id' having count(*)>1) then
    raise exception 'Шаблон повторяется в настройках' using errcode='22023';
  end if;
  for rule in select * from jsonb_array_elements(policy->'rules') loop
    if jsonb_typeof(rule) is distinct from 'object'
      or coalesce(rule->>'frequency','') not in ('per_interval','daily','weekly','dates','interval')
      or jsonb_typeof(rule->'conditions') is distinct from 'array'
      or coalesce(rule->>'template_id','') !~ '^[1-9][0-9]{0,17}$'
      or not exists(select from public.task_templates t where t.branch_id=new.branch_id and t.id::text=rule->>'template_id')
    then raise exception 'Некорректное правило задачи или шаблон вне филиала' using errcode='22023'; end if;
    if rule ? 'shifts' then
      if jsonb_typeof(rule->'shifts') is distinct from 'array'
        or jsonb_typeof(rule->'active') is distinct from 'boolean'
        or jsonb_typeof(rule->'required') is distinct from 'boolean'
        or coalesce(rule->>'mode','') not in ('auto','manual')
        or coalesce(rule->>'executors','') !~ '^([1-9]|1[0-9]|20)$'
        or coalesce(rule->>'priority','') !~ '^[0-9]{1,2}$'
        or length(btrim(coalesce(rule->>'title',''))) not between 1 and 200
        or jsonb_typeof(rule->'description') is distinct from 'string'
        or length(rule->>'description')>3000
        or rule->>'frequency'='per_interval'
      then raise exception 'Проверьте название, смены и параметры шаблона' using errcode='22023'; end if;
      if jsonb_array_length(rule->'shifts')=0 or exists(
        select from jsonb_array_elements_text(rule->'shifts') s where not exists(
          select from jsonb_array_elements(new.settings#>'{operations,shifts}') shift_type
          where shift_type->>'id'=s))
      then raise exception 'Выберите типы смен филиала' using errcode='22023'; end if;
      case rule->>'frequency'
        when 'weekly' then
          if jsonb_typeof(rule->'weekdays') is distinct from 'array' then raise invalid_parameter_value; end if;
          if jsonb_array_length(rule->'weekdays')=0 or exists(
            select from jsonb_array_elements(rule->'weekdays') d where d::text !~ '^[1-7]$')
          then raise exception 'Выберите дни недели' using errcode='22023'; end if;
        when 'dates' then
          if jsonb_typeof(rule->'dates') is distinct from 'array' then raise invalid_parameter_value; end if;
          if jsonb_array_length(rule->'dates')=0 then raise invalid_parameter_value; end if;
          for x in select * from jsonb_array_elements_text(rule->'dates') loop
            if x !~ '^\d{4}-\d\d-\d\d$' or not pg_input_is_valid(x,'date') then
              raise exception 'Укажите даты в формате ГГГГ-ММ-ДД' using errcode='22023';
            end if;
          end loop;
        when 'interval' then
          if coalesce(rule->>'every','') !~ '^[1-9][0-9]{0,2}$'
            or coalesce(rule->>'anchor','') !~ '^\d{4}-\d\d-\d\d$'
            or not pg_input_is_valid(rule->>'anchor','date')
          then raise exception 'Укажите начальную дату и интервал в днях' using errcode='22023'; end if;
        else null;
      end case;
    end if;
    for c in select * from jsonb_array_elements(rule->'conditions') loop
      if coalesce(c->>'strength','') not in ('required','preferred')
        or coalesce(c->>'attribute','') not in ('interval','shift','member','declared_gender')
        or length(trim(coalesce(c->>'value',''))) not between 1 and 80
      then raise exception 'Некорректное условие задачи' using errcode='22023'; end if;
      if c->>'attribute'='declared_gender' and (length(trim(coalesce(c->>'basis',''))) not between 1 and 500
        or c->>'value' not in ('м','ж')) then
        raise exception 'Укажите явно заявленный пол и основание требования' using errcode='22023';
      end if;
      if c->>'attribute'='member' and not exists(select from public.branch_members m
        where m.branch_id=new.branch_id and m.user_id::text=c->>'value') then
        raise exception 'Сотрудник требования не относится к филиалу' using errcode='22023';
      end if;
    end loop;
  end loop;
  return new;
end $$;

create function public.save_task_configuration(expected_revision bigint, task_rule jsonb, minimum integer)
returns bigint language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch(); prior public.branch_settings_versions; operations jsonb;
  policy jsonb; template bigint;
begin
  if not public.is_admin() or not public.scope_allows(branch,'tasks') then raise insufficient_privilege; end if;
  perform 1 from public.branches where id=branch for no key update;
  select * into prior from public.branch_settings_versions where branch_id=branch order by revision desc limit 1;
  if prior.revision is distinct from expected_revision then
    raise sqlstate 'PT409' using message='Настройки изменились. Обновите раздел и повторите действие.';
  end if;
  operations:=prior.settings->'operations';
  if operations is null then raise exception 'Сначала сохраните типы смен в настройках филиала'; end if;
  policy:=coalesce(operations->'task_policy',jsonb_build_object(
    'minimum',case when branch='b4000000-0000-4000-8000-000000000004' then 1 else 0 end,
    'target',1,'rules','[]'::jsonb));
  if minimum is not null then
    policy:=(policy-'maximum')||jsonb_build_object('minimum',minimum,'target',
      greatest(minimum,(policy->>'target')::int));
    if operations->'task_policy' ? 'maximum' then
      policy:=policy||jsonb_build_object('maximum',operations#>'{task_policy,maximum}');
    end if;
  end if;
  if task_rule is not null then
    if jsonb_typeof(task_rule) is distinct from 'object' or not (task_rule ? 'shifts') then
      raise invalid_parameter_value;
    end if;
    if task_rule->>'template_id' is null then
      insert into public.task_templates(branch_id,title,active,archived)
        values(branch,btrim(task_rule->>'title'),false,true)
        returning id into template;
      task_rule:=task_rule||jsonb_build_object('template_id',template);
    elsif not exists(select from jsonb_array_elements(policy->'rules') r
      where r->>'template_id'=task_rule->>'template_id' and r ? 'shifts') then
      raise insufficient_privilege;
    end if;
    policy:=jsonb_set(policy,'{rules}',coalesce((
      select jsonb_agg(r) from jsonb_array_elements(policy->'rules') r
      where r->>'template_id'<>task_rule->>'template_id'),'[]'::jsonb)||jsonb_build_array(task_rule));
  end if;
  return public.save_branch_operations(jsonb_set(operations,'{task_policy}',policy),expected_revision);
end $$;

create table public.task_assignment_history (
  id bigint generated always as identity primary key,
  branch_id uuid not null,
  task_id bigint not null,
  actor_id uuid,
  previous_member uuid,
  member uuid,
  issue text,
  title text not null,
  day date not null,
  occurred_at timestamptz not null default clock_timestamp()
);
alter table public.task_assignment_history enable row level security;
create policy read_task_history on public.task_assignment_history for select to authenticated
  using(public.is_admin() and public.scope_allows(branch_id,'tasks'));
revoke all on public.task_assignment_history from public,anon,authenticated;
grant select on public.task_assignment_history to authenticated;
create index task_assignment_history_branch_id on public.task_assignment_history(branch_id,id desc);

create function public.record_task_assignment() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous public.task_items;
begin
  if tg_op='UPDATE' then previous:=old;
  elsif new.origin_task_id is not null then
    select q.* into previous from public.schedule_versions v
    join lateral (select id from public.schedule_versions s where s.period_id=v.period_id and s.id<v.id
      order by id desc limit 1) prior on true
    join public.task_items q on q.version_id=prior.id and coalesce(q.origin_task_id,q.id)=new.origin_task_id
    where v.id=new.version_id;
  end if;
  if previous.id is null or (new.user_id,new.assignment_mode,new.assignment_issue)
    is distinct from (previous.user_id,previous.assignment_mode,previous.assignment_issue) then
    insert into public.task_assignment_history(branch_id,task_id,actor_id,previous_member,member,issue,title,day)
    values(new.branch_id,new.id,auth.uid(),previous.user_id,new.user_id,new.assignment_issue,new.title,new.day);
  end if;
  return new;
end $$;
create trigger record_task_assignment after insert or update of user_id,assignment_issue on public.task_items
  for each row execute function public.record_task_assignment();

create function public.manage_task(p_version bigint,p_task bigint,p_day date,p_shift text,p_title text,
  p_description text,p_member uuid,p_expected_member uuid)
returns bigint language plpgsql security definer set search_path='' as $$
declare v public.schedule_versions; task public.task_items; task_shift text; task_day date; result bigint;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(8501,1);
  select * into v from public.schedule_versions where id=p_version and public.scope_allows(branch_id,'tasks');
  if not found then raise insufficient_privilege; end if;
  if v.id is distinct from public.latest_schedule_version(v.period_id) then
    raise sqlstate 'PT409' using message='График был обновлён. Откройте актуальную версию.';
  end if;
  if p_task is not null then
    select * into task from public.task_items where id=p_task and version_id=v.id for update;
    if not found or task.done or task.user_id is distinct from p_expected_member then
      raise sqlstate 'PT409' using message='Назначение изменилось или задача уже выполнена.';
    end if;
    task_shift:=task.shift;
    task_day:=task.day;
  else
    task_shift:=case when p_shift in ('morning','evening') then p_shift else 'type:'||p_shift end;
    task_day:=p_day;
    if length(trim(coalesce(p_title,''))) not between 1 and 200
      or length(coalesce(p_description,''))>3000
      or not exists(select from public.periods where id=v.period_id and p_day between start_date and end_date)
      or not (coalesce(p_shift in ('morning','evening'),false) or exists(
        select from jsonb_array_elements(v.service_snapshot->'shifts') s
        where s->>'id'=p_shift and s->>'active'='true'))
    then raise exception 'Проверьте дату, тип смены и название задачи' using errcode='22023'; end if;
  end if;
  if task_day<(now() at time zone 'Asia/Bishkek')::date then
    raise exception 'Прошедшие задачи доступны в истории';
  end if;
  if p_member is not null and (
    not (p_member=any(public.task_type_members(v.id,task_day,task_shift)))
    or not exists(select from public.branch_members where branch_id=v.branch_id
      and user_id=p_member and active and role='staff')
    or exists(select from jsonb_array_elements(task.policy_rule->'conditions') c
      where c->>'strength'='required'
        and not public.task_condition_matches(c,p_member,substr(task_shift,6),v.service_snapshot))
    or exists(select from public.task_items q where q.version_id=v.id and q.day=task_day
      and q.shift=task_shift and q.template_id=task.template_id and q.user_id=p_member and q.id<>task.id)
  ) then raise exception 'Сотрудник отсутствует на смене, уже назначен или не отвечает требованиям'; end if;
  if p_task is null then
    insert into public.task_items(branch_id,version_id,day,shift,title,description,user_id,assignment_mode,assignment_issue)
      values(v.branch_id,v.id,task_day,task_shift,trim(p_title),coalesce(p_description,''),p_member,'manual',
        case when p_member is null then 'Требуется ручное назначение' end) returning id into result;
    return result;
  end if;
  update public.task_items set user_id=p_member,assignment_mode='manual',
    assignment_issue=case when p_member is null then 'Требуется ручное назначение' end where id=task.id;
  return task.id;
end $$;

create or replace function public.complete_task(p_id bigint,p_done boolean)
returns void language plpgsql security definer set search_path='' as $$
declare task public.task_items; version public.schedule_versions;
begin
  if not public.is_approved() then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(8501,1);
  select * into task from public.task_items where id=p_id and public.scope_allows(branch_id,'tasks') for update;
  if not found then raise insufficient_privilege; end if;
  if task.done and p_done is not true then raise exception 'Выполненная задача сохраняется в истории'; end if;
  if task.policy_rule is null and task.assignment_mode is distinct from 'manual' and not starts_with(task.shift,'type:') then
    perform public.internal_complete_task(p_id,p_done);
    return;
  end if;
  select * into version from public.schedule_versions where id=task.version_id;
  if task.user_id is distinct from auth.uid()
    or task.day<>(now() at time zone 'Asia/Bishkek')::date
    or version.id is distinct from public.latest_schedule_version(version.period_id)
    or not (auth.uid()=any(public.task_type_members(version.id,task.day,task.shift)))
  then raise insufficient_privilege; end if;
  if p_done is not true then raise exception 'Выполненная задача сохраняется в истории'; end if;
  update public.task_items set done=true where id=p_id and done is not true;
end $$;

create or replace function public.reassign_task(p_task_id bigint,p_version_id bigint,p_expected_user uuid,p_new_user uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_new_user is null then raise invalid_parameter_value; end if;
  perform public.manage_task(p_version_id,p_task_id,null,null,null,null,p_new_user,p_expected_user);
end $$;

revoke insert(version_id,day,shift,user_id,title) on public.task_items from authenticated;
revoke select on public.task_items from authenticated;
grant select(id,version_id,day,shift,user_id,title,done,template_id,origin_task_id,created_at,
  branch_id,description,slot,assignment_mode,assignment_issue) on public.task_items to authenticated;

revoke all on function public.save_task_configuration(bigint,jsonb,integer),
  public.manage_task(bigint,bigint,date,text,text,text,uuid,uuid),public.record_task_assignment()
  from public,anon,authenticated,service_role;
grant execute on function public.save_task_configuration(bigint,jsonb,integer),
  public.manage_task(bigint,bigint,date,text,text,text,uuid,uuid) to authenticated;

notify pgrst,'reload schema';
commit;

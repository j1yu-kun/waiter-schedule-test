begin;

alter table public.task_items add column manual_group_id uuid;
create unique index task_items_manual_group_member
  on public.task_items(version_id,manual_group_id,user_id) where manual_group_id is not null;
grant select(manual_group_id) on public.task_items to authenticated;
alter policy read_task_history on public.task_assignment_history using (
  branch_id=(select public.current_branch()) and (select public.is_admin())
  and (select public.current_module('tasks'))
);

-- Search an augmenting path without revisiting a slot or rebuilding an existing assignment.
create function public.assignment_path(edges jsonb, owners jsonb, request text, visited text[])
returns text[] language plpgsql immutable set search_path='' as $$
declare queue text[]:=array[request]; parents jsonb:='{}'; seen text[]:=visited;
  item text; candidate text; owner text; path text[]; head int:=1;
begin
  while head<=cardinality(queue) loop
    item:=queue[head]; head:=head+1;
    for candidate in select value from jsonb_array_elements_text(edges->item) loop
      if candidate=any(seen) then continue; end if;
      seen:=array_append(seen,candidate);
      parents:=parents||jsonb_build_object(candidate,item);
      owner:=owners->>candidate;
      if owner is not null then
        queue:=array_append(queue,owner);
        continue;
      end if;
      path:=array[candidate,item];
      while item<>request loop
        select key into strict candidate from jsonb_each_text(owners) where value=item;
        item:=parents->>candidate;
        path:=path||array[candidate,item];
      end loop;
      return path;
    end loop;
  end loop;
  return null;
end $$;

create function public.match_assignment_slots(edges jsonb, requests text[])
returns jsonb language plpgsql immutable set search_path='' as $$
declare owners jsonb:='{}'; item text; path text[]; i int;
begin
  foreach item in array requests loop
    path:=public.assignment_path(edges,owners,item,'{}');
    if path is null then continue; end if;
    for i in 1..cardinality(path) by 2 loop
      owners:=owners||jsonb_build_object(path[i],path[i+1]);
    end loop;
  end loop;
  return owners;
end $$;

create function public.configured_task_options(v public.schedule_versions,d date,rule jsonb)
returns table(member uuid,shift text) language sql stable set search_path='' as $$
  select a.user_id,a.shift from public.assignments a
  join public.branch_members m on m.branch_id=v.branch_id and m.user_id=a.user_id and m.active and m.role='staff'
  where a.version_id=v.id and a.day=d and rule->'shifts' ? a.shift
    and not exists(select from jsonb_array_elements(rule->'conditions') c
      where c->>'strength'='required'
        and not public.task_condition_matches(c,a.user_id,a.shift,v.service_snapshot))
$$;

create function public.allocate_configured_task_day(v public.schedule_versions,p_previous bigint,d date,policy jsonb)
returns integer language plpgsql set search_path='' as $$
declare options jsonb;
  edges jsonb; demands text[]; matches jsonb; selected uuid; item record; crew_shift text;
  worker_tasks jsonb; existing_load jsonb; prior_load jsonb; extra_matches jsonb;
  made int:=0; minimum int; maximum int; fallback_shift text;
begin
  minimum:=coalesce((policy->>'minimum')::int,0);
  maximum:=coalesce((policy->>'maximum')::int,2147483647);
  select jsonb_agg(r order by (r->>'required')::boolean desc,(r->>'priority')::int desc,r->>'template_id')
  into options
  from jsonb_array_elements(policy->'rules') r
  where r->>'active'='true' and public.task_rule_applies(r,d)
    and r ? 'shifts' and not exists(select from public.task_items q
      where q.version_id=v.id and q.day=d and q.template_id::text=r->>'template_id')
    and (p_previous is null or exists (
      select from jsonb_array_elements_text(r->'shifts') s
      where public.task_type_members(p_previous,d,'type:'||s)
        is distinct from public.task_type_members(v.id,d,'type:'||s)));
  if options is null then return 0; end if;

  -- Expand only missing units of minimum workload. Existing assignments are fixed.
  with rules as materialized (
    select r,o.member from jsonb_array_elements(options) r
    cross join lateral public.configured_task_options(v,d,r) o
    where r->>'mode'='auto'
  ), latest as materialized (
    select distinct on (period_id) id from public.schedule_versions
    where branch_id=v.branch_id order by period_id,id desc
  ), history as materialized (
    select q.user_id,q.template_id,max(q.day) as last_day,
      count(*) filter(where q.day>=d-28) as recent_load
    from public.task_items q join latest sv on sv.id=q.version_id
    where q.branch_id=v.branch_id and q.day<d
    group by q.user_id,q.template_id
  ), candidates as (
    select rules.member, jsonb_agg(r->>'template_id' order by
      (r->>'required')::boolean desc, (r->>'priority')::int desc, h.last_day nulls first,
      r->>'template_id') as tasks,
      (select count(*)::int from public.task_items q
        where q.version_id=v.id and q.day=d and q.user_id=rules.member) as existing,
      coalesce((select sum(recent_load) from history where user_id=rules.member),0) as historical
    from rules left join history h on h.user_id=rules.member and h.template_id::text=r->>'template_id'
    group by rules.member
  ), minimum_slots as (
    select coalesce(jsonb_object_agg(c.member::text||':'||n,c.tasks),'{}') as demand_edges,
      coalesce(array_agg(c.member::text||':'||n order by n,jsonb_array_length(c.tasks),c.historical,c.member),'{}') as demand_ids
    from candidates c cross join lateral generate_series(1,least(minimum-c.existing,jsonb_array_length(c.tasks))) n
  )
  select minimum_slots.demand_edges,minimum_slots.demand_ids,
    coalesce((select jsonb_object_agg(member,tasks) from candidates),'{}'),
    coalesce((select jsonb_object_agg(member,existing) from candidates),'{}'),
    coalesce((select jsonb_object_agg(member,historical) from candidates),'{}')
  into edges,demands,worker_tasks,existing_load,prior_load from minimum_slots;
  matches:=public.match_assignment_slots(edges,demands);

  -- Give each eligible worker at the lowest current load one opportunity per round.
  loop
    with remaining as (
      select worker, jsonb_agg(task order by n) as available,
        (existing_load->>worker)::int+(select count(*) from jsonb_each_text(matches)
          where split_part(value,':',1)=worker) as load
      from jsonb_each(worker_tasks) w(worker,tasks)
      cross join lateral jsonb_array_elements_text(tasks) with ordinality t(task,n)
      where not matches ? task
      group by worker
    )
    select coalesce(jsonb_object_agg(worker||':extra',available),'{}'),
      coalesce(array_agg(worker||':extra' order by jsonb_array_length(available),(prior_load->>worker)::int,worker),'{}')
    into edges,demands from remaining
    where load=(select min(load) from remaining) and load<maximum;
    exit when cardinality(demands)=0;
    extra_matches:=public.match_assignment_slots(edges,demands);
    exit when extra_matches='{}'::jsonb;
    matches:=matches||extra_matches;
  end loop;

  for item in select r as rule,(r->>'template_id')::bigint id
    from jsonb_array_elements(options) r
    order by not (matches ? (r->>'template_id')), (r->>'required')::boolean desc,
      (r->>'priority')::int desc,r->>'template_id'
  loop
    selected:=split_part(matches->>item.id::text,':',1)::uuid;
    select o.shift into crew_shift from public.configured_task_options(v,d,item.rule) o
      where o.member=selected;
    select min(s) into fallback_shift from jsonb_array_elements_text(item.rule->'shifts') s;
    insert into public.task_items(branch_id,version_id,day,shift,template_id,title,description,
      user_id,policy_rule,assignment_mode,assignment_issue)
    values(v.branch_id,v.id,d,'type:'||coalesce(crew_shift,fallback_shift),item.id,
      item.rule->>'title',item.rule->>'description',selected,item.rule||'{"single_occurrence":true}'::jsonb,
      case when item.rule->>'mode'='manual' then 'manual' else 'automatic' end,
      case when selected is not null then null when item.rule->>'mode'='manual' then 'Требуется ручное назначение'
        when not exists(select from public.assignments a where a.version_id=v.id and a.day=d and item.rule->'shifts' ? a.shift)
        then 'В графике нет сотрудников на допустимых сменах'
        when not exists(select from public.configured_task_options(v,d,item.rule))
        then 'Нет сотрудников, отвечающих требованиям'
        else 'Достигнут максимальный объём назначений' end);
    made:=made+1;
  end loop;
  return made;
end $$;

create or replace function public.generate_configured_tasks(p_version bigint,p_previous bigint,p_reconcile boolean)
returns integer language plpgsql set search_path='' as $$
declare v public.schedule_versions; p public.periods; policy jsonb; d date; made int:=0;
begin
  select * into strict v from public.schedule_versions where id=p_version;
  if not public.module_active(v.branch_id,'tasks') then return 0; end if;
  select * into strict p from public.periods where id=v.period_id;
  select settings#>'{operations,task_policy}' into policy from public.branch_settings_versions
    where branch_id=v.branch_id and (p_reconcile or revision=v.settings_revision) order by revision desc limit 1;
  if policy is null then return 0; end if;
  for d in select p.start_date+i from generate_series(
    greatest(0,(now() at time zone 'Asia/Bishkek')::date-p.start_date),p.end_date-p.start_date) i
  loop
    made:=made+public.allocate_configured_task_day(v,p_previous,d,policy);
  end loop;
  return made;
end $$;

create unique index task_items_one_configured_occurrence
  on public.task_items(version_id,day,template_id)
  where policy_rule @> '{"single_occurrence":true}'::jsonb;

-- Existing interval templates retain their cadence and deterministic staff rotation.
do $$
declare body text:=pg_get_functiondef('public.generate_schedule_tasks(bigint,bigint,boolean)'::regprocedure);
begin
  body:=replace(body,'order by random()', 'order by x.id');
  body:=replace(body,'        random()', '        member');
  execute body;
end $$;

-- Use the existing authorization, lock, roster checks and audit triggers for every recipient.
create function public.create_manual_task(p_version bigint,p_day date,p_shift text,p_title text,
  p_description text,p_members uuid[])
returns bigint[] language plpgsql security definer set search_path='' as $$
declare member uuid; result bigint[]:='{}'; group_id uuid:=gen_random_uuid();
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  if cardinality(p_members)>100 or array_position(p_members,null) is not null then
    raise invalid_parameter_value;
  end if;
  if coalesce(cardinality(p_members),0)=0 then
    return array[public.manage_task(p_version,null,p_day,p_shift,p_title,p_description,null,null)];
  end if;
  for member in select distinct unnest(p_members) order by 1 loop
    result:=array_append(result,public.manage_task(p_version,null,p_day,p_shift,p_title,p_description,member,null));
  end loop;
  update public.task_items set manual_group_id=group_id where id=any(result);
  return result;
end $$;

revoke all on function public.assignment_path(jsonb,jsonb,text,text[]),
  public.match_assignment_slots(jsonb,text[]),public.configured_task_options(public.schedule_versions,date,jsonb),
  public.allocate_configured_task_day(public.schedule_versions,bigint,date,jsonb),
  public.create_manual_task(bigint,date,text,text,text,uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.create_manual_task(bigint,date,text,text,text,uuid[]) to authenticated;
create or replace function public.publish_schedule(p_period_id bigint, p_rows jsonb)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  previous_version bigint;
  new_version bigint;
  today date := (now() at time zone 'Asia/Bishkek')::date;
  task record;
  recipient uuid;
  added uuid[];
  removed uuid[];
  version public.schedule_versions;
  policy jsonb;
  issue text;
  recipient_shift text;
begin
  if not public.is_admin() then raise exception 'Требуются права администратора'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'Пустой или неверный график';
  end if;
  if jsonb_array_length(p_rows) = 0 then raise exception 'Пустой или неверный график'; end if;

  -- Serialize selection of the source version with other publications and task RPCs.
  perform pg_advisory_xact_lock(8501, 1);
  if exists (
    select 1 from jsonb_to_recordset(p_rows) as x(user_id uuid, day date, shift text)
    where not exists (
      select 1 from public.periods p
      where p.id = p_period_id and x.day between p.start_date and p.end_date
    )
  ) then
    raise exception 'Дата вне периода';
  end if;

  previous_version := public.latest_schedule_version(p_period_id);
  insert into public.schedule_versions(period_id, created_by)
  values (p_period_id, auth.uid()) returning id into new_version;

  select * into strict version from public.schedule_versions where id=new_version;
  select settings#>'{operations,task_policy}' into policy from public.branch_settings_versions
    where branch_id=version.branch_id and revision=version.settings_revision;

  -- The existing zones trigger runs here in the same transaction.
  insert into public.assignments(version_id, user_id, day, shift)
  select new_version, x.user_id, x.day, x.shift
  from jsonb_to_recordset(p_rows) as x(user_id uuid, day date, shift text);

  for task in
    with shifts as materialized (
      select q.day, q.shift,
        public.task_type_members(previous_version, q.day, q.shift) as old_crew,
        public.task_type_members(new_version, q.day, q.shift) as new_crew
      from (select distinct day, shift from public.task_items where version_id = previous_version) q
    )
    select q.*, s.old_crew, s.new_crew,
      (q.done is not true and q.day >= today and s.old_crew <> s.new_crew
        and not coalesce(q.user_id = any(s.new_crew), false)) as move_required
    from public.task_items q
    join shifts s using (day, shift)
    where q.version_id = previous_version
    order by move_required, q.day, q.shift, q.id
  loop
    recipient := task.user_id;
    issue := task.assignment_issue;
    recipient_shift := task.shift;
    if task.policy_rule @> '{"single_occurrence":true}'::jsonb and task.day>=today
      and not coalesce(task.done,false) and task.assignment_mode='automatic'
      and task.policy_rule->>'mode'='auto' and exists (
        select from jsonb_array_elements_text(task.policy_rule->'shifts') s
        where public.task_type_members(previous_version,task.day,'type:'||s)
          is distinct from public.task_type_members(new_version,task.day,'type:'||s)
      ) then
      if not exists(select from public.configured_task_options(version,task.day,task.policy_rule)
        where member=recipient) then
        select o.member,'type:'||o.shift into recipient,recipient_shift
        from public.configured_task_options(version,task.day,task.policy_rule) o
        order by (select count(*) from public.task_items q where q.version_id=new_version
          and q.day=task.day and q.user_id=o.member),
          (select max(q.day) from public.task_items q join public.schedule_versions sv on sv.id=q.version_id
            where q.branch_id=version.branch_id and q.user_id=o.member and q.template_id=task.template_id
              and q.day<task.day and sv.id=public.latest_schedule_version(sv.period_id)) nulls first,
          o.member limit 1;
        issue:=case when recipient is null then 'Нет сотрудников, отвечающих требованиям' end;
      else
        select 'type:'||o.shift into recipient_shift
        from public.configured_task_options(version,task.day,task.policy_rule) o where o.member=recipient;
      end if;
    elsif task.day>=today and not coalesce(task.done,false) and task.old_crew<>task.new_crew
      and task.assignment_mode in ('manual','legacy_unknown') then
      issue := case when recipient is not null and not (recipient=any(task.new_crew))
        then 'Закреплённый сотрудник отсутствует на смене'
        when recipient is null then 'Требуется ручное назначение' end;

    elsif task.move_required and task.template_id is null then
      recipient:=public.pick_task_member(version,task.day,task.shift,null,null,'{}',policy);
      issue:=case when recipient is null then 'Нет подходящего исполнителя для автоматического назначения' end;
    elsif task.move_required and task.policy_rule is not null then
      if task.policy_rule->>'mode'='auto' then
        recipient := public.pick_task_member(version,task.day,task.shift,task.policy_rule,task.template_id,
          array(select q.user_id from public.task_items q
            where q.version_id=new_version and q.day=task.day and q.shift=task.shift
              and q.template_id=task.template_id and q.user_id is not null),policy);
      end if;
      issue := case when recipient is not null then null
        when task.policy_rule->>'mode'='manual' then 'Требуется ручное назначение'
        when cardinality(task.new_crew)=0 then 'В графике нет сотрудников на эту смену'
        else 'Нет свободных исполнителей, отвечающих требованиям' end;
    elsif task.move_required then
      if cardinality(task.new_crew) = 0 then
        raise exception 'Нельзя убрать смену с невыполненными задачами: %, %', task.day, task.shift;
      end if;

      added := array(select unnest(task.new_crew) except select unnest(task.old_crew));
      removed := array(select unnest(task.old_crew) except select unnest(task.new_crew));
      if cardinality(added) = 1 and cardinality(removed) = 1 and recipient = removed[1] then
        recipient := added[1];
      else
        -- Count the retained tasks first, then distribute the displaced workload.
        select member into recipient
        from unnest(task.new_crew) as crew(member)
        order by (select count(*) from public.task_items q
          where q.version_id = new_version and q.day = task.day and q.shift = task.shift
            and q.user_id = member and q.done is not true), member
        limit 1;
      end if;
    end if;

    insert into public.task_items (
      version_id, day, shift, title, user_id, done, template_id, origin_task_id, created_at,
      description, policy_rule, slot, assignment_mode, assignment_issue, manual_group_id
    )
    values (
      new_version, task.day, coalesce(recipient_shift,task.shift), task.title, recipient, task.done,
      task.template_id, coalesce(task.origin_task_id, task.id), task.created_at,
      task.description, task.policy_rule, task.slot, task.assignment_mode, issue, task.manual_group_id
    );
  end loop;

  perform public.generate_schedule_tasks(new_version, previous_version, false);
end;
$$;

notify pgrst,'reload schema';
commit;

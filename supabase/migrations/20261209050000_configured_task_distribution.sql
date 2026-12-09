begin;

alter table public.task_items
  add column description text not null default '',
  add column policy_rule jsonb,
  add column slot smallint not null default 1,
  add column assignment_mode text,
  add column assignment_issue text;

drop index public.task_items_version_shift_template_unique;
create unique index task_items_version_shift_template_unique
  on public.task_items(version_id,day,shift,template_id)
  where template_id is not null and policy_rule is null;
create unique index task_items_configured_slot_unique
  on public.task_items(version_id,day,shift,template_id,slot)
  where policy_rule is not null;
create index task_items_version_day_member on public.task_items(version_id,day,user_id);
create index task_items_template_member_history on public.task_items(branch_id,template_id,user_id,day desc)
  where template_id is not null;

create function public.task_type_members(p_version bigint,p_day date,p_shift text)
returns uuid[] language sql stable set search_path='' as $$
  select case when left(p_shift,5)='type:' then array(
    select user_id from public.assignments
    where version_id=p_version and day=p_day and shift=substr(p_shift,6)
    order by user_id
  ) else public.schedule_shift_members(p_version,p_day,p_shift) end
$$;

create or replace function public.staff_member_for_task(version_id bigint, task_day date, task_interval text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select from public.schedule_versions v
    where v.id=staff_member_for_task.version_id and public.scope_allows(v.branch_id,'tasks')
      and v.id in (select public.readable_schedule_versions())
      and task_day=(now() at time zone 'Asia/Bishkek')::date
      and auth.uid()=any(public.task_type_members(v.id,task_day,task_interval)))
$$;

alter policy task_items_staff_read_v2 on public.task_items using (
  public.staff_member_for_task(version_id,day,shift)
  and (policy_rule is null and assignment_mode is null or user_id=auth.uid())
);

create function public.task_condition_matches(condition jsonb,member uuid,crew_shift text,configuration jsonb)
returns boolean language sql stable set search_path='' as $$
  select coalesce(case condition->>'attribute'
    when 'shift' then crew_shift=condition->>'value'
    when 'interval' then condition->>'value' in (
      select public.shift_intervals(configuration,crew_shift))
    when 'member' then member::text=condition->>'value'
    when 'declared_gender' then exists (
      select from public.profiles p where p.id=member and p.gender=condition->>'value')
  end,false)
$$;

create function public.pick_task_member(version public.schedule_versions,task_day date,task_shift text,
  rule jsonb,task_template bigint,excluded uuid[],load_policy jsonb)
returns uuid language sql stable set search_path='' as $$
  select crew.member
  from unnest(public.task_type_members(version.id,task_day,task_shift)) crew(member)
  cross join lateral (
    select count(*) as load from public.task_items q
    where q.version_id=version.id and q.day=task_day and q.user_id=crew.member
  ) workload
  where not (crew.member=any(excluded))
    and exists(select from public.branch_members m
      where m.branch_id=version.branch_id and m.user_id=crew.member and m.active and m.role='staff')
    and workload.load < coalesce((load_policy->>'maximum')::int,2147483647)
    and not exists(
      select from jsonb_array_elements(rule->'conditions') c
      where c->>'strength'='required'
        and not public.task_condition_matches(c,crew.member,substr(task_shift,6),version.service_snapshot)
    )
  order by workload.load >= coalesce((load_policy->>'minimum')::int,0),
    (select count(*) from jsonb_array_elements(rule->'conditions') c
      where c->>'strength'='preferred'
        and not public.task_condition_matches(c,crew.member,substr(task_shift,6),version.service_snapshot)),
    workload.load >= coalesce((load_policy->>'target')::int,0), workload.load,
    (select max(q.day) from public.task_items q
      join public.schedule_versions v on v.id=q.version_id
      where q.branch_id=version.branch_id and q.user_id=crew.member
        and q.template_id=task_template and q.day<task_day
        and v.id=public.latest_schedule_version(v.period_id)) nulls first,
    crew.member
  limit 1
$$;

create function public.task_rule_applies(rule jsonb,task_day date)
returns boolean language sql immutable set search_path='' as $$
  select case rule->>'frequency'
    when 'daily' then true
    when 'weekly' then rule->'weekdays' @> jsonb_build_array(extract(isodow from task_day)::int)
    when 'dates' then rule->'dates' ? to_char(task_day,'YYYY-MM-DD')
    when 'interval' then task_day >= (rule->>'anchor')::date
      and mod(task_day-(rule->>'anchor')::date,(rule->>'every')::int)=0
    else false end
$$;

create function public.generate_configured_tasks(p_version bigint,p_previous bigint,p_reconcile boolean)
returns integer language plpgsql set search_path='' as $$
declare v public.schedule_versions; p public.periods; policy jsonb; occurrence record;
  recipient uuid; excluded uuid[]; inserted integer; made integer:=0;
begin
  select * into strict v from public.schedule_versions where id=p_version;
  if not public.module_active(v.branch_id,'tasks') then return 0; end if;
  select * into strict p from public.periods where id=v.period_id;
  select settings#>'{operations,task_policy}' into policy from public.branch_settings_versions
    where branch_id=v.branch_id and (p_reconcile or revision=v.settings_revision)
    order by revision desc limit 1;
  for occurrence in
    select rule, task_day, 'type:'||code as shift, n as slot, (rule->>'template_id')::bigint as template
    from jsonb_array_elements(policy->'rules') rule
    cross join lateral jsonb_array_elements_text(rule->'shifts') code
    cross join lateral generate_series(1,(rule->>'executors')::int) n
    cross join lateral (
      select p.start_date+offset_day as task_day
      from generate_series(greatest(0,(now() at time zone 'Asia/Bishkek')::date-p.start_date),
        p.end_date-p.start_date) offset_day
    ) days
    where rule->>'active'='true' and public.task_rule_applies(rule,task_day)
      and exists(select from jsonb_array_elements(v.service_snapshot->'shifts') s
        where s->>'id'=code and s->>'active'='true')
      and (p_previous is null or public.task_type_members(p_previous,task_day,'type:'||code)
        is distinct from public.task_type_members(p_version,task_day,'type:'||code))
    order by task_day,(rule->>'required')::boolean desc,
      (rule->>'priority')::int desc,template,shift,n
  loop
    if exists (select from public.task_items q where q.version_id=p_version
      and q.day=occurrence.task_day and q.shift=occurrence.shift
      and q.template_id=occurrence.template and q.slot=occurrence.slot) then continue; end if;
    recipient:=null;
    if occurrence.rule->>'mode'='auto' then
      select array(select user_id from public.task_items q where q.version_id=p_version
        and q.day=occurrence.task_day and q.shift=occurrence.shift and q.template_id=occurrence.template
        and q.user_id is not null) into excluded;
      recipient:=public.pick_task_member(v,occurrence.task_day,occurrence.shift,occurrence.rule,
        occurrence.template,excluded,policy);
    end if;
    insert into public.task_items(branch_id,version_id,day,shift,template_id,slot,title,description,
      user_id,policy_rule,assignment_issue)
    values(v.branch_id,p_version,occurrence.task_day,occurrence.shift,occurrence.template,occurrence.slot,
      occurrence.rule->>'title',occurrence.rule->>'description',recipient,occurrence.rule,
      case when recipient is not null then null when occurrence.rule->>'mode'='manual' then 'Требуется ручное назначение'
        when cardinality(public.task_type_members(p_version,occurrence.task_day,occurrence.shift))=0 then 'В графике нет сотрудников на эту смену'
        else 'Нет свободных исполнителей, отвечающих требованиям' end)
    on conflict (version_id,day,shift,template_id,slot) where policy_rule is not null do nothing;
    get diagnostics inserted=row_count;
    made:=made+inserted;
  end loop;
  return made;
end $$;

revoke all on function public.task_type_members(bigint,date,text),
  public.task_condition_matches(jsonb,uuid,text,jsonb),
  public.pick_task_member(public.schedule_versions,date,text,jsonb,bigint,uuid[],jsonb),
  public.task_rule_applies(jsonb,date),public.generate_configured_tasks(bigint,bigint,boolean)
  from public,anon,authenticated,service_role;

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
    if task.day>=today and not coalesce(task.done,false) and task.old_crew<>task.new_crew
      and (task.assignment_mode='manual' or task.template_id is null) then
      issue := case when recipient is not null and not (recipient=any(task.new_crew))
        then 'Назначенный вручную сотрудник отсутствует на смене'
        when recipient is null then 'Требуется ручное назначение' end;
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
      description, policy_rule, slot, assignment_mode, assignment_issue
    )
    values (
      new_version, task.day, task.shift, task.title, recipient, task.done,
      task.template_id, coalesce(task.origin_task_id, task.id), task.created_at,
      task.description, task.policy_rule, task.slot, task.assignment_mode, issue
    );
  end loop;

  perform public.generate_schedule_tasks(new_version, previous_version, false);
end;
$$;

-- Keep publication available through the existing authenticated RPC contract.

-- Preserve the deployed legacy generator and its branch scoping while adding configured slots.
do $$
declare body text:=pg_get_functiondef('public.generate_schedule_tasks(bigint,bigint,boolean)'::regprocedure);
begin
  if position('where template_id is not null' in body)=0
    or position('return made;' in body)=0 then raise exception 'Unexpected legacy task generator'; end if;
  body:=replace(body,'where template_id is not null','where template_id is not null and policy_rule is null');
  body:=replace(body,'q.template_id = x.id and not q.done','q.template_id = x.id and q.policy_rule is null and not q.done');
  body:=replace(body,'and q.day = r.day and q.shift = r.shift and q.user_id = member',
    'and q.day = r.day and q.user_id = member');
  body:=replace(body,'return made;','return made + public.generate_configured_tasks(p_version,p_previous,p_reconcile);');
  execute body;
end $$;

commit;

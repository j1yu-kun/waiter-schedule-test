begin;

-- assignment_mode and the zone provenance bits are the existing sources of truth.
alter table public.task_items disable trigger record_task_assignment;
update public.task_items set assignment_mode=case
  when policy_rule->>'mode'='auto' then 'automatic' else 'legacy_unknown' end
where assignment_mode is null;
alter table public.task_items enable trigger record_task_assignment;
alter table public.task_items alter column assignment_mode set default 'automatic',
  alter column assignment_mode set not null,
  add check (assignment_mode in ('automatic','manual','legacy_unknown'));
alter table public.zone_assignments add column assignment_source text generated always as (
  case when manual_override then 'manual' when source_recorded then 'automatic' else 'legacy_unknown' end
) stored;

alter policy task_items_staff_read_v2 on public.task_items using (
  public.staff_member_for_task(version_id,day,shift)
  and (user_id=auth.uid() or policy_rule is null and
    (assignment_mode='legacy_unknown' or template_id is not null and assignment_mode='automatic'))
);

-- Update both sides atomically without dropping the rows that supply audit history.
do $$
declare body text:=replace(pg_get_functiondef('public.internal_swap_employee_zones(bigint,date,text,uuid,uuid,text,text)'::regprocedure),chr(13),'');
  target text:=$old$  delete from public.zone_assignments
  where version_id = p_version
    and day = p_day and shift = p_shift
    and user_id in (p_user_a, p_user_b);

  insert into public.zone_assignments
    (version_id, day, shift, zone_code, user_id)
  values
    (p_version, p_day, p_shift, actual_b, p_user_a),
    (p_version, p_day, p_shift, actual_a, p_user_b);$old$;
begin
  if strpos(body,target)=0 then raise exception 'Unexpected legacy zone swap'; end if;
  execute replace(body,target,$new$  update public.zone_assignments
    set zone_code=case when user_id=p_user_a then actual_b else actual_a end,
      manual_override=true,source_recorded=true
    where version_id=p_version and day=p_day and shift=p_shift and user_id in (p_user_a,p_user_b);$new$);
end $$;

do $$
declare body text:=replace(pg_get_functiondef('public.generate_schedule_tasks(bigint,bigint,boolean)'::regprocedure),chr(13),'');
begin
  execute replace(body,'q.policy_rule is null and not q.done',
    'q.policy_rule is null and q.assignment_mode=''automatic'' and not q.done');
end $$;


alter table public.task_assignment_history add column previous_source text,
  add column source text not null default 'legacy_unknown';
create or replace function public.record_task_assignment() returns trigger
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
    insert into public.task_assignment_history(branch_id,task_id,actor_id,previous_member,member,issue,title,day,previous_source,source)
    values(new.branch_id,new.id,auth.uid(),previous.user_id,new.user_id,new.assignment_issue,new.title,new.day,
      previous.assignment_mode,new.assignment_mode);
  end if;
  return new;
end $$;
drop trigger record_task_assignment on public.task_items;
create trigger record_task_assignment after insert or update of user_id,assignment_issue,assignment_mode on public.task_items
  for each row execute function public.record_task_assignment();

create table public.zone_assignment_history (
  id bigint generated always as identity primary key,
  branch_id uuid not null, version_id bigint not null, day date not null, shift text not null,
  member uuid not null, actor_id uuid, previous_zone text, zone text,
  previous_source text, source text not null, occurred_at timestamptz not null default clock_timestamp()
);
alter table public.zone_assignment_history enable row level security;
create policy read_zone_history on public.zone_assignment_history for select to authenticated
using (branch_id=(select public.current_branch()) and (select public.is_admin()) and (select public.current_module('zones')));
revoke all on public.zone_assignment_history from public,anon,authenticated;
grant select on public.zone_assignment_history to authenticated;
create index zone_assignment_history_version_day on public.zone_assignment_history(branch_id,version_id,day,id desc);

create function public.record_zone_assignment() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_zone text; old_source text;
begin
  if tg_op='UPDATE' then
    old_zone:=old.zone_code;
    old_source:=old.assignment_source;
  else
    select q.zone_code,q.assignment_source into old_zone,old_source
    from public.schedule_versions v
    join lateral (select id from public.schedule_versions s where s.period_id=v.period_id and s.id<v.id
      order by id desc limit 1) prior on true
    join public.zone_assignments q on q.version_id=prior.id and q.day=new.day and q.shift=new.shift and q.user_id=new.user_id
    where v.id=new.version_id and v.branch_id=new.branch_id;
  end if;
  if (old_zone,old_source) is distinct from (new.zone_code,new.assignment_source) then
    insert into public.zone_assignment_history(branch_id,version_id,day,shift,member,actor_id,previous_zone,zone,previous_source,source)
    values(new.branch_id,new.version_id,new.day,new.shift,new.user_id,auth.uid(),old_zone,new.zone_code,old_source,new.assignment_source);
  end if;
  return new;
end $$;
create trigger record_zone_assignment after insert or update of zone_code,manual_override,source_recorded on public.zone_assignments
  for each row execute function public.record_zone_assignment();

-- The common authenticated role serves both managers and staff; private columns use RPCs.
revoke select(assignment_mode,assignment_issue,manual_group_id) on public.task_items from authenticated;
revoke select on public.zone_assignments from authenticated;
grant select(branch_id,version_id,day,shift,user_id,zone_code) on public.zone_assignments to authenticated;

create function public.manager_task_assignments(p_version bigint,p_day date)
returns table(id bigint,source text,issue text,can_release boolean)
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.is_admin() or not exists(select from public.schedule_versions
    where schedule_versions.id=p_version and public.scope_allows(branch_id,'tasks')) then raise insufficient_privilege; end if;
  return query select q.id,q.assignment_mode,q.assignment_issue,
    q.assignment_mode='manual' and not coalesce(q.done,false)
  from public.task_items q where q.version_id=p_version and q.day=p_day;
end $$;

create function public.manager_zone_assignments(p_version bigint,p_day date)
returns table(user_id uuid,shift text,source text)
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.is_admin() or not exists(select from public.schedule_versions
    where schedule_versions.id=p_version and public.scope_allows(branch_id,'zones')) then raise insufficient_privilege; end if;
  return query select q.user_id,q.shift,q.assignment_source
    from public.zone_assignments q where q.version_id=p_version and q.day=p_day;
end $$;

create function public.release_task_assignment(p_version bigint,p_task bigint,p_expected_member uuid)
returns void language plpgsql security definer set search_path='' as $$
declare q public.task_items; v public.schedule_versions; worker uuid; code text; policy jsonb;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(8501,1);
  select * into v from public.schedule_versions where id=p_version and public.scope_allows(branch_id,'tasks');
  if not found then raise insufficient_privilege; end if;
  select * into q from public.task_items where id=p_task and version_id=p_version for update;
  if not found or v.id is distinct from public.latest_schedule_version(v.period_id)
    or q.done or q.day<(now() at time zone 'Asia/Bishkek')::date or q.assignment_mode<>'manual'
    or q.user_id is distinct from p_expected_member then
    raise sqlstate 'PT409' using message='Открытое ручное назначение изменилось или не поддерживает автоматический подбор.';
  end if;
  select settings#>'{operations,task_policy}' into policy
    from public.branch_settings_versions where branch_id=v.branch_id and revision=v.settings_revision;
  if q.policy_rule ? 'shifts' then
    select o.member,'type:'||o.shift into worker,code from public.configured_task_options(v,q.day,q.policy_rule) o
    cross join lateral (select count(*) as n from public.task_items t where t.version_id=v.id
      and t.day=q.day and t.user_id=o.member and t.id<>q.id) load
    where load.n<coalesce((policy->>'maximum')::int,2147483647)
      and not exists(select from public.task_items t where t.version_id=v.id and t.day=q.day
        and t.template_id=q.template_id and t.user_id=o.member and t.id<>q.id)
    order by load.n,(select max(t.day) from public.task_items t join public.schedule_versions s on s.id=t.version_id
      where t.branch_id=v.branch_id and t.day<q.day and t.template_id=q.template_id and t.user_id=o.member
        and s.id=public.latest_schedule_version(s.period_id)) nulls first,o.member limit 1;
  else
    select candidate.member into worker
    from unnest(public.task_type_members(v.id,q.day,q.shift)) candidate(member)
    join public.branch_members m on m.branch_id=v.branch_id and m.user_id=candidate.member
      and m.active and m.role='staff'
    cross join lateral (select count(*) as n from public.task_items t where t.version_id=v.id
      and t.day=q.day and t.user_id=candidate.member and t.id<>q.id) load
    where load.n<coalesce((policy->>'maximum')::int,2147483647)
    order by load.n,(select max(t.day) from public.task_items t join public.schedule_versions s on s.id=t.version_id
      where t.branch_id=v.branch_id and t.day<q.day and t.template_id=q.template_id and t.user_id=candidate.member
        and s.id=public.latest_schedule_version(s.period_id)) nulls first,candidate.member
    limit 1;
  end if;
  update public.task_items set assignment_mode='automatic',user_id=worker,shift=coalesce(code,q.shift),
    policy_rule=case when q.policy_rule is not null then jsonb_set(q.policy_rule,'{mode}','"auto"') end,
    assignment_issue=case when worker is null then 'Нет подходящего исполнителя для автоматического назначения' end
  where id=q.id;
end $$;

create function public.release_zone_assignment(p_version bigint,p_day date,p_shift text,p_member uuid,p_expected_zone text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if not public.is_admin() or not exists(select from public.schedule_versions
    where id=p_version and public.scope_allows(branch_id,'zones')) then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(8501,1);
  if p_day<(now() at time zone 'Asia/Bishkek')::date or not exists(select from public.schedule_versions v
    where id=p_version and v.id=public.latest_schedule_version(v.period_id)) then
    raise sqlstate 'PT409' using message='Откройте актуальное назначение зоны.';
  end if;
  update public.zone_assignments set manual_override=false,source_recorded=true
  where version_id=p_version and day=p_day and shift=p_shift and user_id=p_member
    and zone_code=p_expected_zone and manual_override;
  if not found then raise sqlstate 'PT409' using message='Ручное назначение зоны изменилось.'; end if;
end $$;

revoke all on function public.record_zone_assignment(),public.manager_task_assignments(bigint,date),
  public.manager_zone_assignments(bigint,date),public.release_task_assignment(bigint,bigint,uuid),
  public.release_zone_assignment(bigint,date,text,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.manager_task_assignments(bigint,date), public.manager_zone_assignments(bigint,date),
  public.release_task_assignment(bigint,bigint,uuid),public.release_zone_assignment(bigint,date,text,uuid,text) to authenticated;

do $$
declare body text:=replace(pg_get_functiondef('public.generate_legacy_zones_for_version(bigint)'::regprocedure),chr(13),'');
  target text:=$old$    delete from public.zone_assignments
    where version_id = p_version
      and day = r.day and shift = r.shift;

    insert into public.zone_assignments
      (version_id, day, shift, zone_code, user_id)
    select
      p_version, r.day, r.shift, e.key, e.value::uuid
    from jsonb_each_text(result_map) e;$old$;
begin
  if strpos(body,target)=0 then raise exception 'Unexpected legacy zone generator'; end if;
  body:=replace(body,'  result_map jsonb;', '  result_map jsonb; prior_provenance jsonb;');
  body:=replace(body,$old$(version_id, day, shift, zone_code, user_id)
    select p_version, day, shift, zone_code, user_id$old$,
    $new$(version_id, day, shift, zone_code, user_id, manual_override, source_recorded)
    select p_version, day, shift, zone_code, user_id, manual_override, source_recorded$new$);
  execute replace(body,target,$new$    select coalesce(jsonb_object_agg(user_id::text,jsonb_build_array(zone_code,manual_override,source_recorded)),'{}')
    into prior_provenance from public.zone_assignments
    where version_id=source_version and day=r.day and shift=r.shift;

    if exists(select from jsonb_each(prior_provenance) old
      where old.key::uuid=any(crew) and (old.value->>1='true' or old.value->>2='false')
      and result_map->>(old.value->>0) is distinct from old.key) then
      raise sqlstate 'PT409' using message='Прежняя схема конфликтует с закреплёнными зонами.';
    end if;

    delete from public.zone_assignments
    where version_id=p_version and day=r.day and shift=r.shift;

    insert into public.zone_assignments(version_id,day,shift,zone_code,user_id,manual_override,source_recorded)
    select p_version,r.day,r.shift,e.key,e.value::uuid,
      coalesce((prior_provenance->e.value->>1)::boolean,false),
      coalesce((prior_provenance->e.value->>2)::boolean,true)
    from jsonb_each_text(result_map) e;$new$);
end $$;

do $$
declare body text:=replace(pg_get_functiondef('public.sync_day_worker_zone(bigint,date,text)'::regprocedure),chr(13),'');
  target text:=$old$    delete from public.zone_assignments z
    where z.version_id = p_version
      and z.day = p_day
      and z.shift = target_shift
      and z.user_id in (worker_id, target_owner);

    insert into public.zone_assignments
      (version_id, day, shift, zone_code, user_id)
    values
      (p_version, p_day, target_shift, target_code, worker_id),
      (p_version, p_day, target_shift, old_code, target_owner);$old$;
begin
  if strpos(body,target)=0 then raise exception 'Unexpected legacy zone synchronization'; end if;
  execute replace(body,target,$new$    if p_source_shift='auto' and exists(select from public.zone_assignments z
      where z.version_id=p_version and z.day=p_day and z.shift=target_shift
        and z.user_id in (worker_id,target_owner) and (z.manual_override or not z.source_recorded)) then
      raise sqlstate 'PT409' using message='Синхронизация интервалов конфликтует с закреплёнными зонами.';
    end if;
    update public.zone_assignments z
    set zone_code=case when z.user_id=worker_id then target_code else old_code end,
      manual_override=p_source_shift<>'auto',source_recorded=true
    where z.version_id=p_version and z.day=p_day and z.shift=target_shift
      and z.user_id in (worker_id,target_owner);$new$);
end $$;

notify pgrst,'reload schema';
commit;

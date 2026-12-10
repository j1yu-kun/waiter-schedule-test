begin;
alter table public.departments add column legacy_cutoff time not null default time '00:00';
update public.departments set legacy_cutoff=time '01:00'
where branch_id='b4000000-0000-4000-8000-000000000004' and legacy_default;

alter table public.task_items add column completed_at timestamptz;
grant select(completed_at) on public.task_items to authenticated;

create function public.task_operating_window(p_version bigint,p_day date,p_user uuid)
returns table(opens_at timestamptz, closes_at timestamptz)
language sql stable security definer set search_path='' as $$
  select (p_day + settings.cutoff) at time zone settings.zone,
    greatest(((p_day+1) + settings.cutoff) at time zone settings.zone,
      (select max(((p_day+1) + (s->>'end')::time) at time zone settings.zone)
       from public.assignments a
       join lateral jsonb_array_elements(v.service_snapshot->'shifts') s on s->>'id'=a.shift
       where a.version_id=v.id and a.day=p_day and a.user_id=p_user
         and nullif(s->>'end','')::time < nullif(s->>'start','')::time))
  from public.schedule_versions v
  join public.periods p on p.id=v.period_id
  join public.departments d on d.id=p.department_id
  left join public.period_settings_versions r on r.id=v.period_settings_revision
  cross join lateral (select coalesce(r.settings->>'timezone','Asia/Bishkek') zone,
    coalesce((r.settings->>'cutoff')::time,d.legacy_cutoff) cutoff) settings
  where v.id=p_version
$$;
revoke all on function public.task_operating_window(bigint,date,uuid) from public,anon,authenticated;

create or replace function public.staff_member_for_task(version_id bigint,task_day date,task_interval text)
returns boolean language sql stable security definer set search_path='' as $$
  select public.is_approved() and exists(select from public.schedule_versions v
    cross join lateral public.task_operating_window(v.id,task_day,auth.uid()) w
    where v.id=staff_member_for_task.version_id and public.scope_allows(v.branch_id,'tasks')
      and v.id in (select public.readable_schedule_versions())
      and now()>=w.opens_at and now()<w.closes_at
      and auth.uid()=any(public.task_type_members(v.id,task_day,task_interval)))
$$;

create or replace function public.complete_task(p_id bigint,p_done boolean)
returns void language plpgsql security definer set search_path='' as $$
declare task public.task_items; version public.schedule_versions; changed_at timestamptz;
begin
  if not public.is_approved() then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(8501,1);
  select * into task from public.task_items where id=p_id and public.scope_allows(branch_id,'tasks') for update;
  if not found or task.user_id is distinct from auth.uid() then raise insufficient_privilege; end if;
  select * into version from public.schedule_versions where id=task.version_id;
  changed_at := clock_timestamp();
  if not public.version_department_access(version.id)
    or version.id is distinct from public.latest_schedule_version(version.period_id)
    or not (auth.uid()=any(public.task_type_members(version.id,task.day,task.shift)))
    or not exists(select from public.task_operating_window(version.id,task.day,auth.uid()) w
      where changed_at>=w.opens_at and changed_at<w.closes_at)
  then raise insufficient_privilege; end if;
  if p_done is not true then raise exception 'Выполненная задача сохраняется в истории'; end if;
  update public.task_items set done=true,completed_at=changed_at where id=p_id and done is not true;
end $$;

do $$
declare definition text := pg_get_functiondef('public.publish_schedule(bigint,jsonb)'::regprocedure);
begin
  if strpos(definition,'assignment_mode, assignment_issue, manual_group_id')=0
    or strpos(definition,'task.assignment_mode, issue, task.manual_group_id')=0 then
    raise exception 'Unexpected task snapshot publication definition';
  end if;
  execute replace(replace(definition,'assignment_mode, assignment_issue, manual_group_id',
    'assignment_mode, assignment_issue, manual_group_id, completed_at'),
    'task.assignment_mode, issue, task.manual_group_id','task.assignment_mode, issue, task.manual_group_id, task.completed_at');
end $$;

create function public.staff_active_tasks()
returns table(id bigint,day date,shift text,title text,user_id uuid,done boolean,description text,service_snapshot jsonb)
language sql stable security definer set search_path='' as $$
  select t.id,t.day,t.shift,t.title,t.user_id,t.done,t.description,jsonb_build_object('shifts',v.service_snapshot->'shifts')
  from public.readable_schedule_versions() k(id)
  join public.schedule_versions v on v.id=k.id
  join public.task_items t on t.version_id=v.id
  where t.day between (now() at time zone 'UTC')::date-2 and (now() at time zone 'UTC')::date+1
    and public.scope_allows(v.branch_id,'tasks')
    and exists(select from public.task_operating_window(v.id,t.day,auth.uid()) w where now()>=w.opens_at and now()<w.closes_at)
    and auth.uid()=any(public.task_type_members(v.id,t.day,t.shift))
    and (t.user_id=auth.uid() or t.policy_rule is null and (t.assignment_mode='legacy_unknown' or t.template_id is not null and t.assignment_mode='automatic'))
  order by t.day,t.shift,t.id
$$;
revoke all on function public.staff_active_tasks() from public,anon,authenticated;
grant execute on function public.staff_active_tasks() to authenticated;
notify pgrst,'reload schema';
commit;

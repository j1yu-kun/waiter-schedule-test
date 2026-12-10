begin;

create table public.departments (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches(id),
  name text not null check (length(btrim(name)) between 1 and 80),
  legacy_default boolean not null default false,
  unique(branch_id,id), unique(branch_id,name)
);
create unique index one_legacy_department on public.departments(branch_id) where legacy_default;
alter table public.departments enable row level security;

-- The historical waiter schedule of B4 has a confirmed hall identity.
-- Other pre-existing branches keep their original, undifferentiated scope.
insert into public.departments(branch_id,name,legacy_default)
select id,case when id='b4000000-0000-4000-8000-000000000004' then 'Зал' else 'Исходное подразделение' end,true
from public.branches;

create function public.legacy_department(branch uuid) returns uuid
language sql stable security definer set search_path='' as $$
  select id from public.departments where branch_id=branch and legacy_default
$$;

create function public.seed_legacy_department() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into public.departments(branch_id,name,legacy_default) values(new.id,'Исходное подразделение',true);
  return new;
end $$;
create trigger seed_legacy_department after insert on public.branches
for each row execute function public.seed_legacy_department();

do $$
declare relation text;
begin
  foreach relation in array array['branch_members','periods','task_templates','zone_definitions'] loop
    execute format('alter table public.%I add column department_id uuid',relation);
    execute format('update public.%I set department_id=public.legacy_department(branch_id)',relation);
    execute format('alter table public.%I alter column department_id set not null,
      add foreign key(branch_id,department_id) references public.departments(branch_id,id)',relation);
  end loop;
end $$;

create function public.default_department() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.department_id is null then new.department_id:=public.legacy_department(new.branch_id); end if;
  return new;
end $$;
do $$
declare relation text;
begin
  foreach relation in array array['branch_members','periods','task_templates','zone_definitions'] loop
    execute format('create trigger default_department before insert on public.%I for each row execute function public.default_department()',relation);
  end loop;
end $$;
create index periods_department_dates on public.periods(branch_id,department_id,start_date,end_date);
create index branch_members_department on public.branch_members(branch_id,department_id,user_id) where active;

create function public.department_access(branch uuid,department uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select public.is_approved() and branch=public.current_branch() and (
    public.is_admin() or exists(select from public.branch_members m
      where m.branch_id=branch and m.department_id=department and m.user_id=auth.uid() and m.active and m.role='staff'))
$$;
create function public.period_department_access(period bigint) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select from public.periods p where p.id=period and public.department_access(p.branch_id,p.department_id))
$$;
create function public.version_department_access(version bigint) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select from public.schedule_versions s where s.id=version and public.period_department_access(s.period_id))
$$;

create policy read_departments on public.departments for select to authenticated using(public.department_access(branch_id,id));
revoke all on public.departments from public,anon,authenticated;
grant select on public.departments to authenticated;

do $$
declare relation text; predicate text;
begin
  foreach relation in array array['periods','schedule_versions','availability','schedule_drafts',
    'assignments','task_items','task_templates','zone_assignments','zone_definitions'] loop
    predicate:=case
      when relation in ('periods','task_templates','zone_definitions') then 'public.department_access(branch_id,department_id)'
      when relation in ('schedule_versions','availability','schedule_drafts') then 'public.period_department_access(period_id)'
      else 'public.version_department_access(version_id)' end;
    execute format('create policy department_boundary on public.%I as restrictive to authenticated using(%s) with check(%s)',
      relation,predicate,predicate);
  end loop;
end $$;

create or replace function public.readable_schedule_versions() returns setof bigint language sql stable security definer set search_path='' as $$
 select max(v.id) from public.schedule_versions v join public.periods p on p.id=v.period_id
 where v.branch_id=(select public.current_branch()) and (select public.current_module('schedule'))
   and public.department_access(p.branch_id,p.department_id) group by v.period_id
$$;
create or replace function public.in_branch_directory(uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from public.branch_members m where m.user_id=uid and m.active
   and public.department_access(m.branch_id,m.department_id)) or (uid=auth.uid() and public.is_approved())
$$;
create or replace function public.branch_directory() returns table(id uuid,name text,role text)
language sql stable security definer set search_path='' as $$
  select p.id,p.name,m.role
  from public.branch_members m join public.profiles p on p.id=m.user_id
  where m.active and public.department_access(m.branch_id,m.department_id) order by p.name,p.id
$$;

create function public.create_department(p_name text) returns uuid
language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch(); result uuid;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  insert into public.departments(branch_id,name) values(branch,btrim(p_name)) returning id into result;
  return result;
end $$;

create function public.create_department_period(p_department uuid,p_name text,p_start date,p_end date) returns bigint
language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch(); result bigint;
begin
  if not public.is_admin() or not public.current_module('schedule') then raise insufficient_privilege; end if;
  if not exists(select from public.departments where branch_id=branch and id=p_department) then raise insufficient_privilege; end if;
  insert into public.periods(branch_id,department_id,name,start_date,end_date)
    values(branch,p_department,btrim(p_name),p_start,p_end) returning id into result;
  return result;
end $$;

alter table public.branch_members add column job_title text check(length(job_title)<=100);
create function public.set_employee_department(p_user uuid,p_department uuid,p_title text)
returns void language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch();
begin
  if not public.is_admin() or not exists(select from public.departments where branch_id=branch and id=p_department) then
    raise insufficient_privilege;
  end if;
  perform pg_advisory_xact_lock(8501,1);
  if exists(select from public.assignments a join public.schedule_versions v on v.id=a.version_id
    join public.periods p on p.id=v.period_id
    where a.branch_id=branch and a.user_id=p_user and p.department_id<>p_department
      and a.day >= (now() at time zone 'Asia/Bishkek')::date-1
      and v.id=public.latest_schedule_version(p.id)) then
    raise sqlstate 'PT409' using message='У сотрудника остались актуальные смены в прежнем подразделении';
  end if;
  update public.branch_members set department_id=p_department,job_title=nullif(btrim(p_title),'')
  where branch_id=branch and user_id=p_user and active and role='staff';
  if not found then raise insufficient_privilege; end if;
end $$;

create function public.check_assignment_department() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if not exists(select from public.schedule_versions v join public.periods p on p.id=v.period_id
    join public.branch_members m on m.branch_id=p.branch_id and m.department_id=p.department_id
    where v.id=new.version_id and m.user_id=new.user_id and m.active and m.role='staff') then
    raise exception 'Сотрудник не относится к подразделению графика' using errcode='22023';
  end if;
  return new;
end $$;
create trigger check_assignment_department before insert on public.assignments
for each row execute function public.check_assignment_department();

create table public.department_capabilities (
  branch_id uuid not null, department_id uuid not null, user_id uuid not null,
  capability text not null check(capability in ('schedule.prepare','stock.request','hr.prepare')),
  primary key(branch_id,department_id,user_id,capability),
  foreign key(branch_id,department_id) references public.departments(branch_id,id),
  foreign key(branch_id,user_id) references public.branch_members(branch_id,user_id)
);
create table public.department_capability_history (
  id bigint generated always as identity primary key,
  branch_id uuid not null, department_id uuid not null,user_id uuid not null,capability text not null,
  granted boolean not null,actor_id uuid not null,occurred_at timestamptz not null default clock_timestamp()
);
alter table public.department_capabilities enable row level security;
alter table public.department_capability_history enable row level security;
revoke all on public.department_capabilities,public.department_capability_history from public,anon,authenticated;

create function public.set_department_capability(p_department uuid,p_user uuid,p_capability text,p_enabled boolean)
returns void language plpgsql security definer set search_path='' as $$
declare branch uuid:=public.current_branch();
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  perform 1 from public.branch_members
    where branch_id=branch and department_id=p_department and user_id=p_user and active and role='staff' for update;
  if not found then raise insufficient_privilege; end if;
  if p_capability not in ('schedule.prepare','stock.request','hr.prepare') or p_enabled is null then raise invalid_parameter_value; end if;
  if p_enabled then
    insert into public.department_capabilities values(branch,p_department,p_user,p_capability) on conflict do nothing;
  else
    delete from public.department_capabilities where branch_id=branch and department_id=p_department
      and user_id=p_user and capability=p_capability;
  end if;
  if found then
    insert into public.department_capability_history(branch_id,department_id,user_id,capability,granted,actor_id)
    values(branch,p_department,p_user,p_capability,p_enabled,auth.uid());
  end if;
end $$;

create function public.has_department_capability(p_department uuid,p_capability text) returns boolean
language sql stable security definer set search_path='' as $$
  select public.is_approved() and exists(select from public.department_capabilities c
    join public.branch_members m using(branch_id,department_id,user_id)
    where c.branch_id=public.current_branch() and m.active and m.role='staff' and c.user_id=auth.uid()
      and c.department_id=p_department and c.capability=p_capability)
$$;
revoke all on function public.has_department_capability(uuid,text) from public,anon,authenticated;
grant execute on function public.has_department_capability(uuid,text) to authenticated;
revoke all on function public.legacy_department(uuid),public.seed_legacy_department(),public.default_department(),
  public.check_assignment_department(),public.department_access(uuid,uuid),public.period_department_access(bigint),
  public.version_department_access(bigint),public.create_department(text),public.create_department_period(uuid,text,date,date),
  public.set_employee_department(uuid,uuid,text),public.set_department_capability(uuid,uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.department_access(uuid,uuid),public.period_department_access(bigint),
  public.version_department_access(bigint),public.create_department(text),public.create_department_period(uuid,text,date,date),
  public.set_employee_department(uuid,uuid,text),public.set_department_capability(uuid,uuid,text,boolean) to authenticated;

commit;

begin;
create or replace function public.manage_tenant(p_action text,p_org uuid default null,p_branch uuid default null,p_user uuid default null,p_value text default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare platform boolean:=public.platform_access(); org uuid:=p_org; branch uuid:=p_branch;
begin
 if not public.has_active_portal_session() then raise insufficient_privilege; end if;
 if branch is not null then
   select b.organization_id into strict org from public.branches b where b.id=branch for share;
   if org is distinct from p_org then raise insufficient_privilege; end if;
 end if;
 if not platform and not public.moderates(org) then raise insufficient_privilege; end if;
 case p_action
 when 'create_org' then
   if not platform then raise insufficient_privilege; end if;
   insert into public.organizations(name) values(trim(p_value)) returning id into org;
   insert into public.organization_modules select org,x,true from unnest(array['schedule','tasks','zones']::public.portal_module[]) x;
 when 'create_branch' then
   insert into public.branches(organization_id,name) values(org,trim(p_value)) returning id into branch;
 when 'set_org_active' then
   if not platform then raise insufficient_privilege; end if;
   update public.organizations set active=p_value::boolean where id=org;
 when 'set_subscription' then
   if not platform then raise insufficient_privilege; end if;
   update public.organizations set subscription_enabled=p_value::boolean where id=org;
 when 'set_module' then
   if not platform then raise insufficient_privilege; end if;
   insert into public.organization_modules values(org,split_part(p_value,'=',1)::public.portal_module,split_part(p_value,'=',2)::boolean)
   on conflict(organization_id,module) do update set enabled=excluded.enabled;
 when 'set_moderator' then
   if not platform then raise insufficient_privilege; end if;
   insert into public.organization_members values(org,p_user,'org_moderator',p_value::boolean)
   on conflict(organization_id,user_id) do update set active=excluded.active;
 when 'set_branch_admin' then
   if not platform and p_user=auth.uid() then raise insufficient_privilege; end if;
   if branch is null then raise exception 'Филиал обязателен'; end if;
   if not platform and not exists (select from public.branch_members m
     where m.organization_id=org and m.user_id=p_user and m.active) then
     raise insufficient_privilege;
   end if;
   if p_value::boolean then
     if not exists(select from public.profiles where id=p_user) then
       raise exception 'Требуется подтверждённый профиль сотрудника';
     end if;
     insert into public.branch_members values(org,branch,p_user,'branch_admin',true)
     on conflict(branch_id,user_id) do update set role='branch_admin',active=true;
   else
     update public.branch_members set role='staff' where branch_id=branch and user_id=p_user and role='branch_admin';
   end if;
 else raise exception 'Неизвестное действие';
 end case;
 insert into public.platform_actions(actor_id,organization_id,branch_id,action,target)
 values(auth.uid(),org,branch,p_action,coalesce(p_user::text,p_value));
 return coalesce(branch,org);
end $$;

create function public.management_members(org uuid, requested_branch uuid, phrase text default '')
returns table(id uuid, name text, email text, assigned boolean)
language plpgsql stable security definer set search_path='' as $$
begin
 if not public.platform_access() and (requested_branch is null or not public.moderates(org)) then
   raise insufficient_privilege;
 end if;
 if requested_branch is not null and not exists(
   select from public.branches b where b.id=requested_branch and b.organization_id=org
 ) then raise insufficient_privilege; end if;
 return query
 with candidates as (
   select p.id, p.name, u.email::text as email,
     case when requested_branch is null then exists(
       select from public.organization_members m where m.organization_id=org and m.user_id=p.id and m.active
     ) else exists(
       select from public.branch_members m where m.branch_id=requested_branch and m.user_id=p.id
       and m.active and m.role='branch_admin'
     ) end as assigned
   from public.profiles p join auth.users u on u.id=p.id
   where u.email_confirmed_at is not null and (public.platform_access() or (
     exists(select from public.branch_members m
       where m.organization_id=org and m.user_id=p.id and m.active)
   ))
 )
 select c.id,c.name,c.email,c.assigned from candidates c
 where c.assigned or (length(trim(phrase)) between 2 and 120 and (
   strpos(lower(c.name),lower(trim(phrase)))>0 or strpos(lower(c.email),lower(trim(phrase)))>0
 ))
 order by c.assigned desc,c.name,c.id limit 100;
end $$;

create table public.branch_admin_invites (
 code uuid primary key default gen_random_uuid(),
 branch_id uuid not null references public.branches,
 issued_by uuid not null references auth.users,
 email text not null,
 expires_at timestamptz not null default now() + interval '48 hours',
 used_by uuid references auth.users
);
alter table public.branch_admin_invites enable row level security;
revoke all on public.branch_admin_invites from public, anon, authenticated;

create function public.issue_branch_admin_invite(bid uuid, address text) returns uuid
language plpgsql security definer set search_path='' as $$
declare branch public.branches%rowtype; token uuid;
begin
 select * into strict branch from public.branches where id=bid and active;
 if not (public.platform_access() or public.moderates(branch.organization_id)) then
   raise insufficient_privilege;
 end if;
 address:=lower(trim(address));
 if address is null or length(address)>254 or address !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
   raise exception 'Введите корректный email';
 end if;
 if exists(select from auth.users u where u.id=auth.uid() and lower(u.email)=address) then
   raise exception 'Нельзя отправить приглашение самому себе';
 end if;
 insert into public.branch_admin_invites(branch_id,issued_by,email)
 values(bid,auth.uid(),address) returning code into token;
 insert into public.platform_actions(actor_id,organization_id,branch_id,action)
 values(auth.uid(),branch.organization_id,bid,'invite_branch_admin');
 return token;
end $$;

create function public.accept_branch_admin_invite(token uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare invite public.branch_admin_invites%rowtype; branch public.branches%rowtype; account auth.users%rowtype;
begin
 if not public.has_active_portal_session() then raise insufficient_privilege; end if;
 select * into account from auth.users where id=auth.uid();
 select * into invite from public.branch_admin_invites where code=token for update;
 if not found or invite.email is distinct from lower(account.email) or account.email_confirmed_at is null then
   raise exception 'Приглашение недействительно для этого аккаунта';
 end if;
 if invite.used_by=auth.uid() then return null; end if;
 select * into branch from public.branches b where b.id=invite.branch_id and b.active;
 if not found or invite.used_by is not null or invite.expires_at<=now() or not exists(
   select from public.organizations o where o.id=branch.organization_id and o.active and o.subscription_enabled
 ) or not (
   exists(select from public.platform_admins a where a.user_id=invite.issued_by) or
   exists(select from public.organization_members m where m.organization_id=branch.organization_id
     and m.user_id=invite.issued_by and m.active)
 ) then raise exception 'Приглашение больше не действует'; end if;
 insert into public.profiles(id,name,role)
 values(auth.uid(),coalesce(nullif(trim(account.raw_user_meta_data->>'name'),''),split_part(account.email,'@',1)),'staff')
 on conflict(id) do nothing;
 insert into public.branch_members values(branch.organization_id,branch.id,auth.uid(),'branch_admin',true)
 on conflict(branch_id,user_id) do update set role='branch_admin',active=true;
 update public.branch_admin_invites set used_by=auth.uid() where code=token;
 insert into public.platform_actions(actor_id,organization_id,branch_id,action)
 values(auth.uid(),branch.organization_id,branch.id,'accept_branch_admin_invite');
 return branch.id;
end $$;

create or replace function public.create_registration_request() returns trigger
language plpgsql security definer set search_path='' as $$
declare n text:=trim(new.raw_user_meta_data->>'name'); token text:=new.raw_user_meta_data->>'admin_invite';
begin
 if token is not null and exists(
   select from public.branch_admin_invites i where i.code::text=token and i.email=lower(new.email)
   and i.used_by is null and i.expires_at>now()
 ) then return new; end if;
 if n is not null and new.email is not null then
   perform public.request_branch_access((new.raw_user_meta_data->>'branch_invite')::uuid,new.id,n,new.email);
 end if;
 return new;
end $$;

create function public.leave_support_branch() returns void
language plpgsql security definer set search_path='' as $$
begin
 if not public.platform_access() then raise insufficient_privilege; end if;
 delete from public.support_sessions where session_id=(auth.jwt()->>'session_id')::uuid;
end $$;

create function public.management_modules(org uuid) returns table(module text,enabled boolean)
language plpgsql stable security definer set search_path='' as $$
begin
 if not public.platform_access() then raise insufficient_privilege; end if;
 return query select m.module::text,m.enabled from public.organization_modules m
 where m.organization_id=org and m.module in ('schedule','tasks','zones') order by m.module;
end $$;

revoke execute on function public.management_members(uuid,uuid,text),public.management_modules(uuid),
 public.issue_branch_admin_invite(uuid,text),public.accept_branch_admin_invite(uuid),public.leave_support_branch()
 from public, anon, authenticated;
grant execute on function public.management_members(uuid,uuid,text),public.management_modules(uuid),
 public.issue_branch_admin_invite(uuid,text),public.accept_branch_admin_invite(uuid),public.leave_support_branch()
 to authenticated;
notify pgrst,'reload schema';
commit;

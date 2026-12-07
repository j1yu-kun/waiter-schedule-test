begin;

alter table public.organizations drop constraint organizations_slug_format,
 add constraint organizations_slug_format check (
   slug ~ '^[a-z][a-z0-9-]{1,62}$' and right(slug,1)<>'-' and
   slug not in ('platform','organization','admin','home','login','register','moderator','invite','join',
    'moderator-invite','applications','reset-password','api','assets')
 );

create table public.organization_moderator_invites (
 code uuid primary key default gen_random_uuid(),
 organization_id uuid not null references public.organizations,
 issued_by uuid not null references auth.users,
 email text not null,
 expires_at timestamptz not null default now()+interval '48 hours',
 used_by uuid references auth.users
);
alter table public.organization_moderator_invites enable row level security;
revoke all on public.organization_moderator_invites from public,anon,authenticated;

create function public.issue_moderator_invite(org uuid,address text) returns uuid
language plpgsql security definer set search_path='' as $$
declare token uuid;
begin
 if not public.platform_access() then raise insufficient_privilege; end if;
 address:=lower(trim(address));
 if address is null or length(address)>254 or address !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
   raise exception 'Введите корректный email';
 end if;
 if not exists(select from public.organizations o where o.id=org and o.active) then
   raise exception 'Организация недоступна';
 end if;
 insert into public.organization_moderator_invites(organization_id,issued_by,email) values(org,auth.uid(),address)
 returning code into token;
 insert into public.platform_actions(actor_id,organization_id,action)
 values(auth.uid(),org,'issue_moderator_invite');
 return token;
end $$;

create function public.accept_moderator_invite(token uuid) returns text
language plpgsql security definer set search_path='' as $$
declare invite public.organization_moderator_invites%rowtype; account auth.users%rowtype; workspace_slug text;
begin
 if not public.has_active_portal_session() then raise insufficient_privilege; end if;
 select * into account from auth.users where id=auth.uid();
 select * into invite from public.organization_moderator_invites where code=token for update;
 if not found or invite.email is distinct from lower(account.email) or account.email_confirmed_at is null then
   raise exception 'Приглашение недействительно для этого аккаунта';
 end if;
 if invite.used_by=auth.uid() then return null; end if;
 select o.slug into workspace_slug from public.organizations o where o.id=invite.organization_id and o.active;
 if not found or invite.used_by is not null or invite.expires_at<=now()
 or not exists(select from public.platform_admins a where a.user_id=invite.issued_by) then
   raise exception 'Приглашение больше не действует';
 end if;
 insert into public.profiles(id,name,role)
 values(auth.uid(),coalesce(nullif(trim(account.raw_user_meta_data->>'name'),''),split_part(account.email,'@',1)),'staff')
 on conflict(id) do nothing;
 insert into public.organization_members values(invite.organization_id,auth.uid(),'org_moderator',true)
 on conflict(organization_id,user_id) do update set active=true;
 update public.organization_moderator_invites set used_by=auth.uid() where code=token;
 insert into public.platform_actions(actor_id,organization_id,action)
 values(auth.uid(),invite.organization_id,'accept_moderator_invite');
 return coalesce(workspace_slug,'');
end $$;

create function public.skip_registration_for_moderator_invite() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.raw_user_meta_data ? 'moderator_invite' and not exists (
   select from public.organization_moderator_invites i where i.code::text=new.raw_user_meta_data->>'moderator_invite'
    and i.email=lower(new.email) and i.used_by is null and i.expires_at>now()
 ) then raise exception 'Приглашение недействительно'; end if;
 return new;
end $$;
create trigger validate_moderator_invite before insert on auth.users for each row
when (new.raw_user_meta_data ? 'moderator_invite')
execute function public.skip_registration_for_moderator_invite();

create or replace function public.create_registration_request() returns trigger
language plpgsql security definer set search_path='' as $$
declare n text:=trim(new.raw_user_meta_data->>'name'); token text:=new.raw_user_meta_data->>'admin_invite';
begin
 if new.raw_user_meta_data ? 'workspace_application' then
   perform public.submit_workspace_application(new.id,new.email,new.raw_user_meta_data->'workspace_application');
 elsif new.raw_user_meta_data ? 'moderator_invite' then return new;
 elsif token is not null and exists(
   select from public.branch_admin_invites i where i.code::text=token and i.email=lower(new.email)
   and i.used_by is null and i.expires_at>now()
 ) then return new;
 elsif n is not null and new.email is not null then
   perform public.request_branch_access((new.raw_user_meta_data->>'branch_invite')::uuid,new.id,n,new.email);
 end if;
 return new;
end $$;

revoke execute on function public.issue_moderator_invite(uuid,text),public.accept_moderator_invite(uuid),
 public.skip_registration_for_moderator_invite() from public,anon,authenticated;
grant execute on function public.issue_moderator_invite(uuid,text),public.accept_moderator_invite(uuid) to authenticated;
notify pgrst,'reload schema';
commit;

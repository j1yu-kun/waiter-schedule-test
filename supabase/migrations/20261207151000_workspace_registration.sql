begin;

alter table public.branches add column registration_open boolean not null default false;
update public.branches set registration_open=true where id='b4000000-0000-4000-8000-000000000004';

create table public.employee_details (
 user_id uuid primary key references public.profiles(id) on delete cascade,
 surname text, given_name text, patronymic text, phone text
);
create table public.workspace_applications (
 organization_id uuid not null,
 branch_id uuid not null,
 user_id uuid not null references auth.users(id) on delete cascade,
 surname text not null, given_name text not null, patronymic text, gender text not null, phone text,
 status text not null default 'pending' check (status in ('pending','approved','rejected')),
 created_at timestamptz not null default clock_timestamp(),
 decided_at timestamptz,
 primary key(branch_id,user_id),
 foreign key(organization_id,branch_id) references public.branches(organization_id,id)
);
create index workspace_application_user on public.workspace_applications(user_id,organization_id);
create index workspace_application_rate on public.workspace_applications(branch_id,created_at);
alter table public.employee_details enable row level security;
alter table public.workspace_applications enable row level security;
revoke all on public.employee_details,public.workspace_applications from public,anon,authenticated;

create function public.normalized_employee_phone(value text) returns text
language plpgsql immutable set search_path='' as $$
declare phone text := nullif(regexp_replace(trim(value),'[ ()-]','','g'),'');
begin
 if phone ~ '^[0-9]{9}$' then phone := '+996' || phone; end if;
 if phone ~ '^0[0-9]{9}$' then phone := '+996' || substr(phone,2); end if;
 if phone is not null and phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'Введите номер в международном формате'; end if;
 return phone;
end $$;

create function public.submit_workspace_application(uid uuid, mail text, payload jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare
 branch public.branches%rowtype;
 surname text:=nullif(trim(payload->>'surname'),'');
 given_name text:=nullif(trim(payload->>'given_name'),'');
 patronymic text:=nullif(trim(payload->>'patronymic'),'');
 gender text:=payload->>'gender';
 phone text:=public.normalized_employee_phone(payload->>'phone');
begin
 if mail is null or surname is null or given_name is null or gender is null or gender not in ('м','ж')
 or length(surname)>60 or length(given_name)>60 or length(patronymic)>60 then
   raise exception 'Проверьте имя, фамилию и пол';
 end if;
 select b.* into branch from public.branches b join public.organizations o on o.id=b.organization_id
 where o.slug=payload->>'slug' and b.id=(payload->>'branch_id')::uuid
 and b.active and b.registration_open and o.active and o.subscription_enabled for share of b,o;
 if not found then raise exception 'Регистрация в филиале закрыта'; end if;
 perform pg_advisory_xact_lock(hashtextextended(branch.id::text,1501000));
 if exists(select from public.workspace_applications a where a.branch_id=branch.id and a.user_id=uid) then return; end if;
 if exists(select from public.branch_members m where m.branch_id=branch.id and m.user_id=uid and m.active)
 or exists(select from public.registration_requests r where r.branch_id=branch.id and r.user_id=uid) then
   raise exception 'У вас уже есть доступ или заявка';
 end if;
 if (select count(*) from public.workspace_applications a where a.branch_id=branch.id
     and a.created_at > now()-interval '1 hour') >= 60 then
   raise exception 'Слишком много заявок. Попробуйте позже';
 end if;
 insert into public.workspace_applications(organization_id,branch_id,user_id,surname,given_name,patronymic,gender,phone)
 values(branch.organization_id,branch.id,uid,surname,given_name,patronymic,gender,phone);
 insert into public.registration_requests(branch_id,user_id,name,email)
 values(branch.id,uid,concat_ws(' ',surname,given_name,patronymic),mail);
end $$;

create or replace function public.create_registration_request() returns trigger
language plpgsql security definer set search_path='' as $$
declare n text:=trim(new.raw_user_meta_data->>'name'); token text:=new.raw_user_meta_data->>'admin_invite';
begin
 if new.raw_user_meta_data ? 'workspace_application' then
   perform public.submit_workspace_application(new.id,new.email,new.raw_user_meta_data->'workspace_application');
 elsif token is not null and exists(
   select from public.branch_admin_invites i where i.code::text=token and i.email=lower(new.email)
   and i.used_by is null and i.expires_at>now()
 ) then return new;
 elsif n is not null and new.email is not null then
   perform public.request_branch_access((new.raw_user_meta_data->>'branch_invite')::uuid,new.id,n,new.email);
 end if;
 return new;
end $$;

create function public.workspace_registration_branches(requested_slug text)
returns table(id uuid,name text) language sql stable security definer set search_path='' as $$
 select b.id,b.name from public.branches b join public.organizations o on o.id=b.organization_id
 where o.slug=requested_slug and o.active and o.subscription_enabled and b.active and b.registration_open
 order by b.name,b.id
$$;

create function public.set_workspace_registration(bid uuid, enabled boolean) returns void
language plpgsql security definer set search_path='' as $$
declare org uuid;
begin
 select organization_id into strict org from public.branches where id=bid;
 if not coalesce(public.platform_access() or public.moderates(org) or public.branch_role(bid)='branch_admin',false) then
   raise insufficient_privilege;
 end if;
 update public.branches set registration_open=enabled where id=bid;
 insert into public.platform_actions(actor_id,organization_id,branch_id,action,target)
 values(auth.uid(),org,bid,'set_workspace_registration',enabled::text);
end $$;

create function public.apply_to_workspace(payload jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare mail text;
begin
 if not public.has_active_portal_session() then raise insufficient_privilege; end if;
 select email into mail from auth.users where id=auth.uid() and email_confirmed_at is not null;
 perform public.submit_workspace_application(auth.uid(),mail,payload);
end $$;

create function public.my_workspace_applications(requested_slug text)
returns table(branch_name text,status text) language sql stable security definer set search_path='' as $$
 select b.name,a.status from public.workspace_applications a
 join public.branches b on b.id=a.branch_id join public.organizations o on o.id=a.organization_id
 where a.user_id=auth.uid() and o.active and public.has_active_portal_session()
 and (requested_slug='' or o.slug=requested_slug)
 order by a.created_at desc
$$;

create or replace function public.approve_registration(p_user uuid,p_role text) returns void
language plpgsql security definer set search_path='' as $$
declare req public.registration_requests%rowtype; bid uuid:=public.current_branch(); application public.workspace_applications%rowtype;
begin
 if not public.is_admin() or p_role is distinct from 'staff' then raise insufficient_privilege; end if;
 if not exists(select from auth.users where id=p_user and email_confirmed_at is not null) then
   raise exception 'Сотрудник ещё не подтвердил email';
 end if;
 delete from public.registration_requests where branch_id=bid and user_id=p_user returning * into strict req;
 update public.workspace_applications set status='approved',decided_at=clock_timestamp()
 where branch_id=bid and user_id=p_user and status='pending' returning * into application;
 insert into public.profiles(id,name,role,gender) values(p_user,req.name,'staff',application.gender) on conflict(id) do nothing;
 if application.user_id is not null then
   insert into public.employee_details(user_id,surname,given_name,patronymic,phone)
   values(p_user,application.surname,application.given_name,application.patronymic,application.phone)
   on conflict(user_id) do nothing;
 end if;
 insert into public.branch_members select organization_id,id,p_user,'staff',true from public.branches where id=bid
 on conflict(branch_id,user_id) do update set active=true;
end $$;

create function public.reject_registration(p_user uuid) returns void
language plpgsql security definer set search_path='' as $$
declare bid uuid:=public.current_branch();
begin
 if not public.is_admin() then raise insufficient_privilege; end if;
 delete from public.registration_requests where branch_id=bid and user_id=p_user;
 update public.workspace_applications set status='rejected',decided_at=clock_timestamp()
 where branch_id=bid and user_id=p_user and status='pending';
end $$;

revoke execute on function public.submit_workspace_application(uuid,text,jsonb),public.normalized_employee_phone(text),
 public.workspace_registration_branches(text),public.set_workspace_registration(uuid,boolean),
 public.apply_to_workspace(jsonb),public.my_workspace_applications(text),public.reject_registration(uuid)
 from public,anon,authenticated;
grant execute on function public.workspace_registration_branches(text) to anon,authenticated;
grant execute on function public.set_workspace_registration(uuid,boolean),public.apply_to_workspace(jsonb),
 public.my_workspace_applications(text),public.reject_registration(uuid) to authenticated;
notify pgrst,'reload schema';
commit;

begin;

create function public.employee_contact_directory(phrase text default '')
returns table(id uuid,name text,role text,active boolean,gender text,email text,
 surname text,given_name text,patronymic text,phone text)
language plpgsql volatile security definer set search_path='' as $$
declare bid uuid:=public.current_branch(); access_role text:=public.branch_role(bid);
begin
 if access_role is null then raise insufficient_privilege; end if;
 if access_role='platform_admin' then
   insert into public.platform_actions(actor_id,organization_id,branch_id,action)
   select auth.uid(),b.organization_id,b.id,'read_employee_contacts' from public.branches b where b.id=bid;
 end if;
 return query
 select p.id,p.name,m.role,m.active,p.gender,u.email::text,d.surname,d.given_name,d.patronymic,d.phone
 from public.branch_members m join public.profiles p on p.id=m.user_id
 join auth.users u on u.id=p.id left join public.employee_details d on d.user_id=p.id
 where m.branch_id=bid and (access_role in ('platform_admin','branch_admin') or (p.id=auth.uid() and m.active))
 and (coalesce(trim(phrase),'')='' or strpos(lower(p.name),lower(trim(phrase)))>0
    or strpos(lower(u.email),lower(trim(phrase)))>0
    or (regexp_replace(phrase,'[^0-9]','','g')<>'' and
        strpos(regexp_replace(d.phone,'[^0-9]','','g'),regexp_replace(phrase,'[^0-9]','','g'))>0))
 order by (p.id=auth.uid()) desc,m.active desc,p.name,p.id limit 100;
end $$;

create function public.update_employee_details(uid uuid, display_name text, requested_gender text, fields jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare bid uuid:=public.current_branch(); access_role text:=public.branch_role(bid);
 surname text:=nullif(trim(fields->>'surname'),'');
 given_name text:=nullif(trim(fields->>'given_name'),'');
 patronymic text:=nullif(trim(fields->>'patronymic'),'');
 phone text:=public.normalized_employee_phone(fields->>'phone');
begin
 if access_role is null or not exists (
  select from public.branch_members m where m.branch_id=bid and m.user_id=uid and
   (access_role in ('platform_admin','branch_admin') or (uid=auth.uid() and m.active))
 ) then raise insufficient_privilege; end if;
 if display_name is null or length(trim(display_name)) not between 2 and 120
 or (requested_gender not in ('м','ж') and requested_gender is distinct from
     (select p.gender from public.profiles p where p.id=uid))
 or length(surname)>60 or length(given_name)>60 or length(patronymic)>60 then
   raise exception 'Проверьте ФИО и пол';
 end if;
 update public.profiles set name=trim(display_name),gender=requested_gender where id=uid;
 insert into public.employee_details(user_id,surname,given_name,patronymic,phone)
 values(uid,surname,given_name,patronymic,phone)
 on conflict(user_id) do update set surname=excluded.surname,given_name=excluded.given_name,
 patronymic=excluded.patronymic,phone=excluded.phone;
 if access_role='platform_admin' then
   insert into public.platform_actions(actor_id,organization_id,branch_id,action,target)
   select auth.uid(),b.organization_id,b.id,'update_employee_contacts',uid::text from public.branches b where b.id=bid;
 end if;
end $$;

create or replace function public.management_members(org uuid, requested_branch uuid, phrase text default '')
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
   select p.id,p.name,
     case when requested_branch is null then exists(
       select from public.organization_members m where m.organization_id=org and m.user_id=p.id and m.active
     ) else exists(
       select from public.branch_members m where m.branch_id=requested_branch and m.user_id=p.id
       and m.active and m.role='branch_admin'
     ) end as assigned
   from public.profiles p join auth.users u on u.id=p.id
   where u.email_confirmed_at is not null and (public.platform_access() or exists(
     select from public.branch_members m where m.organization_id=org and m.user_id=p.id and m.active
   ))
 )
 select c.id,c.name,null::text,c.assigned from candidates c
 where c.assigned or (length(trim(phrase)) between 2 and 120 and strpos(lower(c.name),lower(trim(phrase)))>0)
 order by c.assigned desc,c.name,c.id limit 100;
end $$;

revoke execute on function public.employee_contact_directory(text),public.update_employee_details(uuid,text,text,jsonb)
 from public,anon,authenticated;
grant execute on function public.employee_contact_directory(text),public.update_employee_details(uuid,text,text,jsonb)
 to authenticated;
notify pgrst,'reload schema';
commit;

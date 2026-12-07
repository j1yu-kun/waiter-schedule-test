begin;

create function public.my_portal_profile() returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'name',p.name,'email',u.email,'gender',p.gender,
  'surname',d.surname,'given_name',d.given_name,'patronymic',d.patronymic,'phone',d.phone)
 from auth.users u
 left join public.profiles p on p.id=u.id
 left join public.employee_details d on d.user_id=u.id
 where u.id=auth.uid() and public.has_active_portal_session()
$$;

create function public.save_my_portal_profile(fields jsonb, requested_gender text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 uid uuid:=auth.uid();
 surname text:=nullif(trim(fields->>'surname'),'');
 given_name text:=nullif(trim(fields->>'given_name'),'');
 patronymic text:=nullif(trim(fields->>'patronymic'),'');
 phone text;
 display_name text;
 has_profile boolean;
begin
 if not public.has_active_portal_session() then raise insufficient_privilege; end if;
 select p.name into display_name from public.profiles p where p.id=uid for update;
 has_profile:=found;
 if not has_profile and not (
  public.platform_access() or exists(select from public.organizations o where public.moderates(o.id))
  or exists(select from public.branch_members m where m.user_id=uid and public.branch_role(m.branch_id) is not null)
 ) then raise insufficient_privilege; end if;
 if jsonb_typeof(fields) is distinct from 'object'
 or length(surname)>60 or length(given_name)>60 or length(patronymic)>60
 or requested_gender not in ('м','ж') then
  raise exception 'Проверьте данные профиля';
 end if;
 phone:=public.normalized_employee_phone(fields->>'phone');
 if surname is not null and given_name is not null then
  display_name:=concat_ws(' ',surname,given_name,patronymic);
  if length(display_name)>120 then raise exception 'ФИО должно содержать до 120 символов'; end if;
 end if;
 if has_profile then
  update public.profiles set name=display_name,gender=requested_gender where id=uid;
 else
  if display_name is null then raise exception 'Укажите имя и фамилию'; end if;
  insert into public.profiles(id,name,role,gender) values(uid,display_name,'staff',requested_gender)
  on conflict(id) do update set name=excluded.name,gender=excluded.gender;
 end if;
 insert into public.employee_details(user_id,surname,given_name,patronymic,phone)
 values(uid,surname,given_name,patronymic,phone)
 on conflict(user_id) do update set surname=excluded.surname,given_name=excluded.given_name,
 patronymic=excluded.patronymic,phone=excluded.phone;
 return public.my_portal_profile();
end $$;

revoke all on function public.my_portal_profile(),public.save_my_portal_profile(jsonb,text)
 from public,anon,authenticated;
grant execute on function public.my_portal_profile(),public.save_my_portal_profile(jsonb,text) to authenticated;
notify pgrst,'reload schema';
commit;

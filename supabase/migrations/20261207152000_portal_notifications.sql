begin;

create table public.portal_notifications (
 id bigint generated always as identity primary key,
 recipient uuid not null references auth.users(id) on delete cascade,
 organization_id uuid references public.organizations,
 branch_id uuid,
 audience text not null check (audience in (
  'personal','staff','branch_admin','org_moderator','platform_admin','branch_all','organization_all','organization_admins'
 )),
 event_key text not null,
 feature public.portal_module,
 title text not null,
 body text not null,
 destination text check(destination in ('home','admin/employees','moderator','platform','applications')),
 created_at timestamptz not null default clock_timestamp(),
 read_at timestamptz,
 unique(recipient,event_key),
 foreign key(organization_id,branch_id) references public.branches(organization_id,id),
 check(branch_id is null or organization_id is not null)
);
create index portal_notifications_history on public.portal_notifications(recipient,id desc);
create index portal_notifications_unread on public.portal_notifications(recipient,id) where read_at is null;
alter table public.portal_notifications enable row level security;
revoke all on public.portal_notifications from public,anon,authenticated;
grant select on public.portal_notifications to authenticated;

create function public.can_read_portal_notification(org uuid,bid uuid,audience text,feature public.portal_module)
returns boolean language sql stable security definer set search_path='' as $$
 select public.has_active_portal_session() and case
 when audience='platform_admin' then public.platform_access()
 when audience='org_moderator' then public.moderates(org)
 when audience='personal' then org is null and bid is null
 else exists (
   select from public.branch_members m
   join public.branches b on b.id=m.branch_id join public.organizations o on o.id=b.organization_id
   where m.user_id=auth.uid() and m.active and b.active and o.active and o.subscription_enabled
     and o.id=org and case
       when audience='branch_all' then b.id=bid
       when audience='organization_all' then bid is null
       when audience='organization_admins' then bid is null and m.role='branch_admin'
       else b.id=bid and m.role=audience
     end
     and (feature is null or exists(select from public.organization_modules v
          where v.organization_id=org and v.module=feature and v.enabled))
 ) or (audience in ('organization_all','organization_admins') and bid is null and public.moderates(org)
  and (feature is null or exists(select from public.organization_modules v
       where v.organization_id=org and v.module=feature and v.enabled))) end
$$;
revoke execute on function public.can_read_portal_notification(uuid,uuid,text,public.portal_module) from public,anon;
grant execute on function public.can_read_portal_notification(uuid,uuid,text,public.portal_module) to authenticated;
create policy portal_notification_recipient on public.portal_notifications for select to authenticated
using (recipient=(select auth.uid()) and public.can_read_portal_notification(organization_id,branch_id,audience,feature));

alter function public.workspace_contexts() rename to workspace_context_directory;
revoke execute on function public.workspace_context_directory() from public,anon,authenticated;
create function public.workspace_contexts() returns jsonb
language sql stable security definer set search_path='' as $$
 select public.workspace_context_directory() || jsonb_build_object('account_name',(
  select name from public.profiles where id=auth.uid() and public.has_active_portal_session()
 ),'unread_notifications',(
  select count(*) from public.portal_notifications n where n.recipient=auth.uid() and n.read_at is null
  and public.can_read_portal_notification(n.organization_id,n.branch_id,n.audience,n.feature)
 ))
$$;
revoke execute on function public.workspace_contexts() from public,anon,authenticated;
grant execute on function public.workspace_contexts() to authenticated;

create function public.read_portal_notifications(notification_id bigint default null) returns void
language plpgsql security definer set search_path='' as $$
begin
 update public.portal_notifications n set read_at=clock_timestamp()
 where n.recipient=auth.uid() and n.read_at is null and (notification_id is null or n.id=notification_id)
 and public.can_read_portal_notification(n.organization_id,n.branch_id,n.audience,n.feature);
end $$;
revoke execute on function public.read_portal_notifications(bigint) from public,anon,authenticated;
grant execute on function public.read_portal_notifications(bigint) to authenticated;

create function public.portal_notification_inbox(include_history boolean, before_id bigint default null)
returns jsonb language sql stable security invoker set search_path='' as $$
 select jsonb_build_object(
  'unread',(select count(*) from public.portal_notifications where recipient=auth.uid() and read_at is null),
  'items',case when include_history then coalesce((
   select jsonb_agg(to_jsonb(n) order by n.id desc) from (
    select id,organization_id,branch_id,title,body,destination,created_at,read_at
    from public.portal_notifications where recipient=auth.uid() and (before_id is null or id<before_id)
    order by id desc limit 21
   ) n
  ),'[]'::jsonb) else '[]'::jsonb end)
$$;
revoke execute on function public.portal_notification_inbox(boolean,bigint) from public,anon,authenticated;
grant execute on function public.portal_notification_inbox(boolean,bigint) to authenticated;

create function public.emit_branch_notification(bid uuid, uid uuid, recipient_role text, event_key text,
 title text, body text, destination text, feature public.portal_module default null)
returns void language sql security definer set search_path='' as $$
 insert into public.portal_notifications(recipient,organization_id,branch_id,audience,event_key,title,body,destination,feature)
 select m.user_id,m.organization_id,m.branch_id,recipient_role,event_key,title,body,destination,feature
 from public.branch_members m where m.branch_id=bid and m.active and m.role=recipient_role and (uid is null or m.user_id=uid)
 on conflict on constraint portal_notifications_recipient_event_key_key do nothing
$$;

create function public.notify_workspace_application() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.status is distinct from old.status then
   insert into public.portal_notifications(recipient,audience,event_key,title,body,destination)
   values(new.user_id,'personal','decision:'||new.branch_id||':'||new.status,
    'Решение по заявке',case new.status when 'approved' then 'Заявка одобрена.' else 'Заявка отклонена.' end,'applications')
   on conflict do nothing;
 end if;
 return new;
end $$;
create trigger notify_workspace_application after update of status on public.workspace_applications
for each row execute function public.notify_workspace_application();

create function public.notify_registration_received() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 perform public.emit_branch_notification(new.branch_id,null,'branch_admin',
  'application:'||new.branch_id||':'||new.user_id||':'||extract(epoch from new.created_at),
  'Новая заявка на регистрацию','Заявка доступна в разделе сотрудников.','admin/employees');
 return new;
end $$;
create trigger notify_registration_received after insert on public.registration_requests
for each row execute function public.notify_registration_received();

create function public.notify_invite_accepted() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.used_by is distinct from old.used_by and new.used_by is not null then
   insert into public.portal_notifications(recipient,organization_id,audience,event_key,title,body,destination)
   select m.user_id,m.organization_id,'org_moderator','admin-invite:'||md5(new.code::text),
     'Приглашение принято','Администратор филиала принял приглашение.','moderator'
   from public.branches b join public.organization_members m on m.organization_id=b.organization_id
   where b.id=new.branch_id and m.active on conflict do nothing;
 end if;
 return new;
end $$;
create trigger notify_invite_accepted after update of used_by on public.branch_admin_invites
for each row execute function public.notify_invite_accepted();

create function public.notify_schedule_publication() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous bigint; person uuid;
begin
 select max(v.id) into previous from public.schedule_versions v
 where v.branch_id=new.branch_id and v.period_id=new.period_id and v.id<new.id;
 for person in
   select m.user_id from public.branch_members m where previous is null and m.branch_id=new.branch_id and m.active and m.role='staff'
   union
   select coalesce(a.user_id,b.user_id) from
     (select user_id,day,shift from public.assignments where version_id=new.id) a
     full join (select user_id,day,shift from public.assignments where version_id=previous) b using(user_id,day,shift)
   where previous is not null and (a.user_id is null or b.user_id is null)
 loop
   perform public.emit_branch_notification(new.branch_id,person,'staff','schedule:'||new.id,
     case when previous is null then 'Опубликован график' else 'Изменилась ваша смена' end,
     'Откройте график, чтобы проверить смены.','home','schedule');
 end loop;
 return null;
end $$;
create constraint trigger notify_schedule_publication after insert on public.schedule_versions
deferrable initially deferred for each row execute function public.notify_schedule_publication();

create function public.notify_task_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous public.task_items%rowtype; key text;
begin
 if tg_op='UPDATE' then previous:=old;
 elsif new.origin_task_id is not null then
   select q.* into previous from public.schedule_versions v
   join lateral (select s.id from public.schedule_versions s where s.branch_id=v.branch_id
    and s.period_id=v.period_id and s.id<v.id order by s.id desc limit 1) prior on true
   join public.task_items q on q.version_id=prior.id and
    (q.origin_task_id=new.origin_task_id or (q.origin_task_id is null and q.id=new.origin_task_id))
   where v.id=new.version_id;
 end if;
 if coalesce(new.done,false) or (
   (new.user_id,new.day,new.shift,new.title) is not distinct from
   (previous.user_id,previous.day,previous.shift,previous.title)
 ) then return new; end if;
 key := 'task:'||new.id||':'||txid_current();
 if new.user_id is not null then
   perform public.emit_branch_notification(new.branch_id,new.user_id,'staff',key,
    case when previous.id is null then 'Назначена задача' else 'Задача изменена' end,
    'Проверьте список своих задач.','home','tasks');
 end if;
 if previous.user_id is not null and previous.user_id is distinct from new.user_id then
   perform public.emit_branch_notification(new.branch_id,previous.user_id,'staff',key,
    'Задача переназначена','Проверьте список своих задач.','home','tasks');
 end if;
 return new;
end $$;
create trigger notify_task_change after insert or update of user_id,title,day,shift on public.task_items
for each row execute function public.notify_task_change();

-- Zone swaps and recalculations can delete and reinsert the same assignment.
-- Retain the first value from the transaction and compare it to the final value.
create table public.zone_notification_pending (
 transaction_id bigint not null, branch_id uuid not null, version_id bigint not null,
 user_id uuid not null, day date not null, shift text not null, previous_code text,
 primary key(transaction_id,version_id,user_id,day,shift)
);
alter table public.zone_notification_pending enable row level security;
revoke all on public.zone_notification_pending from public,anon,authenticated;

create function public.capture_zone_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous_code text;
begin
 if tg_op='UPDATE' and (old.user_id,old.zone_code,old.day,old.shift,old.version_id) is not distinct from
  (new.user_id,new.zone_code,new.day,new.shift,new.version_id) then return null; end if;
 if tg_op<>'INSERT' and old.user_id is not null and old.version_id is not null then
   insert into public.zone_notification_pending values
    (txid_current(),old.branch_id,old.version_id,old.user_id,old.day,old.shift,old.zone_code) on conflict do nothing;
 end if;
 if tg_op<>'DELETE' and new.user_id is not null and new.version_id is not null then
   select z.zone_code into previous_code from public.schedule_versions current_version
   join lateral (select v.id from public.schedule_versions v where v.branch_id=current_version.branch_id
    and v.period_id=current_version.period_id and v.id<current_version.id order by v.id desc limit 1) previous on true
   join public.zone_assignments z on z.version_id=previous.id
   where current_version.id=new.version_id and z.user_id=new.user_id and z.day=new.day and z.shift=new.shift;
   insert into public.zone_notification_pending values
    (txid_current(),new.branch_id,new.version_id,new.user_id,new.day,new.shift,previous_code) on conflict do nothing;
 end if;
 return null;
end $$;
create trigger capture_zone_change after insert or update or delete on public.zone_assignments
for each row execute function public.capture_zone_change();

create function public.notify_zone_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare final_code text;
begin
 if exists(select from public.schedule_versions current_version where current_version.id=new.version_id
     and not exists(select from public.schedule_versions later where later.branch_id=new.branch_id
         and later.period_id=current_version.period_id and later.id>new.version_id)) then
   select z.zone_code into final_code from public.zone_assignments z
   where z.version_id=new.version_id and z.user_id=new.user_id and z.day=new.day and z.shift=new.shift;
   if final_code is distinct from new.previous_code then
     perform public.emit_branch_notification(new.branch_id,new.user_id,'staff','zone:'||new.version_id||':'||new.transaction_id,
      'Изменилась зона обслуживания','Проверьте назначение в рабочем кабинете.','home','zones');
   end if;
 end if;
 delete from public.zone_notification_pending q where
 (q.transaction_id,q.version_id,q.user_id,q.day,q.shift)=(new.transaction_id,new.version_id,new.user_id,new.day,new.shift);
 return null;
end $$;
create constraint trigger notify_zone_change after insert on public.zone_notification_pending
deferrable initially deferred for each row execute function public.notify_zone_change();

revoke execute on function public.emit_branch_notification(uuid,uuid,text,text,text,text,text,public.portal_module),
 public.notify_workspace_application(),public.notify_registration_received(),public.notify_invite_accepted(),public.notify_schedule_publication(),
 public.notify_task_change(),public.capture_zone_change(),public.notify_zone_change() from public,anon,authenticated;
alter publication supabase_realtime add table public.portal_notifications;
notify pgrst,'reload schema';
commit;

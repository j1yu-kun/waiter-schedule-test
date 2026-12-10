begin;
alter table public.schedule_versions add column venue_closed boolean not null default false;

do $$
declare body text:=pg_get_functiondef('public.internal_publish_schedule_once(bigint,jsonb,bigint,uuid)'::regprocedure);
  marker text:='if canonical_rows is null then raise exception ''Пустой график''; end if;';
begin
  if strpos(body,marker)=0 then raise exception 'Unexpected publication receipt definition'; end if;
  execute replace(body,marker,'canonical_rows:=coalesce(canonical_rows,''[]''::jsonb);');
end $$;

do $$
declare body text:=pg_get_functiondef('public.publish_schedule(bigint,jsonb)'::regprocedure);
  guard text:='if jsonb_array_length(p_rows) = 0 then raise exception ''Пустой или неверный график''; end if;';
  marker text:='select * into strict version from public.schedule_versions where id=new_version;';
begin
  if strpos(body,guard)=0 or strpos(body,marker)=0 then raise exception 'Unexpected schedule publication definition'; end if;
  body:=replace(body,guard,'');
  body:=replace(body,marker,marker||$closed$
  if jsonb_array_length(p_rows)=0 then
    if not exists(select from public.periods p join public.period_settings_versions r
      on r.period_id=p.id and r.id=version.period_settings_revision
      where p.id=p_period_id and not exists(
        select from generate_series(0,p.end_date-p.start_date) d
        where r.settings->'days'->(p.start_date+d)::text->>'closed' is distinct from 'true'
      )) then
      raise invalid_parameter_value using message='Пустой график можно опубликовать, только если все даты отмечены нерабочими.';
    end if;
    if exists(select from public.task_items t where t.version_id=previous_version and not coalesce(t.done,false)
         and t.assignment_mode in ('manual','legacy_unknown'))
      or exists(select from public.zone_assignments z where z.version_id=previous_version
         and (z.manual_override or not z.source_recorded)) then
      raise sqlstate 'PT409' using message='Конфликт закрытия: в графике есть защищённые назначения. Проверьте ручные назначения и назначения с неизвестным источником.';
    end if;
    update public.schedule_versions set venue_closed=true where id=new_version;
    insert into public.task_items (
      version_id,day,shift,title,user_id,done,template_id,origin_task_id,created_at,
      description,policy_rule,slot,assignment_mode,assignment_issue,manual_group_id,completed_at
    )
    select new_version,t.day,t.shift,t.title,t.user_id,t.done,t.template_id,coalesce(t.origin_task_id,t.id),t.created_at,
      t.description,t.policy_rule,t.slot,t.assignment_mode,t.assignment_issue,t.manual_group_id,t.completed_at
    from public.task_items t where t.version_id=previous_version and t.done;
    return;
  end if;
$closed$);
  execute body;
end $$;

create function public.validate_closed_schedule_task() returns trigger
language plpgsql set search_path='' as $$
begin
  if not coalesce(new.done,false) and exists(select from public.schedule_versions v where v.id=new.version_id and v.venue_closed) then
    raise invalid_parameter_value using message='Закрытый период не принимает рабочие задачи.';
  end if;
  return new;
end $$;
revoke all on function public.validate_closed_schedule_task() from public,anon,authenticated;
create trigger validate_closed_schedule_task before insert on public.task_items
for each row execute function public.validate_closed_schedule_task();
notify pgrst,'reload schema';
commit;

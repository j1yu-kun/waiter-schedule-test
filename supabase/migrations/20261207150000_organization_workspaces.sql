begin;

alter table public.organizations add column slug text unique, add column logo_url text,
 add constraint organizations_slug_format check (
   slug ~ '^[a-z][a-z0-9-]{1,62}$' and right(slug,1)<>'-' and
   slug not in ('platform','organization','admin','home','login','register','moderator','invite','join','reset-password','api','assets')
 ),
 add constraint organizations_logo_url_format check (
   length(logo_url)<=1024 and logo_url ~ '^https://[a-zA-Z0-9.-]+/[^[:space:]]+$'
 );

update public.organizations set slug='bublik' where id='b4000000-0000-4000-8000-000000000001';
alter table public.organizations alter column slug set default ('org-' || replace(gen_random_uuid()::text,'-',''));
update public.organizations set slug=default where slug is null;
alter table public.organizations alter column slug set not null;

create function public.workspace_brand(requested_slug text) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('name',o.name,'logo_url',o.logo_url)
 from public.organizations o where o.slug=requested_slug and o.active and o.subscription_enabled
$$;

create function public.create_workspace(workspace_name text, workspace_slug text, workspace_logo text default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare org uuid;
begin
 if not public.platform_access() then raise insufficient_privilege; end if;
 if nullif(trim(workspace_slug),'') is null then raise exception 'Укажите адрес организации'; end if;
 org := public.manage_tenant('create_org',p_value=>workspace_name);
 update public.organizations set slug=lower(trim(workspace_slug)), logo_url=nullif(trim(workspace_logo),'')
 where id=org;
 return org;
end $$;

create function public.workspace_contexts() returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_set(jsonb_set(contexts, '{organizations}', coalesce((
  select jsonb_agg(entry || jsonb_build_object('slug',o.slug,'logo_url',o.logo_url) order by entry->>'name',o.id)
  from jsonb_array_elements(contexts->'organizations') entry
  join public.organizations o on o.id=(entry->>'id')::uuid
 ),'[]'::jsonb)), '{branches}', coalesce((
  select jsonb_agg(entry || jsonb_build_object('registration_open',to_jsonb(b)->'registration_open') order by entry->>'name',b.id)
  from jsonb_array_elements(contexts->'branches') entry
  join public.branches b on b.id=(entry->>'id')::uuid
 ),'[]'::jsonb))
 from (select public.tenant_contexts() contexts) snapshot
$$;

revoke all on function public.workspace_brand(text),public.create_workspace(text,text,text),public.workspace_contexts()
 from public,anon,authenticated;
grant execute on function public.workspace_brand(text) to anon,authenticated;
grant execute on function public.create_workspace(text,text,text),public.workspace_contexts() to authenticated;
notify pgrst,'reload schema';
commit;

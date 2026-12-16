// A switch creates a new document. Old requests and event handlers cannot paint the new context.
let activeBranch = '', tenantUser = '', tenantRole = '', supportReady = false;
let tenantData = null;
let resolvedWorkspaceSlug = '';
const prefKey = uid => 'waiter:branch:' + config.url + ':' + uid;
const workspacePrefKey = (uid, slug) => prefKey(uid) + ':' + slug;
function rememberBranch(uid, value, slug) {
 try {
  localStorage.setItem(prefKey(uid),value);
  if (slug) localStorage.setItem(workspacePrefKey(uid, slug),value);
  return true;
 } catch { return false; }
}
function switchBranch(uid, value, route = 'home') {
 if (publishing) { notice('Дождитесь завершения публикации графика.'); return false; }
 if (window.canLeaveProfile && !window.canLeaveProfile()) return false;
 if (draftDirty && !storeLocalDraft()) {
  notice('Сохраните черновик в редакторе перед сменой филиала.');
  return false;
 }
 const branch = tenantData?.branches.find(row => row.id === value);
 const org = tenantData?.organizations.find(row => row.id === branch?.organization_id);
 if (!rememberBranch(uid, value, org?.slug) && value) {
  notice('Не удалось сохранить выбор филиала. Разрешите сохранение данных сайта и повторите попытку.');
  return false;
 }
 draftDirty=false;
 document.querySelector('main').hidden=true;
 stopSession();
 history.replaceState(null, '', location.pathname + location.search + (value ? workspaceHash(org?.slug, route) : '#/platform'));
 location.reload();
 return true;
}
function optionList(el, rows, blank) {
 const chosen=el.value;
 el.replaceChildren();
 if(blank) el.add(new Option(blank,''));
 for(const row of rows) el.add(new Option(row.name,row.id));
 if(rows.some(r=>r.id===chosen)) el.value=chosen;
}
function renderTenantControls(data, operational) {
 const panel=$('#tenantControls'), picker=$('#branchPicker');
 panel.hidden=false;
 const choices=operational.map(branch=>{
  const org=data.organizations.find(row=>row.id===branch.organization_id);
  return {id:branch.id,name:org ? org.name+' · '+branch.name : branch.name};
 });
 optionList(picker,choices,activeBranch ? '' : 'Выберите филиал'); picker.value=activeBranch;
 $('#branchPickerLabel').hidden=!operational.length || (operational.length===1 && !!activeBranch);
 $('.header-context').classList.toggle('context-in-picker', !!activeBranch && !$('#branchPickerLabel').hidden);
 const orgs=data.organizations.filter(o=>data.platform_admin||o.moderator);
 $('#manageTenants').hidden=supportReady || !data.platform_admin && !orgs.length;
 const route = data.platform_admin ? 'platform' : 'organization';
 $('#manageTenants').textContent = data.platform_admin ? 'Панель платформы' : 'Панель организации';
 $('#manageTenants').onclick = () => {
  $('#accountMenu').open = false;
  navigatePortal(portalRoute() === route && activeBranch ? 'home' : route);
 };
 $('#leaveSupport').hidden = !supportReady;
 $('#leaveSupport').onclick = run(async () => {
  if (publishing) throw Error('Дождитесь завершения публикации графика.');
  if (draftDirty && !storeLocalDraft()) throw Error('Сохраните черновик в редакторе перед выходом.');
  check(await db.rpc('leave_support_branch'));
  switchBranch(tenantUser, '');
 });
 picker.onchange = () => {
  if (!picker.value || !switchBranch(tenantUser, picker.value)) picker.value = activeBranch;
 };
}
async function resolveTenant(user,epoch) {
 const data=check(await db.rpc('workspace_contexts'));
 if(epoch!==sessionEpoch || exitingSession)return null;
 if(!data.active_session){expireSession('Доступ отозван.');return null;}
 const { slug, route } = decodePortalRoute();
 const workspace = data.organizations.find(org => org.slug === slug && org.active);
 const operational=data.branches.filter(b=>b.role && (data.platform_admin||b.active));
 const eligible=slug ? operational.filter(b=>b.organization_id===workspace?.id) : operational;
 if(tenantUser && tenantUser!==user.id){location.reload();return null;}
 tenantUser=user.id;
 resolvedWorkspaceSlug = slug;
 $('#workspaceLanding').hidden = true;
 $('#account').textContent = data.account_name || me?.name || user.user_metadata?.name || user.email || 'Аккаунт';
 $('#account').title = $('#account').textContent;
 if(activeBranch && !eligible.some(b=>b.id===activeBranch)){
  document.querySelector('main').hidden=true;location.reload();return null;
 }
 let saved;
 try { saved=(slug ? localStorage.getItem(workspacePrefKey(user.id, slug)) : null) || localStorage.getItem(prefKey(user.id)); }
 catch {} // An unavailable preference does not prevent using the server-authorized branch.
 const adminRoute = !!slug && portalRoute().startsWith('admin/');
 const workingChoices = adminRoute && eligible.some(b => b.role === 'branch_admin') ?
  eligible.filter(b => b.role === 'branch_admin') : eligible;
 const ownerGlobal = data.platform_admin && !slug && (!route || /^platform(?:\/|$)/.test(route) || route === 'home/profile');
 const selected=ownerGlobal ? null : eligible.find(b=>b.id===activeBranch) || workingChoices.find(b=>b.id===saved) ||
  (!data.platform_admin && (slug || workingChoices.length===1) ? workingChoices[0] : null);
 const newRole=selected?.role||'';
 if(tenantRole && tenantRole!==newRole){document.querySelector('main').hidden=true;location.reload();return null;}
 tenantRole=newRole;activeBranch=selected?.id||'';
 if (activeBranch) rememberBranch(user.id,activeBranch,slug);
 if(activeBranch && data.platform_admin && !supportReady){
  check(await db.rpc('enter_support_branch',{bid:activeBranch}));supportReady=true;
 }
 tenantData = data;
 renderNotificationCount(data.unread_notifications ?? 0);
 if ($('#notificationCenter').open) queueNotificationRefresh();
 renderTenantControls(data,operational);
 if(!activeBranch){
  $('#login').hidden=true;$('#sessionStatus').hidden=true;$('#app').hidden=true;
  if (ownerGlobal) $('#tenantMessage').textContent = 'Платформа';
  else if (slug && !workspace) $('#tenantMessage').textContent = 'Доступ к организации не предоставлен.';
  else if (workspace?.moderator) $('#tenantMessage').textContent = workspace.name;
  else if (/^organization(?:\/|$)/.test(route) && data.organizations.some(org => org.moderator)) {
   $('#tenantMessage').textContent = 'Управление организацией';
  } else {
   $('#tenantMessage').textContent = operational.length ? 'Выберите филиал для работы' :
    data.organizations.some(org => org.moderator) ? 'Управление организацией' :
    'Для доступа требуется одобрение администратора филиала.';
  }
  $('#tenantMessage').title = $('#tenantMessage').textContent;
  startPortalSync();
  if ($('#managementView').hidden && $('#profileView').hidden) void applyPortalRoute();
  return null;
 }
 const modules=check(await db.rpc('tenant_modules'));
 if(epoch!==sessionEpoch || exitingSession)return null;
 document.body.dataset.modules=modules.join(' ');
 const org=data.organizations.find(o=>o.id===selected.organization_id);
 if (slug && ['', 'login'].includes(portalRoute())) {
  history.replaceState(null, '', location.pathname + location.search + workspaceHash(slug, 'home'));
 }
 const contextName = [org?.name,selected.name].filter(Boolean).join(' · ');
 $('#tenantMessage').textContent = contextName;
 $('#tenantMessage').title = contextName;
 $('#branchPicker').title = contextName;
 $('#supportBanner').hidden = !supportReady;
 $('#supportContext').textContent = supportReady ? 'Поддержка · ' + contextName : '';
 if (me?.role === 'admin' && portalRoute().startsWith('admin/')) {
  const view = portalRoute().slice(6);
  const module = view === 'settings' ? 'zones' : view;
  if (['schedule', 'tasks', 'zones'].includes(module) && !modules.includes(module)) navigatePortal('admin/employees');
 }
 return newRole==='staff'?'staff':'admin';
}

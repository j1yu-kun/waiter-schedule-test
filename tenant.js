// A switch creates a new document. Old requests and event handlers cannot paint the new context.
let activeBranch = '', tenantUser = '', tenantRole = '', supportReady = false;
let tenantData = null;
const prefKey = uid => 'waiter:branch:' + config.url + ':' + uid;
function switchBranch(uid, value) {
 if (publishing) { notice('Дождитесь завершения публикации графика.'); return false; }
 if (draftDirty && !storeLocalDraft()) {
  notice('Сохраните черновик в редакторе перед сменой филиала.');
  return false;
 }
 draftDirty=false;
 localStorage.setItem(prefKey(uid),value);
 document.querySelector('main').hidden=true;
 stopSession();
 history.replaceState(null, '', location.pathname + location.search + (value ? '#/home' : '#/platform'));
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
 optionList(picker,choices,'Выберите филиал'); picker.value=activeBranch;
 $('#branchPickerLabel').hidden=operational.length<2 && !!activeBranch;
 const orgs=data.organizations.filter(o=>data.platform_admin||o.moderator);
 $('#manageTenants').hidden=!data.platform_admin && !orgs.length;
 const route = data.platform_admin ? 'platform' : 'organization';
 $('#manageTenants').textContent = data.platform_admin ? 'Панель платформы' : 'Панель организации';
 $('#manageTenants').onclick = () => navigatePortal(portalRoute() === route && activeBranch ? 'home' : route);
 $('#leaveSupport').hidden = !supportReady;
 $('#leaveSupport').onclick = run(async () => {
  if (draftDirty && !storeLocalDraft()) throw Error('Сохраните черновик в редакторе перед выходом.');
  check(await db.rpc('leave_support_branch'));
  switchBranch(tenantUser, '');
 });
 picker.onchange = () => {
  if (!picker.value || !switchBranch(tenantUser, picker.value)) picker.value = activeBranch;
 };
}
async function resolveTenant(user,epoch) {
 const data=check(await db.rpc('tenant_contexts'));
 if(epoch!==sessionEpoch || exitingSession)return null;
 if(!data.active_session){expireSession('Доступ отозван.');return null;}
 const eligible=data.branches.filter(b=>b.role && (data.platform_admin||b.active));
 if(tenantUser && tenantUser!==user.id){location.reload();return null;}
 tenantUser=user.id;
 if(activeBranch && !eligible.some(b=>b.id===activeBranch)){
  document.querySelector('main').hidden=true;location.reload();return null;
 }
 const saved=localStorage.getItem(prefKey(user.id));
 const selected=eligible.find(b=>b.id===(activeBranch||saved)) || (!data.platform_admin && eligible.length===1?eligible[0]:null);
 const newRole=selected?.role||'';
 if(tenantRole && tenantRole!==newRole){document.querySelector('main').hidden=true;location.reload();return null;}
 tenantRole=newRole;activeBranch=selected?.id||'';
 if(activeBranch)localStorage.setItem(prefKey(user.id),activeBranch);
 if(activeBranch && data.platform_admin && !supportReady){
  check(await db.rpc('enter_support_branch',{bid:activeBranch}));supportReady=true;
 }
 tenantData = data;
 renderTenantControls(data,eligible);
 $('#tenantLogout').hidden=!!activeBranch;
 const joinToken = routeInvite('join');
 if (joinToken && !$('#joinCode').value) {
  $('#joinCode').value = joinToken;
  $('#tenantJoin').closest('details').open = true;
 }
 $('#tenantJoin').onsubmit=run(async e=>{e.preventDefault();check(await db.rpc('join_branch',{code_value:$('#joinCode').value.trim()}));$('#joinCode').value='';if (routeInvite('join')) navigatePortal('home');notice('Заявка передана администратору филиала.');});
 if(!activeBranch){
  $('#login').hidden=true;$('#sessionStatus').hidden=true;$('#app').hidden=true;
  $('#tenantMessage').textContent=eligible.length?'Выберите филиал для работы.':data.platform_admin||data.organizations.some(o=>o.moderator)?'Управление организацией':'Для доступа требуется одобрение администратора филиала.';
  if(!healthTimer) healthTimer=setInterval(scheduleAuthCheck,60000);
  if ($('#managementView').hidden) void applyPortalRoute();
  return null;
 }
 const modules=check(await db.rpc('tenant_modules'));
 if(epoch!==sessionEpoch || exitingSession)return null;
 document.body.dataset.modules=modules.join(' ');
 const org=data.organizations.find(o=>o.id===selected.organization_id);
 const contextName = [org?.name,selected.name].filter(Boolean).join(' · ');
 $('#tenantMessage').textContent = contextName;
 $('#supportBanner').hidden = !supportReady;
 $('#supportBanner').textContent = supportReady ? 'Режим поддержки · ' + contextName : '';
 if (me?.role === 'admin' && portalRoute().startsWith('admin/')) {
  const view = portalRoute().slice(6);
  const module = view === 'settings' ? 'zones' : view;
  if (['schedule', 'tasks', 'zones'].includes(module) && !modules.includes(module)) navigatePortal('admin/employees');
 }
 return newRole==='staff'?'staff':'admin';
}

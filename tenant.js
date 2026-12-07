// A switch creates a new document. Old requests and event handlers cannot paint the new context.
let activeBranch = '', tenantUser = '', tenantRole = '', supportReady = false;
const prefKey = uid => 'waiter:branch:' + config.url + ':' + uid;
function switchBranch(uid, value) {
 if (draftDirty && !confirm('Перейти в другой филиал и закрыть несохранённый черновик?')) return false;
 draftDirty=false;
 localStorage.setItem(prefKey(uid),value);
 document.querySelector('main').hidden=true;
 stopSession();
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
 optionList($('#manageOrg'),orgs);
 const syncOrg=()=>optionList($('#manageBranch'),data.branches.filter(b=>b.organization_id===$('#manageOrg').value));
 $('#manageOrg').onchange=syncOrg; syncOrg();
 const actions=[['create_branch','Добавить филиал'],['set_branch_admin','Назначить или снять администратора'],['set_subscription','Доступ по подписке']];
 if(data.platform_admin) actions.push(['create_org','Создать организацию'],['set_org_active','Блокировка организации'],['set_moderator','Назначить или снять модератора'],['set_module','Включить или отключить модуль']);
 optionList($('#manageAction'),actions.map(([id,name])=>({id,name})));
 const updateFields=()=>{
  const action=$('#manageAction').value;
  $('#manageNameLabel').hidden=!['create_branch','create_org'].includes(action);
  $('#manageUserLabel').hidden=!['set_moderator','set_branch_admin'].includes(action);
  $('#manageFlagLabel').hidden=!action.startsWith('set_');
  $('#manageBranchLabel').hidden=action!=='set_branch_admin';
  $('#manageOrgLabel').hidden=action==='create_org';
  $('#manageModuleLabel').hidden=action!=='set_module';
 };
 $('#manageAction').onchange=updateFields;updateFields();
 picker.onchange=()=>{if(!picker.value||!switchBranch(tenantUser,picker.value))picker.value=activeBranch;};
 $('#manageTenantsForm').onsubmit=run(async e=>{
  e.preventDefault();
  const action=$('#manageAction').value;
  const flag=String($('#manageEnabled').checked);
  check(await db.rpc('manage_tenant',{p_action:action,p_org:action==='create_org'?null:$('#manageOrg').value||null,
   p_branch:action==='set_branch_admin'?$('#manageBranch').value||null:null,
   p_user:['set_branch_admin','set_moderator'].includes(action)?$('#manageUser').value.trim():null,
   p_value:action==='set_module'?$('#manageModule').value+'='+flag:action.startsWith('set_')?flag:$('#manageName').value.trim()}));
  $('#manageName').value='';$('#manageUser').value='';scheduleAuthCheck();notice('Изменение сохранено.');
 });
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
 const selected=eligible.find(b=>b.id===(activeBranch||saved)) || (eligible.length===1?eligible[0]:null);
 const newRole=selected?.role||'';
 if(tenantRole && tenantRole!==newRole){document.querySelector('main').hidden=true;location.reload();return null;}
 tenantRole=newRole;activeBranch=selected?.id||'';
 if(activeBranch)localStorage.setItem(prefKey(user.id),activeBranch);
 if(activeBranch && data.platform_admin && !supportReady){
  check(await db.rpc('enter_support_branch',{bid:activeBranch}));supportReady=true;
 }
 renderTenantControls(data,eligible);
 $('#tenantLogout').hidden=!!activeBranch;
 $('#tenantJoin').onsubmit=run(async e=>{e.preventDefault();check(await db.rpc('join_branch',{code_value:$('#joinCode').value.trim()}));$('#joinCode').value='';notice('Заявка передана администратору филиала.');});
 if(!activeBranch){
  $('#login').hidden=true;$('#sessionStatus').hidden=true;$('#app').hidden=true;
  $('#tenantMessage').textContent=eligible.length?'Выберите филиал для работы.':data.platform_admin||data.organizations.some(o=>o.moderator)?'Управление организацией':'Для доступа требуется одобрение администратора филиала.';
  if(!healthTimer) healthTimer=setInterval(scheduleAuthCheck,60000);
  return null;
 }
 const modules=check(await db.rpc('tenant_modules'));
 if(epoch!==sessionEpoch || exitingSession)return null;
 document.body.dataset.modules=modules.join(' ');
 const org=data.organizations.find(o=>o.id===selected.organization_id);
 $('#tenantMessage').textContent=[org?.name,selected.name].filter(Boolean).join(' · ');
 return newRole==='staff'?'staff':'admin';
}

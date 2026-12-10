const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');

const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const functions = {
  workspace_contexts: 'workspace_contexts()',
  workspace_brand: "workspace_brand(j->>'requested_slug')",
  create_workspace: "create_workspace(j->>'workspace_name',j->>'workspace_slug',j->>'workspace_logo')",
  manage_tenant: "manage_tenant(j->>'p_action',(j->>'p_org')::uuid,(j->>'p_branch')::uuid,(j->>'p_user')::uuid,j->>'p_value')",
  enter_support_branch: "enter_support_branch((j->>'bid')::uuid)",
  tenant_modules: 'tenant_modules()',
  branch_directory: 'branch_directory()',
  manager_department_roster: 'manager_department_roster()',
  period_settings: "period_settings((j->>'p_period')::bigint)",
  save_branch_staffing: "save_branch_staffing(j->'staffing_value',(j->>'expected_revision')::bigint)",
  get_branch_staffing: 'get_branch_staffing()',
  branch_operations: 'branch_operations()',
  branch_zone_catalog: 'branch_zone_catalog()',
  manager_task_assignments: "manager_task_assignments((j->>'p_version')::bigint,(j->>'p_day')::date)",
  manager_zone_assignments: "manager_zone_assignments((j->>'p_version')::bigint,(j->>'p_day')::date)",
  release_task_assignment: "release_task_assignment((j->>'p_version')::bigint,(j->>'p_task')::bigint,(j->>'p_expected_member')::uuid)",
  release_zone_assignment: "release_zone_assignment((j->>'p_version')::bigint,(j->>'p_day')::date,j->>'p_shift',(j->>'p_member')::uuid,j->>'p_expected_zone')",
  branch_zone_transition_risks: "branch_zone_transition_risks(array(select jsonb_array_elements_text(j->'active_zones')))",
  save_branch_operations: "save_branch_operations(j->'value',(j->>'expected_revision')::bigint)",
  save_task_configuration: "save_task_configuration((j->>'expected_revision')::bigint,nullif(j->'task_rule','null'::jsonb),(j->>'minimum')::integer)",
  create_manual_task: "create_manual_task((j->>'p_version')::bigint,(j->>'p_day')::date,j->>'p_shift',j->>'p_title',j->>'p_description',array(select jsonb_array_elements_text(j->'p_members')::uuid))",
  manage_task: "manage_task((j->>'p_version')::bigint,(j->>'p_task')::bigint,(j->>'p_day')::date,j->>'p_shift',j->>'p_title',j->>'p_description',(j->>'p_member')::uuid,(j->>'p_expected_member')::uuid)",
  generate_tasks_for_version: "generate_tasks_for_version((j->>'p_version')::bigint)",
  publish_schedule_once: "publish_schedule_once((j->>'p_period_id')::bigint,j->'p_rows',(j->>'p_expected_version')::bigint,(j->>'p_request_id')::uuid,(j->>'p_staffing_revision')::bigint)",
  assign_service_zone: "assign_service_zone((j->>'p_version')::bigint,(j->>'p_day')::date,j->>'p_interval',(j->>'p_member')::uuid,j->>'p_zone',j->>'p_previous',(j->>'p_occupant')::uuid)",
};
const sets = new Set(['tenant_modules', 'branch_directory', 'manager_department_roster', 'manager_task_assignments', 'manager_zone_assignments']);
const tables = new Set(['departments', 'periods', 'availability', 'schedule_versions', 'schedule_drafts', 'assignments',
  'zone_assignments', 'branch_revisions', 'task_items', 'task_assignment_history', 'zone_assignment_history']);
const literal = value => "'" + value.replaceAll("'", "''") + "'";

async function connectBranchDatabase(page, container, { transition = false } = {}) {
  if (!/^waiter-(publication-test|restore-zones)-[0-9a-f]{10}$/.test(container)) {
    throw new Error('Expected a disposable SQL regression container');
  }
  async function sql(query) {
    const { stdout } = await exec('docker.exe', ['exec', container, 'psql', '-h', '/tmp', '-U', 'postgres',
      '-d', 'postgres', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-c', query]);
    return stdout.trim();
  }
  const actor = randomUUID();
  const employee = randomUUID();
  const extra = [randomUUID(), randomUUID(), randomUUID()];
  const today = "(now() at time zone 'Asia/Bishkek')::date";
  let fixtureBranch;
  let legacySeeded = false;
  const isolated = await exec('docker.exe', ['inspect', '--format', '{{.HostConfig.NetworkMode}}', container]);
  if (isolated.stdout.trim() !== 'none') throw new Error('Expected a container without a network');
  await sql(
    'insert into auth.users(id) values (' + literal(actor) + '),(' + literal(employee) + ');' +
    'insert into auth.sessions(id,user_id) select id,id from auth.users where id in (' + literal(actor) + ',' + literal(employee) + ');' +
    "insert into public.profiles(id,name,role) values (" + literal(actor) + ",'Поддержка','staff'),(" + literal(employee) + ",'Сотрудник филиала','staff');" +
    'insert into public.platform_admins values (' + literal(actor) + ');'
  );

  async function authenticated(query, branch) {
    if (branch && !uuid.test(branch)) throw new Error('Invalid synthetic branch id');
    const headers = branch ? { 'x-branch-id': branch } : {};
    const claims = { sub: actor, session_id: actor, role: 'authenticated' };
    return sql('begin; set local role authenticated; set local "request.jwt.claims"=' + literal(JSON.stringify(claims)) +
      '; set local "request.headers"=' + literal(JSON.stringify(headers)) + ';' + query + '; commit;');
  }

  await page.exposeFunction('branchDatabaseRpc', async (name, args, branch) => {
    if (!Object.hasOwn(functions, name)) return null;
    try {
      const data = Buffer.from(JSON.stringify(args ?? {})).toString('base64');
      const params = 'select convert_from(decode(' + literal(data) + ",'base64'),'UTF8')::jsonb j";
      const call = 'public.' + functions[name];
      const query = sets.has(name)
        ? "select coalesce(jsonb_agg(to_jsonb(x)),'[]') from (" + params + ') p cross join lateral ' + call + ' x'
        : "select coalesce(to_jsonb(" + call + "),'null') from (" + params + ') p';
      const result = JSON.parse(await authenticated(query, branch));
      if (name === 'manage_tenant' && args.p_action === 'create_branch') {
        if (!uuid.test(result)) throw new Error('Unexpected synthetic branch identifier');
        const date = "(now() at time zone 'Asia/Bishkek')::date";
        await sql('insert into public.branch_members(organization_id,branch_id,user_id,role,active) select organization_id,id,' +
          literal(employee) + ",'staff',true from public.branches where id=" + literal(result) + ';' +
          "insert into public.zone_definitions(branch_id,code,title,tables_label) values(" +
          literal(result) + ",'legacy_window','У окна','Окно');" +
          "insert into public.periods(branch_id,name,start_date,end_date) values(" + literal(result) + ",'Демонстрационный период'," + date + ',' + date + ');');
        fixtureBranch = result;
        if (transition) {
          for (let i = 0; i < 2; i++) await seedWorker(extra[i], 'Официант ' + (i + 2));
          await sql(
            "delete from public.zone_definitions where branch_id=" + literal(result) + " and code='legacy_window';" +
            "insert into public.zone_definitions(branch_id,code,title,tables_label) select " + literal(result) +
            ",code,title,section from (values ('hall3_1','Старая зона 1','1'),('hall3_2','Старая зона 2','2')," +
            "('hall3_3','Старая зона 3','3'),('hall4_4','Старая зона 4','4'),('terrace_all','Старая зона летника','5')) x(code,title,section);" +
            "insert into public.zone_presets(code,title,tables_label) select d.code,d.title,d.tables_label " +
            "from public.zone_definitions d where d.branch_id=" + literal(result) +
            " and not exists(select from public.zone_presets p where p.code=d.code);" +
            "insert into public.periods(branch_id,name,start_date,end_date) values(" + literal(result) +
            ",'Следующий период'," + today + '+1,' + today + '+1);'
          );
        }
      }
      if (transition && !legacySeeded && name === 'enter_support_branch' && args.bid === fixtureBranch) {
        const workers = [employee, ...extra.slice(0, 2)].map(literal).join(',');
        await authenticated(
          "select public.publish_schedule_once((select id from public.periods where branch_id=" + literal(fixtureBranch) +
          " and start_date=" + today + "), (select jsonb_agg(jsonb_build_object('user_id',id,'day'," + today +
          ",'shift','у')) from unnest(array[" + workers + "]::uuid[]) id),null,gen_random_uuid(),null)", fixtureBranch);
        await authenticated(
          "select public.swap_employee_zones(v.id," + today + ",'morning',a.user_id,b.user_id,a.zone_code,b.zone_code)" +
          " from public.schedule_versions v join public.zone_assignments a on a.version_id=v.id and a.user_id=" + literal(employee) +
          " join public.zone_assignments b on b.version_id=v.id and b.user_id=" + literal(extra[0]) +
          " where v.branch_id=" + literal(fixtureBranch), fixtureBranch);
        legacySeeded = true;
      }
      return { data: result, error: null };
    } catch (error) {
      const sqlError = error.stderr?.match(/ERROR:\s+([A-Z0-9]{5}):\s+([^\r\n]+)/);
      return { data: null, error: { code: sqlError?.[1], message: sqlError?.[2] || error.message } };
    }
  });
  await page.exposeFunction('branchDatabaseRows', async (table, branch) => {
    if (!tables.has(table) || !branch) return null;
    const order = table === 'schedule_versions' ? ' order by id desc' : '';
    const columns = {
      task_items: 'id,version_id,day,shift,user_id,title,done,description',
      zone_assignments: 'version_id,day,shift,user_id,zone_code',
    }[table] || '*';
    const result = await authenticated("select coalesce(jsonb_agg(to_jsonb(t)),'[]') from (select " + columns +
      ' from public.' + table + order + ') t', branch);
    return JSON.parse(result);
  });
  async function seedWorker(user, name) {
    if (!uuid.test(fixtureBranch)) throw new Error('Missing transition fixture branch');
    await sql('insert into auth.users(id) values(' + literal(user) + ');' +
      'insert into auth.sessions(id,user_id) values(' + literal(user) + ',' + literal(user) + ');' +
      'insert into public.profiles(id,name,role) values(' + literal(user) + ',' + literal(name) + ",'staff');" +
      'insert into public.branch_members(organization_id,branch_id,user_id,role,active) select organization_id,id,' +
      literal(user) + ",'staff',true from public.branches where id=" + literal(fixtureBranch));
  }
  return {
    addFourthWorker: () => seedWorker(extra[2], 'Официант 4'),
    async zones(offset = 0) {
      if (!transition || !uuid.test(fixtureBranch) || ![0, 1].includes(offset)) throw new Error('Invalid fixture read');
      return JSON.parse(await sql("select coalesce(jsonb_agg(to_jsonb(result) order by result.user_id),'[]') from (" +
        "select q.user_id,d.logical_id,q.assignment_source,q.version_id from public.zone_assignments q " +
        "join public.zone_definitions d on d.branch_id=q.branch_id and d.code=q.zone_code " +
        "where q.branch_id=" + literal(fixtureBranch) + " and q.day=" + today + "+" + offset +
        " and q.version_id=(select max(v.id) from public.schedule_versions v join public.periods p on p.id=v.period_id" +
        " where p.branch_id=q.branch_id and q.day between p.start_date and p.end_date)) result"));
    },
  };
}

module.exports = { connectBranchDatabase };

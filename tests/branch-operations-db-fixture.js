const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const actor = '87000000-0000-4000-8000-000000000021';
const employee = '87000000-0000-4000-8000-000000000022';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const functions = {
  workspace_contexts: 'workspace_contexts()',
  workspace_brand: "workspace_brand(j->>'requested_slug')",
  create_workspace: "create_workspace(j->>'workspace_name',j->>'workspace_slug',j->>'workspace_logo')",
  manage_tenant: "manage_tenant(j->>'p_action',(j->>'p_org')::uuid,(j->>'p_branch')::uuid,(j->>'p_user')::uuid,j->>'p_value')",
  enter_support_branch: "enter_support_branch((j->>'bid')::uuid)",
  tenant_modules: 'tenant_modules()',
  branch_directory: 'branch_directory()',
  get_branch_staffing: 'get_branch_staffing()',
  branch_operations: 'branch_operations()',
  save_branch_operations: "save_branch_operations(j->'value',(j->>'expected_revision')::bigint)",
  publish_schedule_once: "publish_schedule_once((j->>'p_period_id')::bigint,j->'p_rows',(j->>'p_expected_version')::bigint,(j->>'p_request_id')::uuid,(j->>'p_staffing_revision')::bigint)",
  assign_service_zone: "assign_service_zone((j->>'p_version')::bigint,(j->>'p_day')::date,j->>'p_interval',(j->>'p_member')::uuid,j->>'p_zone',j->>'p_previous',(j->>'p_occupant')::uuid)",
};
const sets = new Set(['tenant_modules', 'branch_directory']);
const tables = new Set(['periods', 'availability', 'schedule_versions', 'schedule_drafts', 'assignments', 'zone_assignments', 'branch_revisions']);
const literal = value => "'" + value.replaceAll("'", "''") + "'";

async function connectBranchDatabase(page, container) {
  if (!/^waiter-publication-test-[0-9a-f]{10}$/.test(container)) throw new Error('Expected a disposable SQL regression container');
  async function sql(query) {
    const { stdout } = await exec('docker.exe', ['exec', container, 'psql', '-h', '/tmp', '-U', 'postgres',
      '-d', 'postgres', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', query]);
    return stdout.trim();
  }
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
          "insert into public.periods(branch_id,name,start_date,end_date) values(" + literal(result) + ",'Демонстрационный период'," + date + ',' + date + ');');
      }
      return { data: result, error: null };
    } catch (error) {
      return { data: null, error: { message: error.stderr?.split(/\r?\n/).find(line => line.includes('ERROR:'))?.trim() || error.message } };
    }
  });
  await page.exposeFunction('branchDatabaseRows', async (table, branch) => {
    if (!tables.has(table) || !branch) return null;
    const order = table === 'schedule_versions' ? ' order by id desc' : '';
    const result = await authenticated("select coalesce(jsonb_agg(to_jsonb(t)),'[]') from (select * from public." + table + order + ') t', branch);
    return JSON.parse(result);
  });
}

module.exports = { connectBranchDatabase };

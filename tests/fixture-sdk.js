// A browser-side Supabase substitute for offline UI tests.
window.supabase = {
  createClient(_url, _key, options = {}) {
    const people = [
      { id: 'admin', email: 'codex-admin@example.com', name: 'Тестовый администратор', role: 'admin' },
      { id: 'staff', email: 'codex-waiter@example.com', name: 'Тестовый официант', role: 'staff' },
      { id: 'moderator', email: 'moderator@example.test', name: 'Тестовый модератор', role: 'org_moderator' },
      { id: 'platform', email: 'platform@example.test', name: 'Владелец платформы', role: 'platform_admin' },
    ];
    const sessionKey = options.auth?.storageKey || 'fixture-session';
    let user = people.find((person) => person.id === localStorage.getItem(sessionKey)) || null;
    const success = (data) => ({ data, error: null });
    const seeded = Boolean(window.fixtureSeeded);
    const org = { id: 'test-org', name: 'TEST', active: true, subscription_enabled: true };
    if (window.fixtureWorkspaces) org.slug = 'bublik';
    const branch = { id: 'test-branch', organization_id: org.id, name: 'Первый филиал', active: true };
    const other = { ...branch, id: 'other-branch', name: 'Второй филиал' };
    const defaultStaffing = { dates: {}, week: Array.from({ length: 7 }, (_, day) =>
      day < 5 ? [4, 4, 4, 4] : [5, 5, 4, 4]) };
    const currentBranch = () => localStorage.getItem('waiter:branch:' + _url + ':' + user?.id) || branch.id;
    const staffingKey = () => 'fixture:staffing:' + currentBranch();
    const operationsKey = () => 'fixture:operations:' + currentBranch();
    const publicationKey = () => 'fixture:publication:' + currentBranch();
    const stored = (key, fallback) => JSON.parse(sessionStorage.getItem(key) || 'null') ?? fallback;
    const staffingRecord = () => JSON.parse(sessionStorage.getItem(staffingKey()) || 'null') ??
      (staffingKey().endsWith(':' + branch.id)
        ? { revision: 1, staffing: defaultStaffing }
        : { revision: null, staffing: null });
    if (window.fixtureLongNames) {
      org.name = 'Организация с длинным названием для проверки адаптивной шапки';
      branch.name = 'Рабочий филиал с очень длинным названием в центре города';
      people.forEach(person => { person.name = 'Александрова Александра Константиновна'; });
    }
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bishkek' }).format(new Date());
    const initialPeriod = { id: 91, name: 'Текущий период', start_date: today, end_date: today, requests_open: false };
    const pastPeriod = { id: 90, name: 'Предыдущий период', start_date: '2020-01-01', end_date: '2020-01-02', requests_open: false };
    const version = { id: 42, period_id: 91, created_at: today };
    const crew = [{ user_id: 'staff', version_id: 42, day: today, shift: 'д' }];
    const configuredTasks = window.fixtureConfiguredTasks ? [{
      id: 101, version_id: version.id, day: today, shift: 'type:s-night', user_id: 'staff',
      title: 'Закрыть зал', description: 'Проверьте двери и запишите остатки.', done: false,
    }] : [];
    if (configuredTasks.length) {
      version.service_snapshot = {
        shifts: [{ id: 's-night', name: 'Ночная', label: 'НЧ', active: true, intervals: [] }],
        intervals: [], spaces: [], zones: [], schemes: [],
      };
      crew[0].shift = 's-night';
    }
    const notifications = window.fixtureNotifications ? [{
      id: 1, title: 'Опубликован график', body: 'Проверьте смены.', created_at: new Date().toISOString(),
      read_at: null, destination: 'home', organization_id: org.id, branch_id: branch.id,
    }] : [];
    async function respond(operation, data) {
      if (window.fixtureNetwork) await fetch(new URL('__probe?operation=' + operation, location.href), { cache: 'no-store' });
      (window.fixtureRequests ||= []).push(operation);
      return success(data);
    }
    return {
      async rpc(name, args) {
        const role = user?.role === 'admin' ? 'branch_admin' : user?.role === 'org_moderator' ? null : user?.role;
        if (window.branchDatabaseRpc) {
          const result = await window.branchDatabaseRpc(name, args, activeBranch);
          if (result) return result;
        }
        const custom = stored('fixture:customWorkspace', {});
        if (name==='create_workspace' && window.fixtureOperations) {
          custom.organization = { ...org, id: 'custom-org', slug: args.workspace_slug, name: args.workspace_name };
          sessionStorage.setItem('fixture:customWorkspace', JSON.stringify(custom));
          return respond(name, custom.organization.id);
        }
        if (name==='manage_tenant' && args.p_action === 'create_branch' && window.fixtureOperations) {
          custom.branch = { ...branch, id: 'custom-branch', organization_id: args.p_org, name: args.p_value };
          sessionStorage.setItem('fixture:customWorkspace', JSON.stringify(custom));
          return respond(name, custom.branch.id);
        }
        if (name==='workspace_brand' && custom.organization?.slug === args.requested_slug) return respond(name, custom.organization);
        if (name==='workspace_brand') return respond(name, args.requested_slug === 'bublik' ? { name: 'Бублик', logo_url: null } : null);
        if (name==='workspace_registration_branches') return respond(name, args.requested_slug === 'bublik' ? [branch] : []);
        if (name==='tenant_contexts' || name==='workspace_contexts') return respond(name, {
          active_session: !!user, platform_admin: role === 'platform_admin',
          unread_notifications: notifications.filter(item => !item.read_at).length,
          organizations: [{...org, moderator: user?.role === 'org_moderator'}, ...custom.organization ? [custom.organization] : []],
          branches: [branch, ...seeded ? [other] : [], ...custom.branch ? [custom.branch] : []].map(item => ({ ...item, role })),
        });
        if (name==='tenant_modules') return respond(name, ['schedule','tasks','zones']);
        if (name==='staff_active_tasks') {
          const closesAt = window.fixtureTaskClosesAt;
          const tasks = !closesAt || Date.now() < closesAt ? configuredTasks : [];
          return respond(name, tasks.filter(task => task.user_id === user?.id)
            .map(task => ({ ...task, service_snapshot: version.service_snapshot })));
        }
        if (name==='complete_task' && configuredTasks.length) {
          const task = configuredTasks.find(item => item.id === args.p_id && item.user_id === user?.id);
          if (!task || args.p_done !== true) return { data: null, error: new Error('Задача недоступна') };
          task.done = true;
          return respond(name, null);
        }
        if (name==='branch_operations') return respond(name, stored(operationsKey(), { revision: null, operations: null }));
        if (name==='manager_task_assignments' || name==='manager_zone_assignments') return respond(name, []);
        if (name==='save_branch_operations') {
          const previous = stored(operationsKey(), { revision: null });
          if (previous.revision !== args.expected_revision) return { error: { code: '40001' } };
          const revision = (previous.revision ?? 0) + 1;
          sessionStorage.setItem(operationsKey(), JSON.stringify({ revision, operations: args.value }));
          return respond(name, revision);
        }
        if (name==='publish_schedule_once' && window.fixtureOperations) {
          const operations = stored(operationsKey(), {}).operations;
          const published = { ...version, service_snapshot: operations };
          const assignments = args.p_rows.map(row => ({ ...row, version_id: version.id }));
          const zones = assignments.flatMap(row => {
            const shift = operations.shifts.find(item => item.id === row.shift);
            return shift.intervals.map(interval => {
              const scheme = operations.schemes.find(item => item.interval === interval && item.zones.length === 1);
              return { user_id: row.user_id, day: row.day, shift: interval, version_id: version.id, zone_code: scheme?.zones[0] };
            });
          });
          sessionStorage.setItem(publicationKey(), JSON.stringify({ published, assignments, zones }));
          return respond(name, published.id);
        }
        if (name==='assign_service_zone' && window.fixtureOperations) {
          const publication = stored(publicationKey(), {});
          const row = publication.zones.find(item => item.user_id === args.p_member && item.shift === args.p_interval);
          row.zone_code = args.p_zone;
          sessionStorage.setItem(publicationKey(), JSON.stringify(publication));
          return respond(name, null);
        }
        if (name==='get_branch_staffing') return respond(name, staffingRecord());
        if (name==='save_branch_staffing') {
          const previous = staffingRecord();
          if (previous.revision !== args.expected_revision) return { error: { code: '40001' } };
          const revision = (previous.revision ?? 0) + 1;
          sessionStorage.setItem(staffingKey(), JSON.stringify({ revision, staffing: args.staffing_value }));
          return respond(name, revision);
        }
        if (name==='my_portal_profile') return respond(name, { ...user, gender: null });
        if (name==='save_my_portal_profile') {
          const fields = args.fields;
          const displayName = fields.surname && fields.given_name ?
            [fields.surname, fields.given_name, fields.patronymic].filter(Boolean).join(' ') : user.name;
          Object.assign(user, fields, { name: displayName, gender: args.requested_gender });
          return respond(name, { ...user });
        }
        if (name==='portal_notification_inbox') return respond(name, {
          unread: notifications.filter(item => !item.read_at).length,
          items: args.include_history ? notifications : [],
        });
        if (name==='read_portal_notifications') {
          for (const item of notifications) if (!args?.notification_id || args.notification_id === item.id) {
            item.read_at = new Date().toISOString();
          }
          return respond(name, null);
        }
        if (name==='employee_contact_directory' || name==='my_workspace_applications') return respond(name, []);
        if (name==='branch_directory') return respond(name, people.slice(0, 2).map(p=>({...p,role:p.role==='admin'?'branch_admin':p.role})));
        if (['enter_support_branch', 'leave_support_branch'].includes(name)) return respond(name, null);
        if (['management_members', 'audit_platform_settings_read', 'management_modules'].includes(name)) return respond(name, []);
        if (name==='manager_department_roster' || name==='branch_zone_catalog' || name==='branch_zone_transition_risks') return respond(name, []);
        if (name==='venue_schedule_settings') return respond(name, stored('fixture:venue:' + args.p_branch, null));
        if (name==='save_venue_schedule_settings') {
          const revision = (args.p_expected || 0) + 1;
          sessionStorage.setItem('fixture:venue:' + args.p_branch, JSON.stringify({ ...args.p_value, revision }));
          return respond(name, revision);
        }
        if (name==='publish_department_schedule' && window.fixtureClosedSchedule) {
          const settings = stored('fixture:period-settings:' + args.p_period, null);
          if (args.p_rows.length || !settings?.settings.days[today]?.closed) {
            return { error: { code: '22023', message: 'Пустой график можно опубликовать, только если все даты отмечены нерабочими.' } };
          }
          sessionStorage.setItem('fixture:closed-publication', 'true');
          return respond(name, version.id);
        }
        if (name==='period_settings') return respond(name, stored('fixture:period-settings:' + args.p_period, null));
        if (name==='save_period_settings') {
          const revision = (args.p_expected || 0) + 1;
          sessionStorage.setItem('fixture:period-settings:' + args.p_period,
            JSON.stringify({ revision, settings: { overrides: args.p_settings, days: Object.fromEntries(
              args.p_settings.dates.map(entry => [entry.day, entry.values])) } }));
          return respond(name, revision);
        }
        throw new Error('Unexpected RPC');
      },
      channel() {
        return {
          on() { return this; },
          subscribe(callback) {
            window.activeFixtureChannels = (window.activeFixtureChannels || 0) + 1;
            sessionStorage.setItem('fixture:subscriptions',
              String(Number(sessionStorage.getItem('fixture:subscriptions') || 0) + 1));
            queueMicrotask(() => callback('SUBSCRIBED'));
            return this;
          },
        };
      },
      async removeChannel() {
        window.activeFixtureChannels--;
        sessionStorage.setItem('fixture:unsubscriptions',
          String(Number(sessionStorage.getItem('fixture:unsubscriptions') || 0) + 1));
      },
      auth: {
        getSession: async () => respond('getSession', { session: user ? { user } : null }),
        signInWithPassword: async ({ email, password }) => {
          user = people.find((person) => person.email === email);
          if (!user || password !== 'offline-fixture') {
            return { data: null, error: new Error('Неверные данные для входа') };
          }
          localStorage.setItem(sessionKey, user.id);
          return respond('signInWithPassword', { user });
        },
        signOut: async () => { localStorage.removeItem(sessionKey); return success(null); },
      },
      from(table) {
        const publication = stored(publicationKey(), {});
        const newBranch = window.fixtureOperations && currentBranch() === 'custom-branch';
        const rows = {
          profiles: people,
          periods: seeded ? [initialPeriod, pastPeriod] : [],
          registration_requests: [], branch_revisions: [], departments: [],
          schedule_versions: newBranch ? (publication.published ? [publication.published] : []) :
            window.fixtureShifts === 'unpublished' ? [] :
              sessionStorage.getItem('fixture:closed-publication') ? [{ ...version, venue_closed: true }] : [version],
          assignments: newBranch ? publication.assignments ?? [] : window.fixtureShifts === 'empty' || sessionStorage.getItem('fixture:closed-publication') ? [] : crew,
          schedule_drafts: [], availability: [], task_items: configuredTasks, task_templates: [],
          zone_assignments: publication.zones ?? [], zone_definitions: [], zone_assignment_history: [],
        }[table];
        if (!rows) throw new Error('Missing offline fixture for ' + table);
        let selection = window.branchDatabaseRows
          ? window.branchDatabaseRows(table, activeBranch).then(result => result ?? rows)
          : Promise.resolve(rows);
        const query = {
          select: () => query,
          order: () => query,
          eq(column, value) {
            selection = selection.then(rows => rows.filter(row => row[column] === value));
            return query;
          },
          in(column, values) {
            selection = selection.then(rows => rows.filter(row => values.includes(row[column])));
            return query;
          },
          gte(column, value) { selection = selection.then(rows => rows.filter(row => row[column] >= value)); return query; },
          lte(column, value) { selection = selection.then(rows => rows.filter(row => row[column] <= value)); return query; },
          limit(count) { selection = selection.then(rows => rows.slice(0, count)); return query; },
          range(start, end) { selection = selection.then(rows => rows.slice(start, end + 1)); return query; },
          maybeSingle: async () => respond(table, (await selection)[0] ?? null),
          single: async () => respond(table, (await selection)[0] ?? null),
          then: (resolve, reject) => (table === 'schedule_versions' && window.fixtureShifts === 'error' ?
            Promise.resolve({ error: new Error('Сеть недоступна') }) : selection.then(rows => respond(table, rows))).then(resolve, reject),
        };
        return query;
      },
    };
  },
};

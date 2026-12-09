const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test.beforeEach(async ({ context, baseURL }) => {
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL || url.protocol === 'file:') return route.continue();
    if (url.origin === 'https://cdn.jsdelivr.net' &&
        url.pathname.startsWith('/npm/@supabase/supabase-js@2')) {
      return route.fulfill({
        path: path.join(__dirname, 'fixture-sdk.js'),
        contentType: 'text/javascript',
      });
    }
    return route.abort();
  });
});

test('platform and employee views load when index.html is opened from disk', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.fixtureSeeded = true; });
  await page.goto(pathToFileURL(path.join(__dirname, '..', 'index.html')).href + '#/platform');
  await page.locator('#email').fill('platform@example.test');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const panel = page.locator('#managementView');
  await expect(panel.getByRole('heading', { name: 'Панель платформы' })).toBeVisible();
  await panel.getByRole('button', { name: 'Открыть в режиме поддержки' }).last().click();
  await expect(page.locator('#supportBanner')).toBeVisible();
  await page.locator('#adminTab').click();
  await page.locator('#tab-employees').click();
  await expect.poll(() => page.evaluate(() => window.fixtureRequests.includes('employee_contact_directory'))).toBe(true);
  await page.locator('#accountMenu summary').click();
  await page.locator('#manageTenants').click();
  await expect(panel.getByRole('heading', { name: 'Панель платформы' })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const role of [
  { email: 'codex-admin@example.com', name: 'Тестовый администратор', admin: true },
  { email: 'codex-waiter@example.com', name: 'Тестовый официант', admin: false },
]) {
  for (const width of [1280, 390]) {
    test(role.email + ' at ' + width + 'px', async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('/');
      await page.locator('#email').fill(role.email);
      await page.locator('#password').fill('offline-fixture');
      await page.locator('#loginForm button:not([type="button"])').click();
      await expect(page.locator('#account')).toHaveText(role.name);
      await expect(page.locator('#todayContent')).toContainText('На сегодня период не создан');
      if (role.admin) {
        await page.locator('#adminTab').click();
        await expect(page.locator('#admin')).toBeVisible();
        await expect(page.locator('#myShiftsCard')).toBeHidden();
      } else {
        await expect(page.locator('#adminTab')).toBeHidden();
        await expect(page.locator('#myShiftsCard')).toBeVisible();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.locator('#accountMenu summary').click();
      await page.locator('#logout').click();
      await expect(page.locator('#loginForm')).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}

test('recovery page requires a recovery link', async ({ page }) => {
  await page.goto('/reset-password.html');
  await expect(page.locator('#intro')).toContainText('Ссылка восстановления недействительна');
  await expect(page.locator('#form')).toBeHidden();
});

test('staff completes a configured night task on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.addInitScript(() => { window.fixtureSeeded = window.fixtureConfiguredTasks = true; });
  await page.goto('/#/home');
  await page.locator('#email').fill('codex-waiter@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.locator('#branchPicker').selectOption('test-branch');
  const tasks = page.locator('#tasksCard');
  await tasks.getByText('Ночная', { exact: true }).click();
  await expect(tasks.getByText('Проверьте двери и запишите остатки.')).toBeVisible();
  await expect(page.locator('#adminTab')).toBeHidden();
  await expect(tasks.getByText(/^(Авто|Вручную|Не определено)$/)).toHaveCount(0);
  expect(await page.evaluate(() => window.fixtureRequests.some(name => name.startsWith('manager_')))).toBe(false);
  if (process.env.STAFFING_SCREENSHOTS) {
    await tasks.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'staff-task-390.png') });
  }
  await tasks.getByRole('checkbox', { name: /Закрыть зал/ }).click();
  const completed = tasks.locator('[data-disclosure="mine-type:s-night-done"]');
  await expect(completed).toContainText('Закрыть зал');
  const checkbox = completed.locator('input[data-task="101"]');
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeDisabled();
});

test('organization landing and public registration use the slug scope', async ({ page }) => {
  await page.goto('/#/bublik/');
  await expect(page.getByRole('heading', { name: 'Бублик' })).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
  await page.getByRole('link', { name: 'Зарегистрироваться' }).click();
  await expect(page.locator('#registerBranch option')).toHaveText(['Выберите филиал', 'Первый филиал']);
  await expect(page.locator('#registerSurname')).toBeVisible();
  await expect(page.locator('#confirmRegister')).toBeVisible();
  await expect(page.locator('#registerInvite')).toHaveCount(0);
  await page.goto('/#/unknown/home');
  await expect(page.getByText('Организация недоступна')).toBeVisible();
  await expect(page.locator('#loginForm')).toBeHidden();
});

test('global login and old registration route expose registration only for direct invitations', async ({ page }) => {
  for (const route of ['/', '/#/platform', '/#/register']) {
    await page.goto(route);
    await expect(page.locator('#loginForm')).toBeVisible();
    await expect(page.locator('#showRegister')).toBeHidden();
    await expect(page.locator('#registerForm')).toBeHidden();
  }
  for (const kind of ['invite', 'moderator-invite', 'join']) {
    await page.goto('/#/' + kind + '/00000000-0000-4000-8000-000000000001');
    await page.locator('#showRegister').click();
    await expect(page.locator('#registerName')).toBeVisible();
    await expect(page.locator('#registerInvite')).toHaveCount(0);
  }
});

test('moderator edits profile without selecting a branch', async ({ page }) => {
  await page.goto('/#/organization');
  await page.locator('#email').fill('moderator@example.test');
  await page.locator('#password').fill('offline-fixture');
  await page.locator('#loginForm button:not([type="button"])').click();
  await expect(page.locator('#managementView')).toBeVisible();
  await page.locator('#accountMenu summary').click();
  await page.locator('#openProfile').click();
  await expect(page.locator('#profileAccess')).toContainText('Модератор организации');
  await expect(page.locator('#profileForm [name="gender"]')).toHaveValue('');
  await page.locator('#profileForm [name="surname"]').fill('Тестова');
  await page.locator('#profileForm [name="given_name"]').fill('Айжан');
  await page.locator('#profileForm button[type=submit]').click();
  await expect(page.locator('#profileStatus')).toHaveText('Профиль сохранён.');
  await expect(page.locator('#account')).toHaveText('Тестова Айжан');
  await page.locator('#profileBack').click();
  await expect(page.locator('#managementView')).toBeVisible();
});

for (const [state, message] of [
  ['empty', 'У вас нет назначенных смен на выбранный период'],
  ['unpublished', 'График на выбранный период ещё не опубликован'],
  ['error', 'Не удалось загрузить смены.'],
]) {
  test('staff personal schedule state ' + state, async ({ page }) => {
    await page.addInitScript(value => {
      window.fixtureSeeded = window.fixtureWorkspaces = true;
      window.fixtureShifts = value;
    }, state);
    await page.goto('/#/bublik/login');
    await page.locator('#email').fill('codex-waiter@example.com');
    await page.locator('#password').fill('offline-fixture');
    await page.locator('#loginForm button:not([type="button"])').click();
    await expect(page.locator('#myScheduleStatus')).toContainText(message);
    await expect(page.locator('#mySchedule')).toBeHidden();
    if (state === 'error') {
      await page.evaluate(() => { window.fixtureShifts = ''; });
      await page.locator('#retryMySchedule').click();
      await expect(page.locator('#mySchedule')).toBeVisible();
      await expect(page.locator('#myScheduleStatus')).toBeHidden();
    }
  });
}

test('a signed-in employee cannot load a branch under an inaccessible workspace URL', async ({ page }) => {
  await page.addInitScript(() => { window.fixtureWorkspaces = true; });
  await page.goto('/#/bublik/login');
  await page.locator('#email').fill('codex-waiter@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).toHaveURL(/#\/bublik\/home$/);
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#logout')).toHaveCount(1);
  await expect(page.locator('#logout')).toBeHidden();
  await expect(page.getByText('Присоединиться к филиалу')).toHaveCount(0);
  await page.goto('/#/foreign/admin');
  await expect(page.getByText('Доступ к организации не предоставлен.')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
  expect(await page.evaluate(() => window.fixtureRequests)).not.toContain('branch_directory');
});

test('mobile notification center loads history on demand and marks all read', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.addInitScript(() => { window.fixtureNotifications = true; });
  await page.goto('/');
  await page.locator('#email').fill('codex-waiter@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.locator('#notificationCount')).toHaveText('1');
  expect(await page.evaluate(() => window.fixtureRequests)).not.toContain('portal_notification_inbox');
  await page.locator('#notificationCenter summary').click();
  await expect(page.getByRole('button', { name: 'Опубликован график' })).toBeVisible();
  await page.getByRole('button', { name: 'Прочитать все' }).click();
  await expect(page.locator('#notificationCount')).toBeHidden();
  await expect(page.locator('#notificationItems')).toContainText('Прочитано');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

for (const width of [390, 1280]) {
  for (const role of ['moderator', 'platform']) {
    test(role + ' management at ' + width + 'px', async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => { window.fixtureSeeded = true; });
      await page.goto(role === 'platform' ? '/#/platform' : '/#/organization');
      await page.locator('#email').fill(role + '@example.test');
      await page.locator('#password').fill('offline-fixture');
      await page.locator('#loginForm button:not([type="button"])').click();
      const panel = page.locator('#managementView');
      await expect(panel.getByText('Доступ по подписке открыт')).toBeVisible();
      await expect(panel.getByText('Второй филиал')).toBeVisible();
      if (role === 'moderator') {
        await expect(panel.getByRole('button', { name: 'Закрыть доступ по подписке' })).toHaveCount(0);
      } else {
        await expect(panel.getByRole('button', { name: 'Закрыть доступ по подписке' })).toBeVisible();
        await panel.getByRole('button', { name: 'Открыть в режиме поддержки' }).last().click();
        await expect(page.locator('#supportBanner')).toContainText('Второй филиал');
        await page.locator('#leaveSupport').click();
        await expect(panel.getByText('Второй филиал')).toBeVisible();
        await expect(page.locator('#supportBanner')).toBeHidden();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
}

test('direct route, deferred views and persistent context drafts', async ({ page }) => {
  await page.addInitScript(() => {
    window.fixtureSeeded = true;
    if (sessionStorage.getItem('fixture:seeded')) return;
    sessionStorage.setItem('fixture:seeded', 'yes');
    localStorage.setItem('waiter:branch:https://bobmsfmxwpaccobbtwvw.supabase.co:admin', 'test-branch');
  });
  const views = [];
  page.on('request', request => {
    if (request.url().includes('/views/')) views.push(new URL(request.url()).pathname);
  });
  await page.goto('/#/admin/zones');
  await page.locator('#email').fill('codex-admin@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.locator('#loginForm button:not([type="button"])').click();
  await expect(page.locator('#panel-zones')).toBeVisible();
  await expect(page.locator('#panel-zones #zoneSwapAccordion')).toBeVisible();
  await expect.poll(() => views).toContain('/views/zones.js');
  expect(views).not.toContain('/views/tasks.js');
  expect(await page.evaluate(() => window.fixtureRequests)).not.toContain('registration_requests');
  await page.locator('#tab-settings').click();
  await expect(page.getByRole('switch', { name: /Летник/ })).toBeEnabled();
  await page.locator('#tab-schedule').click();
  await page.evaluate(() => {
    draft = [{ user_id: 'staff', day: period().start_date, shift: 'д' }];
    draftDirty = true;
    storeLocalDraft();
  });
  await page.locator('#adminPeriodSelect').selectOption('90');
  await expect.poll(() => page.evaluate(() => draftDirty)).toBe(false);
  await page.locator('#adminPeriodSelect').selectOption('91');
  await expect.poll(() => page.evaluate(() => draftDirty)).toBe(true);
  await page.reload();
  await expect(page.locator('#panel-schedule')).toBeVisible();
  await expect.poll(() => page.evaluate(() => draftDirty)).toBe(true);
  await page.locator('#branchPicker').selectOption('other-branch');
  await expect(page.locator('#tenantMessage')).toContainText('Второй филиал');
  await expect(page.locator('#dashboard')).toBeVisible();
  expect(await page.evaluate(() => draftDirty)).toBe(false);
  await page.locator('#branchPicker').selectOption('test-branch');
  await expect(page.locator('#tenantMessage')).toContainText('Первый филиал');
  await expect.poll(() => page.evaluate(() => draftDirty)).toBe(true);
});

test('a day shift fills a one-interval shortage without bypassing availability or the weekly limit', async ({ page }) => {
  await page.addInitScript(() => {
    window.fixtureSeeded = true;
    localStorage.setItem('waiter:branch:https://bobmsfmxwpaccobbtwvw.supabase.co:admin', 'test-branch');
  });
  await page.goto('/#/admin/schedule');
  await page.locator('#email').fill('codex-admin@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const generate = page.locator('#generate');
  await expect(generate).toBeVisible();
  await expect.poll(() => page.evaluate(() => !editorLoading && Boolean(period()))).toBe(true);
  await page.evaluate(() => {
    const saturday = '2026-12-12';
    const choices = [
      'morning', 'morning', 'morning', 'morning',
      'evening', 'evening', 'evening', 'evening',
      'day', 'day', 'day', 'off',
    ];
    dates = [saturday];
    profiles = choices.map((_, index) => ({ id: 'employee-' + index, name: 'Сотрудник ' + index, role: 'staff' }));
    prefs = choices.map((choice, index) => ({ user_id: profiles[index].id, day: saturday, choice }));
    assigned = Array.from({ length: 5 }, (_, index) => ({
      user_id: profiles[8].id, day: dayAdd(saturday, index - 5), shift: 'д',
    }));
    draftDirty = false;
    draftExists = false;
  });
  await generate.click();
  await expect.poll(() => page.evaluate(() => ({
    covered: coverage(draft, dates[0]),
    count: new Set(draft.map(row => row.user_id)).size,
    days: draft.filter(row => row.shift === 'д').map(row => row.user_id),
  }))).toEqual({ covered: { u: 5, v: 4 }, count: 8, days: ['employee-9'] });
});

test('branch staffing supports weekday copying, date exceptions and draft recovery', async ({ page }) => {
  await page.goto('/#/admin/settings');
  await page.locator('#email').fill('codex-admin@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const card = page.locator('#branchStaffing');
  const monday = card.getByRole('group', { name: 'Понедельник' });
  const saturday = card.getByRole('group', { name: 'Суббота' });
  await expect(monday.getByLabel('Утро · цель')).toHaveValue('4');
  await monday.getByLabel('Утро · цель').fill('6');
  await monday.getByRole('combobox').selectOption({ label: 'Суббота' });
  await monday.getByRole('button', { name: 'Копировать' }).click();
  await expect(saturday.getByLabel('Утро · цель')).toHaveValue('6');
  await page.reload();
  await expect(saturday.getByLabel('Утро · цель')).toHaveValue('6');
  await expect(card.getByRole('status')).toHaveText('Восстановлен черновик настроек.');
  await card.getByRole('button', { name: 'Добавить дату' }).click();
  const particularDay = card.getByRole('group', { name: 'Исключение' });
  await particularDay.getByLabel('Особая дата').fill('2026-12-23');
  for (const [index, value] of ['2', '5', '1', '4'].entries()) {
    await particularDay.getByRole('spinbutton').nth(index).fill(value);
  }
  await card.getByRole('button', { name: 'Сохранить потребность' }).click();
  await expect(card.getByRole('status')).toHaveText('Потребность сохранена.');
  expect(await page.evaluate(() => target('2026-12-23'))).toEqual({ u: 5, v: 4, minU: 2, minV: 1 });
  for (const width of [360, 390, 768, 1280, 1920]) {
    await page.setViewportSize({ width, height: 1080 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.STAFFING_SCREENSHOTS) {
      await card.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'staffing-' + width + '.png') });
    }
  }
});

test('a platform admin configures a new branch, publishes a night shift and opens zones', async ({ page }) => {
  test.setTimeout(120_000);
  if (process.env.WAITER_OPERATIONS_DB_CONTAINER) {
    const { connectBranchDatabase } = require('./branch-operations-db-fixture.js');
    await connectBranchDatabase(page, process.env.WAITER_OPERATIONS_DB_CONTAINER);
  }
  await page.addInitScript(() => { window.fixtureOperations = window.fixtureSeeded = true; });
  await page.goto('/#/platform');
  await page.locator('#email').fill('platform@example.test');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const management = page.locator('#managementView');
  await management.getByText('Создать организацию', { exact: true }).click();
  await management.getByLabel('Название', { exact: true }).fill('Ночной ресторан');
  await management.getByLabel('Адрес организации').fill('night-restaurant');
  await management.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(management.getByRole('heading', { name: 'Ночной ресторан' })).toBeVisible();
  await management.getByText('Добавить филиал', { exact: true }).click();
  await management.getByLabel('Название филиала').fill('Филиал у вокзала');
  await management.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect(management.getByRole('heading', { name: 'Филиал у вокзала' })).toBeVisible();
  await management.getByRole('button', { name: 'Открыть в режиме поддержки' }).click();
  await expect(page.locator('#supportBanner')).toBeVisible();
  await page.locator('#adminTab').click();
  await page.locator('#tab-settings').click();
  const card = page.locator('#branchOperations');
  const section = title => card.locator('details').filter({ has: page.locator('summary').getByText(title, { exact: true }) }).first();
  const add = async (title) => {
    const group = section(title);
    if (!await group.getAttribute('open') && !await group.getByRole('button', { name: 'Добавить', exact: true }).isVisible()) {
      await group.locator('summary').first().click();
    }
    await group.getByRole('button', { name: 'Добавить', exact: true }).click();
    return group;
  };
  const intervals = await add('Рабочие интервалы');
  await intervals.getByLabel('Название интервала').fill('Поздняя посадка');
  await intervals.getByLabel('Минимум сотрудников').fill('1');
  await intervals.getByLabel('Цель по сотрудникам').fill('1');
  const shifts = await add('Типы смен');
  await shifts.getByLabel('Название смены').fill('Ночная');
  await shifts.getByLabel('Короткое обозначение').fill('НЧ');
  await shifts.getByLabel('Начало смены').fill('22:15');
  await shifts.getByLabel('Окончание смены').fill('03:10');
  await shifts.getByLabel('Поздняя посадка').check();
  await expect(card.getByLabel('Подряд рабочих дней, максимум')).toHaveCount(0);
  await card.getByLabel('Пожелания сотрудников').selectOption('preferred');
  const spaces = await add('Пространства обслуживания');
  await spaces.getByLabel('Название пространства').fill('Антресоль');
  await spaces.getByLabel('Столы и участки через запятую').fill('Окно, Стойка');
  const database = Boolean(process.env.WAITER_OPERATIONS_DB_CONTAINER);
  if (database) {
    await card.getByText('Использовать существующую зону', { exact: true }).click();
    await card.getByRole('button', { name: 'Загрузить каталог зон филиала' }).click();
    await card.getByLabel('Пространство для У окна').selectOption({ label: 'Антресоль' });
    if (process.env.STAFFING_SCREENSHOTS) {
      await page.setViewportSize({ width: 390, height: 900 });
      await card.locator('details').filter({
        has: page.locator('summary').getByText('Использовать существующую зону', { exact: true }),
      }).screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'zone-import-390.png') });
    }
    await card.getByRole('button', { name: 'Использовать У окна' }).click();
  } else {
    const zones = await add('Зоны обслуживания');
    await zones.getByLabel('Название зоны').fill('У окна');
    await zones.getByLabel('Пространство зоны').selectOption({ label: 'Антресоль' });
    await zones.getByLabel('Участки зоны через запятую').fill('Окно');
  }
  const zones = section('Зоны обслуживания');
  await add('Зоны обслуживания');
  await zones.getByLabel('Название зоны').last().fill('У стойки');
  await zones.getByLabel('Пространство зоны').last().selectOption({ label: 'Антресоль' });
  await zones.getByLabel('Участки зоны через запятую').last().fill('Стойка');
  const schemes = await add('Схемы распределения');
  await schemes.getByLabel('Интервал схемы').first().selectOption({ label: 'Поздняя посадка' });
  await schemes.getByLabel('У окна').first().check();
  await add('Схемы распределения');
  await schemes.getByLabel('Интервал схемы').last().selectOption({ label: 'Поздняя посадка' });
  await schemes.getByLabel('У окна').last().check();
  await schemes.getByLabel('У стойки').last().check();
  await card.getByRole('button', { name: 'Сохранить конфигурацию филиала' }).click();
  await expect(card.getByRole('status')).toHaveText('Настройки филиала сохранены.');
  for (const width of [360, 390, 768, 1280, 1920]) {
    await page.setViewportSize({ width, height: 1080 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.STAFFING_SCREENSHOTS) {
      await card.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'branch-operations-' + width + '.png') });
    }
  }
  const tasks = page.locator('#configuredTasks');
  if (database) {
    await page.locator('#tab-tasks').click();
    await tasks.getByRole('button', { name: 'Шаблоны задач' }).click();
    await tasks.getByRole('button', { name: 'Создать шаблон' }).click();
    await tasks.getByLabel('Название', { exact: true }).fill('Закрытие антресоли');
    await tasks.getByLabel('Описание', { exact: true }).fill('Проверьте столы и стойку.');
    await tasks.getByLabel('Ночная', { exact: false }).check();
    await expect(tasks.getByLabel('Исполнителей', { exact: true })).toHaveCount(0);
    const requirement = tasks.getByRole('combobox', { name: 'Исполнитель', exact: true });
    await expect(requirement).toHaveValue('');
    await requirement.selectOption({ label: 'Только женщины' });
    await expect(tasks.getByLabel('Основание ограничения')).toHaveAttribute('required', '');
    await requirement.selectOption({ label: 'Любой сотрудник' });
    for (const width of [360, 390, 768, 1280, 1920]) {
      await page.setViewportSize({ width, height: 1080 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (process.env.STAFFING_SCREENSHOTS) {
        await tasks.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'task-template-' + width + '.png') });
      }
    }
    await tasks.getByRole('button', { name: 'Сохранить шаблон' }).click();
    await expect(tasks.getByRole('heading', { name: 'Закрытие антресоли' })).toBeVisible();
    await tasks.getByRole('button', { name: 'Правила распределения' }).click();
    await tasks.getByLabel('Минимум задач на сотрудника в день').fill('1');
    await tasks.getByRole('button', { name: 'Сохранить правила' }).click();
    await expect(tasks.getByRole('status')).toHaveText('Сохранено.');
    if (process.env.STAFFING_SCREENSHOTS) {
      await page.setViewportSize({ width: 390, height: 1080 });
      await tasks.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'task-rules-390.png') });
    }
  }
  await page.locator('#tab-schedule').click();
  await page.locator('#generate').click();
  await expect(page.locator('#draftGrid')).toContainText('НЧ');
  page.on('dialog', dialog => dialog.accept());
  await page.locator('#publish').click();
  await expect(page.locator('#publicationStatus')).toContainText('График опубликован');
  if (database) {
    await page.locator('#tab-tasks').click();
    await tasks.getByRole('button', { name: 'Сегодня', exact: true }).click();
    await expect(tasks.getByRole('heading', { name: 'Закрытие антресоли' })).toHaveCount(1);
    const scheduled = tasks.locator('article').filter({ has: page.getByRole('heading', { name: 'Закрытие антресоли' }) });
    await expect(scheduled.getByText('Авто', { exact: true })).toBeVisible();
    await scheduled.getByText('Изменить исполнителя', { exact: true }).click();
    await scheduled.getByRole('button', { name: 'Сохранить назначение' }).click();
    await expect(scheduled.getByText('Вручную', { exact: true })).toBeVisible();
    await scheduled.getByText('Изменить исполнителя', { exact: true }).click();
    await scheduled.getByRole('button', { name: 'Вернуть автоназначение' }).click();
    await expect(scheduled.getByText('Авто', { exact: true })).toBeVisible();
    await tasks.getByText('Разовая задача', { exact: true }).click();
    const oneOff = tasks.locator('[data-one-off]');
    await expect(oneOff.getByLabel('Исполнители')).toHaveAttribute('multiple', '');
    await oneOff.getByLabel('Название').fill('Проверить вход');
    await oneOff.getByLabel('Описание').fill('Убедитесь, что вход закрыт.');
    await oneOff.getByLabel('Исполнители').selectOption({ label: 'Сотрудник филиала' });
    if (process.env.STAFFING_SCREENSHOTS) {
      await expect(page.locator('#status')).toBeHidden();
      await oneOff.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'task-manual-390.png') });
    }
    await oneOff.getByRole('button', { name: 'Добавить задачу' }).click();
    await expect(tasks.getByRole('heading', { name: 'Проверить вход' })).toBeVisible();
    await expect(tasks.locator('article').filter({ hasText: 'Проверить вход' }).getByText('Вручную', { exact: true })).toBeVisible();
    if (process.env.STAFFING_SCREENSHOTS) {
      await page.setViewportSize({ width: 390, height: 1080 });
      await tasks.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'tasks-today-390.png') });
    }
    await tasks.getByRole('button', { name: 'История назначений' }).click();
    await expect(tasks.getByText('Проверить вход', { exact: true })).toBeVisible();
    if (process.env.STAFFING_SCREENSHOTS) {
      await tasks.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'task-history-390.png') });
      await tasks.getByRole('button', { name: 'Календарь задач' }).click();
      await expect(tasks.getByRole('heading', { name: 'Проверить вход' })).toBeVisible();
      await tasks.screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'task-calendar-390.png') });
    }
  }
  await page.locator('#tab-zones').click();
  await expect(page.locator('#zoneDayRoster')).toContainText('Поздняя посадка');
  const zoneRoster = page.locator('#zoneDayRoster');
  const zone = zoneRoster.getByRole('combobox').first();
  await expect(zone).toHaveValue(/z-|legacy_window/);
  if (database) await expect(zoneRoster.getByText('Авто', { exact: true })).toBeVisible();
  await zone.selectOption({ label: 'У стойки · Стойка' });
  await zoneRoster.getByRole('button', { name: 'Назначить' }).click();
  await expect(zone).toHaveValue(await zone.getByRole('option', { name: 'У стойки · Стойка' }).getAttribute('value'));
  await expect(zoneRoster.getByRole('button', { name: 'Назначить' })).toBeDisabled();
  if (database) {
    await expect(zoneRoster.getByText('Вручную', { exact: true })).toBeVisible();
    await zoneRoster.getByRole('button', { name: 'Вернуть автоназначение' }).click();
    await expect(zoneRoster.getByText('Авто', { exact: true })).toBeVisible();
  }
  if (process.env.STAFFING_SCREENSHOTS) {
    await expect(page.locator('#status')).toBeHidden();
    await page.locator('#zoneBrowser').screenshot({ path: path.join(process.env.STAFFING_SCREENSHOTS, 'branch-zones-calendar.png') });
  }
});

test('double click and a lost response reuse one publication request after reload', async ({ page }) => {
  await page.goto('/');
  await page.locator('#email').fill('codex-admin@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.locator('#loginForm button:not([type="button"])').click();
  await expect(page.locator('#account')).toHaveText('Тестовый администратор');
  const prepare = async (fail) => {
    await page.locator('#adminTab').click();
    await page.evaluate((fail) => {
      const day = '2037-07-01';
      periods = [{ id: 91, start_date: day, end_date: day }];
      dates = [day];
      draft = [{ user_id: 'staff', day, shift: 'у' }];
      versions = [];
      document.querySelector('#periodSelect').replaceChildren(new Option('Fixture', '91'));
      window.publicationCalls = [];
      const fixtureRpc = db.rpc.bind(db);
      db.rpc = async (name, args) => {
          if (name !== 'publish_schedule_once') return fixtureRpc(name, args);
          window.publicationCalls.push([name, args]);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return fail ? { error: Error('Simulated lost response') } : { data: 42, error: null };
      };
      loadPeriod = async () => {};
    }, fail);
  };

  page.on('dialog', (dialog) => dialog.accept());
  await prepare(true);
  await page.locator('#publish').evaluate((button) => { button.click(); button.click(); });
  await expect(page.locator('#status')).toContainText('Ответ о публикации не подтверждён');
  await expect(page.locator('#publish')).toBeEnabled();
  const calls = await page.evaluate(() => window.publicationCalls);
  expect(calls).toHaveLength(1);
  expect(calls[0][0]).toBe('publish_schedule_once');

  await page.reload();
  await expect(page.locator('#account')).toHaveText('Тестовый администратор');
  await expect(page.locator('#login')).toBeHidden();
  await prepare(false);
  await page.locator('#publish').click();
  await expect(page.locator('#publicationStatus')).toContainText('График опубликован');
  expect(await page.evaluate(() => window.publicationCalls)).toEqual(calls);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('schedule:publication:')))).toEqual([]);
});

test('restoration events reuse one Realtime subscription and logout removes it', async ({ page }) => {
  await page.goto('/');
  await page.locator('#email').fill('codex-waiter@example.com');
  await page.locator('#password').fill('offline-fixture');
  await page.locator('#loginForm button:not([type="button"])').click();
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });
  await expect.poll(() => page.evaluate(() => window.activeFixtureChannels)).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem('fixture:subscriptions'))).toBe('1');
  await page.locator('#accountMenu summary').click();
  await page.locator('#logout').click();
  await expect(page.locator('#login')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('fixture:unsubscriptions'))).toBe('1');
});

test('transitions a B4-style zone catalog through conflict, rotation and seasons', async ({ page }) => {
  const container = process.env.WAITER_OPERATIONS_DB_CONTAINER;
  test.skip(!container, 'Requires a disposable database');
  test.setTimeout(180_000);
  page.setDefaultTimeout(12_000);
  const { connectBranchDatabase } = require('./branch-operations-db-fixture.js');
  const fixture = await connectBranchDatabase(page, container, { transition: true });
  await page.addInitScript(() => { window.fixtureOperations = window.fixtureSeeded = true; });
  await page.goto('/#/platform');
  await page.locator('#email').fill('platform@example.test');
  await page.locator('#password').fill('offline-fixture');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const management = page.locator('#managementView');
  await management.getByText('Создать организацию', { exact: true }).click();
  await management.getByLabel('Название', { exact: true }).fill('Приёмка ротации');
  await management.getByLabel('Адрес организации').fill('zone-transition-acceptance');
  await management.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(management.getByRole('heading', { name: 'Приёмка ротации' })).toBeVisible();
  await management.getByText('Добавить филиал', { exact: true }).click();
  await management.getByLabel('Название филиала').fill('Синтетический филиал Б4');
  await management.getByRole('button', { name: 'Добавить', exact: true }).click();
  await management.getByRole('button', { name: 'Открыть в режиме поддержки' }).click();
  await expect(page.locator('#supportBanner')).toBeVisible();
  const legacy = await fixture.zones();
  expect(legacy).toHaveLength(3);
  const protectedRow = legacy.find(row => row.assignment_source === 'manual');
  expect(protectedRow).toBeTruthy();
  const omitted = 'Старая зона ' + protectedRow.logical_id.at(-1);

  page.on('dialog', dialog => dialog.accept());
  await page.locator('#adminTab').click();
  await page.locator('#tab-settings').click();
  const card = page.locator('#branchOperations');
  const section = name => card.locator('details').filter({
    has: page.locator('summary').getByText(name, { exact: true }),
  }).first();
  async function open(name) {
    const group = section(name);
    if (await group.getAttribute('open') === null) await group.locator('summary').first().click();
    return group;
  }
  async function add(name) {
    const group = await open(name);
    await group.getByRole('button', { name: 'Добавить', exact: true }).click();
    return group;
  }
  const save = async () => {
    await card.getByRole('button', { name: 'Сохранить конфигурацию филиала' }).click();
    await expect(card.getByRole('status')).toHaveText('Настройки филиала сохранены.');
  };
  const spaces = await add('Пространства обслуживания');
  await spaces.getByLabel('Название пространства').fill('Зал');
  await add('Пространства обслуживания');
  await spaces.getByLabel('Название пространства').last().fill('Летник');
  await spaces.getByLabel('Сезонное пространство').last().check();
  await spaces.getByLabel('Участвует в автоматическом распределении').last().uncheck();
  await card.getByText('Использовать существующую зону', { exact: true }).click();
  await card.getByRole('button', { name: 'Загрузить каталог зон филиала' }).click();
  await card.getByRole('button', { name: 'Использовать прежние интервалы и типы смен' }).click();
  const intervals = await open('Рабочие интервалы');
  await intervals.getByLabel('Минимум сотрудников').first().fill('3');
  await intervals.getByLabel('Цель по сотрудникам').first().fill('3');
  await card.getByLabel('Пожелания сотрудников').selectOption('ignore');
  const hall = ['Старая зона 1', 'Старая зона 2', 'Старая зона 3', 'Старая зона 4'];
  for (const zone of [...hall, 'Старая зона летника']) {
    await card.getByLabel('Пространство для ' + zone, { exact: true }).selectOption({
      label: zone.endsWith('летника') ? 'Летник' : 'Зал',
    });
    await card.getByRole('button', { name: 'Использовать ' + zone, exact: true }).click();
  }
  const recipes = [
    [hall[0], hall[1], 'Старая зона летника'],
    hall.filter(zone => zone !== omitted),
    hall,
  ];
  for (const recipe of recipes) {
    const schemes = await add('Схемы распределения');
    await schemes.getByLabel('Интервал схемы').last().selectOption('morning');
    for (const zone of recipe) await schemes.getByLabel(zone, { exact: true }).last().check();
  }
  await save();

  async function publish(conflict = false) {
    await page.locator('#tab-schedule').click();
    await page.locator('#generate').click();
    await expect(page.locator('#status')).toBeHidden();
    await page.locator('#publish').click();
    if (conflict) await expect(page.locator('#status')).toContainText('Конфликт зон');
    else await expect(page.locator('#status')).toContainText('График опубликован');
  }
  await publish(true);
  expect(await fixture.zones()).toEqual(legacy);
  await page.locator('#tab-settings').click();
  const schemes = await open('Схемы распределения');
  await schemes.getByLabel(omitted, { exact: true }).nth(1).check();
  await schemes.getByLabel(hall[3], { exact: true }).nth(1).uncheck();
  await save();
  await publish();
  const adopted = await fixture.zones();
  expect(adopted.map(({ version_id, ...assignment }) => assignment))
    .toEqual(legacy.map(({ version_id, ...assignment }) => assignment));

  await page.locator('#periodSelect').selectOption({ label: await page.locator('#periodSelect option')
    .filter({ hasText: 'Следующий период' }).textContent() }, { force: true });
  await publish();
  const tomorrow = await fixture.zones(1);
  expect(tomorrow).toHaveLength(3);
  for (const row of adopted) {
    const after = tomorrow.find(next => next.user_id === row.user_id);
    expect(after.logical_id).not.toEqual(row.logical_id);
  }
  await page.locator('#tab-settings').click();
  await open('Пространства обслуживания');
  await spaces.getByLabel('Участвует в автоматическом распределении').last().check();
  await save();
  await publish();
  expect((await fixture.zones(1)).some(row => row.logical_id === 'terrace_all')).toBe(true);

  await fixture.addFourthWorker();
  await page.reload();
  await page.locator('#tab-settings').click();
  await open('Пространства обслуживания');
  await spaces.getByLabel('Участвует в автоматическом распределении').last().uncheck();
  await open('Рабочие интервалы');
  await intervals.getByLabel('Цель по сотрудникам').first().fill('4');
  await save();
  await publish();
  const four = await fixture.zones(1);
  expect(four).toHaveLength(4);
  expect(four.some(row => row.logical_id === 'terrace_all')).toBe(false);

  await page.locator('#tab-zones').click();
  const zoneDay = page.locator('#zoneViewDate');
  const currentDay = await page.evaluate(() => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + 1);
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bishkek' }).format(date);
  });
  await zoneDay.fill(currentDay);
  await zoneDay.dispatchEvent('change');
  const zoneRoster = page.locator('#zoneDayRoster');
  const selects = zoneRoster.getByRole('combobox');
  await expect(selects).toHaveCount(4);
  const destination = await selects.nth(1).inputValue();
  await selects.first().selectOption(destination);
  await zoneRoster.getByRole('button', { name: 'Назначить', exact: true }).first().click();
  await expect(zoneRoster.getByText('Вручную', { exact: true })).toHaveCount(2);
  const swapped = await fixture.zones(1);
  await publish();
  expect((await fixture.zones(1)).map(({ version_id, ...row }) => row))
    .toEqual(swapped.map(({ version_id, ...row }) => row));

  const locked = swapped.find(row => row.assignment_source === 'manual');
  const oldTitle = 'Старая зона ' + locked.logical_id.at(-1);
  const oldSection = locked.logical_id.at(-1);
  const renamedTitle = 'Переименованная зона';
  await page.locator('#tab-settings').click();
  await open('Пространства обслуживания');
  await spaces.getByLabel('Столы и участки через запятую').first().fill('1, 2, 3, 4, 6');
  const definitions = await open('Зоны обслуживания');
  const definition = title => definitions.locator('fieldset').filter({
    has: page.locator('legend').getByText(title, { exact: true }),
  });
  await definition(oldTitle).getByLabel('Название зоны').fill(renamedTitle);
  await definition(oldTitle).getByLabel('Участки зоны через запятую').fill(oldSection + ', 6');
  const schemeOrder = await open('Схемы распределения');
  await schemeOrder.getByRole('button', { name: 'Выше: Старая зона 2', exact: true }).last().click();
  await save();
  await publish();
  expect((await fixture.zones(1)).map(({ version_id, ...row }) => row))
    .toEqual(swapped.map(({ version_id, ...row }) => row));

  await page.reload();
  async function defineZone(title, parts) {
    const group = await add('Зоны обслуживания');
    await group.getByLabel('Название зоны').last().fill(title);
    await group.getByLabel('Пространство зоны').last().selectOption({ label: 'Зал' });
    await group.getByLabel('Участки зоны через запятую').last().fill(parts);
  }
  await page.locator('#tab-settings').click();
  await open('Зоны обслуживания');
  await definition(renamedTitle).getByRole('button', { name: 'Убрать' }).click();
  // The three-person recipes may contain the same zone. Keep their size at three.
  await defineZone('Часть зоны 1', oldSection);
  await defineZone('Часть зоны 2', '6');
  await open('Схемы распределения');
  const formerRecipes = recipes.map(recipe => recipe.includes(oldTitle));
  formerRecipes[1] = hall.slice(0, 3).includes(oldTitle);
  for (const [i, hadZone] of formerRecipes.entries()) {
    if (hadZone) await schemes.getByLabel('Часть зоны 1', { exact: true }).nth(i).check();
  }
  await save();
  await publish(true);
  expect((await fixture.zones(1)).find(row => row.user_id === locked.user_id)?.logical_id).toBe(locked.logical_id);
  await page.reload();
  await page.locator('#tab-settings').click();
  await open('Зоны обслуживания');
  await definition('Часть зоны 1').getByRole('button', { name: 'Убрать' }).click();
  await definition('Часть зоны 2').getByRole('button', { name: 'Убрать' }).click();
  await defineZone('Объединённая зона', oldSection + ', 6');
  await save();
  await page.reload();
  await page.locator('#tab-settings').click();
  await open('Схемы распределения');
  for (const [i, hadZone] of formerRecipes.entries()) {
    if (hadZone) await schemes.getByLabel('Объединённая зона', { exact: true }).nth(i).check();
  }
  await save();
  await publish(true);
  expect((await fixture.zones(1)).find(row => row.user_id === locked.user_id)?.logical_id).toBe(locked.logical_id);
});

(() => {
const moduleLabels = { schedule: 'Графики', tasks: 'Задачи', zones: 'Зоны' };
const actionLabels = {
	create_org: 'Создание организации', create_branch: 'Создание филиала',
	update_org: 'Редактирование организации',
	set_org_active: 'Изменение доступа к организации', set_subscription: 'Изменение подписки',
	set_module: 'Настройка модуля', set_moderator: 'Изменение прав модератора',
	set_branch_admin: 'Изменение прав администратора', enter_support: 'Вход в режим поддержки',
	invite_branch_admin: 'Приглашение администратора', accept_branch_admin_invite: 'Принятие приглашения',
	issue_moderator_invite: 'Приглашение модератора', accept_moderator_invite: 'Принятие приглашения модератора',
	set_workspace_registration: 'Регистрация сотрудников',
	organization_settings: 'Настройки организации',
};

function element(tag, content, properties = {}) {
	const node = Object.assign(document.createElement(tag), properties);
	if (typeof content === 'string') node.textContent = content;
	else if (content) node.append(...content);
	return node;
}

function field(label, input) {
	return element('label', [label, input]);
}

function button(label, handler) {
	const control = element('button', label, { type: 'button', className: 'secondary' });
	control.onclick = run(async () => {
		control.disabled = true;
		try { await handler(); }
		finally { control.disabled = false; }
	});
	return control;
}

function form(label, input, submit, handler) {
	const node = element('form', [field(label, input), element('button', submit)]);
	node.onsubmit = run(async event => {
		event.preventDefault();
		const submitButton = node.querySelector('button');
		submitButton.disabled = true;
		try { await handler(input.value.trim()); }
		finally { submitButton.disabled = false; }
	});
	return node;
}

function details(title, ...children) {
	return element('details', [element('summary', title), ...children], { className: 'management-detail' });
}

function journalEntries(rows, data, full) {
	const names = new Map([...data.organizations, ...data.branches].map(item => [item.id, item.name]));
	const formatter = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
	const recent = full ? rows : rows.slice(0, 3);
	return element('ol', recent.map(row => {
		const context = [names.get(row.organization_id), names.get(row.branch_id)].filter(Boolean).join(' · ');
		const outcome = row.action === 'set_workspace_registration'
			? ({ true: 'Открыта', false: 'Закрыта' })[row.target] : '';
		const cells = [
			element('strong', actionLabels[row.action] || 'Административное действие'),
			element('time', formatter.format(new Date(row.occurred_at)), { dateTime: row.occurred_at }),
		];
		if (context || outcome) cells.push(element('span', [context, outcome].filter(Boolean).join(' · ')));
		if (full && row.actor_id) cells.push(details('Идентификатор автора', element('code', row.actor_id)));
		return element('li', cells);
	}), { className: 'management-journal' });
}

function confirmManagement(title, message, action) {
	const heading = element('h2', title, { id: 'managementConfirmTitle' });
	const cancel = element('button', 'Отмена', { className: 'secondary', value: 'cancel', autofocus: true });
	const submit = element('button', action, { className: 'ds-danger', value: 'confirm' });
	const body = element('form', [heading, element('p', message),
		element('div', [cancel, submit], { className: 'ds-dialog-actions' })], { method: 'dialog' });
	const dialog = element('dialog', [body], { className: 'ds-dialog' });
	dialog.setAttribute('aria-labelledby', heading.id);
	document.body.append(dialog);
	dialog.showModal();
	return new Promise(resolve => dialog.addEventListener('close', () => {
		const confirmed = dialog.returnValue === 'confirm';
		dialog.remove();
		resolve(confirmed);
	}, { once: true }));
}

async function manage(action, { org, branch, user, value } = {}) {
	return check(await db.rpc('manage_tenant', {
		p_action: action, p_org: org ?? null, p_branch: branch ?? null,
		p_user: user ?? null, p_value: String(value),
	}));
}



window.renderManagement = async function (panel, data, current, scope = null) {
	const platform = data.platform_admin;
	const orgs = data.organizations.filter(org => (platform || org.moderator) && (!scope || org.id === scope));
	const branchesByOrg = new Map(orgs.map(org => [org.id, []]));
	for (const branch of data.branches) {
		const directory = branchesByOrg.get(branch.organization_id);
		if (directory) {
			directory.push(branch);
		}
	}
	const update = async (destination) => {
		const next = check(await db.rpc('workspace_contexts'));
		if (!current()) return;
		tenantData = next;
		if (destination) navigatePortal(destination);
		else await window.renderManagement(panel, next, current, scope);
		notice('Изменение сохранено.');
	};
	const [, firstSection, organizationId, organizationSection, branchId, sectionName] = portalRoute().split('/');
	const base = scope ? 'moderator' : platform ? 'platform' : 'organization';
	const subsection = !branchId && (firstSection === 'org' ? organizationSection : firstSection);
	const headings = { organizations: 'Организации', branches: 'Филиалы', administrators: 'Администраторы',
		settings: 'Настройки организации', moderators: 'Модераторы', subscription: 'Подписка',
		modules: 'Доступность модулей', journal: 'Журнал административных вмешательств' };
	const title = element('h1', headings[subsection] || 'Обзор', { id: 'managementTitle' });
	const organizationPath = item => base + '/org/' + item.id;
	const branchPath = (item, branch) => organizationPath(item) + '/branches/' + branch.id;
	const routeLink = (path, label) => {
		const link = element('a', label, { href: workspaceHash(scope ? decodePortalRoute().slug : '', path) });
		link.onclick = event => {
			if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			event.preventDefault();
			if (link.hash === location.hash) return;
			navigatePortal(path);
		};
		return link;
	};
	const tile = (path, name, summary, appearance) => {
		const link = routeLink(path);
		link.className = 'management-tile';
		const heading = element('strong', name);
		if (appearance) {
			const emblem = appearance.logo
				? element('img', null, { src: appearance.logo, alt: '', referrerPolicy: 'no-referrer', width: 48, height: 48 })
				: element('span', name.trim().slice(0, 1), { className: 'ds-tile-emblem', ariaHidden: 'true' });
			const tone = element('span', appearance.active ? appearance.branch ? 'Активен' : 'Активна' : 'Доступ закрыт',
				{ className: 'ds-status' });
			tone.dataset.tone = appearance.active ? 'success' : 'danger';
			link.classList.add('is-square');
			link.append(element('span', [emblem, heading, tone], { className: 'ds-tile-face' }));
		} else link.append(heading);
		if (summary) link.append(typeof summary === 'string' ? element('span', summary) : summary);
		return link;
	};
	const org = orgs.find(item => item.id === (organizationId || scope)) ||
		(!platform && !organizationId && orgs.length === 1 ? orgs[0] : null);
	const selectedBranch = org && data.branches.find(item => item.organization_id === org.id && item.id === branchId);
	const branchSections = { hours: 'Режим работы', administrators: 'Администраторы',
		invite: 'Приглашения', registration: 'Регистрация сотрудников' };
	const orgSections = platform ? ['branches', 'settings', 'moderators', 'subscription', 'modules'] : ['branches', 'administrators', 'settings'];
	const valid = selectedBranch ? (!sectionName || Object.hasOwn(branchSections, sectionName)) :
		org ? (!subsection || orgSections.includes(subsection)) :
		(!firstSection || (platform ? ['organizations', 'journal'] : orgSections).includes(firstSection));
	if (selectedBranch) title.textContent = selectedBranch.name;
	else if (org) title.textContent = org.name;
	panel.replaceChildren(title);
	panel.oninput = event => {
		const form = event.target.closest('form[data-confirm-leave]');
		if (form) form.dataset.unsaved = '';
	};
	if (!valid || organizationId && !org || branchId && !selectedBranch) {
		panel.append(element('p', 'Раздел недоступен.'), tile(base, 'Организации', 'Перейти к списку'));
		return;
	}

	const branches = org ? branchesByOrg.get(org.id) : [];
	const nav = (path, sections, names, selected, label) => {
		const links = element('nav', sections.map(key => {
			const link = routeLink(path + '/' + key, names[key]);
			if (key === selected) link.setAttribute('aria-current', 'page');
			return link;
		}), { className: 'management-tabs' });
		links.setAttribute('aria-label', label);
		return links;
	};
	function metrics(items) {
		return element('dl', items.map(([label, value]) => element('div', [
			element('dt', label), element('dd', String(value)),
		])), { className: 'management-metrics' });
	}
	async function showOverview(host, organizationId, render, status = host) {
		const request = db.rpc('management_overview', { p_org: organizationId });
		const result = await Promise.resolve(request).catch(() => null);
		if (!current() || !host.isConnected) return;
		if (result?.error || !result?.data) {
			status.textContent = 'Не удалось загрузить показатели.';
			status.append(' ', button('Повторить', async () => {
				status.textContent = 'Загружаем показатели…';
				await showOverview(host, organizationId, render, status);
			}));
			return;
		}
		render(result.data);
	}
	function statsHost() {
		return element('div', [element('p', 'Загружаем показатели…', { role: 'status' })]);
	}
	async function loadJournal(host, full) {
		host.replaceChildren(element('p', 'Загружаем записи…', { role: 'status' }));
		const result = await Promise.resolve(db.rpc('audit_platform_settings_read')).catch(() => null);
		if (!current() || !host.isConnected) return;
		if (!result || result.error) {
			host.replaceChildren(element('p', 'Не удалось загрузить журнал.', { role: 'status' }),
				button('Повторить загрузку журнала', () => loadJournal(host, full)));
			return;
		}
		host.replaceChildren(result.data?.length ? journalEntries(result.data, data, full) :
			element('p', 'Записей пока нет.', { role: 'status' }));
	}
	if (firstSection === 'journal') {
		const journal = element('div');
		panel.append(journal);
		await loadJournal(journal, true);
		return;
	}
	if (platform && !firstSection && !org) {
		const summary = statsHost();
		summary.className = 'management-platform-overview';
		const journal = element('div');
		panel.append(summary, element('section', [
			element('div', [element('h2', 'Последние административные действия'),
				routeLink(base + '/journal', 'Весь журнал')], { className: 'management-recent-heading' }),
			journal,
		], { className: 'management-recent' }));
		await Promise.all([
			showOverview(summary, null, ({ platform: stats }) => {
				if (!stats) {
					summary.replaceChildren(element('p', 'Показателей пока нет.', { role: 'status' }));
					return;
				}
				const totals = metrics([
					['Организации', stats.organization_count], ['Филиалы', stats.branch_count],
					['Зарегистрированные аккаунты', stats.registered_account_count], ['Активные сотрудники', stats.active_employee_count],
				]);
				const activity = element('p', 'Активные: ' + stats.active_organization_count +
					' · Неактивные: ' + (stats.organization_count - stats.active_organization_count),
				{ className: 'management-activity' });
				totals.firstElementChild.append(activity);
				if (stats.organization_count > 0) {
					const active = element('span');
					active.style.inlineSize = 100 * stats.active_organization_count / stats.organization_count + '%';
					totals.firstElementChild.append(element('div', [active], {
						className: 'management-activity-bar', ariaHidden: 'true',
					}));
				}
				summary.replaceChildren(totals);
			}, summary.firstElementChild),
			loadJournal(journal, false),
		]);
		return;
	}
	if (activeBranch && !platform && !subsection) panel.append(button('К рабочему филиалу', () => navigatePortal('home')));
	if (platform && !org) {
		const name = element('input', null, { required: true, maxLength: 120 });
		const slug = element('input', null, { pattern: '[a-z][a-z0-9\\-]{0,61}[a-z0-9]', maxLength: 63 });
		const logo = element('input', null, { type: 'url', maxLength: 1024 });
		const create = element('form', [field('Название', name), field('Адрес для ссылок (необязательно)', slug),
			field('Ссылка на логотип (необязательно)', logo), element('button', 'Создать')]);
		create.dataset.confirmLeave = '';
		create.onsubmit = run(async event => {
			event.preventDefault();
			const hostSlug = slug.value.trim() || 'org-' + crypto.randomUUID().slice(0, 12);
			const created = check(await db.rpc('create_workspace', {
				workspace_name: name.value.trim(), workspace_slug: hostSlug, workspace_logo: logo.value.trim(),
			}));
			delete create.dataset.unsaved;
			await update(organizationPath({ id: created }));
		});
		panel.append(details('Создать организацию', create));
	}
	if (!org) {
		if (!platform && subsection && orgs.length > 1) panel.append(element('p', 'Выберите организацию.'));
		if (!orgs.length) {
			panel.append(element('p', 'Нет доступных организаций.'));
			return;
		}
		const summaries = new Map();
		const directory = element('div', orgs.map(item => {
			const summary = platform ? element('span', '', { className: 'management-summary' }) :
				'Филиалов: ' + branchesByOrg.get(item.id).length;
			if (platform) summaries.set(item.id, summary);
			return tile(organizationPath(item) + (!platform && subsection ? '/' + subsection : ''),
				item.name, summary, { active: item.active, logo: item.logo_url });
		}), { className: 'management-tiles management-directory' });
		panel.append(directory);
		if (platform) {
			const status = element('p', 'Загружаем показатели…', { role: 'status' });
			panel.append(status);
			await showOverview(directory, null, stats => {
				for (const [id, summary] of summaries) {
					const counts = stats.organizations?.[id];
					summary.textContent = counts ? `Филиалов: ${counts.branch_count} · Сотрудников: ${counts.employee_count}` : 'Показателей пока нет';
				}
				status.remove();
			}, status);
		}
		return;
	}
	const breadcrumbs = $('#portalBreadcrumbs');
	breadcrumbs.querySelector('.management-trail')?.remove();
	const trail = [routeLink(platform ? base + '/organizations' : base, platform ? 'Организации' : 'Обзор')];
	if (selectedBranch || subsection) trail.push(routeLink(organizationPath(org), org.name));
	if (selectedBranch) trail.push(routeLink(organizationPath(org) + '/branches', 'Филиалы'));
	if (selectedBranch && sectionName) trail.push(routeLink(branchPath(org, selectedBranch), selectedBranch.name));
	trail.push(element('span', selectedBranch && sectionName ? branchSections[sectionName === 'invite' ? 'administrators' : sectionName] :
		subsection ? headings[subsection] : title.textContent, { ariaCurrent: 'page' }));
	if (firstSection === 'org') breadcrumbs.append(element('span', trail.flatMap((item, index) =>
		index ? [element('span', '/', { ariaHidden: 'true' }), item] : [item]), { className: 'management-trail' }));
	const orgTab = subsection === 'modules' ? 'subscription' : subsection || 'branches';
	const orgStats = !selectedBranch && orgTab === 'branches' ? statsHost() : null;
	if (!selectedBranch) {
		const status = (label, active) => {
			const node = element('span', label, { className: 'ds-status' });
			node.dataset.tone = active ? 'success' : 'danger';
			return node;
		};
		panel.append(element('div', [
			status(org.active ? 'Организация активна' : 'Организация заблокирована', org.active),
			status(org.subscription_enabled ? 'Доступ по подписке открыт' : 'Доступ по подписке закрыт', org.subscription_enabled),
		], { className: 'management-statuses' }));
		if (orgStats) panel.append(orgStats);
		const sections = platform ? ['branches', 'settings', 'moderators', 'subscription'] : orgSections;
		panel.append(nav(organizationPath(org), sections, {
			...headings, subscription: 'Подписка и модули',
		}, orgTab, 'Разделы организации'));
	}
	if (!selectedBranch && (orgTab === 'branches' || !platform)) {
		const suffix = subsection === 'administrators' ? '/administrators' : subsection === 'settings' ? '/hours' : '';
		const heading = { branches: 'Филиалы', administrators: 'Администраторы филиалов', settings: 'Режим работы филиалов' };
		const toolbar = element('div', [element('h2', heading[orgTab])], { className: 'management-toolbar' });
		if (orgTab === 'branches') {
			toolbar.append(details('Добавить филиал',
				form('Название филиала', element('input', null, { required: true, maxLength: 120 }), 'Добавить', async value => {
					await manage('create_branch', { org: org.id, value });
					await update();
				})));
		}
		if (orgTab === 'branches' && org.slug && org.moderator && !scope) {
			toolbar.append(element('a', 'Открыть пространство организации', { href: workspaceHash(org.slug, 'moderator') }));
		}
		panel.append(toolbar);
		const summaries = new Map();
		const directory = element('div', branches.map(branch => {
			const summary = orgStats && !platform ? element('span', '', { className: 'management-summary' }) : null;
			if (summary) summaries.set(branch.id, summary);
			return tile(branchPath(org, branch) + suffix, branch.name, summary, { active: branch.active, branch: true });
		}), { className: 'branch-cards management-directory' });
		panel.append(branches.length ? directory : element('p', 'Филиалов пока нет.'));
		if (orgStats) {
			await showOverview(orgStats, org.id, stats => {
				const counts = stats.organizations?.[org.id];
				orgStats.replaceChildren(counts ? metrics([
					['Филиалы', counts.branch_count], ['Сотрудники организации', counts.employee_count],
				]) : element('p', 'Показателей пока нет.', { role: 'status' }));
				for (const [id, summary] of summaries) {
					const count = stats.branches?.[id];
					summary.textContent = count == null ? 'Показателей пока нет' : 'Активных сотрудников: ' + count;
				}
			}, orgStats.firstElementChild);
		}
		return;
	}

	function members(branch) {
		const section = element('div');
		const people = element('ul', null, { className: 'management-list' });
		const search = element('input', null, { type: 'search', minLength: 2, maxLength: 120, required: true });
		const status = element('p', '', { role: 'status' });
		const action = branch ? 'set_branch_admin' : 'set_moderator';
		let query = 0;
		const load = async (phrase = '') => {
			const request = ++query;
			const result = await db.rpc('management_members', {
				org: org.id, requested_branch: branch?.id ?? null, phrase,
			});
			if (!current() || !section.isConnected || request !== query) return;
			if (result.error) {
				status.textContent = result.error.message || 'Не удалось загрузить назначения.';
				return;
			}
			const rows = result.data;
			people.replaceChildren(...rows.map(person => element('li', [
				element('span', [element('strong', person.name), ...(person.email ? [element('small', person.email)] : [])]),
				!platform && person.id === tenantUser ? element('span', 'Ваш аккаунт') :
				button(person.assigned ? 'Отозвать права' : 'Назначить', async () => {
					if (person.assigned && !await confirmManagement('Отозвать полномочия?',
						'У сотрудника «' + person.name + '» будут отозваны полномочия в этом разделе.', 'Отозвать права')) return;
					await manage(action, { org: org.id, branch: branch?.id, user: person.id, value: !person.assigned });
					await load(phrase);
				}),
			], { className: 'ds-list-row' })));
			status.textContent = rows.length ? '' : phrase ? 'Пользователи не найдены.' : 'Назначений пока нет.';
		};
		section.append(form('Поиск по имени', search, 'Найти', load), status, people);
		status.textContent = 'Загружаем назначения…';
		queueMicrotask(run(() => load()));
		return section;
	}

	if (platform && !selectedBranch) {
		if (subsection === 'settings') {
			panel.append(element('h2', 'Настройки организации'));
			const name = element('input', null, { required: true, maxLength: 120, value: org.name });
			const logo = element('input', null, { type: 'url', maxLength: 1024, value: org.logo_url || '' });
			const address = element('input', null, { readOnly: true, value: org.slug || '' });
			const save = element('button', 'Сохранить изменения');
			const edit = element('form', [field('Название', name), field('Адрес для ссылок', address),
				field('Ссылка на логотип', logo), save], { className: 'management-edit' });
			edit.dataset.confirmLeave = '';
			edit.onsubmit = run(async event => {
				event.preventDefault();
				save.disabled = true;
				try {
					check(await db.rpc('update_workspace', { p_org: org.id, workspace_name: name.value.trim(), workspace_logo: logo.value.trim() }));
					delete edit.dataset.unsaved;
					await update();
				} finally { save.disabled = false; }
			});
			panel.append(edit, button(org.active ? 'Заблокировать организацию' : 'Разблокировать организацию', async () => {
				if (org.active && !await confirmManagement('Заблокировать организацию?',
					'Участники организации «' + org.name + '» потеряют доступ.', 'Заблокировать')) return;
				await manage('set_org_active', { org: org.id, value: !org.active });
				await update();
			}));
			return;
		}
		if (orgTab === 'subscription') {
			panel.append(element('h2', 'Подписка'),
				button(org.subscription_enabled ? 'Закрыть доступ по подписке' : 'Открыть доступ по подписке', async () => {
					if (org.subscription_enabled && !await confirmManagement('Закрыть доступ по подписке?',
						'Изменение применяется к организации «' + org.name + '».', 'Закрыть доступ')) return;
					await manage('set_subscription', { org: org.id, value: !org.subscription_enabled });
					await update();
				}), element('h2', 'Доступность модулей'));
			const rows = check(await db.rpc('management_modules', { org: org.id }));
			if (!current()) return;
			panel.append(rows.length ? element('ul', rows.map(row => element('li', [
				element('span', moduleLabels[row.module] || row.module),
				button(row.enabled ? 'Отключить' : 'Включить', async () => {
					await manage('set_module', { org: org.id, value: row.module + '=' + !row.enabled });
					await update();
				}),
			], { className: 'ds-list-row' })), { className: 'management-list' }) :
				element('p', 'Настраиваемых модулей нет.'));
			return;
		}
		panel.append(element('h2', 'Модераторы'));
		const moderatorLink = element('input', null, { readOnly: true, hidden: true, ariaLabel: 'Ссылка для модератора' });
		panel.append(members(), details('Пригласить модератора',
			form('Email приглашённого', element('input', null, { type: 'email', required: true }), 'Создать ссылку', async address => {
				const token = check(await db.rpc('issue_moderator_invite', { org: org.id, address }));
				const url = new URL(location.pathname, location.origin);
				url.hash = '/moderator-invite/' + token;
				moderatorLink.value = url.href;
				moderatorLink.hidden = false;
				moderatorLink.select();
			}), moderatorLink));
		return;
	}

	const branch = selectedBranch;
	const branchTab = sectionName === 'invite' ? 'administrators' : sectionName || 'hours';
	const branchStatus = element('span', branch.active ? 'Филиал активен' : 'Филиал неактивен', { className: 'ds-status' });
	branchStatus.dataset.tone = branch.active ? 'success' : 'danger';
	const branchActions = [branchStatus];
	if (platform) branchActions.push(button('Открыть в режиме поддержки', () => switchBranch(tenantUser, branch.id)));
	panel.append(element('div', branchActions, { className: 'management-statuses' }),
		nav(branchPath(org, branch), ['hours', 'administrators', 'registration'], branchSections, branchTab, 'Настройки филиала'),
		element('h2', branchSections[branchTab]));
	if (branchTab === 'administrators') {
		if (branch.active) {
			const link = element('input', null, { readOnly: true, hidden: true, ariaLabel: 'Ссылка для приглашённого администратора' });
			const invite = details('Пригласить администратора',
				form('Email приглашённого', element('input', null, { type: 'email', required: true }), 'Создать ссылку', async address => {
					const token = check(await db.rpc('issue_branch_admin_invite', { bid: branch.id, address }));
					const url = new URL(location.pathname, location.origin);
					url.hash = '/invite/' + token;
					link.value = url.href;
					link.hidden = false;
					link.select();
				}), link);
			invite.open = sectionName === 'invite';
			panel.append(invite);
		} else if (sectionName === 'invite') {
			panel.append(element('p', 'Пригласить администратора можно в активный филиал.'));
		}
		panel.append(members(branch));
		return;
	}
	if (branchTab === 'registration') {
		const accessIssue = !branch.active ? 'филиал неактивен' : !org.active ? 'организация заблокирована' :
			!org.subscription_enabled ? 'закрыт доступ по подписке' : !org.slug ? 'у организации отсутствует адрес регистрации' : '';
		const state = element('strong', '', { className: 'ds-status' });
		const control = element('input', null, { type: 'checkbox', role: 'switch', disabled: !branch.active });
		const feedback = element('p', '', { role: 'status' });
		function showRegistration() {
			control.checked = branch.registration_open === true;
			const open = !accessIssue && control.checked;
			state.textContent = accessIssue ? 'Регистрация недоступна · ' + accessIssue :
				open ? 'Регистрация открыта' : 'Регистрация закрыта';
			state.dataset.tone = open ? 'success' : 'neutral';
		}
		showRegistration();
		control.onchange = async () => {
			const enabled = control.checked;
			control.checked = branch.registration_open === true;
			control.disabled = true;
			feedback.textContent = 'Сохраняем состояние регистрации…';
			try {
				check(await db.rpc('set_workspace_registration', { bid: branch.id, enabled }));
				branch.registration_open = enabled;
				const currentBranch = tenantData?.branches.find(item => item.id === branch.id);
				if (currentBranch) currentBranch.registration_open = enabled;
				if (!current() || !control.isConnected) return;
				showRegistration();
				feedback.textContent = 'Настройка сохранена.';
			} catch {
				if (current() && control.isConnected) feedback.textContent = 'Не удалось сохранить. Попробуйте ещё раз.';
			} finally {
				control.disabled = false;
			}
		};
		panel.append(element('section', [
			state,
			field('Разрешить подачу заявок в этот филиал', control),
			element('p', 'При открытой регистрации новые сотрудники могут выбрать этот филиал и подать заявку. При закрытии филиал исчезает из списка. Доступ действующих сотрудников сохраняется.'),
			...(org.slug && branch.active ? [
				button('Скопировать ссылку регистрации организации', () => copyRegistrationLink(org.slug)),
			] : []),
			feedback,
		], { className: 'management-registration' }));
		return;
	}
	const venue = element('section', [element('p', 'Загружаем часы работы…', { role: 'status' })]);
	panel.append(venue);
	const result = await db.rpc('venue_schedule_settings', { p_branch: branch.id });
	if (!current() || !venue.isConnected) return;
	if (result.error) {
		venue.firstElementChild.textContent = 'Не удалось загрузить часы работы. Откройте раздел повторно.';
		return;
	}
	const settings = result.data ?? {};
	const opening = element('input', null, { type: 'time', required: true, value: settings.opening ?? '' });
	const closing = element('input', null, { type: 'time', required: true, value: settings.closing ?? '' });
	const cutoff = element('input', null, { type: 'time', required: true, value: settings.cutoff ?? '' });
	const timezone = element('input', null, { required: true, value: settings.timezone ?? 'Asia/Bishkek' });
	const choices = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((day, index) => [
		day, element('input', null, { type: 'checkbox', role: 'switch', checked: (settings.peak_weekdays ?? [6, 7]).includes(index + 1) }),
	]);
	const peak = element('fieldset', [element('legend', 'Дни повышенной нагрузки'),
		...choices.map(([day, input]) => field(day, input))], { className: 'weekday-switches' });
	const save = element('button', 'Сохранить часы и дни');
	const message = element('p', '', { role: 'status' });
	const editor = element('form', [field('Открытие', opening), field('Закрытие', closing),
		field('Задачи доступны до', cutoff), field('Часовой пояс', timezone), peak, save, message], { className: 'venue-hours-form' });
	editor.dataset.confirmLeave = '';
	editor.onsubmit = run(async event => {
		event.preventDefault();
		save.disabled = true;
		try {
			settings.revision = check(await db.rpc('save_venue_schedule_settings', {
				p_branch: branch.id, p_expected: settings.revision ?? null,
				p_value: { opening: opening.value, closing: closing.value, cutoff: cutoff.value,
					timezone: timezone.value, peak_weekdays: choices.flatMap(([, input], index) => input.checked ? [index+1] : []) },
			}));
			delete editor.dataset.unsaved;
			message.textContent = 'Настройки сохранены для новых графиков.';
		} finally { save.disabled = false; }
	});
	venue.replaceChildren(editor);
};
})();

(() => {
const moduleLabels = { schedule: 'Графики', tasks: 'Задачи', zones: 'Зоны' };
const actionLabels = {
	create_org: 'Создание организации', create_branch: 'Создание филиала',
	set_org_active: 'Изменение доступа к организации', set_subscription: 'Изменение подписки',
	set_module: 'Настройка модуля', set_moderator: 'Изменение прав модератора',
	set_branch_admin: 'Изменение прав администратора', enter_support: 'Вход в режим поддержки',
	invite_branch_admin: 'Приглашение администратора', accept_branch_admin_invite: 'Принятие приглашения',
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

async function manage(action, { org, branch, user, value } = {}) {
	return check(await db.rpc('manage_tenant', {
		p_action: action, p_org: org ?? null, p_branch: branch ?? null,
		p_user: user ?? null, p_value: String(value),
	}));
}



window.renderManagement = async function (panel, data, current, scope = null) {
	const platform = data.platform_admin;
	const orgs = data.organizations.filter(org => (platform || org.moderator) && (!scope || org.id === scope));
	const update = async () => {
		const next = check(await db.rpc('workspace_contexts'));
		if (!current()) return;
		tenantData = next;
		await window.renderManagement(panel, next, current, scope);
		notice('Изменение сохранено.');
	};
	const title = element('h1', platform ? 'Панель платформы' : 'Панель организации', { id: 'managementTitle' });
	const [, , organizationId, , branchId, sectionName] = portalRoute().split('/');
	const base = scope ? 'moderator' : platform ? 'platform' : 'organization';
	const organizationPath = item => base + '/org/' + item.id;
	const branchPath = (item, branch) => organizationPath(item) + '/branches/' + branch.id;
	const tile = (path, name, summary, logo) => {
		const link = element('a', [
			element('strong', name), ...(summary ? [element('span', summary)] : []),
		], { className: 'management-tile', href: workspaceHash(scope ? decodePortalRoute().slug : '', path) });
		if (logo) link.prepend(element('img', null, { src: logo, alt: '', referrerPolicy: 'no-referrer', width: 40, height: 40 }));
		link.onclick = event => {
			if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			event.preventDefault();
			navigatePortal(path);
		};
		return link;
	};
	const org = orgs.find(item => item.id === (organizationId || scope));
	const selectedBranch = org && data.branches.find(item => item.organization_id === org.id && item.id === branchId);
	panel.replaceChildren(title);
	panel.oninput = event => {
		const form = event.target.closest('form[data-confirm-leave]');
		if (form) form.dataset.unsaved = '';
	};
	if (organizationId && !org || branchId && !selectedBranch) {
		panel.append(element('p', 'Раздел недоступен.'), tile(base, 'Организации', 'Перейти к списку'));
		return;
	}

	if (activeBranch && !platform) panel.append(button('К рабочему филиалу', () => navigatePortal('home')));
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
			await update();
			if (current()) navigatePortal(organizationPath({ id: created }));
		});
		panel.append(details('Создать организацию', create));
	}
	if (!org) {
		panel.append(orgs.length ? element('div', orgs.map(item => tile(organizationPath(item), item.name,
			(data.branches.filter(branch => branch.organization_id === item.id).length) + ' · филиалы · ' +
			(item.active ? 'Активна' : 'Заблокирована'), item.logo_url)), { className: 'management-tiles' }) :
			element('p', 'Нет доступных организаций.'));
		return;
	}
	const card = element('article', [
		element('h2', org.name),
		element('p', org.active ? 'Организация активна' : 'Организация заблокирована'),
		element('p', org.subscription_enabled ? 'Доступ по подписке открыт' : 'Доступ по подписке закрыт'),
	], { className: 'management-card' });
	panel.append(card);
	card.hidden = !!selectedBranch;
	if (!selectedBranch && org.slug) {
		card.append(button('Скопировать ссылку регистрации', () => copyRegistrationLink(org.slug)));
		if (org.moderator && !scope) card.append(button('Открыть пространство организации', () => {
			location.hash = workspaceHash(org.slug, 'moderator');
		}));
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
			const rows = check(await db.rpc('management_members', {
				org: org.id, requested_branch: branch?.id ?? null, phrase,
			}));
			if (!current() || !section.isConnected || request !== query) return;
			people.replaceChildren(...rows.map(person => element('li', [
				element('span', [person.name, person.email ? ' · ' + person.email : ''].join('')),
				!platform && person.id === tenantUser ? element('span', 'Ваш аккаунт') :
				button(person.assigned ? 'Отозвать права' : 'Назначить', async () => {
					if (person.assigned && !confirm('Отозвать полномочия у ' + person.name + '?')) return;
					await manage(action, { org: org.id, branch: branch?.id, user: person.id, value: !person.assigned });
					await load(phrase);
				}),
			])));
			status.textContent = rows.length ? '' : phrase ? 'Пользователи не найдены.' : 'Назначений пока нет.';
		};
		section.append(form('Поиск по имени', search, 'Найти', load), status, people);
		const disclosure = details(branch ? 'Администраторы филиала' : 'Модераторы организации', section);
		disclosure.addEventListener('toggle', run(async () => {
			if (disclosure.open) await load(search.value.trim());
		}));
		return disclosure;
	}

	if (platform && !selectedBranch) {
		const moderatorLink = element('input', null, { readOnly: true, hidden: true, ariaLabel: 'Ссылка для модератора' });
		card.append(details('Пригласить модератора',
			form('Email приглашённого', element('input', null, { type: 'email', required: true }), 'Создать ссылку', async address => {
				const token = check(await db.rpc('issue_moderator_invite', { org: org.id, address }));
				const url = new URL(location.pathname, location.origin);
				url.hash = '/moderator-invite/' + token;
				moderatorLink.value = url.href;
				moderatorLink.hidden = false;
				moderatorLink.select();
			}), moderatorLink));
		const toggleOrg = button(org.active ? 'Заблокировать организацию' : 'Разблокировать организацию', async () => {
			if (org.active && !confirm('Заблокировать доступ к организации «' + org.name + '»?')) return;
			await manage('set_org_active', { org: org.id, value: !org.active });
			await update();
		});
		const toggleSubscription = button(org.subscription_enabled ? 'Закрыть доступ по подписке' : 'Открыть доступ по подписке', async () => {
			if (org.subscription_enabled && !confirm('Закрыть доступ по подписке для «' + org.name + '»?')) return;
			await manage('set_subscription', { org: org.id, value: !org.subscription_enabled });
			await update();
		});
		const modules = details('Доступность модулей');
		modules.addEventListener('toggle', run(async () => {
			if (!modules.open) return;
			const rows = check(await db.rpc('management_modules', { org: org.id }));
			if (!current() || !modules.isConnected || !modules.open) return;
			modules.replaceChildren(modules.firstElementChild, ...rows.map(row => button(
				moduleLabels[row.module] + ' · ' + (row.enabled ? 'отключить' : 'включить'),
				async () => {
					await manage('set_module', { org: org.id, value: row.module + '=' + !row.enabled });
					await update();
				},
			)));
		}));
		card.append(element('div', [toggleOrg, toggleSubscription], { className: 'row' }), members(), modules);
	}

	card.append(element('h2', 'Филиалы'), details('Добавить филиал',
		form('Название филиала', element('input', null, { required: true, maxLength: 120 }), 'Добавить', async value => {
			await manage('create_branch', { org: org.id, value });
			await update();
		})));
	const branches = data.branches.filter(branch => branch.organization_id === org.id);
	const cards = element('div', null, { className: 'branch-cards' });
	if (!selectedBranch) {
		cards.append(...branches.map(branch => tile(branchPath(org, branch), branch.name, branch.active ? 'Активен' : 'Доступ закрыт')));
	}
	for (const branch of selectedBranch ? [selectedBranch] : []) {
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
		const administrators = members(branch);
		const branchCard = element('article', [
			tile(organizationPath(org), org.name, 'К списку филиалов'),
			element('h2', branch.name), element('p', branch.active ? 'Активен' : 'Доступ закрыт'),
			administrators,
		], { className: 'management-card' });
		if (branch.active) branchCard.append(invite, element('p', 'При закрытой регистрации новые сотрудники не смогут подать заявку в этот филиал. Действующие сотрудники сохраняют доступ.'), button(
			branch.registration_open ? 'Закрыть регистрацию сотрудников' : 'Открыть регистрацию сотрудников', async () => {
				check(await db.rpc('set_workspace_registration', { bid: branch.id, enabled: !branch.registration_open }));
				await update();
			},
		));
		if (platform) branchCard.append(button('Открыть в режиме поддержки', () => switchBranch(tenantUser, branch.id)));
		const venue = details('Часы работы и дни повышенной нагрузки');
		venue.ontoggle = run(async () => {
			if (!venue.open || venue.querySelector('form')) return;
			const settings = check(await db.rpc('venue_schedule_settings', { p_branch: branch.id })) ?? {};
			if (!current() || !venue.isConnected || !venue.open) return;
			const opening = element('input', null, { type: 'time', required: true, value: settings.opening ?? '' });
			const closing = element('input', null, { type: 'time', required: true, value: settings.closing ?? '' });
			const cutoff = element('input', null, { type: 'time', required: true, value: settings.cutoff ?? '' });
			const timezone = element('input', null, { required: true, value: settings.timezone ?? 'Asia/Bishkek' });
			const choices = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((day, index) => [
				day, element('input', null, { type: 'checkbox', checked: (settings.peak_weekdays ?? [6, 7]).includes(index+1) }),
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
			venue.append(editor);
		});
		branchCard.append(venue);
		const sections = [
			['hours', 'Часы работы', venue],
			['administrators', 'Администраторы', administrators],
			...(branch.active ? [['invite', 'Приглашения', invite]] : []),
		];
		const branchNavigation = element('nav', sections.map(([path, label]) =>
			tile(branchPath(org, branch) + '/' + path, label, '')), { className: 'management-tiles' });
		branchNavigation.setAttribute('aria-label', 'Разделы филиала');
		branchCard.insertBefore(branchNavigation, administrators);
		for (const [path, , details] of sections) {
			details.hidden = Boolean(sectionName && sectionName !== path);
			if (sectionName === path) details.open = true;
		}
		cards.append(branchCard);
	}
	(selectedBranch ? panel : card).append(branches.length ? cards : element('p', 'Филиалов пока нет.'));
	if (platform && !selectedBranch) {
		const journal = details('Журнал административных вмешательств');
		journal.addEventListener('toggle', run(async () => {
			if (!journal.open) return;
			const rows = check(await db.rpc('audit_platform_settings_read'));
			if (!current() || !journal.isConnected || !journal.open) return;
			const names = new Map([...data.organizations, ...data.branches].map(item => [item.id, item.name]));
			journal.replaceChildren(journal.firstElementChild, element('ol', rows.map(row => element('li',
				[new Date(row.occurred_at).toLocaleString('ru-RU'), actionLabels[row.action] || row.action,
					names.get(row.organization_id), names.get(row.branch_id), 'Автор ' + row.actor_id]
					.filter(Boolean).join(' · ')))));
		}));
		panel.append(journal);
	}
};
})();

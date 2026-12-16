let notificationRequest = 0;
let notificationCursor = null;
let notificationCountTimer;

function resetNotifications() {
	notificationRequest++;
	clearTimeout(notificationCountTimer);
	$('#notificationCenter').open = false;
	$('#notificationCount').hidden = true;
	$('#notificationItems').replaceChildren();
	notificationCursor = null;
}

function renderNotificationCount(count) {
	$('#notificationCount').textContent = count;
	$('#notificationCount').hidden = !count;
	$('#notificationCenter summary').setAttribute('aria-label', count ? 'Уведомления. Непрочитанных ' + count : 'Уведомления');
}

function queueNotificationRefresh() {
	clearTimeout(notificationCountTimer);
	if (!tenantUser || !navigator.onLine || document.hidden) return;
	notificationCountTimer = setTimeout(() => void loadNotifications().catch(() => {
		if ($('#notificationCenter').open) $('#notificationStatus').textContent = 'Не удалось загрузить уведомления.';
	}), 200);
}

async function openNotification(item, button) {
	button.disabled = true;
	try {
		const epoch = sessionEpoch;
		const context = check(await db.rpc('workspace_contexts'));
		if (epoch !== sessionEpoch || !context.active_session) return;
		check(await db.rpc('read_portal_notifications', { notification_id: item.id }));
		if (epoch !== sessionEpoch) return;
		const branch = context.branches.find(row => row.id === item.branch_id && row.role && row.active);
		const org = context.organizations.find(row => row.id === item.organization_id);
		if (item.destination === 'platform' && context.platform_admin) navigatePortal('platform');
		if (item.destination === 'applications') {
			$('#notificationCenter').open = false;
			navigatePortal('applications');
		}
		if (item.destination === 'moderator' && org?.moderator && org.slug) {
			location.hash = workspaceHash(org.slug, 'moderator');
		}
		const scheduleLink = /^(home\/preferences\/\d+|home\/schedule\/personal\/period\/\d+|admin\/schedule\/periods\/create\/[\da-f-]{36})$/.test(item.destination);
		if (branch && (scheduleLink || branch.role === 'branch_admin' && /^admin\/schedule\/(?:draft\/\d+|time-off)$/.test(item.destination) || item.destination === 'home' ||
			item.destination === 'admin/employees' && branch.role === 'branch_admin')) {
			$('#notificationCenter').open = false;
			if (branch.id === activeBranch) navigatePortal(item.destination);
			else switchBranch(tenantUser, branch.id, item.destination);
		}
		queueNotificationRefresh();
	} finally {
		button.disabled = false;
	}
}

function notificationRow(item) {
	const row = document.createElement('li');
	row.className = 'ds-notification-row';
	row.dataset.unread = String(!item.read_at);
	const button = document.createElement('button');
	button.className = 'secondary';
	button.textContent = item.title;
	button.onclick = run(() => openNotification(item, button));
	const body = document.createElement('p');
	body.textContent = item.body;
	const time = document.createElement('time');
	time.dateTime = item.created_at;
	time.textContent = new Date(item.created_at).toLocaleString('ru', { timeZone: 'Asia/Bishkek' });
	const status = document.createElement('span');
	status.textContent = item.read_at ? ' · Прочитано' : ' · Новое';
	const content = document.createElement('div');
	content.append(button, body, time, status);
	row.append(content);
	return row;
}

async function loadNotifications(append = false) {
	if (!tenantUser) return;
	const open = $('#notificationCenter').open;
	const request = ++notificationRequest;
	const result = check(await db.rpc('portal_notification_inbox', {
		include_history: open, before_id: append ? notificationCursor : null,
	}));
	if (request !== notificationRequest) return;
	renderNotificationCount(result.unread);
	if (!open || !$('#notificationCenter').open) return;
	const rows = result.items.slice(0, 20);
	const list = $('#notificationItems');
	if (!append) list.replaceChildren();
	list.append(...rows.map(notificationRow));
	notificationCursor = rows.at(-1)?.id ?? null;
	$('#notificationStatus').textContent = list.children.length ? '' : 'Уведомлений пока нет.';
	$('#moreNotifications').hidden = result.items.length <= 20;
	$('#readNotifications').disabled = !result.unread;
}

function bindNotifications() {
	$('#notificationCenter').addEventListener('toggle', queueNotificationRefresh);
	$('#moreNotifications').onclick = run(() => loadNotifications(true));
	$('#readNotifications').onclick = run(async () => {
		check(await db.rpc('read_portal_notifications'));
		await loadNotifications();
	});
}

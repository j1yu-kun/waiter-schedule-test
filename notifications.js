let notificationRequest = 0;
let notificationCursor = null;
let notificationCountTimer;
let notificationHistory = false;

function selectNotificationFeed(history) {
	notificationHistory = history;
	$('#newNotifications').setAttribute('aria-pressed', String(!history));
	$('#historyNotifications').setAttribute('aria-pressed', String(history));
}

function resetNotifications() {
	notificationRequest++;
	clearTimeout(notificationCountTimer);
	$('#notificationCenter').open = false;
	$('#notificationCount').hidden = true;
	$('#notificationItems').replaceChildren();
	notificationCursor = null;
	selectNotificationFeed(false);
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
		if (!item.read_at) renderNotificationCount(Math.max(0, Number($('#notificationCount').textContent) - 1));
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
		const request = item.event_key?.match(/^(?:time-off(?:-decision|-cancelled)?|shift-swap(?:-ready|-declined|-decision|-accepted)?):([\da-f-]{36})$/)?.[1];
		let destination = item.destination;
		if (request && destination === 'admin/schedule/time-off') destination += '/' + request;
		else if (request && (destination === 'home' || /^home\/schedule\/personal\/period\/\d+$/.test(destination))) destination = 'home/schedule/requests/' + request;
		const scheduleLink = /^(home\/preferences\/\d+|home\/schedule\/(?:personal\/period\/\d+|requests\/[\da-f-]{36})|admin\/schedule\/periods\/create\/[\da-f-]{36})$/.test(destination);
		const managerLink = /^(admin\/employees|admin\/schedule\/(?:draft\/\d+|time-off(?:\/[\da-f-]{36})?))$/.test(destination);
		if (branch && (scheduleLink || managerLink && ['branch_admin', 'platform_admin'].includes(branch.role) || destination === 'home')) {
			if (branch.role === 'platform_admin' && branch.id !== activeBranch) {
				notice('Откройте поддержку этого филиала, чтобы перейти к уведомлению.');
				return;
			}
			$('#notificationCenter').open = false;
			if (branch.id === activeBranch) navigatePortal(destination);
			else await switchBranch(tenantUser, branch.id, destination);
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
	let feed = null;
	if (open) {
		feed = db.from('portal_notifications').select('id,organization_id,branch_id,event_key,title,body,destination,created_at,read_at')
			.order('id', { ascending: false }).limit(21);
		if (!notificationHistory) feed = feed.is('read_at', null);
		if (append && notificationCursor != null) feed = feed.lt('id', notificationCursor);
	}
	const [count, items] = await Promise.all([
		db.rpc('portal_notification_inbox', { include_history: false, before_id: null }), feed,
	]);
	if (request !== notificationRequest) return;
	const unread = check(count).unread;
	renderNotificationCount(unread);
	if (!open || !$('#notificationCenter').open) return;
	const page = check(items);
	const rows = page.slice(0, 20);
	const list = $('#notificationItems');
	if (!append) list.replaceChildren();
	list.append(...rows.map(notificationRow));
	notificationCursor = rows.at(-1)?.id ?? null;
	$('#notificationStatus').textContent = list.children.length ? '' : notificationHistory ? 'Уведомлений пока нет.' : 'Новых уведомлений нет.';
	$('#moreNotifications').hidden = page.length <= 20;
	$('#readNotifications').disabled = !unread;
}

function bindNotifications() {
	$('#notificationCenter').addEventListener('toggle', () => {
		if ($('#notificationCenter').open) selectNotificationFeed(false);
		queueNotificationRefresh();
	});
	for (const [selector, history] of [['#newNotifications', false], ['#historyNotifications', true]]) {
		$(selector).onclick = run(() => {
			selectNotificationFeed(history);
			return loadNotifications();
		});
	}
	$('#moreNotifications').onclick = run(() => loadNotifications(true));
	$('#readNotifications').onclick = run(async () => {
		check(await db.rpc('read_portal_notifications'));
		await loadNotifications();
	});
}

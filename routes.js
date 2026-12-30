// Fragment routes work under both the Pages project prefix and the local server.
const adminViews = ['schedule', 'tasks', 'zones', 'employees', 'settings'];
const deferredViews = ['tasks', 'zones', 'employees', 'settings', 'management'];
const viewLoads = new Map();

function loadPortalView(view) {
	if (!viewLoads.has(view)) {
		const path = './views/' + view + '.js';
		const load = location.protocol === 'file:' ? new Promise((resolve, reject) => {
			const script = document.createElement('script');
			script.src = new URL(path, location.href);
			script.onload = resolve;
			script.onerror = () => {
				script.remove();
				reject(new Error('Не удалось загрузить раздел.'));
			};
			document.head.append(script);
		}) : import(path);
		viewLoads.set(view, load.catch(error => {
			viewLoads.delete(view);
			throw error;
		}));
	}
	return viewLoads.get(view);
}
let routeVisit = 0;

function decodePortalRoute() {
	const path = location.hash.startsWith('#/') ? location.hash.slice(2) : '';
	const [first, ...rest] = path.split('/');
	const global = ['platform', 'organization', 'admin', 'home', 'login', 'register', 'moderator', 'invite', 'join', 'applications',
		'moderator-invite', 'reset-password', 'api', 'assets'];
	if (/^[a-z][a-z0-9-]{1,62}$/.test(first) && !global.includes(first)) {
		const route = rest.join('/');
		return { slug: first, route: route === 'admin' ? 'admin/schedule' : route };
	}
	return { slug: '', route: path };
}

function portalRoute() {
	return decodePortalRoute().route;
}

const schedulePages = {
	'admin/schedule/periods': ['periods', 'Периоды'],
	'admin/schedule/periods/create': ['create', 'Создать период'],
	'admin/schedule/periods/settings': ['settings', 'Потребность в сотрудниках'],
	'admin/schedule/requests': ['requests', 'Пожелания'],
	'admin/schedule/time-off': ['time-off', 'Заявки на смены'],
	'admin/schedule': ['draft', 'Черновик'],
	'admin/schedule/published': ['published', 'Опубликованный график'],
	'admin/schedule/history': ['history', 'История'],
};

function schedulePage(route = portalRoute()) {
	return schedulePages[route]?.[0] ??
		(/^admin\/schedule\/time-off\/[\da-f-]{36}$/.test(route) ? 'time-off' :
			/^admin\/schedule\/periods\/create\/[\da-f-]{36}$/.test(route) ? 'create' :
			/^admin\/schedule\/requests\/\d+$/.test(route) ? 'requests' :
			/^admin\/schedule\/draft\/\d+$/.test(route) ? 'draft' :
			route === 'home/schedule' ? 'published' : '');
}

function workspaceHash(slug, route) {
	return '#/' + (slug ? slug + '/' : '') + route;
}

function activeOrganization() {
	const branch = tenantData?.branches.find(row => row.id === activeBranch);
	return tenantData?.organizations.find(row => row.id === branch?.organization_id);
}

async function copyRegistrationLink(slug) {
	const url = new URL(location.pathname, location.origin);
	url.hash = workspaceHash(slug, 'register');
	await navigator.clipboard.writeText(url.href);
	notice('Ссылка регистрации скопирована.');
}

function navigatePortal(route) {
	const slug = /^(platform|organization)(?:\/|$)/.test(route) ? '' :
		decodePortalRoute().slug || activeOrganization()?.slug;
	const hash = slug || route ? workspaceHash(slug, route) : '';
	if (location.hash !== hash) {
		if (!canLeavePortal()) return;
		rememberPortalScroll();
		history.pushState({ portalBack: true }, '', location.pathname + location.search + hash);
	}
	// A local navigation keeps its already verified branch.
	if (tenantUser) resolvedWorkspaceSlug = slug || '';
	void applyPortalRoute('navigate');
}

async function renderWorkspaceBrand(slug, route, current) {
	const landing = $('#workspaceLanding');
	const { data, error } = await db.rpc('workspace_brand', { requested_slug: slug });
	if (!current()) return false;
	landing.hidden = false;
	$('#workspaceTitle').textContent = error ? 'Не удалось загрузить организацию' : data?.name || 'Организация недоступна';
	$('#workspaceActions').hidden = !data || route === 'login' || route === 'register';
	$('#workspaceLogin').href = workspaceHash(slug, 'login');
	$('#workspaceRegister').href = workspaceHash(slug, 'register');
	const logo = $('#workspaceLogo');
	logo.hidden = !data?.logo_url;
	logo.onerror = () => {
		logo.hidden = true;
		$('#workspaceFallback').hidden = false;
	};
	if (data?.logo_url) logo.src = data.logo_url;
	else logo.removeAttribute('src');
	$('#workspaceFallback').hidden = !data || !!data.logo_url;
	return !!data;
}

async function renderPublicRoute() {
	const { slug, route } = decodePortalRoute();
	const visit = ++routeVisit;
	resetPortalNavigation();
	$('#workspaceLanding').hidden = true;
	if (!slug || !db) {
		if (db && $('#sessionStatus').hidden) {
			$('#login').hidden = false;
			showLoginForm();
		}
		return;
	}
	$('#login').hidden = true;
	const available = await renderWorkspaceBrand(slug, route, () => visit === routeVisit && !tenantUser);
	if (available && ['login', 'register'].includes(route)) {
		$('#login').hidden = false;
		if (route === 'register') {
			try {
				await openRegistrationForm(slug);
			} catch (error) {
				if (visit === routeVisit) notice('Ошибка: ' + error.message);
			}
		}
		else showLoginForm();
	}
}

function visibleAdminView(view) {
	return (me?.role === 'admin' || view === 'schedule' && delegatedScheduleAccess()) &&
		!$('#app').hidden && !$('#admin').hidden && !$('#panel-' + view).hidden;
}

function portalModule(name) {
	return (document.body.dataset.modules || '').split(' ').includes(name);
}

async function applyPortalRoute(transition) {
	if (!tenantUser || !tenantData) return renderPublicRoute();
	const visit = ++routeVisit;
	const epoch = sessionEpoch;
	const route = portalRoute();
	const { slug } = decodePortalRoute();
	const org = tenantData.organizations.find(row => row.slug === slug);
	const scopedManagement = !!slug && !!org?.moderator &&
		(route.split('/')[0] === 'moderator' || (!me && ['', 'login', 'home/more', 'home/profile'].includes(route)));
	const registration = !!slug && route === 'register';
	const applications = route === 'applications';
	const profile = route === 'home/profile';
	const managementRoute = tenantData.platform_admin ? 'platform' :
		tenantData.organizations.some(org => org.moderator) ? 'organization' : '';
	const management = scopedManagement || (!slug && managementRoute && (route.split('/')[0] === managementRoute || route === 'home/more' && !me || route === 'home/profile' && !me || (!me && !route)));
	if (scopedManagement && ['', 'login'].includes(route)) {
		history.replaceState(null, '', location.pathname + location.search + workspaceHash(slug, 'moderator'));
	}
	const delegate = delegatedScheduleAccess();
	const allowed = me?.role === 'admin' ? adminViews.filter(view => view === 'employees' ||
		(view === 'settings' ? portalModule('schedule') || portalModule('zones') : portalModule(view))) : delegate ? ['schedule'] : [];
	const page = schedulePage(route);
	const calendarView = ['published', 'history'].includes(page);
	const personalView = /^home\/schedule\/personal(?:\/(?:period|\d{4}-\d{2}-\d{2})\/\d+)?$/.test(route);
	const staffRequests = me?.role === 'staff' && portalModule('schedule') && /^home\/schedule\/requests(?:\/[\da-f-]{36})?$/.test(route);
	const preferenceView = /^home\/preferences(?:\/\d+)?$/.test(route);
	const requested = calendarView ? '' : route.startsWith('admin/') ? route.split('/')[1] : '';
	const view = requested && allowed.includes(requested) &&
		(me?.role === 'admin' || page && page !== 'time-off') ? requested : '';
	const routeChanged = displayedPortalHash !== location.hash;
	if (routeChanged) $('#shiftDetailsSwap')?.remove();
	$('#managementView').hidden = !management || profile;
	if (!profile) window.closePortalProfile?.();
	$('#profileView').hidden = !profile;
	$('#app').hidden = management || !me || registration || applications || profile;
	$('#login').hidden = true;
	$('#workspaceLanding').hidden = true;
	$('#workspacePending').hidden = true;
	const joinToken = routeInvite('join');
	$('#directJoin').hidden = !joinToken || !!slug;
	$('#submitDirectJoin').onclick = run(async () => {
		check(await db.rpc('join_branch', { code_value: joinToken }));
		navigatePortal('home');
		notice('Заявка передана администратору филиала.');
	});
	renderPortalNavigation({ management, managementRoute: scopedManagement ? 'moderator' : managementRoute, view, allowed, registration, applications });
	$('#dashboard').hidden = !!view || route === 'home/more';
	$('#dashboard').dataset.screen =
		portalModule('schedule') && calendarView && (me?.role === 'admin' || route === 'home/schedule') ? 'schedule' :
		portalModule('schedule') && me?.role === 'staff' && personalView ? /\/\d{4}-\d{2}-\d{2}\//.test(route) ? 'shift' : 'personal' :
		staffRequests ? 'requests' :
		portalModule('schedule') && me?.role === 'staff' && preferenceView ? 'preferences' :
		route === 'home/tasks' && portalModule('tasks') ? 'tasks' : 'home';
	const screen = $('#dashboard').dataset.screen;
	$('#myShiftRequests').hidden = !staffRequests;
	$('#calendarPeriodField').hidden = me?.role !== 'admin';
	$('#publishedPeriodField').hidden = me?.role !== 'staff';
	$('#versionLabel').hidden = page !== 'history' || me?.role !== 'admin' || !$('#versionSelect').options.length;
	if ($('#dashboard').dataset.screen === 'preferences') {
		const availability = $('#availability details');
		if (availability) availability.open = true;
	}
	$('#admin').hidden = !view;
	$('#dashboardButton').setAttribute('aria-pressed', String(!view));
	$('#adminTab').setAttribute('aria-pressed', String(!!view));
	if (view) {
		adminTabs.forEach(button => { button.hidden = !allowed.includes(button.dataset.adminTab); });
		openAdminTab(view);
		if (view === 'schedule') {
			$('#periodDirectory').hidden = page !== 'periods';
			$('#periodManagement').hidden = !['create', 'settings'].includes(page);
			$('#periodForm').hidden = page !== 'create';
			$('#periodExceptions').hidden = page !== 'settings';
			$('#requestManagement').hidden = page !== 'requests';
			$('#timeOffQueue').hidden = page !== 'time-off';
			$('#scheduleDraft').hidden = page !== 'draft';
			$('.admin-period-bar').hidden = page === 'create' || page === 'time-off';
		} else $('.admin-period-bar').hidden = view === 'employees' || view === 'tasks';
		syncPeriodNavigation();
	}
	try {
		if (profile || route === 'home/more') {
			if (!profile) return;
			const current = () => visit === routeVisit && epoch === sessionEpoch;
			await loadPortalView('profile');
			if (current()) await window.renderPortalProfile(current);
			return;
		}
		if (!management && (registration || (!me && slug && !route))) {
			const available = await renderWorkspaceBrand(slug, route, () => visit === routeVisit && epoch === sessionEpoch);
			if (visit !== routeVisit || epoch !== sessionEpoch) return;
			if (available && registration) {
				$('#login').hidden = false;
				await openRegistrationForm(slug);
			}
		}
		if (applications || (!me && !management)) {
			const rows = check(await db.rpc('my_workspace_applications', { requested_slug: applications ? '' : slug }));
			if (visit !== routeVisit || epoch !== sessionEpoch) return;
			const labels = { pending: 'Ожидает одобрения', approved: 'Одобрена', rejected: 'Отклонена' };
			$('#workspaceApplicationList').replaceChildren(...rows.map(row => {
				const item = document.createElement('li');
				item.textContent = row.branch_name + ' · ' + labels[row.status];
				return item;
			}));
			$('#workspacePending').hidden = !applications && !rows.length;
			$('#returnFromApplications').hidden = !me || !applications;
		}
		if (applications) return;
		if (management) {
			const panel = $('#managementView');
			if (routeChanged) {
				const state = document.createElement('p');
				state.id = 'managementTitle';
				state.setAttribute('role', 'status');
				state.textContent = 'Загружаем раздел…';
				panel.replaceChildren(state);
				panel.setAttribute('aria-busy', 'true');
			}
			await loadPortalView('management');
			if (visit === routeVisit && epoch === sessionEpoch) {
				await window.renderManagement(panel, tenantData, () => visit === routeVisit && epoch === sessionEpoch, scopedManagement ? org.id : null);
			}
			return;
		}
		if (!view) {
			const current = () => visit === routeVisit && epoch === sessionEpoch;
			if (screen === 'preferences') {
				const id = route.split('/')[2];
				const visible = periodsInWorkspace();
				let request = scheduleLifecycle.preferencePeriod(visible, id);
				// An old notification can still lead to the author's archived answers.
				const archive = !request && id && visible.find(p => String(p.id) === id);
				if (archive) {
					const answers = check(await db.from('availability').select('day')
						.eq('period_id', archive.id).eq('user_id', me.id));
					if (!current()) return;
					const answered = new Set(answers.map(item => item.day));
					if (days(archive).every(day => answered.has(day))) {
						archive.ownSubmitted = true;
						request = archive;
					}
				}
				if (request && request.id !== period()?.id) {
					$('#periodSelect').value = request.id;
					await loadPeriod({ daily: false });
				} else if (request && !availabilityDirty && !draftGeneration && !editorLoading) {
					const answers = check(await db.from('availability').select('*')
						.eq('period_id', request.id).eq('user_id', me.id));
					if (!current() || availabilityDirty || period()?.id !== request.id) return;
					prefs = answers;
				}
				if (!current()) return;
				if (request) renderAvailability();
				else $('#availability').hidden = true;
			}
			if (screen === 'shift' || screen === 'personal' || screen === 'schedule' && me?.role === 'staff') {
				await preparePublishedSchedule(current);
			} else if (screen === 'schedule' && me?.role === 'admin') renderSchedule();
			if (staffRequests) {
				const refresh = $('#refreshMyShiftRequests');
				const load = async () => {
					refresh.disabled = true;
					try {
						await Promise.all([renderOwnTimeOff(current), renderShiftSwaps(false, current)]);
						if (current()) focusShiftRequest(route);
					} finally { if (current()) refresh.disabled = false; }
				};
				refresh.onclick = load;
				await load();
			}
			if (me && ['home', 'tasks'].includes(screen) && (homeDailyStale || Date.now() - homeDailyRefreshedAt >= 60000)) {
				await refreshHomeDaily();
			}
			return;
		}
	if (deferredViews.includes(view)) await loadPortalView(view);
	if (view === 'settings') await loadPortalView('branch-operations');
		if (visit !== routeVisit || epoch !== sessionEpoch) return;
		if (view === 'schedule') {
			const target = route.match(/^admin\/schedule\/(?:draft|requests)\/(\d+)$/)?.[1];
			if (target) await selectLifecyclePeriod(target);
			if (visit !== routeVisit || epoch !== sessionEpoch) return;
			if (page === 'create') await renderCollectionDefaults(route, () => visit === routeVisit && epoch === sessionEpoch);
		}
		if (view === 'schedule' && page === 'draft') await ensureScheduleEditor();
		if (view === 'schedule' && page === 'periods') await renderPeriodDirectory();
		if (view === 'schedule' && page === 'requests') await renderManagerPreferences(() => visit === routeVisit && epoch === sessionEpoch);
		if (view === 'schedule' && page === 'time-off') {
			const current = () => visit === routeVisit && epoch === sessionEpoch;
			await Promise.all([renderTimeOffQueue(current), renderShiftSwaps(true, current)]);
			if (current()) focusShiftRequest(route);
		}
		if (view === 'schedule' && page === 'settings') await loadPeriodExceptions();
		if (view === 'employees') await loadRegistrationRequests();
		if (visit === routeVisit && epoch === sessionEpoch) document.dispatchEvent(new Event('portal:view-' + view));
	} catch (error) {
		if (visit === routeVisit && epoch === sessionEpoch) notice('Ошибка: ' + error.message);
	} finally {
		if (visit === routeVisit && epoch === sessionEpoch) {
			const panel = $('#managementView');
			panel.removeAttribute('aria-busy');
			if (management && routeChanged && panel.firstElementChild?.role === 'status') {
				panel.firstElementChild.textContent = 'Не удалось загрузить раздел.';
			}
			if (transition) restorePortalPosition(transition, visit);
		}
	}
}

function onRouteChange() {
	if (location.hash === displayedPortalHash) return;
	if (displayedPortalHash && !canLeavePortal()) {
		history.pushState(displayedPortalState, '', location.pathname + location.search + displayedPortalHash);
		return;
	}
	rememberPortalScroll();
	if (tenantUser && decodePortalRoute().slug !== resolvedWorkspaceSlug && !(activeBranch && !decodePortalRoute().slug && /^(platform|organization)($|\/)/.test(portalRoute()))) {
		document.querySelector('main').hidden = true;
		stopSession();
		location.reload();
		return;
	}
	if (tenantUser && (adminInviteFromRoute() || routeInvite('moderator-invite'))) scheduleAuthCheck();
	void applyPortalRoute('history');
}
window.addEventListener('hashchange', onRouteChange);
window.addEventListener('popstate', onRouteChange);

function resetPortalNavigation() {
	for (const id of ['portalNavigation', 'portalBreadcrumbs', 'portalMore', 'portalScheduleTabs', 'portalScreenTitle']) {
		$('#' + id).hidden = true;
	}
	$('.portal-rail').hidden = true;
	$('.portal-skip').hidden = true;
	document.body.classList.remove('portal-shell');
	history.scrollRestoration = 'auto';
	portalScroll.clear();
	portalFocus.clear();
	displayedPortalHash = undefined;
	displayedPortalState = undefined;
}

const portalScroll = new Map();
const portalFocus = new Map();
let displayedPortalHash;
let displayedPortalState;
const navigationIcons = {
	home: 'M3 11l9-8 9 8v9h-6v-6H9v6H3z',
	overview: 'M3 4h18v16H3z M3 12h18 M12 4v16',
	organization: 'M4 21V7l8-4 8 4v14 M2 21h20 M9 21v-4h6v4 M8 9h1m6 0h1 M8 13h1m6 0h1',
	branch: 'M3 9h18v12H3z M2 9l2-5h16l2 5 M8 21v-8h8v8',
	schedule: 'M3 5h18v16H3z M3 10h18 M8 3v4 M16 3v4',
	tasks: 'M4 3h16v18H4z M7 10l2 2 4-5 M7 17h9',
	zones: 'M3 4h18v16H3z M3 12h18 M12 4v16',
	employees: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-4 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0m4-4a4 4 0 0 1 0 8',
	settings: 'M4 6h16M4 12h16M4 18h16M8 3v6m8 0v6m-6 0v6',
	profile: 'M4 20v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2z M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
	more: 'M4 12h2m5 0h2m5 0h2',
};

function canLeavePortal() {
	if (window.canLeaveProfile && !window.canLeaveProfile()) return false;
	if (draftDirty && !storeLocalDraft() && !confirm('Черновик графика не удалось сохранить. Покинуть экран?')) return false;
	return !$('#managementView').querySelector('form[data-unsaved]') ||
		confirm('Есть несохранённые изменения в настройках. Покинуть экран?');
}

function rememberPortalScroll() {
	if (displayedPortalHash === undefined) return;
	portalScroll.set(displayedPortalHash, window.scrollY);
	const control = document.activeElement;
	const href = control?.closest('a[href]')?.getAttribute('href');
	if (href || control?.id) portalFocus.set(displayedPortalHash, { id: control.id, href });
}

function restorePortalPosition(transition, visit) {
	const hash = location.hash;
	requestAnimationFrame(() => {
		if (visit !== routeVisit || location.hash !== hash) return;
		const remembered = transition === 'history' ? portalFocus.get(hash) : null;
		const control = remembered?.id && document.getElementById(remembered.id);
		const link = remembered?.href && [...document.querySelectorAll('a[href]')].find(anchor =>
			anchor.getAttribute('href') === remembered.href && anchor.getClientRects().length);
		const heading = [...document.querySelectorAll('#portalMain h1')].find(node => node.getClientRects().length);
		const destination = (control && control.getClientRects().length && control) || link || heading || $('#portalMain');
		if (destination === heading) heading.tabIndex = -1;
		destination.focus({ preventScroll: true });
		window.scrollTo(0, transition === 'history' ? portalScroll.get(hash) ?? 0 : 0);
	});
}

function portalLink(path, label, icon) {
	const anchor = document.createElement('a');
	const slug = /^(platform|organization)(\/|$)/.test(path) ? '' : decodePortalRoute().slug || activeOrganization()?.slug;
	anchor.href = workspaceHash(slug, path);
	if (icon) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const stroke = document.createElementNS(svg.namespaceURI, 'path');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.classList.add('ds-icon');
		stroke.setAttribute('d', navigationIcons[icon]);
		svg.append(stroke);
		anchor.append(svg);
	}
	const caption = document.createElement('span');
	caption.textContent = label;
	anchor.append(caption);
	anchor.onclick = event => {
		if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		navigatePortal(path);
	};
	return anchor;
}

function portalNavigationItems(management, managementRoute, allowed) {
	if (management) {
		if (managementRoute === 'platform') return [
			['platform', 'Обзор', 'overview'],
			['platform/organizations', 'Организации', 'organization'],
		];
		return [
			[managementRoute, 'Обзор', 'overview'],
			[managementRoute + '/branches', 'Филиалы', 'branch'],
			[managementRoute + '/administrators', 'Администраторы', 'employees', 'Доступ'],
			[managementRoute + '/settings', 'Настройки', 'settings'],
		];
	}
	if (me?.role === 'admin') return [
		['home', 'Сегодня', 'home'],
		allowed.includes('schedule') && ['admin/schedule', 'График', 'schedule'],
		allowed.includes('tasks') && ['admin/tasks', 'Задачи', 'tasks'],
		allowed.includes('zones') && ['admin/zones', 'Зоны', 'zones', null, true],
		allowed.includes('employees') && ['admin/employees', 'Сотрудники', 'employees', 'Люди'],
		allowed.includes('settings') && ['admin/settings', 'Настройки филиала', 'settings', null, true],
	].filter(Boolean);
	return [
		['home', 'Сегодня', 'home'],
		portalModule('schedule') && ['home/schedule/personal', 'График', 'schedule'],
		portalModule('tasks') && ['home/tasks', 'Задачи', 'tasks'],
		['home/profile', 'Профиль', 'profile'],
	].filter(Boolean);
}

function activePortalNavigationPath(route, management, managementRoute, view) {
	if (me?.role === 'staff' && (route === 'home/preferences' || route.startsWith('home/preferences/') ||
		route.startsWith('admin/schedule') && delegatedScheduleAccess())) return 'home/schedule/personal';
	if (view) return 'admin/' + view;
	if (management) {
		if (route === 'home/profile' || route === 'home/more') return route;
		if (managementRoute === 'platform') return route.includes('/org/') || route === 'platform/organizations'
			? 'platform/organizations' : 'platform';
		const subsection = route.split('/').at(-1);
		if (['branches', 'administrators', 'settings'].includes(subsection)) return managementRoute + '/' + subsection;
		if (route.includes('/branches/')) return managementRoute + '/branches';
		return managementRoute;
	}
	if (route === 'home/schedule') return me?.role === 'admin' ? 'admin/schedule' : 'home/schedule/personal';
	if (route.startsWith('home/schedule/personal/') || route.startsWith('home/schedule/requests')) return 'home/schedule/personal';
	if (route.startsWith('admin/schedule/')) return 'admin/schedule';
	return route || 'home';
}

function renderPortalNavigation({ management, managementRoute, view, allowed, registration, applications }) {
	const route = portalRoute();
	const { slug } = decodePortalRoute();
	const enabled = !registration && !applications && !routeInvite('join') && (!!me || management);
	const navigation = $('#portalNavigation');
	const crumbs = $('#portalBreadcrumbs');
	const moreScreen = $('#portalMore');
	const tabs = $('#portalScheduleTabs');
	const title = $('#portalScreenTitle');
	navigation.hidden = crumbs.hidden = $('.portal-rail').hidden = $('.portal-skip').hidden = !enabled;
	tabs.hidden = title.hidden = true;
	moreScreen.hidden = !enabled || route !== 'home/more';
	document.body.classList.toggle('portal-shell', enabled);
	history.scrollRestoration = enabled ? 'manual' : 'auto';
	displayedPortalHash = location.hash;
	displayedPortalState = history.state;
	if (!enabled) return;

	const items = portalNavigationItems(management, managementRoute, allowed);
	const more = items.filter(item => item[4]);
	const active = activePortalNavigationPath(route, management, managementRoute, view);
	const navLink = ([path, label, icon, mobileLabel, desktopOnly]) => {
		const anchor = portalLink(path, label, icon);
		if (path === active) anchor.setAttribute('aria-current', 'page');
		if (desktopOnly) anchor.classList.add('portal-desktop-only');
		if (mobileLabel) {
			anchor.lastElementChild.className = 'portal-label-desktop';
			const caption = document.createElement('span');
			caption.className = 'portal-label-mobile';
			caption.textContent = mobileLabel;
			anchor.append(caption);
		}
		return anchor;
	};
	const focus = navigation.contains(document.activeElement) && document.activeElement.getAttribute('href');
	const navLinks = items.map(navLink);
	if (more.length) {
		const link = navLink(['home/more', 'Ещё', 'more']);
		link.classList.add('portal-mobile-only');
		if (more.some(([path]) => active === path)) link.setAttribute('aria-current', 'page');
		navLinks.push(link);
	}
	navigation.replaceChildren(...navLinks);
	if (focus) navLinks.find(anchor => anchor.getAttribute('href') === focus)?.focus({ preventScroll: true });
	$('#portalSecondary').replaceChildren(...more.map(([path, label, icon]) => portalLink(path, label, icon)));
	if (!more.length && route === 'home/more') {
		const overview = portalLink(items[0][0], 'Перейти на главную');
		$('#portalSecondary').append(overview);
	}

	const currentBranch = tenantData.branches.find(branch => branch.id === activeBranch);
	const organization = tenantData.organizations.find(item => item.slug === slug || item.id === currentBranch?.organization_id);
	const name = management
		? (managementRoute === 'platform' ? 'Платформа' : organization?.name || 'Управление организацией')
		: [organization?.name, currentBranch?.name].filter(Boolean).join(' · ');
	$('.header-context').dataset.global = String(Boolean(management));
	if (name) $('#tenantMessage').textContent = $('#tenantMessage').title = name;
	$('#portalRole').textContent = management ? (managementRoute === 'platform' ? 'Владелец платформы' : 'Модератор организации')
		: me?.role === 'admin' ? 'Менеджер филиала' : 'Официант';
	$('#portalRailName').textContent = name;
	$('#portalRailContext').hidden = !name;
	$('#supportBanner').hidden = !supportReady || Boolean(management);

	const page = schedulePage(route);
	const schedules = !management && portalModule('schedule') && (route.startsWith('home/preferences') || route.startsWith('home/schedule') ||
		route.startsWith('admin/schedule') && (me?.role === 'admin' || delegatedScheduleAccess()));
	if (schedules) {
		const pages = route.startsWith('admin/schedule') && (me?.role === 'admin' || delegatedScheduleAccess()) ? [
			['admin/schedule/periods', 'Периоды'], ...(periods.some(p => scheduleLifecycle.open(p)) ? [['admin/schedule/requests', 'Пожелания']] : []),
			['admin/schedule', 'Черновик'], ...(me?.role === 'admin' ? [['admin/schedule/published', 'Опубликованный'], ['admin/schedule/history', 'История'], ['admin/schedule/time-off', 'Заявки на смены']] : []),
		] : [
			['home/schedule/personal', 'Мой график'], ['home/schedule', 'Общий график'], ['home/schedule/requests', 'Заявки'],
			...(periods.some(p => scheduleLifecycle.open(p)) ? [['home/preferences', 'Пожелания']] : []),
			...(delegatedScheduleAccess() ? [['admin/schedule/periods', 'Составление графика']] : []),
		];
		tabs.hidden = false;
		tabs.replaceChildren(...pages.map(([path, label]) => {
			const anchor = portalLink(path, label);
			if (path === 'home/schedule/requests' || path === 'admin/schedule/time-off') {
				anchor.classList.add('shift-requests-tab');
				appendShiftRequestCount(anchor);
			}
			if (path === 'home/schedule') anchor.classList.add('team-schedule-tab');
			if (route === path || path === 'home/preferences' && route.startsWith(path + '/') || path === 'admin/schedule/periods' && route.startsWith(path + '/') ||
				path === 'admin/schedule/requests' && page === 'requests' || path === 'admin/schedule' && page === 'draft' ||
				path === 'admin/schedule/published' && route === 'home/schedule' ||
				(path === 'home/schedule/personal' || anchor.classList.contains('shift-requests-tab')) && route.startsWith(path + '/')) anchor.setAttribute('aria-current', 'page');
			return anchor;
		}));
	}
	if (!management && !['home/more', 'home/profile'].includes(route)) {
		title.hidden = false;
		title.textContent = route.startsWith('admin/schedule') && (me?.role === 'admin' || delegatedScheduleAccess()) && page
			? Object.values(schedulePages).find(item => item[0] === page)?.[1]
			: route.startsWith('home/preferences') ? 'Пожелания'
			: route === 'home/schedule' ? 'Общий график'
			: route.startsWith('home/schedule/requests') ? 'Заявки на смены'
			: (route === 'home/schedule/personal' || route.startsWith('home/schedule/personal/period/')) && portalModule('schedule') ? 'Мой график'
			: route.startsWith('home/schedule/personal/') && portalModule('schedule') ? 'Детали смены'
			: (!route || route === 'home') && me?.role === 'staff' ? me.name
			: (!route || route === 'home') && me?.role === 'admin' ? 'Рабочий день'
			: route === 'home/tasks' && me.role === 'staff' && portalModule('tasks') ? 'Мои задачи'
			: items.find(([path]) => path === active)?.[1] || 'Сегодня';
	}

	crumbs.replaceChildren();
	const managerScheduleChild = me?.role === 'admin' && route.startsWith('admin/schedule/');
	const staffShiftChild = me?.role === 'staff' && route.startsWith('home/schedule/personal/');
	if (route.includes('/org/') || route === 'home/profile' || managerScheduleChild || staffShiftChild) {
		const root = management && managementRoute === 'platform' ? 'platform/organizations' : items[0][0];
		const back = document.createElement('button');
		back.type = 'button';
		back.className = 'secondary';
		back.textContent = 'Назад';
		if (route === 'home/profile') back.id = 'profileBack';
		back.onclick = () => {
			if (history.state?.portalBack) history.back();
			else {
				const parent = crumbs.querySelector('.management-trail a:last-of-type');
				if (parent) parent.click();
				else navigatePortal(managerScheduleChild ? 'admin/schedule/periods' : staffShiftChild ? 'home/schedule/personal' : root);
			}
		};
		crumbs.append(back);
		if (managerScheduleChild && route !== 'admin/schedule/periods') crumbs.append(portalLink('admin/schedule/periods', 'Периоды графика'));
		if (staffShiftChild) crumbs.append(portalLink('home/schedule/personal', 'Мой график'));
	}
}

document.querySelector('.portal-skip').addEventListener('click', event => {
	event.preventDefault();
	$('#portalMain').focus();
});

function updatePortalKeyboard() {
	const field = document.activeElement?.matches('input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), textarea, [contenteditable="true"]');
	const keyboard = field && window.visualViewport && window.innerHeight - window.visualViewport.height > 120;
	document.body.classList.toggle('portal-keyboard', Boolean(keyboard));
}
window.visualViewport?.addEventListener('resize', updatePortalKeyboard);
document.addEventListener('focusin', updatePortalKeyboard);
document.addEventListener('focusout', () => requestAnimationFrame(updatePortalKeyboard));

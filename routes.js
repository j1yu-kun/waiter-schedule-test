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
	void applyPortalRoute();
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
	return me?.role === 'admin' && !$('#app').hidden && !$('#admin').hidden && !$('#panel-' + view).hidden;
}

function portalModule(name) {
	return (document.body.dataset.modules || '').split(' ').includes(name);
}

async function applyPortalRoute() {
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
	const allowed = adminViews.filter(view => view === 'employees' ||
		(view === 'settings' ? portalModule('schedule') || portalModule('zones') : portalModule(view)));
	const requested = route.startsWith('admin/') ? route.slice(6) : '';
	const view = me?.role === 'admin' && requested ? (
		allowed.includes(requested) ? requested : allowed[0]
	) : '';
	$('#managementView').hidden = !management;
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
	$('#dashboard').dataset.screen = route === 'home/schedule' && portalModule('schedule') ? 'schedule' :
		route === 'home/tasks' && portalModule('tasks') ? 'tasks' : 'home';
	$('#admin').hidden = !view;
	$('#dashboardButton').setAttribute('aria-pressed', String(!view));
	$('#adminTab').setAttribute('aria-pressed', String(!!view));
	if (view) {
		adminTabs.forEach(button => { button.hidden = !allowed.includes(button.dataset.adminTab); });
		openAdminTab(view);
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
			await loadPortalView('management');
			if (visit === routeVisit && epoch === sessionEpoch) {
				await window.renderManagement(panel, tenantData, () => visit === routeVisit && epoch === sessionEpoch, scopedManagement ? org.id : null);
			}
			return;
		}
		if (!view) {
			if (me && homeDailyStale) await refreshHomeDaily();
			return;
		}
	if (deferredViews.includes(view)) await loadPortalView(view);
	if (view === 'settings') await loadPortalView('branch-operations');
		if (visit !== routeVisit || epoch !== sessionEpoch) return;
		if (view === 'schedule') await ensureScheduleEditor();
		if (view === 'employees') await loadRegistrationRequests();
		if (visit === routeVisit && epoch === sessionEpoch) document.dispatchEvent(new Event('portal:view-' + view));
	} catch (error) {
		if (visit === routeVisit && epoch === sessionEpoch) notice('Ошибка: ' + error.message);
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
	void applyPortalRoute();
}
window.addEventListener('hashchange', onRouteChange);
window.addEventListener('popstate', onRouteChange);

function resetPortalNavigation() {
	for (const id of ['portalNavigation', 'portalBreadcrumbs', 'portalMore']) {
		$('#' + id).hidden = true;
	}
	document.body.classList.remove('portal-shell');
}

const portalScroll = new Map();
let displayedPortalHash;
let displayedPortalState;
const navigationIcons = {
	home: 'M3 11l9-8 9 8v9h-6v-6H9v6H3z',
	schedule: 'M3 5h18v16H3z M3 10h18 M8 3v4 M16 3v4',
	tasks: 'M4 3h16v18H4z M7 11l2 2 4-5 M7 17h9',
	zones: 'M3 4h18v16H3z M3 12h18 M12 4v16',
	employees: 'M4 20v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2z M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
	more: 'M4 12h2 M11 12h2 M18 12h2',
};

function canLeavePortal() {
	if (draftDirty && !storeLocalDraft() && !confirm('Черновик графика не удалось сохранить. Покинуть экран?')) return false;
	return !$('#managementView').querySelector('form[data-unsaved]') ||
		confirm('Есть несохранённые изменения в настройках. Покинуть экран?');
}

function rememberPortalScroll() {
	if (displayedPortalHash !== undefined) portalScroll.set(displayedPortalHash, window.scrollY);
}

function renderPortalNavigation({ management, managementRoute, view, allowed, registration, applications }) {
	const route = portalRoute();
	const { slug } = decodePortalRoute();
	const enabled = !registration && !applications && !routeInvite('join') && (!!me || management);
	const navigation = $('#portalNavigation');
	const crumbs = $('#portalBreadcrumbs');
	const moreScreen = $('#portalMore');
	navigation.hidden = crumbs.hidden = !enabled;
	moreScreen.hidden = !enabled || route !== 'home/more';
	document.body.classList.toggle('portal-shell', enabled);
	displayedPortalHash = location.hash;
	displayedPortalState = history.state;
	if (!enabled) return;

	const primary = [];
	const secondary = [];
	if (management) {
		primary.push([managementRoute, 'Организации', 'home']);
		if (me) secondary.push(['home', 'Рабочий кабинет', 'home']);
	} else {
		primary.push(['home', 'Главная', 'home']);
		if (portalModule('schedule')) primary.push(['home/schedule', 'График', 'schedule']);
		if (me?.role === 'staff' && portalModule('tasks')) primary.push(['home/tasks', 'Задачи', 'tasks']);
		const managementLinks = [
			['admin/schedule', 'Составление графика', 'schedule'],
			['admin/tasks', 'Задачи', 'tasks'],
			['admin/zones', 'Зоны', 'zones'],
			['admin/employees', 'Сотрудники', 'employees'],
			['admin/settings', 'Настройки филиала', 'more'],
		].filter(([path]) => me?.role === 'admin' && allowed.includes(path.slice(6)));
		for (const item of managementLinks) {
			const target = primary.length < 4 && ['tasks', 'zones'].includes(item[2]) ? primary : secondary;
			target.push(item);
		}
		if (managementRoute) secondary.push([managementRoute, 'Организации', 'home']);
	}
	secondary.push(['home/profile', 'Мой профиль', 'employees']);
	const activePath = view ? 'admin/' + view : management && route !== 'home/more' && route !== 'home/profile' ? managementRoute : route || 'home';
	const pathSlug = path => /^(platform|organization)$/.test(path) ? '' : slug || activeOrganization()?.slug;
	const link = ([path, label, icon], active = false) => {
		const anchor = document.createElement('a');
		anchor.href = workspaceHash(pathSlug(path), path);
		if (active) anchor.setAttribute('aria-current', 'page');
		if (icon) {
			const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			const stroke = document.createElementNS(svg.namespaceURI, 'path');
			svg.setAttribute('viewBox', '0 0 24 24');
			svg.setAttribute('aria-hidden', 'true');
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
	};
	navigation.replaceChildren(...primary.map(item => link(item, item[0] === activePath)),
		link(['home/more', 'Ещё', 'more'], route === 'home/more' || secondary.some(([path]) => path === activePath)));
	$('#portalSecondary').replaceChildren(...secondary.map(item => link(item, item[0] === activePath)));
	const root = primary[0];
	const page = [...primary, ...secondary].find(([path]) => path === activePath);
	const back = document.createElement('button');
	back.type = 'button';
	back.className = 'secondary';
	back.textContent = '← Назад';
	back.onclick = () => history.state?.portalBack ? history.back() : navigatePortal(root[0]);
	crumbs.replaceChildren();
	if (activePath !== root[0] || route.includes('/org/')) {
		crumbs.append(back, link(root.slice(0, 2)));
		const label = document.createElement('span');
		const [, , organizationId, , branchId] = route.split('/');
		const organization = management && tenantData.organizations.find(item => item.id === organizationId &&
			(tenantData.platform_admin || item.moderator) && (managementRoute !== 'moderator' || item.slug === slug));
		const branch = organization && tenantData.branches.find(item =>
			item.id === branchId && item.organization_id === organization.id);
		label.textContent = branch?.name || organization?.name || (route === 'home/more' ? 'Ещё' : page?.[1] || 'Раздел');
		crumbs.append(label);
	}
	const hash = location.hash;
	requestAnimationFrame(() => {
		if (location.hash === hash) window.scrollTo(0, portalScroll.get(hash) ?? 0);
	});
}

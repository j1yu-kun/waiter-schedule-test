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
	const slug = route === 'platform' || route === 'organization' ? '' :
		decodePortalRoute().slug || activeOrganization()?.slug;
	const hash = slug || route ? workspaceHash(slug, route) : '';
	if (location.hash !== hash) history.pushState(null, '', location.pathname + location.search + hash);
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
		(route === 'moderator' || (!me && ['', 'login'].includes(route)));
	const registration = !!slug && route === 'register';
	const applications = route === 'applications';
	const profile = route === 'home/profile';
	const managementRoute = tenantData.platform_admin ? 'platform' :
		tenantData.organizations.some(org => org.moderator) ? 'organization' : '';
	const management = scopedManagement || (!slug && managementRoute && (route === managementRoute || (!me && !route)));
	if (scopedManagement && route !== 'moderator') {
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
	$('#dashboard').hidden = !!view;
	$('#admin').hidden = !view;
	$('#dashboardButton').setAttribute('aria-pressed', String(!view));
	$('#adminTab').setAttribute('aria-pressed', String(!!view));
	if (view) {
		adminTabs.forEach(button => { button.hidden = !allowed.includes(button.dataset.adminTab); });
		openAdminTab(view);
		syncPeriodNavigation();
	}
	try {
		if (profile) {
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
		if (view === 'tasks') syncTaskEditorDate();
		if (visit === routeVisit && epoch === sessionEpoch) document.dispatchEvent(new Event('portal:view-' + view));
	} catch (error) {
		if (visit === routeVisit && epoch === sessionEpoch) notice('Ошибка: ' + error.message);
	}
}

function onRouteChange() {
	if (tenantUser && decodePortalRoute().slug !== resolvedWorkspaceSlug) {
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

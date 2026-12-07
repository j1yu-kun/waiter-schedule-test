// Fragment routes work under both the Pages project prefix and the local server.
const adminViews = ['schedule', 'tasks', 'zones', 'employees', 'settings'];
const deferredViews = {
	tasks: () => import('./views/tasks.js'),
	zones: () => import('./views/zones.js'),
	management: () => import('./views/management.js'),
};
let routeVisit = 0;

function portalRoute() {
	return location.hash.startsWith('#/') ? location.hash.slice(2) : '';
}

function navigatePortal(route) {
	const hash = route ? '#/' + route : '';
	if (location.hash !== hash) history.pushState(null, '', location.pathname + location.search + hash);
	void applyPortalRoute();
}

function visibleAdminView(view) {
	return me?.role === 'admin' && !$('#app').hidden && !$('#admin').hidden && !$('#panel-' + view).hidden;
}

function portalModule(name) {
	return (document.body.dataset.modules || '').split(' ').includes(name);
}

async function applyPortalRoute() {
	if (!tenantUser || !tenantData) return;
	const visit = ++routeVisit;
	const epoch = sessionEpoch;
	const route = portalRoute();
	const managementRoute = tenantData.platform_admin ? 'platform' :
		tenantData.organizations.some(org => org.moderator) ? 'organization' : '';
	const management = managementRoute && (route === managementRoute || (!me && !route));
	const allowed = adminViews.filter(view => view === 'employees' || portalModule(view === 'settings' ? 'zones' : view));
	const requested = route.startsWith('admin/') ? route.slice(6) : '';
	const view = me?.role === 'admin' && requested ? (
		allowed.includes(requested) ? requested : allowed[0]
	) : '';
	$('#managementView').hidden = !management;
	$('#app').hidden = management || !me;
	$('#tenantLogout').hidden = !!me && !management;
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
		if (management) {
			const panel = $('#managementView');
			await deferredViews.management();
			if (visit === routeVisit && epoch === sessionEpoch) {
				await window.renderManagement(panel, tenantData, () => visit === routeVisit && epoch === sessionEpoch);
			}
			return;
		}
		if (!view) {
			if (me && homeDailyStale) await refreshHomeDaily();
			return;
		}
		if (deferredViews[view]) await deferredViews[view]();
		if (visit !== routeVisit || epoch !== sessionEpoch) return;
		if (view === 'schedule') await ensureScheduleEditor();
		if (view === 'employees') await loadRegistrationRequests();
		if (view === 'tasks') syncTaskEditorDate();
		if (visit === routeVisit && epoch === sessionEpoch) document.dispatchEvent(new Event('portal:view-' + view));
	} catch (error) {
		if (visit === routeVisit && epoch === sessionEpoch) notice('Ошибка: ' + error.message);
	}
}

window.addEventListener('hashchange', () => void applyPortalRoute());
window.addEventListener('popstate', () => void applyPortalRoute());

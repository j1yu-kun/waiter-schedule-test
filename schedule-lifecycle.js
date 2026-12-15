'use strict';

const scheduleLifecycle = {
	request(name, params) {
		return db.rpc(name, params).then(check);
	},
	async access() {
		const rows = await this.request('schedule_preparation_departments');
		return new Set((rows ?? []).map(row => row.id));
	},
	gap(periods, department, start, end) {
		const same = periods.filter(p => p.department_id === department);
		const previous = same.filter(p => p.end_date < start).map(p => p.end_date).sort().at(-1);
		const next = end && same.filter(p => p.start_date > end).map(p => p.start_date).sort()[0];
		const stamp = day => label(day) + ' ' + day.slice(0,4);
		const gaps = [];
		if (previous && dayAdd(previous, 1) < start) gaps.push([dayAdd(previous, 1), dayAdd(start, -1)]);
		if (next && dayAdd(end, 1) < next) gaps.push([dayAdd(end, 1), dayAdd(next, -1)]);
		return gaps.length ? 'Между периодами останутся дни без графика (' +
			gaps.map(([a,b]) => a === b ? stamp(a) : stamp(a) + ' – ' + stamp(b)).join(', ') + ').' : '';
	},
	deadlineDate(period) {
		if (period.collection_opened_at === null) return '';
		if (!period.collection_deadline) return '';
		const instant = new Date(new Date(period.collection_deadline).getTime() - 1);
		return new Intl.DateTimeFormat('sv-SE', { timeZone: period.collection_timezone,
			year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
	},
	open(period) {
		return period?.requests_open && period.collection_active !== false;
	},
	apply(periods, data) {
		if (!data) return;
		const states = new Map(data.periods.map(item => [item.id, item]));
		for (const period of periods) {
			const state = states.get(period.id);
			period.ownSubmitted = Boolean(state?.own_submitted);
			period.localDay = state?.today;
			if (!period.collection_deadline && !state) { period.collection_active = false; continue; }
			period.collection_active = state?.open ?? false;
			period.lifecycleState = state?.state;
			period.editable = Boolean(state?.prepares);
		}
	},
	forDate(periods, day, department) {
		return periods.filter(p => (!department || p.department_id === department) && p.start_date <= day && day <= p.end_date)
			.sort((a,b) => Number(b.lifecycleState === 'active') - Number(a.lifecycleState === 'active') ||
				b.start_date.localeCompare(a.start_date) || b.id - a.id)[0];
	},
	preferencePeriod(periods, id) {
		const visible = periods.filter(p => this.open(p) || p.ownSubmitted);
		if (id) return visible.find(p => String(p.id) === id);
		return visible.filter(p => this.open(p)).sort((a,b) => a.start_date.localeCompare(b.start_date))[0] ??
			visible.sort((a,b) => b.start_date.localeCompare(a.start_date))[0];
	},
	updates(data) {
		const active = new Map();
		for (const p of data.periods) {
			if (p.state !== 'active') continue;
			const old = active.get(p.department_id);
			if (!old || p.start > old.start || p.start === old.start && p.id > old.id) active.set(p.department_id,p);
		}
		return data.periods.filter(p => active.get(p.department_id) === p || p.own_submitted);
	},
	statuses: {
		collecting: 'Сбор пожеланий', closed: 'Сбор завершён', preparing: 'Подготовка графика',
		approval: 'Ожидает утверждения', published: 'Опубликован', active: 'Действующий',
	},
	draftRoute(id) {
		return 'admin/schedule/draft/' + id;
	},
	actions(data, manager) {
		const actions = data.create.map(item => ['admin/schedule/periods/create/' + item.department_id,
			item.end ? 'Создать следующий период' : 'Создать период', item.department + (item.end ? (item.expired ? ' · завершён ' : ' · текущий по ') + label(item.end) : '')]);
		for (const p of data.periods) {
			const range = p.name + ' · ' + label(p.start) + ' – ' + label(p.end);
			const date = this.deadlineDate({ collection_deadline: p.deadline, collection_timezone: p.timezone });
			const deadline = p.open && date ? ' · до конца дня ' + label(date) : '';
			if (!manager && p.open && !p.own_submitted) {
				actions.push(['home/preferences/' + p.id, 'Подать пожелания', range + deadline + ' · не отправлены']);
			}
			if (!p.prepares || ['active', 'published'].includes(p.state)) continue;
			if (manager && p.state === 'collecting' && !p.urgent && !p.changed) continue;
			const route = this.draftRoute(p.id);
			const title = p.urgent ? 'Опубликовать график' : p.changed ? 'Черновик изменён после передачи' :
				manager && p.state === 'approval' ? 'Проверить черновик' : 'Составить график';
			const counts = p.participants == null ? '' : ` · Участников ${p.participants} · отправили ${p.sent} · ожидаются ${p.pending}`;
			const status = manager ? '' : 'Вы отвечаете за график · ' + this.statuses[p.state] + ' · ';
			actions.push([route, title, status + p.department + ' · ' + range + deadline + counts + (p.stale ? ' · пожелания изменились' : '')]);
		}
		return actions;
	},
};

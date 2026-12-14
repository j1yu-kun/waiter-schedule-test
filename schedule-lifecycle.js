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
		const gaps = [];
		if (previous && dayAdd(previous, 1) < start) gaps.push([dayAdd(previous, 1), dayAdd(start, -1)]);
		if (next && dayAdd(end, 1) < next) gaps.push([dayAdd(end, 1), dayAdd(next, -1)]);
		return gaps.length ? 'Между периодами останутся дни без графика (' +
			gaps.map(([a,b]) => a === b ? label(a) : label(a) + ' – ' + label(b)).join(', ') + ').' : '';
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
			if (!period.collection_deadline) continue;
			const state = states.get(period.id);
			period.collection_active = state?.open ?? false;
			period.lifecycleState = state?.state;
			period.editable = Boolean(state?.prepares);
		}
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
			item.end ? 'Создать следующий период' : 'Создать период', item.department + (item.end ? ' · текущий по ' + label(item.end) : '')]);
		for (const p of data.periods) {
			const range = p.name + ' · ' + label(p.start) + ' – ' + label(p.end);
			const date = this.deadlineDate({ collection_deadline: p.deadline, collection_timezone: p.timezone });
			const deadline = p.open && date ? ' · до конца дня ' + label(date) : '';
			if (!manager && p.open && !p.own_submitted) {
				actions.push(['home/preferences/' + p.id, 'Отправить пожелания', range + deadline + ' · не отправлены']);
			}
			if (!p.prepares || ['active', 'published'].includes(p.state)) continue;
			const route = manager && p.state === 'collecting' && !p.urgent && !p.changed ? 'admin/schedule/requests/' + p.id : this.draftRoute(p.id);
			const title = p.urgent ? 'Опубликовать график' : p.changed ? 'Черновик изменён после передачи' :
				!manager ? 'Составить график' : this.statuses[p.state];
			const counts = p.participants == null ? '' : ` · Участников ${p.participants} · отправили ${p.sent} · ожидаются ${p.pending}`;
			const status = manager ? '' : 'Вы отвечаете за график · ' + this.statuses[p.state] + ' · ';
			actions.push([route, title, status + p.department + ' · ' + range + deadline + counts + (p.stale ? ' · пожелания изменились' : '')]);
		}
		return actions;
	},
};

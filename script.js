/**
 * Детский сад 2.0 — клиентская логика.
 * Разметка экранов и фрагментов: index.html. Оформление: style.css.
 * Конфигурация подключения: существующий config.js (window.APP_CONFIG).
 * Серверные правила задач/зон и права доступа остаются в Supabase.
 */

// HTML-шаблоны хранятся в index.html как неисполняемые text/html-блоки.
// Это сохраняет фрагменты <tr>/<td>/<option> без исправлений HTML-парсером.
const templateCache = new Map();
function assignmentSourceLabel(source) {
	return { automatic: 'Авто', manual: 'Вручную', legacy_unknown: 'Не определено' }[source] || '';
}
function renderTemplate(id, values = {}) {
	if (!templateCache.has(id)) {
		const source = document.getElementById(id);
		if (!source || source.type !== 'text/html') throw new Error('Не найден HTML-шаблон: ' + id);
		templateCache.set(id, source.textContent);
	}
	// Значения вставляются за один проход: {{...}} внутри пользовательского текста
	// не обрабатываются повторно. Данные должны пройти esc/safe/escape у вызывающего кода;
	// вложенная разметка поступает только из другого renderTemplate.
	return templateCache.get(id).replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_, key) => {
		if (!Object.prototype.hasOwnProperty.call(values, key))
			throw new Error('Не заполнено поле шаблона ' + id + ': ' + key);
		return String(values[key]);
	});
}

// Общее состояние сессии и выбранного периода.
const $ = (s) => document.querySelector(s);
const esc = (s) =>
	String(s ?? '').replace(
		/[&<>"']/g,
		(c) =>
			({
				'&': '&amp;',
				'<': '&lt;',
				'>': '&gt;',
				'"': '&quot;',
				"'": '&#39;',
			})[c],
	);
const config = window.APP_CONFIG;
let db,
	me,
	profiles = [],
	periods = [],
	prefs = [],
	assigned = [],
	draft = [],
	dates = [],
	versions = [],
	archiveRows = [],
	draftDirty = false,
	draftExists = false;
let toastTimer;
const notice = (s) => {
	const el = $('#status');
	el.textContent = s;
	el.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		el.hidden = true;
	}, 4000);
};
const check = (r) => {
	if (r.error) throw r.error;
	return r.data;
};
const dayAdd = (s, n) => {
	const d = new Date(s + 'T12:00:00Z');
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
};
const week = (s) => {
	const d = new Date(s + 'T12:00:00Z');
	return dayAdd(s, -((d.getUTCDay() + 6) % 7));
};
const label = (s) =>
	new Date(s + 'T12:00:00Z').toLocaleDateString('ru-RU', {
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		timeZone: 'UTC',
	});
const bishkekToday = () =>
	new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Asia/Bishkek',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(new Date());
const period = () => periods.find((p) => String(p.id) === $('#periodSelect').value);
/* Даты выбранного периода включительно. Даты храним как YYYY-MM-DD. */
function days(p) {
	let a = [];
	for (let d = p.start_date; d <= p.end_date; d = dayAdd(d, 1)) a.push(d);
	return a;
}
/* Пожелание сотрудника на конкретную дату. */
function choice(uid, day) {
	return prefs.find((x) => x.user_id === uid && x.day === day)?.choice;
}
/* Соответствие пожеланий допустимым обозначениям смен. */
function allows(c, s) {
	return (
		{
			morning: ['у'],
			evening: ['в'],
			both: ['у/в'],
			day: ['д'],
			off: [],
		}[c] || []
	).includes(s);
}
/* Подсчёт утреннего и вечернего состава: Д и У/В учитываются в обоих. */
function coverage(rows, d) {
	let x = rows.filter((r) => r.day === d);
	return {
		u: new Set(x.filter((r) => ['у', 'у/в', 'д'].includes(r.shift)).map(r => r.user_id)).size,
		v: new Set(x.filter((r) => ['в', 'у/в', 'д'].includes(r.shift)).map(r => r.user_id)).size,
	};
}
let staffingContext;
let operationsContext;
function currentOperations() {
	return operationsContext?.epoch === sessionEpoch ? operationsContext.operations : null;
}
function shiftCovers(snapshot, shiftId, interval) {
	return (snapshot?.shifts ?? branchScheduling.legacy).some(shift =>
		shift.id === shiftId && shift.intervals.includes(interval));
}
async function readOperations() {
	const epoch = sessionEpoch;
	const result = check(await db.rpc('branch_operations'));
	if (epoch === sessionEpoch) operationsContext = { epoch, ...result };
	return result;
}
function planningInput(operations) {
	return {
		operations, dates, staff: profiles.filter(person => person.role === 'staff' && (!period()?.department_id || period().department_id === person.departmentId)),
		boundary: assigned.filter(row => !dates.includes(row.day)),
		preference: choice, addDay: dayAdd, monday: week, staffingForDay: target,
	};
}
const b4HistoricalStaffing = {
	dates: {},
	week: Array.from({ length: 7 }, (_, day) => {
		const morning = day >= 5 ? 5 : 4;
		return [morning, morning, 4, 4];
	}),
};
function currentStaffing() {
	return staffingContext?.epoch === sessionEpoch ? staffingContext.staffing : null;
}
async function readStaffing() {
	const epoch = sessionEpoch;
	const result = check(await db.rpc('get_branch_staffing'));
	if (epoch === sessionEpoch) staffingContext = { epoch, ...result };
	return result;
}
function target(d, staffing = currentStaffing()) {
	const weekday = (new Date(d + 'T12:00:00Z').getUTCDay() + 6) % 7;
	if (!staffing) return { u: null, v: null, minU: null, minV: null };
	const [minU, u, minV, v] = staffing.dates[d] ?? staffing.week?.[weekday] ?? [];
	return { u, v, minU, minV };
}
/* Предупреждения к графику перед сохранением и публикацией. */
function issues(rows) {
	const rules = periodPlanning?.id === period()?.id ? periodPlanning.days : null;
	const operations = currentOperations() ?? (rules ? branchScheduling.configuration(true) : null);
	if (operations) {
		const input = planningInput(operations);
		const shifts = new Map(operations.shifts.map(shift => [shift.id, shift]));
		const warnings = [];
		for (const day of dates) {
			const counts = branchScheduling.counts(rows, day, operations);
			for (const need of branchScheduling.requirements(operations, day, target, rules?.[day])) {
				const count = counts[need.id];
				if (count !== need.target) warnings.push(
					`${label(day)}, ${need.name}: ${count} из ${need.target}` +
					(count < need.minimum ? ` (минимум ${need.minimum})` : ''));
			}
		}
		for (const row of rows) {
			const shift = shifts.get(row.shift);
			const dayRule = rules?.[row.day];
			const reason = dayRule?.closed || dayRule?.disabled_shifts?.includes(row.shift) ?
				'Смена отключена исключением периода' : shift?.active ? branchScheduling.assignmentIssue({ ...row, shift },
				[...input.boundary, ...rows.filter(other => other !== row)], input) : 'Тип смены деактивирован';
			if (reason) warnings.push(`${label(row.day)}, ${profiles.find(p => p.id === row.user_id)?.name || 'Сотрудник'}: ${reason}`);
		}
		return warnings;
	}
	const problems = [];
	let missing = profiles.filter((p) => p.role === 'staff' && dates.some((d) => !choice(p.id, d)));
	if (missing.length)
		problems.push('Не все дни заполнены: ' + missing.map((p) => p.name).join(', '));
	if (!currentStaffing()) problems.push('Укажите потребность в сотрудниках в настройках филиала.');
	for (let d of dates) {
		let c = coverage(rows, d),
			t = target(d);
		if (c.u < t.u || c.v < t.v)
			problems.push(
				`${label(d)}: до цели не хватает утром ${Math.max(0, t.u - c.u)}, вечером ${Math.max(0, t.v - c.v)}` +
				(c.u < t.minU || c.v < t.minV ? ' (ниже минимальной численности)' : ''),
			);
	}
	for (let x of rows) {
		let n = profiles.find((p) => p.id === x.user_id)?.name || 'Сотрудник';
		if (choice(x.user_id, x.day) && !allows(choice(x.user_id, x.day), x.shift))
			problems.push(`${n}, ${label(x.day)}: смена не соответствует доступности`);

	}
	return [...new Set(problems)];
}
let availabilityDirty = false;
/* Форма пожеланий: заполнение, блокировка и взаимоисключение Д / У+В. */
function renderAvailability() {
	$('#availability').hidden = !(me?.role === 'staff' && period()?.requests_open);
	const el = $('#availabilityGrid');
	if (!period()) {
		el.innerHTML = renderTemplate('tpl-render-availability-p');
		$('#saveAvailability').disabled = true;
		return;
	}
	let locked = !period().requests_open && me.role !== 'admin';
	let submitted = dates.length > 0 && dates.every((d) => !!choice(me.id, d));
	availabilityDirty = false;
	$('#availabilityTitle').textContent = submitted
		? 'Пожелания отправлены'
		: 'Отправить желаемый график';
	$('#requestStatus').textContent = period().requests_open
		? 'Сбор пожеланий открыт.'
		: 'Сбор пожеланий закрыт.';
	$('#saveAvailability').disabled = locked;
	$('#saveAvailability').hidden = submitted || locked;
	const operations = currentOperations();
	if (operations) {
		el.replaceChildren(...dates.map(day => {
			const row = document.createElement('div');
			row.className = 'day';
			row.dataset.day = day;
			const field = document.createElement('label');
			field.textContent = label(day);
			const select = document.createElement('select');
			select.add(new Option('Выходной', 'off'));
			for (const shift of operations.shifts.filter(item => item.active)) {
				select.add(new Option(branchScheduling.shiftLabel(shift), shift.wish || shift.id));
			}
			const wish = choice(me.id, day);
			const selectedShift = operations.shifts.find(item => wish && (item.id === wish || item.wish === wish));
			select.value = selectedShift?.wish || selectedShift?.id || 'off';
			if (!select.value) select.value = 'off';
			select.disabled = locked;
			select.onchange = () => {
				availabilityDirty = true;
				$('#saveAvailability').hidden = false;
			};
			field.append(select);
			row.append(field);
			return row;
		}));
		return;
	}
	el.innerHTML = dates
		.map((d) => {
			let c = choice(me.id, d);
			return renderTemplate('tpl-render-availability-div', {
				date: d,
				dateLabel: label(d),
				choices: [
					['m', 'Утро'],
					['v', 'Вечер'],
					['d', 'День'],
				]
					.map(([v, t]) =>
						renderTemplate('tpl-render-availability-label', {
							shiftCode: v,
							checked:
								(v === 'm' && ['morning', 'both'].includes(c)) ||
								(v === 'v' && ['evening', 'both'].includes(c)) ||
								(v === 'd' && c === 'day')
									? 'checked'
									: '',
							shiftLabel: t,
						}),
					)
					.join(''),
			});
		})
		.join('');
	el.querySelectorAll('input').forEach((input) => {
		input.disabled = locked;
		input.addEventListener('change', () => {
			availabilityDirty = true;
			$('#saveAvailability').hidden = false;
			if (!input.checked) return;
			let row = input.closest('.day');
			if (input.value === 'd') {
				row.querySelectorAll('input').forEach((i) => {
					if (i !== input) i.checked = false;
				});
			} else {
				row.querySelectorAll('input').forEach((i) => {
					if (i.value === 'd') i.checked = false;
				});
			}
		});
	});
}
/* Общий рендер таблицы для опубликованного графика и редактируемого черновика. */
function table(rows, editable = false, staffing = null, operations = null) {
	const shiftNames = new Map((operations?.shifts ?? branchScheduling.legacy).map(shift => [shift.id, shift]));
	rows = rows.filter((x) => profiles.some((p) => p.id === x.user_id && p.role === 'staff'));
	if (!dates.length) return renderTemplate('tpl-table-p');
	return renderTemplate('tpl-table-table', {
		dates: dates
			.map((d) =>
				renderTemplate('tpl-table-th', {
					dateLabel: label(d),
				}),
			)
			.join(''),
		employees: profiles
			.filter((p) => p.role === 'staff')
			.map((p) =>
				renderTemplate('tpl-table-tr', {
					name: esc(p.name),
					days: dates
						.map((d) => {
							let x = rows.find((a) => a.user_id === p.id && a.day === d),
								s = x?.shift || '';
							return renderTemplate('tpl-table-td', {
								cell: editable
									? renderTemplate('tpl-table-button', {
											userId: p.id,
											date: d,
										shiftLabel: esc(shiftNames.get(s)?.label || s || '—'),
										})
									: s
										? renderTemplate('tpl-table-span', {
												shiftClass:
													s === 'у/в'
														? 'full'
														: s === 'у'
															? 'morning'
															: s === 'в'
																? 'evening'
																: 'day',
										shiftLabel: esc(shiftNames.get(s)?.label || s.toUpperCase()),
										shiftStyle: operations ? branchScheduling.colorStyle(shiftNames.get(s)?.color) : '',
											})
										: '—',
							});
						})
						.join(''),
					shiftCount: rows.filter((a) => a.user_id === p.id).length,
					fullDayCount: rows.filter((a) => a.user_id === p.id &&
						(operations ? shiftNames.get(a.shift)?.intervals.length > 1 : a.shift === 'у/в'))
						.length,
				}),
			)
			.join(''),
		multiHeader: operations ? 'Несколько интервалов' : 'У/В',
		totals: (operations?.intervals ?? [
			{ id: 'morning', name: 'Утро' }, { id: 'evening', name: 'Вечер' },
		]).map(interval => '<tr><th>' + esc(interval.name) + '</th>' + dates.map(day => {
			const actual = operations ? branchScheduling.counts(rows, day, operations)[interval.id] :
				coverage(rows, day)[interval.id === 'morning' ? 'u' : 'v'];
			const required = operations ? branchScheduling.requirements(operations, day, date => target(date, staffing))
				.find(item => item.id === interval.id)?.target : target(day, staffing)[interval.id === 'morning' ? 'u' : 'v'];
			return renderTemplate('tpl-table-td-2', { actual, required: required ?? '—' });
		}).join('') + '</tr>').join(''),
	});
}
/* Предупреждения и редактирование ячеек черновика. */
function renderDraft() {
	let warnings = issues(draft);
	rememberDisclosures($('#draftInfo'));
	$('#draftInfo').innerHTML = warnings.length
		? renderTemplate('tpl-render-draft-p', {
				count: warnings.length,
				warnings: warnings.map(esc).join(renderTemplate('tpl-render-draft-br')),
			})
		: renderTemplate('tpl-render-draft-p-2');
	restoreDisclosures($('#draftInfo'));
	const operations = currentOperations();
	$('#draftGrid').innerHTML = table(draft, true, currentStaffing(), operations);
	$('#draftGrid')
		.querySelectorAll('button')
		.forEach(
			(b) =>
				(b.onclick = () => {
					let old = draft.find(
						(x) => x.user_id === b.dataset.uid && x.day === b.dataset.day,
					);
					const shifts = (operations?.shifts ?? branchScheduling.legacy).filter(shift => shift.active);
					const answer = prompt('Введите обозначение смены (' + shifts.map(shift => shift.label).join(', ') +
						') или оставьте поле пустым для выходного:', shifts.find(shift => shift.id === old?.shift)?.label || '');
					if (answer === null) return;
					const symbol = answer.trim().toLowerCase();
					const s = shifts.find(shift => shift.label.toLowerCase() === symbol)?.id;
					if (symbol && !s) {
						notice('Неизвестное обозначение смены.');
						return;
					}
					draft = draft.filter(
						(x) => !(x.user_id === b.dataset.uid && x.day === b.dataset.day),
					);
					if (s)
						draft.push({
							user_id: b.dataset.uid,
							day: b.dataset.day,
							shift: s,
						});
					draftDirty = true;
					storeLocalDraft();
					renderDraft();
				}),
		);
}
/* Загрузка справочников пользователей и периодов после входа. */
function periodPreferenceKey() {
	return 'waiter:period:' + new URL(config.url).hostname + ':' + me.id + ':' + activeBranch;
}
function localDraftKey(id = period()?.id) {
	return id && me?.role === 'admin' && activeBranch
		? 'waiter:draft:' + [config.url, me.id, activeBranch, id].join(':') : '';
}
function storeLocalDraft(id) {
	const key = localDraftKey(id);
	try {
		if (!key) return false;
		sessionStorage.setItem(key, JSON.stringify({ rows: draft, baseVersion: draftBaseVersion,
			periodSettingsRevision: generatedPeriodSettings?.id === period()?.id ? generatedPeriodSettings.revision : undefined }));
		return true;
	} catch {
		return false;
	}
}
function readLocalDraft() {
	try {
		const value = JSON.parse(sessionStorage.getItem(localDraftKey()));
		return value && Array.isArray(value.rows) ? value : null;
	} catch {
		return null;
	}
}
function discardLocalDraft() {
	try { sessionStorage.removeItem(localDraftKey()); } catch {}
}
function rememberPeriod() {
	const value = $('#periodSelect').value;
	if (me && value) {
		try { localStorage.setItem(periodPreferenceKey(), value); } catch {}
	}
}
async function refresh(options) {
	const epoch = sessionEpoch;
	const [directory, periodRows, departmentRows, rosterRows] = await Promise.all([
		db.rpc('branch_directory'),
		db.from('periods').select('*').order('start_date', { ascending: false }),
		me?.role === 'admin' ? db.from('departments').select('id,name').order('name') : null,
		me?.role === 'admin' ? db.rpc('manager_department_roster') : null,
	]);
	if (epoch !== sessionEpoch) return;
	const roster = new Map((rosterRows ? check(rosterRows) ?? [] : []).map(row => [row.user_id, row.department_id]));
	profiles = check(directory).map(p => ({...p, departmentId: roster.get(p.id), role:p.role === 'branch_admin' ? 'admin' : p.role}));
	branchDepartments = departmentRows ? check(departmentRows) ?? [] : [];
	const selector = $('#periodDepartment');
	const previousDepartment = selector.value;
	selector.replaceChildren(...branchDepartments.map(d => new Option(d.name, d.id)));
	if (branchDepartments.some(d => d.id === previousDepartment)) selector.value = previousDepartment;
	$('#periodDepartmentField').hidden = branchDepartments.length <= 1;
 if (me?.role === 'admin') {
		optionList($('#staffMembership'), profiles.filter(person => person.role === 'staff'), 'Выберите сотрудника');
		$('#branchRoster').replaceChildren(...profiles.map(person => {
			const item = document.createElement('li');
			item.textContent = person.name + (person.role === 'admin' ? ' · администратор' : ' · сотрудник');
			return item;
		}));
	}
	periods = check(periodRows);
	const departmentFilter = $('#activeDepartmentFilter');
	const previousFilter = departmentFilter.value;
	departmentFilter.replaceChildren(...branchDepartments.map(d => new Option(d.name, d.id)));
	if (branchDepartments.some(d => d.id === previousFilter)) departmentFilter.value = previousFilter;
	$('#activeDepartmentField').hidden = branchDepartments.length <= 1;
	const visiblePeriods = branchDepartments.length <= 1 ? periods :
		periods.filter(item => item.department_id === departmentFilter.value);
	let current = options?.initial ? '' : $('#periodSelect').value;
	if (!current && me) {
		try { current = localStorage.getItem(periodPreferenceKey()) || ''; } catch {}
	}
	if (options?.preserveEditor && draftDirty && current && !periods.some((p) => String(p.id) === current)) return;
	$('#periodSelect').innerHTML = visiblePeriods
		.map((p) =>
			renderTemplate('tpl-refresh-option', {
				periodId: p.id,
				name: esc(p.name),
				startDate: p.start_date,
				endDate: p.end_date,
			}),
		)
		.join('');
	if (visiblePeriods.some((p) => String(p.id) === current)) $('#periodSelect').value = current;
	else {
		const currentPeriod = visiblePeriods.find(
			(p) => p.start_date <= bishkekToday() && p.end_date >= bishkekToday(),
		);
		if (currentPeriod) $('#periodSelect').value = currentPeriod.id;
	}
	rememberPeriod();
	await loadPeriod(options);
}
/* Загрузка версий, назначений, пожеланий и черновика выбранного периода. */
let branchDepartments = [];
let periodRequest = 0;
let periodLoading = false, editorLoading = false;
let draftBaseVersion = null;
let editorPeriod = null;
let editorRequest = 0;
let homeDailyStale = true;

async function refreshHomeDaily() {
	const epoch = sessionEpoch;
	const daily = dailyScheduleReader();
	homeDailyStale = false;
	try {
		await Promise.all([renderToday({ daily }), portalModule('tasks') && loadTasks({ daily })]);
	} catch (error) {
		if (epoch === sessionEpoch) homeDailyStale = true;
		throw error;
	}
}

async function ensureScheduleEditor() {
	const p = period();
	if (me?.role !== 'admin' || !p || editorPeriod === p.id) return;
	const request = ++editorRequest;
	const epoch = sessionEpoch;
	const current = () => request === editorRequest && epoch === sessionEpoch && period()?.id === p.id;
	editorLoading = true;
	for (const id of ['generate', 'publish', 'saveDraft']) $('#' + id).disabled = true;
	try {
		const [available, saved, periodRules] = await Promise.all([
			db.from('availability').select('*').eq('period_id', p.id).then(check),
			db.from('schedule_drafts').select('*').eq('period_id', p.id).maybeSingle().then(check),
			db.rpc('period_settings', { p_period: p.id }).then(check),
			readStaffing().catch(() => null),
			readOperations().catch(() => null),
		]);
		if (!current()) return;
		prefs = available;
		periodPlanning = { id: p.id, days: periodRules?.settings?.days };
		editorPeriod = p.id;
		if (!draftDirty) {
			draft = saved?.rows.filter(row => profiles.some(person => person.id === row.user_id && person.role === 'staff')) || [];
			draftExists = Boolean(saved);
			generatedPeriodSettings = saved?.period_settings_revision == null ? undefined : { id: p.id, revision: saved.period_settings_revision };
		}
		if (draftExists) renderDraft();
	} finally {
		if (current()) {
			editorLoading = false;
			editorButtons();
		}
	}
}
function editorButtons() {
	const disabled = publishing || editorLoading || (Boolean(period()) && editorPeriod !== period().id);
	for (const id of ['generate', 'publish', 'saveDraft']) $('#' + id).disabled = disabled;
}

async function readPages(query, current) {
	const rows = [];
	const pageSize = 500;
	for (let offset = 0; current(); offset += pageSize) {
		const page = check(await query(offset, offset + pageSize - 1));
		rows.push(...page);
		if (page.length < pageSize) break;
	}
	return rows;
}

/* Scheduled refreshes update published data and leave the local editor alone. */
async function loadPeriod({ preserveEditor = false, daily = true } = {}) {
	const request = ++periodRequest;
	const p = period();
	if (!preserveEditor) $('#syncFeedback').hidden = true;
	const current = () => request === periodRequest && Boolean(me) && period()?.id === p?.id;
	const oldLatest = versions.find((v) => v.period_id === p?.id);
	const selected = $('#versionSelect').value;
	periodLoading = true;
	showPersonalScheduleState('Загружаем смены…');
	let readingSchedule = true;
	editorLoading = !preserveEditor;
	if (!preserveEditor) {
		editorPeriod = null;
		editorRequest++;
		editorButtons();
	}
	try {
		syncPeriodNavigation();
		if (!p) {
			if (!current()) return;
			dates = [];
			prefs = [];
			assigned = [];
			versions = [];
			archiveRows = [];
			$('#versionLabel').hidden = true;
			$('#versionSelect').replaceChildren();
			$('#scheduleGrid').replaceChildren();
			showPersonalScheduleState('График на выбранный период ещё не опубликован');
			readingSchedule = false;
			renderRequestState();
			if (!preserveEditor) {
				draft = [];
				draftDirty = false;
				draftExists = false;
				draftBaseVersion = null;
				$('#draftGrid').replaceChildren();
				$('#draftInfo').replaceChildren();
				renderAvailability();
			}
		} else {
			const start = dayAdd(p.start_date, -7), end = dayAdd(p.end_date, 7);
			const nearby = periods.filter(item => item.department_id === p.department_id && item.start_date <= end && item.end_date >= start);
			const [loadedVersions, loadedPrefs] = await Promise.all([
				readPages((from, to) => db.from('schedule_versions').select('*')
					.in('period_id', nearby.map(item => item.id))
					.order('id', { ascending: false }).range(from, to), current),
				preserveEditor ? prefs : me.role === 'staff' && p.requests_open
					? db.from('availability').select('*').eq('period_id', p.id).then(check) : [],
			]);
			if (!current()) return;

			const firstVersion = new Set();
			const relevantVersions = loadedVersions.filter(version => {
				const latest = !firstVersion.has(version.period_id);
				firstVersion.add(version.period_id);
				return latest || (me.role === 'admin' && version.period_id === p.id);
			});
			const rows = [];
			for (let startIndex = 0; startIndex < relevantVersions.length; startIndex += 100) {
				const ids = relevantVersions.slice(startIndex, startIndex + 100).map(version => version.id);
				rows.push(...await readPages((from, to) => db.from('assignments').select('*')
					.in('version_id', ids).gte('day', start).lte('day', end)
					.order('version_id', { ascending: true }).order('day', { ascending: true })
					.order('user_id', { ascending: true }).range(from, to), current));
				if (!current()) return;
			}
			const latestByPeriod = new Map();
			const periodByVersion = new Map();
			for (const version of loadedVersions) {
				if (!latestByPeriod.has(version.period_id)) latestByPeriod.set(version.period_id, version.id);
				periodByVersion.set(version.id, version.period_id);
			}
			const latestIds = new Set(latestByPeriod.values());
			dates = days(p);
			prefs = loadedPrefs;
			versions = loadedVersions;
			assigned = rows.filter((row) => latestIds.has(row.version_id))
				.map((row) => ({ ...row, period_id: periodByVersion.get(row.version_id) }));
			archiveRows = rows;

			const localVersions = versions.filter((v) => v.period_id === p.id);
			$('#versionLabel').hidden = me.role !== 'admin' || !localVersions.length;
			$('#versionSelect').innerHTML = localVersions.map((v, index) =>
				renderTemplate('tpl-load-period-option', {
					versionId: v.id, prefix: index ? '' : 'Актуальная — ',
					publishedAt: new Date(v.created_at).toLocaleString('ru-RU'),
				})).join('');
			if (preserveEditor && selected !== String(oldLatest?.id) &&
				localVersions.some((v) => String(v.id) === selected)) $('#versionSelect').value = selected;

			if (!preserveEditor) {
				const local = me.role === 'admin' ? readLocalDraft() : null;
				draft = local?.rows.filter((row) => profiles.some((p) => p.id === row.user_id && p.role === 'staff')) || [];
				draftDirty = Boolean(local);
				draftExists = draftDirty;
				draftBaseVersion = local ? local.baseVersion : localVersions[0]?.id ?? null;
				generatedPeriodSettings = local && 'periodSettingsRevision' in local ? { id: p.id, revision: local.periodSettingsRevision } : undefined;
				$('#draftGrid').replaceChildren();
				$('#draftInfo').replaceChildren();
				if (draftExists) renderDraft();
				renderAvailability();
			} else if (draftDirty && draftBaseVersion !== (localVersions[0]?.id ?? null)) {
				$('#syncFeedback').textContent = 'График обновился. Несохранённый черновик остаётся в редакторе.';
				$('#syncFeedback').hidden = false;
			}
			renderSchedule();
			readingSchedule = false;
			renderRequestState();
			if (!preserveEditor && visibleAdminView('schedule')) await ensureScheduleEditor();
		}
		if (daily && current()) {
			await refreshHomeDaily();
		}
	} catch (error) {
		if (current() && readingSchedule) {
			showPersonalScheduleState('Не удалось загрузить смены. Проверьте соединение и попробуйте ещё раз.', true);
			if (me.role === 'staff' && !preserveEditor) return;
		}
		throw error;
	} finally {
		if (request === periodRequest) {
			periodLoading = false;
			editorLoading = false;
			editorButtons();
			queuePortalSync();
		}
	}
}

/* Права и доступность формы пожеланий по статусу сбора. */
function renderRequestState() {
	let p = period();
	$('#adminRequestStatus').textContent = !p
		? 'Выберите период.'
		: p.requests_open
			? 'Сбор заявок открыт.'
			: 'Сбор заявок закрыт.';
	$('#toggleRequests').textContent = p?.requests_open
		? 'Закрыть сбор заявок'
		: 'Открыть сбор заявок';
	$('#toggleRequests').disabled = !p;
}
$('#toggleRequests').onclick = run(async () => {
	let p = period();
	if (!p) return;
	check(
		await db
			.from('periods')
			.update({
				requests_open: !p.requests_open,
			})
			.eq('id', p.id),
	);
	p.requests_open = !p.requests_open;
	renderRequestState();
	renderAvailability();
	notice(p.requests_open ? 'Сбор заявок на смены открыт.' : 'Сбор заявок на смены закрыт.');
});

// Реализация назначается в блоке зон до запуска авторизации.
let renderToday;
function showPersonalScheduleState(message, retry = false) {
	const status = $('#myScheduleStatus');
	status.textContent = message;
	status.hidden = !message;
	$('#mySchedule').hidden = !!message;
	$('#myScheduleLegend').hidden = !!message;
	$('#retryMySchedule').hidden = !retry;
}
$('#retryMySchedule').onclick = run(() => loadPeriod());
/* Отображение выбранной публикации и личного календаря сотрудника. */
function renderSchedule() {
	let id = Number($('#versionSelect').value);
	let latest = versions.find((v) => v.period_id === period()?.id);
	// Админ может просматривать версии, официант видит только актуальную.
let chosen =
	me.role === 'admin'
		? versions.find((v) => v.id === id && v.period_id === period()?.id) || latest
		: latest;
	let rows = chosen ? archiveRows.filter((x) => x.version_id === chosen.id) : [];
	$('#publishedInfo').textContent = chosen
		? 'Опубликован: ' + new Date(chosen.created_at).toLocaleString('ru-RU')
		: 'График ещё не опубликован.';
	const historicalStaffing = chosen?.staffing_snapshot ??
		(activeBranch === 'b4000000-0000-4000-8000-000000000004' ? b4HistoricalStaffing : null);
	$('#scheduleGrid').innerHTML = chosen
		? table(rows, false, historicalStaffing, chosen.service_snapshot)
		: renderTemplate('tpl-render-schedule-p');
	let mine = latest
		? archiveRows
				.filter((x) => x.version_id === latest.id && x.user_id === me.id)
				.sort((a, b) => a.day.localeCompare(b.day))
		: [];
	if (!mine.length) {
		showPersonalScheduleState(latest?.venue_closed ? 'Заведение закрыто на весь выбранный период.' : latest ? 'У вас нет назначенных смен на выбранный период' :
			'График на выбранный период ещё не опубликован');
		return;
	}
	showPersonalScheduleState('');
	$('#mySchedule').innerHTML = renderTemplate('tpl-render-schedule-div-2', {
				days: dates
					.map((d) => {
						let x = mine.find((r) => r.day === d);
						const shift = latest.service_snapshot?.shifts.find(item => item.id === x?.shift);
						let today = bishkekToday();
						let isPast = d < today;
						let isToday = !!x && d === today;
						let next = mine.find((r) => r.day > today);
						let isNext = !!x && next?.day === d;
						let marker = isToday ? 'Сегодня' : isNext ? 'Ближайшая' : '';
						return renderTemplate('tpl-render-schedule-div', {
							hasShift: x ? 'has-shift' : '',
							isPast: isPast ? 'is-past' : '',
							isToday: isToday ? 'is-today' : '',
							isNext: isNext ? 'is-next' : '',
							dateLabel: esc(label(d)),
							shiftName: x ? esc(shift ? branchScheduling.shiftLabel(shift) : x.shift) : 'выходной',
							markerLabel: marker ? ', ' + marker : '',
							date: esc(label(d)),
							shift: x ? esc(shift?.label || x.shift.toUpperCase()) : '—',
							marker: marker
								? renderTemplate('tpl-render-schedule-span', {
										marker: marker,
									})
								: '',
						});
					})
					.join(''),
			});
}
$('#versionSelect').onchange = renderSchedule;
$('#editPublished').onclick = () => {
	if (!period()) return;
	if (
		(draftDirty || draftExists) &&
		!confirm('Заменить текущий черновик копией опубликованного графика?')
	)
		return;
	draftBaseVersion = versions.find((v) => v.period_id === period()?.id)?.id ?? null;
	draft = assigned
		.filter(
			(x) =>
				x.period_id === period().id &&
				profiles.some((p) => p.id === x.user_id && p.role === 'staff'),
		)
		.map(({ user_id, day, shift }) => ({
			user_id,
			day,
			shift,
		}));
	if (!draft.length) {
		notice('Сначала опубликуйте график или составьте новый.');
		return;
	}
	draftDirty = true;
	storeLocalDraft();
	renderDraft();
	notice('Актуальный график скопирован в черновик.');
};
/* Проверка конфигурации Supabase и восстановление авторизованной сессии. */
let authStorageKey;
const portalTopics = ['catalog', 'schedule', 'tasks', 'zones'];
const portalRevisions = new Map();
const pendingTopics = new Set();
let authCheck, authAgain = false, authTimer, healthTimer, syncTimer, portalChannel;
let syncRunning = false;
let sessionEpoch = 0;
let exitingSession = false;
let authRetryDelay = 2000, authFailures = 0, activeBishkekDate;

function displayLogin(message) {
	$('#tenantControls').hidden = true;
	$('#profileView').hidden = true;
	$('#accountMenu').open = false;
	$('#profileForm').reset();
	$('#profileAccess').replaceChildren();
	showLoginForm();
	$('#directJoin').hidden = true;
	$('#workspacePending').hidden = true;
	$('#sessionStatus').hidden = true;
	$('#app').hidden = true;
	$('#login').hidden = false;
	void renderPublicRoute();
	$('#password').value = '';
	const savedNotice = sessionStorage.getItem('portal:auth-notice');
	sessionStorage.removeItem('portal:auth-notice');
	if (message || savedNotice) notice(message || savedNotice);
}

function stopSession(message) {
	activeBranch=tenantUser=tenantRole=''; supportReady=false;
	resolvedWorkspaceSlug = '';
	tenantData = null;
	$('#managementView').hidden = true;
	$('#managementView').replaceChildren();
	sessionEpoch++;
	resetNotifications();
	periodRequest++;
	homeDailyStale = true;
	clearTimeout(authTimer);
	clearTimeout(syncTimer);
	clearInterval(healthTimer);
	if (portalChannel) {
		void db.removeChannel(portalChannel);
		portalChannel = null;
	}
	pendingTopics.clear();
	portalRevisions.clear();
	activeBishkekDate = null;
	me = null;
	profiles = [];
	periods = [];
	versions = [];
	assigned = [];
	archiveRows = [];
	draft = [];
	draftDirty = false;
	draftExists = false;
	draftBaseVersion = null;
	prefs = [];
	availabilityDirty = false;
	$('#tenantControls').hidden = true;
	$('#supportBanner').hidden = true;
	displayLogin(message);
}

function expireSession(message) {
	const hadPortal = Boolean(me);
	stopSession(message);
	localStorage.removeItem(authStorageKey);
	if (hadPortal) {
		sessionStorage.setItem('portal:auth-notice', message || 'Войдите в портал снова.');
		location.reload();
	}
}

function showSessionStatus(text) {
	$('#sessionMessage').textContent = text;
	$('#sessionStatus').hidden = false;
	$('#login').hidden = true;
	$('#app').hidden = true;
}

function usableSessionResponse(result) {
	if (!result.error) return true;
	const code = result.error.code;
	if ([401, 403].includes(result.error.status ?? result.status) ||
		['session_not_found', 'refresh_token_not_found', 'refresh_token_already_used', 'user_banned'].includes(code))
		return false;
	throw result.error;
}

async function readPortalRevisions() {
	const epoch = sessionEpoch;
	if (me?.role !== 'admin') {
		for (const topic of portalTopics) pendingTopics.add(topic);
		return;
	}
	const rows = check(await db.from('branch_revisions').select('topic,revision').eq('branch_id',activeBranch)) || [];
	if (epoch !== sessionEpoch) return;
	for (const row of rows) {
		if (!portalTopics.includes(row.topic)) continue;
		const revision = Number(row.revision);
		if (revision > (portalRevisions.get(row.topic) ?? -1)) {
			portalRevisions.set(row.topic, revision);
			pendingTopics.add(row.topic);
		}
	}
}

function queuePortalSync(delay = 350) {
	if (!me || !navigator.onLine || document.hidden || syncTimer || syncRunning || !pendingTopics.size)
		return;
	syncTimer = setTimeout(() => {
		syncTimer = null;
		void flushPortalSync();
	}, delay);
}

async function flushPortalSync() {
	if (!me || !navigator.onLine || document.hidden || !pendingTopics.size) return;
	if (publishing || periodLoading) {
		// The normal foreground operation flushes the queue on completion.
		return;
	}
	const epoch = sessionEpoch;
	const topics = new Set(pendingTopics);
	pendingTopics.clear();
	syncRunning = true;
	let failed = false;
	try {
		const schedule = topics.has('catalog') || topics.has('schedule');
		if (topics.has('catalog')) await refresh({ preserveEditor: true, daily: false });
		else if (schedule) await loadPeriod({ preserveEditor: true, daily: false });
		if (epoch !== sessionEpoch) return;
		const jobs = [];
		const daily = dailyScheduleReader();
		const tasks = portalModule('tasks') && (schedule || topics.has('tasks'));
		const zones = schedule || topics.has('zones');
		if ($('#dashboard').hidden || $('#app').hidden) {
			if (tasks || zones) homeDailyStale = true;
		} else {
			if (tasks) jobs.push(loadTasks({ preserveEditor: true, daily }));
			if (zones) jobs.push(renderToday({ propagate: true, daily }));
		}
		await Promise.all(jobs);
		if (epoch !== sessionEpoch) return;
		if (schedule || topics.has('tasks')) document.dispatchEvent(new Event('portal:remote-tasks'));
		if (schedule || topics.has('zones')) document.dispatchEvent(new Event('portal:remote-zones'));
	} catch {
		failed = true;
		if (epoch === sessionEpoch) for (const topic of topics) pendingTopics.add(topic);
	} finally {
		syncRunning = false;
		// The next heartbeat, reconnect or signal retries a failed refresh.
		if (!failed || epoch !== sessionEpoch) queuePortalSync();
	}
}

function startPortalSync() {
	if (!portalChannel && typeof db.channel === 'function') {
		const channel = db.channel('portal-revisions:'+activeBranch);
		portalChannel = channel;
		if (activeBranch && me?.role === 'admin') channel.on('postgres_changes', {
			event: 'UPDATE', schema: 'public', table: 'branch_revisions', filter:'branch_id=eq.'+activeBranch,
		}, ({ new: row }) => {
			if (channel !== portalChannel || !portalTopics.includes(row.topic)) return;
			const revision = Number(row.revision);
			if (revision <= (portalRevisions.get(row.topic) ?? -1)) return;
			portalRevisions.set(row.topic, revision);
			pendingTopics.add(row.topic);
			if (row.topic === 'catalog') scheduleAuthCheck();
			else queuePortalSync();
		});
		channel.on('postgres_changes', {
			event: '*', schema: 'public', table: 'portal_notifications', filter: 'recipient=eq.' + tenantUser,
		}, () => {
			if (channel !== portalChannel) return;
			if (!me) scheduleAuthCheck();
			queueNotificationRefresh();
		}).subscribe((status) => {
			if (channel === portalChannel && status === 'SUBSCRIBED') scheduleAuthCheck();
		});
	}
	if (!healthTimer) healthTimer = setInterval(scheduleAuthCheck, 60000);
}

async function reconcileSession() {
	const epoch = sessionEpoch;
	if (!navigator.onLine) {
		if (!me) showSessionStatus('Восстановим вход, когда появится интернет.');
		return;
	}
	try {
		const result = await db.auth.getSession();
		if (epoch !== sessionEpoch || exitingSession) return;
		if (!usableSessionResponse(result) || !result.data?.session) {
			if (me) expireSession();
			else displayLogin();
			return;
		}
		const { user } = result.data.session;
		const moderatorInvite = routeInvite('moderator-invite') || user.user_metadata?.moderator_invite;
		if (moderatorInvite && !checkedModeratorInvites.has(user.id + ':' + moderatorInvite)) {
			const result = await db.rpc('accept_moderator_invite', { token: moderatorInvite });
			if (epoch !== sessionEpoch) return;
			checkedModeratorInvites.add(user.id + ':' + moderatorInvite);
			if (result.error) notice('Приглашение: ' + result.error.message);
			else if (result.data !== null) {
				const hash = result.data ? workspaceHash(result.data, 'moderator') : '#/organization';
				if (me || tenantData) {
					location.hash = hash;
					return;
				}
				history.replaceState(null, '', location.pathname + location.search + hash);
			}
		}
		const invitation = adminInviteFromRoute() || user.user_metadata?.admin_invite;
		if (invitation && !checkedAdminInvites.has(user.id + ':' + invitation)) {
			const result = await db.rpc('accept_branch_admin_invite', { token: invitation });
			if (epoch !== sessionEpoch) return;
			checkedAdminInvites.add(user.id + ':' + invitation);
			if (result.error) notice('Приглашение: ' + result.error.message);
			else if (result.data) {
				if (tenantData && activeBranch !== result.data && switchBranch(user.id, result.data)) return;
				localStorage.setItem(prefKey(user.id), result.data);
			}
			if (adminInviteFromRoute()) history.replaceState(null, '', location.pathname + location.search + '#/home');
		}
		const role = await resolveTenant(user, epoch);
		if (!role || epoch !== sessionEpoch) return;
		const profile = await db.from('profiles').select('id,name').eq('id', user.id).maybeSingle();
		if (epoch !== sessionEpoch || exitingSession) return;
		if (!usableSessionResponse(profile) || !profile.data) {
			expireSession('Доступ к порталу отозван или заявка ещё не одобрена.');

			return;
		}
		authRetryDelay = 2000;
		authFailures = 0;
		const portalProfile = { ...profile.data, role };
		if (!me || me.id !== portalProfile.id || me.role !== portalProfile.role) {
			if (me) {
				location.reload();
				return;
			}
			await enter(portalProfile);
		} else {
			await readPortalRevisions();
			const today = bishkekToday();
			if (today !== activeBishkekDate) {
				activeBishkekDate = today;
				pendingTopics.add('tasks');
				pendingTopics.add('zones');
			}
		}
		queuePortalSync();
	} catch {
		if (exitingSession) return;
		if (!me) showSessionStatus('Не удалось проверить сессию. Повторим при восстановлении связи.');
		const delay = authRetryDelay;
		authRetryDelay = Math.min(delay * 2, 60000);
		if (!me && ++authFailures <= 4 && navigator.onLine && !document.hidden) scheduleAuthCheck(delay);
	}
}

function scheduleAuthCheck(delay = 0) {
	if (!db || exitingSession || document.hidden) return;
	if (authCheck) {
		if (!delay) authAgain = true;
		else {
			clearTimeout(authTimer);
			authTimer = setTimeout(scheduleAuthCheck, delay);
		}
		return;
	}
	clearTimeout(authTimer);
	authTimer = setTimeout(() => {
		authCheck = reconcileSession().finally(() => {
			authCheck = null;
			if (authAgain) {
				authAgain = false;
				scheduleAuthCheck();
			}
		});
	}, delay);
}

async function init() {
	if (!config?.url?.startsWith('https://') || !config.anonKey || config.anonKey.startsWith('YOUR_')) {
		displayLogin('Подключение к Supabase не настроено.');
		$('#loginForm button').disabled = true;
		return;
	}
	if (!window.supabase) {
		showSessionStatus('Подключение к Supabase недоступно. Проверьте интернет.');
		$('#retrySession').onclick = () => location.reload();
		window.addEventListener('online', () => location.reload(), { once: true });
		return;
	}
	authStorageKey = 'sb-' + new URL(config.url).hostname.split('.')[0] + '-auth-token';
	db = window.supabase.createClient(config.url, config.anonKey, {
		global: { fetch: (url, options={}) => {
			const headers = new Headers(options.headers);
			if (activeBranch && String(url).startsWith(config.url + '/rest/v1/')) headers.set('x-branch-id', activeBranch);
			return fetch(url, {...options,headers});
		} },
		auth: { persistSession: true, autoRefreshToken: true, storageKey: authStorageKey },
	});
	db.auth.onAuthStateChange?.((event) => {
		if (event === 'SIGNED_OUT') {
			if (!exitingSession) expireSession();
		} else if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION') {
			scheduleAuthCheck();
		}
	});
	$('#retrySession').onclick = () => scheduleAuthCheck();
	window.addEventListener('online', () => { authFailures = 0; scheduleAuthCheck(); });
	window.addEventListener('pageshow', (event) => { if (event.persisted) scheduleAuthCheck(); });
	window.addEventListener('storage', (event) => {
		if (event.key === authStorageKey && !event.newValue && me) expireSession();
	});
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) scheduleAuthCheck();
	});
	scheduleAuthCheck();
}

/* Called only after the server confirms that the current session can read its profile. */
async function enter(profile) {
	const epoch = sessionEpoch;
	showSessionStatus('Загружаем данные портала…');
	me = profile;
	$('#account').textContent = me.name;
	$('#account').title = me.name;
	$('#adminTab').hidden = me.role !== 'admin';
	$('#myShiftsCard').hidden = me.role !== 'staff';
	try {
		pendingTopics.clear();
		activeBishkekDate = bishkekToday();
		const route = portalRoute();
		const daily = !(me.role === 'admin' && route.startsWith('admin/')) &&
			route !== 'platform' && route !== 'organization';
		await Promise.all([readPortalRevisions(), readOperations().catch(() => null), refresh({ initial: true, daily })]);
		if (epoch !== sessionEpoch) return;
		if (currentOperations() && me.role === 'staff' && period()?.requests_open && !availabilityDirty) renderAvailability();
		$('#sessionStatus').hidden = true;
		$('#app').hidden = false;
		startPortalSync();
		void applyPortalRoute();
	} catch (error) {
		if (epoch === sessionEpoch) me = null;
		throw error;
	}
}

/* Обёртка обработчиков: ошибки показываются в уведомлении и консоли. */
function run(fn) {
	return async (e) => {
		try {
			await fn(e);
		} catch (err) {
			notice('Ошибка: ' + (err.message || err));
		}
	};
}
const checkedAdminInvites = new Set();
const checkedModeratorInvites = new Set();
function routeInvite(kind) {
	const [action, token, extra] = portalRoute().split('/');
	return action === kind && !extra && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(token || '')
		? token : '';
}
function adminInviteFromRoute() { return routeInvite('invite'); }
async function openRegistrationForm(slug = '') {
	const isAdminInvite = Boolean(adminInviteFromRoute() || routeInvite('moderator-invite'));
	if (!slug && !isAdminInvite && !routeInvite('join')) return showLoginForm();
	$('#authTitle').textContent = 'Регистрация';
	$('#registerName').required = !slug;
	$('#registerName').closest('label').hidden = !!slug;
	$('#workspaceFields').hidden = !slug;
	$('#confirmRegisterLabel').hidden = !slug || !!tenantUser;
	$('#confirmRegister').required = !!slug && !tenantUser;
	for (const id of ['registerSurname', 'registerGivenName', 'registerGender', 'registerBranch']) {
		$('#' + id).required = !!slug;
	}
	for (const id of ['registerEmail', 'registerPassword']) {
		$('#' + id).required = !tenantUser;
		$('#' + id).closest('label').hidden = !!tenantUser;
	}
	$('#registerSubmit').textContent = isAdminInvite ? 'Создать аккаунт' : 'Отправить заявку';
	$('#showLogin').textContent = tenantUser ? 'Вернуться в портал' : 'Вернуться ко входу';
	$('#loginForm').hidden = true;
	$('#showRegister').hidden = true;
	$('#registerForm').hidden = false;
	$('#registerSubmit').disabled = !!slug;
	const availability = $('#registrationAvailability');
	availability.hidden = !slug;
	if (slug) {
		availability.textContent = 'Загружаем филиалы…';
		optionList($('#registerBranch'), [], 'Выберите филиал');
		const visit = routeVisit;
		try {
			const branches = check(await db.rpc('workspace_registration_branches', { requested_slug: slug }));
			if (visit !== routeVisit || $('#registerForm').hidden) return;
			optionList($('#registerBranch'), branches, 'Выберите филиал');
			availability.textContent = branches.length ? '' : 'В этой организации пока нет филиалов с открытой регистрацией.';
			availability.hidden = !!branches.length;
			$('#registerSubmit').disabled = !branches.length;
		} catch {
			if (visit === routeVisit) availability.textContent = 'Не удалось загрузить филиалы. Откройте форму ещё раз.';
		}
	}
}
function showLoginForm() {
	$('#authTitle').textContent = 'Вход';
	$('#registerForm').hidden = true;
	$('#loginForm').hidden = false;
	$('#showRegister').hidden = !(decodePortalRoute().slug || adminInviteFromRoute() || routeInvite('moderator-invite') || routeInvite('join'));
}
$('#showRegister').onclick = run(() => {
	const { slug } = decodePortalRoute();
	if (slug) navigatePortal('register');
	else return openRegistrationForm();
});
$('#showLogin').onclick = () => {
	if (tenantUser && decodePortalRoute().slug) navigatePortal(me ? 'home' : '');
	else if (decodePortalRoute().slug) navigatePortal('login');
	else showLoginForm();
};
$('#returnFromApplications').onclick = () => navigatePortal('home');
$('#registerForm').onsubmit = run(async (e) => {
	e.preventDefault();
	const { slug } = decodePortalRoute();
	const name = $('#registerName').value.trim();
	const branchInvite = routeInvite('join');
	if (!slug && !(branchInvite || adminInviteFromRoute() || routeInvite('moderator-invite'))) return showLoginForm();
	if (!slug && name.length < 2) throw Error('Введите имя и фамилию.');
	const password = $('#registerPassword').value;
	const workspaceApplication = slug ? {
		slug, branch_id: $('#registerBranch').value,
		surname: $('#registerSurname').value.trim(), given_name: $('#registerGivenName').value.trim(),
		patronymic: $('#registerPatronymic').value.trim(), gender: $('#registerGender').value,
		phone: formattedPortalPhone($('#registerPhone').value),
	} : null;
	if (workspaceApplication && tenantUser) {
		check(await db.rpc('apply_to_workspace', { payload: workspaceApplication }));
		navigatePortal('');
		return;
	}
	if (slug && password !== $('#confirmRegister').value) throw Error('Пароли не совпадают.');
	$('#registerPassword').value = '';
	$('#confirmRegister').value = '';
	const adminInvite = adminInviteFromRoute();
	const moderatorInvite = routeInvite('moderator-invite');
	let result = await db.auth.signUp({
		email: $('#registerEmail').value.trim(),
		password,
		options: {
			data: workspaceApplication ? { workspace_application: workspaceApplication } : {
				...(moderatorInvite ? { moderator_invite: moderatorInvite } :
					adminInvite ? { admin_invite: adminInvite } : { branch_invite: branchInvite }),
				name,
			},
		},
	});
	check(result);
	const confirmed = Boolean(result.data.session);
	if (confirmed) await db.auth.signOut({ scope: 'local' });
	if (slug) navigatePortal('login');
	else showLoginForm();
	if (confirmed) {
		notice(adminInvite || moderatorInvite
			? 'Аккаунт создан. Войдите, чтобы принять приглашение.'
			: 'Аккаунт создан. Войдите, чтобы проверить статус заявки.');
		return;
	}
	notice(
		adminInvite || moderatorInvite ? 'Подтвердите почту по ссылке из письма и войдите в аккаунт.' :
		'Проверьте письмо для подтверждения почты. Если аккаунт уже существует, войдите и откройте ссылку регистрации снова.',
	);
});
/* Заявки регистрации и действия администратора по выдаче доступа. */
async function loadRegistrationRequests() {
	if (me?.role !== 'admin') return;
	const epoch = sessionEpoch;
	let requests = check(
		await db.from('registration_requests').select('*').order('created_at', {
			ascending: false,
		}),
	);
	if (epoch !== sessionEpoch) return;
	$('#registrationCount').textContent = requests.length;
	let el = $('#registrationRequests');
	el.innerHTML = requests.length
		? requests
				.map((x) =>
					renderTemplate('tpl-load-registration-requests-div', {
						name: esc(x.name),
						email: esc(x.email),
						approveUserId: x.user_id,
					}),
				)
				.join('')
		: renderTemplate('tpl-load-registration-requests-p');
	for (const row of el.querySelectorAll('.request-row')) {
		const department = row.querySelector('[data-approval-department]');
		department.hidden = branchDepartments.length <= 1;
		department.querySelector('select').replaceChildren(...branchDepartments.map(d => new Option(d.name, d.id)));
		row.querySelector('[data-approval-title]').hidden = branchDepartments.length === 0;
	}
	el.querySelectorAll('[data-approve]').forEach(
		(b) =>
			(b.onclick = run(async () => {
				if (!confirm('Одобрить заявку официанта?')) return;
				b.disabled = true;
				try {
					const row = b.closest('.request-row');
					const title = row.querySelector('[data-approval-title] input').value.trim();
					const department = row.querySelector('[data-approval-department] select').value;
					if (department && !title) throw Error('Укажите должность сотрудника.');
					if (department) {
						check(await db.rpc('approve_department_registration', {
							p_user: b.dataset.approve, p_department: department, p_title: title,
						}));
					} else check(await db.rpc('approve_registration', { p_user: b.dataset.approve, p_role: 'staff' }));
					await loadRegistrationRequests();
					await refresh({ preserveEditor: true });
					notice('Заявка одобрена.');
				} finally {
					b.disabled = false;
				}
			})),
	);
	el.querySelectorAll('[data-reject]').forEach(button => {
		button.onclick = run(async () => {
			if (!confirm('Отклонить заявку?')) return;
			button.disabled = true;
			try {
				check(await db.rpc('reject_registration', { p_user: button.dataset.reject }));
				await loadRegistrationRequests();
			} finally {
				button.disabled = false;
			}
		});
	});
}
$('#revokeStaff').onsubmit = run(async event=>{
 event.preventDefault();
 const uid=$('#staffMembership').value;
 if(!uid || !confirm('Отозвать доступ сотрудника к этому филиалу?'))return;
 check(await db.rpc('revoke_staff',{uid}));
 await refresh({preserveEditor:true});
 document.dispatchEvent(new Event('portal:view-employees'));
 notice('Доступ сотрудника к филиалу отозван.');
});
$('#issueInvite').onclick = run(async () => {
	const token = check(await db.rpc('issue_branch_invite'));
	const url = new URL(location.pathname, location.origin);
	url.hash = '/join/' + token;
	const input = document.createElement('input');
	input.readOnly = true;
	input.value = url.href;
	input.setAttribute('aria-label', 'Ссылка-приглашение сотрудника');
	$('#issuedInvite').replaceChildren(input);
	input.select();
});
$('#refreshRequests').onclick = run(loadRegistrationRequests);
function formattedPortalPhone(value) {
	const phone = value.trim().replace(/[ ()-]/g, '');
	if (!phone) return '';
	if (/^0?\d{9}$/.test(phone)) return '+996' + phone.slice(-9);
	if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw Error('Введите телефон с кодом страны, например +996 555 123 456.');
	return phone;
}
let profileReturn;
$('#openProfile').onclick = () => {
	if (portalRoute() !== 'home/profile') profileReturn = portalRoute() || (me ? 'home' : '');
	$('#accountMenu').open = false;
	navigatePortal('home/profile');
};
$('#profileBack').onclick = () => navigatePortal(profileReturn ??
	(tenantData.platform_admin ? 'platform' : !me && tenantData.organizations.some(org => org.moderator) ? 'organization' : 'home'));
for (const menu of [$('#accountMenu'), $('#notificationCenter')]) {
	menu.addEventListener('toggle', () => {
		if (menu.open) {
			const other = menu.id === 'accountMenu' ? $('#notificationCenter') : $('#accountMenu');
			other.open = false;
		}
	});
	document.addEventListener('click', event => { if (menu.open && !menu.contains(event.target)) menu.open = false; });
	menu.addEventListener('keydown', event => {
		if (event.key === 'Escape' && menu.open) {
			menu.open = false;
			menu.querySelector('summary').focus();
		}
	});
}
$('#loginForm').onsubmit = run(async (e) => {
	e.preventDefault();
	const password = $('#password').value;
	$('#password').value = '';
	check(await db.auth.signInWithPassword({ email: $('#email').value, password }));
	showSessionStatus('Проверяем доступ к порталу…');
	scheduleAuthCheck();
});
$('#logout').onclick = run(async () => {
	exitingSession = true;
	stopSession();
	try {
		await db.auth.signOut({ scope: 'local' });
	} finally {
		localStorage.removeItem(authStorageKey);
		location.reload();
	}
});
$('#dashboardButton').onclick = () => navigatePortal('home');
$('#adminTab').onclick = () => navigatePortal('admin/schedule');
let selectedPeriod = '';
$('#periodSelect').addEventListener('focus', () => {
	selectedPeriod = $('#periodSelect').value;
});
$('#periodSelect').onchange = run(async () => {
	if (draftDirty && !storeLocalDraft(selectedPeriod)) {
		notice('Не удалось сохранить черновик для перехода. Сохраните его в редакторе.');
		$('#periodSelect').value = selectedPeriod;
		syncPeriodNavigation();
		return;
	}
	rememberPeriod();
	await loadPeriod({ daily: false });
	if (visibleAdminView('tasks')) syncTaskEditorDate();
	selectedPeriod = $('#periodSelect').value;
});
window.addEventListener('beforeunload', (e) => {
	if (draftDirty && !storeLocalDraft()) {
		e.preventDefault();
		e.returnValue = '';
	}
});
$('#saveAvailability').onclick = run(async () => {
	if (!confirm('Сохранить и отправить график? Пустые дни будут выходными.')) return;
	let rows = [];
	document.querySelectorAll('.day').forEach((el) => {
		let v = [...el.querySelectorAll('input:checked')].map((i) => i.value);
		let c = el.querySelector('select')?.value || (v.includes('d')
			? 'day'
			: v.includes('m') && v.includes('v')
				? 'both'
				: v.includes('m')
					? 'morning'
					: v.includes('v')
						? 'evening'
						: 'off');
		if (c)
			rows.push({
				period_id: period().id,
				user_id: me.id,
				day: el.dataset.day,
				choice: c,
			});
	});
	if (
		rows.every((x) => x.choice === 'off') &&
		!confirm('Все дни оставлены пустыми и будут отмечены выходными. Сохранить?')
	)
		return;
	let button = $('#saveAvailability');
	button.disabled = true;
	let started = Date.now();
	try {
		check(
			await db.from('availability').upsert(rows, {
				onConflict: 'period_id,user_id,day',
			}),
		);
		prefs = check(await db.from('availability').select('*').eq('period_id', period().id));
		let remaining = Math.max(0, 500 - (Date.now() - started));
		if (remaining) await new Promise((resolve) => setTimeout(resolve, remaining));
		renderAvailability();
		document.querySelector('.availability-details').open = false;
		notice('Пожелания отправлены');
	} catch (err) {
		button.disabled = false;
		throw err;
	}
});
$('#periodForm').onsubmit = run(async (e) => {
	e.preventDefault();
	if (
		draftDirty &&
		!confirm('Есть несохранённые правки черновика. Создать период без сохранения?')
	)
		return;
	let a = $('#start').value,
		b = $('#end').value;
	if (b < a || b > dayAdd(a, 30)) throw Error('Период должен быть от 1 до 31 дня.');
	const department = $('#periodDepartment').value;
	let overlaps = periods.some(p => (!department || p.department_id === department) && a <= p.end_date && b >= p.start_date);
	if (overlaps) throw Error('Периоды не должны пересекаться.');
	const createdId = department ? check(await db.rpc('create_department_period', {
		p_department: department, p_name: $('#periodName').value.trim(), p_start: a, p_end: b,
	})) : null;
	let x = createdId ? { id: createdId } : check(
		await db
			.from('periods')
			.insert({
				name: $('#periodName').value.trim(),
				start_date: a,
				end_date: b,
			})
			.select()
			.single(),
	);
	if (department) $('#activeDepartmentFilter').value = department;
	await refresh();
	$('#periodSelect').value = x.id;
	rememberPeriod();
	await loadPeriod();
	notice('Период создан.');
});
$('#generate').onclick = run(async () => {
	if (editorLoading) return;
	const periodId = period()?.id;
	const epoch = sessionEpoch;
	if (!periodId) throw Error('Сначала создайте период.');
	await Promise.all([readStaffing(), readOperations()]);
	if (epoch !== sessionEpoch || period()?.id !== periodId || editorLoading) return;
	const operations = currentOperations();
	if (!currentStaffing() && !operations) throw Error('Укажите потребность и типы смен в настройках филиала.');
	if ((draftDirty || draftExists) && !confirm('Заменить текущий черновик новым?')) return;
	const planning = operations ?? branchScheduling.configuration(true);
	if (!planning.shifts.some(shift => shift.active) || !planning.intervals.length) {
		throw Error('Добавьте рабочие интервалы и активные типы смен.');
	}
	const settings = check(await db.rpc('period_settings', { p_period: periodId }));
	if (epoch !== sessionEpoch || period()?.id !== periodId || editorLoading) return;
	periodPlanning = { id: periodId, days: settings?.settings?.days };
	const best = branchScheduling.plan({ ...planningInput(planning), daySettings: periodPlanning.days });
	generatedPeriodSettings = { id: periodId, revision: settings?.revision ?? null };
	draftBaseVersion = versions.find((v) => v.period_id === period()?.id)?.id ?? null;
	draft = best;
	draftDirty = true;
	storeLocalDraft();
	renderDraft();
	notice('Черновик составлен. Проверьте его и исправьте при необходимости.');
});
$('#saveDraft').onclick = run(async () => {
	if (editorLoading) return;
	const id = period()?.id;
	if (!id) throw Error('Сначала выберите период.');
	const epoch = sessionEpoch;
	const key = localDraftKey(id);
	const snapshot = JSON.stringify(draft);
	const pending = sessionStorage.getItem(key);
	check(
		await db.from('schedule_drafts').upsert(
			{
				period_id: id,
				rows: JSON.parse(snapshot),
				period_settings_revision: generatedPeriodSettings?.id === id ? generatedPeriodSettings.revision : null,
				updated_at: new Date().toISOString(),
			},
			{
				onConflict: 'period_id',
			},
		),
	);
	if (sessionStorage.getItem(key) === pending) sessionStorage.removeItem(key);
	if (epoch !== sessionEpoch || id !== period()?.id || JSON.stringify(draft) !== snapshot) return;
	draftDirty = false;
	draftExists = true;
	notice('Черновик сохранён.');
});
let publishing = false;
let generatedPeriodSettings;
let periodPlanning;
function lockPublication(locked) {
	publishing = locked;
	for (const id of [
		'publish',
		'generate',
		'saveDraft',
		'editPublished',
		'periodSelect',
		'adminPeriodSelect',
	])
		$('#' + id).disabled = locked;
	document.querySelectorAll('[data-period-step]').forEach((b) => (b.disabled = locked));
	if (!locked) { syncPeriodNavigation(); queuePortalSync(); }
}
function publicationStorageKey(periodId) {
	return 'schedule:publication:' + config.url + ':' + me.id + ':' + activeBranch + ':' + periodId;
}

$('#publish').onclick = run(async () => {
	if (publishing || editorLoading) return;
	const p = period();
	if (!p) throw Error('Сначала выберите период.');
	const key = publicationStorageKey(p.id);
	const saved = localStorage.getItem(key);
	let request = saved ? JSON.parse(saved) : null;

	if (request) {
		if (!confirm('Повторить предыдущую попытку с тем же графиком?')) return;
	} else {

		const epoch = sessionEpoch;
		const [settings, , periodSettingsResult] = await Promise.all([
			readStaffing(), readOperations(), db.rpc('period_settings', { p_period: p.id }),
		]);
		if (epoch !== sessionEpoch || period()?.id !== p.id || publishing || editorLoading) return;
		const applied = check(periodSettingsResult);
		const closed = days(p).every(day => applied?.settings?.days?.[day]?.closed === true);
		if (!draft.length && !closed) throw Error('Сначала составьте черновик.');
		const draftedRevision = generatedPeriodSettings?.id === p.id ? generatedPeriodSettings.revision : undefined;
		if (generatedPeriodSettings?.id === p.id && (draftedRevision ?? null) !== (applied?.revision ?? null)) {
			throw Error('Исключения изменились. Составьте черновик заново.');
		}
		periodPlanning = { id: p.id, days: applied?.settings?.days };
		const warnings = issues(draft);
		if (warnings.length && !confirm(`Есть предупреждения (${warnings.length}). Всё равно опубликовать?`))
			return;
		if (!confirm(closed ? 'Опубликовать закрытие на весь период?' :
			'Опубликовать график для всех сотрудников и распределить задачи и зоны?')) return;

		request = {
			p_period_id: p.id,
			p_rows: draft.map(({ user_id, day, shift }) => ({ user_id, day, shift })),
			p_expected_version: draftBaseVersion,
			p_request_id: crypto.randomUUID(),
			p_staffing_revision: settings.revision,
		};

		if (applied?.revision != null) request.p_period_revision = applied.revision;
		localStorage.setItem(key, JSON.stringify(request));
	}

	const clearRequest = () => {
		if (JSON.parse(localStorage.getItem(key))?.p_request_id === request.p_request_id)
			localStorage.removeItem(key);
	};

	lockPublication(true);
	try {
		const result = request.p_period_revision == null
			? await db.rpc('publish_schedule_once', request)
			: await db.rpc('publish_department_schedule', {
				p_period: request.p_period_id, p_rows: request.p_rows,
				p_expected_version: request.p_expected_version, p_request_id: request.p_request_id,
				p_branch_revision: request.p_staffing_revision, p_period_revision: request.p_period_revision,
			});
		if (result.error) {
			// A PostgreSQL error confirms rollback. Transport and gateway failures
			// are ambiguous and must retain the original request for retry.
			if (/^(?:P0001|PT409|22[A-Z0-9]{3}|23[A-Z0-9]{3})$/.test(result.error.code)) {
				clearRequest();
				throw result.error;
			}
			throw Error('Ответ о публикации не подтверждён. Нажмите «Опубликовать» для безопасного повтора.');
		}

		clearRequest();
		discardLocalDraft();
		draftDirty = false;
		draftExists = true;
		$('#publicationStatus').hidden = false;
		$('#publicationMessage').textContent = 'График опубликован. Задачи и зоны обработаны.';
		await loadPeriod();
		document.dispatchEvent(new Event('portal:data-changed'));
		notice('График опубликован, задачи и зоны обработаны.');
	} finally {
		lockPublication(false);
	}
});

// При открытии пожеланий показываем начало формы
const availabilityDetails = document.querySelector('.availability-details');
availabilityDetails.addEventListener('toggle', () => {
	if (!availabilityDetails.open) return;
	requestAnimationFrame(() => {
		availabilityDetails.scrollIntoView({
			behavior: 'smooth',
			block: 'start',
		});
	});
});
/* Задачи: администратору — список и переназначение; сотруднику — чекбоксы выполнения. */
let tasksRequest = 0;
const disclosureState = new Map();
function rememberDisclosures(root) {
	root.querySelectorAll('details[data-disclosure]').forEach((el) =>
		disclosureState.set(el.dataset.disclosure, el.open),
	);
}
function restoreDisclosures(root) {
	root.querySelectorAll('details[data-disclosure]').forEach((el) => {
		if (disclosureState.has(el.dataset.disclosure))
			el.open = disclosureState.get(el.dataset.disclosure);
	});
}
/* Разделы смен → невыполненные/выполненные. Статус не дублируется в строке. */
function taskGroups(tasks, prefix, editable = false, snapshot) {
	const configured = new Set(tasks.map(task => task.shift).filter(shift => shift.startsWith('type:')));
	return ['morning', 'evening', ...configured]
		.filter(shift => !configured.size || tasks.some(task => task.shift === shift))
		.map((shift) => {
			const rows = tasks
				.filter((t) => t.shift === shift)
				.sort(
					(a, b) =>
						a.title.localeCompare(b.title, 'ru') ||
						String(a.id).localeCompare(String(b.id)),
				);
			const content = [false, true]
				.map((done) => {
					const matching = rows.filter((t) => Boolean(t.done) === done);
					const content =
						matching
							.map((t) => {
								const name = t.user_id
									? profiles.find((p) => p.id === t.user_id)?.name || 'Сотрудник'
									: 'Не назначено';
								const detail = [t.description, t.assignmentIssue, assignmentSourceLabel(t.assignmentSource)]
									.filter(Boolean).join(' · ');
								const description = detail ? '<small>' + esc(detail) + '</small>' : '';
								return editable
									? renderTemplate('tpl-task-row-label', {
											taskId: t.id,
											checked: t.done ? 'checked' : '',
											disabled: t.user_id === me.id && !t.done ? '' : 'disabled',
											title: esc(t.title),
											description,
											employee:
												t.user_id === me.id
													? ''
													: renderTemplate('tpl-task-row-small', {
															employee: esc(name),
														}),
										})
									: renderTemplate('tpl-task-summary-row', {
											title: esc(t.title),
											name: esc(name),
											description,
										});
							})
							.join('') || renderTemplate('tpl-render-p-2');
					return renderTemplate('tpl-task-group', {
						key: `${prefix}-${shift}-${done ? 'done' : 'pending'}`,
						open: done ? '' : 'open',
						title: done ? 'Выполнено' : 'Не выполнено',
						count: matching.length,
						content,
					});
				})
				.join('');
			return renderTemplate('tpl-task-group', {
				key: `${prefix}-${shift}`,
				open: '',
				title: shift === 'morning' ? 'Утро' : shift === 'evening' ? 'Вечер'
					: esc(snapshot?.shifts?.find(type => type.id === shift.slice(5))?.name || 'Смена'),
				count: `${rows.filter((t) => t.done).length}/${rows.length}`,
				content,
			});
		})
		.join('');
}
function syncTaskEditorDate() {
	if (visibleAdminView('tasks')) {
		const p = period();
		if (
			p &&
			(!$('#taskDate').value ||
				$('#taskDate').value < p.start_date ||
				$('#taskDate').value > p.end_date)
		)
			$('#taskDate').value =
				bishkekToday() >= p.start_date && bishkekToday() <= p.end_date
					? bishkekToday()
					: p.start_date;
		updateTaskEmployees();
		$('#adminTaskList').replaceChildren();
	}
}
// One snapshot for concurrent reads of the cards on the home screen.
function dailyScheduleReader() {
	const reads = new Map();
	const once = (key, request) => {
		if (!reads.has(key)) reads.set(key, Promise.resolve(request()).then(check));
		return reads.get(key);
	};
	return {
		version: (id) => once('version:' + id, () =>
			db.from('schedule_versions').select('id,service_snapshot').eq('period_id', id).order('id', { ascending: false }).limit(1)),
		roster: (id, day) => once('roster:' + id + ':' + day, () =>
			db.from('assignments').select('user_id,shift').eq('version_id', id).eq('day', day)),
	};
}
async function loadTasks({ preserveEditor = false, daily = dailyScheduleReader() } = {}) {
	const token = ++tasksRequest;
	const card = $('#tasksCard'),
		list = $('#taskList');
	rememberDisclosures(list);
	if (!me) {
		card.hidden = true;
		list.replaceChildren();
		return;
	}
	if (me.role !== 'admin') {
		const rows = check(await db.rpc('staff_active_tasks')) || [];
		if (token !== tasksRequest || !me) return;
		card.hidden = !rows.length;
		rememberDisclosures(list);
		const dates = [...new Set(rows.map(task => task.day))];
		const renderStaffGroups = (tasks, prefix) => dates
			.filter(day => tasks.some(task => task.day === day))
			.map(day => {
				const group = tasks.filter(task => task.day === day);
				return taskGroups(group, prefix + (day === dates[0] ? '' : day), true, group[0].service_snapshot);
			}).join('');
		const mine = rows.filter(task => task.user_id === me.id);
		const colleagues = rows.filter(task => task.user_id !== me.id);
		list.innerHTML = renderTemplate('tpl-load-tasks-h3', {
			myTasks: renderStaffGroups(mine, 'mine'),
			colleagueCount: colleagues.length,
			colleagueTasks: renderStaffGroups(colleagues, 'colleagues'),
		});
		list.querySelectorAll('[data-task]:not(:disabled)').forEach(
			(el) =>
				(el.onchange = run(async () => {
					const requested = el.checked;
					el.disabled = true;
					try {
						check(
							await db.rpc('complete_task', {
								p_id: Number(el.dataset.task),
								p_done: requested,
							}),
						);
					} catch (error) {
						el.checked = !requested;
						throw error;
					} finally {
						el.disabled = false;
					}
					await loadTasks();
					notice('Задача обновлена');
				})),
		);
		restoreDisclosures(list);
		return;
	}
	if (!preserveEditor) syncTaskEditorDate();
	const today = bishkekToday();
	const p = periods.find((p) => p.start_date <= today && p.end_date >= today);
	card.hidden = false;
	if (!p) {
		list.textContent = 'На сегодня период не создан.';
		return;
	}
	const latest = await daily.version(p.id);
	if (token !== tasksRequest || !me) return;
	if (!latest[0]) {
		list.textContent = 'График на сегодня ещё не опубликован.';
		return;
	}
	const [tasks, metadata] = await Promise.all([
		db.from('task_items').select('id,day,shift,title,user_id,done,description')
			.eq('version_id', latest[0].id).eq('day', today),
		db.rpc('manager_task_assignments', { p_version: latest[0].id, p_day: today }),
	]);
	if (token !== tasksRequest) return;
	// Запоминаем действия в раскрывающихся списках, сделанные во время запроса.
	rememberDisclosures(list);
	const sources = new Map((check(metadata) ?? []).map(item => [String(item.id), item]));
	list.innerHTML = taskGroups(check(tasks).map(task => {
		const assignment = sources.get(String(task.id));
		return { ...task, assignmentSource: assignment?.source, assignmentIssue: assignment?.issue };
	}), 'admin', false, latest[0].service_snapshot);
	restoreDisclosures(list);
}
$('#taskForm').onsubmit = run(async (e) => {
	e.preventDefault();
	const v = versions.find((v) => v.period_id === period()?.id);
	const day = $('#taskDate').value,
		uid = $('#taskUser').value,
		shift = $('#taskShift').value;
	if (
		!v ||
		!assigned.some(
			(a) =>
				a.version_id === v.id &&
				a.day === day &&
				a.user_id === uid &&
				shiftCovers(v.service_snapshot, a.shift, shift),
		)
	)
		throw Error('У сотрудника нет выбранной смены в опубликованном графике');
	check(
		await db.rpc('manage_task', {
			p_version: v.id, p_task: null, p_day: day, p_shift: shift,
			p_member: uid, p_title: $('#taskTitle').value.trim(), p_description: '',
			p_expected_member: null,
		}),
	);
	$('#taskTitle').value = '';
	await loadTasks();
	document.dispatchEvent(new Event('portal:tasks-changed'));
	notice('Задача добавлена');
});
/* Список исполнителей ручной задачи ограничен выбранной датой и сменой. */
function updateTaskEmployees() {
	const date = $('#taskDate').value;
	const shift = $('#taskShift').value;
	const select = $('#taskUser');
	const selectedUser = select.value;

	// Берём только последнюю опубликованную версию выбранного периода.
	const version = versions.find((v) => v.period_id === period()?.id);
	const employees = profiles.filter(
		(person) =>
			person.role === 'staff' &&
			assigned.some(
				(assignment) =>
					assignment.version_id === version?.id &&
					assignment.user_id === person.id &&
					assignment.day === date &&
					shiftCovers(version?.service_snapshot, assignment.shift, shift),
			),
	);
	if (!employees.length) {
		select.innerHTML = renderTemplate('tpl-update-task-employees-option');
		return;
	}
	select.innerHTML = employees
		.map((person) =>
			renderTemplate('tpl-update-task-employees-option-2', {
				userId: esc(person.id),
				name: esc(person.name),
			}),
		)
		.join('');

	// Сохраняем выбор, если сотрудник есть и в новом списке.
	if (employees.some((person) => person.id === selectedUser)) {
		select.value = selectedUser;
	}
}
$('#taskDate').addEventListener('change', updateTaskEmployees);
$('#taskShift').addEventListener('change', updateTaskEmployees);
// Запуск распределения для уже опубликованного графика.
const taskForm = document.querySelector('#taskForm');
if (taskForm) {
	const button = document.querySelector('#generateTasks');
	button.onclick = run(async () => {
		const selected = period();
		if (!selected) {
			throw Error('Сначала выберите период.');
		}
		const version = versions.find((v) => v.period_id === selected.id);
		if (!version) {
			throw Error('Сначала опубликуйте график на выбранный период.');
		}
		button.disabled = true;
		try {
			const count = check(
				await db.rpc('generate_tasks_for_version', {
					p_version: version.id,
				}),
			);
			await loadTasks();
			document.dispatchEvent(new Event('portal:tasks-changed'));
			notice(`Распределение завершено. Добавлено задач: ${count}`);
		} finally {
			button.disabled = false;
		}
	});
}
// Справочник v2: одна запись, независимые дни утра и вечера.
// Бублик: настройки и отображение зон.
(() => {
	const admin = document.querySelector('#admin');
	const periodSelect = document.querySelector('#periodSelect');
	if (!admin || !periodSelect) return;
	const safe = (value) =>
		String(value ?? '').replace(
			/[&<>"']/g,
			(char) =>
				({
					'&': '&amp;',
					'<': '&lt;',
					'>': '&gt;',
					'"': '&quot;',
					"'": '&#39;',
				})[char],
		);
	const card = document.querySelector('#zoneSettings');
	const label = card.querySelector('[data-z-period]');
	const terrace = card.querySelector('[data-z-terrace]');
	const switchText = card.querySelector('#terraceLabel');
	const updateSwitch = () => {
		switchText.textContent = terrace.checked ? 'Летник включён' : 'Летник выключен';
	};
	const status = card.querySelector('[data-z-status]');
	let loadedPeriod = null;
	let saving = false;
	let todayRequest = 0;
	function loadZoneSettings() {
		loadedPeriod = null;
		terrace.disabled = true;
		const selected = period();
		card.hidden = me?.role !== 'admin';
		if (card.hidden) return;
		if (!selected) {
			label.textContent = 'Сначала выберите период.';
			status.textContent = '';
			return;
		}
		label.textContent = `Период: ${selected.name}`;
		terrace.checked = selected.terrace_enabled;
		updateSwitch();
		loadedPeriod = String(selected.id);
		status.textContent = '';
		terrace.disabled = saving;
	}
	terrace.onchange = async () => {
		const selected = period();
		if (saving || me?.role !== 'admin' || !selected || loadedPeriod !== String(selected.id))
			return;
		const enabled = terrace.checked;
		updateSwitch();
		const published = versions.some((v) => v.period_id === selected.id);
		if (
			published &&
			!confirm(
				`Изменить настройку летника для «${selected.name}»? Зоны на сегодня и будущие дни будут пересчитаны, включая ручные назначения.`,
			)
		) {
			terrace.checked = !enabled;
			updateSwitch();
			return;
		}
		saving = true;
		terrace.disabled = true;
		status.textContent = 'Сохраняем настройку…';
		try {
			check(
				await db.rpc('set_period_terrace', { p_period: selected.id, p_enabled: enabled }),
			);
			selected.terrace_enabled = enabled;
			status.textContent = 'Настройка сохранена.';
			notice('Настройка летника сохранена.');
			await renderToday();
			document.dispatchEvent(new Event('portal:zones-changed'));
		} catch (error) {
			terrace.checked = !enabled;
			updateSwitch();
			notice(error.message || 'Не удалось сохранить настройку.');
		} finally {
			saving = false;
			await loadZoneSettings();
		}
	};

	// Заменяем вывод блока «Сегодня на смене».
	renderToday = async function ({ propagate = false, daily = dailyScheduleReader() } = {}) {
		const token = ++todayRequest;
		const today = bishkekToday();
		const content = document.querySelector('#todayContent');
		const dateLabel = document.querySelector('#todayDate');
		if (!content || !dateLabel) return;
		dateLabel.textContent = new Intl.DateTimeFormat('ru-RU', {
			timeZone: 'Asia/Bishkek',
			weekday: 'long',
			day: 'numeric',
			month: 'long',
		}).format(new Date());
		content.textContent = 'Загружаем смену и зоны…';
		const selected = periods.find((item) => item.start_date <= today && item.end_date >= today);
		if (!selected) {
			content.textContent = 'На сегодня период не создан.';
			return;
		}
		try {
			const versions = await daily.version(selected.id);
			if (token !== todayRequest || !me) return;
			const version = versions[0]?.id;
			if (!version) {
				content.textContent = 'График на сегодня ещё не опубликован.';
				return;
			}
			const results = await Promise.all([
				daily.roster(version, today),
				portalModule('zones') ? db
					.from('zone_assignments')
					.select('user_id,shift,zone_code,' + 'zone_definitions(title,tables_label)')
					.eq('version_id', version)
					.eq('day', today) : { data: [], error: null },
			]);
			const roster = results[0];
			const zones = propagate ? check(results[1]) : results[1].data || [];
			if (token !== todayRequest || !me) return;

			// Не показываем смесь данных разных публикаций.
			const latest = check(
				await db
					.from('schedule_versions')
					.select('id')
					.eq('period_id', selected.id)
					.order('id', {
						ascending: false,
					})
					.limit(1),
			);
			if (token !== todayRequest || !me) return;
			if (latest[0]?.id !== version) {
				if (propagate) throw Error('График изменился во время загрузки');
				content.textContent = 'График изменился. Обновите страницу.';
				return;
			}
			const personName = (id) =>
				profiles.find((person) => person.id === id)?.name || 'Сотрудник';
			const configuration = versions[0]?.service_snapshot;
			if (configuration) {
				content.innerHTML = configuration.shifts.map(shift => {
					const members = roster.filter(person => person.shift === shift.id);
					if (!members.length) return '';
					return renderTemplate('tpl-full-shift-block-div', {
						heading: esc(branchScheduling.shiftLabel(shift)),
						employees: members.map(person => {
							const assignments = configuration.intervals.filter(interval => shift.intervals.includes(interval.id))
								.map(interval => {
									const zone = zones.find(row => row.user_id === person.user_id && row.shift === interval.id);
									const definition = configuration.zones.find(item => (item.code ?? item.id) === zone?.zone_code);
									const legacy = Array.isArray(zone?.zone_definitions) ? zone.zone_definitions[0] : zone?.zone_definitions;
									return interval.name + ': ' + (definition ? definition.name + ' · ' + definition.items.join(', ') :
										legacy ? legacy.title + ' · ' + legacy.tables_label : 'зона не назначена');
								});
							return renderTemplate('tpl-full-shift-block-li', {
								name: esc(personName(person.user_id)), zone: esc(assignments.join(' · ')),
							});
						}).join(''),
					});
				}).join('') || 'На сегодня смен нет.';
				return;
			}
			const eligible = (shift) =>
				shift === 'morning' ? ['у', 'у/в', 'д'] : ['в', 'у/в', 'д'];
			function zoneText(userId, shift) {
				if (results[1].error) {
					return 'Не удалось загрузить зону';
				}
				const item = zones.find((zone) => zone.user_id === userId && zone.shift === shift);
				const definition = Array.isArray(item?.zone_definitions)
					? item.zone_definitions[0]
					: item?.zone_definitions;
				if (definition) {
					return `${definition.title} · столы ${definition.tables_label}`;
				}
				const crew = roster.filter((person) => eligible(shift).includes(person.shift));
				if (crew.length < 3 || crew.length > 6) {
					return `Зона не рассчитана: в смене ${crew.length} сотрудников`;
				}
				if (crew.filter((person) => person.shift === 'д').length > 1) {
					return 'Зона не рассчитана: в смене несколько дневников';
				}
				return 'Зона пока не назначена';
			}
			function list(shifts, taskShift) {
				const people = roster
					.filter((person) => shifts.includes(person.shift))
					.sort((a, b) =>
						personName(a.user_id).localeCompare(personName(b.user_id), 'ru'),
					);
				if (!people.length) return renderTemplate('tpl-list-p');
				return renderTemplate('tpl-list-ul', {
					employees: people
						.map((person) =>
							renderTemplate('tpl-list-li', {
								name: safe(personName(person.user_id)),
								zone: safe(zoneText(person.user_id, taskShift)),
							}),
						)
						.join(''),
				});
			}
			function fullShiftBlock(code, heading) {
				const people = roster
					.filter((person) => person.shift === code)
					.sort((a, b) =>
						personName(a.user_id).localeCompare(personName(b.user_id), 'ru'),
					);
				if (!people.length) return '';
				return renderTemplate('tpl-full-shift-block-div', {
					heading: safe(heading),
					employees: people
						.map((person) => {
							const morningRow = zones.find(
								(zone) =>
									zone.user_id === person.user_id && zone.shift === 'morning',
							);
							const eveningRow = zones.find(
								(zone) =>
									zone.user_id === person.user_id && zone.shift === 'evening',
							);
							const definition = (row) =>
								Array.isArray(row?.zone_definitions)
									? row.zone_definitions[0]
									: row?.zone_definitions;
							const morning = definition(morningRow);
							const evening = definition(eveningRow);
							let details;
							if (
								morning &&
								evening &&
								morning.tables_label === evening.tables_label
							) {
								// При разной нумерации зон показываем общий участок.
								details = safe(
									morning.title === evening.title
										? `${morning.title} · столы ${morning.tables_label}`
										: `Постоянный участок · столы ${morning.tables_label}`,
								);
							} else {
								details = renderTemplate('tpl-zone-lines', {
									morning: safe(zoneText(person.user_id, 'morning')),
									evening: safe(zoneText(person.user_id, 'evening')),
								});
							}
							return renderTemplate('tpl-full-shift-block-li', {
								name: safe(personName(person.user_id)),
								zone: details,
							});
						})
						.join(''),
				});
			}
			content.innerHTML = renderTemplate('tpl-render-today-div', {
				morning: list(['у'], 'morning'),
				evening: list(['в'], 'evening'),
				fullDay: fullShiftBlock('у/в', 'Весь день · открытие–закрытие'),
				dayShift: fullShiftBlock('д', 'День · 11:00–21:00'),
			});
		} catch (error) {
			if (token !== todayRequest || !me) return;
			if (propagate) throw error;
			content.textContent = `Не удалось загрузить смену: ${error.message || 'ошибка'}`;
		}
	};
	document.addEventListener('portal:view-settings', () => void loadZoneSettings());
	periodSelect.addEventListener('change', () => {
		if (visibleAdminView('settings')) void loadZoneSettings();
	});
	card.hidden = me?.role !== 'admin';

	// Если вход уже выполнен, обновляем блок сразу.
	if (me) void renderToday();
})();
/* Навигация: один выбранный период для главной и админки.
 * Карточка сегодняшней смены и задач всегда относится к сегодняшней дате. */
function syncPeriodNavigation() {
	const main = $('#periodSelect'),
		admin = $('#adminPeriodSelect');
	admin.replaceChildren(...[...main.options].map((option) => option.cloneNode(true)));
	admin.value = main.value;
	selectedPeriod = main.value;
	const ordered = [...periods].sort((a, b) => a.start_date.localeCompare(b.start_date));
	const index = ordered.findIndex((p) => String(p.id) === main.value);
	document.querySelectorAll('[data-period-step]').forEach((button) => {
		button.disabled =
			publishing || index < 0 || !ordered[index + Number(button.dataset.periodStep)];
	});
}
function choosePeriod(value) {
	if (publishing) return;
	selectedPeriod = $('#periodSelect').value;
	$('#periodSelect').value = value;
	$('#periodSelect').dispatchEvent(new Event('change'));
}
$('#adminPeriodSelect').addEventListener('change', (event) => choosePeriod(event.target.value));
document.querySelectorAll('[data-period-step]').forEach((button) =>
	button.addEventListener('click', () => {
		const ordered = [...periods].sort((a, b) => a.start_date.localeCompare(b.start_date));
		const index = ordered.findIndex((p) => String(p.id) === $('#periodSelect').value);
		const next = ordered[index + Number(button.dataset.periodStep)];
		if (next) choosePeriod(String(next.id));
	}),
);
// Доступные с клавиатуры вкладки: стрелки, Home/End, обычный Tab.
function openAdminTab(name) {
	document.querySelectorAll('[data-admin-tab]').forEach((button) => {
		const active = button.dataset.adminTab === name;
		button.setAttribute('aria-selected', String(active));
		button.tabIndex = active ? 0 : -1;
		$('#panel-' + button.dataset.adminTab).hidden = !active;
	});
}
const adminTabs = [...document.querySelectorAll('[data-admin-tab]')];
adminTabs.forEach((button) => {
	button.onclick = () => navigatePortal('admin/' + button.dataset.adminTab);
	button.onkeydown = (event) => {
		const visible = adminTabs.filter(tab => !tab.hidden);
		const index = visible.indexOf(button);
		let next;
		if (event.key === 'ArrowRight') next = (index + 1) % visible.length;
		if (event.key === 'ArrowLeft') next = (index + visible.length - 1) % visible.length;
		if (event.key === 'Home') next = 0;
		if (event.key === 'End') next = visible.length - 1;
		if (next === undefined) return;
		event.preventDefault();
		visible[next].click();
		visible[next].focus();
	};
});

// Запуск приложения после настройки всех обработчиков.
// Восстановление пароля: ссылка на экране входа, без изменения index.html.
(() => {
  const loginForm = $('#loginForm');
  if (!loginForm) return;
  const forgot = document.createElement('button');
  forgot.type = 'button';
  forgot.id = 'forgotPassword';
  forgot.textContent = 'Забыли пароль?';
  forgot.style.cssText = 'display:block;margin:12px auto;background:none;border:0;color:#176e58;text-decoration:underline;cursor:pointer;font:inherit';
  loginForm.appendChild(forgot);
  forgot.addEventListener('click', run(async () => {
    if (!db) throw Error('Подключение к Supabase ещё не готово.');
    const email = prompt('Введите email, указанный при регистрации:', $('#email')?.value || '');
    if (email === null) return;
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw Error('Введите корректный email.');
    forgot.disabled = true;
    try {
      const redirectTo = new URL('reset-password.html', window.location.href).href;
      check(await db.auth.resetPasswordForEmail(address, { redirectTo }));
      notice('Если такой email зарегистрирован, письмо для восстановления отправлено. Проверьте также папку «Спам».');
    } finally {
      forgot.disabled = false;
    }
  }));
})();

bindNotifications();
init().catch((e) => notice('Ошибка: ' + e.message));

const periodExceptionEditor = $('#periodExceptions');
const periodExceptionRows = $('#periodExceptionRows');
let activeExceptionSettings;

function shiftOutsideVenueHours(shift, opening, closing) {
	if (!shift.start || !shift.end) return false;
	const minutes = time => {
		const [hours, mins] = time.split(':').map(Number);
		return hours * 60 + mins;
	};
	const start = minutes(shift.start);
	const end = minutes(shift.end) + (shift.end < shift.start ? 1440 : 0);
	const opens = opening ? minutes(opening) : null;
	const closes = closing ? minutes(closing) + (closing === '00:00' || (opening && closing < opening) ? 1440 : 0) : null;
	return (opens !== null && start < opens) || (closes !== null && end > closes);
}
function addPeriodException(entry = {}) {
	const row = document.createElement('fieldset');
	row.className = 'operations-fields';
	const values = entry.values ?? {};
	const shifts = currentOperations()?.shifts ?? branchScheduling.legacy;
	for (const [name, title, type, value] of [
		['from', 'С даты', 'date', entry.day ?? entry.from],
		['through', 'По дату (для диапазона)', 'date', entry.through],
		...(currentOperations()?.intervals ?? branchScheduling.configuration(true).intervals).flatMap(interval => [
			['minimum:' + interval.id, interval.name + ' · минимум', 'number', values.intervals?.[interval.id]?.minimum],
			['target:' + interval.id, interval.name + ' · цель', 'number', values.intervals?.[interval.id]?.target],
		]),
		['closed', 'Нерабочий день', 'checkbox', values.closed],
		['opening', 'Открытие в особый день', 'time', values.opening],
		['closing', 'Закрытие в особый день', 'time', values.closing],
		...shifts.map(shift =>
			['disabled_shifts', 'Отключить: ' + shift.name, 'checkbox', shift.id]),
	]) {
		const label = document.createElement('label');
		label.textContent = title;
		const input = document.createElement('input');
		input.name = name;
		input.type = type;
		input.required = name === 'from';
		if (type === 'number') { input.min = 0; input.max = 999; }
		if (type === 'checkbox') {
			input.checked = name === 'closed' ? Boolean(value) : values.disabled_shifts?.includes(value) ?? false;
		}
		input.value = value ?? '';
		label.append(input);
		row.append(label);
	}
	const warning = document.createElement('p');
	warning.setAttribute('aria-live', 'polite');
	const updateWarning = () => {
		const opening = row.querySelector('[name=opening]').value;
		const closing = row.querySelector('[name=closing]').value;
		const closed = row.querySelector('[name=closed]').checked;
		const enabled = new Set([...row.querySelectorAll('[name=disabled_shifts]:not(:checked)')].map(input => input.value));
		const outside = closed ? [] : shifts.filter(shift => shift.active && enabled.has(shift.id) &&
			shiftOutsideVenueHours(shift, opening, closing));
		warning.hidden = !outside.length;
		warning.textContent = outside.length
			? 'За пределами часов обслуживания: ' + outside.map(shift => shift.name).join(', ') +
				'. Оставьте смену, если нужна подготовка или закрытие, либо отключите её в этом исключении.'
			: '';
	};
	row.addEventListener('input', updateWarning);
	row.append(warning);
	updateWarning();
	const remove = document.createElement('button');
	remove.type = 'button';
	remove.textContent = 'Удалить исключение';
	remove.onclick = () => row.remove();
	row.append(remove);
	periodExceptionRows.append(row);
}

function renderPeriodCategories(overrides) {
	const rows = document.getElementById('periodCategoryRows');
	const operations = currentOperations() ?? branchScheduling.configuration(true);
	const needs = branchScheduling.requirements(operations, period().start_date, target);
	rows.replaceChildren(...[['ordinary', 'Обычные дни'], ['peak', 'Дни повышенной нагрузки']].map(([kind, title]) => {
		const group = document.createElement('fieldset');
		group.dataset.periodCategory = kind;
		group.className = 'operations-fields';
		const legend = document.createElement('legend');
		legend.textContent = title;
		group.append(legend);
		for (const interval of needs) {
			for (const [key, labelText] of [['minimum', 'минимум'], ['target', 'цель']]) {
				const label = document.createElement('label');
				label.textContent = interval.name + ' · ' + labelText;
				const input = document.createElement('input');
				input.type = 'number';
				input.min = 0;
				input.max = 999;
				input.dataset.interval = interval.id;
				input.dataset.count = key;
				input.placeholder = 'По настройкам филиала';
				input.value = overrides[kind]?.intervals?.[interval.id]?.[key] ?? '';
				label.append(input);
				group.append(label);
			}
		}
		return group;
	}));
}
periodExceptionEditor.ontoggle = run(async () => {
	if (!periodExceptionEditor.open) return;
	const id = period()?.id;
	if (!id || activeExceptionSettings?.id === id) return;
	periodExceptionRows.replaceChildren();
	const settings = check(await db.rpc('period_settings', { p_period: id }));
	if (period()?.id !== id) return;
	const overrides = settings?.settings?.overrides ?? {};
	const selected = period();
	const department = branchDepartments.find(item => item.id === selected.department_id);
	const context = document.getElementById('periodExceptionContext');
	context.textContent = [department?.name, label(selected.start_date) + ' — ' + label(selected.end_date)].filter(Boolean).join(' · ');
	activeExceptionSettings = { id, revision: settings?.revision ?? null, defaults: overrides.default };
	renderPeriodCategories(overrides);
	for (const entry of [...(overrides.dates ?? []), ...(overrides.ranges ?? [])]) addPeriodException(entry);
});
$('#periodSelect').addEventListener('change', () => { periodExceptionEditor.open = false; });
$('#addPeriodException').onclick = () => addPeriodException();
$('#periodExceptionsForm').onsubmit = run(async event => {
	event.preventDefault();
	const active = activeExceptionSettings;
	if (!active || period()?.id !== active.id) throw Error('Выберите период и откройте исключения.');
	const dates = [], ranges = [];
	for (const row of periodExceptionRows.children) {
		const input = name => row.querySelector('[name=' + CSS.escape(name) + ']');
		const values = {
			closed: input('closed').checked,
			disabled_shifts: [...row.querySelectorAll('[name=disabled_shifts]:checked')].map(shift => shift.value),
		};
		const intervals = {};
		for (const field of row.querySelectorAll('input[type=number]')) {
			if (field.value === '') continue;
			const [key, id] = field.name.split(':');
			(intervals[id] ??= {})[key] = field.valueAsNumber;
		}
		if (Object.keys(intervals).length) values.intervals = intervals;
		for (const name of ['opening', 'closing']) if (input(name).value) values[name] = input(name).value;
		const from = input('from').value, through = input('through').value;
		if (through) ranges.push({ from, through, values });
		else dates.push({ day: from, values });
	}
	const categories = {};
	for (const group of document.querySelectorAll('[data-period-category]')) {
		const intervals = {};
		for (const field of group.querySelectorAll('input')) {
			if (field.value !== '') (intervals[field.dataset.interval] ??= {})[field.dataset.count] = field.valueAsNumber;
		}
		if (Object.keys(intervals).length) categories[group.dataset.periodCategory] = { intervals };
	}
	active.revision = check(await db.rpc('save_period_settings', {
		p_period: active.id, p_expected: active.revision,
		p_settings: { default: active.defaults ?? {}, ...categories, dates, ranges },
	}));
	$('#periodExceptionStatus').textContent = 'Исключения сохранены. Составьте черновик заново.';
});

$('#activeDepartmentFilter').onchange = run(async () => {
	if (draftDirty && !confirm('Перейти в другое подразделение? Черновик сохранён в этой вкладке.')) {
		$('#activeDepartmentFilter').value = period()?.department_id ?? '';
		return;
	}
	periodExceptionEditor.open = false;
	await refresh();
});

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
	draftDirty = false;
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
					`${label(day)}, ${need.name}: ${count}, цель ${need.target} (${count > need.target ? '+' : ''}${count - need.target})` +
					(count < need.minimum ? ` · до минимума не хватает ${need.minimum - count}` : ''));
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
		for (const [name, count, minimum, goal] of [['Утро', c.u, t.minU, t.u], ['Вечер', c.v, t.minV, t.v]]) {
			if (goal == null || count === goal) continue;
			problems.push(`${label(d)}, ${name}: ${count}, цель ${goal} (${count > goal ? '+' : ''}${count - goal})` +
				(count < minimum ? ` · до минимума не хватает ${minimum - count}` : ''));
		}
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
	const open = scheduleLifecycle.open(period());
	$('#availability').hidden = !(me?.role === 'staff' && (open || period()?.ownSubmitted));
	const el = $('#availabilityGrid');
	if (!period()) {
		el.innerHTML = renderTemplate('tpl-render-availability-p');
		$('#saveAvailability').disabled = true;
		return;
	}
	let locked = !open && me.role !== 'admin';
	let submitted = dates.length > 0 && dates.every((d) => !!choice(me.id, d));
	availabilityDirty = false;
	$('#availabilityTitle').textContent = submitted
		? 'Пожелания отправлены'
		: 'Отправить желаемый график';
	const deadline = scheduleLifecycle.deadlineDate(period());
	document.querySelectorAll('.preference-help').forEach(hint => { hint.hidden = locked || Boolean(currentOperations()); });
	$('#requestStatus').textContent = open
		? `${label(period().start_date)} – ${label(period().end_date)}${deadline ? ' · до конца дня ' + label(deadline) : ''}`
		: period().name + ' · ' + label(period().start_date) + ' – ' + label(period().end_date) + ' · Сбор пожеланий закрыт.';
	$('#saveAvailability').disabled = locked;
	$('#saveAvailability').hidden = submitted || locked;
	$('#saveAvailability').textContent = period().collection_deadline ? 'Сохранить пожелания' : 'Отправить график';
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
				dateLabel: label(d) + (locked ? ' · ' + ({morning:'Утро',evening:'Вечер',both:'Утро и вечер',day:'День',off:'Выходной'}[c] ?? 'Нет ответа') : ''),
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
function scheduleName(name) {
	return name?.trim().split(/\s+/).slice(0, 2).join(' ') || '';
}

function table(rows, editable = false, staffing = null, operations = null) {
	const shiftNames = new Map((operations?.shifts ?? branchScheduling.legacy).map(shift => [shift.id, shift]));
	const department = period()?.department_id;
	const scheduledPeople = new Set(rows.map(row => row.user_id));
	const people = profiles.filter(person => (person.role === 'staff' || !editable && scheduledPeople.has(person.id)) &&
		(!department || !person.departmentId || person.departmentId === department));
	const allowed = new Set(people.map(person => person.id));
	rows = rows.filter(row => allowed.has(row.user_id));
	const assignedByPerson = new Map();
	for (const row of rows) {
		if (!assignedByPerson.has(row.user_id)) assignedByPerson.set(row.user_id, new Map());
		assignedByPerson.get(row.user_id).set(row.day, row);
	}
	const today = workingCalendarDay ?? bishkekToday();
	const showStaffing = me.role === 'admin';
	const coverageByDay = new Map(showStaffing ? dates.map(day => [day,
		operations ? branchScheduling.counts(rows, day, operations) : coverage(rows, day)]) : []);
	if (!dates.length) return renderTemplate('tpl-table-p');
	return renderTemplate('tpl-table-table', {
		dates: dates
			.map((d) =>
				renderTemplate('tpl-table-th', {
					dateLabel: label(d),
					today: d === today ? ' class="schedule-today" aria-current="date"' : '',
				}),
			)
			.join(''),
		employees: people.map((p) => {
				const assignments = assignedByPerson.get(p.id);
				return renderTemplate('tpl-table-tr', {
					name: esc(scheduleName(p.name)),
					days: dates
						.map((d) => {
							let x = assignments?.get(d),
								s = x?.shift || '';
							return renderTemplate('tpl-table-td', {
								today: d === today ? ' class="schedule-today"' : '',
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
					shiftCount: assignments?.size ?? 0,
					fullDayCount: [...(assignments?.values() ?? [])].filter(a =>
						operations ? shiftNames.get(a.shift)?.intervals.length > 1 : a.shift === 'у/в').length,
				});
			})
			.join(''),
		multiHeader: operations ? 'Несколько интервалов' : 'У/В',
		totals: !showStaffing ? '' : (operations?.intervals ?? [
			{ id: 'morning', name: 'Утро' }, { id: 'evening', name: 'Вечер' },
		]).map(interval => '<tr><th>' + esc(interval.name) + '</th>' + dates.map(day => {
			const actual = coverageByDay.get(day)[operations ? interval.id : interval.id === 'morning' ? 'u' : 'v'];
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
	const editable = canEditSchedulePeriod(period());
	$('#draftEditHint').hidden = !editable;
	$('#draftGrid').innerHTML = table(draft, editable, currentStaffing(), operations);
	$('#draftGrid')
		.querySelectorAll('button')
		.forEach(
			(b) =>
				(b.onclick = () => {
					if (!canEditSchedulePeriod(period())) return;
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
					editorButtons();
					if (!storeLocalDraft()) notice('Правки остались в открытом редакторе. Сохранить копию не удалось, поэтому пока не обновляйте вкладку.');
					renderDraft();
				}),
		);
}
/* Загрузка справочников пользователей и периодов после входа. */
function periodPreferenceKey() {
	return 'waiter:period:' + new URL(config.url).hostname + ':' + me.id + ':' + activeBranch;
}
function localDraftKey(id = period()?.id) {
	return id && canEditSchedulePeriod(periods.find(item => String(item.id) === String(id))) && activeBranch
		? 'waiter:draft:' + [config.url, me.id, activeBranch, id].join(':') : '';
}
function storeLocalDraft(id = period()?.id) {
	const key = localDraftKey(id);
	try {
		if (!key) return false;
		sessionStorage.setItem(key, JSON.stringify({ rows: draft, baseVersion: draftBaseVersion, workflow: draftInputs,
			periodSettingsRevision: generatedPeriodSettings?.id === Number(id) ? generatedPeriodSettings.revision : undefined }));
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
let preparationAccess = { epoch: -1, departments: new Set() };
let draftInputs;
let workflowDraft;
function delegatedScheduleAccess() {
	return me?.role === 'staff' && preparationAccess.epoch === sessionEpoch && preparationAccess.departments.size > 0;
}
function canEditSchedulePeriod(p) {
	return Boolean(p && p.editable !== false && (me?.role === 'admin' || p.collection_deadline && delegatedScheduleAccess() &&
		preparationAccess.departments.has(p.department_id) && !versions.some(version => version.period_id === p.id)));
}

async function refresh(options) {
	const epoch = sessionEpoch;
	const [directory, periodRows, departmentRows, rosterRows, departments] = await Promise.all([
		db.rpc('branch_directory'),
		db.from('periods').select('*').order('start_date', { ascending: false }),
		me?.role === 'admin' || portalModule('schedule') ? db.from('departments').select('id,name').order('name') : null,
		me?.role === 'admin' ? db.rpc('manager_department_roster') : null,
		me?.role === 'staff' && portalModule('schedule') ? scheduleLifecycle.access() : new Set(),
	]);
	if (epoch !== sessionEpoch) return;
	const roster = new Map((rosterRows ? check(rosterRows) ?? [] : []).map(row => [row.user_id, row.department_id]));
	branchDepartments = departmentRows ? check(departmentRows) ?? [] : [];
	const hadDelegateAccess = delegatedScheduleAccess();
	preparationAccess = { epoch, departments };
	profiles = check(directory).map(p => ({...p, departmentId: roster.get(p.id) ??
		(me.role === 'staff' ? branchDepartments[0]?.id : undefined), role:p.role === 'branch_admin' ? 'admin' : p.role}));
	if (hadDelegateAccess !== delegatedScheduleAccess() && !options?.initial) {
		if (!delegatedScheduleAccess() && portalRoute().startsWith('admin/')) navigatePortal('home');
		else void applyPortalRoute();
	}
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
	const refreshedPeriods = check(periodRows);
	if (portalModule('schedule') && refreshedPeriods.length) {
		const lifecycle = await scheduleLifecycle.request('schedule_lifecycle_actions');
		if (epoch !== sessionEpoch) return;
		scheduleLifecycle.apply(refreshedPeriods, lifecycle);
	}
	if (options?.preserveEditor && periodLoading) {
		pendingTopics.add('catalog');
		return;
	}
	periods = refreshedPeriods;
	publishedPeriods = null;
	const departmentFilter = $('#activeDepartmentFilter');
	const previousFilter = departmentFilter.value;
	departmentFilter.replaceChildren(...branchDepartments.map(d => new Option(d.name, d.id)));
	if (branchDepartments.some(d => d.id === previousFilter)) departmentFilter.value = previousFilter;
	$('#activeDepartmentField').hidden = me?.role !== 'admin' || branchDepartments.length <= 1;
	const adminFilter = $('#adminDepartmentFilter');
	adminFilter.replaceChildren(...[...departmentFilter.options].map(option => option.cloneNode(true)));
	adminFilter.value = departmentFilter.value;
	$('#adminDepartmentField').hidden = branchDepartments.length <= 1;
	const visiblePeriods = periodsInWorkspace();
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
		const today = visiblePeriods.find(p => p.localDay)?.localDay ?? workingCalendarDay ?? bishkekToday();
		const currentPeriod = scheduleLifecycle.forDate(visiblePeriods,today) ??
			visiblePeriods.filter(p => p.start_date > today).sort((a,b) => a.start_date.localeCompare(b.start_date))[0];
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
let draftGeneration = null;
let draftLoadFailure = '';
let homeDailyStale = true;
let homeDailyRefreshedAt = 0;
let publishedPeriods = null;
let publishedPeriodRequest = 0;
let workingCalendarDay;
let workingOperatingDay;

function periodsInWorkspace() {
	return branchDepartments.length <= 1 || me?.role !== 'admin' ? periods :
		periods.filter(item => item.department_id === $('#activeDepartmentFilter').value);
}

function readPublishedPeriods() {
	if (publishedPeriods) return publishedPeriods;
	const epoch = sessionEpoch;
	const ids = new Set(periodsInWorkspace().map(item => item.id));
	const result = ids.size ? readPages((from, to) => db.from('schedule_versions').select('id,period_id')
		.order('id', { ascending: false }).range(from, to), () => epoch === sessionEpoch) : Promise.resolve([]);
	publishedPeriods = result.then(rows => new Set(rows.filter(row => ids.has(row.period_id)).map(row => row.period_id)));
	const cached = publishedPeriods;
	void cached.catch(() => { if (cached === publishedPeriods) publishedPeriods = null; });
	return cached;
}

async function preparePublishedSchedule(current) {
	const request = ++publishedPeriodRequest;
	const picker = $('#publishedPeriodSelect');
	const status = $('#publishedPeriodState');
	const retry = $('#retryPublishedPeriods');
	const active = () => request === publishedPeriodRequest && current();
	picker.disabled = true;
	status.hidden = false;
	status.textContent = 'Загружаем опубликованные периоды…';
	retry.hidden = true;
	try {
		const [published, dayContext] = await Promise.all([readPublishedPeriods(), workingCalendarDay && workingOperatingDay ? null :
			dailyScheduleReader().workday().catch(() => null)]);
		if (!active()) return;
		if (dayContext?.calendar) workingCalendarDay = dayContext.calendar;
		if (dayContext?.day) workingOperatingDay = dayContext.day;
		const available = periodsInWorkspace().filter(item => published.has(item.id));
		const [, , , , requestedPeriod] = portalRoute().split('/');
		const selected = available.find(item => String(item.id) === requestedPeriod) ??
			scheduleLifecycle.forDate(available, workingCalendarDay) ??
			available.filter(item => item.start_date > workingCalendarDay).sort((a,b) => a.start_date.localeCompare(b.start_date))[0] ??
			available.slice().sort((a,b) => b.end_date.localeCompare(a.end_date))[0];
		picker.replaceChildren(...available.map(item => new Option(item.name + ' · ' + label(item.start_date) + ' – ' + label(item.end_date) +
			(workingCalendarDay ? ' · ' + (workingCalendarDay < item.start_date ? 'Опубликован' :
				workingCalendarDay > item.end_date ? 'Завершённый' : 'Действующий') : ''), item.id)));
		if (!selected) {
			status.textContent = 'Опубликованных периодов пока нет.';
			return;
		}
		picker.value = selected.id;
		if (selected.id !== period()?.id) {
			$('#periodSelect').value = selected.id;
			rememberPeriod();
			await loadPeriod({ daily: false });
		} else if (!periodLoading) renderSchedule();
		if (!active()) return;
		picker.disabled = false;
		status.hidden = true;
	} catch {
		if (!active()) return;
		status.textContent = 'Не удалось загрузить опубликованные периоды.';
		retry.hidden = false;
		retry.onclick = () => void preparePublishedSchedule(current);
	}
}

async function renderPeriodDirectory() {
	const context = sessionEpoch;
	const body = $('#periodDirectoryContent');
	const links = document.createElement('ul');
	links.className = 'period-directory';
	const selected = period()?.id;
	const visible = periodsInWorkspace();
	for (const p of visible) {
		const row = document.createElement('li');
		const title = document.createElement('button');
		title.type = 'button';
		title.textContent = p.name;
		title.className = 'secondary';
		title.setAttribute('aria-pressed', String(p.id === selected));
		title.onclick = () => choosePeriod(String(p.id));
		const subtitle = document.createElement('p');
		subtitle.textContent = label(p.start_date) + ' – ' + label(p.end_date);
		const status = document.createElement('span');
		status.dataset.period = p.id;
		row.append(title, subtitle, status);
		if (!p.lifecycleState && scheduleLifecycle.open(p)) row.append(' · Сбор пожеланий открыт');
		if (p.collection_deadline && !scheduleLifecycle.open(p)) {
			row.append(' ', portalLink('admin/schedule/requests/' + p.id, 'Посмотреть пожелания'));
		}
		links.append(row);
	}
	const create = portalLink('admin/schedule/periods/create', 'Создать период');
	create.className = 'create-period-action';
	body.replaceChildren(create);
	if (visible.length > 1) {
		const order = document.createElement('p');
		order.className = 'hint';
		order.textContent = 'По дате начала · сначала новые';
		body.append(order);
	}
	if (visible.length) body.append(links);
	else body.append(' Периодов пока нет.');
	try {
		const published = await readPublishedPeriods();
		if (context !== sessionEpoch || !links.isConnected) return;
		for (const badge of links.querySelectorAll('[data-period]')) {
			const p = visible.find(item => String(item.id) === badge.dataset.period);
			badge.textContent = published.has(Number(badge.dataset.period)) ?
				workingCalendarDay > p.end_date ? 'Завершённый' : workingCalendarDay >= p.start_date ? 'Действующий' : 'Опубликован' :
				p.lifecycleState ? scheduleLifecycle.statuses[p.lifecycleState] : scheduleLifecycle.open(p) ? '' :
					p.collection_deadline ? 'Сбор завершён' : 'Без публикации';
		}
	} catch {
		if (context === sessionEpoch && links.isConnected) body.append(' Не удалось загрузить статусы публикаций.');
	}
}

async function renderManagerPreferences(current = () => schedulePage() === 'requests') {
	const host = $('#managerPreferences');
	const selected = period();
	host.textContent = selected ? 'Загружаем пожелания…' : 'Выберите период.';
	if (!selected) return;
	if (!canEditSchedulePeriod(selected) && me.role !== 'admin') {
		host.textContent = 'Пожелания доступны для черновиков вашего подразделения.';
		return;
	}
	const result = await readPages((from,to) => db.from('availability').select('user_id,day,choice')
		.eq('period_id', selected.id).order('user_id').order('day').range(from,to),
		() => current() && period()?.id === selected.id).then(data => ({data}), error => ({error}));
	if (!current() || period()?.id !== selected.id) return;
	if (result.error) {
		host.textContent = 'Не удалось загрузить пожелания.';
		return;
	}
	const rows = new Map();
	for (const item of result.data) {
		if (item.day < selected.start_date || item.day > selected.end_date) continue;
		if (!rows.has(item.user_id)) rows.set(item.user_id, []);
		rows.get(item.user_id).push(item);
	}
	const employees = profiles.filter(person => person.role === 'staff' &&
		(!selected.department_id || person.departmentId === selected.department_id));
	const allDays = days(selected);
	const names = { morning: 'Утро', evening: 'Вечер', both: 'Полный день', day: 'День', off: 'Выходной' };
	host.replaceChildren(...employees.map(person => {
		const answers = rows.get(person.id) ?? [];
		const group = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = person.name + ' · ' + (answers.length >= allDays.length ? 'Отправлено' : 'Ожидается');
		const entries = document.createElement('ul');
		for (const answer of answers.sort((a, b) => a.day.localeCompare(b.day))) {
			const item = document.createElement('li');
			item.textContent = label(answer.day) + ' · ' + (names[answer.choice] ?? answer.choice);
			entries.append(item);
		}
		group.append(summary, answers.length ? entries : 'Пожеланий нет.');
		return group;
	}));
	if (!employees.length) host.textContent = 'Сотрудников в подразделении пока нет.';
	const metrics = $('#collectionMetrics');
	metrics.hidden = !selected.collection_deadline;
	const sent = employees.filter(person => (rows.get(person.id) ?? []).filter(answer => allDays.includes(answer.day)).length === allDays.length).length;
	metrics.textContent = `Участников ${employees.length} · отправили ${sent} · ожидаются ${employees.length - sent}`;
}

async function refreshHomeDaily() {
	const epoch = sessionEpoch;
	const daily = dailyScheduleReader();
	homeDailyStale = false;
	try {
		await Promise.all([renderToday({ daily }), portalModule('tasks') && loadTasks({ daily }), renderWorkActions(daily)]);
		if (epoch === sessionEpoch) homeDailyRefreshedAt = Date.now();
	} catch (error) {
		if (epoch === sessionEpoch) homeDailyStale = true;
		throw error;
	}
}

// A stalled draft read must release the controls. Use the portal's existing heartbeat
// interval as the upper bound, without replaying the request or delaying successful reads.
const portalHeartbeatMs = 60000;
async function readDraftInputs(reads) {
	let timer;
	try {
		return await Promise.race([
			Promise.all(reads),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(Error('Сервер не ответил. Повторите загрузку данных графика.')), portalHeartbeatMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function ensureScheduleEditor(replaceLocal = false) {
	const previous = replaceLocal && JSON.stringify([draft, draftInputs]);
	const p = period();
	if (draftLoadFailure === 'period' || !canEditSchedulePeriod(p) || (!replaceLocal && editorPeriod === p.id)) { editorButtons(); return; }
	const request = ++editorRequest;
	const epoch = sessionEpoch;
	const current = () => request === editorRequest && epoch === sessionEpoch && period()?.id === p.id;
	editorLoading = true;
	draftLoadFailure = '';
	editorButtons();
	try {
		const [available, saved, periodRules, config] = await readDraftInputs([
			p.collection_deadline ? scheduleLifecycle.request('schedule_preparation_preferences', { p_period: p.id }) :
				db.from('availability').select('*').eq('period_id', p.id).then(check),
			db.from('schedule_drafts').select('*').eq('period_id', p.id).maybeSingle().then(check),
			db.rpc('period_settings', { p_period: p.id }).then(check),
			readSchedulePlanning(p, () => current() && editorLoading),
		]);
		if (!current()) return;
		if (replaceLocal) {
			if (!available || previous !== JSON.stringify([draft, draftInputs]) || !canEditSchedulePeriod(period()))
				throw Error('Не удалось заменить черновик. Локальные изменения сохранены.');
			discardLocalDraft();
			draftDirty = false;
		}
		prefs = p.collection_deadline ? available?.rows ?? [] : available;
		workflowDraft = saved;
		if (available?.revision != null) p.preferences_revision = available.revision;
		periodPlanning = { id: p.id, days: periodRules?.settings?.days };
		editorPeriod = p.id;
		const published = latestScheduleVersion(p.id);
		const manual = startsWithManualGrid(p);
		if (!draftDirty) {
			draft = saved?.rows.filter(row => profiles.some(person => person.id === row.user_id && person.role === 'staff')) || [];
			generatedPeriodSettings = saved?.period_settings_revision == null ? undefined : { id: p.id, revision: saved.period_settings_revision };
			if (!p.collection_deadline) {
				draftInputs = { revision: saved?.workflow_revision ?? null };
				draftBaseVersion = saved ? saved.base_version ?? null : published;
				generatedPeriodSettings = { id: p.id, revision: saved?.period_settings_revision ?? periodRules?.revision ?? null };
			} else if (manual) {
				draftInputs = { revision: null, preferences: available.revision, branch: config?.revision ?? null };
				generatedPeriodSettings = { id: p.id, revision: periodRules?.revision ?? null };
				draftBaseVersion = null;
			} else if (saved?.workflow_revision != null) {
				draftInputs = { revision: saved.workflow_revision, preferences: saved.preferences_revision, branch: saved.branch_revision };
				draftBaseVersion = saved.base_version;
			} else {
				draftInputs = undefined;
				draftBaseVersion = published;
			}
		}
		if (saved || draftDirty || manual) renderDraft();
		else {
			$('#draftGrid').replaceChildren();
			$('#draftInfo').replaceChildren();
			$('#draftEditHint').hidden = true;
		}
		return true;
	} catch (error) {
		if (!current()) return;
		if (!replaceLocal) {
			editorPeriod = null;
			draftLoadFailure = 'editor';
		}
		throw error;
	} finally {
		if (current()) {
			editorLoading = false;
			editorButtons();
		}
	}
}
$('#retryDraftLoad').onclick = run(async () => {
	if (draftLoadFailure === 'period') await loadPeriod({ daily: false });
	else if (draftLoadFailure === 'editor') await ensureScheduleEditor();
});

function latestScheduleVersion(id = period()?.id) {
	return versions.find(version => version.period_id === id)?.id ?? null;
}

function startsWithManualGrid(p) {
	return !workflowDraft && latestScheduleVersion(p.id) === null && p.collection_deadline && p.collection_opened_at === null;
}

function hasEditableDraftGrid() {
	const p = period();
	return p && (workflowDraft || draftDirty || editorPeriod === p.id && startsWithManualGrid(p));
}

function localDraftConflict() {
	if (!draftDirty || editorPeriod !== period()?.id) return '';
	if (draftBaseVersion !== latestScheduleVersion()) return 'Появилась новая публикация графика.';
	if (workflowDraft && !draftInputs) return 'Не удалось подтвердить исходную ревизию локальной копии.';
	if ((workflowDraft?.workflow_revision ?? null) !== (draftInputs?.revision ?? null)) return 'Другой составитель сохранил новую версию черновика.';
	return '';
}

function editorButtons() {
	const p = period();
	const manager = me?.role === 'admin';
	const managed = Boolean(p?.collection_deadline);
	const allowed = canEditSchedulePeriod(p);
	const published = latestScheduleVersion(p?.id) !== null;
	const publishedWithoutDraft = published && !workflowDraft && !draftDirty;
	const publication = p && manager ? readPendingPublication(p) : {};
	const pendingPublication = publication.request;
	const explicitClosure = p && !managed && periodPlanning?.id === p.id && days(p).every(day => periodPlanning.days?.[day]?.closed === true);
	const busy = editorLoading || Boolean(draftGeneration);
	const progress = $('#draftProgress');
	progress.textContent = draftGeneration ? 'Составляем черновик…' :
		editorLoading ? 'Загружаем данные графика…' :
		draftLoadFailure ? 'Не удалось загрузить данные графика. Повторите загрузку.' : '';
	progress.hidden = !progress.textContent;
	$('#retryDraftLoad').hidden = !draftLoadFailure || busy || !allowed;
	$('#generate').setAttribute('aria-busy', String(busy));
	const disabled = !(allowed || manager && !p) || publishing || busy || Boolean(draftLoadFailure) || Boolean(p && editorPeriod !== p.id);
	for (const id of ['generate', 'saveDraft', 'submitScheduleDraft']) $('#' + id).disabled = disabled;
	for (const id of ['saveDraft', 'submitScheduleDraft']) $('#' + id).disabled ||= managed && !draftInputs;
	$('#generate').disabled ||= publishedWithoutDraft;
	$('#saveDraft').disabled ||= !workflowDraft && !draftDirty;
	$('#submitScheduleDraft').disabled ||= !workflowDraft && !draftDirty;
	for (const id of ['generate', 'saveDraft']) $('#' + id).hidden = !manager && !allowed;
	$('#publish').disabled = disabled || (publishedWithoutDraft && !pendingPublication && !explicitClosure);
	$('#publish').hidden = !manager;
	$('#editPublished').hidden = !manager || !allowed || !published;
	$('#submitScheduleDraft').hidden = manager || !managed || !allowed;
	$('#submitScheduleDraft').disabled ||= Boolean(workflowDraft?.submitted && !draftDirty);
	const stale = managed && draftInputs && Number(draftInputs.preferences) !== Number(p?.preferences_revision);
	const conflict = localDraftConflict();
	$('#reviewPreferences').hidden = !allowed || !managed || !stale || conflict;
	if (conflict && ['Черновик сохранён.', 'Черновик передан менеджеру.'].includes($('#status').textContent))
		$('#status').hidden = true;
	$('#reloadSharedDraft').hidden = !conflict || !allowed;
	$('#reloadSharedDraft').disabled = busy;
	$('#reviewPreferences').disabled = busy;
	$('#editPublished').disabled = publishing || busy || Boolean(conflict);
	if (conflict) {
		for (const id of ['generate', 'saveDraft', 'submitScheduleDraft']) $('#' + id).disabled = true;
		$('#publish').disabled ||= !pendingPublication;
	}
	$('#publish').disabled ||= Boolean(publication.error);
	const meta = $('#draftSavedBy');
	meta.hidden = !managed || !workflowDraft?.updated_at;
	if (!meta.hidden) {
		const author = profiles.find(person => person.id === workflowDraft.saved_by)?.name;
		meta.textContent = [author, new Date(workflowDraft.updated_at).toLocaleString('ru-RU', { timeZone: p.collection_timezone,
			dateStyle: 'short', timeStyle: 'short' })].filter(Boolean).join(' · ');
	}
	const status = $('#scheduleWorkflowStatus');
	status.textContent = conflict ? conflict + ' Ваши правки остаются здесь. Вставьте адрес в новую вкладку, чтобы сверить актуальное состояние.' :
		publication.error || (
		allowed && publishedWithoutDraft ? (manager ? 'График опубликован. Чтобы начать черновик, нажмите «Изменить актуальный график».' :
			'График опубликован. Изменить его может менеджер.') :
		!allowed ? (managed ? 'Редактирование этого периода недоступно.' : '') :
		stale ?
			'Пожелания изменились. Проверьте их и обновите черновик перед публикацией.' :
			draftDirty ? 'Есть несохранённые правки. Чтобы внести их в общий черновик, нажмите «Сохранить черновик».' :
			workflowDraft?.submitted && !draftDirty ? 'Ожидает утверждения менеджером. Можно продолжать редактирование.' :
			workflowDraft?.last_submitted_revision || workflowDraft?.submitted ? 'Черновик изменён после передачи на утверждение.' : '');
	status.hidden = !status.textContent;
}

async function readSchedulePlanning(p, current = () => true) {
	if (!p.collection_deadline) {
		const [staffing] = await Promise.all([readStaffing().catch(() => ({})), readOperations().catch(() => null)]);
		return staffing;
	}
	const epoch = sessionEpoch;
	const planning = await scheduleLifecycle.request('schedule_preparation_config', { p_period: p.id });
	if (epoch === sessionEpoch && period()?.id === p.id && current()) {
		staffingContext = operationsContext = { epoch, ...planning, planningOnly: true };
	}
	return planning;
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
	if (!preserveEditor) {
		draftGeneration = null;
		draftLoadFailure = '';
		editorLoading = true;
		editorPeriod = null;
		workflowDraft = draftInputs = undefined;
		editorRequest++;
		draft = [];
		draftDirty = false;
		draftBaseVersion = null;
		generatedPeriodSettings = undefined;
		$('#draftGrid').replaceChildren();
		$('#draftInfo').replaceChildren();
		$('#draftEditHint').hidden = true;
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
				renderAvailability();
			}
		} else {
			const start = dayAdd(p.start_date, -7), end = dayAdd(p.end_date, 7);
			const nearby = periods.filter(item => item.department_id === p.department_id && item.start_date <= end && item.end_date >= start);
			const readInputs = !preserveEditor && canEditSchedulePeriod(p) ? readDraftInputs : reads => Promise.all(reads);
			const [loadedVersions, loadedPrefs] = await readInputs([
				readPages((from, to) => db.from('schedule_versions').select('*')
					.in('period_id', nearby.map(item => item.id))
					.order('id', { ascending: false }).range(from, to), current),
				preserveEditor ? prefs : me.role === 'staff' && (scheduleLifecycle.open(p) || p.ownSubmitted)
					? db.from('availability').select('*').eq('period_id', p.id).eq('user_id', me.id).then(check) : [],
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
				const [batch] = await readInputs([readPages((from, to) => db.from('assignments').select('*')
					.in('version_id', ids).gte('day', start).lte('day', end)
					.order('version_id', { ascending: true }).order('day', { ascending: true })
					.order('user_id', { ascending: true }).range(from, to), current)]);
				rows.push(...batch);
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
			if (!preserveEditor) prefs = loadedPrefs;
			versions = loadedVersions;
			assigned = rows.filter((row) => latestIds.has(row.version_id))
				.map((row) => ({ ...row, period_id: periodByVersion.get(row.version_id) }));
			archiveRows = rows;

			const localVersions = versions.filter((v) => v.period_id === p.id);
			$('#versionLabel').hidden = me.role !== 'admin' || !localVersions.length || schedulePage() !== 'history';
			$('#versionSelect').innerHTML = localVersions.map((v, index) =>
				renderTemplate('tpl-load-period-option', {
					versionId: v.id, prefix: index ? '' : 'Актуальная — ',
					publishedAt: new Date(v.created_at).toLocaleString('ru-RU'),
				})).join('');
			if (preserveEditor && selected !== String(oldLatest?.id) &&
				localVersions.some((v) => String(v.id) === selected)) $('#versionSelect').value = selected;

			if (!preserveEditor) {
				const local = canEditSchedulePeriod(p) ? readLocalDraft() : null;
				draft = local?.rows.filter((row) => profiles.some((p) => p.id === row.user_id && p.role === 'staff')) || [];
				draftDirty = Boolean(local);
				draftBaseVersion = local ? local.baseVersion ?? null : localVersions[0]?.id ?? null;
				draftInputs = local?.workflow;
				generatedPeriodSettings = local && 'periodSettingsRevision' in local ? { id: p.id, revision: local.periodSettingsRevision } : undefined;
				if (draftDirty) renderDraft();
				renderAvailability();
			} else if (draftDirty && draftBaseVersion !== (localVersions[0]?.id ?? null)) {
				$('#syncFeedback').textContent = 'График обновился. Несохранённый черновик остаётся в редакторе.';
				$('#syncFeedback').hidden = false;
			}
			renderSchedule();
			readingSchedule = false;
			renderRequestState();
			if (!preserveEditor && visibleAdminView('schedule') && schedulePage() === 'draft') await ensureScheduleEditor();
		}
		if (daily && current()) {
			await refreshHomeDaily();
		}
		if (current() && visibleAdminView('schedule') && schedulePage() === 'periods') renderPeriodDirectory();
		if (current() && visibleAdminView('schedule') && schedulePage() === 'requests') await renderManagerPreferences(current);
		if (current() && visibleAdminView('schedule') && schedulePage() === 'settings') await loadPeriodExceptions();
	} catch (error) {
		if (current() && readingSchedule) {
			if (!preserveEditor && canEditSchedulePeriod(p)) draftLoadFailure = 'period';
			showPersonalScheduleState('Не удалось загрузить смены. Проверьте соединение и попробуйте ещё раз.', true);
			if (me.role === 'staff' && !preserveEditor) return;
		}
		throw error;
	} finally {
		if (request === periodRequest) {
			periodLoading = false;
			if (!preserveEditor) editorLoading = false;
			editorButtons();
			queuePortalSync();
		}
	}
}

/* Права и доступность формы пожеланий по статусу сбора. */
function renderRequestState() {
	let p = period();
	const deadline = p ? scheduleLifecycle.deadlineDate(p) : '';
	const published = versions.some(version => version.period_id === p?.id);
	$('#toggleRequests').hidden = Boolean(deadline) || me?.role !== 'admin' || !p?.requests_open;
	$('#collectionDeadlineForm').hidden = !deadline || published || me?.role !== 'admin' || !scheduleLifecycle.open(p);
	if (deadline && document.activeElement !== $('#editCollectionDeadline')) $('#editCollectionDeadline').value = deadline;
	$('#editCollectionDeadline').max = p?.start_date ? dayAdd(p.start_date, -1) : '';
	$('#collectionMetrics').hidden = !deadline;
	$('#adminRequestStatus').textContent = !p
		? 'Выберите период.'
		: scheduleLifecycle.open(p)
			? 'Сбор пожеланий открыт.' + (deadline ? ' До конца дня ' + label(deadline) + '.' : '')
			: 'Сбор пожеланий завершён.';
	$('#toggleRequests').textContent = 'Закрыть сбор заявок';
	$('#toggleRequests').disabled = !p;
}
$('#toggleRequests').onclick = run(async () => {
	const p = period();
	if (!p?.requests_open || p.collection_deadline || me.role !== 'admin') return;
	check(
		await db
			.from('periods')
			.update({
				requests_open: false,
			})
			.eq('id', p.id),
	);
	p.requests_open = false;
	homeDailyStale = true;
	renderRequestState();
	renderAvailability();
	notice('Сбор заявок на смены закрыт.');
});
$('#collectionDeadlineForm').onsubmit = run(async event => {
	event.preventDefault();
	await scheduleLifecycle.request('set_schedule_collection_deadline', {
		p_period: period()?.id, p_deadline: $('#editCollectionDeadline').value,
	});
	await refresh({ preserveEditor: true });
	notice('Срок сбора обновлён.');
});

// Реализация назначается в блоке зон до запуска авторизации.
let renderToday;
function showPersonalScheduleState(message, retry = false) {
	const status = $('#myScheduleStatus');
	status.textContent = message;
	status.hidden = !message;
	$('#mySchedule').hidden = !!message;
	$('#myScheduleLegend').hidden = true;
	$('#myScheduleTotals').hidden = true;
	$('#retryMySchedule').hidden = !retry;
}
$('#retryMySchedule').onclick = run(() => loadPeriod());

function scheduleShift(version, code) {
	const configured = version?.service_snapshot?.shifts;
	const shift = (configured ?? branchScheduling.legacy).find(item => item.id === code);
	return { name: shift ? branchScheduling.shiftLabel(shift) : code || 'Выходной',
		label: shift?.label || code || '—', color: branchScheduling.colorStyle(shift?.color),
		configured: Boolean(configured) };
}

const timeOffLabels = { pending: 'Ожидает решения менеджера', cancelled: 'Отменена',
	approved: 'Согласована', rejected: 'Отклонена', removed: 'Административное снятие' };

let shiftRequestBadge = null;

function appendShiftRequestCount(anchor) {
	anchor.querySelector('.shift-request-count')?.remove();
	if (!shiftRequestBadge?.count || shiftRequestBadge.branch !== activeBranch || shiftRequestBadge.user !== me?.id) return;
	const badge = document.createElement('span');
	badge.className = 'count-badge shift-request-count';
	badge.textContent = shiftRequestBadge.count;
	badge.setAttribute('aria-label', 'Требуют внимания: ' + shiftRequestBadge.count);
	anchor.append(badge);
}

async function shiftRequestAction(current) {
	const [timeOff, swaps] = await Promise.all([
		scheduleLifecycle.request('shift_time_off_requests'), scheduleLifecycle.request('shift_swap_requests'),
	]);
	if (!current()) return null;
	const manager = me.role === 'admin';
	const count = (manager ? (timeOff ?? []).filter(row => row.state === 'pending').length : 0) +
		(swaps ?? []).filter(row => row.state === 'pending' && (manager ? row.owner_agrees && row.candidates?.length : row.can_respond && row.response == null)).length;
	shiftRequestBadge = { user: me.id, branch: activeBranch, count };
	for (const tab of document.querySelectorAll('.shift-requests-tab')) appendShiftRequestCount(tab);
	return count ? [manager ? 'admin/schedule/time-off' : 'home/schedule/requests', 'Заявки на смены', 'Требуют внимания: ' + count] : null;
}

function renderShiftRequestList(list, items) {
	const active = items.filter(item => item.dataset.pending === 'true');
	const history = items.filter(item => item.dataset.pending !== 'true');
	list.replaceChildren(...active);
	if (!history.length) return;
	const group = document.createElement('li'), details = document.createElement('details');
	const summary = document.createElement('summary'), rows = document.createElement('ul');
	summary.textContent = 'История · ' + history.length;
	rows.append(...history);
	details.append(summary, rows);
	group.append(details);
	list.append(group);
}

function focusShiftRequest(route) {
	const id = route.match(/\/([\da-f-]{36})$/)?.[1];
	if (!id) return;
	const queue = $(route.startsWith('admin/') ? '#timeOffQueue' : '#myShiftRequests');
	const item = queue.querySelector(`[data-shift-request="${id}"]`);
	if (!item) {
		notice('Заявка недоступна. Проверьте список заявок на смены.');
		return;
	}
	for (let parent = item.parentElement; parent; parent = parent.parentElement) {
		if (parent.tagName === 'DETAILS') parent.open = true;
	}
	item.classList.add('shift-request-target');
	item.tabIndex = -1;
	item.focus();
}

function timeOffCaption(row) {
	const version = versions.find(value => value.id === row.version_id);
	const name = scheduleShift(version, row.shift).name;
	const shiftName = row.shift && (row.shift_name || (/^s-[\da-f]{32}$/i.test(name) ? 'Смена из графика' : name));
	return [label(row.day), shiftName, timeOffLabels[row.state], row.reason].filter(Boolean).join(' · ');
}

async function sendShiftSwap(version, day, owner, target) {
	const key = ['schedule:swap', config.url, me.id, activeBranch, version, day, owner, target].join(':');
	let request;
	try {
		request = sessionStorage.getItem(key) ?? crypto.randomUUID();
		sessionStorage.setItem(key, request);
	} catch { throw Error('Разрешите сохранение данных сайта для безопасного повтора.'); }
	await scheduleLifecycle.request('request_shift_swap', {
		p_request: request, p_version: version, p_day: day, p_owner: owner, p_target: target,
	});
	try { sessionStorage.removeItem(key); } catch {}
}

async function renderShiftSwaps(manager, current) {
	const status = $(manager ? '#managerShiftSwapStatus' : '#myShiftSwapStatus');
	const list = $(manager ? '#managerShiftSwapList' : '#myShiftSwapList');
	const actions = { pending: 'Ожидает согласования', declined: 'Отклонена сотрудником', cancelled: 'Закрыта',
		approved: 'Согласована', stale: 'График изменился или смена прошла' };
	const runAction = async (button, action, refresh = true) => {
		if (!current() || button.disabled) return;
		button.disabled = true;
		try {
			await action();
			if (refresh && current()) {
				await renderShiftSwaps(manager, current);
				void shiftRequestAction(current).catch(() => {});
			}
		} catch (error) {
			if (current()) status.textContent = error.message || 'Не удалось сохранить действие.';
		} finally { button.disabled = false; }
	};
	const actionButton = (text, action) => {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'secondary';
		button.textContent = text;
		button.onclick = () => runAction(button, action);
		return button;
	};
	status.textContent = 'Загружаем заявки на замену…';
	list.replaceChildren();
	try {
		const rows = await scheduleLifecycle.request('shift_swap_requests') || [];
		if (!current()) return;
		status.textContent = rows.length ? '' : 'Заявок на замену пока нет.';
		const items = [];
		for (const row of rows) {
			const item = document.createElement('li'), caption = document.createElement('p');
			item.dataset.shiftRequest = row.id;
			item.dataset.pending = String(row.state === 'pending');
			const name = scheduleShift(versions.find(v => v.id === row.version_id), row.shift).name;
			const state = row.state === 'pending' && (!row.owner_agrees || manager && row.target && !row.candidates?.length) ? 'Ожидает ответа сотрудника' :
				row.state === 'pending' && manager && !row.candidates?.length ? 'Ожидает откликов' :
				row.state === 'pending' && !manager && row.response !== true ? 'Ожидает ответа или решения менеджера' : actions[row.state];
			const direction = manager ? '' : row.can_cancel ? 'Исходящая · ' : row.can_respond ? 'Входящая · ' : '';
			caption.textContent = `${direction}${label(row.day)} · ${visibleSwapShift(name)} · ${scheduleName(row.owner)} → ${scheduleName(row.target) || 'открытый поиск'} · ${state}`;
			item.append(caption);
			if (row.state === 'pending' && manager && row.owner_agrees && row.candidates?.length) {
				const field = document.createElement('label'), candidates = document.createElement('select');
				field.append('Кандидат ', candidates);
				candidates.replaceChildren(...row.candidates.map(person => new Option(person.name, person.id)));
				item.append(field, actionButton('Согласовать замену', async () => {
					if (!confirm('Согласовать замену и изменить график?')) return;
					await scheduleLifecycle.request('finish_shift_swap', { p_request: row.id, p_member: candidates.value });
					pendingTopics.add('schedule');
					queuePortalSync();
				}));
			} else if (row.state === 'pending' && !manager && row.can_respond) {
				const controls = document.createElement('div');
				controls.className = 'shift-request-controls';
				if (row.response !== true) {
					const accept = actionButton('Принять', () => scheduleLifecycle.request('respond_shift_swap', { p_request: row.id, p_accept: true }));
					accept.className = 'shift-request-accept';
					controls.append(accept);
				}
				else caption.append(' · Вы согласились');
				if (row.response !== false) controls.append(actionButton('Отклонить', () =>
					scheduleLifecycle.request('respond_shift_swap', { p_request: row.id, p_accept: false })));
				else caption.append(' · Вы отклонили');
				item.append(controls);
			}
			if (['pending', 'stale'].includes(row.state) && (manager || row.can_cancel)) {
				item.append(actionButton('Закрыть заявку на замену', async () => {
					if (confirm('Закрыть заявку на замену?'))
						await scheduleLifecycle.request('finish_shift_swap', { p_request: row.id, p_member: null });
				}));
			}
			items.push(item);
		}
		renderShiftRequestList(list, items);
	} catch {
		if (current()) status.textContent = 'Не удалось загрузить заявки на замену.';
	}
	if (manager || !current()) return;
	const offer = $('#offerShiftSwap'), form = $('#offerShiftSwapForm'), select = form.querySelector('select');
	form.hidden = true;
	offer.onclick = () => runAction(offer, async () => {
		const options = await scheduleLifecycle.request('shift_swap_offer_options') || [];
		if (!current()) return;
		if (!options.length) { status.textContent = 'Нет смен, которые можно взять у коллег.'; return; }
		select.replaceChildren(...options.map((row, index) => new Option(`${label(row.day)} · ${row.owner} · ${visibleSwapShift(scheduleShift(versions.find(v => v.id === row.version_id),row.shift).name)}`, index)));
		form.hidden = false;
		select.focus();
		form.onsubmit = event => {
			event.preventDefault();
			const row = options[Number(select.value)];
			if (row) void runAction(form.querySelector('button'), () => sendShiftSwap(row.version_id,row.day,row.owner_id,me.id));
		};
	}, false);
}

const visibleSwapShift = name => /^s-[\da-f]{32}$/i.test(name) ? 'Смена из графика' : name;

function renderShiftSwapForm(own, details) {
	const owner = me.id, epoch = sessionEpoch, branch = activeBranch;
	const assignment = JSON.stringify([epoch, owner, branch, own.version_id, own.day, own.shift]);
	const previous = $('#shiftDetailsSwap');
	// An unchanged shift keeps the form and its confirmation through background refreshes.
	if (previous?.dataset.assignment === assignment) return;
	previous?.remove();
	const panel = document.createElement('section'), trigger = document.createElement('button');
	const form = document.createElement('form'), field = document.createElement('label'), candidates = document.createElement('select');
	const status = document.createElement('p'), submit = document.createElement('button');
	panel.id = 'shiftDetailsSwap';
	panel.dataset.assignment = assignment;
	trigger.type = 'button';
	trigger.textContent = 'Найти замену';
	trigger.setAttribute('aria-expanded', 'false');
	field.append('Кому отправить запрос ', candidates);
	form.className = 'stack';
	form.hidden = true;
	submit.type = 'submit';
	submit.textContent = 'Отправить запрос на замену';
	status.setAttribute('role','status');
	form.append(field,submit);
	panel.append(trigger,status,form);
	details.append(panel);
	const current = () => epoch === sessionEpoch && branch === activeBranch && panel.isConnected &&
		$('#dashboard').dataset.screen === 'shift';
	trigger.onclick = async () => {
		if (!form.hidden) {
			form.hidden = true;
			trigger.setAttribute('aria-expanded', 'false');
			return;
		}
		trigger.disabled = true;
		status.textContent = 'Загружаем список сотрудников…';
		try {
			const rows = await scheduleLifecycle.request('shift_swap_candidates',{ p_version:own.version_id,p_day:own.day }) || [];
			if (!current()) return;
			candidates.replaceChildren(new Option('Открытый поиск',''), ...rows.map(person => new Option(person.name,person.id)));
			status.textContent = '';
			form.hidden = false;
			trigger.setAttribute('aria-expanded', 'true');
			candidates.focus();
		} catch { if (current()) status.textContent = 'Не удалось загрузить список сотрудников.'; }
		finally { trigger.disabled = false; }
	};
	form.onsubmit = async event => {
		event.preventDefault();
		if (!current() || submit.disabled) return;
		submit.disabled = true;
		try {
			await sendShiftSwap(own.version_id,own.day,owner,candidates.value || null);
			if (!current()) return;
			form.remove();
			trigger.remove();
			status.replaceChildren('Запрос на замену отправлен. ', portalLink('home/schedule/requests', 'Открыть заявки'));
		} catch (error) {
			if (current()) status.textContent = error.message || 'Не удалось отправить запрос.';
		} finally { submit.disabled = false; }
	};
}

async function renderOwnTimeOff(current) {
	const panel = $('#myTimeOff'), status = $('#myTimeOffStatus'), list = $('#myTimeOffList');
	panel.hidden = false;
	status.textContent = '';
	list.replaceChildren();
	try {
		const rows = await scheduleLifecycle.request('shift_time_off_requests');
		if (!current()) return;
		status.textContent = rows.length ? '' : 'Заявок на отгул пока нет.';
		renderShiftRequestList(list, rows.map(row => {
			const item = document.createElement('li');
			item.dataset.shiftRequest = row.id;
			item.dataset.pending = String(row.state === 'pending');
			const caption = document.createElement('p');
			caption.textContent = timeOffCaption(row);
			item.append(caption);
			if (row.state === 'pending') {
				const button = document.createElement('button');
				button.type = 'button';
				button.className = 'secondary';
				button.textContent = 'Отменить заявку';
				button.onclick = async () => {
					if (!current() || button.disabled) return;
					button.disabled = true;
					try {
						await scheduleLifecycle.request('cancel_shift_time_off', { p_request: row.id });
						if (current()) {
							await renderOwnTimeOff(current);
							void shiftRequestAction(current).catch(() => {});
						}
					} catch (error) {
						if (current()) status.textContent = error.message || 'Не удалось отменить заявку. Повторите попытку.';
					} finally {
						if (current()) button.disabled = false;
					}
				};
				item.append(button);
			}
			return item;
		}));
		panel.hidden = false;
	} catch {
		if (!current()) return;
		panel.hidden = false;
		status.textContent = 'Не удалось загрузить отгулы. Нажмите «Обновить заявки».';
	}
}

async function renderTimeOffQueue(current) {
	const status = $('#timeOffQueueStatus'), list = $('#timeOffQueueList'), refresh = $('#refreshTimeOffQueue');
	refresh.disabled = true;
	status.textContent = 'Загружаем заявки…';
	list.replaceChildren();
	refresh.onclick = () => Promise.all([renderTimeOffQueue(current), renderShiftSwaps(true, current)]);
	try {
		const rows = await scheduleLifecycle.request('shift_time_off_requests');
		if (!current()) return;
		status.textContent = rows.length ? '' : 'Заявок на отгул пока нет.';
		renderShiftRequestList(list, rows.map(row => {
			const item = document.createElement('li');
			item.dataset.shiftRequest = row.id;
			item.dataset.pending = String(row.state === 'pending');
			item.textContent = scheduleName(row.employee_name) + ' · ' + timeOffCaption(row);
			if (row.state === 'pending') {
				const actions = document.createElement('div');
				actions.className = 'shift-request-controls';
				for (const approve of [true, false]) {
					const button = document.createElement('button');
					button.type = 'button';
					button.className = approve ? 'shift-request-accept' : 'secondary';
					button.textContent = approve ? 'Согласовать' : 'Отклонить';
					button.setAttribute('aria-label', button.textContent + ' отгул');
					button.onclick = async () => {
						if (!current() || button.disabled || !confirm(approve ? 'Согласовать отгул и изменить график?' : 'Отклонить заявку на отгул?')) return;
						const buttons = actions.querySelectorAll('button');
						buttons.forEach(button => { button.disabled = true; });
						try {
							await scheduleLifecycle.request('decide_shift_time_off', { p_request: row.id, p_approve: approve });
							if (!current()) return;
							if (approve) {
								pendingTopics.add('schedule');
								queuePortalSync();
							}
							await renderTimeOffQueue(current);
							void shiftRequestAction(current).catch(() => {});
						} catch (error) {
							if (current()) status.textContent = error.message || 'Не удалось подтвердить решение.';
						} finally {
							buttons.forEach(button => { button.disabled = false; });
						}
					};
					actions.append(button);
				}
				item.append(actions);
			}
			return item;
		}));
	} catch {
		if (current()) status.textContent = 'Не удалось загрузить заявки. Попробуйте ещё раз.';
	} finally {
		if (current()) refresh.disabled = false;
	}
}

async function renderShiftTimeOff(own, heading) {
	const panel = document.createElement('section');
	const status = document.createElement('p');
	status.setAttribute('role', 'status');
	status.dataset.timeOffStatus = '';
	const action = document.createElement('button');
	action.type = 'button';
	action.className = 'secondary';
	action.hidden = true;
	panel.append(status, action);
	heading.parentElement.append(panel);
	const epoch = sessionEpoch;
	const member = me.id;
	const branch = activeBranch;
	const periodId = period()?.id;
	const key = ['schedule:time-off', config.url, member, branch, own.version_id, own.day, own.shift].join(':');
	const current = () => epoch === sessionEpoch && panel.isConnected && $('#dashboard').dataset.screen === 'shift';
	let pending;
	let failedToLoad = false;
	const load = async () => {
		status.textContent = 'Загружаем заявку…';
		action.disabled = true;
		try {
			const rows = await scheduleLifecycle.request('shift_time_off_requests');
			if (!current()) return;
			const matches = rows.filter(row => (row.period_id === periodId || row.version_id === own.version_id) &&
				row.day === own.day && row.shift === own.shift);
			const request = matches.find(row => row.state === 'pending') ?? matches[0];
			if (request) {
				try {
					const saved = sessionStorage.getItem(key);
					if (matches.some(row => row.id === saved)) sessionStorage.removeItem(key);
				} catch {}
			}
			pending = request?.state === 'pending' ? request : null;
			failedToLoad = false;
			status.textContent = request ? 'Заявка на отгул · ' + timeOffLabels[request.state] : '';
			action.textContent = pending ? 'Отменить заявку' : 'Запросить отгул';
		} catch {
			if (!current()) return;
			failedToLoad = true;
			status.textContent = 'Не удалось загрузить заявку на отгул.';
			action.textContent = 'Повторить загрузку';
		} finally {
			if (current()) {
				action.hidden = false;
				action.disabled = false;
			}
		}
	};
	action.onclick = async () => {
		if (!current() || action.disabled) return;
		if (failedToLoad) return load();
		action.disabled = true;
		try {
			if (pending) {
				await scheduleLifecycle.request('cancel_shift_time_off', { p_request: pending.id });
			} else {
				let id;
				try {
					id = sessionStorage.getItem(key) ?? crypto.randomUUID();
					sessionStorage.setItem(key, id);
				} catch {
					status.textContent = 'Разрешите сохранение данных сайта, чтобы отправить заявку.';
					return;
				}
				await scheduleLifecycle.request('request_shift_time_off', {
					p_request: id, p_version: own.version_id, p_day: own.day, p_shift: own.shift,
				});
				try { sessionStorage.removeItem(key); } catch {}
			}
			if (current()) await load();
		} catch (error) {
			if (current()) status.textContent = error.message || 'Не удалось подтвердить изменение заявки. Повторите попытку.';
		} finally {
			if (current()) action.disabled = false;
		}
	};
	await load();
}

function renderShiftRemoval(version, rows) {
	const panel = $('#shiftRemoval'), form = $('#shiftRemovalForm'), employee = $('#shiftRemovalEmployee');
	const dayList = $('#shiftRemovalDays'), status = $('#shiftRemovalStatus');
	const eligible = rows.filter(row => row.day >= (workingOperatingDay ?? workingCalendarDay ?? bishkekToday()));
	status.hidden = me.role !== 'admin' || schedulePage() !== 'published';
	panel.hidden = me.role !== 'admin' || schedulePage() !== 'published' || !version || !eligible.length;
	if (panel.hidden || panel.dataset.version === String(version.id)) return;
	panel.dataset.version = version.id;
	form.reset();
	const people = new Map(profiles.map(person => [person.id, person.name]));
	employee.replaceChildren(...Array.from(new Set(eligible.map(row => row.user_id)), id => new Option(people.get(id) || 'Сотрудник', id)));
	employee.onchange = () => {
		dayList.replaceChildren(...eligible.filter(row => row.user_id === employee.value).map(row => {
			const field = document.createElement('label'), input = document.createElement('input');
			input.type = 'checkbox';
			input.value = row.day;
			field.append(input, ' ' + label(row.day) + ' · ' + scheduleShift(version, row.shift).name);
			return field;
		}));
	};
	employee.onchange();
	form.onsubmit = async event => {
		event.preventDefault();
		const submit = form.querySelector('button[type="submit"]');
		if (submit.disabled) return;
		const days = Array.from(dayList.querySelectorAll('input:checked'), input => input.value).sort();
		const reason = $('#shiftRemovalReason').value.trim();
		if (!days.length || !reason) { status.textContent = 'Выберите смены и укажите причину.'; return; }
		if (!confirm('Снять сотрудника с выбранных смен и изменить график?')) return;
		submit.disabled = true;
		const epoch = sessionEpoch, member = employee.value;
		const key = ['schedule:removal', config.url, me.id, activeBranch, version.id, member, ...days].join(':');
		try {
			let command;
			try {
				command = sessionStorage.getItem(key) ?? crypto.randomUUID();
				sessionStorage.setItem(key, command);
			} catch { status.textContent = 'Разрешите сохранение данных сайта для безопасного повтора.'; return; }
			await scheduleLifecycle.request('remove_staff_shifts', {
				p_command: command, p_version: version.id, p_employee: member, p_days: days, p_reason: reason,
			});
			try { sessionStorage.removeItem(key); } catch {}
			if (sessionEpoch !== epoch) return;
			status.textContent = 'Сотрудник снят с выбранных смен.';
			$('#shiftRemovalReason').value = '';
			pendingTopics.add('schedule');
			queuePortalSync(0);
		} catch (error) {
			if (sessionEpoch === epoch) status.textContent = error.message || 'Не удалось подтвердить снятие.';
		} finally { submit.disabled = false; }
	};
}

/* Отображение выбранной публикации и личного календаря сотрудника. */
function renderSchedule() {
	let id = Number($('#versionSelect').value);
	let latest = versions.find((v) => v.period_id === period()?.id);
	// Админ может просматривать версии, официант видит только актуальную.
let chosen =
	me.role === 'admin' && schedulePage() === 'history'
		? versions.find((v) => v.id === id && v.period_id === period()?.id) || latest
		: latest;
	let rows = chosen ? archiveRows.filter((x) => x.version_id === chosen.id) : [];
	$('#publishedInfo').textContent = chosen
		? 'Опубликован: ' + new Date(chosen.created_at).toLocaleString('ru-RU')
		: 'График ещё не опубликован.';
	const shortageList = $('#shiftShortages');
	shortageList.replaceChildren(...(chosen?.shift_shortages || []).map(shortage => {
		const item = document.createElement('li');
		item.textContent = `${label(shortage.day)} · ${shortage.label}: назначено ${shortage.actual}, минимум ${shortage.minimum}`;
		return item;
	}));
	shortageList.hidden = !shortageList.children.length;
	renderShiftRemoval(chosen, rows);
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
	const [, , , activeDay] = portalRoute().split('/');
	const details = $('#shiftDetails');
	details.hidden = !activeDay || !portalRoute().startsWith('home/schedule/personal/');
	if (!details.hidden) {
		const own = mine.find(row => row.day === activeDay);
		const summary = document.createElement('section');
		const heading = document.createElement('h2');
		heading.textContent = own ? label(own.day) : 'Смена недоступна';
		const entry = document.createElement('p');
		entry.textContent = own ? scheduleShift(latest, own.shift).name : 'Откройте свою смену из опубликованного графика.';
		summary.append(heading, entry, portalLink('home/schedule/personal', 'Мой график'));
		if (details.firstElementChild) details.firstElementChild.replaceWith(summary);
		else details.append(summary);
		if (me.role === 'staff' && own && own.day >= (workingOperatingDay ?? workingCalendarDay ?? bishkekToday())) {
			void renderShiftTimeOff(own, heading);
			renderShiftSwapForm(own, details);
		} else $('#shiftDetailsSwap')?.remove();
	}
	if (!mine.length) {
		showPersonalScheduleState(latest?.venue_closed ? 'Заведение закрыто на весь выбранный период.' : latest ? 'У вас нет назначенных смен на выбранный период' :
			'График на выбранный период ещё не опубликован');
		if (latest?.venue_closed) {
			$('#myScheduleTotals').textContent = 'Рабочих дней: 0 · Выходных: ' + dates.length;
			$('#myScheduleTotals').hidden = false;
		}
		return;
	}
	showPersonalScheduleState('');
	const mineByDay = new Map(mine.map(row => [row.day, row]));
	const today = workingCalendarDay ?? bishkekToday();
	const next = mine.find(row => row.day > today);
	$('#myScheduleTotals').textContent = 'Рабочих дней: ' + mineByDay.size + ' · Выходных: ' + (dates.length - mineByDay.size);
	$('#myScheduleTotals').hidden = false;
	$('#myScheduleLegend').hidden = Boolean(latest.service_snapshot?.shifts);
	$('#mySchedule').innerHTML = renderTemplate('tpl-render-schedule-div-2', {
				days: dates
					.map((d) => {
						const x = mineByDay.get(d);
						const shift = scheduleShift(latest, x?.shift);
						let isPast = d < today;
						const actionable = x && d >= (workingOperatingDay ?? today);
						let isToday = d === today;
						let isNext = !!x && next?.day === d;
						let marker = isToday ? 'Сегодня' : isNext ? 'Ближайшая' : '';
						return renderTemplate('tpl-render-schedule-div', {
							tileTag: actionable ? 'button' : 'div',
							action: actionable ? 'Открыть смену ' : '',
							buttonAttributes: actionable ? 'type="button" data-shift-day="' + d + '"' : '',
							hasShift: x ? 'has-shift' : '',
							isPast: isPast ? 'is-past' : '',
							isToday: isToday ? 'is-today' : '',
							isNext: isNext ? 'is-next' : '',
							dateLabel: esc(label(d)),
							shiftName: esc(shift.name),
							markerLabel: marker ? ', ' + marker : '',
							date: esc(label(d)),
							shift: esc(shift.label.toUpperCase()),
							shiftStyle: shift.configured ? shift.color : '',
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
$('#mySchedule').onclick = event => {
	const button = event.target.closest('[data-shift-day]');
	if (button && period()) navigatePortal('home/schedule/personal/' + button.dataset.shiftDay + '/' + period().id);
};
$('#versionSelect').onchange = renderSchedule;
$('#editPublished').onclick = run(async () => {
	const p = period();
	const base = latestScheduleVersion(p?.id);
	if (!canEditSchedulePeriod(p) || me.role !== 'admin' || base === null || localDraftConflict()) return;
	if (
		(draftDirty || workflowDraft) &&
		!confirm('Заменить текущий черновик копией опубликованного графика?')
	)
		return;
	const snapshot = JSON.stringify([draft, draftInputs, draftDirty, workflowDraft?.workflow_revision]);
	const epoch = sessionEpoch;
	const copied = assigned
		.filter(
			(x) =>
				x.period_id === p.id &&
				profiles.some((p) => p.id === x.user_id && p.role === 'staff'),
		)
		.map(({ user_id, day, shift }) => ({
			user_id,
			day,
			shift,
		}));
	if (p.collection_deadline) {
		const [config, preferences, settings] = await Promise.all([
			readSchedulePlanning(p, () => epoch === sessionEpoch && latestScheduleVersion(p.id) === base),
			scheduleLifecycle.request('schedule_preparation_preferences', { p_period: p.id }),
			scheduleLifecycle.request('period_settings', { p_period: p.id }),
		]);
		if (epoch !== sessionEpoch || period()?.id !== p.id) return;
		if (!canEditSchedulePeriod(period()) || latestScheduleVersion(p.id) !== base ||
			snapshot !== JSON.stringify([draft, draftInputs, draftDirty, workflowDraft?.workflow_revision]))
			throw Error('График или черновик изменился. Проверьте текущую версию и повторите действие.');
		p.preferences_revision = preferences.revision;
		prefs = preferences.rows;
		generatedPeriodSettings = { id: p.id, revision: settings?.revision ?? null };
		draftInputs = { revision: workflowDraft?.workflow_revision ?? null, preferences: preferences.revision, branch: config.revision ?? null };
	} else draftInputs = { revision: workflowDraft?.workflow_revision ?? null };
	draftBaseVersion = base;
	draft = copied;
	draftDirty = true;
	$('#publicationStatus').hidden = true;
	const stored = storeLocalDraft();
	renderDraft();
	editorButtons();
	notice(stored ? 'Актуальный график скопирован в черновик.' : 'График скопирован. Сохранить копию в этой вкладке не удалось.');
});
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
	resetPortalNavigation();
	window.closePortalProfile?.();
	$('#profileView').hidden = true;
	tenantData = null;
	$('#managementView').hidden = true;
	$('#managementView').replaceChildren();
	sessionEpoch++;
	draftGeneration = null;
	editorRequest++;
	editorLoading = periodLoading = false;
	draftLoadFailure = '';
	editorPeriod = null;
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
	workflowDraft = draftInputs = undefined;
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
	try { localStorage.removeItem(authStorageKey); }
	catch { return; } // Avoid reloading into a session whose cached token could not be cleared.
	if (hadPortal) {
		try { sessionStorage.setItem('portal:auth-notice', message || 'Войдите в портал снова.'); } catch {}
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
	if (syncRunning || publishing || periodLoading || (draftGeneration && (pendingTopics.has('catalog') || pendingTopics.has('schedule')))) {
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
		if (schedule) publishedPeriods = null;
		if (topics.has('catalog')) await refresh({ preserveEditor: true, daily: false });
		else if (schedule) await loadPeriod({ preserveEditor: true, daily: false });
		if (epoch !== sessionEpoch) return;
		if (schedule && visibleAdminView('schedule') && schedulePage() === 'draft' && period()) {
			// The user can start generation while the catalog request is already in flight.
			if (draftGeneration || periodLoading) pendingTopics.add('catalog');
			else if (!draftLoadFailure && !pendingTopics.has('catalog')) {
				editorPeriod = null;
				await ensureScheduleEditor();
			}
		}
		if (epoch !== sessionEpoch) return;
		const jobs = [];
		const daily = dailyScheduleReader();
		const previousCalendarDay = workingCalendarDay;
		const tasks = portalModule('tasks') && (schedule || topics.has('tasks'));
		const zones = schedule || topics.has('zones');
		if ($('#dashboard').hidden || $('#app').hidden) {
			if (tasks || zones) homeDailyStale = true;
		} else {
			if (tasks) jobs.push(loadTasks({ preserveEditor: true, daily }));
			if (zones) jobs.push(renderToday({ propagate: true, daily }));
			if (schedule) jobs.push(renderWorkActions(daily));
		}
		await Promise.all(jobs);
		if (epoch !== sessionEpoch) return;
		if (portalRoute() === 'home/schedule/personal' && workingCalendarDay !== previousCalendarDay) {
			await preparePublishedSchedule(() => epoch === sessionEpoch && portalRoute() === 'home/schedule/personal');
		}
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
	if (!healthTimer) healthTimer = setInterval(scheduleAuthCheck, portalHeartbeatMs);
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
				rememberBranch(user.id, result.data);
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
			if (me?.role === 'admin' && !pendingTopics.has('catalog') && !pendingTopics.has('schedule') && portalModule('schedule') && !$('#app').hidden &&
				!$('#dashboard').hidden && $('#dashboard').dataset.screen === 'home') {
				// The reminder window can change without a write or a new branch revision.
				void renderWorkActions();
				const context = await dailyScheduleReader().workday().catch(() => null);
				if (epoch === sessionEpoch && context &&
					(context.day !== workingOperatingDay || context.calendar !== workingCalendarDay)) {
					pendingTopics.add('tasks');
					pendingTopics.add('zones');
				}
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
	const team = $('.today-card');
	if (me.role === 'staff') team.before($('#tasksCard'));
	else team.after($('#tasksCard'));
	try {
		pendingTopics.clear();
		activeBishkekDate = bishkekToday();
		workingCalendarDay = undefined;
		workingOperatingDay = undefined;
		homeDailyStale = true;
		await Promise.all([readPortalRevisions(), readOperations().catch(() => null), refresh({ initial: true, daily: false })]);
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
		patronymic: '', gender: $('#registerGender').value,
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
$('#openProfile').onclick = () => {
	$('#accountMenu').open = false;
	navigatePortal('home/profile');
};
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
	let signedOut = false;
	try {
		const result = await db.auth.signOut({ scope: 'local' });
		signedOut = !result.error;
	} finally {
		try {
			localStorage.removeItem(authStorageKey);
			location.reload();
		} catch {
			if (!signedOut) displayLogin('Не удалось подтвердить выход. Разрешите сохранение данных сайта, затем снова войдите и выйдите из аккаунта.');
		}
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
	selectedPeriod = $('#periodSelect').value;
});
window.addEventListener('beforeunload', (e) => {
	if ((draftDirty && !storeLocalDraft()) || $('#managementView').querySelector('form[data-unsaved]')) {
		e.preventDefault();
		e.returnValue = '';
	}
});
$('#saveAvailability').onclick = run(async () => {
	const p = period();
	const epoch = sessionEpoch;
	if (!scheduleLifecycle.open(p) || !confirm('Сохранить пожелания? Пустые дни будут выходными.')) return;
	let rows = [];
	document.querySelectorAll('#availabilityGrid .day').forEach((el) => {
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
				period_id: p.id,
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
	try {
		check(
			await db.from('availability').upsert(rows, {
				onConflict: 'period_id,user_id,day',
			}),
		);
		const saved = check(await db.from('availability').select('*').eq('period_id', p.id).eq('user_id', me.id));
		if (epoch !== sessionEpoch || period()?.id !== p.id) return;
		prefs = saved;
		p.ownSubmitted = true;
		renderAvailability();
		homeDailyStale = true;
		if ($('#dashboard').dataset.screen === 'preferences') navigatePortal('home');
		else void renderWorkActions();
		if (!p.collection_deadline) notice('Пожелания отправлены');
	} catch (err) {
		button.disabled = false;
		throw err;
	}
});
async function selectLifecyclePeriod(id) {
	const target = periods.find(item => String(item.id) === id);
	if (!target || target.id === period()?.id) return;
	if (me.role === 'admin' && $('#activeDepartmentFilter').value !== target.department_id) {
		$('#activeDepartmentFilter').value = target.department_id ?? '';
		await refresh({ daily: false });
	}
	$('#periodSelect').value = id;
	rememberPeriod();
	await loadPeriod({ daily: false });
}

let collectionDefaultsRequest = 0;
let collectionDefaults;
function updateCollectionWindow() {
	const start = $('#start').value;
	const field = $('#collectionDeadline');
	const defaults = collectionDefaults;
	if (!defaults) return;
	const manual = start === defaults.today;
	field.disabled = manual;
	field.required = !manual;
	$('#collectionDeadlineField').hidden = manual;
	field.max = start ? dayAdd(start, -1) : '';
	const end = $('#end').value;
	const department = $('#periodDepartment').value;
	const overlap = periods.some(p => p.department_id === department && start <= p.end_date && end >= p.start_date);
	const gap = !start ? '' : end && end < start ? 'Дата окончания раньше начала периода.' :
		overlap ? 'Периоды не должны пересекаться.' : scheduleLifecycle.gap(periods, department, start, end);
	$('#periodGap').textContent = gap;
	$('#periodGap').hidden = !gap;
	const message = manual ? 'Период начинается сегодня. Составьте график вручную без сбора пожеланий.' :
		field.value && (field.value < field.min || start && field.value >= start) ?
			'Выберите срок от сегодняшнего дня до дня перед началом периода.' :
			'Сбор откроется сразу. Укажите последний день приёма пожеланий.';
	$('#collectionDeadlineHelp').textContent = [message, 'Часовой пояс ' + defaults.timezone + '.'].filter(Boolean).join(' ');
}

async function renderCollectionDefaults(route = portalRoute(), current = () => schedulePage() === 'create') {
	const request = ++collectionDefaultsRequest;
	const epoch = sessionEpoch;
	const field = $('#collectionDeadline');
	const help = $('#collectionDeadlineHelp');
	const selected = route.match(/^admin\/schedule\/periods\/create\/([\da-f-]{36})$/)?.[1];
	const selector = $('#periodDepartment');
	if (selected && [...selector.options].some(option => option.value === selected)) selector.value = selected;
	$('#collectionDeadlineField').hidden = help.hidden = !selector.value;
	field.required = false;
	collectionDefaults = null;
	field.disabled = Boolean(selector.value);
	if (!selector.value) return;
	const submit = $('#periodForm button[type="submit"], #periodForm button');
	submit.disabled = true;
	help.textContent = 'Проверяем срок сбора…';
	try {
		const defaults = await scheduleLifecycle.request('schedule_collection_defaults', { p_department: selector.value });
		if (epoch !== sessionEpoch || request !== collectionDefaultsRequest || !current()) return;
		if (!defaults) { help.hidden = true; return; }
		field.min = $('#start').min = defaults.today;
		if (!$('#start').value || $('#start').value < defaults.today) $('#start').value = defaults.start;
		collectionDefaults = { ...defaults, department: selector.value };
		field.value = defaults.deadline && defaults.deadline < $('#start').value ? defaults.deadline : '';
		updateCollectionWindow();
	} finally {
		if (request === collectionDefaultsRequest) submit.disabled = !collectionDefaults;
	}
}
$('#periodDepartment').onchange = run(() => renderCollectionDefaults('admin/schedule/periods/create'));
for (const id of ['#start', '#end', '#collectionDeadline']) $(id).addEventListener('input', updateCollectionWindow);

$('#periodForm').onsubmit = run(async (e) => {
	e.preventDefault();
	if (
		draftDirty &&
		!confirm('Есть несохранённые правки черновика. Создать период без сохранения?')
	)
		return;
	let a = $('#start').value,
		b = $('#end').value;
	if (b < a) throw Error('Дата окончания раньше начала периода.');
	const department = $('#periodDepartment').value;
	let overlaps = periods.some(p => (!department || p.department_id === department) && a <= p.end_date && b >= p.start_date);
	if (overlaps) throw Error('Периоды не должны пересекаться.');
	if (!department || collectionDefaults?.department !== department)
		throw Error('Не удалось определить подразделение и срок. Обновите страницу.');
	const gap = scheduleLifecycle.gap(periods, department, a, b);
	if (gap && !confirm(gap + ' Создать период?')) return;
	const manual = a === collectionDefaults.today;
	const createdId = await scheduleLifecycle.request('create_schedule_collection', {
		p_department: department, p_name: $('#periodName').value.trim(), p_start: a, p_end: b,
		p_deadline: manual ? null : $('#collectionDeadline').value || null,
	});
	if (!createdId) throw Error('Не удалось подтвердить создание периода. Обновите список.');
	$('#activeDepartmentFilter').value = department;
	await refresh();
	$('#periodSelect').value = createdId;
	rememberPeriod();
	await loadPeriod();
	notice(manual ? 'Период создан без сбора пожеланий.' : 'Период создан. Сбор пожеланий открыт.');
	if (schedulePage() === 'create') navigatePortal(manual ? scheduleLifecycle.draftRoute(createdId) : 'admin/schedule/requests/' + createdId);
});
$('#generate').onclick = run(async () => {
	if (draftGeneration || $('#generate').disabled) return;
	const p = period();
	if (!p) throw Error('Сначала создайте период.');
	const epoch = sessionEpoch;
	const branch = activeBranch;
	const request = Symbol('draft generation');
	draftGeneration = request;
	const current = () => draftGeneration === request && epoch === sessionEpoch && activeBranch === branch &&
		period()?.id === p.id && period().department_id === p.department_id;
	const original = JSON.stringify([draft, draftInputs, draftDirty]);
	const revision = workflowDraft?.workflow_revision ?? null;
	editorButtons();
	try {
		const [planningResult, preferences, settings, shared] = await readDraftInputs([
			readSchedulePlanning(p, current),
			p.collection_deadline ? scheduleLifecycle.request('schedule_preparation_preferences', { p_period: p.id }) : null,
			db.rpc('period_settings', { p_period: p.id }).then(check),
			db.from('schedule_drafts').select('workflow_revision').eq('period_id', p.id).maybeSingle().then(check),
		]);
		if (!current()) return;
		if (!canEditSchedulePeriod(period()) || editorPeriod !== p.id)
			throw Error('Данные периода изменились. Проверьте доступ к черновику.');
		if (original !== JSON.stringify([draft, draftInputs, draftDirty]))
			throw Error('Черновик изменился во время расчёта. Ваши правки сохранены в редакторе.');
		if ((shared?.workflow_revision ?? null) !== revision) {
			editorPeriod = null;
			await ensureScheduleEditor();
			if (current()) notice('Общая версия изменилась. Проверьте черновик перед повторным расчётом.');
			return;
		}
		const operations = currentOperations();
		if (!currentStaffing() && !operations) throw Error('Укажите потребность и типы смен в настройках филиала.');
		if ((draftDirty || workflowDraft) && !confirm('Заменить текущий черновик новым?')) return;
		const planning = operations ?? branchScheduling.configuration(true);
		if (!planning.shifts.some(shift => shift.active) || !planning.intervals.length)
			throw Error('Добавьте рабочие интервалы и активные типы смен.');
		const days = settings?.settings?.days;
		if (preferences) {
			prefs = preferences.rows;
			period().preferences_revision = preferences.revision;
		}
		const best = branchScheduling.plan({ ...planningInput(planning), daySettings: days });
		periodPlanning = { id: p.id, days };
		draftInputs = preferences ? { revision, preferences: preferences.revision, branch: planningResult.revision ?? null } : { revision };
		generatedPeriodSettings = { id: p.id, revision: settings?.revision ?? null };
		draftBaseVersion = versions.find(v => v.period_id === p.id)?.id ?? null;
		draft = best;
		draftDirty = true;
		const stored = storeLocalDraft();
		renderDraft();
		notice(stored ? 'Черновик составлен. Проверьте его и исправьте при необходимости.' :
			'Черновик составлен, но копию в этой вкладке сохранить не удалось.');
	} catch (error) {
		if (current()) throw error;
	} finally {
		if (draftGeneration === request) {
			draftGeneration = null;
			editorButtons();
			queuePortalSync();
		}
	}
});
async function persistDraft(submit = false) {
	if (editorLoading) return;
	const conflict = localDraftConflict();
	if (conflict) throw Error(conflict + ' Сверьте несохранённые правки с актуальной версией.');
	const id = period()?.id;
	if (!id) throw Error('Сначала выберите период.');
	const epoch = sessionEpoch;
	const key = localDraftKey(id);
	const snapshot = JSON.stringify(draft);
	const pending = sessionStorage.getItem(key);
	const p = period();
	let revision;
	if (p.collection_deadline) {
		if (!draftInputs) throw Error('Сначала составьте черновик.');
		revision = await scheduleLifecycle.request('save_schedule_workflow_draft', {
			p_period: id, p_rows: JSON.parse(snapshot), p_expected: draftInputs.revision,
			p_preferences: draftInputs.preferences, p_branch_revision: draftInputs.branch,
			p_period_revision: generatedPeriodSettings?.id === id ? generatedPeriodSettings.revision : null,
			p_base_version: draftBaseVersion, p_submit: submit,
		});
		if (epoch !== sessionEpoch || period()?.id !== id) return;
	} else {
		revision = check(await db.rpc('save_unmanaged_schedule_draft', {
			p_period: id, p_rows: JSON.parse(snapshot), p_expected: draftInputs?.revision ?? null,
			p_base_version: draftBaseVersion, p_period_revision: generatedPeriodSettings?.id === id ? generatedPeriodSettings.revision : null,
		}));
	}
	if (epoch !== sessionEpoch || period()?.id !== id) return;
	draftInputs = { ...draftInputs, revision };
	const latest = check(await db.from('schedule_drafts').select('*').eq('period_id', id).maybeSingle());
	if (epoch !== sessionEpoch || period()?.id !== id) return;
	workflowDraft = latest;
	if (workflowDraft?.workflow_revision !== revision) {
		editorButtons();
		throw Error('Общий черновик уже изменён. Проверьте новую версию.');
	}
	if (sessionStorage.getItem(key) === pending) sessionStorage.removeItem(key);
	if (epoch !== sessionEpoch || id !== period()?.id || JSON.stringify(draft) !== snapshot) return;
	draftDirty = false;
	editorButtons();
	renderDraft();
	notice(submit ? 'Черновик передан менеджеру.' : 'Черновик сохранён.');
	document.dispatchEvent(new Event('portal:data-changed'));
}
$('#saveDraft').onclick = run(() => persistDraft());
$('#submitScheduleDraft').onclick = run(() => persistDraft(true));
$('#reviewPreferences').onclick = run(async () => {
	const id = period()?.id;
	const epoch = sessionEpoch;
	const current = await scheduleLifecycle.request('schedule_preparation_preferences', { p_period: id });
	if (epoch !== sessionEpoch || period()?.id !== id || !draftInputs) return;
	prefs = current.rows;
	period().preferences_revision = current.revision;
	draftInputs.preferences = current.revision;
	draftDirty = true;
	storeLocalDraft();
	renderDraft();
	editorButtons();
	notice('Пожелания обновлены. Проверьте назначения перед сохранением.');
});
$('#reloadSharedDraft').onclick = run(async () => {
	if (!confirm('Загрузить актуальное состояние? Несохранённые правки в этой вкладке будут удалены.')) return;
	if (await ensureScheduleEditor(true)) notice(workflowDraft ? 'Общий черновик загружен.' : 'Актуальное состояние загружено. Активного черновика нет.');
});
let publishing = false;
let preparingPublication = false;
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
	if (!locked) { syncPeriodNavigation(); queuePortalSync(); }
}
function publicationStorageKey(periodId) {
	return 'schedule:publication:' + config.url + ':' + me.id + ':' + activeBranch + ':' + periodId;
}

function publicationDraftMarker(periodId) {
	try { return sessionStorage.getItem(localDraftKey(periodId)); }
	catch { return undefined; }
}

const publicationStorageError = 'Публикация недоступна. Разрешите сохранение данных сайта и повторите попытку.';

function showPublicationStorageError(message) {
	const status = $('#scheduleWorkflowStatus');
	status.textContent = message;
	status.hidden = false;
}

function readPendingPublication(period) {
	let raw;
	try { raw = localStorage.getItem(publicationStorageKey(period.id)); }
	catch { return { error: publicationStorageError }; }
	if (raw === null) return {};
	// An unreadable record may belong to a committed request whose response was lost.
	const damaged = { error: 'Не удалось прочитать сохранённый запрос. Сверьте график в другой вкладке и обратитесь к администратору.' };
	let request;
	try { request = JSON.parse(raw); }
	catch { return damaged; }
	const managed = Boolean(period.collection_deadline);
	const requestId = managed ? request?.p_request : request?.p_request_id;
	const revision = value => Number.isSafeInteger(value) && value >= 0;
	const optionalRevision = value => value == null || revision(value);
	if (typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) return damaged;
	if (managed) {
		if (request.p_period !== period.id || !revision(request.p_revision) || 'p_request_id' in request) return damaged;
	} else if ('p_request' in request || request.p_period_id !== period.id ||
		!('p_expected_version' in request) || !optionalRevision(request.p_expected_version) ||
		!optionalRevision(request.p_staffing_revision) || !optionalRevision(request.p_period_revision) ||
		!optionalRevision(request.p_draft_revision) || !Array.isArray(request.p_rows) ||
		!request.p_rows.every(row => typeof row?.user_id === 'string' && typeof row.day === 'string' && typeof row.shift === 'string')) {
		return damaged;
	}
	return { raw, request };
}

$('#publish').onclick = run(async () => {
	if (publishing || preparingPublication || editorLoading || me?.role !== 'admin') return;
	const p = period();
	if (!p) throw Error('Сначала выберите период.');
	const key = publicationStorageKey(p.id);
	const { raw: saved, request: pendingRequest, error } = readPendingPublication(p);
	if (error) {
		showPublicationStorageError(error);
		return;
	}
	if (!saved && localDraftConflict()) return;
	let request = pendingRequest;

	if (request) {
		if (!confirm('Повторить предыдущую попытку с тем же графиком?')) return;
	} else if (p.collection_deadline) {
		if (!workflowDraft && !draftDirty) throw Error('Сначала составьте черновик.');
		if (draftInputs && Number(draftInputs.preferences) !== Number(p.preferences_revision))
			throw Error('Пожелания изменились. Проверьте их и обновите черновик.');
		const warnings = issues(draft);
		if (warnings.length && !confirm(`Есть предупреждения (${warnings.length}). Продолжить?`)) return;
		if (!confirm('Утвердить и опубликовать график? Сбор пожеланий завершится.')) return;
		const epoch = sessionEpoch;
		preparingPublication = true;
		try { if (draftDirty) await persistDraft(); }
		finally { preparingPublication = false; }
		if (epoch !== sessionEpoch || period()?.id !== p.id || !workflowDraft?.workflow_revision) return;
		if (draftDirty || workflowDraft.workflow_revision !== draftInputs?.revision) throw Error('Проверьте последнюю версию черновика.');
		request = { p_period: p.id, p_revision: workflowDraft.workflow_revision, p_request: crypto.randomUUID() };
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
			p_rows: closed ? [] : draft.map(({ user_id, day, shift }) => ({ user_id, day, shift })),
			p_expected_version: draftBaseVersion,
			p_request_id: crypto.randomUUID(),
			p_staffing_revision: settings.revision,
			p_draft_revision: draftInputs?.revision ?? null,
		};

		if (applied?.revision != null) request.p_period_revision = applied.revision;
	}
	const stored = saved ?? JSON.stringify(request);
	if (!saved) {
		let competingRequest;
		try {
			competingRequest = localStorage.getItem(key) !== null;
			if (!competingRequest) localStorage.setItem(key, stored);
		} catch {
			showPublicationStorageError(publicationStorageError);
			return;
		}
		if (competingRequest) throw Error('В другой вкладке уже начата публикация. Проверьте её результат перед повтором.');
	}

	const clearRequest = () => {
		try { if (localStorage.getItem(key) === stored) localStorage.removeItem(key); }
		catch {} // Keep a known server result even when the local record cannot be cleared.
	};

	const pendingDraft = publicationDraftMarker(p.id);
	const belongsToRequest = request.p_request ? !saved && request.p_revision === draftInputs?.revision :
		request.p_expected_version === draftBaseVersion &&
		(!('p_draft_revision' in request) || request.p_draft_revision === (draftInputs?.revision ?? null)) &&
		JSON.stringify(request.p_rows) === JSON.stringify(draft.map(({ user_id, day, shift }) => ({ user_id, day, shift })));
	lockPublication(true);
	try {
		const result = request.p_request ? await db.rpc('publish_schedule_workflow', request) : 'p_draft_revision' in request
			? await db.rpc('publish_unmanaged_schedule_draft', {
				p_period: request.p_period_id, p_rows: request.p_rows, p_base_version: request.p_expected_version,
				p_request: request.p_request_id, p_branch_revision: request.p_staffing_revision,
				p_period_revision: request.p_period_revision ?? null, p_draft_revision: request.p_draft_revision,
			}) : request.p_period_revision == null
			? await db.rpc('publish_schedule_once', request)
			: await db.rpc('publish_department_schedule', {
				p_period: request.p_period_id, p_rows: request.p_rows,
				p_expected_version: request.p_expected_version, p_request_id: request.p_request_id,
				p_branch_revision: request.p_staffing_revision, p_period_revision: request.p_period_revision,
			});
		if (result.error) {
			// A known PostgreSQL error confirms rollback. Transport and gateway failures
			// are ambiguous and must retain the original request for retry.
			if (/^(?:P0001|PT409|42501|57014|22[A-Z0-9]{3}|23[A-Z0-9]{3})$/.test(result.error.code)) {
				clearRequest();
				if (result.error.code === '57014') {
					throw Error('Публикация отменена сервером по таймауту. График не опубликован, повторите позже.');
				}
				throw result.error;
			}
			throw Error('Ответ о публикации не подтверждён. Нажмите «Опубликовать» для безопасного повтора.');
		}

		clearRequest();
		const newerLocalEdit = draftDirty && (!belongsToRequest || pendingDraft === undefined || publicationDraftMarker(p.id) !== pendingDraft);
		if (!newerLocalEdit) {
			discardLocalDraft();
			draftDirty = false;
			workflowDraft = draftInputs = undefined;
			editorPeriod = null;
			$('#draftGrid').replaceChildren();
			$('#draftInfo').replaceChildren();
		}
		$('#publicationStatus').hidden = false;
		$('#publicationMessage').textContent = 'График опубликован. Задачи и зоны обработаны.';
		if (request.p_request) $('#status').hidden = true;
		if (request.p_request) await refresh({ preserveEditor: newerLocalEdit });
		else await loadPeriod({ preserveEditor: newerLocalEdit });
		document.dispatchEvent(new Event('portal:data-changed'));
		if (!request.p_request) notice('График опубликован, задачи и зоны обработаны.');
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

function managerTaskGroups(tasks, version, day) {
	const groups = new Map();
	for (const task of tasks) {
		const shift = task.shift?.replace(/^type:/, '') || '';
		if (!groups.has(shift)) groups.set(shift, []);
		groups.get(shift).push(task);
	}
	const names = new Map(profiles.map(person => [person.id, person.name]));
	const renderRows = rows => '<ul class="workday-task-list">' + rows.map(task =>
		'<li><strong>' + esc(task.title) + '</strong><span>' +
		esc(task.user_id ? names.get(task.user_id) || 'Сотрудник' : 'Без исполнителя') +
		'</span><span class="ds-status" data-tone="' + (task.done ? 'success' : 'neutral') + '">' +
		(task.done ? 'Выполнено' : 'Не выполнено') + '</span></li>',
	).join('') + '</ul>';
	return [...groups].map(([shift, rows]) => {
		const type = version.service_snapshot?.shifts?.find(item => item.id === shift) ??
			branchScheduling.legacy.find(item => item.id === shift);
		const name = type?.name || (shift === 'morning' ? 'Утро' : shift === 'evening' ? 'Вечер' : shift || 'Без смены');
		const ordered = [...rows].sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)) ||
			a.title.localeCompare(b.title, 'ru') || String(a.id).localeCompare(String(b.id)));
		const completed = rows.filter(task => task.done).length;
		const key = esc(JSON.stringify(['manager-tasks', version.id, day, shift]));
		return '<section class="workday-task-shift"><div class="workday-task-heading"><h3>' + esc(name) + '</h3><p>Выполнено ' +
			completed + ' из ' + rows.length + '</p></div>' + renderRows(ordered.slice(0, 1)) +
			(rows.length > 1 ? '<details class="workday-task-more" data-disclosure="' + key +
				'"><summary><span class="task-expand">Смотреть ещё</span><span class="task-collapse">Свернуть</span>' +
				'<span class="ux-visually-hidden"> · ' + esc(name) + '</span></summary>' +
				renderRows(ordered.slice(1)) + '</details>' : '') + '</section>';
	}).join('');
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
						key: esc(`${prefix}-${shift}-${done ? 'done' : 'pending'}`),
						open: done ? '' : 'open',
						title: done ? 'Выполнено' : 'Не выполнено',
						count: matching.length,
						content,
					});
				})
				.join('');
			return renderTemplate('tpl-task-group', {
				key: esc(`${prefix}-${shift}`),
				open: prefix.startsWith('mine') ? 'open' : '',
				title: shift === 'morning' ? 'Утро' : shift === 'evening' ? 'Вечер'
					: esc(snapshot?.shifts?.find(type => type.id === shift.slice(5))?.name || 'Смена'),
				count: `${rows.filter((t) => t.done).length}/${rows.length}`,
				content,
			});
		})
		.join('');
}
// One snapshot for concurrent reads of the cards on the home screen.
function dailyScheduleReader() {
	const reads = new Map();
	const once = (key, request) => {
		if (!reads.has(key)) reads.set(key, Promise.resolve(request()).then(check));
		return reads.get(key);
	};
	const workday = () => once('workday', () => db.rpc('workspace_operating_days')).then(rows => {
		const selected = $('#activeDepartmentFilter').value || period()?.department_id;
		const context = rows.find(item => item.department_id === selected) ?? rows[0];
		const day = context?.operating_day;
		const visible = periodsInWorkspace();
		return { day, calendar: context?.calendar_day, zone: context?.timezone, department: context?.department_id,
			period: scheduleLifecycle.forDate(visible, day, context?.department_id) };
	});
	return {
		workday,
		version: (id) => once('version:' + id, () =>
			db.from('schedule_versions').select('id,service_snapshot,venue_closed').eq('period_id', id).order('id', { ascending: false }).limit(1)),
		roster: (id, day) => once('roster:' + id + ':' + day, () =>
			db.from('assignments').select('user_id,shift').eq('version_id', id).eq('day', day)),
	};
}

async function showNextShift(context, host, current) {
	const future = periodsInWorkspace().filter(item => item.end_date > context.day &&
		(!context.department || item.department_id === context.department));
	if (!future.length) return;
	const scheduled = await readPages((from, to) => db.from('schedule_versions').select('id,period_id,service_snapshot')
		.in('period_id', future.map(item => item.id)).order('id', { ascending: false }).range(from, to), current);
	const latest = new Map();
	for (const version of scheduled) if (!latest.has(version.period_id)) latest.set(version.period_id, version);
	const choices = [...latest.values()];
	if (!current() || !choices.length) return;
	let next;
	for (let offset = 0; offset < choices.length; offset += 100) {
		const batch = choices.slice(offset, offset + 100);
		const rows = check(await db.from('assignments').select('version_id,day,shift').eq('user_id', me.id)
			.in('version_id', batch.map(version => version.id)).gte('day', dayAdd(context.day, 1))
			.order('day', { ascending: true }).limit(1));
		if (!current()) return;
		if (rows[0] && (!next || rows[0].day < next.day)) next = rows[0];
	}
	if (!next) return;
	const version = choices.find(item => item.id === next.version_id);
	const info = scheduleShift(version, next.shift);
	const caption = document.createElement('p');
	caption.textContent = 'Ближайшая смена · ' + label(next.day) + ' ' + next.day.slice(0,4) + ' · ' + info.name;
	host.append(caption, portalLink('home/schedule/personal/' + next.day + '/' + version.period_id, 'Открыть смену'));
}

function renderNextSchedule(data) {
	const items = me?.role === 'admin' ? data?.periods.filter(item => item.prepares && item.open) ?? [] : [];
	const summary = $('#collectionSummary');
	summary.replaceChildren(...items.map(item => {
		const block = document.createElement('div');
		const deadline = scheduleLifecycle.deadlineDate({ collection_deadline: item.deadline, collection_timezone: item.timezone });
		const text = [item.department, item.name, label(item.start) + ' – ' + label(item.end)].filter(Boolean).join(' · ');
		block.innerHTML = '<strong>' + esc(text) + '</strong><p>Сбор открыт' +
			(deadline ? ' до конца дня ' + esc(label(deadline)) : '') + '</p>';
		if (item.participants != null) {
			const progress = document.createElement('progress');
			progress.max = item.participants || 1;
			progress.value = item.sent;
			progress.setAttribute('aria-label', 'Ответы сотрудников');
			const count = document.createElement('span');
			count.textContent = 'Ответили ' + item.sent + ' из ' + item.participants;
			block.append(count, progress);
		}
		block.append(portalLink('admin/schedule/requests/' + item.id, 'Посмотреть ответы'));
		return block;
	}));
	$('#nextSchedule').hidden = !items.length;
}

let workActionsRequest = 0;
async function renderWorkActions(daily = dailyScheduleReader()) {
	const token = ++workActionsRequest;
	const epoch = sessionEpoch;
	const list = $('#workdayActionList');
	const updates = $('#scheduleUpdates');
	if (!me || !portalModule('schedule')) {
		renderNextSchedule(null);
		updates.replaceChildren();
		list.replaceChildren();
		$('#workdayActions').hidden = true;
		return;
	}
	try {
		const data = await scheduleLifecycle.request('schedule_lifecycle_actions');
		if (token !== workActionsRequest || epoch !== sessionEpoch) return;
		const actions = data ? scheduleLifecycle.actions(data, me.role === 'admin') : [];
		renderNextSchedule(data);
		updates.replaceChildren();
		if (data) {
			scheduleLifecycle.apply(periods, data);
			if (me.role === 'staff') {
				for (const item of scheduleLifecycle.updates(data)) {
					if (item.state === 'active') {
						updates.append(portalLink('home/schedule/personal/period/' + item.id, 'Действующий график · ' + item.name));
					}
					if (item.own_submitted) {
						const date = scheduleLifecycle.deadlineDate({ collection_deadline: item.deadline, collection_timezone: item.timezone });
						const confirmed = document.createElement('span');
						const when = item.open ? (date ? ' · изменения до конца дня ' + label(date) : '') : ' · сбор закрыт';
						confirmed.append('Пожелания отправлены · ' + item.name + ' · ' + label(item.start) + ' – ' + label(item.end) + when + ' ',
							portalLink('home/preferences/' + item.id, item.open ? 'Изменить пожелания' : 'Посмотреть пожелания'));
						updates.append(confirmed);
					}
				}
			}
			const p = period();
			if (me.role === 'staff' && $('#dashboard').dataset.screen === 'preferences' && !scheduleLifecycle.open(p)) renderAvailability();
		} else if (me.role === 'staff') {
			const { day } = await daily.workday();
			const open = periods.filter(item => item.requests_open && (!day || item.end_date >= day));
			if (open.length) {
				const sent = await readPages((from, to) => db.from('availability').select('period_id,day')
					.eq('user_id', me.id).in('period_id', open.map(item => item.id))
					.order('period_id').order('day').range(from, to), () => epoch === sessionEpoch && token === workActionsRequest);
				for (const p of open) {
					const submittedDays = new Set(sent.filter(row => row.period_id === p.id).map(row => row.day));
					if (days(p).some(day => !submittedDays.has(day))) actions.push([
						'home/preferences/' + p.id, 'Подать пожелания', p.name,
					]);
				}
			}
		} else {
			const { day, period: active } = await daily.workday();
			if (active && !(await daily.version(active.id)).length) actions.push([
				'admin/schedule', 'Подготовить график', active.name,
			]);
			if (day && !active) actions.push(['admin/schedule/periods/create', 'Создать период', 'Для операционного дня ' + label(day)]);
		}
		const requestAction = await shiftRequestAction(() => token === workActionsRequest && epoch === sessionEpoch).catch(() => null);
		if (token !== workActionsRequest || epoch !== sessionEpoch) return;
		if (requestAction) actions.unshift(requestAction);
		list.replaceChildren(...actions.map(([route, title, note]) => {
			const item = document.createElement('li');
			const description = document.createElement('p');
			description.textContent = note;
			item.append(portalLink(route, title), description);
			return item;
		}));
		$('#workdayActions').hidden = !actions.length;
	} catch {
		if (token !== workActionsRequest || epoch !== sessionEpoch) return;
		renderNextSchedule(null);
		updates.replaceChildren();
		const error = document.createElement('li');
		const retry = document.createElement('button');
		retry.type = 'button';
		retry.className = 'secondary';
		retry.textContent = 'Повторить';
		retry.onclick = () => void renderWorkActions();
		error.append('Не удалось проверить ожидающие действия. ', retry);
		list.replaceChildren(error);
		$('#workdayActions').hidden = false;
	}
}

async function loadTasks({ daily = dailyScheduleReader() } = {}) {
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
		const [result, workday] = await Promise.all([
			db.rpc('staff_active_tasks'),
			daily.workday().catch(() => null),
		]);
		const rows = check(result) || [];
		if (token !== tasksRequest || !me) return;
		card.hidden = false;
		rememberDisclosures(list);
		const mine = rows.filter(task => task.user_id === me.id);
		const dates = [...new Set(mine.map(task => task.day))];
		const dayLabel = day => day && new Intl.DateTimeFormat('ru-RU', {
			day: 'numeric', month: 'long', timeZone: 'UTC',
		}).format(new Date(day + 'T12:00:00Z'));
		const operationalDate = workday?.day && workday.day !== workday.calendar ? workday.day : null;
		$('#workdayTaskTitle').textContent = operationalDate ? 'Задачи смены' : 'Задачи на сегодня';
		const showCommonDate = operationalDate && dates.every(day => day === operationalDate);
		$('#taskWorkdayDate').textContent = showCommonDate ? 'Операционный день · ' + dayLabel(operationalDate) : '';
		$('#taskWorkdayDate').hidden = !showCommonDate;
		const renderStaffGroups = () => dates
			.map(day => {
				const group = mine.filter(task => task.day === day);
				const label = day && (dates.length > 1 || day !== (workday?.day || day) || !workday?.day)
					? '<h3>Операционный день задач · ' + esc(dayLabel(day)) + '</h3>' : '';
				return label + taskGroups(group, 'mine-' + day, true, group[0].service_snapshot);
			}).join('');
		$('#taskProgress').textContent = mine.length ? 'Выполнено ' + mine.filter(task => task.done).length + ' из ' + mine.length : '';
		list.innerHTML = mine.length ? renderStaffGroups() : '<p>Актуальных задач нет.</p>';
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
	$('#workdayTaskTitle').textContent = 'Задачи на сегодня';
	$('#taskWorkdayDate').hidden = true;
	$('#taskProgress').textContent = '';
	const { day: today, period: p } = await daily.workday();
	if (token !== tasksRequest || !me) return;
	card.hidden = false;
	if (!p) {
		list.replaceChildren('На сегодня период не создан. ', portalLink('admin/tasks', 'Все задачи'));
		return;
	}
	const latest = await daily.version(p.id);
	if (token !== tasksRequest || !me) return;
	if (!latest[0]) {
		list.replaceChildren('График на сегодня ещё не опубликован. ', portalLink('admin/tasks', 'Все задачи'));
		return;
	}
	const tasks = await db.from('task_items').select('id,day,shift,title,user_id,done,description')
		.eq('version_id', latest[0].id).eq('day', today);
	if (token !== tasksRequest) return;
	// Запоминаем действия в раскрывающихся списках, сделанные во время запроса.
	rememberDisclosures(list);
	const rows = check(tasks);
	if (rows.length && rows.every(task => task.done)) $('#taskProgress').textContent = 'Все задачи выполнены.';
	const focusedGroup = list.contains(document.activeElement)
		? document.activeElement.closest('details[data-disclosure]')?.dataset.disclosure : null;
	list.innerHTML = rows.length ? managerTaskGroups(rows, latest[0], today) : '<p>На этот операционный день задач нет.</p>';
	list.append(portalLink('admin/tasks', 'Все задачи'));
	restoreDisclosures(list);
	if (focusedGroup) [...list.querySelectorAll('details[data-disclosure]')]
		.find(group => group.dataset.disclosure === focusedGroup)?.querySelector('summary')?.focus();
}
// Запуск распределения для уже опубликованного графика.
{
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
		if (!confirm('Добавить недостающие задачи за весь период «' + periodCaption(selected) + '»?')) return;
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
	const periodLabel = card.querySelector('[data-z-period]');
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
			periodLabel.textContent = 'Сначала выберите период.';
			status.textContent = '';
			return;
		}
		periodLabel.textContent = `Период: ${selected.name}`;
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
		const content = $('#todayContent');
		const mine = $('#myWorkdayContent');
		const staff = me?.role === 'staff';
		const current = () => token === todayRequest && Boolean(me);
		$('#myWorkday').hidden = !staff;
		if (!content.hasChildNodes()) content.textContent = 'Загружаем состав смен…';
		try {
			const context = await daily.workday();
			if (!current()) return;
			const { day, calendar, zone, period: selected } = context;
			workingCalendarDay = calendar;
			workingOperatingDay = day;
			const department = branchDepartments.find(item => item.id === context.department);
			const branch = tenantData?.branches.find(item => item.id === activeBranch);
			$('#workdayContext').textContent = [branch?.name, department?.name].filter(Boolean).join(' · ');
			$('#workdayDate').textContent = calendar ? new Intl.DateTimeFormat('ru-RU', {
				timeZone: zone, weekday: 'long', day: 'numeric', month: 'long',
			}).format(new Date()) : '';
			$('#todayDate').textContent = day ? 'Операционный день · ' + label(day) : '';

			const version = selected && (await daily.version(selected.id))[0];
			if (!current()) return;
			if (!version) {
				const message = !day ? 'Операционный день недоступен.' :
					selected ? 'График на сегодня ещё не опубликован.' : 'На сегодня период не создан.';
				content.textContent = message;
				mine.textContent = message;
				if (staff && day) await showNextShift(context, mine, current);
				return;
			}
			const [roster, zoneResult] = await Promise.all([
				daily.roster(version.id, day),
				portalModule('zones') ? db.from('zone_assignments')
					.select('user_id,shift,zone_code,zone_definitions(title,tables_label)')
					.eq('version_id', version.id).eq('day', day) : { data: [], error: null },
			]);
			if (!current()) return;
			const latest = check(await db.from('schedule_versions').select('id')
				.eq('period_id', selected.id).order('id', { ascending: false }).limit(1));
			if (!current()) return;
			if (latest[0]?.id !== version.id) throw Error('График изменился. Обновите страницу.');

			const names = new Map(profiles.map(person => [person.id, scheduleName(person.name)]));
			const planned = roster.filter(row => names.has(row.user_id));
			const snapshot = version.service_snapshot;
			const shifts = snapshot?.shifts ?? branchScheduling.legacy;
			const intervals = snapshot?.intervals ?? [{ id: 'morning', name: 'Утро' }, { id: 'evening', name: 'Вечер' }];
			const zoneRows = zoneResult.data ?? [];
			const zoneSummary = (person, interval) => {
				if (!portalModule('zones')) return '';
				if (zoneResult.error) return 'Зоны временно недоступны';
				const row = zoneRows.find(item => item.user_id === person.user_id && item.shift === interval);
				if (!row) return '';
				const configured = snapshot?.zones?.find(item => (item.code ?? item.id) === row.zone_code);
				const legacy = Array.isArray(row.zone_definitions) ? row.zone_definitions[0] : row.zone_definitions;
				return configured ? [configured.name, configured.items?.join(', ')].filter(Boolean).join(' · ') :
					legacy ? [legacy.title, legacy.tables_label && 'столы ' + legacy.tables_label].filter(Boolean).join(' · ') : '';
			};

			const count = new Set(planned.map(row => row.user_id)).size;
			const shiftsById = new Map(shifts.map(shift => [shift.id, shift]));
			const groups = intervals.map(interval => ({ id: interval.id, name: interval.name,
				members: planned.filter(row => shiftsById.get(row.shift)?.intervals.includes(interval.id)) }));
			const unmapped = planned.filter(row => !groups.some(group => group.members.includes(row)));
			if (unmapped.length) groups.push({ name: 'Другие смены', members: unmapped });
			content.innerHTML = count ? '<p data-team-count>Запланировано сотрудников: ' + count + '</p><div class="workday-groups">' +
				groups.filter(group => group.members.length).map(group => renderTemplate('tpl-full-shift-block-div', {
					heading: esc(group.name) + ' · ' + new Set(group.members.map(row => row.user_id)).size,
					employees: group.members.map(person => renderTemplate('tpl-full-shift-block-li', {
						name: esc(names.get(person.user_id)),
						zone: staff ? '' : esc(zoneSummary(person, group.id)),
					})).join(''),
				})).join('') + '</div>' : 'На этот операционный день смен нет.';
			if (!staff) return;

			const own = planned.find(row => row.user_id === me.id);
			if (own) {
				const shift = shifts.find(item => item.id === own.shift);
				const zones = (shift?.intervals ?? []).map(interval => zoneSummary(own, interval)).filter(Boolean);
				mine.innerHTML = '<p class="workday-shift-label"><strong>' + esc(shift ? branchScheduling.shiftLabel(shift) : own.shift) + '</strong></p>' +
					[...new Set(zones)].map(value => '<p>' + esc(value) + '</p>').join('');
			} else {
				const included = !version.venue_closed && check(await db.from('assignments').select('day')
					.eq('version_id', version.id).eq('user_id', me.id).limit(1)).length > 0;
				if (!current()) return;
				mine.textContent = version.venue_closed ? 'Заведение закрыто на весь выбранный период.' :
					!included ? 'В действующем графике у вас нет назначенных смен.' :
					day === calendar ? 'Сегодня у тебя выходной' : 'На этот операционный день смены нет.';
				await showNextShift(context, mine, current);
			}
		} catch (error) {
			if (!current()) return;
			content.textContent = 'Не удалось загрузить состав смен.';
			mine.textContent = 'Не удалось загрузить смену.';
			if (propagate) throw error;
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
function periodCaption(p) {
	return p.name + ' · ' + [p.start_date, p.end_date].map(date => label(date) + ' ' + date.slice(0, 4)).join(' – ');
}
function syncPeriodNavigation() {
	const main = $('#periodSelect'),
		admin = $('#adminPeriodSelect');
	const managed = new Map(periods.filter(p => p.collection_deadline).map(p => [String(p.id), p.name]));
	admin.replaceChildren(...[...main.options].map(option => managed.has(option.value) ?
		new Option(managed.get(option.value), option.value) : option.cloneNode(true)));
	admin.value = main.value;
	selectedPeriod = main.value;
	const p = period();
	$('#periodTaskTarget').textContent = p ? periodCaption(p) : 'Выберите рабочий период.';
	const link = $('#periodSettingsLink');
	const page = schedulePage();
	if (!visibleAdminView('tasks')) admin.closest('label').hidden = false;
	link.hidden = !visibleAdminView('schedule') || !page || ['settings', 'create'].includes(page) || !canEditSchedulePeriod(p);
	if (!link.hidden && !link.childElementCount) link.append(portalLink('admin/schedule/periods/settings', 'Потребность в сотрудниках'));
	const range = $('#schedulePeriodRange');
	range.hidden = !p?.collection_deadline || !schedulePage();
	range.textContent = p?.collection_deadline ? label(p.start_date) + ' – ' + label(p.end_date) : '';
}
function choosePeriod(value) {
	if (publishing) return;
	selectedPeriod = $('#periodSelect').value;
	$('#periodSelect').value = value;
	$('#periodSelect').dispatchEvent(new Event('change'));
}
$('#adminPeriodSelect').addEventListener('change', (event) => choosePeriod(event.target.value));
$('#publishedPeriodSelect').onchange = event => {
	if ($('#dashboard').dataset.screen !== 'schedule') navigatePortal('home/schedule/personal/period/' + event.target.value);
	else choosePeriod(event.target.value);
};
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
	remove.className = 'secondary';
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
function renderStaffingDefaults(selected, base, overrides) {
	const el = $('#branchDefaultValues');
	const staffing = currentStaffing();
	const operations = currentOperations() ?? (staffing && branchScheduling.configuration(true));
	if (!operations) {
		el.textContent = 'Нет данных о потребности филиала.';
		return;
	}
	const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
	const groups = new Map();
	for (const date of days(selected)) {
		const rule = base?.days?.[date];
		const needs = branchScheduling.requirements(operations, date, target, rule);
		const hours = [rule?.opening, rule?.closing].filter(Boolean).join(' – ');
		const values = needs.map(item => item.name + ' · минимум ' + item.minimum + ', цель ' + item.target);
		const key = rule?.closed ? 'Нерабочий день' : [hours, ...values].filter(Boolean).join(' / ');
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(date);
	}
	el.replaceChildren();
	const line = (title, value) => {
		const p = document.createElement('p');
		const strong = document.createElement('strong');
		strong.textContent = title;
		p.append(strong, document.createElement('br'), value);
		el.append(p);
	};
	for (const [values, dates] of groups) {
		const span = dates.map((d,i) => {
			if (i && dayAdd(dates[i-1],1) === d && dayAdd(d,1) === dates[i+1]) return '';
			return (i && dayAdd(dates[i-1],1) === d ? ' – ' : i ? ', ' : '') + label(d);
		}).join('');
		line(groups.size === 1 ? 'Все дни периода' : span, values || 'Нет рабочих интервалов');
	}
	if (base?.peak_weekdays?.length) line('Повышенная нагрузка', base.peak_weekdays.map(d => weekdays[d-1]).join(', '));
	for (const [id, value] of Object.entries(overrides.default?.intervals ?? {})) {
		line('Для всего периода · ' + (operations.intervals.find(i => i.id === id)?.name || id),
			'Минимум ' + value.minimum + ', цель ' + value.target);
	}
}

async function loadPeriodExceptions() {
	const epoch = sessionEpoch;
	const id = period()?.id;
	if (!id || activeExceptionSettings?.id === id) return;
	activeExceptionSettings = null;
	periodExceptionRows.replaceChildren();
	$('#branchDefaultValues').replaceChildren();
	$('#periodCategoryRows').replaceChildren();
	$('#periodExceptionContext').textContent = '';
	$('#periodExceptionStatus').textContent = 'Загружаем настройки периода…';
	const [settings, base] = await Promise.all([
		scheduleLifecycle.request('period_settings', { p_period: id }),
		scheduleLifecycle.request('period_staffing_defaults', { p_period: id }),
		readSchedulePlanning(period()),
	]);
	if (epoch !== sessionEpoch || period()?.id !== id) return;
	const overrides = settings?.settings?.overrides ?? {};
	const selected = period();
	const department = branchDepartments.find(item => item.id === selected.department_id);
	const context = document.getElementById('periodExceptionContext');
	context.textContent = [department?.name, selected.name, label(selected.start_date) + ' — ' + label(selected.end_date)].filter(Boolean).join(' · ');
	activeExceptionSettings = { id, revision: settings?.revision ?? null, defaults: overrides.default };
	renderStaffingDefaults(selected, base, overrides);
	$('#periodOverrides').open = Boolean(overrides.ordinary || overrides.peak);
	renderPeriodCategories(overrides);
	for (const entry of [...(overrides.dates ?? []), ...(overrides.ranges ?? [])]) addPeriodException(entry);
	$('#periodExceptionStatus').textContent = '';
}
$('#addPeriodException').onclick = () => addPeriodException();
function validateIntervalPairs(intervals) {
	for (const { minimum, target } of Object.values(intervals)) {
		if (minimum == null || target == null) throw Error('Для каждого изменённого интервала укажите и минимум, и цель.');
		if (minimum > target) throw Error('Минимум сотрудников не может превышать цель.');
	}
}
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
		validateIntervalPairs(intervals);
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
		validateIntervalPairs(intervals);
		if (Object.keys(intervals).length) categories[group.dataset.periodCategory] = { intervals };
	}
	active.revision = check(await db.rpc('save_period_settings', {
		p_period: active.id, p_expected: active.revision,
		p_settings: { default: active.defaults ?? {}, ...categories, dates, ranges },
	}));
	if (period()?.id === active.id) editorPeriod = null;
	$('#periodExceptionStatus').textContent = 'Исключения сохранены. Составьте черновик заново.';
});

$('#activeDepartmentFilter').onchange = run(async () => {
	if (draftDirty && !confirm('Перейти в другое подразделение? Черновик сохранён в этой вкладке.')) {
		$('#activeDepartmentFilter').value = period()?.department_id ?? '';
		$('#adminDepartmentFilter').value = $('#activeDepartmentFilter').value;
		return;
	}
	await refresh();
	if (visibleAdminView('tasks')) document.dispatchEvent(new Event('portal:view-tasks'));
});
$('#adminDepartmentFilter').onchange = event => {
	const canonical = $('#activeDepartmentFilter');
	canonical.value = event.target.value;
	canonical.dispatchEvent(new Event('change'));
};

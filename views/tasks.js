(() => {
	const section = $('#admin');
	if (!section) return;
	const names = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
	const card = document.querySelector('#taskCatalog');
	let templates = [],
		editing = null,
		busy = false;
	const selected = (key) =>
		[...card.querySelectorAll(`input[name="${key}"]:checked`)].map((x) => Number(x.value));
	const setDays = (key, days) =>
		card
			.querySelectorAll(`input[name="${key}"]`)
			.forEach((x) => (x.checked = days.includes(Number(x.value))));
	const reset = () => {
		editing = null;
		$('#templateForm').reset();
		$('#saveTemplate').textContent = 'Добавить задачу';
		$('#cancelTemplate').hidden = false;
		$('#templateDialog').close();
		$('#templateError').hidden = true;
	};
	const describe = (days) =>
		days.length === 7
			? 'каждый день'
			: days.length
				? days.map((d) => names[d - 1]).join(', ')
				: 'нет';
	const render = () => {
		const term = $('#catalogSearch').value.trim().toLocaleLowerCase('ru');
		const rows = templates.filter((t) => t.title.toLocaleLowerCase('ru').includes(term));
		$('#catalogList').innerHTML = rows.length
			? rows
					.map((t) =>
						renderTemplate('tpl-render-div', {
							title: esc(t.title),
							morningDays: describe(t.morning_days),
							eveningDays: describe(t.evening_days),
							status: t.active ? 'Активна' : 'Отключена',
							editId: t.id,
							toggleId: t.id,
							toggleLabel: t.active ? 'Отключить' : 'Включить',
							archiveId: t.id,
						}),
					)
					.join('')
			: renderTemplate('tpl-render-p');
	};
	async function loadCatalog() {
		if (me?.role !== 'admin') return;
		const rows = [];
		for (let offset = 0; ; offset += 500) {
			const page = check(
				await db
					.from('task_templates')
					.select('id,title,morning_days,evening_days,active')
					.eq('archived', false)
					.order('title')
					.order('id')
					.range(offset, offset + 499),
			);
			rows.push(...page);
			if (page.length < 500) break;
		}
		templates = rows;
		render();
	}
	async function mutate(fn) {
		if (busy) return;
		busy = true;
		card.querySelectorAll('button').forEach((b) => (b.disabled = true));
		try {
			await fn();
			await loadCatalog();
			await loadTasks();
			document.dispatchEvent(new Event('portal:tasks-changed'));
		} catch (e) {
			if (e.code === '23505')
				throw Error('Задача с таким названием уже есть. Измените существующую.');
			throw e;
		} finally {
			busy = false;
			card.querySelectorAll('button').forEach((b) => (b.disabled = false));
		}
	}
	card.querySelectorAll('[data-all]').forEach(
		(b) => (b.onclick = () => setDays(b.dataset.all, [1, 2, 3, 4, 5, 6, 7])),
	);
	card.querySelectorAll('[data-none]').forEach(
		(b) => (b.onclick = () => setDays(b.dataset.none, [])),
	);
	$('#cancelTemplate').onclick = reset;
	$('#closeTemplateDialog').onclick = () => {
		if (!busy) reset();
	};
	$('#templateDialog').addEventListener('cancel', (e) => {
		e.preventDefault();
		if (!busy) reset();
	});
	$('#newTemplate').onclick = () => {
		reset();
		$('#templateDialogTitle').textContent = 'Новая задача';
		$('#templateDialog').showModal();
		$('#templateTitle').focus();
	};
	$('#catalogSearch').oninput = render;
	$('#refreshCatalog').onclick = run(loadCatalog);
	$('#catalogAccordion').addEventListener('toggle', run(loadVisibleCatalog));
	document.addEventListener('portal:view-tasks', run(loadVisibleCatalog));
	function loadVisibleCatalog() {
		if ($('#catalogAccordion').open && visibleAdminView('tasks') &&
			(!currentOperations() || activeBranch === 'b4000000-0000-4000-8000-000000000004')) return loadCatalog();
	}
	$('#templateForm').onsubmit = async (event) => {
		try {
			event.preventDefault();
			const title = $('#templateTitle').value.trim(),
				morning_days = selected('morning_days'),
				evening_days = selected('evening_days');
			if (!title) throw Error('Введите название задачи.');
			if (!morning_days.length && !evening_days.length)
				throw Error('Выберите хотя бы один день утром или вечером.');
			const payload = {
				title,
				morning_days,
				evening_days,
			};
			await mutate(async () => {
				if (editing !== null)
					check(
						await db
							.from('task_templates')
							.update(payload)
							.eq('id', editing)
							.eq('archived', false)
							.select('id')
							.single(),
					);
				else
					check(
						await db
							.from('task_templates')
							.insert({
								...payload,
								active: true,
							})
							.select('id')
							.single(),
					);
				reset();
				notice('Задача сохранена. Для новых назначений нажмите «Распределить задачи».');
			});
		} catch (error) {
			$('#templateError').hidden = false;
			$('#templateError').textContent = error.message;
		}
	};
	$('#catalogList').onclick = run(async (event) => {
		const button = event.target.closest('button[data-action]');
		if (!button || busy) return;
		const task = templates.find((t) => String(t.id) === button.dataset.id);
		if (!task) return;
		if (button.dataset.action === 'edit') {
			editing = task.id;
			$('#templateTitle').value = task.title;
			setDays('morning_days', task.morning_days);
			setDays('evening_days', task.evening_days);
			$('#saveTemplate').textContent = 'Сохранить изменения';
			$('#cancelTemplate').hidden = false;
			$('#templateDialogTitle').textContent = 'Изменить задачу';
			$('#templateError').hidden = true;
			$('#templateDialog').showModal();
			$('#templateTitle').focus();
			return;
		}
		if (
			button.dataset.action === 'archive' &&
			!confirm(
				'Удалить задачу из справочника? Выполненные и прошедшие назначения сохранятся.',
			)
		)
			return;
		await mutate(async () => {
			if (button.dataset.action === 'archive')
				check(
					await db.rpc('archive_task_template', {
						p_id: task.id,
					}),
				);
			else
				check(
					await db
						.from('task_templates')
						.update({
							active: !task.active,
						})
						.eq('id', task.id)
						.eq('archived', false)
						.select('id')
						.single(),
				);
			if (editing === task.id) reset();
			notice(
				button.dataset.action === 'archive'
					? 'Задача удалена'
					: task.active
						? 'Задача отключена'
						: 'Задача включена. Нажмите «Распределить задачи».',
			);
		});
	});
})();
// История задач для администратора
(() => {
	const host = document.querySelector('#admin');
	if (!host) return;
	const card = document.querySelector('#taskHistory');
	const el = (key) => card.querySelector(`[data-h="${key}"]`);
	const escape = (value) =>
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
	let rows = [];
	let request = 0;
	let version = null;
	el('date').value = bishkekToday();
	const name = (id) => profiles.find((person) => person.id === id)?.name || `Сотрудник ${id}`;
	function render() {
		if (me?.role !== 'admin') {
			rows = [];
			el('list').innerHTML = '';
			el('message').textContent = '';
			return;
		}
		const visible = rows.filter(
			(task) =>
				(!el('person').value || String(task.user_id) === el('person').value) &&
				(!el('shift').value || task.shift === el('shift').value) &&
				(!el('status').value || (el('status').value === 'done' ? task.done : !task.done)),
		);
		const completed = visible.filter((task) => task.done).length;
		const shownDate = el('date').value;
		const shownVersion = version;
		el('message').textContent =
			`По выбранным фильтрам выполнено ${completed} из ${visible.length}. ` +
			`Всего за дату: ${rows.length}. Версия №${version}.`;
		el('list').innerHTML = visible.length
			? visible
					.map((task) =>
						renderTemplate('tpl-render-div-2', {
							title: escape(task.title),
							name: escape(name(task.user_id)),
							shift: task.shift === 'morning' ? 'Утро' : 'Вечер',
							status: escape([task.done ? '✅ Выполнено' : '⏳ Не выполнено', assignmentSourceLabel(task.source)]
								.filter(Boolean).join(' · ')),
							editor:
								!task.done && shownDate >= bishkekToday()
									? renderTemplate('tpl-render-button', {
											taskId: escape(task.id),
										})
									: '',
						}) + (task.canRelease && shownDate >= bishkekToday()
							? '<button type="button" class="secondary" data-legacy-release="' + escape(task.id) +
								'">Вернуть автоназначение</button>' : ''),
					)
					.join('')
			: renderTemplate('tpl-render-p-2');
		el('list').querySelectorAll('[data-legacy-release]').forEach(button => {
			button.onclick = run(async () => {
				const task = visible.find(item => String(item.id) === button.dataset.legacyRelease);
				if (!task) return;
				check(await db.rpc('release_task_assignment', {
					p_version: version, p_task: task.id, p_expected_member: task.user_id,
				}));
				document.dispatchEvent(new Event('portal:tasks-changed'));
			});
		});
		el('list')
			.querySelectorAll('[data-history-reassign]')
			.forEach((button) => {
				button.onclick = async () => {
					const task = visible.find(
						(item) => String(item.id) === button.dataset.historyReassign,
					);
					if (!task) return;
					const editor = button.nextElementSibling;
					button.disabled = true;
					editor.hidden = false;
					editor.textContent = 'Загружаем сотрудников…';
					try {
						const roster = check(
							await db
								.from('assignments')
								.select('user_id,shift')
								.eq('version_id', shownVersion)
								.eq('day', shownDate),
						);
						if (!button.isConnected || me?.role !== 'admin') return;
						const shifts =
							task.shift === 'morning' ? ['у', 'у/в', 'д'] : ['в', 'у/в', 'д'];
						const candidates = [
							...new Set(
								roster
									.filter(
										(item) =>
											shifts.includes(item.shift) &&
											item.user_id !== task.user_id,
									)
									.map((item) => item.user_id),
							),
						].sort((a, b) => name(a).localeCompare(name(b), 'ru'));
						if (!candidates.length) {
							editor.textContent = 'В этой смене нет другого сотрудника.';
							return;
						}
						editor.innerHTML = renderTemplate('tpl-render-label', {
							candidates: candidates
								.map((id) =>
									renderTemplate('tpl-render-option', {
										userId: escape(id),
										name: escape(name(id)),
									}),
								)
								.join(''),
						});
						const select = editor.querySelector('[data-new-assignee]');
						const save = editor.querySelector('[data-save-assignee]');
						const cancel = editor.querySelector('[data-cancel-assignee]');
						const message = editor.querySelector('[data-assignee-message]');
						cancel.onclick = () => {
							editor.hidden = true;
							editor.innerHTML = '';
						};
						save.onclick = async () => {
							const newUser = select.value;
							if (!newUser) {
								message.textContent = 'Выберите сотрудника.';
								return;
							}
							if (
								!confirm(
									`Передать задачу «${task.title}»?\n` +
										`${name(task.user_id)} → ${name(newUser)}`,
								)
							)
								return;
							save.disabled = true;
							cancel.disabled = true;
							select.disabled = true;
							message.textContent = 'Сохраняем…';
							try {
								check(
									await db.rpc('reassign_task', {
										p_task_id: task.id,
										p_version_id: shownVersion,
										p_expected_user: task.user_id,
										p_new_user: newUser,
									}),
								);
								notice('Задача переназначена');

								// Обновляем историю и главную с текущими фильтрами.
								await load();
								await loadTasks();
							} catch (error) {
								message.textContent =
									error.message || 'Не удалось переназначить задачу.';
							} finally {
								save.disabled = false;
								cancel.disabled = false;
								select.disabled = false;
							}
						};
					} catch (error) {
						editor.textContent = error.message || 'Не удалось загрузить сотрудников.';
					} finally {
						button.disabled = false;
					}
				};
			});
	}
	function populatePeriods() {
		const old = el('period').value;
		const date = el('date').value;
		const matching = periods.filter(
			(period) => period.start_date <= date && period.end_date >= date,
		);
		el('period').innerHTML = matching.length
			? matching
					.map((period) =>
						renderTemplate('tpl-populate-periods-option', {
							periodId: escape(period.id),
							name: escape(period.name),
						}),
					)
					.join('')
			: renderTemplate('tpl-populate-periods-option-2');
		if (matching.some((period) => String(period.id) === old)) {
			el('period').value = old;
		}
	}
	async function latest(periodId) {
		const data = check(
			await db
				.from('schedule_versions')
				.select('id')
				.eq('period_id', periodId)
				.order('id', {
					ascending: false,
				})
				.limit(1),
		);
		return data[0]?.id ?? null;
	}
	async function load() {
		const token = ++request;
		rows = [];
		version = null;
		el('list').innerHTML = '';
		if (me?.role !== 'admin') {
			el('message').textContent = '';
			return;
		}
		const date = el('date').value;
		const periodId = el('period').value;
		if (!date || !periodId) {
			el('message').textContent = 'Для этой даты период не создан.';
			return;
		}
		el('message').textContent = 'Загружаем задачи…';
		try {
			const selectedVersion = await latest(periodId);
			if (token !== request || me?.role !== 'admin') return;
			if (!selectedVersion) {
				el('message').textContent = 'В этом периоде ещё нет опубликованного графика.';
				return;
			}
			const fetched = [];
			for (let offset = 0; ; offset += 500) {
				const page = check(
					await db
						.from('task_items')
						.select('id,title,user_id,shift,done')
						.eq('version_id', selectedVersion)
						.eq('day', date)
						.order('id')
						.range(offset, offset + 499),
				);
				if (token !== request || me?.role !== 'admin') return;
				fetched.push(...page);
				if (page.length < 500) break;
			}

			// Проверяем, что график не перепубликовали во время загрузки.
			const metadata = check(await db.rpc('manager_task_assignments', { p_version: selectedVersion, p_day: date }));
			const sources = new Map((metadata || []).map(item => [String(item.id), item]));
			for (const task of fetched) {
				task.source = sources.get(String(task.id))?.source;
				task.canRelease = sources.get(String(task.id))?.can_release;
			}
			const current = await latest(periodId);
			if (token !== request || me?.role !== 'admin') return;
			if (current !== selectedVersion) {
				el('message').textContent =
					'График изменился во время загрузки. Нажмите «Обновить».';
				return;
			}
			rows = fetched.sort(
				(a, b) =>
					a.shift.localeCompare(b.shift) ||
					Number(a.done) - Number(b.done) ||
					a.title.localeCompare(b.title, 'ru'),
			);
			version = selectedVersion;
			const previous = el('person').value;
			const ids = [...new Set(rows.map((task) => task.user_id))].sort((a, b) =>
				name(a).localeCompare(name(b), 'ru'),
			);
			el('person').innerHTML = renderTemplate('tpl-load-option-2', {
				options: ids
					.map((id) =>
						renderTemplate('tpl-load-option', {
							userId: escape(id),
							name: escape(name(id)),
						}),
					)
					.join(''),
			});
			if (ids.some((id) => String(id) === previous)) {
				el('person').value = previous;
			}
			render();
		} catch (error) {
			if (token !== request) return;
			rows = [];
			el('list').innerHTML = '';
			el('message').textContent =
				`Не удалось загрузить историю: ${error.message || 'ошибка запроса'}`;
		}
	}
	for (const key of ['person', 'shift', 'status']) {
		el(key).addEventListener('change', () => {
			if (version !== null) render();
		});
	}
	el('date').addEventListener('change', () => {
		populatePeriods();
		void load();
	});
	el('period').addEventListener('change', () => {
		void load();
	});
	el('refresh').addEventListener('click', () => {
		populatePeriods();
		void load();
	});
	for (const event of ['portal:tasks-changed', 'portal:data-changed', 'portal:remote-tasks'])
		document.addEventListener(event, () => {
			if (!visibleAdminView('tasks') || currentOperations() || !$('#historyAccordion').open || $('[data-history-editor]:not([hidden])')) return;
			populatePeriods();
			void load();
		});
	$('#historyAccordion').addEventListener('toggle', () => {
		if ($('#historyAccordion').open && visibleAdminView('tasks') && !currentOperations()) {
			populatePeriods();
			void load();
		}
	});
	document.addEventListener('portal:view-tasks', () => {
		if (!$('#historyAccordion').open || currentOperations()) return;
		populatePeriods();
		void load();
	});
})();

(() => {
	const host = $('#configuredTasks');
	const content = host.querySelector('[data-task-content]');
	const status = host.querySelector('[role="status"]');
	const buttons = [...host.querySelectorAll('[data-task-section]')];
	const captions = { morning: 'Утро', evening: 'Вечер' };
	const isB4Branch = () => activeBranch === 'b4000000-0000-4000-8000-000000000004';
	const dayNames = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
	let section = 'today', date = '', configuration, revision, epoch, request = 0, busy = false;
	const person = id => id ? profiles.find(profile => profile.id === id)?.name || 'Сотрудник' : 'Не назначено';
	const shiftName = (code, snapshot) => captions[code] ||
		snapshot?.shifts?.find(shift => shift.id === code.slice(5))?.name ||
		configuration?.shifts?.find(shift => shift.id === code.slice(5))?.name || 'Смена';
	const option = (value, label, selected) =>
		'<option value="' + esc(value) + '"' + (value === selected ? ' selected' : '') + '>' + esc(label) + '</option>';
	const action = label => '<button type="submit">' + esc(label) + '</button>';
	const weekdayInputs = days => dayNames.map((day, i) =>
		'<label><input type="checkbox" name="weekday" value="' + (i + 1) + '"' +
			(days.includes(i + 1) ? ' checked' : '') + '> ' + day + '</label>').join('');
	const shiftInputs = selected => configuration.shifts.filter(shift => shift.active || selected.includes(shift.id)).map(shift =>
		'<label><input type="checkbox" name="shifts" value="' + esc(shift.id) + '"' +
			(selected.includes(shift.id) ? ' checked' : '') + '> ' + esc(branchScheduling.shiftLabel(shift)) + '</label>').join('');

	async function mutate(handler) {
		if (busy) return;
		busy = true;
		host.setAttribute('aria-busy', 'true');
		status.textContent = '';
		try {
			await handler();
			await refreshConfigured();
			document.dispatchEvent(new Event('portal:tasks-changed'));
			status.textContent = 'Сохранено.';
		} catch (error) {
			status.textContent = error.message || 'Не удалось сохранить изменения.';
		} finally {
			busy = false;
			host.removeAttribute('aria-busy');
		}
	}

	function save(rule, minimum = null) {
		return mutate(async () => check(await db.rpc('save_task_configuration',
			{ expected_revision: revision, task_rule: rule, minimum })));
	}

	function editTemplate(template = {}) {
		const rule = {
			title: '', description: '', shifts: [], mode: 'auto', frequency: 'daily', weekdays: [],
			dates: [], every: 7, anchor: bishkekToday(), executors: 1, priority: 0,
			required: true, active: true, conditions: [], ...template,
		};
		const gender = rule.conditions.find(condition => condition.attribute === 'declared_gender');
		const statusField = rule.active ? 'Активный шаблон' : 'Архивный шаблон';
		content.innerHTML = '<h3>' + (rule.template_id ? esc(statusField) : 'Новый шаблон') + '</h3>' +
			'<form class="task-config-form">' +
			'<label>Название<input name="title" maxlength="200" required value="' + esc(rule.title) + '"></label>' +
			'<label>Описание<textarea name="description" maxlength="3000" rows="3">' + esc(rule.description) + '</textarea></label>' +
			'<fieldset><legend>Типы смен</legend><div class="row">' + shiftInputs(rule.shifts) + '</div></fieldset>' +
			'<div class="operations-fields">' +
			'<label>Периодичность<select name="frequency">' +
			[['daily','Ежедневно'],['weekly','Дни недели'],['dates','Конкретные даты'],['interval','Интервал в днях']]
				.map(([key,label]) => option(key,label,rule.frequency)).join('') + '</select></label>' +
			'<label>Назначение<select name="mode">' + option('auto','Автоматически',rule.mode) +
				option('manual','Вручную',rule.mode) + '</select></label>' +
			'<label>Приоритет<input name="priority" type="number" required min="0" max="99" value="' + rule.priority + '"></label>' +
			'</div><fieldset data-frequency="weekly"><legend>Дни недели</legend><div class="row">' +
			weekdayInputs(rule.weekdays) + '</div></fieldset>' +
			'<label data-frequency="dates">Даты (ГГГГ-ММ-ДД через запятую)<input name="dates" value="' + esc(rule.dates.join(', ')) + '"></label>' +
			'<div data-frequency="interval" class="operations-fields"><label>Первая дата<input type="date" name="anchor" value="' +
			esc(rule.anchor) + '"></label><label>Повторять через дней<input type="number" name="every" min="1" max="999" value="' +
			rule.every + '"></label></div>' +
			'<label><input type="checkbox" name="required"' + (rule.required ? ' checked' : '') + '> Обязательная задача</label>' +
			'<label>Исполнитель<select name="gender">' + option('', 'Любой сотрудник', gender?.value || '') +
				option('м', 'Только мужчины', gender?.value) + option('ж', 'Только женщины', gender?.value) + '</select></label>' +
			'<label data-gender-basis>Основание ограничения<input name="basis" maxlength="500" value="' +
				esc(gender?.basis || '') + '"></label>' +
			'<div class="row">' + action('Сохранить шаблон') + '<button class="secondary" type="button" data-cancel>Отмена</button></div></form>';
		const form = content.querySelector('form');
		const toggleFrequency = () => {
			form.querySelectorAll('[data-frequency]').forEach(field => {
				field.hidden = field.dataset.frequency !== form.elements.frequency.value;
			});
		};
		const updateGender = () => {
			form.querySelector('[data-gender-basis]').hidden = !form.elements.gender.value;
			form.elements.basis.required = Boolean(form.elements.gender.value);
		};
		form.elements.gender.onchange = updateGender;
		updateGender();
		form.elements.frequency.onchange = toggleFrequency;
		toggleFrequency();
		form.querySelector('[data-cancel]').onclick = showTemplates;
		form.onsubmit = event => {
			event.preventDefault();
			const formData = new FormData(form);
			const shifts = formData.getAll('shifts');
			if (!shifts.length) {
				status.textContent = 'Выберите хотя бы один тип смены.';
				return;
			}
			const conditions = rule.conditions.filter(condition => condition.attribute !== 'declared_gender');
			if (formData.get('gender')) conditions.push({
				attribute: 'declared_gender', strength: 'required', value: formData.get('gender'),
				basis: formData.get('basis').trim(),
			});
			save({
				...rule, shifts, title: formData.get('title').trim(), description: formData.get('description').trim(),
				mode: formData.get('mode'), frequency: formData.get('frequency'), executors: 1,
				priority: Number(formData.get('priority')), required: formData.has('required'),
				weekdays: formData.getAll('weekday').map(Number),
				dates: [...new Set(formData.get('dates').split(',').map(item => item.trim()).filter(Boolean))],
				every: Number(formData.get('every')), anchor: formData.get('anchor'), conditions,
			});
		};
		form.elements.title.focus();
	}

	function showTemplates() {
		const rules = (configuration.task_policy?.rules ?? []).filter(rule => rule.shifts)
			.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
		const list = active => rules.filter(rule => rule.active === active).map(rule =>
			'<article class="task-condition"><h4>' + esc(rule.title) + '</h4><p>' + esc(rule.description) +
			'</p><div class="row"><button type="button" class="secondary" data-edit="' + rule.template_id +
			'">Изменить</button><button type="button" class="secondary" data-copy="' + rule.template_id +
			'">Дублировать</button><button type="button" class="secondary" data-toggle="' + rule.template_id + '">' +
			(active ? 'Деактивировать' : 'Активировать') + '</button></div></article>').join('') || '<p>Шаблонов пока нет.</p>';
		content.innerHTML = '<h3>Шаблоны задач</h3><button type="button" data-new-template>Создать шаблон</button>' +
			'<h4>Активные</h4>' + list(true) + '<h4>Архив</h4>' + list(false);
		content.querySelector('[data-new-template]').onclick = () => editTemplate();
		for (const rule of rules) {
			content.querySelector('[data-edit="' + rule.template_id + '"]').onclick = () => editTemplate(rule);
			content.querySelector('[data-copy="' + rule.template_id + '"]').onclick = () =>
				editTemplate({ ...rule, template_id: null, title: rule.title + ' — копия', active: true });
			content.querySelector('[data-toggle="' + rule.template_id + '"]').onclick = () => save({ ...rule, active: !rule.active });
		}
	}

	function showRules() {
		const minimum = configuration?.task_policy?.minimum ?? (isB4Branch() ? 1 : 0);
		content.innerHTML = '<h3>Правила распределения</h3><form class="row">' +
			'<label>Минимум задач на сотрудника в день<input name="minimum" type="number" min="0" max="999" required value="' +
			minimum + '"></label>' + action('Сохранить правила') + '</form>';
		const form = content.querySelector('form');
		form.onsubmit = event => {
			event.preventDefault();
			save(null, Number(form.elements.minimum.value));
		};
	}

	async function showHistory(token) {
		const result = check(await db.from('task_assignment_history').select('title,day,actor_id,previous_member,member,issue,occurred_at,previous_source,source')
			.order('id', { ascending: false }).limit(100));
		if (token !== request || epoch !== sessionEpoch || section !== 'history') return;
		content.innerHTML = '<h3>Последние изменения назначений</h3>' + (result.map(entry =>
			'<article class="task-condition"><strong>' + esc(entry.title) + '</strong><p>' +
			esc(entry.day + ' · ' + new Date(entry.occurred_at).toLocaleString('ru', { timeZone: 'Asia/Bishkek' })) +
			'</p><p>' + esc(person(entry.previous_member) + ' → ' + person(entry.member)) +
			(entry.issue ? ' · ' + esc(entry.issue) : '') + '</p><p>' +
			esc([entry.actor_id ? person(entry.actor_id) : '', assignmentSourceLabel(entry.previous_source),
				assignmentSourceLabel(entry.source)].filter(Boolean).join(' → ')) + '</p></article>').join('') || '<p>Изменений пока нет.</p>');
	}

	async function showDay(token) {
		const selected = section === 'today' ? bishkekToday() : date || bishkekToday();
		content.innerHTML = '<h3>' + (section === 'today' ? 'Сегодня' : 'Календарь задач') + '</h3>' +
			(section === 'calendar' ? '<label>Дата задач<input type="date" data-task-day value="' + esc(selected) + '"></label>' : '') +
			'<div data-task-day-body>Загружаем задачи…</div>';
		const picker = content.querySelector('[data-task-day]');
		if (picker) picker.onchange = () => { date = picker.value; refreshConfigured(false); };
		const p = periods.find(period => period.start_date <= selected && period.end_date >= selected);
		const body = content.querySelector('[data-task-day-body]');
		if (!p) { body.textContent = 'На эту дату период не создан.'; return; }
		const daily = dailyScheduleReader();
		const [version] = await daily.version(p.id);
		if (token !== request || epoch !== sessionEpoch) return;
		if (!version) { body.textContent = 'График ещё не опубликован.'; return; }
		const [rows, roster, metadata] = await Promise.all([
			db.from('task_items').select('id,title,description,day,shift,user_id,done')
				.eq('version_id', version.id).eq('day', selected).order('id').then(check),
			daily.roster(version.id, selected),
			db.rpc('manager_task_assignments', { p_version: version.id, p_day: selected }).then(check),
		]);
		if (token !== request || epoch !== sessionEpoch) return;
		const assignments = new Map((metadata || []).map(item => [String(item.id), item]));
		const available = (shift, member, allowEmpty = true) => (allowEmpty ? option('', 'Не назначено', member) : '') +
			roster.filter(entry => shift.startsWith('type:') ? entry.shift === shift.slice(5)
				: shiftCovers(version.service_snapshot, entry.shift, shift))
				.map(entry => option(entry.user_id, person(entry.user_id), member)).join('');
		const editable = selected >= bishkekToday();
		const shifts = version.service_snapshot?.shifts?.filter(shift => shift.active) ?? [
			{ id: 'morning', name: 'Утро' }, { id: 'evening', name: 'Вечер' },
		];
		// A published day can predate branch configuration. Its tasks stay usable,
		// but only an available policy can provide a configured minimum.
		const minimum = configuration ? configuration.task_policy?.minimum ?? (isB4Branch() ? 1 : 0) : null;
		const load = new Map(roster.map(entry => [entry.user_id, 0]));
		for (const row of rows) {
			if (load.has(row.user_id) && !assignments.get(String(row.id))?.issue) load.set(row.user_id, load.get(row.user_id) + 1);
		}
		const belowMinimum = minimum === null ? [] : [...load].filter(([, count]) => count < minimum);
		const deficit = belowMinimum.length ? '<p>Минимум задач (' + minimum + ') не достигнут: ' +
			belowMinimum.map(([id, count]) => esc(person(id) + ' ' + count + '/' + minimum)).join(', ') +
			'. Проверьте число задач, условия шаблонов и закреплённые назначения.</p>' : '';
		body.innerHTML = deficit + (editable && shifts.length ? '<details><summary>Разовая задача</summary>' +
			'<form class="task-config-form" data-one-off><label>Название<input name="title" required maxlength="200"></label>' +
			'<label>Описание<textarea name="description" maxlength="3000" rows="2"></textarea></label>' +
			'<div class="row"><label>Тип смены<select name="shift">' +
			shifts.map(shift => option(shift.id,shift.name)).join('') +
			'</select></label><label>Исполнители<select name="member" multiple></select></label></div>' + action('Добавить задачу') +
			'</form></details><button type="button" class="secondary" data-generate>Добавить задачи из шаблонов</button>' : '') +
			(rows.map(row => '<article class="task-condition"><h4>' + esc(row.title) + '</h4><p>' +
				esc([shiftName(row.shift,version.service_snapshot), row.done ? 'Выполнено' : row.user_id ? 'Назначено' : 'Не назначено',
					row.user_id ? person(row.user_id) : '', assignments.get(String(row.id))?.issue].filter(Boolean).join(' · ')) +
				' <small class="hint">' + esc(assignmentSourceLabel(assignments.get(String(row.id))?.source)) + '</small>' +
				'</p>' + (row.description ? '<p>' + esc(row.description) + '</p>' : '') +
				(editable && !row.done ? '<details><summary>Изменить исполнителя</summary><form class="row" data-assignment="' +
				row.id + '"><label>Исполнитель<select name="member">' + available(row.shift,row.user_id) +
				'</select></label>' + action('Сохранить назначение') + '</form>' +
				(assignments.get(String(row.id))?.can_release ? '<button class="secondary" type="button" data-release="' +
					row.id + '">Вернуть автоназначение</button>' : '') + '</details>' : '') + '</article>').join('') ||
				'<p>На эту дату задач пока нет.</p>');
		const oneOff = body.querySelector('[data-one-off]');
		const manage = params => mutate(async () => check(await db.rpc('manage_task', {
			p_version: version.id, p_task: null, p_day: selected, p_shift: null, p_title: null,
			p_description: null, p_member: null, p_expected_member: null, ...params,
		})));
		if (oneOff) {
			const update = () => {
				const shift = oneOff.elements.shift.value;
				const assignmentShift = ['morning', 'evening'].includes(shift) ? shift : 'type:' + shift;
				oneOff.elements.member.innerHTML = available(assignmentShift, null, false);
			};
			oneOff.elements.shift.onchange = update;
			update();
			oneOff.onsubmit = event => {
				event.preventDefault();
				mutate(async () => check(await db.rpc('create_manual_task', {
					p_version: version.id, p_day: selected, p_shift: oneOff.elements.shift.value,
					p_title: oneOff.elements.title.value.trim(), p_description: oneOff.elements.description.value.trim(),
					p_members: new FormData(oneOff).getAll('member'),
				})));
			};
			body.querySelector('[data-generate]').onclick = () => mutate(async () =>
				check(await db.rpc('generate_tasks_for_version', { p_version: version.id })));
		}
		for (const row of rows) {
			const release = body.querySelector('[data-release="' + row.id + '"]');
			if (release) release.onclick = () => mutate(async () => check(await db.rpc('release_task_assignment', {
				p_version: version.id, p_task: row.id, p_expected_member: row.user_id,
			})));
			const form = body.querySelector('[data-assignment="' + row.id + '"]');
			if (form) form.onsubmit = event => {
				event.preventDefault();
				manage({ p_task: row.id, p_expected_member: row.user_id, p_member: form.elements.member.value || null });
			};
		}
	}

	async function refreshConfigured(reload = true, useCache = false) {
		if (!visibleAdminView('tasks') || me?.role !== 'admin') return;
		const token = ++request;
		const currentEpoch = sessionEpoch;
		if (currentEpoch !== epoch) {
			epoch = currentEpoch;
			configuration = null;
			content.replaceChildren();
			host.hidden = true;
			section = 'today';
			date = '';
		}
		try {
			if (reload || !configuration) {
				const result = useCache && operationsContext?.epoch === currentEpoch
					? operationsContext : await readOperations();
				if (token !== request || currentEpoch !== sessionEpoch || !visibleAdminView('tasks')) return;
				configuration = result.operations;
				revision = result.revision;
			}
			host.hidden = false;
			$('#historyAccordion').hidden = Boolean(configuration);
			$('#catalogAccordion').hidden = Boolean(configuration) && !isB4Branch();
			if (!configuration && ['templates', 'rules'].includes(section)) section = 'today';
			buttons.forEach(button => {
				const name = button.dataset.taskSection;
				button.hidden = !configuration && ['templates', 'rules'].includes(name);
				button.setAttribute('aria-pressed', String(name === section));
			});
			if (section === 'templates') showTemplates();
			else if (section === 'rules') showRules();
			else if (section === 'history') await showHistory(token);
			else await showDay(token);
		} catch (error) {
			if (token !== request || currentEpoch !== sessionEpoch) return;
			host.hidden = false;
			const body = content.querySelector('[data-task-day-body]');
			const target = body || content;
			const message = document.createElement('p');
			message.setAttribute('role', 'alert');
			message.textContent = error.message || 'Не удалось загрузить раздел.';
			const retry = document.createElement('button');
			retry.type = 'button';
			retry.className = 'secondary';
			retry.textContent = 'Повторить загрузку';
			retry.onclick = () => refreshConfigured();
			target.replaceChildren(message, retry);
		}
	}
	buttons.forEach(button => {
		button.onclick = () => {
			section = button.dataset.taskSection;
			status.textContent = '';
			refreshConfigured(false);
		};
	});
	document.addEventListener('portal:view-tasks', () => refreshConfigured(true, true));
	document.addEventListener('portal:remote-tasks', () => {
		if (section === 'today' || section === 'calendar' || section === 'history') refreshConfigured(false);
	});
})();

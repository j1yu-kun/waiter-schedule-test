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
		if ($('#catalogAccordion').open && visibleAdminView('tasks')) return loadCatalog();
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
							status: task.done ? '✅ Выполнено' : '⏳ Не выполнено',
							editor:
								!task.done && shownDate >= bishkekToday()
									? renderTemplate('tpl-render-button', {
											taskId: escape(task.id),
										})
									: '',
						}),
					)
					.join('')
			: renderTemplate('tpl-render-p-2');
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
			if (!visibleAdminView('tasks') || !$('#historyAccordion').open || $('[data-history-editor]:not([hidden])')) return;
			populatePeriods();
			void load();
		});
	$('#historyAccordion').addEventListener('toggle', () => {
		if ($('#historyAccordion').open && visibleAdminView('tasks')) {
			populatePeriods();
			void load();
		}
	});
	document.addEventListener('portal:view-tasks', () => {
		if (!$('#historyAccordion').open) return;
		populatePeriods();
		void load();
	});
})();

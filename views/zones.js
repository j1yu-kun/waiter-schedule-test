// Бублик: ручное назначение зоны с автоматическим обменом.
(() => {
	const host = document.querySelector('#zoneSettings');
	if (!host) return;
	const box = document.querySelector('#manualZoneSwap');
	const get = (key) => box.querySelector(`[data-zone-${key}]`);
	const date = get('date');
	const shift = get('shift');
	const person = get('person');
	const target = get('target');
	const save = get('save');
	const refresh = get('refresh');
	const preview = get('preview');
	const message = get('message');
	let request = 0;
	let snapshot = null;
	let busy = false;
	date.value = bishkekToday();
	date.min = bishkekToday();
	const personName = (id) => profiles.find((item) => item.id === id)?.name || 'Сотрудник';
	function zoneName(row) {
		const definition = Array.isArray(row.zone_definitions)
			? row.zone_definitions[0]
			: row.zone_definitions;
		return definition
			? `${definition.title} · столы ${definition.tables_label}`
			: row.zone_code;
	}
	function selectedPair() {
		if (!snapshot) return null;
		const from = snapshot.rows.find((row) => row.user_id === person.value);
		const to = snapshot.rows.find((row) => row.zone_code === target.value);
		if (!from || !to || from.user_id === to.user_id) return null;
		return {
			from,
			to,
		};
	}
	function updatePreview() {
		const pair = selectedPair();
		save.disabled = busy || !pair;
		preview.textContent = pair
			? `${personName(pair.from.user_id)} получит: ` +
				`${zoneName(pair.to)}. ` +
				`${personName(pair.to.user_id)} получит: ` +
				`${zoneName(pair.from)}.`
			: '';
	}
	function populateTargets() {
		target.replaceChildren(new Option('Выберите новую зону', ''));
		const current = snapshot?.rows.find((row) => row.user_id === person.value);
		target.disabled = busy || !current;
		if (current) {
			for (const row of snapshot.rows) {
				if (row.user_id === current.user_id) continue;
				target.add(
					new Option(
						`${zoneName(row)} — сейчас ${personName(row.user_id)}`,
						row.zone_code,
					),
				);
			}
		}
		updatePreview();
	}
	async function loadZones() {
		if (busy) return;
		const token = ++request;
		snapshot = null;
		person.replaceChildren(new Option('Выберите сотрудника', ''));
		person.disabled = true;
		populateTargets();
		get('period').textContent = '';
		if (me?.role !== 'admin') {
			message.textContent = '';
			return;
		}
		date.min = bishkekToday();
		const selectedDate = date.value;
		const selectedShift = shift.value;
		if (!selectedDate || selectedDate < bishkekToday()) {
			message.textContent = 'Выберите сегодня или будущую дату.';
			return;
		}
		const selectedPeriod = periods
			.filter((p) => p.start_date <= selectedDate && p.end_date >= selectedDate)
			.sort(
				(a, b) => b.start_date.localeCompare(a.start_date) || Number(b.id) - Number(a.id),
			)[0];
		if (!selectedPeriod) {
			message.textContent = 'Для этой даты период не создан.';
			return;
		}
		get('period').textContent = `Период: ${selectedPeriod.name}`;
		message.textContent = 'Загружаем зоны…';
		try {
			const versions = check(
				await db
					.from('schedule_versions')
					.select('id')
					.eq('period_id', selectedPeriod.id)
					.order('id', {
						ascending: false,
					})
					.limit(1),
			);
			if (token !== request || me?.role !== 'admin') return;
			const version = versions[0]?.id;
			if (!version) {
				message.textContent = 'График ещё не опубликован.';
				return;
			}
			const rows = check(
				await db
					.from('zone_assignments')
					.select('user_id,zone_code,' + 'zone_definitions(title,tables_label)')
					.eq('version_id', version)
					.eq('day', selectedDate)
					.eq('shift', selectedShift),
			);
			if (token !== request || me?.role !== 'admin') return;
			rows.sort((a, b) => personName(a.user_id).localeCompare(personName(b.user_id), 'ru'));
			snapshot = {
				version,
				date: selectedDate,
				shift: selectedShift,
				rows,
			};
			for (const row of rows) {
				person.add(
					new Option(`${personName(row.user_id)} — ${zoneName(row)}`, row.user_id),
				);
			}
			person.disabled = !rows.length;
			message.textContent = rows.length
				? 'Выберите сотрудника и новую зону. ' +
					'Зона летника дневного официанта закреплена за ним.'
				: 'Зоны не назначены. Проверьте состав смены ' + 'и выполните распределение.';
			populateTargets();
		} catch (error) {
			if (token !== request) return;
			snapshot = null;
			message.textContent = error.message || 'Не удалось загрузить зоны.';
			updatePreview();
		}
	}
	save.onclick = async () => {
		if (busy || me?.role !== 'admin') return;
		const pair = selectedPair();
		if (!pair) return;
		const current = snapshot;
		const { from, to } = pair;
		if (
			!confirm(
				`Изменить зоны на ${current.date} ` +
					`(${current.shift === 'morning' ? 'утро' : 'вечер'})?\n\n` +
					`${personName(from.user_id)} → ${zoneName(to)}\n` +
					`${personName(to.user_id)} → ${zoneName(from)}`,
			)
		)
			return;
		busy = true;
		for (const control of [date, shift, person, target, refresh, save]) {
			control.disabled = true;
		}
		message.textContent = 'Сохраняем…';
		let resultMessage;
		try {
			check(
				await db.rpc('swap_employee_zones', {
					p_version: current.version,
					p_day: current.date,
					p_shift: current.shift,
					p_user_a: from.user_id,
					p_user_b: to.user_id,
					p_zone_a: from.zone_code,
					p_zone_b: to.zone_code,
				}),
			);
			resultMessage = 'Зоны изменены.';
			notice(resultMessage);
			document.dispatchEvent(new Event('portal:zones-changed'));

			// Сохранение уже завершено; обновляем главную отдельно.
			try {
				await renderToday();
			} catch {
				resultMessage += ' Обновите главную страницу.';
			}
		} catch (error) {
			resultMessage = error.message || 'Не удалось изменить зоны.';
		} finally {
			busy = false;
			date.disabled = false;
			shift.disabled = false;
			refresh.disabled = false;
			await loadZones();
			message.textContent = `${resultMessage} ${message.textContent}`;
			updatePreview();
		}
	};
	for (const event of ['portal:zones-changed', 'portal:data-changed', 'portal:remote-zones'])
		document.addEventListener(event, () => { if (visibleAdminView('zones')) void loadZones(); });
	document.addEventListener('portal:zone-date', (event) => {
		if (event.detail >= bishkekToday()) {
			date.value = event.detail;
			void loadZones();
		}
	});
	person.addEventListener('change', populateTargets);
	target.addEventListener('change', updatePreview);
	date.addEventListener('change', () => void loadZones());
	shift.addEventListener('change', () => void loadZones());
	refresh.addEventListener('click', () => void loadZones());
	document.addEventListener('portal:view-zones', () => void loadZones());
})();
/* Календарь зон. Чтение прошлых дат не запускает перерасчёт.
 * Каждый запрос привязан к дате и последней версии; устаревшие ответы игнорируем. */
(() => {
	const input = $('#zoneViewDate'),
		calendar = $('#zoneCalendar');
	const message = $('#zoneViewStatus'),
		content = $('#zoneDayRoster');
	let month = bishkekToday().slice(0, 7),
		request = 0;
	input.value = bishkekToday();
	function renderCalendar() {
		const first = month + '-01',
			start = new Date(first + 'T12:00:00Z');
		$('#zoneMonthTitle').textContent = start.toLocaleDateString('ru-RU', {
			month: 'long',
			year: 'numeric',
			timeZone: 'UTC',
		});
		const offset = (start.getUTCDay() + 6) % 7;
		const count = new Date(
			Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0),
		).getUTCDate();
		calendar.innerHTML =
			renderTemplate('tpl-zone-calendar-gap').repeat(offset) +
			Array.from({ length: count }, (_, i) => {
				const day = month + '-' + String(i + 1).padStart(2, '0');
				return renderTemplate('tpl-zone-calendar-day', {
					date: day,
					number: i + 1,
					classes: day === bishkekToday() ? 'is-today' : '',
					selected: String(day === input.value),
					label: esc(
						new Date(day + 'T12:00:00Z').toLocaleDateString('ru-RU', {
							day: 'numeric',
							month: 'long',
							year: 'numeric',
							timeZone: 'UTC',
						}),
					),
					marker: day === bishkekToday() ? 'Сегодня' : '',
				});
			}).join('');
	}
	const name = (id) => profiles.find((p) => p.id === id)?.name || 'Сотрудник';
	function zoneText(zones, id, shift) {
		const row = zones.find((z) => z.user_id === id && z.shift === shift);
		const def = Array.isArray(row?.zone_definitions)
			? row.zone_definitions[0]
			: row?.zone_definitions;
		return def ? `${def.title} · столы ${def.tables_label}` : 'Зона не назначена';
	}
	async function load() {
		const token = ++request,
			date = input.value;
		content.replaceChildren();
		if (me?.role !== 'admin' || !date) {
			message.textContent = 'Выберите дату.';
			return;
		}
		$('#zoneDateTitle').textContent = new Date(date + 'T12:00:00Z').toLocaleDateString(
			'ru-RU',
			{ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' },
		);
		const p = periods.find((p) => p.start_date <= date && p.end_date >= date);
		if (!p) {
			message.textContent = 'Для этой даты период не создан.';
			return;
		}
		message.textContent = 'Загружаем зоны…';
		try {
			const latest = check(
				await db
					.from('schedule_versions')
					.select('id,service_snapshot')
					.eq('period_id', p.id)
					.order('id', { ascending: false })
					.limit(1),
			);
			if (token !== request) return;
			const version = latest[0]?.id;
			if (!version) {
				message.textContent = 'График на эту дату ещё не опубликован.';
				return;
			}
			const responses = await Promise.all([
				db
					.from('assignments')
					.select('user_id,shift')
					.eq('version_id', version)
					.eq('day', date),
				db
					.from('zone_assignments')
					.select('user_id,shift,zone_code,zone_definitions(title,tables_label)')
					.eq('version_id', version)
					.eq('day', date),
				db.rpc('manager_zone_assignments', { p_version: version, p_day: date }),
			]);
			const roster = check(responses[0]),
				zones = check(responses[1]);
			const sources = new Map((check(responses[2]) || []).map(row => [row.user_id + '/' + row.shift, row.source]));
			const sourceLabel = (user, interval) => assignmentSourceLabel(sources.get(user + '/' + interval));
			const releaseZone = async (assignment, control) => {
				control.disabled = true;
				try {
					check(await db.rpc('release_zone_assignment', {
						p_version: version, p_day: date, p_shift: assignment.shift,
						p_member: assignment.user_id, p_expected_zone: assignment.zone_code,
					}));
					document.dispatchEvent(new Event('portal:zones-changed'));
				} catch (error) {
					if (token === request) message.textContent = error.message;
				} finally { control.disabled = false; }
			};
			const current = check(
				await db
					.from('schedule_versions')
					.select('id')
					.eq('period_id', p.id)
					.order('id', { ascending: false })
					.limit(1),
			);
			if (token !== request) return;
			if (current[0]?.id !== version) {
				message.textContent = 'График изменился. Нажмите «Обновить».';
				return;
			}
			const configuration = latest[0]?.service_snapshot;
			const customZones = configuration?.schemes?.length || configuration?.zones?.length;
			const appendHistory = () => {
				const details = document.createElement('details');
				const heading = document.createElement('summary');
				heading.textContent = 'История назначений зон';
				const list = document.createElement('ul');
				details.append(heading, list);
				details.ontoggle = async () => {
					if (!details.open || list.childElementCount || token !== request || me?.role !== 'admin') return;
					try {
						const entries = check(await db.from('zone_assignment_history')
							.select('member,actor_id,previous_zone,zone,previous_source,source,occurred_at')
							.eq('version_id', version).eq('day', date).order('id', { ascending: false }).limit(100));
						if (token !== request) return;
						for (const change of entries) {
							const item = document.createElement('li');
							item.textContent = [new Date(change.occurred_at).toLocaleString('ru', { timeZone: 'Asia/Bishkek' }),
								name(change.member), change.actor_id ? name(change.actor_id) : '',
								[assignmentSourceLabel(change.previous_source), assignmentSourceLabel(change.source)]
									.filter(Boolean).join(' → '), [change.previous_zone, change.zone].filter(Boolean).join(' → ')]
								.filter(Boolean).join(' · ');
							list.append(item);
						}
						if (!entries.length) {
							const item = document.createElement('li');
							item.textContent = 'Изменений пока нет.';
							list.append(item);
						}
					} catch (error) {
						if (token === request) message.textContent = error.message;
					}
				};
				content.append(details);
			};
			$('#zoneSwapAccordion').hidden = Boolean(customZones);
			if (configuration) {
				for (const interval of configuration.intervals) {
					const people = roster.filter(member => configuration.shifts.find(shift => shift.id === member.shift)
						?.intervals.includes(interval.id));
					if (!people.length) continue;
					const heading = document.createElement('h4');
					heading.textContent = interval.name;
					content.append(heading);
					for (const member of people) {
						const line = document.createElement('div');
						line.className = 'staffing-actions zone-assignment-row';
						const assignment = zones.find(row => row.user_id === member.user_id && row.shift === interval.id);
						const label = document.createElement('label');
						label.textContent = name(member.user_id);
						const currentZone = configuration.zones.find(zone => (zone.code ?? zone.id) === assignment?.zone_code);
						if (customZones && date >= bishkekToday()) {
							const select = document.createElement('select');
							const choices = zones.filter(row => row.shift === interval.id);
							select.add(new Option('Выберите зону', ''));
							for (const zone of configuration.zones) {
								const code = zone.code ?? zone.id;
								const worker = choices.find(row => row.zone_code === code);
								select.add(new Option(zone.name + ' · ' + zone.items.join(', ') +
									(worker && worker.user_id !== member.user_id ? ' · обмен с ' + name(worker.user_id) : ''), code));
							}
							const currentCode = currentZone?.code ?? currentZone?.id;
							select.value = currentCode || '';
							const save = document.createElement('button');
							save.type = 'button';
							save.textContent = 'Назначить';
							save.disabled = true;
							select.onchange = () => { save.disabled = !select.value || select.value === currentCode; };
							save.onclick = async () => {
								const occupant = choices.find(row => row.zone_code === select.value);
								if (occupant && !confirm('Обменять зоны этих сотрудников?')) return;
								save.disabled = true;
								try {
									check(await db.rpc('assign_service_zone', {
										p_version: version, p_day: date, p_interval: interval.id, p_member: member.user_id,
										p_zone: select.value, p_previous: assignment?.zone_code ?? null,
										p_occupant: occupant?.user_id ?? null,
									}));
									document.dispatchEvent(new Event('portal:zones-changed'));
								} catch (error) {
									if (token === request) message.textContent = error.message || 'Не удалось назначить зону.';
								} finally { save.disabled = false; }
							};
							label.append(select);
							line.append(label, save);
						} else {
							label.append(' · ' + (currentZone ? currentZone.name + ' · ' + currentZone.items.join(', ') :
								zoneText(zones, member.user_id, interval.id)));
							line.append(label);
						}
						const source = sourceLabel(member.user_id, interval.id);
						if (source) {
							const badge = document.createElement('small');
							badge.textContent = source;
							line.append(badge);
						}
						if (assignment && sources.get(member.user_id + '/' + interval.id) === 'manual' && date >= bishkekToday()) {
							const release = document.createElement('button');
							release.type = 'button';
							release.className = 'secondary';
							release.textContent = 'Вернуть автоназначение';
							release.onclick = () => releaseZone(assignment, release);
							line.append(release);
						}
						content.append(line);
					}
				}
				appendHistory();
				message.textContent = roster.length ? p.name : 'На эту дату смен нет.';
				return;
			}
			content.innerHTML = [
				['у', 'Утро'],
				['в', 'Вечер'],
				['у/в', 'Весь день · открытие–закрытие'],
				['д', 'День · 11:00–21:00'],
			]
				.map(([code, title]) => {
					const people = roster
						.filter((p) => p.shift === code)
						.sort((a, b) => name(a.user_id).localeCompare(name(b.user_id), 'ru'));
					if (!people.length) return '';
					return renderTemplate('tpl-zone-roster-group', {
						title,
						people: people
							.map((p) => {
								const withSource = interval => [zoneText(zones, p.user_id, interval),
									sourceLabel(p.user_id, interval)].filter(Boolean).join(' · ');
								const morning = withSource('morning'), evening = withSource('evening');
								const full = ['д', 'у/в'].includes(code);
								const zone =
									full && morning !== evening
										? renderTemplate('tpl-zone-lines', {
												morning: esc(morning),
												evening: esc(evening),
											})
										: esc(code === 'в' ? evening : morning);
								return renderTemplate('tpl-crew-card', {
									name: esc(name(p.user_id)),
									shift: code.toUpperCase(),
									zone,
								});
							})
							.join(''),
					});
				})
				.join('');
			if (date >= bishkekToday()) for (const assignment of zones) {
				if (sources.get(assignment.user_id + '/' + assignment.shift) !== 'manual') continue;
				const release = document.createElement('button');
				release.type = 'button';
				release.className = 'secondary';
				release.textContent = 'Вернуть автоназначение · ' + name(assignment.user_id) + ' · ' +
					(assignment.shift === 'morning' ? 'Утро' : 'Вечер');
				release.onclick = () => releaseZone(assignment, release);
				content.append(release);
			}
			appendHistory();
			message.textContent = roster.length
				? `${p.name} · ${roster.length} сотрудников${!zones.length ? ' · Сохранённых назначений зон нет.' : ''}`
				: 'На эту дату смен нет.';
		} catch (error) {
			if (token === request)
				message.textContent = 'Не удалось загрузить зоны: ' + error.message;
		}
	}
	function selectDate(date) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
		input.value = date;
		month = date.slice(0, 7);
		renderCalendar();
		void load();
		document.dispatchEvent(new CustomEvent('portal:zone-date', { detail: date }));
	}
	calendar.onclick = (event) => {
		const button = event.target.closest('[data-zone-view-day]');
		if (button) selectDate(button.dataset.zoneViewDay);
	};
	input.onchange = () => selectDate(input.value);
	$('#zoneCalendarToday').onclick = () => selectDate(bishkekToday());
	$('#refreshZoneCalendar').onclick = () => void load();
	document.querySelectorAll('[data-zone-month]').forEach(
		(button) =>
			(button.onclick = () => {
				const first = new Date(month + '-01T12:00:00Z');
				first.setUTCMonth(first.getUTCMonth() + Number(button.dataset.zoneMonth));
				selectDate(first.toISOString().slice(0, 10));
			}),
	);
	document.addEventListener('portal:view-zones', () => {
		renderCalendar();
		void load();
	});
	for (const event of ['portal:zones-changed', 'portal:data-changed', 'portal:remote-zones'])
		document.addEventListener(event, () => { if (visibleAdminView('zones')) void load(); });
	renderCalendar();
})();

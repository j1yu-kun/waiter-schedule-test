(() => {
	const host = $('#branchOperations');
	const form = host.querySelector('form');
	const status = host.querySelector('[role=status]');
	const reload = host.querySelector('[data-operations-reload]');
	const b4 = 'b4000000-0000-4000-8000-000000000004';
	let configuration, revision, key, busy = false;
	let zoneCatalog = null, savedZones = [], baseline, sectionName = 'shifts', staffingDraft = {};
	const id = prefix => prefix + crypto.randomUUID().replaceAll('-', '');
	const localKey = () => ['branch-operations', config.url, me?.id, activeBranch].join(':');
	const named = items => items.map(item => [item.id, item.name]);
	const modes = [['required', 'Обязательное условие'], ['preferred', 'Предпочтительное условие']];
	const button = (label, action) => {
		const element = document.createElement('button');
		element.type = 'button';
		element.textContent = label;
		element.onclick = action;
		return element;
	};

	function remember() {
		try { sessionStorage.setItem(key, JSON.stringify({ configuration, revision, baseline, staffingDraft })); }
		catch { status.textContent = 'Браузер не сохранил черновик. Сохраните настройки перед перезагрузкой.'; }
	}

	function field(title, object, name, type = 'text', options = []) {
		const label = document.createElement('label');
		label.textContent = title;
		if (type === 'checkbox') label.classList.add('operations-check');
		const select = type === 'select';
		const input = document.createElement(select ? 'select' : 'input');
		if (select) {
			input.add(new Option('Выберите…', ''));
			for (const [value, text] of options) input.add(new Option(text, value));
			input.value = object[name] || '';
			input.required = true;
		} else {
			input.type = type === 'list' ? 'text' : type;
			if (type === 'checkbox') input.checked = object[name];
			else input.value = type === 'list' ? object[name].join(', ') : object[name] ?? '';
		}
		if (type === 'number') { input.min = '0'; input.max = '999'; input.required = true; }
		input.addEventListener(select || type === 'checkbox' ? 'change' : 'input', () => {
			object[name] = type === 'checkbox' ? input.checked : type === 'number' ? input.valueAsNumber :
				type === 'list' ? input.value.split(',').map(x => x.trim()).filter(Boolean) : input.value;
			remember();
		});
		if (name === 'items' && configuration.spaces.includes(object)) {
			input.addEventListener('change', () => { if (importMatchingZones()) render(); });
		}
		if (type === 'checkbox') label.prepend(input);
		else label.append(input);
		return label;
	}

	function checklist(title, object, attribute, options) {
		const group = document.createElement('fieldset');
		const legend = document.createElement('legend');
		const updateLegend = () => {
			legend.textContent = attribute === 'zones' ? title + ' · ' + object[attribute].length : title;
		};
		updateLegend();
		group.append(legend);
		const order = document.createElement('ol');
		function renderOrder() {
			if (attribute !== 'zones') return;
			order.replaceChildren(...object.zones.map((zone, index) => {
				const row = document.createElement('li');
				const label = options.find(([value]) => value === zone)?.[1] || zone;
				row.append(label);
				const tables = configuration.zones.find(item => item.id === zone)?.items;
				if (tables?.length) row.append(' · ' + tables.join(', '));
				row.append(' ');
				if (index > 0) row.append(button('Выше: ' + label, () => {
					[object.zones[index - 1], object.zones[index]] = [object.zones[index], object.zones[index - 1]];
					remember(); renderOrder();
				}));
				return row;
			}));
		}
		if (!options.length) group.append('Сначала добавьте записи в связанном разделе.');
		for (const [value, text] of options) {
			const label = document.createElement('label');
			label.className = 'operations-check';
			const input = document.createElement('input');
			input.type = 'checkbox';
			input.checked = object[attribute].includes(value);
			input.onchange = () => {
				object[attribute] = object[attribute].filter(item => item !== value);
				if (input.checked) object[attribute].push(value);
				updateLegend();
				renderOrder();
				remember();
			};
			label.append(input, ' ' + text);
			group.append(label);
		}
		if (attribute === 'zones') {
			group.append(order);
			renderOrder();
		}
		return group;
	}

	function zoneItems(zone) {
		let items;
		try { items = JSON.parse(zone.tables); } catch { items = null; }
		if (!Array.isArray(items)) items = (zone.tables || '').split(',');
		return [...new Set(items.map(item => String(item).trim()).filter(Boolean))];
	}

	function importMatchingZones() {
		if (savedZones.length || baseline?.schemes.length) return false;
		let added = false;
		for (const zone of zoneCatalog ?? []) {
			if (configuration.zones.some(item => item.id === zone.id) || savedZones.some(item => item.id === zone.id)) continue;
			const items = zoneItems(zone);
			if (!items.length) continue;
			const matches = configuration.spaces.filter(space => items.every(item => space.items.includes(item)));
			if (matches.length !== 1) continue;
			configuration.zones.push({ id: zone.id, name: zone.name, space: matches[0].id, items });
			added = true;
		}
		if (added) remember();
		return added;
	}

	function existingZones() {
		const panel = document.createElement('details');
		panel.open = zoneCatalog !== null && zoneCatalog.some(zone => !configuration.zones.some(item => item.id === zone.id));
		const summary = document.createElement('summary');
		summary.textContent = 'Использовать существующую зону';
		panel.append(summary);
		if (zoneCatalog === null) {
			panel.append(button('Загрузить каталог зон филиала', async () => {
				const captured = localKey();
				try {
					const rows = check(await db.rpc('branch_zone_catalog'));
					if (captured !== localKey()) return;
					zoneCatalog = rows;
					render();
				} catch (error) { status.textContent = error.message || 'Не удалось загрузить зоны.'; }
			}));
			return panel;
		}
		const available = zoneCatalog.filter(zone => !configuration.zones.some(item => item.id === zone.id));
		if (!available.length) panel.append('Все зоны каталога уже используются или каталог пуст.');
		for (const zone of available) {
			const row = document.createElement('div');
			row.className = 'staffing-actions';
			const label = document.createElement('span');
			const duplicateName = zoneCatalog.some(other => other.id !== zone.id && other.name === zone.name);
			label.textContent = [zone.name, zone.tables, duplicateName ? 'Уточните по столам и пространству' : ''].filter(Boolean).join(' · ');
			const selector = document.createElement('select');
			selector.setAttribute('aria-label', 'Пространство для ' + zone.name);
			selector.add(new Option('Выберите пространство…', ''));
			for (const space of configuration.spaces) selector.add(new Option(space.name, space.id));
			row.append(label, selector, button('Использовать ' + zone.name, () => {
				if (!selector.value) {
					status.textContent = 'Сначала создайте и выберите пространство для зоны.';
					return;
				}
				const items = zoneItems(zone);
				const space = configuration.spaces.find(item => item.id === selector.value);
				space.items = [...new Set([...space.items, ...items])];
				configuration.zones.push({ id: zone.id, name: zone.name, space: space.id, items });
				openSections.add('Зоны обслуживания');
				remember(); render();
			}));
			panel.append(row);
		}
		return panel;
	}

	function section(title, items, fields, create, removable = true, orderable = false) {
		const disclosure = document.createElement('details');
		disclosure.className = 'accordion';
		disclosure.open = openSections.has(title);
		disclosure.ontoggle = () => {
			if (disclosure.open) openSections.add(title);
			else openSections.delete(title);
		};
		const summary = document.createElement('summary');
		summary.textContent = title;
		const body = document.createElement('div');
		body.className = 'accordion-body';
		const isScheme = items === configuration.schemes;
		const filterRows = [];
		if (isScheme && items.length) {
			const label = document.createElement('label');
			label.textContent = 'Количество официантов';
			const size = document.createElement('select');
			size.add(new Option('Все схемы', ''));
			const counts = [...new Set(items.map(item => item.zones.length).filter(Boolean))].sort((a, b) => a - b);
			for (const count of counts) size.add(new Option(String(count), String(count)));
			if (!counts.includes(Number(crewFilter))) crewFilter = '';
			size.value = crewFilter;
			size.onchange = () => {
				crewFilter = size.value;
				for (const filter of filterRows) filter();
			};
			label.append(size);
			body.append(label);
		}
		if (!items.length) {
			const empty = document.createElement('p');
			empty.textContent = 'Записей пока нет.';
			body.append(empty);
		}
		items.forEach((item, index) => {
			const row = document.createElement('fieldset');
			const legend = document.createElement('legend');
			if (title === 'Схемы распределения') {
				const caption = document.createElement('p');
				function describeScheme() {
					legend.textContent = 'Официантов: ' + item.zones.length;
					caption.textContent = item.zones.map(zoneId => {
						const zone = configuration.zones.find(entry => entry.id === zoneId);
						return zone ? [zone.name, zone.items.join(', ')].filter(Boolean).join(' · ') : '';
					}).filter(Boolean).join(' → ');
				}
				const filter = () => {
					row.hidden = Boolean(crewFilter && item.zones.length && String(item.zones.length) !== crewFilter);
				};
				filterRows.push(filter);
				filter();
				describeScheme();
				row.append(legend, caption);
				row.addEventListener('change', describeScheme);
			} else legend.textContent = item.name || 'Запись ' + (index + 1);
			const controls = document.createElement('div');
			controls.className = 'operations-fields';
			controls.append(...fields(item));
			if (!legend.parentElement) row.append(legend);
			row.append(controls);
			const actions = document.createElement('div');
			actions.className = 'staffing-actions';
			if (orderable && index > 0) actions.append(button('Выше', () => {
				[items[index - 1], items[index]] = [items[index], items[index - 1]];
				remember(); render();
			}));
			if (removable) actions.append(button('Убрать', () => {
				if (!confirm(items === configuration.zones
					? 'Убрать зону из новых схем? Опубликованные графики сохранятся.'
					: 'Убрать эту запись из новых настроек?')) return;
				if (items === configuration.zones) {
					for (const scheme of configuration.schemes) {
						scheme.zones = scheme.zones.filter(zone => zone !== item.id);
					}
				}
				items.splice(index, 1);
				remember(); render();
			}));
			row.append(actions);
			body.append(row);
		});
		body.append(button('Добавить', () => {
			items.push(create());
			openSections.add(title);
			remember(); render();
		}));
		disclosure.append(summary, body);
		return disclosure;
	}

	const openSections = new Set(['Рабочие смены', 'Схемы распределения']);
	let crewFilter = '';
	let peakWeekdays = new Set([6, 7]);
	function customRequirements(interval) {
		const groups = ['Обычные дни', 'Дни повышенной нагрузки'];
		const weekdays = [0, 1, 2, 3, 4, 5, 6];
		const categoryDays = [weekdays.filter(day => !peakWeekdays.has(day + 1)), weekdays.filter(day => peakWeekdays.has(day + 1))];
		const row = document.createElement('fieldset');
		const title = document.createElement('legend');
		title.textContent = interval.name;
		row.append(title);
		for (const [index, days] of categoryDays.entries()) {
			if (!days.length) continue;
			const week = interval.week ?? Array.from({ length: 7 }, () => [interval.minimum, interval.target]);
			const first = week[days[0]];
			const differs = days.some(day => week[day][0] !== first[0] || week[day][1] !== first[1]);
			const group = document.createElement('fieldset');
			group.className = 'operations-fields';
			const legend = document.createElement('legend');
			legend.textContent = groups[index];
			group.append(legend);
			const draft = (staffingDraft[interval.id] ??= [])[index] ??=
				differs ? {} : { minimum: first[0], target: first[1] };
			group.append(field('Минимум сотрудников', draft, 'minimum', 'number'),
				field('Цель по сотрудникам', draft, 'target', 'number'));
			for (const input of group.querySelectorAll('input')) input.required = false;
			if (differs) group.append('Разные значения дней сохранятся, пока вы не зададите и не подтвердите общую норму.');
			group.applyRequirements = () => {
				if (draft.minimum == null && draft.target == null) return;
				if (!Number.isInteger(draft.minimum) || !Number.isInteger(draft.target) || draft.minimum > draft.target) {
					throw Error('Заполните минимум и цель для интервала «' + interval.name + '».');
				}
				if (differs && !confirm('Заменить разные значения категории «' + groups[index] + '»?')) {
					throw Error('Прежние нормы сохранены.');
				}
				interval.week ??= structuredClone(week);
				for (const day of days) interval.week[day] = [draft.minimum, draft.target];
			};
			row.append(group);
		}
		return row;
	}

	function usesCustomStaffing() {
		return configuration?.intervals.some(interval => !['morning', 'evening'].includes(interval.id));
	}
	function shiftFields(item, intervals) {
		const advanced = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = 'Время и покрытие смены';
		advanced.append(summary, field('Начало смены', item, 'start', 'time'),
			field('Окончание смены', item, 'end', 'time'),
			field('Лимит этого типа в день · 0 без лимита', item, 'maxPerDay', 'number'),
			checklist('Участвует в интервалах', item, 'intervals', named(intervals)));
		return [field('Название смены', item, 'name'), field('Короткое обозначение', item, 'label'),
			field('Цвет смены', item, 'color', 'color'), field('Смена активна', item, 'active', 'checkbox'), advanced];
	}
	function render() {
		if (sectionName === 'zones') importMatchingZones();
		const { shifts, intervals, spaces, zones, schemes, rules } = configuration;
		shifts.forEach(shift => { shift.maxPerDay ??= 0; });
		const rulesBox = document.createElement('fieldset');
		const heading = document.createElement('legend');
		heading.textContent = 'Правила графика';
		const controls = document.createElement('div');
		controls.className = 'operations-fields';
		controls.append(
			field('Распределять нагрузку равномернее', rules, 'balance', 'checkbox'),
		);
		const guidance = document.createElement('p');
		guidance.textContent = 'Настройте, какие смены нельзя ставить друг за другом или лучше разнести.';
		rulesBox.append(heading, controls, guidance, section('Ограничения между сменами', rules.transitions, item => [
			field('После смены', item, 'from', 'select', named(shifts)),
			field('Избегать смены', item, 'to', 'select', named(shifts)),
			field('Применение', item, 'mode', 'select', modes),
		], () => ({ from: '', to: '', mode: 'required' })));
		const submit = document.createElement('button');
		submit.type = 'submit';
		submit.textContent = 'Сохранить раздел';
		const shiftsSection = [section('Рабочие интервалы', intervals, item => [
				field('Название интервала', item, 'name'),
			], () => ({ id: id('i-'), name: '', minimum: 0, target: 0 })),
			section('Рабочие смены', shifts, item => shiftFields(item, intervals), () => ({ id: id('s-'), name: '', label: '', start: '', end: '', color: '#d9ecda', active: true, intervals: [], maxPerDay: 0 }), false, true),
		];
		if (zoneCatalog?.length && !configuration.intervals.length && !configuration.shifts.length) {
			shiftsSection.unshift(button('Использовать прежние интервалы и смены', () => {
				configuration.shifts = structuredClone(branchScheduling.legacy);
				configuration.intervals = [
					{ id: 'morning', name: 'Утро', minimum: 0, target: 0 },
					{ id: 'evening', name: 'Вечер', minimum: 0, target: 0 },
				];
				status.textContent = 'Укажите потребность в сотрудниках для прежних интервалов.';
				remember(); render();
			}));
		}
		const zonesSection = [section('Схемы распределения', schemes, item => [
				field('Интервал схемы', item, 'interval', 'select', named(intervals)),
				checklist('Зоны в порядке ротации', item, 'zones', named(zones)),
			], () => ({ interval: '', zones: [] })), section('Залы и сезонные площадки', spaces, item => [
				field('Название пространства', item, 'name'),
				field('Столы и участки через запятую', item, 'items', 'list'),
				field('Сезонное пространство', item, 'seasonal', 'checkbox'),
				field('Участвует в автоматическом распределении', item, 'active', 'checkbox'),
			], () => ({ id: id('p-'), name: '', items: [], seasonal: false, active: true })),
			existingZones(),
			section('Зоны обслуживания', zones, item => [
				field('Название зоны', item, 'name'), field('Пространство зоны', item, 'space', 'select', named(spaces)),
				field('Участки зоны через запятую', item, 'items', 'list'),
			], () => ({ id: id('z-'), name: '', space: '', items: [] })),
		];
		if (sectionName === 'staffing') {
			host.hidden = !usesCustomStaffing();
			$('#branchStaffing').hidden = (usesCustomStaffing() && !intervals.some(interval =>
				['morning', 'evening'].includes(interval.id))) || !portalModule('schedule');
			if (host.hidden) return;
		}
		form.replaceChildren(...({
			shifts: shiftsSection,
			rules: [rulesBox],
			zones: zonesSection,
			staffing: sectionName === 'staffing' ? intervals.filter(interval => !['morning', 'evening'].includes(interval.id)).map(customRequirements) : [],
		}[sectionName] ?? []), submit);
	}

	async function load(discard) {
		if (busy) return;
		const captured = localKey();
		busy = true;
		status.textContent = 'Загружаем настройки…';
		try {
			const [result, venue] = await Promise.all([readOperations(), db.rpc('venue_schedule_settings', { p_branch: activeBranch })]);
			peakWeekdays = new Set(venue.data?.peak_weekdays ?? [6, 7]);
			if (captured !== localKey()) return;
			if (discard) sessionStorage.removeItem(captured);
			const pending = JSON.parse(sessionStorage.getItem(captured) || 'null');
			key = captured;
			zoneCatalog = null;
			savedZones = result.operations?.zones ?? [];
			revision = pending?.revision ?? result.revision;
			staffingDraft = pending?.staffingDraft ?? {};
			baseline = pending?.baseline ?? structuredClone(result.operations ?? branchScheduling.configuration(activeBranch === b4));
			configuration = pending?.configuration ?? result.operations ?? branchScheduling.configuration(activeBranch === b4);
			if (portalModule('zones')) {
				try { zoneCatalog = check(await db.rpc('branch_zone_catalog')) ?? []; } catch { zoneCatalog = null; }
			}
			if (captured !== localKey()) return;
			render();
			form.hidden = false;
			reload.hidden = !pending;
			status.textContent = pending ? 'Черновик восстановлен.' : '';
		} catch {
			status.textContent = 'Не удалось загрузить настройки филиала.';
			reload.hidden = false;
		} finally { busy = false; }
	}

	const navigation = $('#branchSettingsNav');
	for (const control of navigation.querySelectorAll('button')) control.disabled = false;
	function showSection(name) {
		sectionName = name;
		for (const control of navigation.querySelectorAll('button')) {
			control.setAttribute('aria-pressed', String(control.dataset.settingsSection === name));
		}
		host.hidden = name === 'staffing';
		$('#branchStaffing').hidden = name !== 'staffing';
		$('#zoneSettings').hidden = name !== 'zones' || !portalModule('zones');
		host.querySelector('h2').textContent = navigation.querySelector('[aria-pressed=true]').textContent;
		if (configuration && key === localKey()) render();
	}
	navigation.addEventListener('click', event => {
		const name = event.target.closest('[data-settings-section]')?.dataset.settingsSection;
		if (name && !form.querySelector('[type=submit]')?.disabled) showSection(name);
	});
	document.addEventListener('portal:view-settings', () => {
		showSection(sectionName);
		if (key !== localKey()) void load();
	});
	reload.onclick = () => {
		if (!key || confirm('Сбросить черновик и загрузить сохранённые настройки?')) void load(true);
	};
	form.onsubmit = async event => {
		event.preventDefault();
		if (busy) return;
		const submit = form.querySelector('[type=submit]');
		const fields = { shifts: ['shifts', 'intervals'], rules: ['rules'], zones: ['spaces', 'zones', 'schemes'], staffing: ['intervals'] }[sectionName];
		if (sectionName === 'staffing') {
			try { for (const group of form.querySelectorAll('fieldset')) group.applyRequirements?.(); }
			catch (error) { status.textContent = error.message; return; }
		}
		if (!fields) return;
		const value = structuredClone(baseline);
		for (const field of fields) value[field] = structuredClone(configuration[field]);
		const previousZones = savedZones.length ? savedZones : value.schemes.length ? zoneCatalog ?? [] : [];
		const omitted = sectionName !== 'zones' ? [] : previousZones.filter(zone => !value.zones.some(item => item.id === zone.id));
		const captured = key;
		busy = true;
		submit.disabled = true;
		status.textContent = 'Сохраняем раздел…';
		try {
			const activeSpaces = new Set(value.spaces.filter(space => space.active).map(space => space.id));
			const activeZones = value.zones.filter(zone => activeSpaces.has(zone.space)).map(zone => zone.id);
			const risks = sectionName === 'zones' && (savedZones.length || zoneCatalog?.length)
				? check(await db.rpc('branch_zone_transition_risks', { active_zones: activeZones })) ?? [] : [];
			if (captured !== localKey()) return;
			const warnings = [];
			if (omitted.length) warnings.push('Вне новых схем: ' + omitted.map(zone => zone.name).join(', ') + '.');
			if (risks.length) warnings.push('Назначения в недоступных зонах, ближайшие даты:\n' +
				risks.map(item => item.day + ' · ' + (value.intervals.find(interval => interval.id === item.shift)?.name || item.shift) +
					' · ' + item.assignments).join('\n'));
			if (warnings.length && !confirm(warnings.join('\n\n') +
				'\n\nОпубликованные графики сохранятся. Продолжить?')) return;
			const saved = check(await db.rpc('save_branch_operations', { value, expected_revision: revision }));
			if (captured !== localKey()) return;
			revision = saved;
			baseline = value;
			if (sectionName === 'staffing') staffingDraft = {};
			savedZones = value.zones;
			operationsContext = { epoch: sessionEpoch, revision, operations: value };
			if (JSON.stringify(value) === JSON.stringify(configuration) && !Object.keys(staffingDraft).length) sessionStorage.removeItem(captured);
			else remember();
			status.textContent = 'Настройки филиала сохранены.';
			reload.hidden = true;
			if (draftDirty || draftExists) renderDraft();
		} catch (error) {
			reload.hidden = false;
			status.textContent = error.code === '40001' ? 'Настройки изменены в другом окне. Черновик сохранён.' :
				error.message || 'Не удалось сохранить настройки.';
		} finally { busy = false; submit.disabled = false; }
	};
})();

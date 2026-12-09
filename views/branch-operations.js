(() => {
	const host = $('#branchOperations');
	const form = host.querySelector('form');
	const status = host.querySelector('[role=status]');
	const reload = host.querySelector('[data-operations-reload]');
	const b4 = 'b4000000-0000-4000-8000-000000000004';
	let configuration, revision, key, busy = false;
	let zoneCatalog = null, savedZones = [];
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
		try { sessionStorage.setItem(key, JSON.stringify({ configuration, revision })); }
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
				row.append(label, ' ');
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

	function existingZones() {
		const panel = document.createElement('details');
		panel.open = zoneCatalog !== null;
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
		if (zoneCatalog.length && !configuration.intervals.length && !configuration.shifts.length) {
			panel.append(button('Использовать прежние интервалы и типы смен', () => {
				configuration.shifts = structuredClone(branchScheduling.legacy);
				configuration.intervals = [
					{ id: 'morning', name: 'Утро', minimum: 0, target: 0 },
					{ id: 'evening', name: 'Вечер', minimum: 0, target: 0 },
				];
				status.textContent = 'Укажите потребность в сотрудниках для прежних интервалов.';
				remember(); render();
			}));
		}
		for (const zone of available) {
			const row = document.createElement('div');
			row.className = 'staffing-actions';
			const label = document.createElement('span');
			const duplicateName = zoneCatalog.some(other => other.id !== zone.id && other.name === zone.name);
			label.textContent = [zone.name, zone.tables, duplicateName ? zone.id : ''].filter(Boolean).join(' · ');
			const selector = document.createElement('select');
			selector.setAttribute('aria-label', 'Пространство для ' + zone.name);
			selector.add(new Option('Выберите пространство…', ''));
			for (const space of configuration.spaces) selector.add(new Option(space.name, space.id));
			row.append(label, selector, button('Использовать ' + zone.name, () => {
				if (!selector.value) {
					status.textContent = 'Сначала создайте и выберите пространство для зоны.';
					return;
				}
				let items;
				try { items = JSON.parse(zone.tables); } catch { items = null; }
				if (!Array.isArray(items)) items = (zone.tables || '').split(',');
				items = [...new Set(items.map(item => String(item).trim()).filter(Boolean))];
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
		if (!items.length) {
			const empty = document.createElement('p');
			empty.textContent = 'Записей пока нет.';
			body.append(empty);
		}
		items.forEach((item, index) => {
			const row = document.createElement('fieldset');
			const legend = document.createElement('legend');
			legend.textContent = item.name || 'Запись ' + (index + 1);
			const controls = document.createElement('div');
			controls.className = 'operations-fields';
			controls.append(...fields(item));
			row.append(legend, controls);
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

	const openSections = new Set(['Рабочие интервалы', 'Типы смен']);
	function weeklyRequirements(interval) {
		const box = document.createElement('details');
		const title = document.createElement('summary');
		title.textContent = 'Своё значение на каждый день недели';
		box.append(title);
		if (!interval.week) {
			box.append(button('Настроить неделю', () => {
				interval.week = Array.from({ length: 7 }, () => [interval.minimum, interval.target]);
				remember(); render();
			}));
			return box;
		}
		box.open = true;
		for (const [index, day] of ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].entries()) {
			box.append(field(day + ' · минимум', interval.week[index], 0, 'number'),
				field(day + ' · цель', interval.week[index], 1, 'number'));
		}
		box.append(button('Использовать общую норму', () => {
			delete interval.week;
			remember(); render();
		}));
		return box;
	}
	function dateRequirements(interval) {
		interval.exceptions ??= [];
		return section('Особые даты · ' + (interval.name || 'рабочий интервал'), interval.exceptions, entry => [
			field('Дата нормы интервала', entry, 'day', 'date'),
			field('Минимум на дату', entry, 'minimum', 'number'),
			field('Цель на дату', entry, 'target', 'number'),
		], () => ({ day: '', minimum: interval.minimum, target: interval.target }));
	}
	function render() {
		const { shifts, intervals, spaces, zones, schemes, rules } = configuration;
		shifts.forEach(shift => { shift.maxPerDay ??= 0; });
		const rulesBox = document.createElement('fieldset');
		const heading = document.createElement('legend');
		heading.textContent = 'Правила графика';
		const controls = document.createElement('div');
		controls.className = 'operations-fields';
		controls.append(
			field('Рабочих дней в неделю, максимум', rules, 'maxDays', 'number'),
			field('Выходных в периоде, минимум', rules, 'daysOff', 'number'),
			field('Пожелания сотрудников', rules, 'wishes', 'select', [...modes, ['ignore', 'Не учитывать']]),
			field('Распределять нагрузку равномернее', rules, 'balance', 'checkbox'),
			field('Разрешить превышение цели ради другого интервала', rules, 'overlap', 'checkbox'),
		);
		rulesBox.append(heading, controls, section('Последовательности смен', rules.transitions, item => [
			field('После смены', item, 'from', 'select', named(shifts)),
			field('Избегать смены', item, 'to', 'select', named(shifts)),
			field('Применение', item, 'mode', 'select', modes),
		], () => ({ from: '', to: '', mode: 'required' })));
		const submit = document.createElement('button');
		submit.type = 'submit';
		submit.textContent = 'Сохранить конфигурацию филиала';
		form.replaceChildren(
			section('Рабочие интервалы', intervals, item => [
				field('Название интервала', item, 'name'),
				field('Минимум сотрудников', item, 'minimum', 'number'),
				field('Цель по сотрудникам', item, 'target', 'number'),
				...(['morning', 'evening'].includes(item.id) ? [] : [weeklyRequirements(item), dateRequirements(item)]),
			], () => ({ id: id('i-'), name: '', minimum: 0, target: 0 })),
			section('Типы смен', shifts, item => [
				field('Название смены', item, 'name'), field('Короткое обозначение', item, 'label'),
				field('Начало смены', item, 'start', 'time'), field('Окончание смены', item, 'end', 'time'),
				field('Цвет смены', item, 'color', 'color'), field('Смена активна', item, 'active', 'checkbox'),
				field('Лимит этого типа в день · 0 без лимита', item, 'maxPerDay', 'number'),
				checklist('Участвует в интервалах', item, 'intervals', named(intervals)),
			], () => ({ id: id('s-'), name: '', label: '', start: '', end: '', color: '#d9ecda', active: true, intervals: [], maxPerDay: 0 }), false, true),
			rulesBox,
			section('Пространства обслуживания', spaces, item => [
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
			section('Схемы распределения', schemes, item => [
				field('Интервал схемы', item, 'interval', 'select', named(intervals)),
				checklist('Зоны схемы · по одной на сотрудника', item, 'zones', named(zones)),
			], () => ({ interval: '', zones: [] })),
			submit,
		);
	}

	async function load(discard) {
		if (busy) return;
		const captured = localKey();
		busy = true;
		status.textContent = 'Загружаем настройки…';
		try {
			const result = await readOperations();
			if (captured !== localKey()) return;
			if (discard) sessionStorage.removeItem(captured);
			const pending = JSON.parse(sessionStorage.getItem(captured) || 'null');
			key = captured;
			zoneCatalog = null;
			savedZones = result.operations?.zones ?? [];
			revision = pending?.revision ?? result.revision;
			configuration = pending?.configuration ?? result.operations ?? branchScheduling.configuration(activeBranch === b4);
			render();
			form.hidden = false;
			reload.hidden = !pending;
			status.textContent = pending ? 'Черновик восстановлен.' : '';
		} catch {
			status.textContent = 'Не удалось загрузить настройки филиала.';
			reload.hidden = false;
		} finally { busy = false; }
	}

	document.addEventListener('portal:view-settings', () => {
		host.hidden = false;
		if (key !== localKey()) void load();
	});
	reload.onclick = () => {
		if (!key || confirm('Сбросить черновик и загрузить сохранённые настройки?')) void load(true);
	};
	form.onsubmit = async event => {
		event.preventDefault();
		if (busy) return;
		const submit = form.querySelector('[type=submit]');
		const value = JSON.parse(JSON.stringify(configuration));
		const previousZones = savedZones.length ? savedZones : value.schemes.length ? zoneCatalog ?? [] : [];
		const omitted = previousZones.filter(zone => !value.zones.some(item => item.id === zone.id));
		const captured = key;
		busy = true;
		submit.disabled = true;
		try {
			const activeSpaces = new Set(value.spaces.filter(space => space.active).map(space => space.id));
			const activeZones = value.zones.filter(zone => activeSpaces.has(zone.space)).map(zone => zone.id);
			const risks = savedZones.length || zoneCatalog?.length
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
			savedZones = value.zones;
			operationsContext = { epoch: sessionEpoch, revision, operations: value };
			if (JSON.stringify(value) === JSON.stringify(configuration)) sessionStorage.removeItem(captured);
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

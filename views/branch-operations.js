(() => {
	const host = $('#branchOperations');
	const form = host.querySelector('form');
	const status = host.querySelector('[role=status]');
	const reload = host.querySelector('[data-operations-reload]');
	const b4 = 'b4000000-0000-4000-8000-000000000004';
	let configuration, revision, key, busy = false;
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
				remember();
			};
			label.append(input, ' ' + text);
			group.append(label);
		}
		return group;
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
				if (!confirm('Убрать эту запись из новых настроек?')) return;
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
			field('Подряд рабочих дней, максимум', rules, 'maxConsecutive', 'number'),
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
		const captured = key;
		busy = true;
		submit.disabled = true;
		try {
			const saved = check(await db.rpc('save_branch_operations', { value, expected_revision: revision }));
			if (captured !== localKey()) return;
			revision = saved;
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

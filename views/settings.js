(() => {
	const weekdays = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
	const labels = ['Утро · минимум', 'Утро · цель', 'Вечер · минимум', 'Вечер · цель'];
	const card = $('#branchStaffing');
	const form = $('#staffingForm');
	const week = $('#staffingWeek');
	const dates = $('#staffingDates');
	const status = $('#staffingStatus');
	const reload = $('#staffingReload');
	let revision, openedKey, busy = false;

	function rowInputs(row) {
		return [...row.querySelectorAll('input[type=number]')];
	}

	function renderRow(container, title, values, date) {
		const row = document.createElement('fieldset');
		const legend = document.createElement('legend');
		legend.textContent = title;
		row.append(legend);
		if (date !== undefined) {
			const input = document.createElement('input');
			input.type = 'date';
			input.required = true;
			input.value = date;
			input.setAttribute('aria-label', 'Особая дата');
			row.append(input);
		}
		const cells = document.createElement('div');
		cells.className = 'staffing-values';
		labels.forEach((name, index) => {
			const label = document.createElement('label');
			const input = document.createElement('input');
			label.textContent = name;
			input.type = 'number';
			input.min = '0';
			input.max = '999';
			input.required = true;
			input.value = values?.[index] ?? '';
			label.append(input);
			cells.append(label);
		});
		row.append(cells);
		const action = document.createElement('button');
		action.type = 'button';
		if (date === undefined) {
			action.textContent = 'Копировать';
			action.disabled = true;
			const destination = document.createElement('select');
			destination.setAttribute('aria-label', 'День для копирования');
			destination.add(new Option('Другой день', ''));
			weekdays.forEach((name, index) => {
				if (name !== title) destination.add(new Option(name, index));
			});
			destination.onchange = () => { action.disabled = !destination.value; };
			action.onclick = () => {
				const targetRow = week.children[Number(destination.value)];
				const targetInputs = rowInputs(targetRow);
				rowInputs(row).forEach((input, index) => { targetInputs[index].value = input.value; });
				remember();
			};
			const copyControls = document.createElement('div');
			copyControls.className = 'staffing-copy';
			copyControls.append(destination, action);
			row.append(copyControls);
		} else {
			action.textContent = 'Удалить дату';
			action.onclick = () => { row.remove(); remember(); };
			row.append(action);
		}
		container.append(row);
		return row;
	}

	function currentKey() {
		return ['staffing', config.url, me?.id, activeBranch].join(':');
	}

	function formValues() {
		const numbers = row => rowInputs(row).map(input => input.value);
		return {
			week: [...week.children].map(numbers),
			dates: [...dates.children].map(row => [row.querySelector('input[type=date]').value, numbers(row)]),
		};
	}

	function remember() {
		try {
			sessionStorage.setItem(openedKey, JSON.stringify({ revision, ...formValues() }));
		} catch {
			status.textContent = 'Браузер не сохранил черновик формы. Сохраните настройки перед перезагрузкой.';
		}
	}

	async function load(discard = false) {
		if (busy) return;
		const epoch = sessionEpoch;
		const key = currentKey();
		busy = true;
		form.hidden = true;
		reload.hidden = true;
		status.textContent = 'Загружаем потребность…';
		try {
			const result = await readStaffing();
			if (epoch !== sessionEpoch || key !== currentKey()) return;
			if (discard) sessionStorage.removeItem(key);
			const pending = JSON.parse(sessionStorage.getItem(key) || 'null');
			revision = pending ? pending.revision : result.revision;
			openedKey = key;
			week.replaceChildren();
			dates.replaceChildren();
			weekdays.forEach((name, i) => renderRow(week, name, pending?.week[i] ?? result.staffing?.week[i]));
			for (const [day, values] of pending?.dates ?? Object.entries(result.staffing?.dates ?? {})) {
				renderRow(dates, 'Исключение', values, day);
			}
			form.hidden = false;
			reload.hidden = !pending;
			status.textContent = pending ? 'Восстановлен черновик настроек.' :
				result.staffing ? '' : 'Потребность ещё не задана. Заполните дни недели.';
		} catch {
			if (epoch !== sessionEpoch) return;
			openedKey = null;
			status.textContent = 'Не удалось загрузить потребность. Повторите загрузку.';
			reload.hidden = false;
		} finally {
			busy = false;
		}
	}

	document.addEventListener('portal:view-settings', () => {
		card.hidden = !portalModule('schedule');
		$('#zoneSettings').hidden = !portalModule('zones');
		if (!card.hidden && openedKey !== currentKey()) void load();
	});
	form.addEventListener('input', remember);
	reload.onclick = () => {
		if (!openedKey || confirm('Загрузить сохранённую версию и удалить черновик формы?')) void load(true);
	};
	$('#staffingAddDate').onclick = () => {
		renderRow(dates, 'Исключение', [], '').querySelector('input[type=date]').focus();
		remember();
	};
	form.onsubmit = async event => {
		event.preventDefault();
		if (busy) return;
		const values = formValues();
		const daySet = new Set(values.dates.map(([day]) => day));
		if (daySet.size !== values.dates.length) {
			status.textContent = 'Укажите каждую особую дату один раз.';
			return;
		}
		const staffing = {
			week: values.week.map(row => row.map(Number)),
			dates: Object.fromEntries(values.dates.map(([day, row]) => [day, row.map(Number)])),
		};
		if ([...staffing.week, ...Object.values(staffing.dates)].some(([minU, u, minV, v]) => minU > u || minV > v)) {
			status.textContent = 'Минимум не может превышать цель.';
			return;
		}
		const epoch = sessionEpoch;
		const key = openedKey;
		const submit = form.querySelector('[type=submit]');
		busy = true;
		submit.disabled = true;
		try {
			const saved = check(await db.rpc('save_branch_staffing', { staffing_value: staffing, expected_revision: revision }));
			if (epoch !== sessionEpoch || key !== currentKey()) return;
			revision = saved;
			staffingContext = { epoch, revision, staffing };
			const changedWhileSaving = JSON.stringify(values) !== JSON.stringify(formValues());
			if (changedWhileSaving) remember();
			else sessionStorage.removeItem(key);
			reload.hidden = !changedWhileSaving;
			status.textContent = changedWhileSaving ? 'Версия сохранена. В форме остались новые правки.' : 'Потребность сохранена.';
			if (draftExists || draftDirty) renderDraft();
		} catch (error) {
			if (epoch !== sessionEpoch) return;
			reload.hidden = false;
			status.textContent = error.code === '40001' ? 'Настройки изменились в другом окне. Черновик сохранён в этой вкладке.' :
				'Не удалось сохранить настройки. Проверьте подключение и повторите попытку.';
		} finally {
			busy = false;
			submit.disabled = false;
		}
	};
})();

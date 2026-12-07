(() => {
	const roleLabels = {
		platform_admin: 'Владелец платформы', org_moderator: 'Модератор организации',
		branch_admin: 'Администратор филиала', staff: 'Сотрудник',
	};
	const form = $('#profileForm');
	const status = $('#profileStatus');

	function profileAccess(person) {
		const entries = [['Электронная почта', person.email]];
		const branchRoles = tenantData.branches.filter(branch => branch.active &&
			['branch_admin', 'staff'].includes(branch.role));
		const memberships = [];
		if (tenantData.platform_admin) memberships.push(roleLabels.platform_admin);
		for (const org of tenantData.organizations) {
			if (org.moderator) memberships.push(org.name + ' · ' + roleLabels.org_moderator);
			for (const branch of branchRoles.filter(row => row.organization_id === org.id)) {
				memberships.push([org.name, branch.name, roleLabels[branch.role]].join(' · '));
			}
		}
		const title = document.createElement('dt');
		title.textContent = 'Организации, филиалы и роли';
		const value = document.createElement('dd');
		const list = document.createElement('ul');
		for (const membership of memberships) {
			const item = document.createElement('li');
			item.textContent = membership;
			list.append(item);
		}
		if (memberships.length) value.append(list);
		else value.textContent = 'Рабочий доступ пока не назначен.';
		const rows = entries.flatMap(([label, text]) => {
			const key = document.createElement('dt');
			const detail = document.createElement('dd');
			key.textContent = label;
			detail.textContent = text || 'Не указана';
			return [key, detail];
		});
		$('#profileAccess').replaceChildren(...rows, title, value);
	}

	function fill(person) {
		for (const key of ['surname', 'given_name', 'patronymic', 'phone']) {
			form.elements[key].value = person[key] ?? '';
		}
		form.elements.gender.value = ['м', 'ж'].includes(person.gender) ? person.gender : '';
		profileAccess(person);
		form.hidden = false;
	}

	window.renderPortalProfile = async current => {
		form.hidden = true;
		status.textContent = 'Загружаем профиль…';
		try {
			const person = check(await db.rpc('my_portal_profile'));
			if (!current()) return;
			if (!person) throw Error('Профиль недоступен.');
			fill(person);
			status.textContent = '';
		} catch (error) {
			if (current()) status.textContent = 'Не удалось загрузить профиль. Откройте страницу ещё раз.';
		}
	};

	form.onsubmit = async event => {
		event.preventDefault();
		const epoch = sessionEpoch, visit = routeVisit;
		const current = () => epoch === sessionEpoch && visit === routeVisit;
		const save = form.querySelector('button[type="submit"]');
		const { gender, ...fields } = Object.fromEntries(new FormData(form));
		save.disabled = true;
		status.textContent = 'Сохраняем…';
		try {
			fields.phone = formattedPortalPhone(fields.phone);
			const person = check(await db.rpc('save_my_portal_profile', { fields, requested_gender: gender || null }));
			if (!current()) return;
			fill(person);
			if (person.name) {
				$('#account').textContent = person.name;
				$('#account').title = person.name;
				if (me) me.name = person.name;
			}
			status.textContent = 'Профиль сохранён.';
		} catch (error) {
			if (current()) {
				const message = /^(Проверьте данные|Укажите имя|Введите (телефон|номер)|ФИО должно)/.test(error.message || '')
					? error.message : 'Проверьте соединение и попробуйте ещё раз.';
				status.textContent = 'Не удалось сохранить профиль. ' + message;
			}
		} finally {
			save.disabled = false;
		}
	};
})();

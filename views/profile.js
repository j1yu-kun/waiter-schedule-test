(() => {
	const form = $('#profileForm');
	const status = $('#profileStatus');
	const file = $('#profileFile');
	const photoStatus = $('#profilePhotoStatus');
	const error = $('#profileError');
	const editor = $('#profileEditor');
	const save = $('#profileSave');
	const edit = $('#profileEdit');
	const retry = $('#profileRetry');
	const card = $('#profileCard');
	const keys = ['surname', 'given_name', 'patronymic', 'phone'];
	const genders = { 'м': 'Мужской', 'ж': 'Женский' };
	const roles = { branch_admin: 'Администратор филиала', staff: 'Сотрудник' };
	let person, photo, saving = false, reading = false, generation = 0, selection = 0;

	function addRow(list, label, value) {
		const key = document.createElement('dt');
		const detail = document.createElement('dd');
		key.textContent = label;
		if (value instanceof Node) detail.append(value);
		else detail.textContent = value || 'Не указано';
		list.append(key, detail);
	}

	function renderAccess() {
		const list = $('#profileAccess');
		list.replaceChildren();
		const branches = tenantData.branches.filter(branch => branch.active && roles[branch.role]);
		const current = branches.find(branch => branch.id === activeBranch);
		const matching = current && person.branch_id === current.id;
		const job = $('#profileJob');
		job.textContent = matching && person.job_title || (current ? 'Должность не указана' :
			tenantData.platform_admin ? 'Владелец платформы' :
			tenantData.organizations.some(org => org.moderator) ? 'Модератор организации' : 'Должность не указана');
		if (current) {
			addRow(list, 'Филиал', current.name);
			addRow(list, 'Подразделение', matching && person.department || (current.role === 'branch_admin' ?
				'Все подразделения' : 'Не назначено'));
			const permissions = [roles[current.role]];
			if (delegatedScheduleAccess()) permissions.push('Составление графика');
			addRow(list, 'Полномочия', permissions.join(' · '));
		}
		const memberships = [];
		if (tenantData.platform_admin) memberships.push('Владелец платформы');
		for (const org of tenantData.organizations) {
			if (org.moderator) memberships.push(org.name + ' · Модератор организации');
			for (const branch of branches.filter(item => item.organization_id === org.id && item !== current)) {
				memberships.push([org.name, branch.name, roles[branch.role]].join(' · '));
			}
		}
		if (memberships.length) {
			const links = document.createElement('ul');
			for (const text of memberships) {
				const item = document.createElement('li');
				item.textContent = text;
				links.append(item);
			}
			addRow(list, current ? 'Другой доступ' : 'Организации и роли', links);
		} else if (!current) addRow(list, 'Полномочия', 'Рабочий доступ пока не назначен');
	}

	function renderPhoto() {
		const avatar = $('#profileAvatar');
		const name = person.name || [person.surname,person.given_name].filter(Boolean).join(' ');
		const initials = name.trim().split(/\s+/).slice(0,2).map(word => Array.from(word)[0]).join('').toLocaleUpperCase('ru');
		avatar.textContent = initials || '—';
		if (photo) {
			const image = new Image();
			image.alt = '';
			image.onerror = () => { if (avatar.contains(image)) image.remove(); };
			image.src = 'data:image/jpeg;base64,' + photo;
			avatar.append(image);
		}
		$('#profileChoose').textContent = photo ? 'Изменить фото' : 'Добавить фото';
		$('#profileRemove').hidden = !photo;
	}

	function view() {
		selection++;
		reading = false;
		file.value = '';
		editor.disabled = save.disabled = false;
		form.reset();
		form.hidden = true;
		error.textContent = photoStatus.textContent = '';
		edit.hidden = $('#profileRead').hidden = false;
		$('#profileName').textContent = person.name || [person.surname,person.given_name].filter(Boolean).join(' ') || 'Имя не указано';
		photo = person.photo || null;
		renderPhoto();
		renderAccess();
		const contacts = $('#profileContacts');
		contacts.replaceChildren();
		addRow(contacts, 'Фамилия', person.surname);
		addRow(contacts, 'Имя', person.given_name);
		addRow(contacts, 'Отчество', person.patronymic);
		addRow(contacts, 'Пол', genders[person.gender] || 'Не указан');
		addRow(contacts, 'Телефон', person.phone || 'Не указан');
		addRow(contacts, 'Электронная почта', person.email || 'Не указана');
		card.hidden = false;
	}

	window.closePortalProfile = () => {
		generation++;
		selection++;
		person = photo = null;
		reading = saving = false;
		form.reset();
		form.hidden = card.hidden = retry.hidden = true;
		editor.disabled = save.disabled = false;
		for (const item of [status, error, photoStatus, $('#profileAvatar'), $('#profileName'), $('#profileJob'),
			$('#profileContacts'), $('#profileAccess')]) item.replaceChildren();
	};

	window.canLeaveProfile = () => {
		if (!person || form.hidden) return true;
		if (saving) {
			status.textContent = 'Дождитесь сохранения профиля.';
			return false;
		}
		const dirty = reading || photo !== (person.photo || null) ||
			[...keys,'gender'].some(key => form.elements[key].value !== (person[key] ?? ''));
		return !dirty || confirm('В профиле есть несохранённые изменения. Выйти без сохранения?');
	};

	window.renderPortalProfile = async current => {
		if (person) { renderAccess(); return; }
		const token = ++generation;
		retry.hidden = true;
		status.removeAttribute('data-error');
		status.textContent = 'Загружаем профиль…';
		try {
			const result = check(await db.rpc('my_portal_profile'));
			if (!current() || token !== generation) return;
			if (!result) throw Error('Профиль недоступен.');
			person = result;
			view();
			status.textContent = '';
		} catch {
			if (current() && token === generation) {
				status.setAttribute('data-error','');
				status.textContent = 'Не удалось загрузить профиль. Проверьте соединение и повторите попытку.';
				retry.hidden = false;
			}
		}
	};
	retry.onclick = () => window.renderPortalProfile(() => portalRoute() === 'home/profile');

	edit.onclick = () => {
		status.textContent = '';
		for (const key of keys) form.elements[key].value = person[key] ?? '';
		form.elements.gender.value = genders[person.gender] ? person.gender : '';
		edit.hidden = $('#profileRead').hidden = true;
		form.hidden = false;
		$('#profileChoose').focus({ preventScroll: true });
	};
	$('#profileCancel').onclick = () => {
		view();
		status.textContent = '';
		edit.focus();
	};

	async function thumbnail(input) {
		if (!['image/jpeg','image/png','image/webp'].includes(input.type)) throw Error('Выберите файл JPG, PNG или WebP.');
		if (input.size > 10 * 1024 * 1024) throw Error('Выберите фото размером до 10 МБ.');
		const url = URL.createObjectURL(input);
		try {
			const image = new Image();
			image.src = url;
			await image.decode();
			const width = image.naturalWidth, height = image.naturalHeight;
			const size = Math.min(width,height);
			const canvas = document.createElement('canvas');
			canvas.width = canvas.height = Math.min(384,size);
			const ctx = canvas.getContext('2d');
			ctx.fillStyle = '#fff';
			ctx.fillRect(0,0,canvas.width,canvas.height);
			ctx.drawImage(image,(width-size)/2,(height-size)/2,size,size,0,0,canvas.width,canvas.height);
			const data = canvas.toDataURL('image/jpeg',0.86).split(',')[1];
			if (!data || data.length > 218456) throw Error();
			return data;
		} catch {
			throw Error('Не удалось обработать фото. Выберите другое изображение.');
		} finally {
			URL.revokeObjectURL(url);
		}
	}

	$('#profileChoose').onclick = () => file.click();
	file.onchange = async () => {
		const input = file.files[0];
		if (!input) return;
		file.value = '';
		const token = ++selection;
		reading = save.disabled = true;
		photoStatus.removeAttribute('data-error');
		photoStatus.textContent = 'Подготавливаем фото…';
		try {
			const value = await thumbnail(input);
			if (token !== selection) return;
			photo = value;
			renderPhoto();
			photoStatus.textContent = 'Предпросмотр. Нажмите «Сохранить», чтобы применить фото.';
		} catch (reason) {
			if (token === selection) {
				photoStatus.setAttribute('data-error','');
				photoStatus.textContent = reason.message;
			}
		} finally {
			if (token === selection) reading = save.disabled = false;
		}
	};
	$('#profileRemove').onclick = () => {
		selection++;
		reading = save.disabled = false;
		photo = null;
		renderPhoto();
		photoStatus.removeAttribute('data-error');
		photoStatus.textContent = person.photo ? 'Фото будет удалено после сохранения.' : 'Выбранное фото убрано.';
		$('#profileChoose').focus({ preventScroll: true });
	};

	form.onsubmit = async event => {
		event.preventDefault();
		if (saving || reading || form.hidden || !person) return;
		const token = generation;
		const fields = Object.fromEntries(keys.map(key => [key,form.elements[key].value.trim()]));
		const params = {fields, requested_gender: form.elements.gender.value || null};
		const changed = photo !== (person.photo || null);
		if (changed) params.photo = photo;
		error.textContent = '';
		saving = editor.disabled = true;
		status.textContent = 'Сохраняем…';
		try {
			// The server rebuilds the display name only from a complete pair.
			const nameChanged = ['surname','given_name','patronymic'].some(key =>
				fields[key] !== (person[key] || '').trim());
			if (nameChanged && (!fields.surname || !fields.given_name))
				throw Error('Укажите имя и фамилию вместе, чтобы изменить ФИО.');
			fields.phone = formattedPortalPhone(fields.phone);
			const result = check(await db.rpc(changed ? 'save_my_portal_profile_with_photo' : 'save_my_portal_profile', params));
			if (token !== generation) return;
			if (!result || (result.photo || null) !== photo) throw Error('Профиль не подтверждён.');
			person = result;
			if (person.name) {
				$('#account').textContent = $('#account').title = person.name;
				if (me) me.name = person.name;
			}
			view();
			status.textContent = 'Профиль сохранён.';
			edit.focus();
			window.scrollTo(0,0);
		} catch (reason) {
			if (token !== generation) return;
			status.textContent = '';
			const message = /^(Проверьте данные|Укажите имя|Введите (телефон|номер)|ФИО должно)/.test(reason.message || '')
				? reason.message : 'Проверьте соединение и повторите попытку.';
			error.textContent = 'Не удалось сохранить профиль. ' + message;
			editor.disabled = false;
			error.focus();
		} finally {
			if (token === generation) saving = editor.disabled = false;
		}
	};
})();

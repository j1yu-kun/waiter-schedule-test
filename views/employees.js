function field(label, input) {
	const wrapper = document.createElement('label');
	wrapper.append(label, input);
	return wrapper;
}

function detailForm(person, reload) {
	const form = document.createElement('form');
	const inputs = {};
	for (const [key, label, max] of [
		['name', 'ФИО', 120], ['surname', 'Фамилия', 60], ['given_name', 'Имя', 60],
		['patronymic', 'Отчество', 60], ['phone', 'Телефон', 30],
	]) {
		const input = document.createElement('input');
		input.value = person[key] ?? '';
		input.required = key === 'name';
		input.maxLength = max;
		if (key === 'phone') input.type = 'tel';
		inputs[key] = input;
		form.append(field(label, input));
	}
	const gender = document.createElement('select');
	gender.add(new Option('Не указан', ''));
	gender.add(new Option('М', 'м'));
	gender.add(new Option('Ж', 'ж'));
	if (person.gender && !['м', 'ж'].includes(person.gender)) gender.add(new Option(person.gender, person.gender));
	gender.value = person.gender ?? '';
	const save = document.createElement('button');
	save.textContent = 'Сохранить';
	form.append(field('Пол', gender), save);
	form.onsubmit = run(async event => {
		event.preventDefault();
		save.disabled = true;
		try {
			const { name, ...details } = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
			check(await db.rpc('update_employee_details', {
				uid: person.id, display_name: name, requested_gender: gender.value || null, fields: details,
			}));
			await reload();
			notice('Данные сотрудника сохранены.');
		} finally {
			save.disabled = false;
		}
	});
	return form;
}

function employeeCard(person, reload) {
	const card = document.createElement('details');
	const summary = document.createElement('summary');
	summary.textContent = person.name;
	const info = document.createElement('p');
	info.textContent = [
		person.gender?.toUpperCase() || 'Пол не указан', person.phone || 'Телефон не указан', person.email,
		person.role === 'branch_admin' ? 'Администратор' : 'Сотрудник', person.active ? 'Доступ открыт' : 'Доступ отозван',
	].filter(Boolean).join(' · ');
	card.append(summary, info);
	card.addEventListener('toggle', () => {
		if (card.open && !card.querySelector('form')) card.append(detailForm(person, reload));
	});
	return card;
}

let searchRequest = 0;
async function searchEmployees(event) {
	event?.preventDefault();
	const request = ++searchRequest;
	const epoch = sessionEpoch;
	const rows = check(await db.rpc('employee_contact_directory', { phrase: $('#employeePhrase').value }));
	if (request !== searchRequest || epoch !== sessionEpoch || !visibleAdminView('employees')) return;
	const container = $('#employeeDirectory');
	container.replaceChildren(...rows.map(person => employeeCard(person, searchEmployees)));
	if (!rows.length) container.textContent = 'Сотрудники не найдены.';
}

window.loadOwnContact = async function loadOwnContact() {
	const epoch = sessionEpoch;
	const rows = check(await db.rpc('employee_contact_directory', { phrase: '' }));
	if (epoch !== sessionEpoch) return;
	const person = rows.find(row => row.id === tenantUser);
	$('#ownContactDetails').replaceChildren(...(person ? [employeeCard(person, loadOwnContact)] : []));
};

$('#employeeSearch').onsubmit = run(searchEmployees);
document.addEventListener('portal:view-employees', run(async () => {
	const slug = activeOrganization()?.slug;
	const button = $('#branchRegistrationLink');
	button.hidden = !slug;
	button.onclick = run(() => copyRegistrationLink(slug));
	await searchEmployees();
}));

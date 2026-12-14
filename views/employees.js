(() => {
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

$('#employeeSearch').onsubmit = run(searchEmployees);

const delegation = $('#scheduleDelegation');
const delegateStatus = $('#scheduleDelegateStatus');
let delegationRequest = 0;
async function renderScheduleDelegation() {
	const visit = ++delegationRequest;
	const epoch = sessionEpoch;
	delegation.hidden = !portalModule('schedule');
	if (delegation.hidden || !delegation.open) return;
	const list = $('#scheduleDelegateList');
	const selector = $('#scheduleDelegateEmployee');
	const submit = $('#scheduleDelegateForm button');
	submit.disabled = true;
	list.replaceChildren();
	delegateStatus.textContent = 'Загружаем полномочия…';
	try {
		const delegates = await scheduleLifecycle.request('schedule_delegates') ?? [];
		if (epoch !== sessionEpoch || visit !== delegationRequest || !visibleAdminView('employees')) return;
		const eligible = profiles.filter(person => person.role === 'staff' && person.departmentId);
		const departmentName = id => branchDepartments.find(item => item.id === id)?.name ?? '';
		selector.replaceChildren(new Option('Выберите сотрудника', ''), ...eligible.filter(person =>
			!delegates.some(delegate => delegate.user_id === person.id && delegate.department_id === person.departmentId))
			.map(person => new Option(person.name + ' · ' + departmentName(person.departmentId), person.id)));
		list.replaceChildren(...delegates.map(delegate => {
			const li = document.createElement('li');
			const name = eligible.find(person => person.id === delegate.user_id)?.name ?? 'Сотрудник';
			const revoke = document.createElement('button');
			revoke.type = 'button';
			revoke.className = 'secondary';
			revoke.textContent = 'Отозвать право';
			revoke.setAttribute('aria-label', 'Отозвать право · ' + name);
			revoke.onclick = run(async () => {
				revoke.disabled = true;
				try {
					await saveScheduleDelegate(delegate.user_id, delegate.department_id, false);
				} finally { revoke.disabled = false; }
			});
			li.append(name + ' · ' + departmentName(delegate.department_id) + ' ', revoke);
			return li;
		}));
		delegateStatus.textContent = delegates.length ? '' : 'Право составления графиков пока никому не делегировано.';
		submit.disabled = selector.options.length < 2;
	} catch (error) {
		if (epoch === sessionEpoch && visit === delegationRequest) delegateStatus.textContent = 'Не удалось загрузить полномочия. Откройте раздел ещё раз.';
	}
}
async function saveScheduleDelegate(id, department, enabled) {
	await scheduleLifecycle.request('set_schedule_delegate', { p_user: id, p_department: department, p_enabled: enabled });
	await renderScheduleDelegation();
	notice(enabled ? 'Право составления графиков предоставлено.' : 'Право составления графиков отозвано.');
}
delegation.addEventListener('toggle', () => void renderScheduleDelegation());
$('#scheduleDelegateForm').onsubmit = run(async event => {
	event.preventDefault();
	const person = profiles.find(item => item.id === $('#scheduleDelegateEmployee').value);
	if (!person?.departmentId) return;
	const button = $('#scheduleDelegateForm button');
	button.disabled = true;
	try { await saveScheduleDelegate(person.id, person.departmentId, true); }
	finally { button.disabled = $('#scheduleDelegateEmployee').options.length < 2; }
});
document.addEventListener('portal:view-employees', run(async () => {
	const slug = activeOrganization()?.slug;
	const button = $('#branchRegistrationLink');
	button.hidden = !slug;
	button.onclick = run(() => copyRegistrationLink(slug));
	await Promise.all([searchEmployees(), renderScheduleDelegation()]);
}));
})();

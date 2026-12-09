'use strict';

const branchScheduling = (() => {
	const legacy = [
		{ id: 'у', label: 'У', name: 'Утро', start: '', end: '', color: '#fff0c1', active: true, intervals: ['morning'], wish: 'morning' },
		{ id: 'в', label: 'В', name: 'Вечер', start: '', end: '', color: '#dceafb', active: true, intervals: ['evening'], wish: 'evening' },
		{ id: 'д', label: 'Д', name: 'Дневная смена', start: '11:00', end: '21:00', color: '#ffe1ca', active: true, intervals: ['morning', 'evening'], wish: 'day', maxPerDay: 1 },
		{ id: 'у/в', label: 'У/В', name: 'Открытие–закрытие', start: '', end: '', color: '#d9ecda', active: true, intervals: ['morning', 'evening'], wish: 'both' },
	];
	const defaults = { maxDays: 5, maxConsecutive: 60, daysOff: 0, wishes: 'required', balance: true, overlap: true, transitions: [] };
	const legacyIntervals = [
		{ id: 'morning', name: 'Утро', minimum: 4, target: 4 },
		{ id: 'evening', name: 'Вечер', minimum: 4, target: 4 },
	];
	const shiftLabel = (shift) => shift.start && shift.end
		? shift.name + ' · ' + shift.start + '–' + shift.end + (shift.end < shift.start ? ' (+1 день)' : '')
		: shift.name;
	function colorStyle(color) {
		if (!/^#[a-f0-9]{6}$/i.test(color ?? '')) return '';
		const [r, g, b] = color.slice(1).match(/.{2}/g).map(value => parseInt(value, 16));
		const text = (r * 299 + g * 587 + b * 114) / 1000 > 145 ? '#101714' : '#fff';
		return 'background-color:' + color + ';color:' + text;
	}
	const configuration = (b4) => ({
		shifts: b4 ? structuredClone(legacy) : [],
		intervals: b4 ? structuredClone(legacyIntervals) : [],
		rules: structuredClone(defaults), spaces: [], zones: [], schemes: [],
	});

	function requirements(operations, day, staffingForDay) {
		return operations.intervals.map(interval => {
			const baseline = staffingForDay?.(day);
			if (baseline?.u != null && interval.id === 'morning') {
				return { ...interval, minimum: baseline.minU, target: baseline.u };
			}
			if (baseline?.v != null && interval.id === 'evening') {
				return { ...interval, minimum: baseline.minV, target: baseline.v };
			}
			const exception = interval.exceptions?.find(item => item.day === day);
			if (exception) return { ...interval, minimum: exception.minimum, target: exception.target };
			const weekday = (new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7;
			if (interval.week) {
				const [minimum, target] = interval.week[weekday];
				return { ...interval, minimum, target };
			}
			return interval;
		});
	}

	function counts(rows, day, operations) {
		const shifts = new Map(operations.shifts.map(shift => [shift.id, shift]));
		const members = new Map(operations.intervals.map(interval => [interval.id, new Set()]));
		for (const row of rows) {
			if (row.day !== day) continue;
			for (const interval of shifts.get(row.shift)?.intervals ?? []) members.get(interval)?.add(row.user_id);
		}
		return Object.fromEntries([...members].map(([interval, people]) => [interval, people.size]));
	}

	function assignmentIssue(candidate, rows, input) {
		const { operations, preference, addDay, monday, dates } = input;
		const { rules } = operations;
		const wish = preference(candidate.user_id, candidate.day);
		if (wish === 'off') return 'Сотрудник недоступен';
		if (rules.wishes === 'required' && (!wish || (wish !== candidate.shift.id && wish !== candidate.shift.wish))) {
			return 'Смена не соответствует обязательному пожеланию';
		}
		const personal = rows.filter(row => row.user_id === candidate.user_id);
		const index = new Map(personal.map(row => [row.day, row.shift]));
		if (index.has(candidate.day)) return 'На эту дату уже есть смена';
		if (candidate.shift.maxPerDay &&
			rows.filter(row => row.day === candidate.day && row.shift === candidate.shift.id).length >= candidate.shift.maxPerDay) {
			return 'Достигнут дневной лимит для этого типа смены';
		}
		const weekStart = monday(candidate.day);
		if (personal.filter(row => monday(row.day) === weekStart).length >= rules.maxDays) return 'Достигнут недельный лимит';
		if (rules.daysOff && personal.filter(row => dates.includes(row.day)).length >= dates.length - rules.daysOff) {
			return 'Останется слишком мало выходных за период';
		}
		let streak = 1;
		for (const direction of [-1, 1]) {
			for (let offset = direction; index.has(addDay(candidate.day, offset)); offset += direction) streak++;
		}
		if (streak > rules.maxConsecutive) return 'Слишком много рабочих дней подряд';
		if (hasTransition(candidate, index, input, 'required')) return 'Обязательное ограничение последовательности смен';
		const prior = operations.shifts.find(shift => shift.id === index.get(addDay(candidate.day, -1)));
		const next = operations.shifts.find(shift => shift.id === index.get(addDay(candidate.day, 1)));
		const overlaps = (left, right) => left?.start && left.end && right?.start &&
			left.end < left.start && right.start < left.end;
		if (overlaps(prior, candidate.shift) || overlaps(candidate.shift, next)) return 'Пересечение с ночной сменой';
		return '';
	}

	function hasTransition(candidate, index, { operations, addDay }, mode) {
		const before = index.get(addDay(candidate.day, -1));
		const after = index.get(addDay(candidate.day, 1));
		return operations.rules.transitions.some(rule => rule.mode === mode &&
			((rule.from === before && rule.to === candidate.shift.id) ||
				(rule.from === candidate.shift.id && rule.to === after)));
	}

	function generate(input) {
		const { operations, dates, staff, boundary, staffingForDay, preference } = input;
		const rows = [];
		const shifts = operations.shifts.filter(shift => shift.active);
		const rank = (a, b) => b.minimum - a.minimum || b.target - a.target || a.excess - b.excess ||
			a.penalty - b.penalty || a.load - b.load;
		for (const day of dates) {
			const needs = requirements(operations, day, staffingForDay);
			const actual = counts(rows, day, operations);
			for (;;) {
				let best;
				const all = [...boundary, ...rows];
				for (const shift of shifts) {
					const covered = needs.filter(need => shift.intervals.includes(need.id));
					const minimum = covered.filter(need => actual[need.id] < need.minimum).length;
					const target = covered.filter(need => actual[need.id] < need.target).length;
					const excess = covered.length - target;
					if (!target || (excess && !operations.rules.overlap)) continue;
					for (const person of staff) {
						const candidate = { user_id: person.id, day, shift, minimum, target, excess };
						if (assignmentIssue(candidate, all, input)) continue;
						const personal = all.filter(row => row.user_id === person.id);
						const index = new Map(personal.map(row => [row.day, row.shift]));
						const wish = preference(person.id, day);
						candidate.penalty = Number(hasTransition(candidate, index, input, 'preferred')) +
							Number(operations.rules.wishes === 'preferred' && wish !== shift.id && wish !== shift.wish);
						candidate.load = operations.rules.balance ? personal.length : 0;
						if (!best || rank(candidate, best) < 0) best = candidate;
					}
				}
				if (!best) break;
				rows.push({ user_id: best.user_id, day, shift: best.shift.id });
				for (const interval of best.shift.intervals) actual[interval]++;
			}
		}
		return rows;
	}

	function plan(input) {
		const { staff, dates, operations, staffingForDay } = input;
		let best = [], bestMinimum = Infinity, bestTarget = Infinity, bestExcess = Infinity;
		for (let offset = 0; offset < Math.max(1, Math.min(staff.length, 8)); offset++) {
			const rows = generate({ ...input, staff: [...staff.slice(offset), ...staff.slice(0, offset)] });
			let minimum = 0, target = 0, excess = 0;
			for (const date of dates) {
				const actual = counts(rows, date, operations);
				for (const need of requirements(operations, date, staffingForDay)) {
					minimum += Math.max(0, need.minimum - actual[need.id]);
					target += Math.max(0, need.target - actual[need.id]);
					excess += Math.max(0, actual[need.id] - need.target);
				}
			}
			if ((minimum - bestMinimum || target - bestTarget || excess - bestExcess) < 0) {
				best = rows;
				bestMinimum = minimum;
				bestTarget = target;
				bestExcess = excess;
			}
		}
		return best;
	}

	return { legacy, configuration, shiftLabel, colorStyle, requirements, counts, assignmentIssue, plan };
})();

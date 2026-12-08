'use strict';
const assert = require('node:assert/strict');
const s = require('../project-execution-schedule.cjs');

const DAY = 86400000;
const task = (id, duration, after = [], extra = {}) => ({
  id, name: 'نشاط ' + id, phase: 'مرحلة', kind: duration === 0 ? 'milestone' : 'task', duration, owner: null, after, ...extra,
});
const byId = (schedule, id) => schedule.find(item => item.id === id);

// Independent reference: walk the calendar one day at a time.
function referenceDate(startDate, index) {
  let time = Date.parse(startDate + 'T00:00:00Z');
  const working = at => new Date(at).getUTCDay() <= 4;
  while (!working(time)) time += DAY;
  for (let left = index; left > 0; left--) {
    time += DAY;
    while (!working(time)) time += DAY;
  }
  return new Date(time).toISOString().slice(0, 10);
}

// 1. O(1) formula equals the day-by-day reference for every start weekday and 120 working-day indices.
for (let offset = 0; offset < 14; offset++) {
  const start = new Date(Date.UTC(2026, 11, 6) + offset * DAY).toISOString().slice(0, 10); // 2026-12-06 is a Sunday
  for (let index = 0; index < 120; index++) {
    assert.equal(s.workdayDate(start, index), referenceDate(start, index), start + ' #' + index);
  }
}
// Friday and Saturday starts begin on Sunday. Never a Friday or Saturday result.
assert.equal(s.workdayDate('2026-12-11', 0), '2026-12-13');
assert.equal(s.workdayDate('2026-12-12', 0), '2026-12-13');
for (let index = 0; index < 400; index++) assert.ok(new Date(s.workdayDate('2026-12-12', index)).getUTCDay() <= 4);

// 2. Start date validation: real dates only.
for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-12-7', '26-12-07', '1999-12-31', '2101-01-01', '', null, 20261207, '2026-12-07T00:00:00Z']) {
  assert.equal(s.parseStartDate(bad), null, String(bad));
  assert.equal(s.workdayDate(bad, 0), null);
}
assert.notEqual(s.parseStartDate('2028-02-29'), null);
assert.equal(s.parseStartDate('2027-02-29'), null);

// 3. Thursday to Sunday crossing. Start Monday 2026-12-07 (working week Sun-Thu).
const plan = [task('A', 3), task('B', 2, ['A']), task('M', 0, ['B']), task('C', 2, ['M'])];
let result = s.computeSchedule(plan, '2026-12-07');
assert.deepEqual(byId(result, 'A'), { id: 'A', start: 0, end: 3, startDate: '2026-12-07', endDate: '2026-12-09' });
assert.deepEqual(byId(result, 'B'), { id: 'B', start: 3, end: 5, startDate: '2026-12-10', endDate: '2026-12-13' }, 'Thursday -> Sunday');
assert.deepEqual(byId(result, 'M'), { id: 'M', start: 5, end: 5, startDate: '2026-12-13', endDate: '2026-12-13' });
assert.deepEqual(byId(result, 'C'), { id: 'C', start: 5, end: 7, startDate: '2026-12-14', endDate: '2026-12-15' });
assert.equal(new Date('2026-12-10').getUTCDay(), 4);
assert.equal(new Date('2026-12-13').getUTCDay(), 0);

// 4. A milestone with no predecessor sits on day 0. A milestone after nothing but a zero-end sits on day 0 too.
result = s.computeSchedule([task('M0', 0), task('X', 1, ['M0'])], '2026-12-07');
assert.deepEqual(byId(result, 'M0'), { id: 'M0', start: 0, end: 0, startDate: '2026-12-07', endDate: '2026-12-07' });
assert.equal(byId(result, 'X').startDate, '2026-12-07');

// 5. Slip of a prior activity moves the milestone and what follows (hand-computed in the design note).
const slip4 = s.computeSchedule([task('A', 4), ...plan.slice(1)], '2026-12-07');
assert.equal(byId(slip4, 'B').startDate, '2026-12-13');
assert.equal(byId(slip4, 'B').endDate, '2026-12-14');
assert.equal(byId(slip4, 'M').startDate, '2026-12-14', 'milestone +1 working day');
const slip5 = s.computeSchedule([task('A', 5), ...plan.slice(1)], '2026-12-07');
assert.equal(byId(slip5, 'M').startDate, '2026-12-15');
assert.equal(byId(slip5, 'C').startDate, '2026-12-16');
assert.equal(byId(slip5, 'C').endDate, '2026-12-17');
// The baseline schedule is a function of its own stored tasks and date only. A later slip cannot reach it.
const frozen = JSON.stringify(s.computeSchedule(plan, '2026-12-07'));
s.computeSchedule([task('A', 9), ...plan.slice(1)], '2026-12-07');
assert.equal(JSON.stringify(s.computeSchedule(plan, '2026-12-07')), frozen);

// 6. Circular and broken graphs: no schedule.
assert.equal(s.computeSchedule([task('A', 1, ['B']), task('B', 1, ['A'])], '2026-12-07'), null);
assert.equal(s.computeSchedule([task('A', 1, ['A'])], '2026-12-07'), null);
assert.equal(s.computeSchedule([task('A', 1, ['Z'])], '2026-12-07'), null);
assert.equal(s.computeSchedule([task('A', 1), task('A', 2)], '2026-12-07'), null);
assert.equal(s.computeSchedule([], '2026-12-07'), null);
assert.equal(s.validateGraph([task('A', 1, ['C']), task('B', 1, ['A']), task('C', 1, ['B'])]), false);
assert.equal(s.validateGraph(Array.from({ length: 51 }, (_, i) => task('T' + i, 1))), false);

// 7. Task shape rules.
const good = { id: 'A', name: ' اسم ', phase: 'تصميم', kind: 'task', duration: 2, owner: ' Owner@Example.com ', after: ['B', 'B', 'A1'] };
assert.deepEqual(s.normalizeTask(good), { id: 'A', name: 'اسم', phase: 'تصميم', kind: 'task', duration: 2, owner: 'owner@example.com', after: ['A1', 'B'] });
const bad = patch => s.normalizeTask({ ...good, ...patch });
for (const patch of [
  { kind: 'other' }, { kind: undefined }, { duration: 0 }, { duration: -1 }, { duration: 1.5 }, { duration: 3651 }, { duration: '2' },
  { kind: 'milestone' }, { name: '' }, { name: '   ' }, { name: 'x'.repeat(81) }, { phase: '' }, { phase: 'y'.repeat(61) },
  { name: 'a\u0000b' }, { name: 'a‮b' }, { phase: 'a⁦b' }, { name: 5 },
  { owner: 'a/b@example.com' }, { owner: 'a@exa/mple.com' }, { owner: '__a@example.__' }, { owner: '../x@example.com' },
  { owner: 'not-an-email' }, { owner: 'a b@example.com' }, { owner: 7 }, { owner: undefined },
  { id: '__ proto' }, { id: '' }, { id: 'a/b' }, { after: 'A' }, { after: ['bad id'] }, { after: Array.from({ length: 13 }, (_, i) => 'D' + i) },
]) assert.equal(bad(patch), null, JSON.stringify(patch));
assert.equal(s.normalizeTask({ id: 'M', name: 'm', phase: 'p', kind: 'milestone', duration: 0, owner: null, after: [] }).duration, 0);
assert.equal(s.normalizeTask({ id: 'M', name: 'm', phase: 'p', kind: 'milestone', duration: 1, owner: null, after: [] }), null);
assert.equal(s.normalizeTask({ id: 'A', name: 'a', phase: 'p', kind: 'task', duration: 1, after: [] }), null, 'owner key is required');
assert.equal(s.normalizeTask(null), null);
assert.equal(s.normalizeTask('A'), null);
assert.equal(s.normalizeTask({ ...good, extra: 'dropped' }).extra, undefined);
assert.equal(s.normalizeTask({ ...good, name: 'x'.repeat(80) }).name.length, 80);

// 8. Legacy reading: version 1 tasks are shown, never mutated.
const legacy = { id: 'P1', duration: 3, after: [] };
const before = JSON.stringify(legacy);
assert.deepEqual(s.readTask(legacy), { id: 'P1', name: 'P1', phase: '', kind: 'task', duration: 3, owner: null, after: [], legacy: true });
assert.equal(s.readTask({ id: 'Z', duration: 0, after: [] }).kind, 'milestone');
assert.equal(JSON.stringify(legacy), before);
const current = task('A', 1);
assert.equal(s.readTask(current), current);
assert.equal(s.normalizeTask(legacy), null, 'a version 1 task is not a valid version 2 task');

// 9. Unscheduled (legacy) mode reproduces the original client algorithm, with null dates.
function originalSchedule(tasks) {
  const map = new Map(tasks.map(item => [item.id, item]));
  const out = new Map();
  const visit = id => {
    if (out.has(id)) return out.get(id);
    const item = map.get(id);
    const start = Math.max(0, ...item.after.map(parent => visit(parent).end));
    const span = { start, end: start + item.duration };
    out.set(id, span);
    return span;
  };
  for (const id of map.keys()) visit(id);
  return out;
}
let seed = 20261207;
const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
for (let round = 0; round < 300; round++) {
  const count = 1 + Math.floor(random() * 30);
  const tasks = [];
  for (let i = 0; i < count; i++) {
    const after = [];
    for (let j = 0; j < i; j++) if (random() < 0.15 && after.length < 12) after.push('T' + j);
    tasks.push(task('T' + i, Math.floor(random() * 6), after));
  }
  const expected = originalSchedule(tasks);
  const actual = s.computeSchedule(tasks, null);
  for (const span of actual) {
    assert.deepEqual([span.start, span.end], [expected.get(span.id).start, expected.get(span.id).end]);
    assert.equal(span.startDate, null);
    assert.equal(span.endDate, null);
  }
  // Dated mode: same indices; no date falls on Friday or Saturday; end date never precedes start date.
  const dated = s.computeSchedule(tasks, '2026-12-11');
  for (const [i, span] of dated.entries()) {
    assert.deepEqual([span.start, span.end], [actual[i].start, actual[i].end]);
    assert.ok(new Date(span.startDate).getUTCDay() <= 4 && new Date(span.endDate).getUTCDay() <= 4);
    assert.ok(span.endDate >= span.startDate);
  }
}

// 10. ownersOf.
assert.deepEqual(s.ownersOf([task('A', 1, [], { owner: 'b@x.com' }), task('B', 1, [], { owner: 'a@x.com' }), task('C', 1, [], { owner: 'b@x.com' }), task('D', 1)]), ['a@x.com', 'b@x.com']);

console.log('PASS: project execution schedule (calendar, milestones, slip, cycles, shape rules, legacy reading, seed ' + 20261207 + ')');

// ---- Package 2: working-day rank, variance, Riyadh clock ----
{
  const diff = (a, b) => s.workdayDiff(a, b);
  assert.equal(diff('2026-12-09', '2026-12-10'), 1);
  assert.equal(diff('2026-12-10', '2026-12-13'), 1, 'Thursday -> Sunday is one working day, not three');
  assert.equal(diff('2026-12-10', '2026-12-20'), 6);
  assert.equal(diff('2026-12-15', '2026-12-14'), -1);
  assert.equal(diff('2026-12-13', '2026-12-10'), -1);
  assert.equal(diff('2026-12-07', '2026-12-07'), 0);
  assert.equal(diff('2026-12-11', '2026-12-13'), null, 'Friday has no rank');
  assert.equal(diff('2026-12-12', '2026-12-13'), null);
  assert.equal(s.isWorkday('2026-12-11'), false);
  assert.equal(s.isWorkday('2026-12-13'), true);
  // Rank agrees with the day-by-day reference and with workdayDate indices over 400 working days from every weekday.
  for (let offset = 0; offset < 7; offset++) {
    const start = new Date(Date.UTC(2026, 11, 6) + offset * DAY).toISOString().slice(0, 10);
    for (let i = 0; i < 400; i += 3) for (let j = 0; j < 400; j += 11) {
      assert.equal(diff(s.workdayDate(start, i), s.workdayDate(start, j)), j - i);
    }
  }
  // Riyadh is UTC+3 with no daylight saving.
  assert.equal(s.riyadhToday(new Date('2026-12-07T10:46:00Z')), '2026-12-07');
  assert.equal(s.riyadhToday(new Date('2026-12-07T20:59:59Z')), '2026-12-07');
  assert.equal(s.riyadhToday(new Date('2026-12-07T21:00:00Z')), '2026-12-08');

  const base = { version: 1, schemaVersion: 2, startDate: '2026-12-07', tasks: plan, schedule: s.computeSchedule(plan, '2026-12-07') };
  const done = (kind, actualStart, actualFinish) => ({ kind, status: 'completed', actualStart, actualFinish });
  const v = (baseline, taskId, actual) => s.varianceOf({ baseline, task: plan.find(item => item.id === taskId), actual });
  let r = v(base, 'A', done('task', '2026-12-07', '2026-12-10'));
  assert.deepEqual([r.start.value, r.finish.value, r.duration.value], [0, 1, 1]);
  r = v(base, 'B', done('task', '2026-12-10', '2026-12-14'));
  assert.deepEqual([r.start.value, r.finish.value, r.duration.value], [0, 1, 1]);
  r = v(base, 'C', done('task', '2026-12-14', '2026-12-14'));
  assert.deepEqual([r.start.value, r.finish.value, r.duration.value], [0, -1, -1]);
  r = v(base, 'M', done('milestone', null, '2026-12-14'));
  assert.deepEqual([r.start.value, r.start.reason, r.finish.value, r.duration.reason], [null, 'NOT_RECORDED', 1, 'NOT_RECORDED']);
  // In progress: start variance only.
  r = v(base, 'A', { kind: 'task', status: 'in_progress', actualStart: '2026-12-08', actualFinish: null });
  assert.deepEqual([r.start.value, r.finish.reason, r.duration.reason], [1, 'NOT_RECORDED', 'NOT_RECORDED']);
  // Nothing is guessed when the reference is missing, undated, or a different kind.
  const reasons = baseline => ['start', 'finish', 'duration'].map(k => v(baseline, 'A', done('task', '2026-12-07', '2026-12-09'))[k]);
  assert.deepEqual(reasons(null), Array(3).fill({ value: null, reason: 'NO_BASELINE' }));
  assert.deepEqual(reasons({ version: 1, schemaVersion: 1, startDate: null, tasks: plan, schedule: s.computeSchedule(plan, null) }), Array(3).fill({ value: null, reason: 'BASELINE_UNDATED' }));
  assert.deepEqual(reasons({ ...base, tasks: plan.filter(item => item.id !== 'A'), schedule: base.schedule.filter(item => item.id !== 'A') }), Array(3).fill({ value: null, reason: 'NOT_IN_BASELINE' }));
  assert.deepEqual(reasons(base).map(item => item.reason), [null, null, null]);
  assert.equal(v(base, 'A', done('milestone', null, '2026-12-09')).finish.reason, 'KIND_CHANGED');
  // Baseline numbered at or below the floor belongs to an earlier activity with the same id: no number, whatever the dates.
  const floored = floor => s.varianceOf({ baseline: base, task: plan.find(item => item.id === 'A'), actual: done('task', '2026-12-07', '2026-12-09'), baselineFloor: floor });
  assert.deepEqual(floored(1), { start: { value: null, reason: 'BASELINE_PREDATES_ACTIVITY' }, finish: { value: null, reason: 'BASELINE_PREDATES_ACTIVITY' }, duration: { value: null, reason: 'BASELINE_PREDATES_ACTIVITY' } });
  assert.equal(floored(2).finish.reason, 'BASELINE_PREDATES_ACTIVITY');
  assert.equal(floored(0).finish.reason, null);
  assert.equal(s.varianceOf({ baseline: { ...base, version: 2 }, task: plan.find(item => item.id === 'A'), actual: done('task', '2026-12-07', '2026-12-09'), baselineFloor: 1 }).finish.reason, null, 'a later baseline is a valid yardstick');
}
console.log('PASS: project execution schedule package 2 (rank, variance, reasons, Riyadh date)');

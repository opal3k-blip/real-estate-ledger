// Client model and rendering checks for the pilot editor. No browser, no network, no Firebase.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'features', 'project-execution-pilot.js');
const { draftFromData, payloadFromDraft, nextActivityId, timelineModel, renderTimeline, varianceLabel, actualRows, actualPayload, historyLine } = await import(pathToFileURL(file).href);

const T = (id, duration, after = [], extra = {}) => ({ id, name: 'نشاط ' + id, phase: 'مرحلة', kind: duration === 0 ? 'milestone' : 'task', duration, owner: null, after, ...extra });
const spans = (items, startDate) => items.map(item => ({ id: item.id, start: item.start, end: item.end, startDate, endDate: startDate }));

// Draft and payload.
const data = { revision: 2, schemaVersion: 2, startDate: '2026-12-07', working: [T('A', 3, [], { owner: 'o@example.com' }), T('M', 0, ['A'])], baselines: [], workingSchedule: [] };
const draft = draftFromData(data);
assert.equal(draft.startDate, '2026-12-07');
assert.equal(draft.tasks[0].owner, 'o@example.com');
assert.equal(draft.tasks[1].owner, '');
draft.tasks[1].duration = 4; // a milestone always goes out with duration 0
draft.tasks[0].owner = '   ';
const payload = payloadFromDraft(draft);
assert.equal(payload.tasks[1].duration, 0);
assert.equal(payload.tasks[0].owner, null);
assert.deepEqual(Object.keys(payload.tasks[0]).sort(), ['after', 'duration', 'id', 'kind', 'name', 'owner', 'phase']);
assert.notEqual(payload.tasks[0].after, data.working[0].after, 'draft copies are independent of the server data');
draft.tasks[0].after.push('X');
assert.deepEqual(data.working[0].after, []);

// Version 1 data opens with an empty date and fields the server will demand.
const legacyView = draftFromData({ working: [{ id: 'P1', name: 'P1', phase: '', kind: 'task', duration: 3, owner: null, after: [], legacy: true }], startDate: null });
assert.equal(legacyView.startDate, '');
assert.equal(legacyView.tasks[0].phase, '');

// New activity ids never collide.
assert.equal(nextActivityId([]), 'A1');
assert.equal(nextActivityId([T('A1', 1), T('A3', 1)]), 'A4');
assert.equal(nextActivityId([T('A2', 1)]), 'A3');
const many = Array.from({ length: 5 }, (_, i) => T('A' + (i + 1), 1));
assert.ok(!many.some(task => task.id === nextActivityId(many)));

// Timeline model: matched by id, removed activities stay visible against the baseline, legacy baselines are flagged.
const model = timelineModel({
  working: [T('A', 3), T('B', 2, ['A'])], workingSchedule: spans([{ id: 'A', start: 0, end: 3 }, { id: 'B', start: 3, end: 5 }], '2026-12-07'),
  baselines: [{ startDate: null, tasks: [T('A', 2), T('Z', 1)], schedule: spans([{ id: 'A', start: 0, end: 2 }, { id: 'Z', start: 2, end: 3 }], null) }],
});
assert.deepEqual(model.rows.map(row => row.id), ['A', 'B', 'Z']);
assert.equal(model.rows[0].approved.end, 2);
assert.equal(model.rows[1].approved, null);
assert.equal(model.rows[2].forecast, null);
assert.equal(model.legacyBaseline, true);

// Rendering: every string reaches the page through textContent; hostile names stay text.
const mk = tag => ({ tag, children: [], style: {}, attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v; }, append(...nodes) { this.children.push(...nodes); } });
globalThis.document = { createElement: mk };
const texts = node => [node.textContent, ...node.children.flatMap(texts)];
const hostile = '<img src=x onerror=alert(1)>';
const html = renderTimeline({
  working: [T('A', 3, [], { name: hostile }), T('M', 0, ['A'])],
  workingSchedule: [
    { id: 'A', start: 0, end: 3, startDate: '2026-12-07', endDate: '2026-12-09' },
    { id: 'M', start: 3, end: 3, startDate: '2026-12-09', endDate: '2026-12-09' },
  ],
  baselines: [],
});
const all = texts(html).join('\n');
assert.ok(all.includes(hostile), 'shown as text');
assert.ok(all.includes('2026-12-07 ← 2026-12-09'));
assert.ok(all.includes('◆'), 'milestone marker');
assert.ok(all.includes('التقويم: الأحد–الخميس'));
assert.ok(!JSON.stringify(html.children.map(child => child.tag)).includes('img'), 'no element was built from the name');
assert.ok(texts(renderTimeline({ working: [], workingSchedule: [], baselines: [] })).join('').includes('لا توجد أنشطة'));
assert.ok(texts(renderTimeline({ working: [T('A', 1)], workingSchedule: null, baselines: [] })).join('').includes('تعذّر رسم الجدول'));

// Package 2: actuals helpers. Every number and reason comes from the server; nothing is computed here.
assert.equal(varianceLabel({ value: 1, reason: null }), '1 يوم عمل تأخر');
assert.equal(varianceLabel({ value: -2, reason: null }), '2 يوم عمل تبكير');
assert.equal(varianceLabel({ value: 0, reason: null }), 'في الموعد');
assert.ok(varianceLabel({ value: null, reason: 'BASELINE_UNDATED' }).includes('خط الأساس قديم بلا تقويم'));
assert.ok(varianceLabel({ value: null, reason: 'BASELINE_PREDATES_ACTIVITY' }).includes('أُعيد استخدامه'));
assert.ok(!/\d/.test(varianceLabel({ value: null, reason: 'BASELINE_UNDATED' })), 'no number is shown without a dated baseline');
assert.equal(varianceLabel({ value: null, reason: 'NOT_RECORDED' }), '—');
assert.equal(varianceLabel(undefined), '—');
const withActuals = { working: [T('A', 3), T('M', 0, ['A'])], actuals: [{ activityId: 'A', version: 3, status: 'in_progress', actualStart: '2026-12-07', actualFinish: null }], variance: [{ activityId: 'A' }] };
const rows = actualRows(withActuals);
assert.deepEqual(rows.map(row => [row.task.id, row.actual?.version ?? null, !!row.variance]), [['A', 3, true], ['M', null, false]]);
assert.deepEqual(actualPayload(rows[0], { status: 'completed', actualStart: '2026-12-07', actualFinish: '2026-12-10' }),
  { activityId: 'A', expectedVersion: 3, status: 'completed', actualStart: '2026-12-07', actualFinish: '2026-12-10' });
assert.deepEqual(actualPayload(rows[1], { status: 'completed', actualStart: '2026-12-09', actualFinish: '2026-12-10' }),
  { activityId: 'M', expectedVersion: 0, status: 'completed', actualStart: null, actualFinish: '2026-12-10' }, 'a milestone never sends a start');
assert.deepEqual(actualPayload(rows[0], { status: 'in_progress', actualStart: '2026-12-07', actualFinish: '2026-12-10' }),
  { activityId: 'A', expectedVersion: 3, status: 'in_progress', actualStart: '2026-12-07', actualFinish: null }, 'an unfinished activity never sends a finish');
assert.deepEqual(actualPayload(rows[0], { status: 'not_started', actualStart: '2026-12-07', actualFinish: '' }),
  { activityId: 'A', expectedVersion: 3, status: 'not_started', actualStart: null, actualFinish: null });
assert.ok(historyLine({ type: 'record', version: 2, before: { status: 'completed', actualStart: '2026-12-07', actualFinish: '2026-12-10' }, after: { status: 'in_progress', actualStart: '2026-12-07', actualFinish: null }, principal: 'm@example.com', at: '2026-12-30T09:00:00.000Z' }).includes('الإصدار 2'));
assert.ok(historyLine({ type: 'retire', before: { status: 'completed', actualStart: null, actualFinish: '2026-12-10' }, after: null, principal: 'm@example.com', at: 'x' }).startsWith('حُذف النشاط'));

// Source guard: no HTML string building from data.
const source = readFileSync(file, 'utf8');
for (const forbidden of ['.innerHTML', '.outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(']) assert.ok(!source.includes(forbidden), forbidden);
console.log('PASS: project execution pilot client (draft, payload, timeline model, text-only rendering)');

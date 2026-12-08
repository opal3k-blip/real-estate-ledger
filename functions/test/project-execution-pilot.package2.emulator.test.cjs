'use strict';
// Package 2 (actual versus planned) against the Firestore emulator. Synthetic accounts only.
// Proves: the manager alone records; the plan and baselines are never written by recording; rejections and replays
// add nothing; a removed activity's actual never reappears under a reused id.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const makePilot = require('../project-execution-pilot.cjs');

async function run() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.match(host || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const admin = require(process.env.OPAL_PILOT_FIREBASE_ADMIN || 'firebase-admin');
  const { HttpsError } = require(process.env.OPAL_PILOT_HTTPS_MODULE || 'firebase-functions/v2/https');
  const projectId = 'demo-opal-project-pilot';
  const app = admin.initializeApp({ projectId }, 'opal-pkg2-' + randomUUID());
  const db = app.firestore();
  let clock = new Date('2026-12-30T09:00:00Z'); // Wednesday 2026-12-30, 12:00 in Riyadh
  try {
    const members = db.collection('team_members');
    const handler = makePilot({ db, HttpsError, emulatorHost: host, projectId, now: () => clock,
      requireEmail(request) {
        if (!request.auth?.token?.email || request.auth.token.email_verified !== true) throw new HttpsError('permission-denied', 'Verified email required.');
        return request.auth.token.email.toLowerCase();
      },
      membershipProblem(snapshot) {
        if (!snapshot.exists) return 'No membership.';
        const timestamp = snapshot.data().expiresAt;
        if (timestamp === null) return null;
        const expiry = timestamp?.toMillis?.();
        return Number.isFinite(expiry) && expiry > Date.now() ? null : 'Expired or invalid.';
      },
    });
    const START = '2026-12-07';
    const T = (id, duration, after = [], extra = {}) => ({ id, name: 'نشاط ' + id, phase: 'مرحلة', kind: duration === 0 ? 'milestone' : 'task', duration, owner: null, after, ...extra });
    const eligible = { ic: { decisions: [{ decisionId: 'D1', decision: 'approve', conditions: [] }] } };

    async function fixture({ pilot = {}, approved = true } = {}) {
      const id = 'pilot-' + randomUUID();
      const account = role => id + '-' + role + '@example.com';
      const [manager, approver, owner, stranger] = ['manager', 'approver', 'owner', 'stranger'].map(account);
      const parent = db.collection('projectExecutionPilots').doc(id);
      const batch = db.batch();
      batch.set(parent, { opportunityId: id, managerId: manager, approverId: approver, decisionId: 'D1', working: [], baselines: [], revision: 0, ...pilot });
      batch.set(db.collection('opportunities').doc(id), eligible);
      for (const email of [manager, approver, owner]) batch.set(members.doc(email), { expiresAt: null });
      await batch.commit();
      const call = (email, payload) => handler({ auth: { token: { email, email_verified: true } }, data: { projectId: id, ...payload } });
      let n = 0;
      const rid = () => 'r' + ++n;
      const raw = async () => (await parent.get()).data();
      const sub = async name => Object.fromEntries((await parent.collection(name).get()).docs.map(doc => [doc.id, doc.data()]));
      const events = async () => {   // every event of every activity: actuals/{id}/events/{key}
        const out = {};
        for (const doc of (await parent.collection('actuals').get()).docs) for (const event of (await doc.ref.collection('events').get()).docs) out[doc.id + '/' + event.id] = event.data();
        return out;
      };
      const snapshot = async () => ({ plan: await raw(), actuals: await sub('actuals'), events: Object.keys(await events()).sort(),
        receipts: Object.keys(await sub('operationReceipts')).sort(), audits: Object.keys(await sub('auditEvents')).sort() });
      const rejects = async (start, code, grpc) => {
        const before = await snapshot();
        await assert.rejects(start(), error => error.message === code && (!grpc || error.code === grpc), 'expected ' + code);
        assert.deepEqual(await snapshot(), before, code + ' must change nothing');
      };
      const save = (tasks, revision, startDate = START) => call(manager, { action: 'save', requestId: rid(), expectedRevision: revision, startDate, tasks });
      const approve = revision => call(approver, { action: 'approve', requestId: rid(), expectedRevision: revision });
      const record = (activityId, version, status, actualStart = null, actualFinish = null, who = manager, requestId = rid()) =>
        call(who, { action: 'recordActual', requestId, activityId, expectedVersion: version, status, actualStart, actualFinish });
      const read = who => call(who, { action: 'read' });
      const history = (activityId, who = manager) => call(who, { action: 'actualHistory', activityId });
      const plan = () => [T('A', 3, [], { owner }), T('B', 2, ['A'], { owner }), T('M', 0, ['B'], { owner }), T('C', 2, ['M'], { owner })];
      if (approved) { await save(plan(), 0); await approve(1); }
      return { id, parent, manager, approver, owner, stranger, call, raw, sub, events, snapshot, rejects, save, approve, record, read, history, plan, rid };
    }
    const variance = (view, id) => view.variance.find(item => item.activityId === id);

    // 1. Acceptance examples through the callable (baseline: A 12-07..12-09, B 12-10..12-13, M 12-13, C 12-14..12-15).
    {
      const p = await fixture();
      assert.equal((await p.record('A', 0, 'completed', '2026-12-07', '2026-12-10')).version, 1);
      assert.equal((await p.record('B', 0, 'completed', '2026-12-10', '2026-12-14')).version, 1);
      await p.record('M', 0, 'completed', null, '2026-12-14');
      await p.record('C', 0, 'completed', '2026-12-14', '2026-12-14');
      const view = await p.read(p.manager);
      const figures = id => ['start', 'finish', 'duration'].map(k => variance(view, id)[k].value);
      assert.deepEqual(figures('A'), [0, 1, 1]);
      assert.deepEqual(figures('B'), [0, 1, 1]);
      assert.deepEqual(figures('C'), [0, -1, -1]);
      assert.deepEqual([variance(view, 'M').start.reason, variance(view, 'M').finish.value], ['NOT_RECORDED', 1]);
      assert.equal(variance(view, 'A').baselineVersion, 1);
      assert.deepEqual(view.viewer, { role: 'manager', canRecordActual: true });
      assert.equal((await p.read(p.approver)).viewer.canRecordActual, false);
      assert.equal(view.actuals.length, 4);
      assert.equal(view.actuals.find(item => item.activityId === 'A').updatedBy, p.manager);
      assert.equal(view.actuals.find(item => item.activityId === 'A').updatedAt, clock.toISOString(), 'time comes from the server clock');
      // Reopening a completed activity is allowed and logged.
      await p.record('A', 1, 'in_progress', '2026-12-07');
      const reopened = (await p.read(p.manager)).actuals.find(item => item.activityId === 'A');
      assert.deepEqual([reopened.status, reopened.actualFinish, reopened.version], ['in_progress', null, 2]);
      assert.equal(variance(await p.read(p.manager), 'A').finish.reason, 'NOT_RECORDED');
      const log = (await p.history('A', p.approver)).events;
      assert.equal(log.length, 2);
      assert.deepEqual([log[0].version, log[0].before.status, log[0].after.status, log[0].principal], [2, 'completed', 'in_progress', p.manager]);
      assert.equal(log[1].before, null);
      assert.equal(log[0].at, clock.toISOString());
    }

    // 2. Roles: only the manager records; manager and approver read history; owners and strangers read nothing.
    {
      const p = await fixture();
      for (const who of [p.approver, p.owner, p.stranger]) {
        await p.rejects(() => p.record('A', 0, 'in_progress', '2026-12-07', null, who), 'NOT_AUTHORIZED', 'permission-denied');
      }
      await p.record('A', 0, 'in_progress', '2026-12-07');
      for (const who of [p.owner, p.stranger]) {
        await p.rejects(() => p.history('A', who), 'NOT_AUTHORIZED', 'permission-denied');
        await p.rejects(() => p.read(who), 'NOT_AUTHORIZED', 'permission-denied');
      }
      assert.equal((await p.history('A', p.manager)).events.length, 1);
      assert.equal((await p.history('A', p.approver)).events.length, 1);
      assert.equal((await p.history('B')).events.length, 0);
    }

    // 3. Rejections change nothing (plan, actuals, events, receipts, audits).
    {
      const p = await fixture();
      await p.record('A', 0, 'in_progress', '2026-12-07');
      const bad = (code, ...args) => p.rejects(() => p.record(...args), code, code.startsWith('ACTUAL_VERSION') || code === 'ACTIVITY_NOT_FOUND' ? undefined : undefined);
      await bad('ACTUAL_DATE_NOT_WORKDAY', 'B', 0, 'in_progress', '2026-12-11');
      await bad('ACTUAL_DATE_NOT_WORKDAY', 'B', 0, 'in_progress', '2026-12-12');
      await bad('ACTUAL_DATE_NOT_WORKDAY', 'B', 0, 'completed', '2026-12-10', '2026-12-18');
      await bad('ACTUAL_DATE_IN_FUTURE', 'B', 0, 'in_progress', '2026-12-31');
      await bad('ACTUAL_DATE_IN_FUTURE', 'B', 0, 'completed', '2026-12-29', '2027-01-03');
      for (const args of [
        ['B', 0, 'unknown'], ['B', 0, 'in_progress'], ['B', 0, 'in_progress', '2026-12-10', '2026-12-13'],
        ['B', 0, 'not_started', '2026-12-10'], ['B', 0, 'completed'], ['B', 0, 'completed', '2026-12-10'],
        ['B', 0, 'completed', '2026-12-13', '2026-12-10'], ['B', 0, 'in_progress', '2026-02-30'], ['B', 0, 'in_progress', '12/10/2026'],
        ['B', 0, 'in_progress', 20261210],
        ['M', 0, 'in_progress', '2026-12-13'], ['M', 0, 'completed', '2026-12-13', '2026-12-14'],
        ['B', 0, 'completed', null, '2026-12-14'],
      ]) await bad('INVALID_ACTUAL', ...args);
      await bad('ACTIVITY_NOT_FOUND', 'Z', 0, 'in_progress', '2026-12-10');
      await bad('ACTUAL_VERSION_CONFLICT', 'A', 0, 'in_progress', '2026-12-08');
      await bad('ACTUAL_VERSION_CONFLICT', 'A', 5, 'in_progress', '2026-12-08');
      await bad('ACTUAL_VERSION_CONFLICT', 'B', 1, 'in_progress', '2026-12-08');
      for (const [index, expectedVersion] of [-1, 1.5, '1', undefined].entries()) {
        await p.rejects(() => p.call(p.manager, { action: 'recordActual', requestId: 'v' + index, activityId: 'A', expectedVersion, status: 'in_progress', actualStart: '2026-12-07' }), 'INVALID_REVISION', 'invalid-argument');
      }
      await p.rejects(() => p.call(p.manager, { action: 'recordActual', expectedVersion: 0, activityId: 'A', status: 'in_progress', actualStart: '2026-12-07' }), 'INVALID_ID');
      await p.rejects(() => p.call(p.manager, { action: 'recordActual', requestId: 'x', expectedVersion: 0, activityId: 'a b', status: 'in_progress', actualStart: '2026-12-07' }), 'INVALID_ID');
      // Error codes reach the client as the right gRPC status.
      await assert.rejects(p.record('B', 0, 'in_progress', '2026-12-11'), error => error.code === 'invalid-argument');
      await assert.rejects(p.record('Z', 0, 'in_progress', '2026-12-10'), error => error.code === 'not-found');
      await assert.rejects(p.record('A', 0, 'in_progress', '2026-12-08'), error => error.code === 'aborted');
      // The version cap.
      await p.parent.collection('actuals').doc('B').set({ activityId: 'B', incarnation: 1, version: 200, kind: 'task', status: 'in_progress', actualStart: '2026-12-10', actualFinish: null, retired: false,
        createdBy: p.manager, createdAt: 'x', updatedBy: p.manager, updatedAt: 'x' });
      await p.rejects(() => p.record('B', 200, 'in_progress', '2026-12-10'), 'ACTUAL_VERSION_LIMIT', 'resource-exhausted');
    }

    // 4. Riyadh date and the day boundary (clock is injected).
    {
      const p = await fixture();
      clock = new Date('2026-12-07T20:59:00Z'); // 23:59 on Monday in Riyadh
      await p.rejects(() => p.record('A', 0, 'in_progress', '2026-12-08'), 'ACTUAL_DATE_IN_FUTURE', 'invalid-argument');
      assert.equal((await p.record('A', 0, 'in_progress', '2026-12-07')).version, 1);
      clock = new Date('2026-12-07T21:00:00Z'); // 00:00 Tuesday in Riyadh
      assert.equal((await p.record('A', 1, 'in_progress', '2026-12-08')).version, 2);
      clock = new Date('2026-12-30T09:00:00Z');
    }

    // 5. A repeated request adds nothing; a changed payload under the same id is a conflict.
    {
      const p = await fixture();
      const first = await p.record('A', 0, 'in_progress', '2026-12-07', null, p.manager, 'same');
      assert.equal(first.replayed, false);
      const before = await p.snapshot();
      const again = await p.record('A', 0, 'in_progress', '2026-12-07', null, p.manager, 'same');
      assert.deepEqual([again.replayed, again.version], [true, 1]);
      assert.deepEqual(await p.snapshot(), before, 'replay changes nothing');
      await p.rejects(() => p.record('A', 0, 'in_progress', '2026-12-08', null, p.manager, 'same'), 'REQUEST_ID_CONFLICT', 'already-exists');
      await p.rejects(() => p.record('B', 0, 'in_progress', '2026-12-07', null, p.manager, 'same'), 'REQUEST_ID_CONFLICT', 'already-exists');
      assert.equal(Object.keys(await p.events()).length, 1);
      // Two concurrent identical-version requests: one wins.
      const race = await Promise.allSettled(['c1', 'c2'].map(requestId => p.record('B', 0, 'in_progress', '2026-12-10', null, p.manager, requestId)));
      assert.equal(race.filter(item => item.status === 'fulfilled').length, 1);
      assert.match(race.find(item => item.status === 'rejected').reason.message, /ACTUAL_VERSION_CONFLICT/);
      assert.equal((await p.sub('actuals')).B.version, 1);
    }

    // 6. Recording never changes the plan document or its baselines; plan work never changes recorded actuals.
    {
      const p = await fixture();
      const planBefore = await p.raw();
      const auditsBefore = Object.keys(await p.sub('auditEvents'));
      const receiptsBefore = Object.keys(await p.sub('operationReceipts')).length;
      let version = 0;
      await p.record('A', version++, 'in_progress', '2026-12-07');
      await p.record('A', version++, 'completed', '2026-12-07', '2026-12-10');
      await p.record('A', version++, 'in_progress', '2026-12-07');
      await p.record('A', version++, 'completed', '2026-12-07', '2026-12-09');
      await p.record('A', version++, 'not_started');
      await p.record('B', 0, 'in_progress', '2026-12-10');
      await p.record('B', 1, 'completed', '2026-12-10', '2026-12-13');
      await p.record('M', 0, 'completed', null, '2026-12-13');
      await p.record('C', 0, 'in_progress', '2026-12-14');
      await p.record('C', 1, 'completed', '2026-12-14', '2026-12-15');
      assert.deepEqual(await p.raw(), planBefore, 'plan document (including revision) is byte-for-byte unchanged');
      assert.deepEqual(Object.keys(await p.sub('auditEvents')), auditsBefore);
      assert.equal(Object.keys(await p.sub('operationReceipts')).length, receiptsBefore + 10);
      // Now plan work: save a longer A (changes the plan), then approve a second baseline.
      const actualsBefore = await p.sub('actuals');
      const eventsBefore = await p.events();
      await p.save(p.plan().map(task => task.id === 'A' ? { ...task, duration: 5 } : task), 2);
      await p.approve(3);
      assert.deepEqual(await p.sub('actuals'), actualsBefore, 'saving and approving leave actuals untouched');
      assert.deepEqual(await p.events(), eventsBefore, 'and add no events');
      const after = await p.raw();
      assert.equal(after.baselines.length, 2);
      assert.deepEqual(after.baselines[0], planBefore.baselines[0], 'the first baseline is unchanged');
      // Variance now follows the latest baseline (version 2).
      const view = await p.read(p.manager);
      assert.equal(variance(view, 'B').baselineVersion, 2);
      assert.equal(variance(view, 'B').finish.value, -2, 'against the slipped baseline (B planned to finish 12-15), 12-13 is two working days early');
    }

    // 7. Old baselines without dates: the actual is shown, no variance number, a reason code.
    {
      const legacyTasks = [{ id: 'A', duration: 3, after: [] }, { id: 'B', duration: 2, after: ['A'] }];
      const legacyBaseline = { version: 1, decisionId: 'D1', approvedBy: 'x@example.com', approvedAt: '2026-01-01T00:00:00.000Z', tasks: legacyTasks };
      const p = await fixture({ approved: false, pilot: { baselines: [legacyBaseline], revision: 3 } });
      // A version 1 working plan cannot take actuals.
      await p.parent.update({ working: legacyTasks });
      await p.rejects(() => p.record('A', 0, 'in_progress', '2026-12-07'), 'PLAN_NOT_UPGRADED', 'failed-precondition');
      await p.save([T('A', 3, [], { owner: p.owner }), T('B', 2, ['A'], { owner: p.owner })], 3);
      const stored = (await p.raw()).baselines;
      await p.record('A', 0, 'completed', '2026-12-07', '2026-12-10');
      const view = await p.read(p.approver);
      assert.deepEqual(view.actuals.map(item => [item.activityId, item.status, item.actualFinish]), [['A', 'completed', '2026-12-10']]);
      assert.deepEqual(variance(view, 'A').start, { value: null, reason: 'BASELINE_UNDATED' });
      assert.deepEqual(variance(view, 'A').finish, { value: null, reason: 'BASELINE_UNDATED' });
      assert.deepEqual(variance(view, 'A').duration, { value: null, reason: 'BASELINE_UNDATED' });
      assert.deepEqual((await p.raw()).baselines, stored, 'the old baseline is untouched');
      // No baseline at all.
      const q = await fixture({ approved: false });
      await q.save(q.plan(), 0);
      await q.record('A', 0, 'in_progress', '2026-12-07');
      assert.equal(variance(await q.read(q.manager), 'A').start.reason, 'NO_BASELINE');
      // An activity added after approval, and an activity whose kind changed after recording.
      const r = await fixture();
      await r.save([...r.plan(), T('D', 1, ['C'], { owner: r.owner })], 2);
      await r.record('D', 0, 'completed', '2026-12-16', '2026-12-16');
      assert.equal(variance(await r.read(r.manager), 'D').finish.reason, 'NOT_IN_BASELINE');
      await r.record('C', 0, 'completed', '2026-12-14', '2026-12-15');
      await r.save(r.plan().map(task => task.id === 'C' ? { ...task, kind: 'milestone', duration: 0 } : task), 3);
      assert.equal(variance(await r.read(r.manager), 'C').finish.reason, 'KIND_CHANGED');
    }

    // 8. Removing an activity retires its actual; reusing the id starts empty and keeps the history apart.
    {
      const p = await fixture();
      await p.save([...p.plan(), T('D', 2, ['C'], { owner: p.owner }), T('E', 1, ['C'], { owner: p.owner })], 2);
      await p.record('D', 0, 'completed', '2026-12-16', '2026-12-17');
      await p.record('E', 0, 'in_progress', '2026-12-16');
      assert.equal((await p.read(p.manager)).actuals.length, 2);
      // Remove D (has an actual) and E stays. A removed activity without an actual changes no actual data.
      await p.save([...p.plan(), T('E', 1, ['C'], { owner: p.owner })], 3);
      let view = await p.read(p.manager);
      assert.deepEqual(view.actuals.map(item => item.activityId), ['E'], 'the removed activity disappears from the view');
      assert.equal(view.variance.some(item => item.activityId === 'D'), false);
      const retired = (await p.sub('actuals')).D;
      assert.deepEqual([retired.retired, retired.retiredAtRevision, retired.status, retired.version], [true, 4, 'completed', 1], 'kept for the record, marked retired');
      await p.rejects(() => p.record('D', 1, 'in_progress', '2026-12-16'), 'ACTIVITY_NOT_FOUND', 'not-found');
      // Reuse the id for a different activity: it must not inherit anything.
      await p.save([...p.plan(), T('E', 1, ['C'], { owner: p.owner }), T('D', 3, ['E'], { owner: p.owner, name: 'نشاط جديد' })], 4);
      view = await p.read(p.manager);
      assert.deepEqual(view.actuals.map(item => item.activityId), ['E'], 'the new D has no actual');
      assert.equal(view.variance.some(item => item.activityId === 'D'), false);
      // The old version number is not valid for the new activity; version 0 is.
      await p.rejects(() => p.record('D', 1, 'in_progress', '2026-12-17'), 'ACTUAL_VERSION_CONFLICT', 'aborted');
      const fresh = await p.record('D', 0, 'in_progress', '2026-12-17');
      assert.deepEqual([fresh.version, fresh.incarnation], [1, 2]);
      view = await p.read(p.manager);
      const reused = view.actuals.find(item => item.activityId === 'D');
      assert.deepEqual([reused.status, reused.actualStart, reused.actualFinish, reused.version, reused.createdBy], ['in_progress', '2026-12-17', null, 1, p.manager]);
      // The history keeps both lives apart and in order.
      const log = (await p.history('D', p.approver)).events;
      assert.deepEqual(log.map(item => [item.type, item.incarnation, item.version]), [['record', 2, 1], ['retire', 1, 1], ['record', 1, 1]]);
      assert.equal(log[1].before.status, 'completed');
      assert.equal(log[1].after, null);
      // Removing an activity that never had an actual writes no event.
      const eventsBefore = Object.keys(await p.events()).length;
      await p.save([...p.plan(), T('D', 3, ['C'], { owner: p.owner })], 5);
      assert.equal(Object.keys(await p.events()).length, eventsBefore + 1, 'only E (which had an actual) was retired');
      // A replayed save does not retire twice.
      const save = { action: 'save', requestId: 'same-save', expectedRevision: 6, startDate: START, tasks: [...p.plan()] };
      await p.call(p.manager, save);
      const afterSave = await p.snapshot();
      assert.equal((await p.call(p.manager, save)).replayed, true);
      assert.deepEqual(await p.snapshot(), afterSave);
      // An immediate round trip: remove and re-add in two saves, then record again.
      await p.save([...p.plan(), T('D', 1, ['C'], { owner: p.owner })], 7);
      assert.equal((await p.record('D', 0, 'completed', '2026-12-16', '2026-12-16')).incarnation, 3, 'third life of the id');
      assert.equal(variance(await p.read(p.manager), 'D').finish.reason, 'NOT_IN_BASELINE');
      // Removing an activity that never had an actual writes no event: only a bare retired marker under actuals.
      await p.save([...p.plan(), T('D', 1, ['C'], { owner: p.owner }), T('F', 1, ['C'], { owner: p.owner })], 8);
      const quiet = await p.events();
      await p.save([...p.plan(), T('D', 1, ['C'], { owner: p.owner })], 9);
      assert.deepEqual(await p.events(), quiet, 'no event');
      const marker = (await p.sub('actuals')).F;
      assert.deepEqual([marker.retired, marker.incarnation, marker.version, marker.status, marker.actualStart, marker.baselineFloor], [true, 0, 0, 'not_started', null, 1], 'bare marker');
      assert.equal((await p.read(p.manager)).actuals.some(item => item.activityId === 'F'), false, 'and it is never shown');
    }

    // 9. A reused id is a different activity: a baseline approved for the earlier one is never its yardstick.
    {
      const p = await fixture();                       // baseline v1 holds A, B, M, C; revision 2
      const figures = async id => variance(await p.read(p.manager), id);
      const none = reason => ({ start: { value: null, reason }, finish: { value: null, reason }, duration: { value: null, reason } });
      // (a) the earlier C had an actual.
      await p.record('C', 0, 'completed', '2026-12-14', '2026-12-15');
      assert.equal((await figures('C')).finish.value, 0, 'the first C is measured against v1');
      await p.save(p.plan().filter(task => task.id !== 'C'), 2);                                                   // revision 3, v1 count 1
      await p.save([...p.plan().filter(task => task.id !== 'C'), T('C', 1, ['M'], { owner: p.owner, name: 'نشاط مختلف' })], 3);   // revision 4
      assert.equal((await p.read(p.manager)).actuals.length, 0, 'the old actual is not shown');
      await p.record('C', 0, 'completed', '2026-12-16', '2026-12-16');
      let figure = await figures('C');
      assert.equal(figure.baselineVersion, 1);
      assert.deepEqual({ start: figure.start, finish: figure.finish, duration: figure.duration }, none('BASELINE_PREDATES_ACTIVITY'), 'no number against the old C');
      // (c) a baseline approved after the new C exists is a valid yardstick again.
      await p.approve(4);                                                                                              // v2 holds the new C
      figure = await figures('C');
      assert.equal(figure.baselineVersion, 2);
      assert.deepEqual([figure.finish.reason, typeof figure.finish.value], [null, 'number'], 'measured against v2');
      // (e) removed and reused again before any new baseline: v2 now predates the third C.
      await p.save(p.plan().filter(task => task.id !== 'C'), 5);
      await p.save([...p.plan().filter(task => task.id !== 'C'), T('C', 1, ['M'], { owner: p.owner, name: 'ثالث' })], 6);
      await p.record('C', 0, 'in_progress', '2026-12-16');
      assert.deepEqual((await figures('C')).start, { value: null, reason: 'BASELINE_PREDATES_ACTIVITY' });
      // activities that were never reused keep their numbers
      await p.record('A', 0, 'completed', '2026-12-07', '2026-12-09');
      assert.equal((await figures('A')).finish.reason, null);
    }
    {
      // (b) the earlier C never had an actual: nothing was recorded, yet the baseline still must not apply.
      const p = await fixture();
      await p.save(p.plan().filter(task => task.id !== 'C'), 2);
      await p.save([...p.plan().filter(task => task.id !== 'C'), T('C', 1, ['M'], { owner: p.owner, name: 'نشاط مختلف' })], 3);
      await p.record('C', 0, 'completed', '2026-12-16', '2026-12-16');
      const figure = variance(await p.read(p.manager), 'C');
      assert.deepEqual([figure.start.reason, figure.finish.reason, figure.duration.reason], Array(3).fill('BASELINE_PREDATES_ACTIVITY'));
      assert.deepEqual([figure.start.value, figure.finish.value, figure.duration.value], [null, null, null], 'no number at all');
    }

    // 10. History: the newest 50 events, read with a bounded query, in a total order even when timestamps tie.
    {
      const p = await fixture();
      let limits = [];
      let Query = Object.getPrototypeOf(db.collection('probe'));
      while (Query && !Object.prototype.hasOwnProperty.call(Query, 'limit')) Query = Object.getPrototypeOf(Query);
      const realLimit = Query.limit;
      Query.limit = function (n) { limits.push(n); return realLimit.call(this, n); };
      try {
        let version = 0;
        for (let n = 0; n < 60; n++) version = (await p.record('A', version, n % 2 ? 'in_progress' : 'not_started', n % 2 ? '2026-12-07' : null)).version;
        assert.equal(version, 60);
        limits = [];
        const events = (await p.history('A', p.approver)).events;
        assert.deepEqual(limits, [50], 'the query itself is limited to 50');
        assert.equal(events.length, 50);
        assert.deepEqual(events.map(item => item.version), Array.from({ length: 50 }, (_, index) => 60 - index), 'newest first: 60 down to 11');
        assert.equal(events.some(item => 'order' in item), false, 'the sort key is not exposed');
        assert.equal(Object.keys(await p.events()).length, 60, 'all 60 are stored; only 50 are read');
      } finally { Query.limit = realLimit; }
      // The clock never moved, so every event above shares one timestamp: the order came from life and version, not from time.
      assert.equal(new Set((await p.history('A')).events.map(item => item.at)).size, 1);
      // Across lives with equal timestamps: record 2/1 first, then the retire that closed life 1, then life 1's record.
      await p.save(p.plan().filter(task => task.id !== 'A').map(task => ({ ...task, after: task.after.filter(id => id !== 'A') })), 2);
      await p.save([T('A', 3, [], { owner: p.owner }), ...p.plan().filter(task => task.id !== 'A')], 3);
      await p.record('A', 0, 'in_progress', '2026-12-07');
      const log = (await p.history('A')).events;
      assert.deepEqual(log.slice(0, 3).map(item => [item.type, item.incarnation, item.version]), [['record', 2, 1], ['retire', 1, 60], ['record', 1, 60]]);
    }

    console.log('PASS: project execution pilot package 2 (record, variance, bounded history, non-mutation, replay, id reuse)');
  } finally {
    await app.delete();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

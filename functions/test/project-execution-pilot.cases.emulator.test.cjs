'use strict';
// Rejection and boundary cases for the project execution pilot, run against the Firestore emulator.
// Every rejected call must also leave the pilot document, receipts and audit events untouched.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const makePilot = require('../project-execution-pilot.cjs');

async function run() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.match(host || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const admin = require(process.env.OPAL_PILOT_FIREBASE_ADMIN || 'firebase-admin');
  const { HttpsError } = require(process.env.OPAL_PILOT_HTTPS_MODULE || 'firebase-functions/v2/https');
  const projectId = 'demo-opal-project-pilot';
  const app = admin.initializeApp({ projectId }, 'opal-cases-' + randomUUID());
  const db = app.firestore();
  try {
    const members = db.collection('team_members');
    const handler = makePilot({ db, HttpsError, emulatorHost: host, projectId,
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
    const decision = (type, id = 'D1') => ({ ic: { decisions: [{ decisionId: id, decision: type, conditions: [] }] } });
    const START = '2026-12-07';
    // Version 2 task: name, phase, kind and owner are required by the server.
    const T = (id, duration, after = [], extra = {}) => ({ id, name: 'نشاط ' + id, phase: 'مرحلة', kind: duration === 0 ? 'milestone' : 'task', duration, owner: null, after, ...extra });
    const oneTask = [T('T1', 3)];
    const plan = tasks => ({ startDate: START, tasks });
    const v2 = { schemaVersion: 2, startDate: START, calendar: 'SUN_THU' };

    async function fixture({ pilot = {}, opportunity = decision('approve'), approverExpiresAt = null } = {}) {
      const id = 'pilot-' + randomUUID();
      const manager = id + '-manager@example.com', approver = id + '-approver@example.com';
      if (typeof pilot === 'function') pilot = pilot({ manager, approver });
      const batch = db.batch();
      batch.set(db.collection('projectExecutionPilots').doc(id), { opportunityId: id, managerId: manager, approverId: approver, decisionId: 'D1', working: oneTask, baselines: [], revision: 0, ...v2, ...pilot });
      batch.set(db.collection('opportunities').doc(id), opportunity);
      batch.set(members.doc(manager), { expiresAt: null });
      batch.set(members.doc(approver), { expiresAt: approverExpiresAt });
      await batch.commit();
      const call = (email, payload) => handler({ auth: { token: { email, email_verified: true } }, data: { projectId: id, ...payload } });
      const parent = db.collection('projectExecutionPilots').doc(id);
      const state = async () => {
        const [doc, receipts, audits] = await Promise.all([parent.get(), parent.collection('operationReceipts').get(), parent.collection('auditEvents').get()]);
        const data = doc.data();
        return { revision: data.revision, baselines: data.baselines.length, workingIds: data.working.map(task => task.id).join(','), receipts: receipts.size, audits: audits.size };
      };
      // Rejected calls must change nothing.
      const rejects = async (start, code, grpc) => {
        const before = await state();
        await assert.rejects(start(), error => error.message === code && (!grpc || error.code === grpc), 'expected ' + code);
        assert.deepEqual(await state(), before, code + ' must not change state');
      };
      return { id, manager, approver, call, state, rejects };
    }

    // 1. Same requestId with a different payload is a conflict; the identical payload replays without a new audit event.
    {
      const p = await fixture();
      const save = { action: 'save', requestId: 'r1', expectedRevision: 0, ...plan(oneTask) };
      assert.equal((await p.call(p.manager, save)).replayed, false);
      await p.rejects(() => p.call(p.manager, { ...save, tasks: [T('T9', 1)] }), 'REQUEST_ID_CONFLICT', 'already-exists');
      const before = await p.state();
      assert.equal((await p.call(p.manager, save)).replayed, true);
      assert.deepEqual(await p.state(), before);
    }

    // 2. Roles: the approver cannot save, the manager cannot approve, a stranger cannot read.
    {
      const p = await fixture();
      await p.rejects(() => p.call(p.approver, { action: 'save', requestId: 'r1', expectedRevision: 0, ...plan(oneTask) }), 'NOT_AUTHORIZED', 'permission-denied');
      await p.rejects(() => p.call(p.manager, { action: 'approve', requestId: 'r2', expectedRevision: 0 }), 'NOT_AUTHORIZED', 'permission-denied');
      await p.rejects(() => p.call('someone-else@example.com', { action: 'read' }), 'NOT_AUTHORIZED', 'permission-denied');
    }

    // 3. Approver membership expired: no approval.
    {
      const p = await fixture({ approverExpiresAt: admin.firestore.Timestamp.fromMillis(Date.now() - 60000) });
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r1', expectedRevision: 0 }), 'NOT_AUTHORIZED', 'permission-denied');
    }

    // 4. The recorded committee decision must still be the one the project was created for, and must be eligible.
    {
      const changed = await fixture({ opportunity: decision('approve', 'D2') });
      await changed.rejects(() => changed.call(changed.approver, { action: 'approve', requestId: 'r1', expectedRevision: 0 }), 'DECISION_CHANGED', 'failed-precondition');
      const none = await fixture({ opportunity: {} });
      await none.rejects(() => none.call(none.approver, { action: 'approve', requestId: 'r1', expectedRevision: 0 }), 'DECISION_NOT_ELIGIBLE', 'failed-precondition');
      const rejected = await fixture({ opportunity: decision('reject') });
      await rejected.rejects(() => rejected.call(rejected.approver, { action: 'approve', requestId: 'r1', expectedRevision: 0 }), 'DECISION_CONDITIONS_OPEN', 'failed-precondition');
    }

    // 5. Stale revisions are refused for both actions.
    {
      const p = await fixture();
      assert.equal((await p.call(p.manager, { action: 'save', requestId: 'r1', expectedRevision: 0, ...plan(oneTask) })).revision, 1);
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'r2', expectedRevision: 0, ...plan(oneTask) }), 'REVISION_CONFLICT', 'aborted');
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r3', expectedRevision: 0 }), 'REVISION_CONFLICT', 'aborted');
    }

    // 6. Plan validation.
    {
      const p = await fixture();
      const bad = (name, tasks, code = 'INVALID_PLAN') => p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'bad-' + name, expectedRevision: 0, ...plan(tasks) }), code, 'invalid-argument');
      await bad('cycle', [T('A', 1, ['B']), T('B', 1, ['A'])]);
      await bad('self', [T('A', 1, ['A'])]);
      await bad('long-cycle', [T('A', 1, ['C']), T('B', 1, ['A']), T('C', 1, ['B'])]);
      await bad('missing-dependency', [T('A', 1, ['Z'])]);
      await bad('duplicate-id', [T('A', 1), T('A', 2)]);
      await bad('empty', []);
      await bad('too-many', Array.from({ length: 51 }, (_, i) => T('T' + i, 1)));
      await bad('duration-high', [T('A', 3651)]);
      await bad('duration-negative', [T('A', -1)]);
      await bad('duration-fraction', [T('A', 1.5)]);
      await bad('task-zero', [T('A', 1, [], { duration: 0 })]);
      await bad('milestone-positive', [T('A', 1, [], { kind: 'milestone' })]);
      await bad('no-kind', [T('A', 1, [], { kind: undefined })]);
      await bad('no-name', [T('A', 1, [], { name: '  ' })]);
      await bad('no-phase', [T('A', 1, [], { phase: '' })]);
      await bad('bidi-name', [T('A', 1, [], { name: 'a\u202Eb' })]);
      await bad('version-1-task', [{ id: 'A', duration: 1, after: [] }]);
      await bad('owner-not-email', [T('A', 1, [], { owner: 'not an email' })]);
      await bad('after-too-long', [...Array.from({ length: 13 }, (_, i) => T('D' + i, 1)), T('A', 1, Array.from({ length: 13 }, (_, i) => 'D' + i))]);
      await bad('unsafe-id', [T('a b', 1)]);
      for (const startDate of [undefined, '', '2026-02-30', '2026-12-7', '1999-01-01', 20261207]) {
        await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'date-' + String(startDate), expectedRevision: 0, startDate, tasks: oneTask }), 'INVALID_START_DATE', 'invalid-argument');
      }
      const fifty = Array.from({ length: 50 }, (_, i) => T('T' + i, 3650, i ? ['T' + (i - 1)] : []));
      assert.equal((await p.call(p.manager, { action: 'save', requestId: 'limits', expectedRevision: 0, ...plan(fifty) })).revision, 1);
    }

    // 7. Request shape.
    {
      const p = await fixture();
      await p.rejects(() => p.call(p.manager, { action: 'save', expectedRevision: 0, ...plan(oneTask) }), 'INVALID_ID', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'r1', expectedRevision: -1, ...plan(oneTask) }), 'INVALID_REVISION', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'r1', expectedRevision: 1.5, ...plan(oneTask) }), 'INVALID_REVISION', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'delete', requestId: 'r1', expectedRevision: 0 }), 'UNKNOWN_ACTION', 'invalid-argument');
      await assert.rejects(handler({ data: { projectId: p.id, action: 'read' } }), /Verified email/);
    }

    // 8. At most 10 baselines.
    {
      const baselines = Array.from({ length: 10 }, (_, i) => ({ version: i + 1, decisionId: 'D1', approvedBy: 'x', approvedAt: '2026-01-01T00:00:00.000Z', ...v2, tasks: oneTask }));
      const p = await fixture({ pilot: { baselines, revision: 10 } });
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r1', expectedRevision: 10 }), 'PILOT_BASELINE_LIMIT', 'resource-exhausted');
    }

    // 9. Stored document size guard (600000 bytes of changes).
    {
      const longId = suffix => 'T'.repeat(96) + suffix;
      const heavy = Array.from({ length: 50 }, (_, i) => T(longId(String(i).padStart(4, '0')), 3650,
        i ? Array.from({ length: Math.min(i, 12) }, (_, k) => longId(String(i - 1 - k).padStart(4, '0'))).sort() : [],
        { name: 'ن'.repeat(80), phase: 'م'.repeat(60) }));
      const baselines = Array.from({ length: 8 }, (_, i) => ({ version: i + 1, decisionId: 'D1', approvedBy: 'x', approvedAt: '2026-01-01T00:00:00.000Z', ...v2, tasks: heavy }));
      const p = await fixture({ pilot: ({ manager }) => ({ baselines, working: heavy.map(task => ({ ...task, owner: manager })), revision: 8 }) });
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r1', expectedRevision: 8 }), 'PILOT_DOCUMENT_LIMIT', 'resource-exhausted');
    }

    console.log('PASS: project execution pilot rejection and boundary cases (9 groups, version 2 shape, no state change on rejection)');
  } finally {
    await app.delete();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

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
    const oneTask = [{ id: 'T1', duration: 3, after: [] }];

    async function fixture({ pilot = {}, opportunity = decision('approve'), approverExpiresAt = null } = {}) {
      const id = 'pilot-' + randomUUID();
      const manager = id + '-manager@example.com', approver = id + '-approver@example.com';
      const batch = db.batch();
      batch.set(db.collection('projectExecutionPilots').doc(id), { opportunityId: id, managerId: manager, approverId: approver, decisionId: 'D1', working: oneTask, baselines: [], revision: 0, ...pilot });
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
      const save = { action: 'save', requestId: 'r1', expectedRevision: 0, tasks: oneTask };
      assert.equal((await p.call(p.manager, save)).replayed, false);
      await p.rejects(() => p.call(p.manager, { ...save, tasks: [{ id: 'T9', duration: 1, after: [] }] }), 'REQUEST_ID_CONFLICT', 'already-exists');
      const before = await p.state();
      assert.equal((await p.call(p.manager, save)).replayed, true);
      assert.deepEqual(await p.state(), before);
    }

    // 2. Roles: the approver cannot save, the manager cannot approve, a stranger cannot read.
    {
      const p = await fixture();
      await p.rejects(() => p.call(p.approver, { action: 'save', requestId: 'r1', expectedRevision: 0, tasks: oneTask }), 'NOT_AUTHORIZED', 'permission-denied');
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
      assert.equal((await p.call(p.manager, { action: 'save', requestId: 'r1', expectedRevision: 0, tasks: oneTask })).revision, 1);
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'r2', expectedRevision: 0, tasks: oneTask }), 'REVISION_CONFLICT', 'aborted');
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r3', expectedRevision: 0 }), 'REVISION_CONFLICT', 'aborted');
    }

    // 6. Plan validation.
    {
      const p = await fixture();
      const bad = (name, tasks) => p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'bad-' + name, expectedRevision: 0, tasks }), 'INVALID_PLAN', 'invalid-argument');
      await bad('cycle', [{ id: 'A', duration: 1, after: ['B'] }, { id: 'B', duration: 1, after: ['A'] }]);
      await bad('self', [{ id: 'A', duration: 1, after: ['A'] }]);
      await bad('missing-dependency', [{ id: 'A', duration: 1, after: ['Z'] }]);
      await bad('duplicate-id', [{ id: 'A', duration: 1, after: [] }, { id: 'A', duration: 2, after: [] }]);
      await bad('empty', []);
      await bad('too-many', Array.from({ length: 51 }, (_, i) => ({ id: 'T' + i, duration: 1, after: [] })));
      await bad('duration-high', [{ id: 'A', duration: 3651, after: [] }]);
      await bad('duration-negative', [{ id: 'A', duration: -1, after: [] }]);
      await bad('duration-fraction', [{ id: 'A', duration: 1.5, after: [] }]);
      await bad('after-too-long', [...Array.from({ length: 13 }, (_, i) => ({ id: 'D' + i, duration: 1, after: [] })), { id: 'A', duration: 1, after: Array.from({ length: 13 }, (_, i) => 'D' + i) }]);
      await bad('unsafe-id', [{ id: 'a b', duration: 1, after: [] }]);
      const fifty = Array.from({ length: 50 }, (_, i) => ({ id: 'T' + i, duration: 3650, after: i ? ['T' + (i - 1)] : [] }));
      assert.equal((await p.call(p.manager, { action: 'save', requestId: 'limits', expectedRevision: 0, tasks: fifty })).revision, 1);
    }

    // 7. Request shape.
    {
      const p = await fixture();
      await p.rejects(() => p.call(p.manager, { action: 'save', expectedRevision: 0, tasks: oneTask }), 'INVALID_ID', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'r1', expectedRevision: -1, tasks: oneTask }), 'INVALID_REVISION', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'r1', expectedRevision: 1.5, tasks: oneTask }), 'INVALID_REVISION', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'delete', requestId: 'r1', expectedRevision: 0 }), 'UNKNOWN_ACTION', 'invalid-argument');
      await assert.rejects(handler({ data: { projectId: p.id, action: 'read' } }), /Verified email/);
    }

    // 8. At most 10 baselines.
    {
      const baselines = Array.from({ length: 10 }, (_, i) => ({ version: i + 1, decisionId: 'D1', approvedBy: 'x', approvedAt: '2026-01-01T00:00:00.000Z', tasks: oneTask }));
      const p = await fixture({ pilot: { baselines, revision: 10 } });
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r1', expectedRevision: 10 }), 'PILOT_BASELINE_LIMIT', 'resource-exhausted');
    }

    // 9. Stored document size guard (600000 bytes of changes).
    {
      const longId = suffix => 'T'.repeat(96) + suffix;
      const heavy = Array.from({ length: 50 }, (_, i) => ({ id: longId(String(i).padStart(4, '0')), duration: 3650,
        after: i ? Array.from({ length: Math.min(i, 12) }, (_, k) => longId(String(i - 1 - k).padStart(4, '0'))).sort() : [] }));
      const baselines = Array.from({ length: 8 }, (_, i) => ({ version: i + 1, decisionId: 'D1', approvedBy: 'x', approvedAt: '2026-01-01T00:00:00.000Z', tasks: heavy }));
      const p = await fixture({ pilot: { baselines, working: heavy, revision: 8 } });
      await p.rejects(() => p.call(p.approver, { action: 'approve', requestId: 'r1', expectedRevision: 8 }), 'PILOT_DOCUMENT_LIMIT', 'resource-exhausted');
    }

    console.log('PASS: project execution pilot rejection and boundary cases (9 groups, no state change on rejection)');
  } finally {
    await app.delete();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

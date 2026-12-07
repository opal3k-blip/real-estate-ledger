'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const makePilot = require('../project-execution-pilot.cjs');

async function run() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.match(host || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const admin = require(process.env.OPAL_PILOT_FIREBASE_ADMIN || 'firebase-admin');
  const { HttpsError } = require(process.env.OPAL_PILOT_HTTPS_MODULE || 'firebase-functions/v2/https');
  const { initializeTestEnvironment, assertFails } = require(process.env.OPAL_PILOT_RULES_TESTING || '@firebase/rules-unit-testing');
  const projectId = 'demo-opal-project-pilot';
  const app = admin.initializeApp({ projectId }, 'opal-' + randomUUID());
  const db = app.firestore();
  let rules;
  try {
    const id = 'pilot-' + randomUUID();
    const manager = id + '-manager@example.com';
    const approver = id + '-approver@example.com';
    const reader = id + '-reader@example.com';
    const parent = db.collection('projectExecutionPilots').doc(id);
    const opp = db.collection('opportunities').doc(id);
    const members = db.collection('team_members');
    const decision = status => ({ ic: { decisions: [{ decisionId: 'D1', decision: 'approve_conditions', conditions: [{ status }] }] } });
    const batch = db.batch();
    batch.set(parent, { opportunityId: id, managerId: manager, approverId: approver, decisionId: 'D1', working: [], baselines: [], revision: 0 });
    batch.set(opp, decision('pending'));
    for (const email of [manager, approver, reader]) batch.set(members.doc(email), { expiresAt: null });
    await batch.commit();

    const deps = { db, HttpsError, emulatorHost: host,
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
    };
    const handler = makePilot({ ...deps, projectId });
    const request = (email, payload, verified = true) => ({ auth: { token: { email, email_verified: verified } }, data: { projectId: id, ...payload } });
    const call = (email, payload, verified) => handler(request(email, payload, verified));
    await assert.rejects(makePilot({ ...deps, projectId: 'real-estate-ledger-f85a6' })(request(manager, { action: 'read' })), /disabled/);
    await assert.rejects(call(manager, { action: 'read' }, false), /Verified email/);
    await assert.rejects(call(reader, { action: 'read' }), /NOT_AUTHORIZED/);
    assert.equal((await call(manager, { action: 'read' })).revision, 0);
    const save = { action: 'save', requestId: 's1', expectedRevision: 0, startDate: '2026-12-07', tasks: [{ id: 'P1', name: 'تجهيز الموقع', phase: 'إعداد', kind: 'task', duration: 3, owner: manager, after: [] }] };
    const repeats = await Promise.all([call(manager, save), call(manager, save)]);
    assert.deepEqual(repeats.map(item => item.replayed).sort(), [false, true]);
    const race = await Promise.allSettled(['s2', 's3'].map(requestId => call(manager, { ...save, requestId, expectedRevision: 1 })));
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(race.find(result => result.status === 'rejected').reason.message, /REVISION_CONFLICT/);
    const approve = { action: 'approve', requestId: 'a1', expectedRevision: 2 };
    await assert.rejects(call(manager, approve), /NOT_AUTHORIZED/);
    await assert.rejects(call(approver, approve), /DECISION_CONDITIONS_OPEN/);
    await opp.set(decision('met'));
    assert.equal((await call(approver, approve)).baselineCount, 1);
    assert.equal((await call(approver, { action: 'read' })).baselines[0].approvedBy, approver);
    await members.doc(manager).delete();
    await assert.rejects(call(manager, save), /NOT_AUTHORIZED/);

    const [hostname, port] = host.split(':');
    rules = await initializeTestEnvironment({ projectId, firestore: { host: hostname, port: Number(port) } });
    const client = rules.authenticatedContext('fixture', { email: approver, email_verified: true }).firestore();
    await assertFails(client.doc('projectExecutionPilots/' + id).get());
    await assertFails(client.doc('projectExecutionPilots/' + id).update({ revision: 50 }));
    await assertFails(client.doc('projectExecutionPilots/' + id + '/auditEvents/fake').set({ action: 'approve' }));
    assert.equal((await parent.get()).data().revision, 3);
    assert.equal((await parent.collection('auditEvents').get()).size, 3);
    console.log('PASS: project execution callable, concurrency, independent approval, production guard and repository rules');
  } finally {
    if (rules) await rules.cleanup();
    await app.delete();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

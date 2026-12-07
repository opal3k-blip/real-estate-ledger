'use strict';
// Package 1 (milestones and responsibilities) against the Firestore emulator.
// Synthetic accounts only: separate manager, approver and owner. Nothing here touches Staging or production.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const makePilot = require('../project-execution-pilot.cjs');

async function run() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.match(host || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const admin = require(process.env.OPAL_PILOT_FIREBASE_ADMIN || 'firebase-admin');
  const { HttpsError } = require(process.env.OPAL_PILOT_HTTPS_MODULE || 'firebase-functions/v2/https');
  const projectId = 'demo-opal-project-pilot';
  const app = admin.initializeApp({ projectId }, 'opal-pkg1-' + randomUUID());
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
    const START = '2026-12-07'; // Monday. Working week is Sunday to Thursday.
    const T = (id, duration, after = [], extra = {}) => ({ id, name: 'نشاط ' + id, phase: 'مرحلة', kind: duration === 0 ? 'milestone' : 'task', duration, owner: null, after, ...extra });
    const plan = (tasks, startDate = START) => ({ startDate, tasks });
    const eligibleDecision = { ic: { decisions: [{ decisionId: 'D1', decision: 'approve', conditions: [] }] } };
    const openDecision = { ic: { decisions: [{ decisionId: 'D1', decision: 'approve_conditions', conditions: [{ status: 'pending' }] }] } };

    async function fixture({ pilot = {}, opportunity = eligibleDecision } = {}) {
      const id = 'pilot-' + randomUUID();
      const account = role => id + '-' + role + '@example.com';
      const [manager, approver, owner, owner2, expired, stranger] = ['manager', 'approver', 'owner', 'owner2', 'expired', 'stranger'].map(account);
      const batch = db.batch();
      const parent = db.collection('projectExecutionPilots').doc(id);
      batch.set(parent, { opportunityId: id, managerId: manager, approverId: approver, decisionId: 'D1', working: [], baselines: [], revision: 0, ...pilot });
      batch.set(db.collection('opportunities').doc(id), opportunity);
      for (const email of [manager, approver, owner, owner2]) batch.set(members.doc(email), { expiresAt: null });
      batch.set(members.doc(expired), { expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() - 60000) });
      await batch.commit(); // `stranger` has no membership document at all.
      const call = (email, payload) => handler({ auth: { token: { email, email_verified: true } }, data: { projectId: id, ...payload } });
      const raw = async () => (await parent.get()).data();
      const counts = async () => {
        const [receipts, audits] = await Promise.all([parent.collection('operationReceipts').get(), parent.collection('auditEvents').get()]);
        return { receipts: receipts.size, audits: audits.size };
      };
      const snapshot = async () => ({ doc: await raw(), ...(await counts()) });
      const rejects = async (start, code, grpc) => {
        const before = await snapshot();
        await assert.rejects(start(), error => error.message === code && (!grpc || error.code === grpc), 'expected ' + code);
        assert.deepEqual(await snapshot(), before, code + ' must not change state');
      };
      let n = 0;
      const rid = () => 'r' + ++n;
      const save = (tasks, revision, startDate = START) => call(manager, { action: 'save', requestId: rid(), expectedRevision: revision, startDate, tasks });
      const approve = revision => call(approver, { action: 'approve', requestId: rid(), expectedRevision: revision });
      return { id, manager, approver, owner, owner2, expired, stranger, call, raw, snapshot, rejects, save, approve, rid };
    }
    const owned = (p, tasks) => tasks.map(task => ({ ...task, owner: task.owner ?? p.owner }));
    const span = (view, id) => view.workingSchedule.find(item => item.id === id);

    // 1. Legacy plans and baselines: read-only normalisation, nothing written by a read.
    {
      const legacyTasks = [{ id: 'P1', duration: 3, after: [] }, { id: 'P2', duration: 0, after: ['P1'] }];
      const legacyBaseline = { version: 1, decisionId: 'D1', approvedBy: 'x@example.com', approvedAt: '2026-01-01T00:00:00.000Z', tasks: legacyTasks };
      const p = await fixture({ pilot: { working: legacyTasks, baselines: [legacyBaseline], revision: 4 } });
      const before = await p.snapshot();
      const view = await p.call(p.manager, { action: 'read' });
      assert.equal(view.schemaVersion, 1);
      assert.equal(view.startDate, null);
      assert.equal(view.calendar, null);
      assert.deepEqual(view.working.map(task => [task.id, task.name, task.phase, task.kind, task.owner, task.legacy]),
        [['P1', 'P1', '', 'task', null, true], ['P2', 'P2', '', 'milestone', null, true]]);
      assert.deepEqual(view.workingSchedule.map(item => [item.id, item.start, item.end, item.startDate, item.endDate]),
        [['P1', 0, 3, null, null], ['P2', 3, 3, null, null]]);
      assert.equal(view.baselines[0].schemaVersion, 1);
      assert.equal(view.baselines[0].startDate, null);
      assert.deepEqual(view.baselines[0].schedule.map(item => [item.start, item.end]), [[0, 3], [3, 3]]);
      assert.deepEqual(await p.snapshot(), before, 'read must not write');
      assert.equal((await p.call(p.approver, { action: 'read' })).revision, 4);

      // 2. A version 1 plan cannot be approved. Decision errors still come first.
      await p.rejects(() => p.approve(4), 'PLAN_NOT_UPGRADED', 'failed-precondition');
      const gated = await fixture({ pilot: { working: legacyTasks, revision: 4 }, opportunity: openDecision });
      await gated.rejects(() => gated.approve(4), 'DECISION_CONDITIONS_OPEN', 'failed-precondition');
      // A version 1 save payload (no startDate, no kind) is refused.
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'old-client', expectedRevision: 4, tasks: legacyTasks }), 'INVALID_START_DATE', 'invalid-argument');
      await p.rejects(() => p.call(p.manager, { action: 'save', requestId: 'old-client2', expectedRevision: 4, startDate: START, tasks: legacyTasks }), 'INVALID_PLAN', 'invalid-argument');

      // 3. A version 2 save upgrades the plan. The stored legacy baseline stays byte-for-byte as it was.
      const stored = (await p.raw()).baselines;
      assert.equal((await p.save(owned(p, [T('A', 2), T('M', 0, ['A'])]), 4)).revision, 5);
      const after = await p.raw();
      assert.equal(after.schemaVersion, 2);
      assert.equal(after.startDate, START);
      assert.equal(after.calendar, 'SUN_THU');
      assert.deepEqual(after.baselines, stored, 'legacy baseline is never rewritten');
      assert.equal((await p.approve(5)).baselineCount, 2);
      const final = await p.call(p.approver, { action: 'read' });
      assert.equal(final.baselines[0].schemaVersion, 1);
      assert.equal(final.baselines[1].schemaVersion, 2);
      assert.equal(final.baselines[1].startDate, START);
      assert.deepEqual((await p.raw()).baselines[0], legacyBaseline);
    }

    // 4. Thursday to Sunday through the callable, milestone dates, and the owner on separate accounts.
    {
      const p = await fixture();
      const tasks = [T('A', 3, [], { owner: p.owner }), T('B', 2, ['A'], { owner: p.owner2 }), T('M', 0, ['B']), T('C', 2, ['M'])];
      assert.equal((await p.save(tasks, 0)).revision, 1);
      const view = await p.call(p.manager, { action: 'read' });
      assert.deepEqual(span(view, 'B'), { id: 'B', start: 3, end: 5, startDate: '2026-12-10', endDate: '2026-12-13' });
      assert.deepEqual(span(view, 'M'), { id: 'M', start: 5, end: 5, startDate: '2026-12-13', endDate: '2026-12-13' });
      assert.deepEqual(span(view, 'C'), { id: 'C', start: 5, end: 7, startDate: '2026-12-14', endDate: '2026-12-15' });
      assert.equal(view.working.find(task => task.id === 'A').owner, p.owner);
      assert.equal(view.calendar, 'SUN_THU');
    }

    // 5. A slip of a prior activity moves the milestone; the approved baseline does not move.
    {
      const p = await fixture();
      const base = owned(p, [T('A', 3), T('B', 2, ['A']), T('M', 0, ['B']), T('C', 2, ['M'])]);
      await p.save(base, 0);
      await p.approve(1);
      const baselineStored = (await p.raw()).baselines;
      const baselineView = (await p.call(p.approver, { action: 'read' })).baselines[0];
      assert.equal(baselineView.schedule.find(item => item.id === 'M').startDate, '2026-12-13');
      await p.save([{ ...base[0], duration: 5 }, ...base.slice(1)], 2);
      const slipped = await p.call(p.manager, { action: 'read' });
      assert.equal(span(slipped, 'M').startDate, '2026-12-15', 'milestone moved with the slip');
      assert.equal(span(slipped, 'C').startDate, '2026-12-16');
      const after = await p.call(p.manager, { action: 'read' });
      assert.deepEqual(after.baselines[0], baselineView, 'approved baseline view is fixed');
      assert.deepEqual((await p.raw()).baselines, baselineStored, 'approved baseline storage is fixed');
      // A second approval adds a version; version 1 still does not move.
      await p.approve(3);
      const two = await p.raw();
      assert.equal(two.baselines.length, 2);
      assert.deepEqual(two.baselines[0], baselineStored[0]);
    }

    // 6. Circular dependency is rejected with no state change.
    {
      const p = await fixture();
      await p.rejects(() => p.save([T('A', 1, ['B']), T('B', 1, ['C']), T('C', 1, ['A'])], 0), 'INVALID_PLAN', 'invalid-argument');
      await p.rejects(() => p.save([T('A', 1, ['A'])], 0), 'INVALID_PLAN', 'invalid-argument');
    }

    // 7. Ineligible owners: no membership, expired membership. Nothing is stored or audited.
    {
      const p = await fixture();
      await p.rejects(() => p.save([T('A', 1, [], { owner: p.stranger })], 0), 'OWNER_NOT_ELIGIBLE', 'failed-precondition');
      await p.rejects(() => p.save([T('A', 1, [], { owner: p.expired })], 0), 'OWNER_NOT_ELIGIBLE', 'failed-precondition');
      await p.rejects(() => p.save([T('A', 1, [], { owner: p.owner }), T('B', 1, [], { owner: p.stranger })], 0), 'OWNER_NOT_ELIGIBLE', 'failed-precondition');
      // An address that cannot be a document ID is an invalid plan, never an internal error.
      await p.rejects(() => p.save([T('A', 1, [], { owner: 'a/b@example.com' })], 0), 'INVALID_PLAN', 'invalid-argument');
      // Revision conflicts are reported before owner problems.
      await p.rejects(() => p.save([T('A', 1, [], { owner: p.stranger })], 9), 'REVISION_CONFLICT', 'aborted');
      // Owner emails are matched case-insensitively and stored lowercase.
      await p.save([T('A', 1, [], { owner: '  ' + p.owner.toUpperCase() + ' ' })], 0);
      assert.equal((await p.raw()).working[0].owner, p.owner);
    }

    // 8. A membership that ends after the save blocks approval until the owner is replaced.
    {
      const p = await fixture();
      await p.save([T('A', 2, [], { owner: p.owner }), T('B', 1, ['A'], { owner: p.owner2 })], 0);
      await members.doc(p.owner2).set({ expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() - 1000) });
      await p.rejects(() => p.approve(1), 'OWNER_NOT_ELIGIBLE', 'failed-precondition');
      await p.save([T('A', 2, [], { owner: p.owner }), T('B', 1, ['A'], { owner: p.owner })], 1);
      assert.equal((await p.approve(2)).baselineCount, 1);
    }

    // 9. Owners are not project principals: an owner cannot read, save or approve.
    {
      const p = await fixture();
      await p.save([T('A', 1, [], { owner: p.owner })], 0);
      await p.rejects(() => p.call(p.owner, { action: 'read' }), 'NOT_AUTHORIZED', 'permission-denied');
      await p.rejects(() => p.call(p.owner, { action: 'save', requestId: 'o1', expectedRevision: 1, ...plan([T('A', 1)]) }), 'NOT_AUTHORIZED', 'permission-denied');
      await p.rejects(() => p.call(p.owner, { action: 'approve', requestId: 'o2', expectedRevision: 1 }), 'NOT_AUTHORIZED', 'permission-denied');
    }

    // 10. Idempotency covers the new fields. Unknown fields are not stored.
    {
      const p = await fixture();
      const request = { action: 'save', requestId: 'same', expectedRevision: 0, ...plan([T('A', 2, [], { owner: p.owner, injected: 'x' })]) };
      assert.equal((await p.call(p.manager, request)).replayed, false);
      assert.equal((await p.call(p.manager, request)).replayed, true);
      assert.equal((await p.snapshot()).audits, 1);
      await p.rejects(() => p.call(p.manager, { ...request, startDate: '2026-12-08' }), 'REQUEST_ID_CONFLICT', 'already-exists');
      await p.rejects(() => p.call(p.manager, { ...request, tasks: [T('A', 2, [], { owner: p.owner2 })] }), 'REQUEST_ID_CONFLICT', 'already-exists');
      assert.deepEqual(Object.keys((await p.raw()).working[0]).sort(), ['after', 'duration', 'id', 'kind', 'name', 'owner', 'phase']);
    }

    // 11. Friday and Saturday starts begin on Sunday.
    {
      const p = await fixture();
      await p.save([T('A', 1), T('B', 1, ['A'])], 0, '2026-12-11');
      const view = await p.call(p.manager, { action: 'read' });
      assert.equal(span(view, 'A').startDate, '2026-12-13');
      assert.equal(span(view, 'B').startDate, '2026-12-14');
    }

    // 12. Owner rules for approval. Drafts may be ownerless; a frozen baseline may not.
    {
      const p = await fixture();
      assert.equal((await p.save([T('A', 2, [], { owner: p.owner }), T('M', 0, ['A'])], 0)).revision, 1, 'draft without an owner on the milestone is saved');
      await p.rejects(() => p.approve(1), 'OWNER_REQUIRED', 'failed-precondition');
      assert.equal((await p.save([T('A', 2)], 1)).revision, 2, 'fully ownerless draft is saved');
      await p.rejects(() => p.approve(2), 'OWNER_REQUIRED', 'failed-precondition');
      // The approver may appear as an owner in a draft, but cannot approve a baseline holding their own activity.
      assert.equal((await p.save([T('A', 2, [], { owner: p.owner }), T('B', 1, ['A'], { owner: p.approver })], 2)).revision, 3);
      await p.rejects(() => p.approve(3), 'APPROVER_OWNS_ACTIVITY', 'failed-precondition');
      assert.equal((await p.save([T('A', 2, [], { owner: p.owner }), T('B', 1, ['A'], { owner: p.owner2 })], 3)).revision, 4);
      assert.equal((await p.approve(4)).baselineCount, 1);
      const stored = (await p.raw()).baselines[0];
      assert.ok(stored.tasks.every(task => task.owner), 'every baseline activity names its owner');
      // The manager may own activities; it is the approver who must stay independent.
      const q = await fixture();
      await q.save([T('A', 1, [], { owner: q.manager })], 0);
      assert.equal((await q.approve(1)).baselineCount, 1);
      // Decision errors still come before owner errors.
      const gated = await fixture({ opportunity: openDecision });
      await gated.save([T('A', 1)], 0);
      await gated.rejects(() => gated.approve(1), 'DECISION_CONDITIONS_OPEN', 'failed-precondition');
    }

    console.log('PASS: project execution pilot package 1 (legacy reading, calendar, milestones, owners, fixed baseline)');
  } finally {
    await app.delete();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

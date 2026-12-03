'use strict';
/* routeLegacyInKindToReview on the REAL Firestore emulator (functions/contribution-approvals.js).
   Legacy in-kind commitments with no documented approval and no valid executed transfer are queued for manual review.

   Proved from the stored data:
     1) permissions: only an active, unexpired FC position inside the fund scope (and a verified e-mail) may call it; every
        refusal leaves the queue, the audit log and the ledger exactly as they were;
     2) classification: a commitment is queued with the right reason when it has no approval and no transfer, an unpaid linked
        call, a paid amount that differs from the commitment, a different asset, or a transfer that was reversed;
        it is NOT queued when it has an approval, a valid legacy transfer (including one stored under id LK-<commitment>
        without linkedCommitmentId, counted once), is already queued, is a cash commitment, or belongs to another fund;
     3) effect: one inKindReviewQueue document and one 'legacy_inkind_routed_to_review' audit record per flagged commitment;
        capitalCalls, commitments and approvals are not touched;
     4) re-request: calling again flags nothing, writes nothing; a commitment added later is the only new flag.

   Run (from tests/rules):  npm run test:emulator   — or directly:
     firebase emulators:exec --only firestore --project demo-test \
       "node ../../functions/test/in-kind-legacy-review.emulator.test.js" */
const assert = require('node:assert/strict');
const { loadIndexAgainstRealEmulator } = require('./load-index-with-real-emulator');
const { Timestamp } = require('firebase-admin/firestore');

const FC = 'lg-fc@example.com', FM = 'lg-fm@example.com', OUTFC = 'lg-outfc@example.com', EXPIRED = 'lg-expired@example.com', INACTIVE = 'lg-inactive@example.com', OTHER = 'lg-other@example.com', STRANGER = 'lg-stranger@example.com';
const FUND = 'LG-F1', OTHER_FUND = 'LG-F2', INV = 'LG-INV1', ASSET = 'LG-A1', OTHER_ASSET = 'LG-A2';
const SAR = (n) => n * 100;

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`OK ${name}`); }
const auth = (email, extra) => ({ token: Object.assign({ email, email_verified: true }, extra || {}) });
const code = (c, re) => (e) => e.code === c && (!re || re.test(e.message));

(async () => {
  const { fns, db } = loadIndexAgainstRealEmulator();
  const member = (email) => db.collection('team_members').doc(email).set({ expiresAt: null });
  const position = (email, over) => db.collection('positionAssignments').doc(email).set(Object.assign({ active: true, positions: ['FC'], fundIds: [FUND] }, over || {}));
  await Promise.all([
    ...[FC, FM, OUTFC, EXPIRED, INACTIVE, OTHER].map(member),
    position(FC), position(FM, { positions: ['FM'] }), position(OUTFC, { fundIds: [OTHER_FUND] }),
    position(EXPIRED, { expiresAt: Timestamp.fromMillis(Date.now() - 60000) }), position(INACTIVE, { active: false }),
    db.collection('funds').doc(FUND).set({ name: 'TST legacy fund', assetIds: [ASSET] }),
  ]);

  const commit = (id, over) => db.collection('commitments').doc(id).set(Object.assign({ fundId: FUND, investorId: INV, contributionType: 'in_kind', inKindAssetId: ASSET, commitmentAmount: 1000000, reversalOfId: null }, over || {}));
  const call = (id, over) => db.collection('capitalCalls').doc(id).set(Object.assign({ fundId: FUND, investorId: INV, status: 'paid', amount: 1000000, reversalOfId: null, assetId: ASSET }, over || {}));

  await Promise.all([
    commit('LG-M1'),                                                                  // no approval, no transfer            -> flagged
    commit('LG-M2'), db.collection('contributionApprovals').doc('CA-LG-M2').set({ fundId: FUND, investorId: INV, commitmentId: 'LG-M2', status: 'draft' }),   // has an approval -> not flagged
    commit('LG-M3'), call('CC-EXEC-LG-M3', { linkedCommitmentId: 'LG-M3' }),          // valid legacy transfer                -> not flagged
    commit('LG-M4'), call('CC-EXEC-LG-M4', { linkedCommitmentId: 'LG-M4', amount: 400000 }),                 // amount differs -> flagged
    commit('LG-M5'), call('CC-EXEC-LG-M5', { linkedCommitmentId: 'LG-M5', status: 'pending' }),              // unpaid linked call -> flagged
    commit('LG-M6'), call('CC-EXEC-LG-M6', { linkedCommitmentId: 'LG-M6', assetId: OTHER_ASSET }),           // asset differs -> flagged
    commit('LG-M7', { contributionType: 'cash', inKindAssetId: null }),               // cash commitment                      -> ignored
    commit('LG-M8', { fundId: OTHER_FUND }),                                          // another fund                         -> ignored
    commit('LG-M9'), call('LK-LG-M9', {}),                                            // stored under LK-<id>, no linkedCommitmentId -> not flagged
    commit('LG-M10'), call('CC-EXEC-LG-M10', { linkedCommitmentId: 'LG-M10' }), call('CC-REV-LG-M10', { linkedCommitmentId: 'LG-M10', amount: -1000000, reversalOfId: 'CC-EXEC-LG-M10' }),   // reversed -> flagged
    commit('LG-M11'), db.collection('inKindReviewQueue').doc('LG-M11').set({ fundId: FUND, reason: 'seed' }),  // already queued -> untouched
    commit('LG-M13'), call('LK-LG-M13', { linkedCommitmentId: 'LG-M13' }),            // LK-<id> WITH linkedCommitmentId: counted once -> not flagged
  ]);

  const queue = async () => { const o = {}; (await db.collection('inKindReviewQueue').get()).forEach(d => { o[d.id] = d.data(); }); return o; };
  const legacyAudits = async () => (await db.collection('approvalAudit').where('action', '==', 'legacy_inkind_routed_to_review').get()).docs.map(d => d.data());
  const ledgerSnapshot = async () => {
    const out = {};
    for (const col of ['capitalCalls', 'commitments', 'contributionApprovals']) { const s = await db.collection(col).get(); s.forEach(d => { out[`${col}/${d.id}`] = d.data(); }); }
    return JSON.stringify(out);
  };
  const route = (email, fundId = FUND, extra) => fns.routeLegacyInKindToReview({ auth: auth(email, extra), data: { fundId } });

  const ledger0 = await ledgerSnapshot();

  await test('permissions: only an active, unexpired FC inside the fund scope with a verified e-mail; every refusal writes nothing', async () => {
    const q0 = JSON.stringify(await queue());
    await assert.rejects(route(FM), code('permission-denied', /Requires position FC/));
    await assert.rejects(route(OUTFC), code('permission-denied', /Outside fund scope/));
    await assert.rejects(route(EXPIRED), code('permission-denied', /Position assignment expired/));
    await assert.rejects(route(INACTIVE), code('permission-denied', /No valid active position assignment/));
    await assert.rejects(route(OTHER), code('permission-denied', /No valid active position assignment/));
    await assert.rejects(route(STRANGER), code('permission-denied', /Not an authorized team member/));
    await assert.rejects(route(FC, FUND, { email_verified: false }), code('permission-denied', /not verified/));
    await assert.rejects(route(FC, 'a/b'), code('invalid-argument', /fundId is required/));
    await assert.rejects(route(FC, ''), code('invalid-argument'));
    await assert.rejects(fns.routeLegacyInKindToReview({ auth: null, data: { fundId: FUND } }), code('unauthenticated'));
    assert.equal(JSON.stringify(await queue()), q0, 'queue unchanged'); assert.equal((await legacyAudits()).length, 0, 'no audit record');
    assert.equal(await ledgerSnapshot(), ledger0, 'ledger unchanged');
  });

  const EXPECTED = {
    'LG-M1': 'no documented contribution approval',
    'LG-M4': 'legacy transfer does not match the commitment (paid 40000000 vs commitment 100000000 minor units)',
    'LG-M5': 'legacy transfer does not match the commitment (unpaid linked call; paid 0 vs commitment 100000000 minor units)',
    'LG-M6': 'legacy transfer does not match the commitment (asset differs)',
    'LG-M10': 'legacy transfer does not match the commitment (paid 0 vs commitment 100000000 minor units)',
  };

  await test('first call (FC): exactly the five mismatching commitments are queued with the right reason; one audit record each; ledger untouched', async () => {
    const r = await route(FC);
    assert.deepEqual(r, { ok: true, flagged: 5 });
    const q = await queue();
    assert.deepEqual(Object.keys(q).sort(), [...Object.keys(EXPECTED), 'LG-M11'].sort(), 'queue holds the five new entries plus the pre-existing one');
    for (const [id, reason] of Object.entries(EXPECTED)) {
      assert.equal(q[id].reason, reason, `${id} reason`); assert.equal(q[id].fundId, FUND); assert.equal(q[id].investorId, INV); assert.equal(q[id].assetId, ASSET); assert.equal(q[id].flaggedBy, FC); assert.ok(q[id].flaggedAt, `${id} flaggedAt`);
    }
    assert.equal(q['LG-M11'].reason, 'seed', 'the already-queued commitment was not rewritten');
    for (const id of ['LG-M2', 'LG-M3', 'LG-M7', 'LG-M8', 'LG-M9', 'LG-M13']) assert.equal(q[id], undefined, `${id} must not be queued`);
    const au = await legacyAudits();
    assert.equal(au.length, 5); assert.deepEqual(au.map(a => a.detail.commitmentId).sort(), Object.keys(EXPECTED).sort());
    for (const a of au) { assert.equal(a.actor, FC); assert.equal(a.approvalId, null); assert.equal(a.fundId, FUND); assert.equal(a.detail.reason, EXPECTED[a.detail.commitmentId]); assert.equal(a.source, 'contribution-approvals'); }
    assert.equal(await ledgerSnapshot(), ledger0, 'capitalCalls, commitments and approvals are untouched');
  });

  await test('re-request: the same call again flags nothing and writes nothing', async () => {
    const q0 = JSON.stringify(await queue());
    const r = await route(FC);
    assert.deepEqual(r, { ok: true, flagged: 0 });
    assert.equal(JSON.stringify(await queue()), q0, 'queue byte-for-byte unchanged'); assert.equal((await legacyAudits()).length, 5, 'still five audit records');
  });

  await test('a commitment added later is the only new flag', async () => {
    await commit('LG-M12');
    const r = await route(FC);
    assert.deepEqual(r, { ok: true, flagged: 1 });
    const q = await queue(); assert.equal(q['LG-M12'].reason, 'no documented contribution approval'); assert.equal(Object.keys(q).length, 7);
    assert.equal((await legacyAudits()).length, 6);
  });

  console.log(`\nALL PASSED (${passed} in-kind legacy-review checks, real Firestore emulator)`);
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });

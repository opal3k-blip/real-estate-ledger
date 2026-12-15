'use strict';
/* In-kind contribution approval chain, end to end on the REAL Firestore emulator (real transactions, real stored data).

   Chain under test (functions/contribution-approvals.js, exported through functions/index.js):
     createContributionApproval (FM)  ->  approveContributionValue (IH)  ->  approveInKindTransfer (FC, then LG)
       ->  getInKindStatus  ->  postInKindContributionV2 called twice with the SAME requestId.

   What this file proves from the stored data (not from return values alone):
     1) the approval moves draft -> value_approved -> active only through the right positions, with the version/terms hash it reviewed;
     2) a payment before the approvals are complete is refused and leaves no capitalCall and no capGuards document;
     3) the same (commitmentId, requestId) posted twice produces exactly ONE paid capitalCall and ONE capGuards bump
        (capGuards/<fund>__<investor>.v goes 0 -> 1 and stays 1 after the replay); one audit record 'inkind_payment_posted';
     4) a replay with a different amount is refused (already-exists) and changes nothing;
     5) a genuinely new requestId moves capGuards to v=2 (so the counter is shown to be sensitive, not stuck);
     6) an over-limit payment is refused with nothing written; two concurrent calls with one requestId still yield one record.

   Run (from tests/rules):  npm run test:emulator   — or directly:
     firebase emulators:exec --only firestore --project demo-test \
       "node ../../functions/test/in-kind-approval-chain.emulator.test.js" */
const assert = require('node:assert/strict');
const { loadIndexAgainstRealEmulator } = require('./load-index-with-real-emulator');

const FM = 'ik-fm@example.com', IH = 'ik-ih@example.com', FC = 'ik-fc@example.com', LG = 'ik-lg@example.com', OTHER = 'ik-other@example.com';
const FUND = 'IK-F1', INV = 'IK-INV1', ASSET = 'IK-A1', CMT = 'IK-CM1', REQ = 'IK-REQ1', APPROVAL = 'CA-IK-REQ1';
const GUARD = `${FUND}__${INV}`;
const COMMIT_SAR = 1000000, COMMIT_MINOR = COMMIT_SAR * 100, CAP_MINOR = COMMIT_MINOR;
const DOC_SHA = 'a'.repeat(64);

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`OK ${name}`); }
const auth = (email, extra) => ({ token: Object.assign({ email, email_verified: true }, extra || {}) });

(async () => {
  const { fns, db } = loadIndexAgainstRealEmulator();

  // ---- Fixture (Admin SDK, rules not involved): people, positions, fund, asset, investor, in-kind commitment ----
  const member = (email) => db.collection('team_members').doc(email).set({ expiresAt: null });
  const position = (email, positions) => db.collection('positionAssignments').doc(email).set({ active: true, positions, fundIds: [FUND] });
  await Promise.all([
    ...[FM, IH, FC, LG, OTHER].map(member),
    db.collection('team_roles').doc(FM).set({ role: 'fund_manager' }),
    position(FM, ['FM']), position(IH, ['IH']), position(FC, ['FC']), position(LG, ['LG']),
    db.collection('funds').doc(FUND).set({ name: 'TST in-kind fund', assetIds: [ASSET] }),
    db.collection('opportunities').doc(ASSET).set({ meta: { name: 'TST asset' } }),
    db.collection('investors').doc(INV).set({ name: 'TST investor' }),
    db.collection('commitments').doc(CMT).set({ fundId: FUND, investorId: INV, contributionType: 'in_kind', inKindAssetId: ASSET, commitmentAmount: COMMIT_SAR, reversalOfId: null }),
  ]);

  const data = async (col, id) => { const s = await db.collection(col).doc(id).get(); return s.exists ? s.data() : null; };
  const paidCalls = async () => (await db.collection('capitalCalls').where('linkedCommitmentId', '==', CMT).get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const guardV = async () => { const g = await data('capGuards', GUARD); return g ? g.v : 0; };
  const auditCount = async (action) => (await db.collection('approvalAudit').where('approvalId', '==', APPROVAL).where('action', '==', action).get()).size;
  const status = (email = FM) => fns.getInKindStatus({ auth: auth(email), data: { commitmentId: CMT } });
  const pay = (requestId, amount, email = FM, extra) => fns.postInKindContributionV2({ auth: auth(email, extra), data: { commitmentId: CMT, approvalRef: APPROVAL, requestId, amount } });
  const code = (c) => (e) => e.code === c;

  // ---- 1. Create the approval (FM) ----
  await test('createContributionApproval (FM): draft v1, key + audit written, capGuards untouched', async () => {
    assert.equal(await data('contributionApprovals', APPROVAL), null, 'fixture: no approval yet');
    assert.equal(await data('capGuards', GUARD), null, 'fixture: no capGuards yet');
    const r = await fns.createContributionApproval({ auth: auth(FM), data: { requestId: REQ, fundId: FUND, investorId: INV, assetId: ASSET, commitmentId: CMT,
      valueBasis: 'share_valuation', documentRef: { id: 'IK-DOC1', sha256: DOC_SHA }, shareValuation: COMMIT_SAR, agreedValue: COMMIT_SAR, capAmount: COMMIT_SAR } });
    assert.deepEqual({ ok: r.ok, id: r.id, replay: r.replay }, { ok: true, id: APPROVAL, replay: false });
    const a = await data('contributionApprovals', APPROVAL);
    assert.equal(a.status, 'draft'); assert.equal(a.approvalVersion, 1); assert.deepEqual(a.approvals, {});
    assert.equal(a.agreedValueMinor, COMMIT_MINOR); assert.equal(a.capMinor, CAP_MINOR); assert.equal(a.createdBy, FM);
    assert.match(a.termsHash, /^[0-9a-f]{64}$/);
    assert.ok(await data('contributionApprovalKeys', `${FUND}__${INV}__${ASSET}`), 'one approval per fund/investor/asset key');
    assert.equal(await auditCount('approval_created'), 1);
    assert.equal(await data('capGuards', GUARD), null, 'creating an approval does not touch capGuards');
    assert.equal((await paidCalls()).length, 0);
  });

  await test('getInKindStatus before approval: draft, cannot pay', async () => {
    const s = await status();
    assert.equal(s.state, 'draft'); assert.equal(s.canPay, false); assert.equal(s.maxNextPaymentMinor, 0);
    assert.equal(s.paidCommitmentMinor, 0); assert.equal(s.commitmentMinor, COMMIT_MINOR); assert.equal(s.approvalId, APPROVAL);
  });

  await test('a payment before the approvals are complete is refused; no capitalCall, no capGuards', async () => {
    await assert.rejects(pay('IK-PAY-EARLY', 1000), e => e.code === 'failed-precondition' && /Approvals are incomplete \(status draft\)/.test(e.message));
    assert.equal((await paidCalls()).length, 0); assert.equal(await data('capGuards', GUARD), null);
  });

  // ---- 2. IH approves the value ----
  await test('approveContributionValue: wrong position and stale hash are refused; IH succeeds -> value_approved', async () => {
    const a = await data('contributionApprovals', APPROVAL);
    const review = { id: APPROVAL, reviewedVersion: a.approvalVersion, reviewedTermsHash: a.termsHash };
    await assert.rejects(fns.approveContributionValue({ auth: auth(FC), data: review }), e => e.code === 'permission-denied' && /Requires position IH/.test(e.message));
    await assert.rejects(fns.approveContributionValue({ auth: auth(IH), data: { ...review, reviewedTermsHash: 'f'.repeat(64) } }), code('aborted'));
    assert.equal((await data('contributionApprovals', APPROVAL)).status, 'draft', 'refusals changed nothing');
    const r = await fns.approveContributionValue({ auth: auth(IH), data: review });
    assert.equal(r.ok, true);
    const b = await data('contributionApprovals', APPROVAL);
    assert.equal(b.status, 'value_approved'); assert.equal(b.approvals.cmt2.by, IH); assert.equal(b.approvals.cmt2.version, 1);
    assert.equal(await auditCount('cmt2_value_approved'), 1);
  });

  // ---- 3. FC and LG approve the transfer ----
  await test('approveInKindTransfer: FC then LG (two different people) -> active; same person twice is refused', async () => {
    const a = await data('contributionApprovals', APPROVAL);
    const review = (as) => ({ id: APPROVAL, as, reviewedVersion: a.approvalVersion, reviewedTermsHash: a.termsHash });
    await assert.rejects(fns.approveInKindTransfer({ auth: auth(LG), data: review('FC') }), e => e.code === 'permission-denied' && /Requires position FC/.test(e.message));
    await fns.approveInKindTransfer({ auth: auth(FC), data: review('FC') });
    let b = await data('contributionApprovals', APPROVAL);
    assert.equal(b.status, 'value_approved', 'one transfer approval is not enough'); assert.equal(b.approvals.inkind1_fc.by, FC);
    await assert.rejects(fns.approveInKindTransfer({ auth: auth(FC), data: review('FC') }), code('already-exists'));
    await fns.approveInKindTransfer({ auth: auth(LG), data: review('LG') });
    b = await data('contributionApprovals', APPROVAL);
    assert.equal(b.status, 'active'); assert.equal(b.approvals.inkind1_lg.by, LG);
    assert.equal(b.approvals.inkind1_fc.version, 1); assert.equal(b.approvals.inkind1_lg.version, 1);
    assert.equal(await auditCount('inkind1_fc_approved'), 1); assert.equal(await auditCount('inkind1_lg_approved'), 1);
    assert.equal(await data('capGuards', GUARD), null, 'approvals do not touch capGuards');
  });

  // ---- 4. getInKindStatus after approval ----
  await test('getInKindStatus after approval: active, canPay, nothing paid, full limits', async () => {
    const s = await status();
    assert.equal(s.state, 'active'); assert.equal(s.canPay, true); assert.equal(s.version, 1);
    assert.equal(s.paidCommitmentMinor, 0); assert.equal(s.paidTripleMinor, 0); assert.equal(s.payments.length, 0);
    assert.equal(s.remainingCommitmentMinor, COMMIT_MINOR); assert.equal(s.remainingCapMinor, CAP_MINOR);
    assert.equal(s.maxNextPaymentMinor, COMMIT_MINOR); assert.equal(s.capMinor, CAP_MINOR);
    assert.equal((await status(OTHER)).state, 'active', 'any active team member may read the status');
    await assert.rejects(fns.getInKindStatus({ auth: auth('ik-stranger@example.com'), data: { commitmentId: CMT } }), code('permission-denied'));
  });

  await test('payment readiness follows fund asset linkage while approval remains active', async () => {
    const fund = db.collection('funds').doc(FUND);
    await fund.update({ assetIds: [] });

    const blocked = await status();
    assert.equal(blocked.state, 'active');
    assert.equal(blocked.canPay, false);
    assert.equal(blocked.maxNextPaymentMinor, 0);
    assert.equal(blocked.reasonCode, 'ASSET_NOT_LINKED');
    assert.equal(blocked.remainingCommitmentMinor, COMMIT_MINOR);
    assert.equal(blocked.remainingCapMinor, CAP_MINOR);

    await assert.rejects(
      pay('IK-PAY-UNLINKED', 1),
      (error) => error.code === 'failed-precondition' && /no longer linked/.test(error.message)
    );
    assert.equal((await paidCalls()).length, 0);
    assert.equal(await data('capGuards', GUARD), null);

    await fund.update({ assetIds: [ASSET] });
    const restored = await status();
    assert.equal(restored.state, 'active');
    assert.equal(restored.canPay, true);
    assert.equal(restored.maxNextPaymentMinor, Math.min(COMMIT_MINOR, CAP_MINOR));
    assert.equal(restored.reasonCode, null);
  });

  // ---- 5. Pay twice with the same requestId ----
  const PAY1_SAR = 400000, PAY1_MINOR = PAY1_SAR * 100;
  let firstId;
  await test('postInKindContributionV2 guards: unverified e-mail, no approvalRef and non-FM are refused; nothing written', async () => {
    await assert.rejects(pay('IK-PAY-1', PAY1_SAR, FM, { email_verified: false }), e => e.code === 'permission-denied' && /not verified/.test(e.message));
    await assert.rejects(fns.postInKindContributionV2({ auth: auth(FM), data: { commitmentId: CMT, requestId: 'IK-PAY-1', amount: PAY1_SAR } }), e => e.code === 'failed-precondition' && /MANUAL_REVIEW/.test(e.message));
    await assert.rejects(pay('IK-PAY-1', PAY1_SAR, OTHER), code('permission-denied'));
    assert.equal((await paidCalls()).length, 0); assert.equal(await data('capGuards', GUARD), null);
  });

  await test('first post (requestId IK-PAY-1): one paid capitalCall, capGuards v=1, one audit record', async () => {
    assert.equal(await guardV(), 0);
    const r = await pay('IK-PAY-1', PAY1_SAR);
    firstId = r.id;
    assert.equal(r.ok, true); assert.equal(r.replay, false); assert.equal(r.existed, false); assert.equal(r.amountMinor, PAY1_MINOR);
    assert.equal(r.remainingCommitmentMinor, COMMIT_MINOR - PAY1_MINOR); assert.equal(r.remainingCapMinor, CAP_MINOR - PAY1_MINOR);
    const calls = await paidCalls();
    assert.equal(calls.length, 1); assert.equal(calls[0].id, firstId); assert.match(firstId, /^LK-IK-CM1-[0-9a-f]{24}$/);
    assert.equal(calls[0].status, 'paid'); assert.equal(calls[0].amount, PAY1_SAR); assert.equal(calls[0].callNumber, 1);
    assert.equal(calls[0].approvalRef, APPROVAL); assert.equal(calls[0].inKindAssetId, ASSET); assert.equal(calls[0].createdBy, FM); assert.equal(calls[0].reversalOfId, null);
    // D7 exception E1 (documented): the in-kind payment is created already 'paid' in ONE server transaction under an approved
    // approvalRef; approvedBy/approvedAt record the POSTING actor and creation time (not the approval-chain approvers, which live in approvalAudit).
    assert.equal(calls[0].approvedBy, FM, 'E1: in-kind stamp = posting actor');
    assert.match(calls[0].approvedAt, /^\d{4}-\d{2}-\d{2}T/, 'E1: ISO datetime');
    assert.equal(await guardV(), 1, 'capGuards bumped exactly once by the first post');
    assert.equal(await auditCount('inkind_payment_posted'), 1);
  });

  await test('second post, SAME requestId and payload: replay -> still ONE capitalCall, capGuards still v=1, still ONE audit record', async () => {
    const r = await pay('IK-PAY-1', PAY1_SAR);
    assert.equal(r.ok, true); assert.equal(r.replay, true); assert.equal(r.existed, true); assert.equal(r.id, firstId, 'replay returns the original record id');
    const calls = await paidCalls();
    assert.equal(calls.length, 1, 'exactly one in-kind record for the commitment');
    assert.equal(calls[0].id, firstId); assert.equal(calls[0].amount, PAY1_SAR); assert.equal(calls[0].callNumber, 1);
    assert.equal(await guardV(), 1, 'capGuards NOT bumped again by the replay');
    assert.equal(await auditCount('inkind_payment_posted'), 1, 'no second audit record');
    const s = await status();
    assert.equal(s.paidCommitmentMinor, PAY1_MINOR); assert.equal(s.payments.length, 1); assert.equal(s.payments[0].id, firstId);
    assert.equal(s.remainingCommitmentMinor, COMMIT_MINOR - PAY1_MINOR); assert.equal(s.remainingCapMinor, CAP_MINOR - PAY1_MINOR);
    assert.equal(s.paidTripleMinor, PAY1_MINOR);
  });

  await test('same requestId with a DIFFERENT amount is refused (already-exists); nothing changes', async () => {
    await assert.rejects(pay('IK-PAY-1', PAY1_SAR + 1), code('already-exists'));
    const calls = await paidCalls();
    assert.equal(calls.length, 1); assert.equal(calls[0].amount, PAY1_SAR); assert.equal(await guardV(), 1); assert.equal(await auditCount('inkind_payment_posted'), 1);
  });

  // ---- 6. Controls: the counter and the limits are live, not vacuous ----
  await test('control: a NEW requestId posts a second record and moves capGuards to v=2', async () => {
    const r = await pay('IK-PAY-2', 100000);
    assert.equal(r.replay, false); assert.notEqual(r.id, firstId);
    const calls = (await paidCalls()).sort((a, b) => a.callNumber - b.callNumber);
    assert.equal(calls.length, 2); assert.deepEqual(calls.map(c => c.callNumber), [1, 2]); assert.equal(await guardV(), 2);
    assert.equal(await auditCount('inkind_payment_posted'), 2);
    assert.equal((await status()).paidCommitmentMinor, 50000000);
  });

  await test('control: a payment above the remaining commitment is refused; nothing written, capGuards unchanged', async () => {
    await assert.rejects(pay('IK-PAY-OVER', 500001), e => e.code === 'failed-precondition' && /COMMITMENT_REMAINING_EXCEEDED/.test(e.message));
    assert.equal((await paidCalls()).length, 2); assert.equal(await guardV(), 2);
  });

  await test('two CONCURRENT calls with one requestId: exactly one record, capGuards +1, one replay flag', async () => {
    const [x, y] = await Promise.all([pay('IK-PAY-3', 100000), pay('IK-PAY-3', 100000)]);
    assert.equal(x.id, y.id); assert.deepEqual([x.replay, y.replay].sort(), [false, true]);
    assert.equal((await paidCalls()).length, 3); assert.equal(await guardV(), 3); assert.equal(await auditCount('inkind_payment_posted'), 3);
    const s = await status();
    assert.equal(s.paidCommitmentMinor, 60000000); assert.equal(s.remainingCommitmentMinor, 40000000); assert.equal(s.remainingCapMinor, 40000000);
  });

  // ---- 7. Characterization (D7 review): reverse an in-kind payment through reverseTransaction ----
  // Proves from stored data: original kept unchanged, a separate reversal entry is added, the reversal is NOT linked by
  // linkedCommitmentId (reverseTransaction nulls it) yet the in-kind ledger nets it by reversalOfId, so the commitment balance
  // and the cap return, and the same payment cannot be reversed twice.
  await test('reverseTransaction on an in-kind payment: original kept, reversal added, balance and cap return, no double reversal', async () => {
    const before = await status();
    assert.equal(before.paidCommitmentMinor, 60000000);
    const orig = await data('capitalCalls', firstId);
    const r = await fns.reverseTransaction({ auth: auth(FM), data: { kind: 'capitalCall', id: firstId, notes: 'D7 characterization' } });
    assert.equal(r.ok, true);
    const origAfter = await data('capitalCalls', firstId);
    assert.deepEqual(origAfter, orig, 'the original record is untouched');
    const rev = await data('capitalCalls', r.id);
    assert.equal(rev.reversalOfId, firstId); assert.equal(rev.amount, -PAY1_SAR); assert.equal(rev.status, 'paid');
    assert.equal(rev.linkedCommitmentId, null, 'reverseTransaction does not re-link the reversal to the commitment');
    assert.equal(rev.inKindAssetId, ASSET); assert.equal(rev.approvalRef, APPROVAL);
    assert.equal(rev.approvedBy, orig.approvedBy, 'current behaviour: reversal inherits the original stamp (reversal stamp policy reviewed separately)');
    assert.equal((await paidCalls()).length, 3, 'linked originals still counted by linkedCommitmentId: 3');
    const after = await status();
    assert.equal(after.paidCommitmentMinor, 60000000 - PAY1_MINOR, 'netted by reversalOfId: paid falls by the reversed payment');
    assert.equal(after.remainingCommitmentMinor, 40000000 + PAY1_MINOR);
    assert.equal(after.remainingCapMinor, 40000000 + PAY1_MINOR);
    assert.equal(after.payments.find(p => p.id === firstId).reversed, true);
    await assert.rejects(fns.reverseTransaction({ auth: auth(FM), data: { kind: 'capitalCall', id: firstId } }), code('failed-precondition'));
    await assert.rejects(fns.reverseTransaction({ auth: auth(FM), data: { kind: 'capitalCall', id: r.id } }), code('failed-precondition'));
  });

  await test('after the reversal the freed balance is payable again and the new limit is enforced', async () => {
    await assert.rejects(pay('IK-PAY-OVER2', 800001), e => e.code === 'failed-precondition' && /COMMITMENT_REMAINING_EXCEEDED/.test(e.message));
    const ok = await pay('IK-PAY-4', 800000);
    assert.equal(ok.replay, false);
    assert.equal((await status()).paidCommitmentMinor, COMMIT_MINOR, 'the freed 400,000 plus the 400,000 never used: commitment fully paid');
    assert.equal((await status()).remainingCommitmentMinor, 0);
  });

  // ---- D7 on the REAL emulator: shared acceptance matrix (tests/fixtures/d7-capital-call-matrix.json) + full cash lifecycle ----
  const D7M = require('../../tests/fixtures/d7-capital-call-matrix.json');
  const d7Payload = (c) => { const o = Object.assign({}, D7M.base, { fundId: FUND, investorId: INV }, c.patch); (c.remove || []).forEach((k) => delete o[k]); return o; };
  const cashCount = async () => (await db.collection('capitalCalls').where('fundId', '==', FUND).where('linkedCommitmentId', '==', null).get()).size;
  for (const c of D7M.cases) {
    await test('D7-M ' + c.id + ' on the emulator (server: ' + c.server + ')', async () => {
      const before = await cashCount();
      if (c.server === 'reject') {
        await assert.rejects(fns.postCapitalCall({ auth: auth(FM), data: d7Payload(c) }), e => e.code === 'invalid-argument');
        assert.equal(await cashCount(), before, 'nothing written on refusal');
      } else {
        const r = await fns.postCapitalCall({ auth: auth(FM), data: d7Payload(c) });
        const rec = await data('capitalCalls', r.id);
        assert.equal(rec.status, 'pending'); assert.equal(rec.approvedBy, null); assert.equal(rec.approvedAt, null); assert.equal(rec.createdBy, FM);
        if (c.id === 'UNKNOWN-FIELD') { assert.equal(rec.currency, undefined); assert.deepEqual(r.ignoredFields, ['currency']); }
        assert.equal(await cashCount(), before + 1);
      }
    });
  }
  // Dedicated cash fund/investor/commitment so the cap check at payment time is exercised on real data.
  const CF = 'D7-F1', CI = 'D7-INV1';
  await db.collection('commitments').doc('D7-CM1').set({ fundId: CF, investorId: CI, contributionType: 'cash', commitmentAmount: 100000, reversalOfId: null });
  const cashPayload = (n, amount) => d7Payload({ patch: { fundId: CF, investorId: CI, callNumber: n, amount }, remove: [] });
  await test('D7 lifecycle (emulator): pending has no stamp; pending->waived and pending->paid are refused; approved is stamped by the server; waived keeps that stamp', async () => {
    const r = await fns.postCapitalCall({ auth: auth(FM), data: cashPayload(77, 1000) });
    const id = r.id;
    assert.equal((await data('capitalCalls', id)).approvedBy, null);
    for (const toStatus of ['waived', 'paid']) {
      await assert.rejects(fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id, toStatus } }), e => e.code === 'failed-precondition');
    }
    const still = await data('capitalCalls', id);
    assert.equal(still.status, 'pending'); assert.equal(still.approvedBy, null); assert.equal(still.approvedAt, null);
    await fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id, toStatus: 'approved', approvedBy: 'forged@x.com', approvedAt: '1999-01-01' } });
    const appr = await data('capitalCalls', id);
    assert.equal(appr.status, 'approved'); assert.equal(appr.approvedBy, FM); assert.match(appr.approvedAt, /^\d{4}-\d{2}-\d{2}T/);
    await fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id, toStatus: 'waived' } });
    const w = await data('capitalCalls', id);
    assert.equal(w.status, 'waived'); assert.equal(w.approvedBy, appr.approvedBy); assert.equal(w.approvedAt, appr.approvedAt);
  });
  let cashPaidId = null;
  await test('D7 lifecycle (emulator): approved -> paid keeps the stamp and the cap is enforced at payment time', async () => {
    const r = await fns.postCapitalCall({ auth: auth(FM), data: cashPayload(78, 60000) });
    cashPaidId = r.id;
    await fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id: r.id, toStatus: 'approved' } });
    const appr = await data('capitalCalls', r.id);
    await fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id: r.id, toStatus: 'paid' } });
    const paid = await data('capitalCalls', r.id);
    assert.equal(paid.status, 'paid'); assert.equal(paid.approvedBy, appr.approvedBy); assert.equal(paid.approvedAt, appr.approvedAt);
    const over = await fns.postCapitalCall({ auth: auth(FM), data: cashPayload(79, 50000) });
    await fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id: over.id, toStatus: 'approved' } });
    await assert.rejects(fns.transitionLedgerRecord({ auth: auth(FM), data: { kind: 'capitalCall', id: over.id, toStatus: 'paid' } }), e => e.code === 'failed-precondition' && /exceeds investor commitment/.test(e.message));
    assert.equal((await data('capitalCalls', over.id)).status, 'approved', 'refused payment leaves the call approved');
  });
  await test('D7 reversal (emulator, cash): original untouched; reversal is a separate entry (stamp inherited - reversal stamp policy is out of D7 scope); double reversal refused', async () => {
    const orig = await data('capitalCalls', cashPaidId);
    const rv = await fns.reverseTransaction({ auth: auth(FM), data: { kind: 'capitalCall', id: cashPaidId, notes: 'D7 final review' } });
    assert.deepEqual(await data('capitalCalls', cashPaidId), orig, 'original record untouched');
    const rev = await data('capitalCalls', rv.id);
    assert.equal(rev.reversalOfId, cashPaidId); assert.equal(rev.amount, -60000); assert.equal(rev.status, 'paid'); assert.equal(rev.approvedBy, orig.approvedBy);
    await assert.rejects(fns.reverseTransaction({ auth: auth(FM), data: { kind: 'capitalCall', id: cashPaidId, notes: 'again' } }), e => e.code === 'failed-precondition');
  });

  // Test hygiene (measured, see the D7 review): the last step above is a REFUSED transaction (double reversal). If the process exits right
  // after it, the emulator can keep that transaction's read locks until its own timeout and the NEXT test file in the chained run fails with
  // 'ABORTED: Transaction lock timeout' (in-kind-cap-change, A7). Measured on this tree: without any wait the chained pair failed 3/3; with the
  // refused step removed 3/3 passed; with an explicit client terminate() (no sleep) 3/3 passed; a fixed 2.5 s sleep passed in the earlier bisection (not re-measured 3x). So the wait is
  // test-process teardown, not a product retry, and terminate() is the deterministic form of it. Root cause inside the emulator is not proven.
  await require('firebase-admin/firestore').getFirestore().terminate();
  console.log(`\nALL PASSED (${passed} in-kind approval chain checks, real Firestore emulator)`);
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });

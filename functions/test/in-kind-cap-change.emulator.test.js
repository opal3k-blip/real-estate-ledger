'use strict';
/* In-kind approval CHANGES (cmt.4) on the REAL Firestore emulator: proposeCapChange and approveCapChange
   (functions/contribution-approvals.js). Each scenario builds its own investor / asset / commitment and drives a
   real approval to `active` through the callables, then exercises the change path.

   What is proved from the stored data:
     A  cap-only change: propose validation + permissions (nothing written on refusal), pending record and audit,
        replay of the same requestId (one record, one audit) and conflicting payload, approval by IH then FC applies it:
        version 2, FC/LG transfer approvals voided (old version kept under versions/1), capGuards +1, status
        value_approved until FC and LG approve v2; a pending proposal does not block payments; payments resume after v2.
     B  value rise on the share_valuation basis: the commitment is rewritten server-side, and the change participants
        cannot approve the resulting transfer (TRANSFER_REVIEWER_CONFLICT) while two other people can.
     C  value decrease below what was paid after the proposal: the applying approval fails and rolls back completely.
     D  documented_agreement above the share valuation: IH must accept explicitly; the acceptance is recorded.
     E  two pending changes on one version: the first applied supersedes the second (aborted, nothing written); the
        proposer cannot approve its own change.
     F  IH and FC approving at the same moment: exactly one version bump.

   Run (from tests/rules):  npm run test:emulator   — or directly:
     firebase emulators:exec --only firestore --project demo-test \
       "node ../../functions/test/in-kind-cap-change.emulator.test.js" */
const assert = require('node:assert/strict');
const { loadIndexAgainstRealEmulator } = require('./load-index-with-real-emulator');
const { FieldValue } = require('firebase-admin/firestore');

const FM = 'cc-fm@example.com', IH = 'cc-ih@example.com', FC = 'cc-fc@example.com', LG = 'cc-lg@example.com';
const FC2 = 'cc-fc2@example.com', LG2 = 'cc-lg2@example.com', DUAL = 'cc-dual@example.com', OTHER = 'cc-other@example.com', OUT = 'cc-out@example.com';
const FUND = 'CC-F1', OTHER_FUND = 'CC-F-OTHER';
const SAR = (n) => n * 100;
const sha = (c) => c.repeat(64);

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`OK ${name}`); }
const auth = (email) => ({ token: { email, email_verified: true } });
const code = (c, re) => (e) => e.code === c && (!re || re.test(e.message));

(async () => {
  const { fns, db } = loadIndexAgainstRealEmulator();
  const member = (email) => db.collection('team_members').doc(email).set({ expiresAt: null });
  const position = (email, positions, fundIds = [FUND]) => db.collection('positionAssignments').doc(email).set({ active: true, positions, fundIds });
  await Promise.all([
    ...[FM, IH, FC, LG, FC2, LG2, DUAL, OTHER, OUT].map(member),
    db.collection('team_roles').doc(FM).set({ role: 'fund_manager' }),
    position(FM, ['FM']), position(IH, ['IH']), position(FC, ['FC']), position(LG, ['LG']), position(FC2, ['FC']), position(LG2, ['LG']),
    position(DUAL, ['FM', 'IH']), position(OUT, ['FM', 'IH', 'FC'], [OTHER_FUND]),
    db.collection('funds').doc(FUND).set({ name: 'TST cap-change fund', assetIds: [] }),
  ]);

  const data = async (col, id) => { const s = await db.collection(col).doc(id).get(); return s.exists ? s.data() : null; };
  const sub = async (col, id, subcol, sid) => { const s = await db.collection(col).doc(id).collection(subcol).doc(sid).get(); return s.exists ? s.data() : null; };

  // A real approval driven to `active` (cmt2 by IH, inkind1 by FC and LG) through the callables.
  let seq = 0;
  async function scenario({ cap = 1000000, agreed = 1000000, share = agreed, basis = 'share_valuation' } = {}) {
    const k = ++seq;
    const s = { k, inv: `CC-INV${k}`, asset: `CC-A${k}`, cmt: `CC-CM${k}`, req: `CC-REQ${k}` }; s.approval = `CA-${s.req}`; s.guard = `${FUND}__${s.inv}`;
    await Promise.all([
      db.collection('opportunities').doc(s.asset).set({ meta: { name: `TST asset ${k}` } }),
      db.collection('investors').doc(s.inv).set({ name: `TST investor ${k}` }),
      db.collection('commitments').doc(s.cmt).set({ fundId: FUND, investorId: s.inv, contributionType: 'in_kind', inKindAssetId: s.asset, commitmentAmount: agreed, reversalOfId: null }),
      db.collection('funds').doc(FUND).update({ assetIds: FieldValue.arrayUnion(s.asset) }),
    ]);
    await fns.createContributionApproval({ auth: auth(FM), data: { requestId: s.req, fundId: FUND, investorId: s.inv, assetId: s.asset, commitmentId: s.cmt, valueBasis: basis,
      documentRef: { id: `CC-DOC${k}`, sha256: sha('a') }, shareValuation: share, agreedValue: agreed, capAmount: cap } });
    await transferApprovals(s, 1, IH, FC, LG, true);
    assert.equal((await data('contributionApprovals', s.approval)).status, 'active', 'scenario fixture: approval is active');
    return s;
  }
  async function transferApprovals(s, version, fcEmail, fc, lg, withValue) {
    const a = await data('contributionApprovals', s.approval);
    assert.equal(a.approvalVersion, version);
    const review = { id: s.approval, reviewedVersion: a.approvalVersion, reviewedTermsHash: a.termsHash };
    if (withValue) await fns.approveContributionValue({ auth: auth(fcEmail), data: review });
    await fns.approveInKindTransfer({ auth: auth(fc), data: { ...review, as: 'FC' } });
    await fns.approveInKindTransfer({ auth: auth(lg), data: { ...review, as: 'LG' } });
  }

  const propose = (s, over, email = FM, version = 1) => fns.proposeCapChange({ auth: auth(email), data: { id: s.approval, reviewedVersion: version, reason: 'TST cap change', ...over } });
  const approveChange = async (email, changeId, as, extra) => {
    const c = await data('capChanges', changeId);
    return fns.approveCapChange({ auth: auth(email), data: { changeId, as, reviewedChangeHash: c.changeHash, ...extra } });
  };
  const changeCount = async (s) => (await db.collection('capChanges').where('approvalId', '==', s.approval).get()).size;
  const auditCount = async (s, action) => (await db.collection('approvalAudit').where('approvalId', '==', s.approval).where('action', '==', action).get()).size;
  const audits = async (s, action) => (await db.collection('approvalAudit').where('approvalId', '==', s.approval).where('action', '==', action).get()).docs.map(d => d.data());
  const guardV = async (s) => { const g = await data('capGuards', s.guard); return g ? g.v : 0; };
  const status = (s) => fns.getInKindStatus({ auth: auth(FM), data: { commitmentId: s.cmt } });
  const pay = (s, requestId, amount) => fns.postInKindContributionV2({ auth: auth(FM), data: { commitmentId: s.cmt, approvalRef: s.approval, requestId, amount } });
  const nothingWritten = async (s, label) => { assert.equal(await changeCount(s), 0, `${label}: no capChanges record`); assert.equal(await auditCount(s, 'cmt4_cap_change_proposed'), 0, `${label}: no proposal audit`); };

  // ================= A: cap-only change =================
  const A = await scenario();
  let aChangeId, aOldHash;

  await test('A1 proposeCapChange refusals: arguments, cap rules, stale review, positions, scope, missing approval — nothing is written', async () => {
    aOldHash = (await data('contributionApprovals', A.approval)).termsHash;
    const r = (over, email, version) => propose(A, { requestId: 'CC-CH-REJ', newCapAmount: 1500000, ...over }, email, version);
    await assert.rejects(r({ reason: 'abc' }), code('invalid-argument', /reason/));
    await assert.rejects(r({ newCapAmount: undefined }), code('invalid-argument', /newCapAmount/));
    await assert.rejects(r({ requestId: 'a/b' }), code('invalid-argument'));
    await assert.rejects(r({ newShareValuation: 1500000 }), code('invalid-argument', /only meaningful together with newAgreedValue/));
    await assert.rejects(r({ newAgreedValue: 1500000 }), code('invalid-argument', /supporting document/));
    await assert.rejects(r({ newCapAmount: 900000 }), code('failed-precondition', /cap must cover the agreed value/));
    await assert.rejects(r({ newCapAmount: 1000000 }), code('failed-precondition', /equals the current cap/));
    await assert.rejects(r({}, FM, 7), code('aborted', /Stale review/));
    await assert.rejects(r({}, IH), code('permission-denied', /Requires position FM/));
    await assert.rejects(r({}, OUT), code('permission-denied', /Outside fund scope/));
    await assert.rejects(r({}, OTHER), code('permission-denied', /No valid active position assignment/));
    await assert.rejects(fns.proposeCapChange({ auth: auth(FM), data: { id: 'CA-NOPE', requestId: 'CC-CH-REJ', reviewedVersion: 1, reason: 'TST cap change', newCapAmount: 1500000 } }), code('not-found'));
    await nothingWritten(A, 'A1');
    const a = await data('contributionApprovals', A.approval);
    assert.equal(a.approvalVersion, 1); assert.equal(a.capMinor, SAR(1000000)); assert.equal(a.status, 'active');
  });

  await test('A2 proposeCapChange: pending record bound to version 1 and its terms hash, audit written, approval untouched', async () => {
    const r = await propose(A, { requestId: 'CC-CH-A1', newCapAmount: 1500000 });
    aChangeId = r.id;
    assert.deepEqual({ ok: r.ok, id: r.id, replay: r.replay }, { ok: true, id: 'CH-CC-CH-A1', replay: false });
    const c = await data('capChanges', aChangeId);
    assert.equal(c.status, 'pending'); assert.deepEqual(c.approvals, {}); assert.equal(c.approvalId, A.approval);
    assert.equal(c.fromVersion, 1); assert.equal(c.fromTermsHash, aOldHash); assert.equal(c.fromCapMinor, SAR(1000000)); assert.equal(c.toCapMinor, SAR(1500000));
    assert.equal(c.proposedBy, FM); assert.equal(c.fundId, FUND); assert.equal(c.investorId, A.inv); assert.equal(c.assetId, A.asset);
    assert.match(c.changeHash, /^[0-9a-f]{64}$/); assert.equal('toAgreedMinor' in c, false, 'a cap-only change carries no value fields');
    const a = await data('contributionApprovals', A.approval);
    assert.equal(a.approvalVersion, 1); assert.equal(a.capMinor, SAR(1000000)); assert.equal(a.status, 'active'); assert.equal(a.termsHash, aOldHash);
    assert.equal(await auditCount(A, 'cmt4_cap_change_proposed'), 1);
    const [au] = await audits(A, 'cmt4_cap_change_proposed');
    assert.equal(au.actor, FM); assert.equal(au.changeId, aChangeId); assert.equal(au.detail.fromCapMinor, SAR(1000000)); assert.equal(au.detail.toCapMinor, SAR(1500000)); assert.equal(au.detail.changeHash, c.changeHash);
  });

  await test('A3 replay: same requestId and payload -> same record, one change, one audit; different payload -> already-exists', async () => {
    const r = await propose(A, { requestId: 'CC-CH-A1', newCapAmount: 1500000 });
    assert.equal(r.ok, true); assert.equal(r.replay, true); assert.equal(r.id, aChangeId);
    assert.equal(await changeCount(A), 1); assert.equal(await auditCount(A, 'cmt4_cap_change_proposed'), 1);
    await assert.rejects(propose(A, { requestId: 'CC-CH-A1', newCapAmount: 1600000 }), code('already-exists'));
    assert.equal(await changeCount(A), 1); assert.equal((await data('capChanges', aChangeId)).toCapMinor, SAR(1500000));
  });

  await test('A4 approveCapChange refusals: arguments, positions, stale hash, missing change — nothing changes', async () => {
    const c0 = JSON.stringify(await data('capChanges', aChangeId));
    const hash = (await data('capChanges', aChangeId)).changeHash;
    await assert.rejects(fns.approveCapChange({ auth: auth(IH), data: { changeId: aChangeId, as: 'LG', reviewedChangeHash: hash } }), code('invalid-argument'));
    await assert.rejects(fns.approveCapChange({ auth: auth(IH), data: { changeId: '', as: 'IH', reviewedChangeHash: hash } }), code('invalid-argument'));
    await assert.rejects(fns.approveCapChange({ auth: auth(IH), data: { changeId: 'CH-NOPE', as: 'IH', reviewedChangeHash: hash } }), code('not-found'));
    await assert.rejects(approveChange(FC, aChangeId, 'IH'), code('permission-denied', /Requires position IH/));
    await assert.rejects(approveChange(IH, aChangeId, 'FC'), code('permission-denied', /Requires position FC/));
    await assert.rejects(approveChange(OUT, aChangeId, 'IH'), code('permission-denied', /Outside fund scope/));
    await assert.rejects(fns.approveCapChange({ auth: auth(IH), data: { changeId: aChangeId, as: 'IH', reviewedChangeHash: 'f'.repeat(64) } }), code('aborted', /change hash mismatch/));
    assert.equal(JSON.stringify(await data('capChanges', aChangeId)), c0, 'the change record is byte-for-byte unchanged');
    assert.equal(await auditCount(A, 'cmt4_cap_change_approved'), 0);
  });

  await test('A5 first approval (IH) is recorded but does not apply; a pending proposal does not block payments; duplicate approval is refused', async () => {
    const r = await approveChange(IH, aChangeId, 'IH'); assert.equal(r.ok, true);
    const c = await data('capChanges', aChangeId);
    assert.equal(c.status, 'pending'); assert.equal(c.approvals.ih.by, IH); assert.equal(c.approvals.fc, undefined); assert.equal(c.approvals.ih.acceptedAboveValuation, false);
    const a = await data('contributionApprovals', A.approval);
    assert.equal(a.approvalVersion, 1); assert.equal(a.capMinor, SAR(1000000)); assert.equal(a.status, 'active');
    assert.equal(await guardV(A), 0, 'capGuards untouched by a first approval');
    const [au] = await audits(A, 'cmt4_cap_change_approved'); assert.deepEqual({ as: au.detail.as, applied: au.detail.applied, actor: au.actor }, { as: 'IH', applied: false, actor: IH });
    const s = await status(A); assert.equal(s.state, 'active'); assert.equal(s.canPay, true, 'old terms stay valid while the change is pending');
    await assert.rejects(approveChange(IH, aChangeId, 'IH'), code('already-exists', /IH has already approved/));
    assert.equal(await changeCount(A), 1);
  });

  await test('A6 second approval (FC) applies: version 2, old version kept, FC/LG approvals voided, capGuards +1, audit with voided approvals', async () => {
    const r = await approveChange(FC, aChangeId, 'FC'); assert.equal(r.ok, true);
    const c = await data('capChanges', aChangeId);
    assert.equal(c.status, 'applied'); assert.equal(c.toVersion, 2); assert.equal(c.approvals.fc.by, FC); assert.equal(typeof c.appliedAt, 'string');
    const a = await data('contributionApprovals', A.approval);
    assert.equal(a.approvalVersion, 2); assert.equal(a.capMinor, SAR(1500000)); assert.equal(a.status, 'value_approved');
    assert.notEqual(a.termsHash, aOldHash); assert.equal(a.termsHash, c.toTermsHash);
    assert.deepEqual(Object.keys(a.approvals), ['cmt2'], 'only the carried IH approval remains');
    assert.deepEqual({ by: a.approvals.cmt2.by, version: a.approvals.cmt2.version, via: a.approvals.cmt2.via, changeId: a.approvals.cmt2.changeId }, { by: IH, version: 2, via: 'cmt4', changeId: aChangeId });
    const v1 = await sub('contributionApprovals', A.approval, 'versions', '1');
    assert.equal(v1.version, 1); assert.equal(v1.capMinor, SAR(1000000)); assert.equal(v1.status, 'active'); assert.equal(v1.termsHash, aOldHash); assert.equal(v1.supersededByChange, aChangeId);
    assert.ok(v1.approvals.cmt2 && v1.approvals.inkind1_fc && v1.approvals.inkind1_lg, 'the old version keeps the approvals it had');
    assert.equal(await sub('contributionApprovals', A.approval, 'versions', '2'), null, 'the live version is not copied');
    assert.equal(await guardV(A), 1, 'applying a change bumps capGuards exactly once');
    const cm = await data('commitments', A.cmt); assert.equal(cm.commitmentAmount, 1000000); assert.equal(cm.valueChangedByApproval, undefined);
    assert.equal(await auditCount(A, 'cmt4_cap_change_applied'), 1);
    const [au] = await audits(A, 'cmt4_cap_change_applied');
    assert.deepEqual(au.detail.voidedTransferApprovals, ['inkind1_fc', 'inkind1_lg']); assert.equal(au.detail.commitmentUpdated, false);
    assert.equal(au.detail.fromVersion, 1); assert.equal(au.version, 2); assert.equal(au.detail.toCapMinor, SAR(1500000)); assert.equal(au.detail.fromCapMinor, SAR(1000000));
    await assert.rejects(approveChange(FC, aChangeId, 'FC'), code('failed-precondition', /Change is applied/));
  });

  await test('A7 after the change: payments are blocked until FC and LG approve version 2; then they resume under the new cap', async () => {
    const s0 = await status(A);
    assert.equal(s0.state, 'value_approved'); assert.equal(s0.canPay, false); assert.equal(s0.version, 2); assert.equal(s0.capMinor, SAR(1500000));
    await assert.rejects(pay(A, 'CC-PAY-A1', 1000), code('failed-precondition', /Approvals are incomplete \(status value_approved\)/));
    const a = await data('contributionApprovals', A.approval);
    await assert.rejects(fns.approveInKindTransfer({ auth: auth(FC), data: { id: A.approval, as: 'FC', reviewedVersion: 1, reviewedTermsHash: aOldHash } }), code('aborted', /Stale review/));
    await transferApprovals(A, 2, IH, FC, LG, false);
    const b = await data('contributionApprovals', A.approval);
    assert.equal(b.status, 'active'); assert.equal(b.approvals.inkind1_fc.version, 2); assert.equal(b.approvals.inkind1_lg.version, 2); assert.equal(b.termsHash, a.termsHash);
    const s1 = await status(A);
    assert.equal(s1.state, 'active'); assert.equal(s1.canPay, true); assert.equal(s1.remainingCapMinor, SAR(1500000)); assert.equal(s1.maxNextPaymentMinor, SAR(1000000));
    const p = await pay(A, 'CC-PAY-A1', 1000000);
    assert.equal(p.replay, false); assert.equal(p.remainingCommitmentMinor, 0); assert.equal(p.remainingCapMinor, SAR(500000));
    assert.equal(await guardV(A), 2, 'one bump from the change, one from the payment');
  });

  // ================= B: value rise on the share_valuation basis =================
  const B = await scenario();
  let bChangeId;
  await test('B1 value change refusals: cap below value, share mismatch, zero value, missing document — nothing written', async () => {
    const doc = { id: 'CC-DOC-B2', sha256: sha('b') };
    await assert.rejects(propose(B, { requestId: 'CC-CH-BREJ', newAgreedValue: 1200000, newCapAmount: 1100000, documentRef: doc }), code('failed-precondition', /cap must cover the agreed value/));
    await assert.rejects(propose(B, { requestId: 'CC-CH-BREJ', newAgreedValue: 1200000, newShareValuation: 1100000, newCapAmount: 1200000, documentRef: doc }), code('failed-precondition', /agreed value must equal the approved share valuation/));
    await assert.rejects(propose(B, { requestId: 'CC-CH-BREJ', newAgreedValue: 0, newCapAmount: 1200000, documentRef: doc }), code('invalid-argument', /newAgreedValue must be positive/));
    await assert.rejects(propose(B, { requestId: 'CC-CH-BREJ', newAgreedValue: 1200000, newCapAmount: 1200000, documentRef: { id: 'x', sha256: 'nothex' } }), code('invalid-argument', /64-hex sha256/));
    await nothingWritten(B, 'B1');
  });
  await test('B2 value rise proposed and applied (IH then FC): approval, commitment and audit all carry the new value', async () => {
    const r = await propose(B, { requestId: 'CC-CH-B1', newAgreedValue: 1200000, newCapAmount: 1200000, documentRef: { id: 'CC-DOC-B2', sha256: sha('b') } });
    bChangeId = r.id;
    const c = await data('capChanges', bChangeId);
    assert.equal(c.status, 'pending'); assert.equal(c.fromAgreedMinor, SAR(1000000)); assert.equal(c.toAgreedMinor, SAR(1200000)); assert.equal(c.toShareMinor, SAR(1200000));
    assert.deepEqual(c.toDocumentRef, { id: 'CC-DOC-B2', sha256: sha('b') }); assert.equal(c.toAboveValuation, false);
    await approveChange(IH, bChangeId, 'IH'); await approveChange(FC, bChangeId, 'FC');
    const a = await data('contributionApprovals', B.approval);
    assert.equal(a.approvalVersion, 2); assert.equal(a.agreedValueMinor, SAR(1200000)); assert.equal(a.shareValuationMinor, SAR(1200000)); assert.equal(a.capMinor, SAR(1200000));
    assert.deepEqual(a.documentRef, { id: 'CC-DOC-B2', sha256: sha('b') }); assert.equal(a.aboveValuation, false); assert.equal(a.status, 'value_approved');
    const cm = await data('commitments', B.cmt);
    assert.equal(cm.commitmentAmount, 1200000);
    assert.deepEqual({ approvalId: cm.valueChangedByApproval.approvalId, changeId: cm.valueChangedByApproval.changeId, version: cm.valueChangedByApproval.version, fromMinor: cm.valueChangedByApproval.fromMinor }, { approvalId: B.approval, changeId: bChangeId, version: 2, fromMinor: SAR(1000000) });
    const v1 = await sub('contributionApprovals', B.approval, 'versions', '1');
    assert.equal(v1.agreedValueMinor, SAR(1000000)); assert.equal(v1.documentRef.sha256, sha('a'));
    const [au] = await audits(B, 'cmt4_cap_change_applied'); assert.equal(au.detail.commitmentUpdated, true); assert.equal(au.detail.toAgreedMinor, SAR(1200000)); assert.equal(au.detail.fromAgreedMinor, SAR(1000000));
    assert.equal(await guardV(B), 1);
  });
  await test('B3 the people who changed the value cannot approve the resulting transfer; two other people can, and the higher value becomes payable', async () => {
    const a = await data('contributionApprovals', B.approval);
    const review = { id: B.approval, reviewedVersion: 2, reviewedTermsHash: a.termsHash };
    await assert.rejects(fns.approveInKindTransfer({ auth: auth(FC), data: { ...review, as: 'FC' } }), code('failed-precondition', /TRANSFER_REVIEWER_CONFLICT/));
    assert.equal((await data('contributionApprovals', B.approval)).approvals.inkind1_fc, undefined, 'the refused approval wrote nothing');
    await fns.approveInKindTransfer({ auth: auth(FC2), data: { ...review, as: 'FC' } });
    await fns.approveInKindTransfer({ auth: auth(LG2), data: { ...review, as: 'LG' } });
    assert.equal((await data('contributionApprovals', B.approval)).status, 'active');
    const s = await status(B); assert.equal(s.commitmentMinor, SAR(1200000)); assert.equal(s.maxNextPaymentMinor, SAR(1200000)); assert.equal(s.canPay, true);
    const p = await pay(B, 'CC-PAY-B1', 1100000);
    assert.equal(p.remainingCommitmentMinor, SAR(100000)); assert.equal(p.remainingCapMinor, SAR(100000));
    assert.equal(await guardV(B), 2);
  });

  // ================= C: value decrease below the amount paid after the proposal =================
  const C = await scenario();
  await test('C the applying approval fails and rolls back when the new value is below what was paid meanwhile; a new proposal is refused up front', async () => {
    const r = await propose(C, { requestId: 'CC-CH-C1', newAgreedValue: 700000, newCapAmount: 700000, documentRef: { id: 'CC-DOC-C2', sha256: sha('c') } });
    await pay(C, 'CC-PAY-C1', 800000);
    assert.equal(await guardV(C), 1);
    await approveChange(IH, r.id, 'IH');
    const c0 = JSON.stringify(await data('capChanges', r.id)); const a0 = JSON.stringify(await data('contributionApprovals', C.approval));
    await assert.rejects(approveChange(FC, r.id, 'FC'), code('failed-precondition', /new value is below the amount already paid/));
    assert.equal(JSON.stringify(await data('capChanges', r.id)), c0, 'change record unchanged: still pending, FC approval not recorded');
    assert.equal(JSON.stringify(await data('contributionApprovals', C.approval)), a0, 'approval unchanged');
    assert.equal((await data('commitments', C.cmt)).commitmentAmount, 1000000); assert.equal(await sub('contributionApprovals', C.approval, 'versions', '1'), null);
    assert.equal(await guardV(C), 1, 'a rolled-back apply does not bump capGuards'); assert.equal(await auditCount(C, 'cmt4_cap_change_applied'), 0);
    await assert.rejects(propose(C, { requestId: 'CC-CH-C2', newAgreedValue: 700000, newCapAmount: 700000, documentRef: { id: 'CC-DOC-C2', sha256: sha('c') } }), code('failed-precondition', /below the amount already paid/));
    assert.equal(await changeCount(C), 1);
  });

  // ================= D: documented_agreement above the share valuation =================
  const D = await scenario({ basis: 'documented_agreement', share: 1000000, agreed: 1000000, cap: 1500000 });
  await test('D IH must accept a value above the share valuation explicitly; FC does not; the acceptance is recorded', async () => {
    const r = await propose(D, { requestId: 'CC-CH-D1', newAgreedValue: 1100000, newCapAmount: 1500000, documentRef: { id: 'CC-DOC-D2', sha256: sha('d') } });
    const c = await data('capChanges', r.id);
    assert.equal(c.toAboveValuation, true); assert.equal(c.toShareMinor, SAR(1000000), 'documented_agreement keeps the share valuation'); assert.equal(c.toAgreedMinor, SAR(1100000));
    await approveChange(FC, r.id, 'FC');
    await assert.rejects(approveChange(IH, r.id, 'IH'), code('failed-precondition', /must explicitly accept/));
    const mid = await data('capChanges', r.id); assert.equal(mid.status, 'pending'); assert.equal(mid.approvals.ih, undefined);
    await approveChange(IH, r.id, 'IH', { acceptAboveValuation: true });
    const a = await data('contributionApprovals', D.approval);
    assert.equal(a.approvalVersion, 2); assert.equal(a.aboveValuation, true); assert.equal(a.shareValuationMinor, SAR(1000000)); assert.equal(a.agreedValueMinor, SAR(1100000));
    assert.equal(a.approvals.cmt2.acceptedAboveValuation, true); assert.equal((await data('capChanges', r.id)).approvals.ih.acceptedAboveValuation, true);
    assert.equal((await data('commitments', D.cmt)).commitmentAmount, 1100000);
  });

  // ================= E: two pending changes on one version; proposer separation =================
  const E = await scenario();
  await test('E the proposer cannot approve its own change; applying one change supersedes the other (aborted, nothing written)', async () => {
    const a = await propose(E, { requestId: 'CC-CH-E1', newCapAmount: 1200000 });
    const b = await propose(E, { requestId: 'CC-CH-E2', newCapAmount: 1300000 }, DUAL);
    assert.equal(await changeCount(E), 2, 'two pending changes on the same version are allowed');
    await assert.rejects(approveChange(DUAL, b.id, 'IH'), code('failed-precondition', /neither the proposer/));
    assert.equal((await data('capChanges', b.id)).approvals.ih, undefined);
    await approveChange(IH, b.id, 'IH');
    await approveChange(IH, a.id, 'IH'); await approveChange(FC, a.id, 'FC');
    assert.equal((await data('contributionApprovals', E.approval)).capMinor, SAR(1200000));
    const b0 = JSON.stringify(await data('capChanges', b.id));
    await assert.rejects(approveChange(FC, b.id, 'FC'), code('aborted', /approval changed since this proposal/));
    assert.equal(JSON.stringify(await data('capChanges', b.id)), b0, 'the superseded change is untouched');
    const e = await data('contributionApprovals', E.approval);
    assert.equal(e.approvalVersion, 2); assert.equal(e.capMinor, SAR(1200000)); assert.equal(await auditCount(E, 'cmt4_cap_change_applied'), 1);
  });

  // ================= F: IH and FC approving at the same moment =================
  const F = await scenario();
  await test('F concurrent IH and FC approvals of one change: both succeed, exactly one version bump and one apply record', async () => {
    const r = await propose(F, { requestId: 'CC-CH-F1', newCapAmount: 1400000 });
    const hash = (await data('capChanges', r.id)).changeHash;
    const go = (email, as) => fns.approveCapChange({ auth: auth(email), data: { changeId: r.id, as, reviewedChangeHash: hash } });
    const [x, y] = await Promise.all([go(IH, 'IH'), go(FC, 'FC')]);
    assert.equal(x.ok && y.ok, true);
    const c = await data('capChanges', r.id); assert.equal(c.status, 'applied'); assert.equal(c.toVersion, 2); assert.ok(c.approvals.ih && c.approvals.fc);
    const a = await data('contributionApprovals', F.approval); assert.equal(a.approvalVersion, 2); assert.equal(a.capMinor, SAR(1400000));
    assert.equal(await sub('contributionApprovals', F.approval, 'versions', '2'), null); assert.ok(await sub('contributionApprovals', F.approval, 'versions', '1'));
    assert.equal(await auditCount(F, 'cmt4_cap_change_applied'), 1); assert.equal(await guardV(F), 1);
  });

  console.log(`\nALL PASSED (${passed} in-kind cap-change checks, real Firestore emulator)`);
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });

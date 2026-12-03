// In-kind ledger: a signed-in, allowlisted `fund_manager` who is NOT an admin must be refused by the REAL
// Firestore rules engine (emulator) when it tries, directly from the client, to
//   (a) create an in-kind capital call (any linked/asset/approval shape, including the exact record the
//       server writes in postInKindContributionV2), or change/delete an existing one;
//   (b) write to `contributionApprovals` (document and `versions` subcollection) or `capGuards`;
//   (c) write to the other server-only approval collections (keys, capChanges, approvalAudit,
//       positionAssignments, inKindReviewQueue).
// The server path (Admin SDK) bypasses rules by design; its behaviour is covered by
// functions/test/in-kind-approval-chain.emulator.test.js.
//
// Run (from tests/rules):  npm run test:inkind-denial   (or `npm test`)
//
// Guards against a vacuous pass: every denial group is paired with a positive control on the same fixture and
// the same account (the FM CAN create an unlinked pending cash call and an investor; the same in-kind record is
// accepted with rules disabled, i.e. it is well formed), and the stored documents are compared before/after.
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { doc, setDoc, updateDoc, deleteDoc, getDoc, getDocs, collection, increment } from 'firebase/firestore';

let failures = 0;
function check(cond, msg) { if (!cond) { console.error('FAIL:', msg); failures++; } else { console.log('ok  :', msg); } }

const FM = 'ik-fm@opalco.sa';
const ADMIN = 'opal3k@gmail.com';   // hard-coded admin email in firestore.rules
const FUND = 'IK-F1', INV = 'IK-INV1', ASSET = 'IK-A1', CMT = 'IK-CM1', APPROVAL = 'CA-IK-REQ1';
const GUARD = `${FUND}__${INV}`;
const SERVER_CALL = 'LK-IK-CM1-0123456789abcdef01234567';   // same id shape the server writes
const LEGACY_CALL = `CC-EXEC-${CMT}`;                         // the older deterministic id the rules once accepted

const rules = readFileSync('./firestore.rules', 'utf8');
const testEnv = await initializeTestEnvironment({ projectId: 'demo-test', firestore: { rules, host: 'localhost', port: 8180 } });
await testEnv.clearFirestore();
const ctxFor = (email) => testEnv.authenticatedContext(email, { email, email_verified: true });

const inKindRecord = (extra) => Object.assign({
  fundId: FUND, investorId: INV, callNumber: 1, callDate: '2026-12-03', amount: 400000, status: 'paid', reversalOfId: null,
  linkedCommitmentId: CMT, inKindAssetId: ASSET, assetId: ASSET, approvalRef: APPROVAL, createdBy: FM,
}, extra || {});

// Fixture (rules disabled): FM is allowlisted with the fund_manager role; the commitment and asset exist, so a
// denial cannot be explained by a missing reference. One server-written in-kind call, approval, guard and
// audit record already exist so update/delete attempts have a real target.
await testEnv.withSecurityRulesDisabled(async ctx => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'team_members', FM), { expiresAt: null });
  await setDoc(doc(db, 'team_roles', FM), { role: 'fund_manager' });
  await setDoc(doc(db, 'funds', FUND), { name: 'TST in-kind fund', assetIds: [ASSET] });
  await setDoc(doc(db, 'opportunities', ASSET), { meta: { name: 'TST asset' } });
  await setDoc(doc(db, 'investors', INV), { name: 'TST investor' });
  await setDoc(doc(db, 'commitments', CMT), { fundId: FUND, investorId: INV, contributionType: 'in_kind', inKindAssetId: ASSET, commitmentAmount: 400000, reversalOfId: null });
  await setDoc(doc(db, 'capitalCalls', SERVER_CALL), inKindRecord());
  await setDoc(doc(db, 'contributionApprovals', APPROVAL), { fundId: FUND, investorId: INV, assetId: ASSET, commitmentId: CMT, status: 'active', approvalVersion: 1, capMinor: 40000000 });
  await setDoc(doc(db, 'contributionApprovals', APPROVAL, 'versions', '1'), { version: 1 });
  await setDoc(doc(db, 'contributionApprovalKeys', `${FUND}__${INV}__${ASSET}`), { approvalId: APPROVAL });
  await setDoc(doc(db, 'capGuards', GUARD), { v: 1 });
  await setDoc(doc(db, 'capChanges', 'CH-1'), { approvalId: APPROVAL, status: 'pending' });
  await setDoc(doc(db, 'approvalAudit', 'AUD-1'), { action: 'approval_created', approvalId: APPROVAL });
  await setDoc(doc(db, 'positionAssignments', FM), { active: true, positions: ['FM'], fundIds: [FUND] });
  await setDoc(doc(db, 'inKindReviewQueue', CMT), { fundId: FUND, reason: 'seed' });
});

const WATCHED = [
  ['capitalCalls', SERVER_CALL], ['capitalCalls', LEGACY_CALL], ['capitalCalls', 'IK-CASH-OK'], ['capitalCalls', 'IK-DENIED-1'],
  ['contributionApprovals', APPROVAL], ['contributionApprovals', 'CA-FORGED'],
  ['contributionApprovalKeys', `${FUND}__${INV}__${ASSET}`], ['contributionApprovalKeys', 'FORGED'],
  ['capGuards', GUARD], ['capGuards', 'FORGED__GUARD'],
  ['capChanges', 'CH-1'], ['capChanges', 'CH-FORGED'], ['approvalAudit', 'AUD-1'], ['approvalAudit', 'AUD-FORGED'],
  ['positionAssignments', FM], ['inKindReviewQueue', CMT], ['inKindReviewQueue', 'FORGED'],
];
// withSecurityRulesDisabled() does not return the callback's value, so capture it in an outer variable.
const snapshot = async () => {
  let result;
  await testEnv.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore(); const out = {};
    for (const [c, id] of WATCHED) { const s = await getDoc(doc(db, c, id)); out[`${c}/${id}`] = s.exists() ? s.data() : null; }
    const v = await getDoc(doc(db, 'contributionApprovals', APPROVAL, 'versions', '1')); out['versions/1'] = v.exists() ? v.data() : null;
    const all = await getDocs(collection(db, 'capitalCalls')); out['capitalCalls#count'] = all.size;
    result = JSON.stringify(out);
  });
  return result;
};
const before = await snapshot();
const b0 = JSON.parse(before);
check(b0[`capitalCalls/${SERVER_CALL}`]?.status === 'paid' && b0[`capGuards/${GUARD}`]?.v === 1 && b0[`contributionApprovals/${APPROVAL}`]?.status === 'active',
  'fixture: snapshot is real (server-written call, guard and approval exist before any attempt)');

const fm = ctxFor(FM).firestore();
const admin = ctxFor(ADMIN).firestore();

// ---- Positive controls: same account, same fixture ----
await assertSucceeds(setDoc(doc(fm, 'investors', 'IK-CTRL-INV'), { name: 'TST control investor' }));
check(true, 'control: the account CAN create an investor (isFundManagerOrAbove() is true for it)');
await assertSucceeds(setDoc(doc(fm, 'capitalCalls', 'IK-CASH-OK'), { fundId: FUND, investorId: INV, callNumber: 1, amount: 1000, status: 'pending', reversalOfId: null }));
check(true, 'control: the account CAN create an unlinked, pending CASH capital call (the harness and role are effective)');
await assertSucceeds(getDoc(doc(fm, 'capitalCalls', SERVER_CALL)));
check(true, 'control: the account CAN read the in-kind capital call (reads stay open to authorized members)');
await testEnv.withSecurityRulesDisabled(async ctx => {
  await assertSucceeds(setDoc(doc(ctx.firestore(), 'capitalCalls', 'IK-WELLFORMED'), inKindRecord()));
  await deleteDoc(doc(ctx.firestore(), 'capitalCalls', 'IK-WELLFORMED'));
});
check(true, 'control: the in-kind record used below is well formed (accepted with rules disabled), so denials are about the rules');
await testEnv.withSecurityRulesDisabled(async ctx => { await deleteDoc(doc(ctx.firestore(), 'capitalCalls', 'IK-CASH-OK')); await deleteDoc(doc(ctx.firestore(), 'investors', 'IK-CTRL-INV')); });
const baseline = JSON.parse(await snapshot());   // after removing the two control writes

// ---- (a) in-kind capital calls: create / update / delete ----
const createCases = [
  ['the exact record the server writes (LK-… id, paid, linked commitment, asset, approvalRef)', SERVER_CALL.replace('0123', '9999'), inKindRecord()],
  ['the legacy deterministic id CC-EXEC-<commitment> with a matching amount', LEGACY_CALL, inKindRecord({ amount: 400000 })],
  ['an in-kind call with status pending', 'IK-DENIED-1', inKindRecord({ status: 'pending' })],
  ['a cash-looking call carrying only linkedCommitmentId', 'IK-DENIED-2', { fundId: FUND, investorId: INV, callNumber: 2, amount: 1000, status: 'pending', reversalOfId: null, linkedCommitmentId: CMT }],
  ['a cash-looking call carrying only inKindAssetId', 'IK-DENIED-3', { fundId: FUND, investorId: INV, callNumber: 2, amount: 1000, status: 'pending', reversalOfId: null, inKindAssetId: ASSET }],
  ['a cash-looking call carrying only assetId', 'IK-DENIED-4', { fundId: FUND, investorId: INV, callNumber: 2, amount: 1000, status: 'pending', reversalOfId: null, assetId: ASSET }],
  ['a cash-looking call carrying only approvalRef', 'IK-DENIED-5', { fundId: FUND, investorId: INV, callNumber: 2, amount: 1000, status: 'pending', reversalOfId: null, approvalRef: APPROVAL }],
];
for (const [label, id, data] of createCases) {
  await assertFails(setDoc(doc(fm, 'capitalCalls', id), data));
  check(true, `DENIED: fund_manager cannot create ${label}`);
}
await assertFails(setDoc(doc(fm, 'capitalCalls', SERVER_CALL), inKindRecord({ amount: 1 })));
check(true, 'DENIED: fund_manager cannot overwrite the existing in-kind call (set on an existing id)');
await assertFails(updateDoc(doc(fm, 'capitalCalls', SERVER_CALL), { amount: 1 }));
check(true, 'DENIED: fund_manager cannot update the amount of an existing in-kind call');
await assertFails(updateDoc(doc(fm, 'capitalCalls', SERVER_CALL), { status: 'waived' }));
check(true, 'DENIED: fund_manager cannot change the status of an existing in-kind call');
await assertFails(deleteDoc(doc(fm, 'capitalCalls', SERVER_CALL)));
check(true, 'DENIED: fund_manager cannot delete an existing in-kind call');

// ---- (b) contributionApprovals and capGuards ----
await assertFails(getDoc(doc(fm, 'contributionApprovals', APPROVAL)));
check(true, 'DENIED: fund_manager cannot read contributionApprovals (server-only)');
await assertFails(setDoc(doc(fm, 'contributionApprovals', 'CA-FORGED'), { fundId: FUND, investorId: INV, assetId: ASSET, commitmentId: CMT, status: 'active', approvalVersion: 1, capMinor: 99999999999 }));
check(true, 'DENIED: fund_manager cannot create a contributionApprovals document (forged active approval)');
await assertFails(updateDoc(doc(fm, 'contributionApprovals', APPROVAL), { capMinor: 99999999999 }));
check(true, 'DENIED: fund_manager cannot raise the approved cap on an existing approval');
await assertFails(updateDoc(doc(fm, 'contributionApprovals', APPROVAL), { status: 'active', approvals: { cmt2: { by: FM }, inkind1_fc: { by: FM }, inkind1_lg: { by: FM } } }));
check(true, 'DENIED: fund_manager cannot write approvals/status on an existing approval');
await assertFails(deleteDoc(doc(fm, 'contributionApprovals', APPROVAL)));
check(true, 'DENIED: fund_manager cannot delete a contributionApprovals document');
await assertFails(setDoc(doc(fm, 'contributionApprovals', APPROVAL, 'versions', '2'), { version: 2 }));
check(true, 'DENIED: fund_manager cannot create a contributionApprovals/versions document');
await assertFails(updateDoc(doc(fm, 'contributionApprovals', APPROVAL, 'versions', '1'), { version: 9 }));
check(true, 'DENIED: fund_manager cannot update a contributionApprovals/versions document');

await assertFails(getDoc(doc(fm, 'capGuards', GUARD)));
check(true, 'DENIED: fund_manager cannot read capGuards');
await assertFails(setDoc(doc(fm, 'capGuards', 'FORGED__GUARD'), { v: 1 }));
check(true, 'DENIED: fund_manager cannot create a capGuards document');
await assertFails(setDoc(doc(fm, 'capGuards', GUARD), { v: 0 }));
check(true, 'DENIED: fund_manager cannot reset an existing capGuards counter (set)');
await assertFails(updateDoc(doc(fm, 'capGuards', GUARD), { v: increment(1) }));
check(true, 'DENIED: fund_manager cannot bump an existing capGuards counter (increment)');
await assertFails(deleteDoc(doc(fm, 'capGuards', GUARD)));
check(true, 'DENIED: fund_manager cannot delete a capGuards document');

// ---- (c) the other server-only approval collections ----
await assertFails(setDoc(doc(fm, 'contributionApprovalKeys', 'FORGED'), { approvalId: APPROVAL }));
await assertFails(deleteDoc(doc(fm, 'contributionApprovalKeys', `${FUND}__${INV}__${ASSET}`)));
check(true, 'DENIED: fund_manager cannot create or delete contributionApprovalKeys');
await assertFails(setDoc(doc(fm, 'capChanges', 'CH-FORGED'), { approvalId: APPROVAL, status: 'applied' }));
await assertFails(updateDoc(doc(fm, 'capChanges', 'CH-1'), { status: 'applied' }));
check(true, 'DENIED: fund_manager cannot create or update capChanges');
await assertFails(setDoc(doc(fm, 'approvalAudit', 'AUD-FORGED'), { action: 'approval_created', approvalId: APPROVAL }));
await assertFails(deleteDoc(doc(fm, 'approvalAudit', 'AUD-1')));
check(true, 'DENIED: fund_manager cannot create or delete approvalAudit records');
await assertFails(updateDoc(doc(fm, 'positionAssignments', FM), { positions: ['FM', 'IH', 'FC', 'LG'] }));
check(true, 'DENIED: fund_manager cannot grant itself positions in positionAssignments');
await assertFails(setDoc(doc(fm, 'inKindReviewQueue', 'FORGED'), { fundId: FUND, reason: 'x' }));
await assertFails(deleteDoc(doc(fm, 'inKindReviewQueue', CMT)));
check(true, 'DENIED: fund_manager cannot create or delete inKindReviewQueue entries');

// ---- Server-only means server-only: the hard-coded admin identity is refused the same way on the key collections ----
await assertFails(setDoc(doc(admin, 'contributionApprovals', 'CA-FORGED'), { status: 'active' }));
await assertFails(setDoc(doc(admin, 'capGuards', 'FORGED__GUARD'), { v: 1 }));
await assertFails(setDoc(doc(admin, 'capitalCalls', 'IK-DENIED-1'), inKindRecord()));
check(true, 'DENIED: even the admin identity cannot create contributionApprovals, capGuards or an in-kind capital call from the client');

// ---- Record-state proof: nothing changed (rules-bypassed read-back) ----
const after = await snapshot();
check(after === JSON.stringify(baseline), 'record state: every watched document and the capitalCalls count are byte-for-byte unchanged after every attempt');
const a0 = JSON.parse(after);
check(a0[`capGuards/${GUARD}`]?.v === 1, 'record state: capGuards counter is still exactly 1');
check(a0['capitalCalls#count'] === 1 && a0['capitalCalls/IK-DENIED-1'] === null, 'record state: capitalCalls still holds only the original server-written call');
check(['contributionApprovals/CA-FORGED', 'capGuards/FORGED__GUARD', 'contributionApprovalKeys/FORGED', 'capChanges/CH-FORGED', 'approvalAudit/AUD-FORGED', 'inKindReviewQueue/FORGED'].every(k => a0[k] === null),
  'record state: none of the forged documents exists');

await testEnv.cleanup();
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASSED (fund_manager in-kind write denial, real Firestore emulator)');
process.exit(failures ? 1 : 0);

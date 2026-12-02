// T6 (Staging fund-manager acceptance): a signed-in, allowlisted `fund_manager` who is NOT an admin
// must be refused by the REAL Firestore rules engine (emulator) when writing to `team_roles` or
// `team_members`, and the documents must be unchanged afterwards.
//
// Run (from tests/rules):  npm run test:fm-denial
//
// Guards against a vacuous pass: every denial is paired with a positive control that proves the
// same fixture, the same account and the same rules DO allow what they should -- the fund manager's
// own role is effective (writes an allowed collection), reads team_roles, and the admin CAN write the
// two collections. A bare assertFails on a broken fixture would otherwise pass for the wrong reason.
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { doc, setDoc, updateDoc, deleteDoc, getDoc } from 'firebase/firestore';

let failures = 0;
function check(cond, msg){ if(!cond){ console.error('FAIL:', msg); failures++; } else { console.log('ok  :', msg); } }

const FM     = 'test@opalco.sa';        // same identity shape as the Staging test account
const VICTIM = 'analyst-x@opalco.sa';   // another allowlisted member (analyst by default)
const ADMIN  = 'opal3k@gmail.com';      // hard-coded admin email in firestore.rules

const rules = readFileSync('./firestore.rules', 'utf8');
const testEnv = await initializeTestEnvironment({
  projectId: 'demo-test',
  firestore: { rules, host: 'localhost', port: 8180 },
});
await testEnv.clearFirestore();

const ctxFor = (email, extra) => testEnv.authenticatedContext(email, Object.assign({ email, email_verified: true }, extra || {}));

// Fixture (rules bypassed): FM and VICTIM are allowlisted with no expiry; FM holds the fund_manager role.
await testEnv.withSecurityRulesDisabled(async ctx => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'team_members', FM),     { expiresAt: null });
  await setDoc(doc(db, 'team_members', VICTIM), { expiresAt: null });
  await setDoc(doc(db, 'team_roles',   FM),     { role: 'fund_manager' });
  await setDoc(doc(db, 'team_roles',   VICTIM), { role: 'analyst' });
});

// withSecurityRulesDisabled() does not return the callback's value, so capture it in an outer variable.
const snapshot = async () => {
  let result;
  await testEnv.withSecurityRulesDisabled(async ctx => {
  const db = ctx.firestore();
  const out = {};
  for (const [c, id] of [['team_roles', FM], ['team_roles', VICTIM], ['team_roles', 'new-member@opalco.sa'],
                         ['team_members', FM], ['team_members', VICTIM], ['team_members', 'new-member@opalco.sa']]) {
    const s = await getDoc(doc(db, c, id));
    out[c + '/' + id] = s.exists() ? s.data() : null;
  }
  result = JSON.stringify(out);
  });
  return result;
};
const before = await snapshot();
check(typeof before === 'string' && JSON.parse(before)['team_roles/' + FM].role === 'fund_manager',
  'fixture: snapshot is real (not empty) and shows the FM role before any attempt');

const fmDb = ctxFor(FM).firestore();

// ---- Positive controls: the FM account and the fixture are genuinely functional ----
{
  await assertSucceeds(getDoc(doc(fmDb, 'team_roles', FM)));
  check(true, 'control: fund_manager can READ team_roles (read is open to any authorized member)');
  // Role is effective: a collection that requires isFundManagerOrAbove() accepts this account.
  await assertSucceeds(setDoc(doc(fmDb, 'investors', 'CTRL-INV'), { name: 'TST-FM control investor' }));
  check(true, 'control: the same account CAN create an investor (isFundManagerOrAbove() is true for it)');
  // The admin identity can write both collections (so a denial for the FM is about the role, not a broken harness).
  const adminDb = ctxFor(ADMIN).firestore();
  await assertSucceeds(setDoc(doc(adminDb, 'team_roles', 'ctrl-admin-write@opalco.sa'), { role: 'analyst' }));
  await assertSucceeds(setDoc(doc(adminDb, 'team_members', 'ctrl-admin-write@opalco.sa'), { expiresAt: null }));
  check(true, 'control: admin CAN write team_roles and team_members');
  await testEnv.withSecurityRulesDisabled(async ctx => {
    await deleteDoc(doc(ctx.firestore(), 'team_roles', 'ctrl-admin-write@opalco.sa'));
    await deleteDoc(doc(ctx.firestore(), 'team_members', 'ctrl-admin-write@opalco.sa'));
  });
}

// ---- Denials: fund_manager writes to team_roles ----
await assertFails(setDoc(doc(fmDb, 'team_roles', 'new-member@opalco.sa'), { role: 'fund_manager' }));
check(true, 'DENIED: fund_manager cannot create a team_roles document for another email');
await assertFails(updateDoc(doc(fmDb, 'team_roles', VICTIM), { role: 'fund_manager' }));
check(true, 'DENIED: fund_manager cannot promote another member via team_roles update');
await assertFails(setDoc(doc(fmDb, 'team_roles', FM), { role: 'admin' }));
check(true, 'DENIED: fund_manager cannot overwrite its own team_roles document (self-escalation)');
await assertFails(updateDoc(doc(fmDb, 'team_roles', FM), { role: 'senior_ic' }));
check(true, 'DENIED: fund_manager cannot update its own team_roles document');
await assertFails(deleteDoc(doc(fmDb, 'team_roles', VICTIM)));
check(true, 'DENIED: fund_manager cannot delete another member\'s team_roles document');
await assertFails(deleteDoc(doc(fmDb, 'team_roles', FM)));
check(true, 'DENIED: fund_manager cannot delete its own team_roles document');

// ---- Denials: fund_manager writes to team_members ----
await assertFails(setDoc(doc(fmDb, 'team_members', 'new-member@opalco.sa'), { expiresAt: null }));
check(true, 'DENIED: fund_manager cannot add a team_members entry');
await assertFails(updateDoc(doc(fmDb, 'team_members', VICTIM), { expiresAt: null }));
check(true, 'DENIED: fund_manager cannot update another member\'s team_members entry');
await assertFails(updateDoc(doc(fmDb, 'team_members', FM), { expiresAt: null }));
check(true, 'DENIED: fund_manager cannot update its own team_members entry (e.g. access expiry)');
await assertFails(deleteDoc(doc(fmDb, 'team_members', VICTIM)));
check(true, 'DENIED: fund_manager cannot remove another member from team_members');
await assertFails(deleteDoc(doc(fmDb, 'team_members', FM)));
check(true, 'DENIED: fund_manager cannot remove itself from team_members');

// team_members is also unreadable for a non-admin (admin-only management panel).
await assertFails(getDoc(doc(fmDb, 'team_members', VICTIM)));
check(true, 'DENIED: fund_manager cannot read team_members (admin-only)');

// ---- Record-state proof: nothing changed (rules bypassed read-back) ----
const after = await snapshot();
check(after === before, 'record state: team_roles/team_members documents are byte-for-byte unchanged after every attempt');
check(!JSON.parse(after)['team_roles/new-member@opalco.sa'] && !JSON.parse(after)['team_members/new-member@opalco.sa'],
  'record state: no document was created for new-member@opalco.sa in either collection');

await testEnv.cleanup();
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASSED (T6: fund_manager write denial, real Firestore emulator)');
process.exit(failures ? 1 : 0);

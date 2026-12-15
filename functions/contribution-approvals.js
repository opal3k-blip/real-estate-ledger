'use strict';
/* PROTOTYPE v2 (isolated, fake data, never deployed). Scope: IN-KIND transfers only; the cash flow of v6a is untouched.
   Positions (FM / IH / FC / LG) and fund scope come ONLY from positionAssignments/<email> = { active, positions[], fundIds[], expiresAt? } (written by Admin/Console, denied to clients by rules).
   cmt.2 : IH approves the commitment value and its basis. Basis share_valuation (DEFAULT: the approved share valuation, agreed value == valuation) or documented_agreement (reviewed by IH; explicit acceptance when agreed value > valuation).
   LIMITS (both enforced inside the payment transaction, integer minor units): a payment may not exceed (a) the REMAINING commitment value and (b) the REMAINING approved cap. If the value must rise, the commitment is updated first through the approved path (cmt.4 change: IH+FC, new version, server-side write).
   inkind.1: FC and LG approve the transfer (two different people) — each approval is bound to the approval version and terms hash they reviewed.
   cmt.4 : any later cap change needs IH and FC together; it creates a new version (old one kept under versions/<n>) and voids the FC/LG transfer approvals of the old version.
   Every check runs inside the server transaction. Money is compared in integer minor units. Every decision is appended to approvalAudit/* in the same transaction. */
const crypto = require('node:crypto');

module.exports = function makeContributionApprovals(env) {
  const { db, FieldValue, onCall, HttpsError, requireEmail, membershipProblem, safeId, lockCapGuardTx, bumpCapGuardTx, authorizeInTx } = env;
  const bad = (code, msg) => new HttpsError(code, msg);
  const POSITIONS = ['FM', 'IH', 'FC', 'LG'];
  const sha = (x) => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');

  const MAX_MINOR = 1e14;   // 1 trillion SAR in halalas: far below 2^53, so integer arithmetic stays exact
  function toMinor(v, what) {
    const okType = (typeof v === 'number') || (typeof v === 'string' && /^\d+(\.\d{1,2})?$/.test(v));   // arrays, objects, booleans, exponent strings are refused
    const x = okType ? Number(v) : NaN; const m = Math.round(x * 100);
    if (!okType || !Number.isFinite(x) || Math.abs(x * 100 - m) > 1e-6) throw bad('invalid-argument', `${what} must be a number with at most 2 decimals.`);
    if (m < 0) throw bad('invalid-argument', `${what} must not be negative.`);
    if (m > MAX_MINOR) throw bad('invalid-argument', `${what} exceeds the maximum supported amount.`);
    return m;
  }
  // Stored amounts: fail CLOSED. A missing / non-numeric stored amount must never make a limit check pass (amt > NaN is false).
  const storedMinorRaw = (v) => ((typeof v === 'number' || (typeof v === 'string' && v !== '')) ? Math.round(Number(v) * 100) : NaN);
  const storedMinor = (v) => { const m = storedMinorRaw(v); if (!Number.isSafeInteger(m)) throw bad('failed-precondition', 'DATA_INTEGRITY: a stored amount is missing or not a valid number; resolve it before any in-kind payment.'); return m; };
  const termsHash = (a, version) => sha([a.fundId, a.investorId, a.assetId, a.commitmentId, a.valueBasis, a.documentRef.sha256, a.shareValuationMinor, a.agreedValueMinor, a.capMinor, version]);
  const changeHash = (approvalId, fromVersion, fromTermsHash, toCapMinor, toAgreedMinor, toShareMinor, toDocSha) => sha([approvalId, fromVersion, fromTermsHash, toCapMinor, toAgreedMinor, toShareMinor, toDocSha]);
  const BASES = ['share_valuation', 'documented_agreement'];

  // Membership (admins are NOT exempt: an approval is a personal act) + live position + fund scope, inside the transaction. positionAssignments is the ONLY source.
  async function positionTx(tx, email, position, fundId) {
    const problem = membershipProblem(await tx.get(db.collection('team_members').doc(email)));
    if (problem) throw bad('permission-denied', problem);
    const snap = await tx.get(db.collection('positionAssignments').doc(email));
    const a = snap.exists ? (snap.data() || {}) : null;
    const wellFormed = a && a.active === true && Array.isArray(a.positions) && a.positions.length > 0 && a.positions.every((p) => POSITIONS.includes(p))
      && Array.isArray(a.fundIds) && a.fundIds.every((f) => typeof f === 'string');
    if (!wellFormed) throw bad('permission-denied', 'No valid active position assignment.');
    if (a.expiresAt != null && !(typeof a.expiresAt.toMillis === 'function' && a.expiresAt.toMillis() > Date.now())) throw bad('permission-denied', 'Position assignment expired.');
    if (!a.positions.includes(position)) throw bad('permission-denied', `Requires position ${position}.`);
    if (!a.fundIds.includes(fundId)) throw bad('permission-denied', 'Outside fund scope.');
  }
  const distinct = (email, others, msg) => { if (others.filter(Boolean).includes(email)) throw bad('failed-precondition', msg); };
  const auditTx = (tx, o) => tx.create(db.collection('approvalAudit').doc(), Object.assign({ at: FieldValue.serverTimestamp(), source: 'contribution-approvals' }, o));
  const stale = (a, d) => { if (d.reviewedVersion !== a.approvalVersion || d.reviewedTermsHash !== a.termsHash) throw bad('aborted', 'Stale review: the approval changed after you reviewed it (version/terms hash mismatch).'); };

  // Use the same paid ledger for status, payment and approval changes.
  async function paidLedger(read, { fundId, investorId }) {
    const snap = await read(db.collection('capitalCalls')
      .where('fundId', '==', fundId).where('investorId', '==', investorId).where('status', '==', 'paid'));
    const payments = new Map();
    const reversals = [];
    snap.forEach(doc => {
      const record = doc.data();
      if (record.reversalOfId != null) reversals.push(record);
      else if (record.linkedCommitmentId) {
        const amountMinor = storedMinor(record.amount);
        if (amountMinor <= 0) throw bad('failed-precondition', 'DATA_INTEGRITY: invalid linked payment amount.');
        payments.set(doc.id, { ...record, id: doc.id, amountMinor, reversed: false });
      }
    });
    for (const reversal of reversals) {
      const original = payments.get(reversal.reversalOfId);
      if (!original) {
        // Cash reversals have no in-kind marker and do not affect these limits.
        if (reversal.linkedCommitmentId || reversal.inKindAssetId || reversal.assetId) {
          throw bad('failed-precondition', 'DATA_INTEGRITY: missing original in-kind payment.');
        }
        continue;
      }
      const originalAsset = original.inKindAssetId || original.assetId;
      const reversalAsset = reversal.inKindAssetId || reversal.assetId;
      if (original.reversed || storedMinor(reversal.amount) !== -original.amountMinor ||
          (reversal.linkedCommitmentId && reversal.linkedCommitmentId !== original.linkedCommitmentId) ||
          (reversalAsset && originalAsset && reversalAsset !== originalAsset)) {
        throw bad('failed-precondition', 'DATA_INTEGRITY: invalid or duplicate in-kind reversal.');
      }
      original.reversed = true;
    }
    return [...payments.values()];
  }

  async function paidForTriple(read, a, payments) {
    let total = 0;
    for (const payment of payments) {
      if (payment.reversed) continue;
      const asset = payment.inKindAssetId || payment.assetId ||
        ((await read(db.collection('commitments').doc(payment.linkedCommitmentId))).data() || {}).inKindAssetId;
      if (asset === a.assetId) total += payment.amountMinor;
    }
    return total;
  }

  const commitmentPayments = (payments, commitmentId) => payments.filter(p => p.linkedCommitmentId === commitmentId);
  const netPaid = payments => payments.reduce((total, p) => total + (p.reversed ? 0 : p.amountMinor), 0);

  async function paidMinorForTripleTx(tx, a) {
    const read = ref => tx.get(ref);
    return paidForTriple(read, a, await paidLedger(read, a));
  }

  async function paidForCommitmentTx(tx, commitmentId, scope) {
    const entries = commitmentPayments(await paidLedger(ref => tx.get(ref), scope), commitmentId);
    return { n: entries.length, minor: netPaid(entries) };
  }

  const completeAt = (a) => {
    const ap = a.approvals || {};
    return a.termsHash === termsHash(a, a.approvalVersion) && ['cmt2', 'inkind1_fc', 'inkind1_lg'].every((k) => ap[k] && ap[k].version === a.approvalVersion);
  };

  function fundHasAsset(fundSnapshot, assetId) {
    const assetIds = fundSnapshot.data()?.assetIds;
    return Array.isArray(assetIds) && assetIds.includes(assetId);
  }

  // Called from postInKindContribution inside its transaction (cap guard already locked, commitment already read). Throws on any failure.
  async function gateInKindTx(tx, { email, approvalRef, commitmentId, commitment: c, amount }) {
    await positionTx(tx, email, 'FM', c.fundId);
    if (!safeId(approvalRef)) throw bad('failed-precondition', 'MANUAL_REVIEW: no documented contribution approval is attached to this in-kind transfer.');
    const [aSnap, fSnap] = await Promise.all([tx.get(db.collection('contributionApprovals').doc(approvalRef)), tx.get(db.collection('funds').doc(c.fundId))]);
    if (!aSnap.exists) throw bad('failed-precondition', 'MANUAL_REVIEW: the referenced contribution approval does not exist.');
    const a = aSnap.data() || {};
    if (a.fundId !== c.fundId || a.investorId !== c.investorId) throw bad('failed-precondition', 'Approval does not match this fund and investor.');
    if (a.commitmentId !== commitmentId) throw bad('failed-precondition', 'This commitment is not covered by the approval.');
    if (!c.inKindAssetId || a.assetId !== c.inKindAssetId) throw bad('failed-precondition', 'Asset mismatch: the commitment asset differs from the approved asset.');
    if (!fundHasAsset(fSnap, a.assetId)) throw bad('failed-precondition', 'The approved asset is no longer linked to this fund.');
    if (!(await tx.get(db.collection('opportunities').doc(a.assetId))).exists) throw bad('failed-precondition', 'The approved asset no longer exists.');
    if (a.status !== 'active') throw bad('failed-precondition', `Approvals are incomplete (status ${a.status}).`);
    if (!completeAt(a)) throw bad('failed-precondition', 'Transfer approvals are not bound to the current approval version.');
    const amt = toMinor(amount, 'amount');
    if (!(amt > 0)) throw bad('invalid-argument', 'amount must be positive.');
    const commitMinor = storedMinor(c.commitmentAmount);
    if (commitMinor !== a.agreedValueMinor) throw bad('failed-precondition', 'VALUE_MISMATCH: the commitment value differs from the approved value; update the commitment through the approved value-change path first.');
    const read = ref => tx.get(ref);
    const ledger = await paidLedger(read, a);
    const entries = commitmentPayments(ledger, commitmentId);
    const pc = { n: entries.length, minor: netPaid(entries) };
    const remCommit = commitMinor - pc.minor;
    if (amt > remCommit) throw bad('failed-precondition', `COMMITMENT_REMAINING_EXCEEDED: the payment exceeds the remaining commitment value (${remCommit} minor units). If the value rose, update the commitment through the approved path first.`);
    const paidTriple = await paidForTriple(read, a, ledger);
    const remCap = a.capMinor - paidTriple;
    if (amt > remCap) throw bad('failed-precondition', `CAP_REMAINING_EXCEEDED: the payment exceeds the remaining approved cap (${remCap} minor units; all paid in-kind calls of this fund/investor/asset count).`);
    a._gate = { paidCommitmentMinor: pc.minor, paidCount: pc.n, remainingCommitmentMinor: remCommit - amt, remainingCapMinor: remCap - amt };
    return a;
  }

  const C = {};

  C.createContributionApproval = onCall(async (request) => {
    const email = requireEmail(request); const d = request.data || {};
    for (const k of ['requestId', 'fundId', 'investorId', 'assetId', 'commitmentId']) if (!safeId(d[k])) throw bad('invalid-argument', `${k} is required.`);
    if (d.valueBasis === undefined) d.valueBasis = 'share_valuation';
    if (!BASES.includes(d.valueBasis)) throw bad('invalid-argument', 'valueBasis must be share_valuation (default) or documented_agreement.');
    const doc = d.documentRef || {};
    if (!safeId(doc.id) || typeof doc.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(doc.sha256)) throw bad('invalid-argument', 'documentRef needs id and a 64-hex sha256.');
    const shareValuationMinor = toMinor(d.shareValuation, 'shareValuation'), agreedValueMinor = toMinor(d.agreedValue, 'agreedValue'), capMinor = toMinor(d.capAmount, 'capAmount');
    if (!(agreedValueMinor > 0)) throw bad('invalid-argument', 'agreedValue must be positive.');
    if (d.valueBasis === 'share_valuation' && agreedValueMinor !== shareValuationMinor) throw bad('invalid-argument', 'Basis share_valuation: the agreed value must equal the approved share valuation (use documented_agreement for any other value).');
    if (capMinor < agreedValueMinor) throw bad('invalid-argument', 'capAmount must cover the agreed value.');
    const ref = db.collection('contributionApprovals').doc(`CA-${d.requestId}`);
    const keyRef = db.collection('contributionApprovalKeys').doc(`${d.fundId}__${d.investorId}__${d.assetId}`);
    const fingerprint = sha([d.fundId, d.investorId, d.assetId, d.commitmentId, d.valueBasis, doc.id, doc.sha256, shareValuationMinor, agreedValueMinor, capMinor]);
    let replay = false;
    await db.runTransaction(async (tx) => {
      await positionTx(tx, email, 'FM', d.fundId);
      const [prior, key, fund, cmt, opp] = await Promise.all([tx.get(ref), tx.get(keyRef), tx.get(db.collection('funds').doc(d.fundId)), tx.get(db.collection('commitments').doc(d.commitmentId)), tx.get(db.collection('opportunities').doc(d.assetId))]);
      if (prior.exists) { if (prior.data().fingerprint !== fingerprint) throw bad('already-exists', 'requestId was already used with a different payload.'); replay = true; return; }
      if (key.exists) throw bad('failed-precondition', 'A contribution approval already exists for this fund, investor and asset.');
      if (!fund.exists || !Array.isArray((fund.data() || {}).assetIds) || !fund.data().assetIds.includes(d.assetId)) throw bad('failed-precondition', 'The asset is not linked to this fund.');
      if (!opp.exists) throw bad('failed-precondition', 'Asset not found.');
      const c = cmt.exists ? (cmt.data() || {}) : null;
      if (!c || c.fundId !== d.fundId || c.investorId !== d.investorId || c.contributionType !== 'in_kind') throw bad('failed-precondition', 'Commitment must be an in-kind commitment of this fund and investor.');
      if (c.inKindAssetId !== d.assetId) throw bad('failed-precondition', 'Asset mismatch: the commitment asset differs from the approval asset.');
      if (c.reversalOfId !== undefined && c.reversalOfId !== null) throw bad('failed-precondition', 'Reversal commitments cannot be approved.');
      if (storedMinor(c.commitmentAmount) !== agreedValueMinor) throw bad('failed-precondition', 'agreedValue must equal the in-kind commitment amount.');
      const rec = { fundId: d.fundId, investorId: d.investorId, assetId: d.assetId, commitmentId: d.commitmentId, contributionType: 'in_kind', valueBasis: d.valueBasis, documentRef: { id: doc.id, sha256: doc.sha256 },
        shareValuationMinor, agreedValueMinor, capMinor, aboveValuation: agreedValueMinor > shareValuationMinor, approvalVersion: 1, status: 'draft', approvals: {}, fingerprint, createdBy: email, createdAt: FieldValue.serverTimestamp() };
      rec.termsHash = termsHash(rec, 1);
      tx.create(ref, rec); tx.create(keyRef, { approvalId: ref.id });
      auditTx(tx, { action: 'approval_created', actor: email, approvalId: ref.id, fundId: d.fundId, investorId: d.investorId, assetId: d.assetId, version: 1, termsHash: rec.termsHash, detail: { capMinor, agreedValueMinor, valueBasis: d.valueBasis, documentId: doc.id } });
    });
    return { ok: true, id: ref.id, replay };
  });

  C.approveContributionValue = onCall(async (request) => {   // cmt.2
    const email = requireEmail(request); const d = request.data || {};
    if (!safeId(d.id)) throw bad('invalid-argument', 'id is required.');
    const ref = db.collection('contributionApprovals').doc(d.id);
    const pre = await ref.get(); if (!pre.exists) throw bad('not-found', 'Approval not found.');
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref); const a = snap.data() || {};
      await positionTx(tx, email, 'IH', a.fundId);
      if (a.status !== 'draft') throw bad('failed-precondition', `Value approval needs status draft (is ${a.status}).`);
      stale(a, d);
      distinct(email, [a.createdBy], 'The approver must be a different person from the preparer.');
      if (a.aboveValuation && d.acceptAboveValuation !== true) throw bad('failed-precondition', 'Agreed value is above the share valuation: IH must explicitly accept it (acceptAboveValuation: true).');
      const accepted = !!(a.aboveValuation && d.acceptAboveValuation === true);
      tx.update(ref, { approvals: Object.assign({}, a.approvals, { cmt2: { by: email, at: new Date().toISOString(), version: a.approvalVersion, acceptedAboveValuation: accepted } }), status: 'value_approved' });
      auditTx(tx, { action: 'cmt2_value_approved', actor: email, approvalId: d.id, fundId: a.fundId, investorId: a.investorId, assetId: a.assetId, version: a.approvalVersion, termsHash: a.termsHash, detail: { acceptedAboveValuation: accepted } });
    });
    return { ok: true, id: d.id };
  });

  C.approveInKindTransfer = onCall(async (request) => {      // inkind.1
    const email = requireEmail(request); const d = request.data || {};
    if (!safeId(d.id) || !['FC', 'LG'].includes(d.as)) throw bad('invalid-argument', 'id and as (FC or LG) are required.');
    const ref = db.collection('contributionApprovals').doc(d.id);
    const pre = await ref.get(); if (!pre.exists) throw bad('not-found', 'Approval not found.');
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref); const a = snap.data() || {};
      await positionTx(tx, email, d.as, a.fundId);
      if (a.status !== 'value_approved') throw bad('failed-precondition', `Transfer approval needs status value_approved (is ${a.status}).`);
      stale(a, d);
      const ap = a.approvals || {}; if (!ap.cmt2 || ap.cmt2.version !== a.approvalVersion) throw bad('failed-precondition', 'IH has not approved this version.');
      const key = d.as === 'FC' ? 'inkind1_fc' : 'inkind1_lg', other = d.as === 'FC' ? 'inkind1_lg' : 'inkind1_fc';
      if (ap[key]) throw bad('already-exists', `${d.as} has already approved this version.`);
      if (ap.cmt2.via === 'cmt4') {
        if (!safeId(ap.cmt2.changeId)) throw bad('failed-precondition', 'DATA_INTEGRITY: missing change reference.');
        const changeRef = db.collection('capChanges').doc(ap.cmt2.changeId);
        const change = (await tx.get(changeRef)).data();
        if (!change || change.status !== 'applied' || change.approvalId !== d.id ||
            change.toVersion !== a.approvalVersion || change.toTermsHash !== a.termsHash ||
            !change.proposedBy || !change.approvals?.ih?.by || !change.approvals?.fc?.by) {
          throw bad('failed-precondition', 'DATA_INTEGRITY: invalid change reference.');
        }
        if (change.toAgreedMinor !== undefined) {
          distinct(email, [change.proposedBy, change.approvals.ih.by, change.approvals.fc.by],
            'TRANSFER_REVIEWER_CONFLICT: value change participants cannot approve the resulting transfer.');
        }
      }
      distinct(email, [a.createdBy, ap.cmt2.by, ap[other] && ap[other].by], 'FC and LG must be two different people, neither the preparer nor the IH approver.');
      const approvals = Object.assign({}, ap, { [key]: { by: email, at: new Date().toISOString(), version: a.approvalVersion, termsHash: a.termsHash } });
      const complete = !!(approvals.inkind1_fc && approvals.inkind1_lg);
      tx.update(ref, { approvals, status: complete ? 'active' : 'value_approved' });
      auditTx(tx, { action: d.as === 'FC' ? 'inkind1_fc_approved' : 'inkind1_lg_approved', actor: email, approvalId: d.id, fundId: a.fundId, investorId: a.investorId, assetId: a.assetId, version: a.approvalVersion, termsHash: a.termsHash, detail: { completes: complete } });
    });
    return { ok: true, id: d.id };
  });

  // cmt.4 — change of the approved cap and/or the commitment VALUE (value rises go through here, never by editing the commitment). IH + FC, new version, server-side write of the commitment.
  C.proposeCapChange = onCall(async (request) => {
    const email = requireEmail(request); const d = request.data || {};
    if (!safeId(d.requestId) || !safeId(d.id) || typeof d.reason !== 'string' || d.reason.length < 5) throw bad('invalid-argument', 'requestId, id and a reason are required.');
    const toCapMinor = toMinor(d.newCapAmount, 'newCapAmount');
    const valueChange = d.newAgreedValue !== undefined;
    const toAgreedMinor = valueChange ? toMinor(d.newAgreedValue, 'newAgreedValue') : null;
    const toShareMinor = d.newShareValuation !== undefined ? toMinor(d.newShareValuation, 'newShareValuation') : null;
    const doc = d.documentRef || null;
    if (doc && (!safeId(doc.id) || typeof doc.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(doc.sha256))) throw bad('invalid-argument', 'documentRef needs id and a 64-hex sha256.');
    if (!valueChange && (toShareMinor !== null || doc)) throw bad('invalid-argument', 'newShareValuation/documentRef are only meaningful together with newAgreedValue.');
    if (valueChange && !doc) throw bad('invalid-argument', 'A value change needs the supporting document (documentRef).');
    if (valueChange && !(toAgreedMinor > 0)) throw bad('invalid-argument', 'newAgreedValue must be positive.');
    const aRef = db.collection('contributionApprovals').doc(d.id), cRef = db.collection('capChanges').doc(`CH-${d.requestId}`);
    const pre = await aRef.get(); if (!pre.exists) throw bad('not-found', 'Approval not found.');
    let replay = false;
    await db.runTransaction(async (tx) => {
      const a = (await tx.get(aRef)).data() || {};
      await positionTx(tx, email, 'FM', a.fundId);
      const prior = await tx.get(cRef);
      const reqSig = sha([d.id, toCapMinor, toAgreedMinor, toShareMinor, doc ? doc.sha256 : null]);
      if (prior.exists) { if ((prior.data() || {}).reqSig !== reqSig) throw bad('already-exists', 'requestId was already used with a different payload.'); replay = true; return; }
      if (!['value_approved', 'active'].includes(a.status)) throw bad('failed-precondition', `Changes apply to approved contributions (status is ${a.status}).`);
      if (d.reviewedVersion !== a.approvalVersion) throw bad('aborted', 'Stale review: the approval changed after you reviewed it.');
      const nextAgreed = valueChange ? toAgreedMinor : a.agreedValueMinor;
      const nextShare = valueChange ? (toShareMinor !== null ? toShareMinor : (a.valueBasis === 'share_valuation' ? toAgreedMinor : a.shareValuationMinor)) : a.shareValuationMinor;
      if (toCapMinor === a.capMinor && nextAgreed === a.agreedValueMinor && nextShare === a.shareValuationMinor && !valueChange) throw bad('failed-precondition', 'The new cap equals the current cap.');
      if (toCapMinor < nextAgreed) throw bad('failed-precondition', 'The cap must cover the agreed value.');
      if (a.valueBasis === 'share_valuation' && nextAgreed !== nextShare) throw bad('failed-precondition', 'Basis share_valuation: agreed value must equal the approved share valuation.');
      const paidC = await paidForCommitmentTx(tx, a.commitmentId, a);
      if (nextAgreed < paidC.minor) throw bad('failed-precondition', 'The new value is below the amount already paid for this commitment.');
      if (toCapMinor < await paidMinorForTripleTx(tx, a)) throw bad('failed-precondition', 'The new cap is below the amount already paid.');
      const cmt = (await tx.get(db.collection('commitments').doc(a.commitmentId))).data() || {};
      if (storedMinor(cmt.commitmentAmount) !== a.agreedValueMinor) throw bad('failed-precondition', 'VALUE_MISMATCH: the commitment value already differs from the approval.');
      const h = changeHash(d.id, a.approvalVersion, a.termsHash, toCapMinor, valueChange ? toAgreedMinor : null, valueChange ? nextShare : null, doc ? doc.sha256 : null);
      const rec = { reqSig, approvalId: d.id, fundId: a.fundId, investorId: a.investorId, assetId: a.assetId, fromVersion: a.approvalVersion, fromTermsHash: a.termsHash, fromCapMinor: a.capMinor, toCapMinor, changeHash: h, reason: d.reason, status: 'pending', approvals: {}, proposedBy: email, createdAt: FieldValue.serverTimestamp(),
        toAboveValuation: nextAgreed > nextShare && a.valueBasis === 'documented_agreement' };
      if (valueChange) Object.assign(rec, { fromAgreedMinor: a.agreedValueMinor, toAgreedMinor, toShareMinor: nextShare, toDocumentRef: { id: doc.id, sha256: doc.sha256 } });
      tx.create(cRef, rec);
      auditTx(tx, { action: valueChange ? 'cmt4_value_change_proposed' : 'cmt4_cap_change_proposed', actor: email, approvalId: d.id, changeId: cRef.id, fundId: a.fundId, investorId: a.investorId, assetId: a.assetId, version: a.approvalVersion, termsHash: a.termsHash, detail: { fromCapMinor: a.capMinor, toCapMinor, fromAgreedMinor: a.agreedValueMinor, toAgreedMinor: valueChange ? toAgreedMinor : null, changeHash: h } });
    });
    return { ok: true, id: cRef.id, replay };
  });

  C.approveCapChange = onCall(async (request) => {
    const email = requireEmail(request); const d = request.data || {};
    if (!safeId(d.changeId) || !['IH', 'FC'].includes(d.as)) throw bad('invalid-argument', 'changeId and as (IH or FC) are required.');
    const cRef = db.collection('capChanges').doc(d.changeId);
    const pre = await cRef.get(); if (!pre.exists) throw bad('not-found', 'Cap change not found.');
    const p = pre.data() || {};
    await db.runTransaction(async (tx) => {
      const guard = await lockCapGuardTx(tx, p.fundId, p.investorId);   // serializes with in-kind transfers of this fund/investor
      const c = (await tx.get(cRef)).data() || {};
      const aRef = db.collection('contributionApprovals').doc(c.approvalId); const a = (await tx.get(aRef)).data() || {};
      await positionTx(tx, email, d.as, c.fundId);
      if (c.status !== 'pending') throw bad('failed-precondition', `Change is ${c.status}.`);
      if (d.reviewedChangeHash !== c.changeHash) throw bad('aborted', 'Stale review: change hash mismatch.');
      if (a.approvalVersion !== c.fromVersion || a.termsHash !== c.fromTermsHash) throw bad('aborted', 'The approval changed since this proposal; propose again.');
      if (d.as === 'IH' && c.toAboveValuation && d.acceptAboveValuation !== true) throw bad('failed-precondition', 'The new agreed value is above the share valuation: IH must explicitly accept it (acceptAboveValuation: true).');
      const key = d.as === 'IH' ? 'ih' : 'fc', other = d.as === 'IH' ? 'fc' : 'ih';
      if (c.approvals[key]) throw bad('already-exists', `${d.as} has already approved.`);
      distinct(email, [c.proposedBy, c.approvals[other] && c.approvals[other].by], 'IH and FC must be two different people, neither the proposer.');
      const approvals = Object.assign({}, c.approvals, { [key]: { by: email, at: new Date().toISOString(), acceptedAboveValuation: !!(d.as === 'IH' && c.toAboveValuation && d.acceptAboveValuation === true) } });
      if (!(approvals.ih && approvals.fc)) {
        tx.update(cRef, { approvals });
        auditTx(tx, { action: 'cmt4_cap_change_approved', actor: email, approvalId: c.approvalId, changeId: d.changeId, fundId: c.fundId, investorId: c.investorId, assetId: c.assetId, version: a.approvalVersion, termsHash: a.termsHash, detail: { as: d.as, applied: false } });
        return;
      }
      const valueChange = c.toAgreedMinor !== undefined;
      const nextAgreed = valueChange ? c.toAgreedMinor : a.agreedValueMinor;
      const cmtRef = db.collection('commitments').doc(a.commitmentId); const cmt = (await tx.get(cmtRef)).data() || {};
      if (storedMinor(cmt.commitmentAmount) !== a.agreedValueMinor) throw bad('failed-precondition', 'VALUE_MISMATCH: the commitment value differs from the approval; change not applied.');
      const paidC = await paidForCommitmentTx(tx, a.commitmentId, a);
      if (nextAgreed < paidC.minor) throw bad('failed-precondition', 'The new value is below the amount already paid for this commitment.');
      if (c.toCapMinor < await paidMinorForTripleTx(tx, a)) throw bad('failed-precondition', 'The new cap is below the amount already paid.');
      const v2 = a.approvalVersion + 1;
      const next = Object.assign({}, a, { capMinor: c.toCapMinor });
      if (valueChange) Object.assign(next, { agreedValueMinor: c.toAgreedMinor, shareValuationMinor: c.toShareMinor, documentRef: c.toDocumentRef, aboveValuation: !!c.toAboveValuation });
      const nextHash = termsHash(next, v2);
      // New version: IH's approval of the change becomes the cmt.2 approval of v2; the FC/LG transfer approvals of the old version are void and must be given again.
      const carried = { cmt2: { by: approvals.ih.by, at: approvals.ih.at, version: v2, acceptedAboveValuation: valueChange ? !!approvals.ih.acceptedAboveValuation : !!(a.approvals.cmt2 && a.approvals.cmt2.acceptedAboveValuation), via: 'cmt4', changeId: d.changeId } };
      tx.create(aRef.collection('versions').doc(String(a.approvalVersion)), { version: a.approvalVersion, capMinor: a.capMinor, agreedValueMinor: a.agreedValueMinor, shareValuationMinor: a.shareValuationMinor, documentRef: a.documentRef, termsHash: a.termsHash, status: a.status, approvals: a.approvals, supersededByChange: d.changeId, supersededAt: FieldValue.serverTimestamp() });
      const upd = { capMinor: c.toCapMinor, approvalVersion: v2, termsHash: nextHash, approvals: carried, status: 'value_approved' };
      if (valueChange) Object.assign(upd, { agreedValueMinor: c.toAgreedMinor, shareValuationMinor: c.toShareMinor, documentRef: c.toDocumentRef, aboveValuation: !!c.toAboveValuation });
      tx.update(aRef, upd);
      if (valueChange) tx.update(cmtRef, { commitmentAmount: c.toAgreedMinor / 100, valueChangedByApproval: { approvalId: c.approvalId, changeId: d.changeId, version: v2, fromMinor: a.agreedValueMinor, at: new Date().toISOString() } });
      tx.update(cRef, { approvals, status: 'applied', appliedAt: new Date().toISOString(), toVersion: v2, toTermsHash: nextHash });
      bumpCapGuardTx(tx, guard);
      auditTx(tx, { action: 'cmt4_cap_change_applied', actor: email, approvalId: c.approvalId, changeId: d.changeId, fundId: c.fundId, investorId: c.investorId, assetId: c.assetId, version: v2, termsHash: nextHash, detail: { fromCapMinor: a.capMinor, toCapMinor: c.toCapMinor, fromAgreedMinor: a.agreedValueMinor, toAgreedMinor: nextAgreed, commitmentUpdated: valueChange, fromVersion: a.approvalVersion, voidedTransferApprovals: ['inkind1_fc', 'inkind1_lg'].filter((k) => a.approvals[k]) } });
    });
    return { ok: true, id: d.changeId };
  });

  // In-kind payment (full or PARTIAL) under ONE approved cap AND within the remaining commitment value. Identity: capitalCalls/LK-<commitmentId>-<requestId> (create-once). Called by postInKindContribution when approvalRef is present.
  async function postInKindTranche(request, email) {
    const d = request.data || {};
    for (const k of ['commitmentId', 'approvalRef', 'requestId']) if (!safeId(d[k])) throw bad('invalid-argument', `${k} is required.`);
    const amountMinor = toMinor(d.amount, 'amount');
    if (!(amountMinor > 0)) throw bad('invalid-argument', 'amount must be positive.');
    const cRef = db.collection('commitments').doc(d.commitmentId);
    const pre = await cRef.get(); if (!pre.exists) throw bad('not-found', 'Commitment not found.');
    const p = pre.data() || {};
    const callRef = db.collection('capitalCalls').doc(`LK-${d.commitmentId}-${sha(['pay', d.commitmentId, d.requestId]).slice(0, 24)}`);   // id from the (commitmentId, requestId) PAIR: the last '-' segment is a hex digest, so the pair is unambiguous
    const fingerprint = sha([d.commitmentId, d.approvalRef, amountMinor]);
    let replay = false, info = null;
    await db.runTransaction(async (tx) => {
      replay = false; info = null;
      await authorizeInTx(tx, email, 'fund_manager');
      const guard = await lockCapGuardTx(tx, p.fundId, p.investorId);
      const c = (await tx.get(cRef)).data() || {};
      if (c.fundId !== p.fundId || c.investorId !== p.investorId) throw bad('aborted', 'Commitment changed; retry.');
      if (c.contributionType !== 'in_kind') throw bad('failed-precondition', 'Commitment is not an in-kind commitment.');
      if (c.reversalOfId !== undefined && c.reversalOfId !== null) throw bad('failed-precondition', 'Reversal commitments cannot be transferred.');
      const prior = await tx.get(callRef);
      if (prior.exists) { if ((prior.data() || {}).fingerprint !== fingerprint) throw bad('already-exists', 'requestId was already used with a different payload.'); replay = true; return; }
      const a = await gateInKindTx(tx, { email, approvalRef: d.approvalRef, commitmentId: d.commitmentId, commitment: c, amount: amountMinor / 100 });
      const g = a._gate; info = { remainingCommitmentMinor: g.remainingCommitmentMinor, remainingCapMinor: g.remainingCapMinor };
      // D7 policy exception E1 (documented, pinned by functions/test/in-kind-approval-chain.emulator.test.js): an in-kind payment is created
      // already 'paid' in ONE server transaction, under an approvalRef whose approval chain (IH, FC, LG) completed earlier. It never passes through
      // the cash lifecycle pending -> approved -> paid, so approvedBy/approvedAt below record the POSTING actor and creation time, NOT the
      // approval-chain approvers (those are in approvalAudit). The "pending carries no stamp / only transitionLedgerRecord stamps" rule is a
      // CASH-call rule; clients cannot create this shape directly (firestore.rules isUnlinkedCashCall).
      tx.create(callRef, { approvalRef: d.approvalRef, assetId: c.inKindAssetId, inKindAssetId: c.inKindAssetId, fingerprint, fundId: c.fundId, investorId: c.investorId, callNumber: g.paidCount + 1, callDate: new Date().toISOString().slice(0, 10), amount: amountMinor / 100, status: 'paid',
        notes: 'In-kind payment under approved cap', linkedCommitmentId: d.commitmentId, reversalOfId: null, approvedBy: email, approvedAt: new Date().toISOString(), createdBy: email, createdAt: FieldValue.serverTimestamp() });
      auditTx(tx, { action: 'inkind_payment_posted', actor: email, approvalId: d.approvalRef, fundId: c.fundId, investorId: c.investorId, assetId: c.inKindAssetId, version: a.approvalVersion, termsHash: a.termsHash, detail: { commitmentId: d.commitmentId, callId: callRef.id, amountMinor, remainingCommitmentMinor: info.remainingCommitmentMinor, remainingCapMinor: info.remainingCapMinor } });
      bumpCapGuardTx(tx, guard);
    });
    return { ok: true, id: callRef.id, replay, existed: replay, amountMinor, remainingCommitmentMinor: info ? info.remainingCommitmentMinor : null, remainingCapMinor: info ? info.remainingCapMinor : null };
  }

  // Read-only status for the in-kind screen: what is approved, what is paid, what remains under each limit. Any active team member may read it.
  C.getInKindStatus = onCall(async (request) => {
    const email = requireEmail(request); const d = request.data || {};
    if (!safeId(d.commitmentId)) throw bad('invalid-argument', 'commitmentId is required.');
    const problem = membershipProblem(await db.collection('team_members').doc(email).get()); if (problem) throw bad('permission-denied', problem);
    const cSnap = await db.collection('commitments').doc(d.commitmentId).get(); if (!cSnap.exists) throw bad('not-found', 'Commitment not found.');
    const c = cSnap.data() || {};
    if (c.contributionType !== 'in_kind') throw bad('failed-precondition', 'Not an in-kind commitment.');
    const aQ = await db.collection('contributionApprovals').where('commitmentId', '==', d.commitmentId).get();
    const a = aQ.empty ? null : Object.assign({ id: aQ.docs[0].id }, aQ.docs[0].data());
    const read = ref => ref.get();
    const ledger = await paidLedger(read, c);
    const entries = commitmentPayments(ledger, d.commitmentId);
    const paidC = netPaid(entries);
    const payments = entries.map(v => ({ id: v.id, amountMinor: v.amountMinor, callDate: v.callDate || null, callNumber: v.callNumber || null, reversed: v.reversed }));
    payments.sort((p, q) => (p.callNumber || 0) - (q.callNumber || 0));
    const commitMinor = storedMinor(c.commitmentAmount);
    const out = { ok: true, commitmentId: d.commitmentId, commitmentMinor: commitMinor, paidCommitmentMinor: paidC, remainingCommitmentMinor: commitMinor - paidC, payments, approvalId: null, state: 'no_approval', canPay: false, maxNextPaymentMinor: 0, reason: 'No documented contribution approval (MANUAL_REVIEW).' };
    if (!a) { if (paidC > 0 && paidC === commitMinor) Object.assign(out, { state: 'legacy_transferred', reason: 'Transferred under the legacy v6a flow (counted as paid).' }); return out; }
    const paidTriple = await paidForTriple(read, a, ledger);
    const remCap = a.capMinor - paidTriple;
    const bound = completeAt(a); const valueOk = commitMinor === a.agreedValueMinor;
    const active = a.status === 'active' && bound && valueOk;
    let reason = null;
    let reasonCode = null;
    if (a.status !== 'active') reason = `Approvals incomplete (${a.status}).`;
    else if (!bound) reason = 'Transfer approvals are not bound to the current version.';
    else if (!valueOk) reason = 'Commitment value differs from the approved value; use the approved value-change path.';
    else if (a.fundId !== c.fundId || a.investorId !== c.investorId || !safeId(a.assetId) || a.assetId !== c.inKindAssetId) {
      reasonCode = 'APPROVAL_SCOPE_MISMATCH';
      reason = 'Approval does not match this commitment, fund, investor or asset.';
    } else if (!fundHasAsset(await read(db.collection('funds').doc(c.fundId)), a.assetId)) {
      reasonCode = 'ASSET_NOT_LINKED';
      reason = 'The approved asset is no longer linked to this fund.';
    } else if (!(await read(db.collection('opportunities').doc(a.assetId))).exists) {
      reasonCode = 'ASSET_NOT_FOUND';
      reason = 'The approved asset no longer exists.';
    }
    const max = active && !reason ? Math.max(0, Math.min(commitMinor - paidC, remCap)) : 0;
    if (!reason && max === 0) reason = 'No remaining amount.';
    return Object.assign(out, { approvalId: a.id, state: a.status, version: a.approvalVersion, valueBasis: a.valueBasis, aboveValuation: !!a.aboveValuation, agreedValueMinor: a.agreedValueMinor, shareValuationMinor: a.shareValuationMinor, capMinor: a.capMinor, paidTripleMinor: paidTriple, remainingCapMinor: remCap, canPay: max > 0, maxNextPaymentMinor: max, reason, reasonCode });
  });

  // Legacy in-kind commitments with no documented approval and no posted transfer go to a manual-review queue (create-once). Idempotent.
  C.routeLegacyInKindToReview = onCall(async (request) => {
    const email = requireEmail(request); const { fundId } = request.data || {};
    if (!safeId(fundId)) throw bad('invalid-argument', 'fundId is required.');
    let flagged = 0;
    await db.runTransaction(async (tx) => {
      await positionTx(tx, email, 'FC', fundId);
      const [cs, as] = await Promise.all([tx.get(db.collection('commitments').where('fundId', '==', fundId).where('contributionType', '==', 'in_kind')), tx.get(db.collection('contributionApprovals').where('fundId', '==', fundId))]);
      const approved = new Set(); as.forEach((d) => approved.add((d.data() || {}).commitmentId));
      const cand = []; cs.forEach((d) => { if (!approved.has(d.id)) cand.push({ id: d.id, c: d.data() || {} }); });
      // v6a identifies an executed transfer by linkedCommitmentId (not only by the id LK-<commitmentId>): look both ways.
      const state = await Promise.all(cand.map(async (x) => {
        const [q, byId] = await Promise.all([tx.get(db.collection('capitalCalls').where('linkedCommitmentId', '==', x.id)), tx.get(db.collection('capitalCalls').doc(`LK-${x.id}`))]);
        const calls = []; q.forEach((d) => calls.push(d.data() || {})); if (byId.exists && !q.docs.some((d) => d.id === byId.id)) calls.push(byId.data() || {});
        return { queued: (await tx.get(db.collection('inKindReviewQueue').doc(x.id))).exists, calls };
      }));
      cand.forEach((x, i) => {
        const { queued, calls } = state[i]; if (queued) return;
        let reason = 'no documented contribution approval';
        if (calls.length) {
          const paid = calls.filter((k) => k.status === 'paid'); const sum = paid.reduce((t, k) => t + storedMinorRaw(k.amount), 0);
          const assetOk = paid.every((k) => !k.assetId || k.assetId === x.c.inKindAssetId);
          if (paid.length === calls.length && sum === storedMinorRaw(x.c.commitmentAmount) && assetOk) return;   // a valid legacy transfer under a different id: executed, counted as paid, not a "no transfer" case
          const why = []; if (paid.length !== calls.length) why.push('unpaid linked call'); if (sum !== storedMinorRaw(x.c.commitmentAmount)) why.push(`paid ${sum} vs commitment ${storedMinorRaw(x.c.commitmentAmount)} minor units`); if (!assetOk) why.push('asset differs');
          reason = `legacy transfer does not match the commitment (${why.join('; ')})`;
        }
        tx.create(db.collection('inKindReviewQueue').doc(x.id), { fundId, investorId: x.c.investorId || null, assetId: x.c.inKindAssetId || null, reason, flaggedBy: email, flaggedAt: FieldValue.serverTimestamp() });
        auditTx(tx, { action: 'legacy_inkind_routed_to_review', actor: email, approvalId: null, fundId, investorId: x.c.investorId || null, assetId: x.c.inKindAssetId || null, version: null, termsHash: null, detail: { commitmentId: x.id, reason } });
        flagged++;
      });
    });
    return { ok: true, flagged };
  });

  return { callables: C, postInKindTranche, gateInKindTx, auditTx, toMinor, storedMinor };
};

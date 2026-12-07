'use strict';
const { createHash } = require('node:crypto');

function requireCondition(condition, code) {
  if (!condition) throw new Error(code);
}

function requireRevision(state, expectedRevision) {
  requireCondition(state.revision === expectedRevision, 'REVISION_CONFLICT');
}

function saveWorkingPlan(state, actor, expectedRevision, tasks) {
  requireCondition(actor.active && actor.id === state.managerId, 'NOT_PROJECT_MANAGER');
  requireRevision(state, expectedRevision);
  requireCondition(validatePlan(tasks), 'INVALID_PLAN');
  return { ...state, working: structuredClone(tasks), revision: state.revision + 1 };
}

function validatePlan(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return false;
  const byId = new Map();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id ||
        !Number.isInteger(task.duration) || task.duration < 0 ||
        !Array.isArray(task.after) || byId.has(task.id)) return false;
    byId.set(task.id, task);
  }
  const visited = new Set();
  const active = new Set();
  function visit(id) {
    if (visited.has(id)) return true;
    if (!byId.has(id) || active.has(id)) return false;
    active.add(id);
    if (!byId.get(id).after.every(visit)) return false;
    active.delete(id);
    visited.add(id);
    return true;
  }
  return tasks.every(({ id }) => visit(id));
}

function approveBaseline(state, actor, expectedRevision, decision, serverNow) {
  requireCondition(actor.active && actor.id === state.approverId &&
    actor.id !== state.managerId, 'NOT_INDEPENDENT_APPROVER');
  requireRevision(state, expectedRevision);
  requireCondition(decision.id === state.decisionId &&
    decision.opportunityId === state.opportunityId, 'DECISION_CHANGED');
  const eligible = decision.type === 'approve' || (
    decision.type === 'approve_conditions' &&
    Array.isArray(decision.conditions) && decision.conditions.length > 0 &&
    decision.conditions.every(condition => condition?.status === 'met')
  );
  requireCondition(eligible, 'DECISION_CONDITIONS_OPEN');
  requireCondition(validatePlan(state.working), 'INVALID_PLAN');
  const baseline = {
    version: state.baselines.length + 1,
    decisionId: decision.id,
    approvedBy: actor.id,
    approvedAt: serverNow().toISOString(),
    tasks: structuredClone(state.working),
  };
  return { ...state, baselines: [...state.baselines, baseline], revision: state.revision + 1 };
}

const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const collection = 'projectExecutionPilots';

// The caller must supply an authenticated principal from the callable context.
// resolveActor must check live membership and project assignment through tx reads.
function createProjectExecutionAdapter({ db, resolveActor, now = () => new Date() }) {
  return async function execute(principal, request) {
    requireCondition(typeof principal === 'string' && !!principal, 'UNAUTHENTICATED');
    requireCondition(request && safeId(request.projectId) && (request.action === 'read' || safeId(request.requestId)), 'INVALID_ID');
    const { projectId, requestId, action, expectedRevision } = request;
    requireCondition(['read', 'save', 'approve'].includes(action), 'UNKNOWN_ACTION');
    requireCondition(action === 'read' || (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0), 'INVALID_REVISION');

    let tasks;
    if (action === 'save') {
      requireCondition(Array.isArray(request.tasks) && request.tasks.length <= 50, 'INVALID_PLAN');
      tasks = request.tasks.map(task => {
        requireCondition(task && safeId(task.id) && Array.isArray(task.after) &&
          task.after.every(safeId) && task.after.length <= 12 &&
          Number.isInteger(task.duration) && task.duration >= 0 && task.duration <= 3650, 'INVALID_PLAN');
        return { id: task.id, duration: task.duration, after: [...new Set(task.after)].sort() };
      });
      requireCondition(validatePlan(tasks), 'INVALID_PLAN');
    }

    const parent = db.collection(collection).doc(projectId);
    const key = action === 'read' ? null : digest([principal, requestId]);
    const receipt = key && parent.collection('operationReceipts').doc(key);
    const audit = key && parent.collection('auditEvents').doc(key);
    const fingerprint = digest([action, expectedRevision, tasks ?? null]);

    return db.runTransaction(async tx => {
      const state = (await tx.get(parent)).data();
      requireCondition(state && state.opportunityId === projectId && Array.isArray(state.baselines), 'PROJECT_NOT_FOUND');
      const actor = await resolveActor(tx, { principal, project: state });
      const assigned = [state.managerId, state.approverId].includes(principal);
      if (action === 'read') {
        requireCondition(actor?.active && actor.id === principal && assigned, 'NOT_AUTHORIZED');
        return { revision: state.revision, working: state.working, baselines: state.baselines };
      }
      requireCondition(actor?.active && actor.id === principal && (
        action === 'save'
          ? actor.id === state.managerId
          : actor.id === state.approverId && actor.id !== state.managerId
      ), 'NOT_AUTHORIZED');

      const prior = (await tx.get(receipt)).data();
      if (prior) {
        requireCondition(prior.fingerprint === fingerprint, 'REQUEST_ID_CONFLICT');
        return { ...prior.result, replayed: true };
      }

      let next;
      if (action === 'save') {
        next = saveWorkingPlan(state, actor, expectedRevision, tasks);
      } else {
        requireCondition(state.baselines.length < 10, 'PILOT_BASELINE_LIMIT');
        const opportunity = (await tx.get(db.collection('opportunities').doc(state.opportunityId))).data();
        const latest = Array.isArray(opportunity?.ic?.decisions) ? opportunity.ic.decisions.at(-1) : null;
        requireCondition(latest && safeId(latest.decisionId), 'DECISION_NOT_ELIGIBLE');
        next = approveBaseline(state, actor, expectedRevision, {
          id: latest.decisionId,
          opportunityId: state.opportunityId,
          type: latest.decision,
          conditions: latest.conditions,
        }, now);
      }

      const changes = { working: next.working, baselines: next.baselines, revision: next.revision };
      requireCondition(Buffer.byteLength(JSON.stringify(changes)) <= 600000, 'PILOT_DOCUMENT_LIMIT');
      const result = { revision: next.revision, baselineCount: next.baselines.length };
      tx.update(parent, changes);
      tx.create(receipt, { fingerprint, result });
      tx.create(audit, { action, principal, revision: next.revision, at: now().toISOString() });
      return { ...result, replayed: false };
    });
  };
}


const errorCodes = {
  INVALID_ID: 'invalid-argument', INVALID_REVISION: 'invalid-argument',
  UNKNOWN_ACTION: 'invalid-argument', INVALID_PLAN: 'invalid-argument',
  NOT_AUTHORIZED: 'permission-denied', NOT_PROJECT_MANAGER: 'permission-denied',
  NOT_INDEPENDENT_APPROVER: 'permission-denied', PROJECT_NOT_FOUND: 'not-found',
  REQUEST_ID_CONFLICT: 'already-exists', REVISION_CONFLICT: 'aborted',
  DECISION_CHANGED: 'failed-precondition', DECISION_NOT_ELIGIBLE: 'failed-precondition',
  DECISION_CONDITIONS_OPEN: 'failed-precondition', PILOT_BASELINE_LIMIT: 'resource-exhausted',
  PILOT_DOCUMENT_LIMIT: 'resource-exhausted',
};

const STAGING_PROJECT = 'real-estate-ledger-staging';
const LOCAL_DEMO_PROJECT = 'demo-opal-project-pilot';

function isLoopbackFirestoreHost(host) {
  const match = /^(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(typeof host === 'string' ? host : '');
  return match !== null && Number(match[2]) <= 65535;
}

// One condition for both registration and the runtime guard.
function pilotAllowed(projectId, firestoreHost) {
  return projectId === STAGING_PROJECT || (projectId === LOCAL_DEMO_PROJECT && isLoopbackFirestoreHost(firestoreHost));
}

// null = do not export the callable at all.
function registrationFor(projectId, firestoreHost) {
  if (!pilotAllowed(projectId, firestoreHost)) return null;
  return projectId === STAGING_PROJECT ? { region: 'me-central1' } : {};
}

module.exports = function makeProjectExecutionPilot({ db, HttpsError, requireEmail, membershipProblem, projectId, emulatorHost }) {
  const enabled = pilotAllowed(projectId, emulatorHost);
  const execute = createProjectExecutionAdapter({
    db,
    async resolveActor(tx, { principal }) {
      const member = await tx.get(db.collection('team_members').doc(principal));
      return membershipProblem(member) ? null : { active: true, id: principal };
    },
  });
  return async request => {
    if (!enabled) throw new HttpsError('failed-precondition', 'Project execution pilot is disabled.');
    const email = requireEmail(request);
    try {
      return await execute(email, request.data);
    } catch (error) {
      if (!Object.hasOwn(errorCodes, error.message)) throw error;
      throw new HttpsError(errorCodes[error.message], error.message);
    }
  };
};
module.exports.pilotAllowed = pilotAllowed;
module.exports.registrationFor = registrationFor;

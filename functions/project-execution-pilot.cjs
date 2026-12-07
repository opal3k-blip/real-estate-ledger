'use strict';
const { createHash } = require('node:crypto');
const schedule = require('./project-execution-schedule.cjs');

function requireCondition(condition, code) {
  if (!condition) throw new Error(code);
}

function requireRevision(state, expectedRevision) {
  requireCondition(state.revision === expectedRevision, 'REVISION_CONFLICT');
}

function saveWorkingPlan(state, actor, expectedRevision, plan) {
  requireCondition(actor.active && actor.id === state.managerId, 'NOT_PROJECT_MANAGER');
  requireRevision(state, expectedRevision);
  requireCondition(schedule.parseStartDate(plan.startDate) !== null, 'INVALID_START_DATE');
  requireCondition(validatePlan(plan.tasks), 'INVALID_PLAN');
  return {
    ...state, working: structuredClone(plan.tasks), startDate: plan.startDate,
    calendar: schedule.CALENDAR, schemaVersion: schedule.SCHEMA_VERSION, revision: state.revision + 1,
  };
}

// Version 2 task shape plus graph rules. Version 1 tasks never pass (they have no kind).
function validatePlan(tasks) {
  return Array.isArray(tasks) && tasks.every(task => schedule.normalizeTask(task) !== null) &&
    schedule.validateGraph(tasks);
}

function approveBaseline(state, actor, expectedRevision, decision, serverNow, ownersEligible = true) {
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
  requireCondition(state.schemaVersion === schedule.SCHEMA_VERSION &&
    schedule.parseStartDate(state.startDate) !== null && validatePlan(state.working), 'PLAN_NOT_UPGRADED');
  // A frozen baseline names who is responsible, and never one of its own approver's activities.
  requireCondition(state.working.every(task => task.owner), 'OWNER_REQUIRED');
  requireCondition(state.working.every(task => task.owner !== actor.id), 'APPROVER_OWNS_ACTIVITY');
  requireCondition(ownersEligible, 'OWNER_NOT_ELIGIBLE');
  const baseline = {
    version: state.baselines.length + 1,
    decisionId: decision.id,
    approvedBy: actor.id,
    approvedAt: serverNow().toISOString(),
    schemaVersion: schedule.SCHEMA_VERSION,
    startDate: state.startDate,
    calendar: state.calendar,
    tasks: structuredClone(state.working),
  };
  return { ...state, baselines: [...state.baselines, baseline], revision: state.revision + 1 };
}

const { safeId } = schedule;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const collection = 'projectExecutionPilots';

// The caller must supply an authenticated principal from the callable context.
// resolveActor must check live membership and project assignment through tx reads.
// Read view. Stored data is never rewritten by a read. Version 1 data is shown through readTask.
function viewOf(startDate, tasks) {
  const view = tasks.map(schedule.readTask);
  return { tasks: view, schedule: schedule.computeSchedule(view, startDate) };
}

function readView(state) {
  const working = viewOf(state.startDate ?? null, state.working);
  return {
    revision: state.revision,
    schemaVersion: state.schemaVersion ?? 1,
    startDate: state.startDate ?? null,
    calendar: state.calendar ?? null,
    working: working.tasks,
    workingSchedule: working.schedule,
    baselines: state.baselines.map(baseline => {
      const view = viewOf(baseline.startDate ?? null, baseline.tasks);
      return {
        ...baseline, schemaVersion: baseline.schemaVersion ?? 1, startDate: baseline.startDate ?? null,
        calendar: baseline.calendar ?? null, tasks: view.tasks, schedule: view.schedule,
      };
    }),
  };
}

function createProjectExecutionAdapter({ db, resolveActor, membershipProblem, now = () => new Date() }) {
  return async function execute(principal, request) {
    requireCondition(typeof principal === 'string' && !!principal, 'UNAUTHENTICATED');
    requireCondition(request && safeId(request.projectId) && (request.action === 'read' || safeId(request.requestId)), 'INVALID_ID');
    const { projectId, requestId, action, expectedRevision } = request;
    requireCondition(['read', 'save', 'approve'].includes(action), 'UNKNOWN_ACTION');
    requireCondition(action === 'read' || (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0), 'INVALID_REVISION');

    let tasks;
    let startDate;
    if (action === 'save') {
      requireCondition(schedule.parseStartDate(request.startDate) !== null, 'INVALID_START_DATE');
      startDate = request.startDate;
      requireCondition(Array.isArray(request.tasks) && request.tasks.length <= schedule.MAX_TASKS, 'INVALID_PLAN');
      tasks = request.tasks.map(task => {
        const normalized = schedule.normalizeTask(task);
        requireCondition(normalized !== null, 'INVALID_PLAN');
        return normalized;
      });
      requireCondition(validatePlan(tasks), 'INVALID_PLAN');
    }

    const parent = db.collection(collection).doc(projectId);
    const key = action === 'read' ? null : digest([principal, requestId]);
    const receipt = key && parent.collection('operationReceipts').doc(key);
    const audit = key && parent.collection('auditEvents').doc(key);
    const fingerprint = digest([action, expectedRevision, startDate ?? null, tasks ?? null]);

    return db.runTransaction(async tx => {
      const state = (await tx.get(parent)).data();
      requireCondition(state && state.opportunityId === projectId && Array.isArray(state.baselines), 'PROJECT_NOT_FOUND');
      const actor = await resolveActor(tx, { principal, project: state });
      const assigned = [state.managerId, state.approverId].includes(principal);
      if (action === 'read') {
        requireCondition(actor?.active && actor.id === principal && assigned, 'NOT_AUTHORIZED');
        return readView(state);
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

      // Owners must be active members. Checked in this transaction, after the revision check.
      const ownersEligible = async plan => {
        const owners = schedule.ownersOf(plan);
        if (!owners.length) return true;
        const snaps = await tx.getAll(...owners.map(email => db.collection('team_members').doc(email)));
        return snaps.every(snap => !membershipProblem(snap));
      };

      let next;
      if (action === 'save') {
        requireRevision(state, expectedRevision);
        requireCondition(await ownersEligible(tasks), 'OWNER_NOT_ELIGIBLE');
        next = saveWorkingPlan(state, actor, expectedRevision, { startDate, tasks });
      } else {
        requireCondition(state.baselines.length < 10, 'PILOT_BASELINE_LIMIT');
        const opportunity = (await tx.get(db.collection('opportunities').doc(state.opportunityId))).data();
        const latest = Array.isArray(opportunity?.ic?.decisions) ? opportunity.ic.decisions.at(-1) : null;
        requireCondition(latest && safeId(latest.decisionId), 'DECISION_NOT_ELIGIBLE');
        const upgraded = state.schemaVersion === schedule.SCHEMA_VERSION && validatePlan(state.working);
        next = approveBaseline(state, actor, expectedRevision, {
          id: latest.decisionId,
          opportunityId: state.opportunityId,
          type: latest.decision,
          conditions: latest.conditions,
        }, now, upgraded ? await ownersEligible(state.working) : true);
      }

      const changes = { working: next.working, baselines: next.baselines, revision: next.revision };
      if (action === 'save') Object.assign(changes, { startDate: next.startDate, calendar: next.calendar, schemaVersion: next.schemaVersion });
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
  INVALID_ID: 'invalid-argument', INVALID_REVISION: 'invalid-argument', INVALID_START_DATE: 'invalid-argument',
  OWNER_NOT_ELIGIBLE: 'failed-precondition', OWNER_REQUIRED: 'failed-precondition', APPROVER_OWNS_ACTIVITY: 'failed-precondition', PLAN_NOT_UPGRADED: 'failed-precondition',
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
    membershipProblem,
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

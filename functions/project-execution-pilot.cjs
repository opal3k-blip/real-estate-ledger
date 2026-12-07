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

const actualFields = ['status', 'actualStart', 'actualFinish'];
const MAX_ACTUAL_VERSION = 200;
const HISTORY_LIMIT = 50;
// One sortable string per event: time, then life of the id, then version, then a retire after the record it closes.
const orderKey = (at, incarnation, version, type) => [at, String(incarnation).padStart(6, '0'), String(version).padStart(4, '0'), type === 'retire' ? '1' : '0'].join('|');

// Public shape of a stored actual. Retired actuals (their activity was removed) are never shown.
const actualView = doc => ({
  activityId: doc.activityId, status: doc.status, actualStart: doc.actualStart, actualFinish: doc.actualFinish,
  kind: doc.kind, version: doc.version, createdBy: doc.createdBy, createdAt: doc.createdAt,
  updatedBy: doc.updatedBy, updatedAt: doc.updatedAt,
});

function readView(state, actualDocs = [], principal = null) {
  const working = viewOf(state.startDate ?? null, state.working);
  const baselines = state.baselines.map(baseline => {
    const view = viewOf(baseline.startDate ?? null, baseline.tasks);
    return {
      ...baseline, schemaVersion: baseline.schemaVersion ?? 1, startDate: baseline.startDate ?? null,
      calendar: baseline.calendar ?? null, tasks: view.tasks, schedule: view.schedule,
    };
  });
  const latest = baselines.at(-1) ?? null;
  const live = actualDocs.filter(doc => !doc.retired && working.tasks.some(task => task.id === doc.activityId));
  const variance = live.filter(doc => doc.status !== 'not_started').map(doc => ({
    activityId: doc.activityId, baselineVersion: latest?.version ?? null,
    ...schedule.varianceOf({ baseline: latest, task: working.tasks.find(task => task.id === doc.activityId), actual: doc, baselineFloor: doc.baselineFloor ?? 0 }),
  }));
  return {
    revision: state.revision,
    schemaVersion: state.schemaVersion ?? 1,
    startDate: state.startDate ?? null,
    calendar: state.calendar ?? null,
    working: working.tasks,
    workingSchedule: working.schedule,
    baselines,
    viewer: { role: principal === state.managerId ? 'manager' : 'approver', canRecordActual: principal === state.managerId },
    actuals: live.map(actualView),
    variance,
  };
}

// Shape and date rules that need no stored state. Dates must be real working days (Sun-Thu) and not after
// today in Riyadh. No rolling of dates: work on a day off is not supported yet.
function recordedActual(request, now) {
  const actualStart = request.actualStart ?? null;
  const actualFinish = request.actualFinish ?? null;
  const { status } = request;
  requireCondition(schedule.ACTUAL_STATUSES.includes(status), 'INVALID_ACTUAL');
  for (const date of [actualStart, actualFinish]) requireCondition(date === null || schedule.parseStartDate(date) !== null, 'INVALID_ACTUAL');
  requireCondition(status !== 'not_started' || (actualStart === null && actualFinish === null), 'INVALID_ACTUAL');
  requireCondition(status !== 'in_progress' || (actualStart !== null && actualFinish === null), 'INVALID_ACTUAL');
  requireCondition(status !== 'completed' || actualFinish !== null, 'INVALID_ACTUAL');
  for (const date of [actualStart, actualFinish]) requireCondition(date === null || schedule.isWorkday(date), 'ACTUAL_DATE_NOT_WORKDAY');
  const today = schedule.riyadhToday(now());
  for (const date of [actualStart, actualFinish]) requireCondition(date === null || date <= today, 'ACTUAL_DATE_IN_FUTURE');
  requireCondition(actualStart === null || actualFinish === null || actualFinish >= actualStart, 'INVALID_ACTUAL');
  return { status, actualStart, actualFinish };
}

function createProjectExecutionAdapter({ db, resolveActor, membershipProblem, now = () => new Date() }) {
  return async function execute(principal, request) {
    requireCondition(typeof principal === 'string' && !!principal, 'UNAUTHENTICATED');
    const reads = ['read', 'actualHistory'];
    requireCondition(request && safeId(request.projectId) && (reads.includes(request.action) || safeId(request.requestId)), 'INVALID_ID');
    const { projectId, requestId, action, expectedRevision } = request;
    requireCondition(['read', 'save', 'approve', 'recordActual', 'actualHistory'].includes(action), 'UNKNOWN_ACTION');
    requireCondition(!['save', 'approve'].includes(action) || (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0), 'INVALID_REVISION');

    let actual;
    if (action === 'recordActual' || action === 'actualHistory') requireCondition(safeId(request.activityId), 'INVALID_ID');
    if (action === 'recordActual') {
      requireCondition(Number.isSafeInteger(request.expectedVersion) && request.expectedVersion >= 0, 'INVALID_REVISION');
      actual = recordedActual(request, now);
    }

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
    const key = reads.includes(action) ? null : digest([principal, requestId]);
    const receipt = key && parent.collection('operationReceipts').doc(key);
    const audit = key && parent.collection('auditEvents').doc(key);
    const fingerprint = action === 'recordActual'
      ? digest([action, request.activityId, request.expectedVersion, actual.status, actual.actualStart, actual.actualFinish])
      : digest([action, expectedRevision, startDate ?? null, tasks ?? null]);
    const actualsRef = parent.collection('actuals');
    const eventsOf = activityId => actualsRef.doc(activityId).collection('events');

    return db.runTransaction(async tx => {
      const state = (await tx.get(parent)).data();
      requireCondition(state && state.opportunityId === projectId && Array.isArray(state.baselines), 'PROJECT_NOT_FOUND');
      const actor = await resolveActor(tx, { principal, project: state });
      const assigned = [state.managerId, state.approverId].includes(principal);
      if (action === 'read') {
        requireCondition(actor?.active && actor.id === principal && assigned, 'NOT_AUTHORIZED');
        return readView(state, (await tx.get(actualsRef)).docs.map(doc => doc.data()), principal);
      }
      if (action === 'actualHistory') {
        requireCondition(actor?.active && actor.id === principal && assigned, 'NOT_AUTHORIZED');
        // Newest first, bounded in the query itself: one single-field index (automatic), at most HISTORY_LIMIT documents read.
        const found = await tx.get(eventsOf(request.activityId).orderBy('order', 'desc').limit(HISTORY_LIMIT));
        const events = found.docs.map(doc => { const { order, ...event } = doc.data(); return event; });
        return { activityId: request.activityId, events };
      }
      requireCondition(actor?.active && actor.id === principal && (
        action === 'save' || action === 'recordActual'
          ? actor.id === state.managerId
          : actor.id === state.approverId && actor.id !== state.managerId
      ), 'NOT_AUTHORIZED');

      const prior = (await tx.get(receipt)).data();
      if (prior) {
        requireCondition(prior.fingerprint === fingerprint, 'REQUEST_ID_CONFLICT');
        return { ...prior.result, replayed: true };
      }

      if (action === 'recordActual') {
        // Writes only actuals/{id}, actuals/{id}/events/{key} and the receipt. The plan document is read, never updated.
        const task = state.working.find(item => item.id === request.activityId);
        requireCondition(task, 'ACTIVITY_NOT_FOUND');
        requireCondition(state.schemaVersion === schedule.SCHEMA_VERSION && task.kind, 'PLAN_NOT_UPGRADED');
        const milestone = task.kind === 'milestone';
        requireCondition(!milestone || (actual.status !== 'in_progress' && actual.actualStart === null), 'INVALID_ACTUAL');
        requireCondition(milestone || actual.status !== 'completed' || actual.actualStart !== null, 'INVALID_ACTUAL');
        const ref = actualsRef.doc(request.activityId);
        const stored = (await tx.get(ref)).data();
        const current = stored && !stored.retired ? stored : null;
        const version = current ? current.version : 0;
        requireCondition(request.expectedVersion === version, 'ACTUAL_VERSION_CONFLICT');
        requireCondition(version < MAX_ACTUAL_VERSION, 'ACTUAL_VERSION_LIMIT');
        const at = now().toISOString();
        const incarnation = stored ? stored.incarnation + (stored.retired ? 1 : 0) : 1;
        const doc = {
          activityId: request.activityId, incarnation, version: version + 1, kind: task.kind, ...actual, retired: false,
          baselineFloor: stored?.baselineFloor ?? 0,
          createdBy: current ? current.createdBy : principal, createdAt: current ? current.createdAt : at,
          updatedBy: principal, updatedAt: at,
        };
        const result = { version: doc.version, incarnation };
        tx.set(ref, doc);
        tx.create(eventsOf(doc.activityId).doc(key), {
          order: orderKey(at, incarnation, doc.version, 'record'),
          type: 'record', activityId: doc.activityId, incarnation, version: doc.version,
          before: current ? Object.fromEntries(actualFields.map(field => [field, current[field]])) : null,
          after: actual, principal, at,
        });
        tx.create(receipt, { fingerprint, result });
        return { ...result, replayed: false };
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

      // An activity removed from the plan retires its actual, so a later activity that reuses the id starts empty. Every removed id
      // also records how many baselines existed at that moment (`baselineFloor`), so baselines approved earlier are never
      // used as the yardstick for the next activity that takes the id. An id that never had an actual gets a bare retired marker.
      const retiring = [];
      if (action === 'save') {
        const kept = new Set(tasks.map(task => task.id));
        const removed = state.working.map(task => task.id).filter(id => !kept.has(id));
        if (removed.length) {
          const snaps = await tx.getAll(...removed.map(id => actualsRef.doc(id)));
          removed.forEach((id, index) => retiring.push({ id, stored: snaps[index].exists ? snaps[index].data() : null }));
        }
      }

      const changes = { working: next.working, baselines: next.baselines, revision: next.revision };
      if (action === 'save') Object.assign(changes, { startDate: next.startDate, calendar: next.calendar, schemaVersion: next.schemaVersion });
      requireCondition(Buffer.byteLength(JSON.stringify(changes)) <= 600000, 'PILOT_DOCUMENT_LIMIT');
      const result = { revision: next.revision, baselineCount: next.baselines.length };
      tx.update(parent, changes);
      const floor = state.baselines.length;
      for (const { id, stored } of retiring) {
        const at = now().toISOString();
        const ref = actualsRef.doc(id);
        if (!stored) {
          tx.create(ref, {
            activityId: id, incarnation: 0, version: 0, kind: null, status: 'not_started', actualStart: null, actualFinish: null,
            retired: true, retiredAt: at, retiredAtRevision: next.revision, baselineFloor: floor,
            createdBy: principal, createdAt: at, updatedBy: principal, updatedAt: at,
          });
        } else if (stored.retired) {
          tx.update(ref, { retiredAt: at, retiredAtRevision: next.revision, baselineFloor: floor });
        } else {
          tx.update(ref, { retired: true, retiredAt: at, retiredAtRevision: next.revision, baselineFloor: floor });
          tx.create(eventsOf(id).doc(digest([principal, requestId, 'retire', id])), {
            order: orderKey(at, stored.incarnation, stored.version, 'retire'),
            type: 'retire', activityId: id, incarnation: stored.incarnation, version: stored.version,
            before: Object.fromEntries(actualFields.map(field => [field, stored[field]])), after: null, principal, at,
          });
        }
      }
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
  INVALID_ACTUAL: 'invalid-argument', ACTUAL_DATE_NOT_WORKDAY: 'invalid-argument', ACTUAL_DATE_IN_FUTURE: 'invalid-argument',
  ACTIVITY_NOT_FOUND: 'not-found', ACTUAL_VERSION_CONFLICT: 'aborted', ACTUAL_VERSION_LIMIT: 'resource-exhausted',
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

module.exports = function makeProjectExecutionPilot({ db, HttpsError, requireEmail, membershipProblem, projectId, emulatorHost, now }) {
  const enabled = pilotAllowed(projectId, emulatorHost);
  const execute = createProjectExecutionAdapter({
    db,
    membershipProblem,
    ...(now && { now }),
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

'use strict';
// Pure scheduling and plan-shape rules for the project execution pilot (schema version 2).
// No I/O, no clock. Calendar SUN_THU: Sunday to Thursday are working days; Friday and Saturday are off.
// No public holidays are modelled. A holiday calendar would be a new calendar name, never an edit of SUN_THU,
// so dates of approved baselines never move.

const CALENDAR = 'SUN_THU';
const SCHEMA_VERSION = 2;
const MAX_TASKS = 50;
const MAX_AFTER = 12;
const MAX_DURATION = 3650;
const DAY_MS = 86400000;
// Working week positions by JS getUTCDay(): Sun 0 ... Thu 4. Fri 5 and Sat 6 are off.
const WORKING_POSITIONS = 5;

const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);

// Text shown in the UI. Trimmed, bounded in code points, no control or bidirectional-override characters.
function cleanText(value, min, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const length = Array.from(text).length;
  if (length < min || length > max) return null;
  if (/[\p{Cc}‪-‮⁦-⁩]/u.test(text)) return null;
  return text;
}

function cleanOwner(value) {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const email = value.trim().toLowerCase();
  // The address is used as a Firestore document ID (team_members/{email}): no "/" and not a reserved __id__.
  if (email.length > 254 || !/^[^\s@/]{1,64}@[^\s@/]+\.[^\s@/]+$/.test(email) || /^__.*__$/.test(email)) return undefined;
  return email;
}

// Real calendar date, YYYY-MM-DD, years 2000-2100. Returns a UTC midnight timestamp or null.
function parseStartDate(value) {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  if (year < 2000 || year > 2100) return null;
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return time;
}

const isoDate = time => new Date(time).toISOString().slice(0, 10);

// Date of working-day index n (0 = first working day on or after startDate). O(1).
function workdayDate(startDate, index) {
  const start = parseStartDate(startDate);
  if (start === null || !Number.isSafeInteger(index) || index < 0) return null;
  const weekday = new Date(start).getUTCDay();
  const position = weekday <= 4 ? weekday : 0;
  const first = weekday <= 4 ? start : start + (weekday === 5 ? 2 : 1) * DAY_MS;
  const steps = position + index;
  const weeks = Math.floor(steps / WORKING_POSITIONS);
  const offset = (steps % WORKING_POSITIONS) - position;
  return isoDate(first + (weeks * 7 + offset) * DAY_MS);
}

// Normalise one request task to the v2 shape, or return null.
function normalizeTask(task) {
  if (!task || typeof task !== 'object' || !safeId(task.id)) return null;
  const name = cleanText(task.name, 1, 80);
  const phase = cleanText(task.phase, 1, 60);
  const owner = Object.hasOwn(task, 'owner') ? cleanOwner(task.owner) : undefined;
  if (name === null || phase === null || owner === undefined) return null;
  if (task.kind !== 'task' && task.kind !== 'milestone') return null;
  if (!Number.isInteger(task.duration) || task.duration < 0 || task.duration > MAX_DURATION) return null;
  if (task.kind === 'milestone' ? task.duration !== 0 : task.duration < 1) return null;
  if (!Array.isArray(task.after) || task.after.length > MAX_AFTER || !task.after.every(safeId)) return null;
  return {
    id: task.id, name, phase, kind: task.kind, duration: task.duration, owner,
    after: [...new Set(task.after)].sort(),
  };
}

// Graph rules: non-empty, unique ids, every dependency exists, no cycles.
function validateGraph(tasks) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > MAX_TASKS) return false;
  const byId = new Map();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id || !Array.isArray(task.after) || byId.has(task.id)) return false;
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

// Working-day indices for every task, in task order, or null when the graph is invalid.
// A task occupies [start, end). A milestone has start === end and is dated on the last working day of its
// predecessors (or day 0 when there is none). Dates are null when startDate is null (legacy, unscheduled plans).
function computeSchedule(tasks, startDate = null) {
  if (!validateGraph(tasks)) return null;
  if (startDate !== null && parseStartDate(startDate) === null) return null;
  const byId = new Map(tasks.map(task => [task.id, task]));
  const spans = new Map();
  function span(id) {
    if (spans.has(id)) return spans.get(id);
    const task = byId.get(id);
    const start = Math.max(0, ...task.after.map(parent => span(parent).end));
    const result = { start, end: start + task.duration };
    spans.set(id, result);
    return result;
  }
  return tasks.map(task => {
    const { start, end } = span(task.id);
    const milestone = task.duration === 0;
    const lastIndex = milestone ? Math.max(0, start - 1) : end - 1;
    return {
      id: task.id, start, end,
      startDate: startDate === null ? null : workdayDate(startDate, milestone ? lastIndex : start),
      endDate: startDate === null ? null : workdayDate(startDate, lastIndex),
    };
  });
}

// Read-side view of any stored task. Version 1 tasks (id, duration, after) are shown, never rewritten.
function readTask(task) {
  if (task && (task.kind === 'task' || task.kind === 'milestone')) return task;
  return {
    id: task.id, name: task.id, phase: '', kind: task.duration === 0 ? 'milestone' : 'task',
    duration: task.duration, owner: null, after: task.after, legacy: true,
  };
}

const ownersOf = tasks => [...new Set(tasks.map(task => task.owner).filter(Boolean))].sort();

module.exports = {
  CALENDAR, SCHEMA_VERSION, MAX_TASKS, safeId, parseStartDate, workdayDate,
  normalizeTask, validateGraph, computeSchedule, readTask, ownersOf,
};

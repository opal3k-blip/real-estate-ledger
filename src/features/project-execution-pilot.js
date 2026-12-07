// Staging-only editor for a provisioned pilot project keyed by opportunity ID.
const pilotProject = 'real-estate-ledger-staging';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

// Pure helpers (no DOM). Dates and day indices come from the server; the client holds no calendar rules.
export function draftFromData(data) {
  return {
    startDate: data.startDate ?? '',
    tasks: data.working.map(task => ({
      id: task.id, name: task.name, phase: task.phase, kind: task.kind, duration: task.duration,
      owner: task.owner ?? '', after: [...task.after],
    })),
  };
}

export function payloadFromDraft(draft) {
  return {
    startDate: draft.startDate,
    tasks: draft.tasks.map(task => ({
      id: task.id, name: task.name, phase: task.phase, kind: task.kind,
      duration: task.kind === 'milestone' ? 0 : task.duration,
      owner: task.owner.trim() ? task.owner.trim() : null,
      after: task.after,
    })),
  };
}

export function nextActivityId(tasks) {
  const used = new Set(tasks.map(task => task.id));
  for (let n = tasks.length + 1; ; n++) if (!used.has('A' + n)) return 'A' + n;
}

// Rows for the timeline: saved forecast against the latest approved baseline, matched by activity id.
export function timelineModel(data) {
  const latest = data.baselines.at(-1);
  const spanOf = (schedule, id) => schedule?.find(item => item.id === id) ?? null;
  const rows = data.working.map(task => ({
    id: task.id, name: task.name, kind: task.kind,
    forecast: spanOf(data.workingSchedule, task.id),
    approved: spanOf(latest?.schedule, task.id),
  }));
  for (const task of latest?.tasks ?? []) {
    if (!rows.some(row => row.id === task.id)) {
      rows.push({ id: task.id, name: task.name, kind: task.kind, forecast: null, approved: spanOf(latest.schedule, task.id) });
    }
  }
  return { rows, legacyBaseline: !!latest && latest.startDate === null };
}

const STATUS_LABELS = { not_started: 'لم يبدأ', in_progress: 'قيد التنفيذ', completed: 'مكتمل' };
const REASON_LABELS = {
  BASELINE_UNDATED: 'خط الأساس قديم بلا تقويم، لا يُحسب انحراف',
  NO_BASELINE: 'لا يوجد خط أساس معتمد',
  NOT_IN_BASELINE: 'النشاط ليس في خط الأساس',
  BASELINE_PREDATES_ACTIVITY: 'خط الأساس أقدم من هذا النشاط (رمز أُعيد استخدامه)، لا يُحسب انحراف',
  KIND_CHANGED: 'تغيّر نوع النشاط بعد التسجيل',
  NOT_RECORDED: '—',
};

// One figure from the server: { value, reason }. Positive = later than the baseline, in working days.
export function varianceLabel(figure) {
  if (!figure || figure.value === null || figure.value === undefined) return REASON_LABELS[figure?.reason] ?? '—';
  if (figure.value === 0) return 'في الموعد';
  return Math.abs(figure.value) + ' يوم عمل ' + (figure.value > 0 ? 'تأخر' : 'تبكير');
}

// Rows of the actuals table: one per planned activity, with its stored actual and variance (all from the server).
export function actualRows(data) {
  return data.working.map(task => {
    const actual = data.actuals?.find(item => item.activityId === task.id) ?? null;
    const variance = data.variance?.find(item => item.activityId === task.id) ?? null;
    return { task, actual, variance };
  });
}

export function actualPayload(row, form) {
  const milestone = row.task.kind === 'milestone';
  return {
    activityId: row.task.id,
    expectedVersion: row.actual?.version ?? 0,
    status: form.status,
    actualStart: milestone || form.status === 'not_started' ? null : (form.actualStart || null),
    actualFinish: form.status === 'completed' ? (form.actualFinish || null) : null,
  };
}

export function historyLine(event) {
  const label = state => (state ? STATUS_LABELS[state.status] + (state.actualStart ? ' ' + state.actualStart : '') + (state.actualFinish ? ' ← ' + state.actualFinish : '') : '—');
  return (event.type === 'retire' ? 'حُذف النشاط · ' + label(event.before) : 'الإصدار ' + event.version + ' · ' + label(event.before) + ' ⟵ ' + label(event.after)) +
    ' · ' + event.principal + ' · ' + event.at;
}

function spanText(label, span) {
  if (!span) return label + ': -';
  const days = 'يوم ' + span.start + (span.end === span.start ? '' : ' إلى ' + span.end);
  return label + ': ' + (span.startDate
    ? (span.startDate === span.endDate ? span.startDate : span.startDate + ' ← ' + span.endDate)
    : days);
}

export function renderTimeline(data) {
  const section = element('section');
  section.append(element('h4', 'الجدول الزمني للمشروع'));
  const { rows, legacyBaseline } = timelineModel(data);
  if (!rows.length || (!data.workingSchedule && !data.baselines.length)) {
    section.append(element('p', rows.length ? 'تعذّر رسم الجدول. راجع تبعيات الأنشطة.' : 'لا توجد أنشطة لعرضها.'));
    return section;
  }
  if (legacyBaseline) section.append(element('p', 'خط الأساس المعتمد قديم بلا تقويم؛ المقارنة بأرقام الأيام فقط.'));
  const ends = rows.flatMap(row => [row.forecast?.end, row.approved?.end]).filter(Number.isFinite);
  const scale = Math.max(1, ...ends);
  section.append(element('p', 'التقويم: الأحد–الخميس · أرقام الأيام من بداية الخطة: 0 إلى ' + scale));
  for (const row of rows) {
    const block = element('div');
    block.append(element('strong', row.name + (row.name === row.id ? '' : ' (' + row.id + ')') + (row.kind === 'milestone' ? ' ◆' : '')));
    for (const [label, span, color] of [
      ['التوقع المحفوظ', row.forecast, '#2563eb'],
      ['خط الأساس المعتمد', row.approved, '#15803d'],
    ]) {
      block.append(element('div', spanText(label, span)));
      if (!span) continue;
      const track = element('div');
      track.setAttribute('aria-hidden', 'true');
      track.style.cssText = 'position:relative;height:10px;background:#e2e8f0;margin:4px 0 8px';
      const bar = element('span');
      const milestone = row.kind === 'milestone';
      bar.style.cssText = 'position:absolute;height:100%;border-radius:3px;min-width:' + (milestone ? '10px' : '3px');
      bar.style.insetInlineStart = (span.start / scale * 100) + '%';
      bar.style.width = milestone ? '10px' : ((span.end - span.start) / scale * 100) + '%';
      bar.style.backgroundColor = color;
      if (milestone) bar.style.transform = 'rotate(45deg)';
      track.append(bar);
      block.append(track);
    }
    section.append(block);
  }
  return section;
}

// core.render() rebuilds the whole #app markup on every snapshot (presence beat every 25 s, colleagues' edits, ...). That detaches the plan
// panel from the page and drops the unsaved draft and the caret. The panel node, with its listeners and typed values, outlives the
// render, so after each render the same node is put back into the new slot. State is kept for ONE opportunity: the one whose
// panel was opened. Another opportunity, sign-out or user switch forgets it, so no draft ever follows the person elsewhere.
const live = { projectId: null, panel: null, focus: null, composing: false };
const listened = new WeakSet();

function forgetPanel() {
  live.projectId = live.panel = live.focus = null;
  live.composing = false;
}

function watchPanel(panel) {
  if (listened.has(panel)) return;
  listened.add(panel);
  panel.addEventListener('compositionstart', () => { live.composing = true; });
  panel.addEventListener('compositionend', () => { live.composing = false; });
  panel.addEventListener('focusout', event => { if (!event.relatedTarget) return; live.composing = false; });
}

// Called right before every render: remembers which field of the panel has the caret.
function rememberFocus() {
  const field = document.activeElement;
  live.focus = null;
  if (!live.panel || field === live.panel || !live.panel.contains(field)) return;
  let start = null; let end = null; let direction = 'none';
  try { start = field.selectionStart; end = field.selectionEnd; direction = field.selectionDirection ?? 'none'; } catch { /* date, number, email */ }
  live.focus = { field, start, end, direction };
}

// Called right after every render.
function restorePanel(core) {
  if (!live.panel) return;
  if (core.openDetailId !== live.projectId) { forgetPanel(); return; }
  const slot = document.querySelector('#app [data-project-execution-body]');
  if (!slot) { forgetPanel(); return; }
  if (slot !== live.panel) slot.replaceWith(live.panel);
  const focus = live.focus;
  live.focus = null;
  if (!focus || !live.panel.contains(focus.field)) return;
  focus.field.focus({ preventScroll: true });
  if (focus.start === null) return;
  try { focus.field.setSelectionRange(focus.start, focus.end, focus.direction); } catch { /* type without selection */ }
}

export function registerProjectExecutionPilot(core) {
  // Same contract as the fund valuation panel: a render is held only while an IME composition is open inside the panel.
  if (typeof core.registerRenderGate === 'function') {
    core.registerRenderGate(() => { rememberFocus(); return live.composing && live.panel?.isConnected === true; });
  }
  if (typeof core.registerRenderEnd === 'function') core.registerRenderEnd(() => restorePanel(core));
  if (typeof core.registerSessionTeardown === 'function') core.registerSessionTeardown(forgetPanel);

  core.registerMemoTopSection((_data, _computed, record, context) => {
    try {
      if (firebase.app().options.projectId !== pilotProject || !context?.interactive || !record?.id || record.id !== core.openDetailId) return '';
    } catch {
      return '';
    }
    return '<section class="card"><h3>تنفيذ المشروع · تجريبي</h3>' +
      '<button type="button" data-action="project-execution-load">فتح خطة المشروع</button>' +
      '<div data-project-execution-body aria-live="polite"></div></section>';
  });

  core.registerActionHandler((action, button) => {
    if (action !== 'project-execution-load') return false;
    const panel = button.parentElement.querySelector('[data-project-execution-body]');
    const projectId = core.openDetailId;
    live.projectId = projectId;
    live.panel = panel;
    watchPanel(panel);
    const app = firebase.app();
    const functions = app.options.projectId === 'real-estate-ledger-staging'
      ? app.functions('me-central1')
      : firebase.functions();
    const call = functions.httpsCallable('projectExecutionPilot');
    button.disabled = true;
    void openProjectEditor({ panel, projectId, call }).finally(() => { button.disabled = false; });
    return true;
  });
}

async function openProjectEditor({ panel, projectId, call }) {
  const status = element('p', 'جارٍ تحميل الخطة…');
  status.setAttribute('role', 'status');
  const form = element('form');
  panel.replaceChildren(status, form);
  let revision;
  let pending;
  let current; // { draft, saved } of the plan table, kept so recording an actual never discards plan edits

  // `carried` keeps unsaved edits when rows are added or removed; `data` is always the last server read.
  function paint(data, carried) {
    revision = data.revision;
    const draft = carried?.draft ?? draftFromData(data);
    const saved = carried?.saved ?? JSON.stringify(payloadFromDraft(draftFromData(data)));
    current = { draft, saved };
    const dirty = () => JSON.stringify(payloadFromDraft(draft)) !== saved;
    form.replaceChildren();
    form.append(element('p', 'إصدار الخطة: ' + revision + ' · نسخ خط الأساس: ' + data.baselines.length));
    if (data.schemaVersion < 2) {
      form.append(element('p', 'خطة قديمة بلا تاريخ بداية ولا مراحل أو مالكين. أكمل البيانات واحفظ لترقيتها، ولا يمكن اعتمادها قبل ذلك.'));
    }
    const dateLabel = element('label', 'تاريخ بداية المشروع (ميلادي): ');
    const dateInput = element('input');
    dateInput.type = 'date';
    dateInput.required = true;
    dateInput.value = draft.startDate;
    dateInput.oninput = () => { draft.startDate = dateInput.value; };
    dateLabel.append(dateInput);
    form.append(dateLabel);

    const table = element('table');
    const head = element('tr');
    for (const label of ['الرمز', 'النشاط', 'المرحلة', 'النوع', 'المدة المعتمدة', 'المدة (أيام عمل)', 'المالك (البريد)', 'المهام السابقة', '']) {
      const cell = element('th', label);
      cell.scope = 'col';
      head.append(cell);
    }
    table.createTHead().append(head);
    const body = table.createTBody();
    const latest = data.baselines.at(-1);
    for (const task of draft.tasks) {
      const row = body.insertRow();
      row.insertCell().textContent = task.id;
      const field = (key, label, type = 'text') => {
        const input = element('input');
        input.type = type;
        input.value = task[key];
        input.setAttribute('aria-label', label + ' ' + task.id);
        input.oninput = () => { task[key] = type === 'number' ? input.valueAsNumber : input.value; };
        row.insertCell().append(input);
        return input;
      };
      field('name', 'اسم النشاط').required = true;
      field('phase', 'مرحلة').required = true;
      const kind = element('select');
      for (const [value, label] of [['task', 'نشاط'], ['milestone', 'معلم']]) {
        const option = element('option', label);
        option.value = value;
        kind.append(option);
      }
      kind.value = task.kind;
      kind.setAttribute('aria-label', 'نوع ' + task.id);
      row.insertCell().append(kind);
      row.insertCell().textContent = latest?.tasks?.find(item => item.id === task.id)?.duration ?? '—';
      const duration = field('duration', 'مدة', 'number');
      duration.min = '1';
      duration.max = '3650';
      duration.required = true;
      duration.disabled = task.kind === 'milestone';
      kind.onchange = () => {
        task.kind = kind.value;
        if (task.kind === 'milestone') task.duration = 0;
        else if (!(task.duration >= 1)) task.duration = 1;
        duration.value = task.duration;
        duration.disabled = task.kind === 'milestone';
      };
      field('owner', 'مالك', 'email');
      const predecessors = element('input');
      predecessors.value = task.after.join(', ');
      predecessors.setAttribute('aria-label', 'المهام السابقة لـ ' + task.id);
      predecessors.oninput = () => { task.after = predecessors.value.split(/[,،]/).map(value => value.trim()).filter(Boolean); };
      row.insertCell().append(predecessors);
      const remove = element('button', 'حذف');
      remove.type = 'button';
      remove.onclick = () => {
        draft.tasks.splice(draft.tasks.indexOf(task), 1);
        for (const other of draft.tasks) other.after = other.after.filter(id => id !== task.id);
        paint(data, { draft, saved });
      };
      row.insertCell().append(remove);
    }
    form.append(table);
    const add = element('button', 'إضافة نشاط');
    add.type = 'button';
    add.onclick = () => {
      draft.tasks.push({ id: nextActivityId(draft.tasks), name: '', phase: '', kind: 'task', duration: 1, owner: '', after: [] });
      paint(data, { draft, saved });
    };
    form.append(add);
    form.append(renderTimeline(data));
    form.append(renderActuals(data));
    const save = element('button', 'حفظ التوقع');
    const approve = element('button', 'اعتماد الخط المحفوظ');
    const reload = element('button', 'إعادة قراءة الخطة');
    save.type = 'submit';
    approve.type = reload.type = 'button';
    form.append(save, approve, reload);

    form.onsubmit = event => {
      event.preventDefault();
      void run('save', payloadFromDraft(draft));
    };
    approve.onclick = () => {
      if (dirty()) status.textContent = 'احفظ التوقع قبل اعتماد خط الأساس.';
      else void run('approve');
    };
    reload.onclick = () => {
      if (!dirty() || window.confirm('إعادة القراءة تستبدل التعديلات غير المحفوظة. هل تتابع؟')) void load();
    };
  }

  function renderActuals(data) {
    const section = element('section');
    section.append(element('h4', 'الفعلي مقابل المخطط'));
    section.append(element('p', 'الانحراف بأيام العمل (الأحد–الخميس) مقابل أحدث خط أساس معتمد. العمل في الجمعة والسبت غير مدعوم بعد.'));
    if (data.schemaVersion < 2) {
      section.append(element('p', 'لا يُسجَّل الفعلي قبل ترقية الخطة إلى الصيغة 2.'));
      return section;
    }
    const canRecord = data.viewer?.canRecordActual === true;
    const table = element('table');
    const head = element('tr');
    for (const label of ['النشاط', 'الحالة', 'البداية الفعلية', 'النهاية الفعلية', 'انحراف البداية', 'انحراف النهاية', 'انحراف المدة', 'آخر تحديث', '']) {
      const cell = element('th', label);
      cell.scope = 'col';
      head.append(cell);
    }
    table.createTHead().append(head);
    const body = table.createTBody();
    const logBox = element('div');
    logBox.setAttribute('aria-live', 'polite');
    for (const row of actualRows(data)) {
      const tr = body.insertRow();
      tr.insertCell().textContent = row.task.name + (row.task.kind === 'milestone' ? ' ◆' : '') + ' (' + row.task.id + ')';
      const milestone = row.task.kind === 'milestone';
      const status = element('select');
      for (const value of milestone ? ['not_started', 'completed'] : ['not_started', 'in_progress', 'completed']) {
        const option = element('option', STATUS_LABELS[value]);
        option.value = value;
        status.append(option);
      }
      status.value = row.actual?.status ?? 'not_started';
      status.setAttribute('aria-label', 'حالة ' + row.task.id);
      const start = element('input');
      start.type = 'date';
      start.value = row.actual?.actualStart ?? '';
      start.disabled = milestone || !canRecord;
      start.setAttribute('aria-label', 'بداية فعلية ' + row.task.id);
      const finish = element('input');
      finish.type = 'date';
      finish.value = row.actual?.actualFinish ?? '';
      finish.disabled = !canRecord;
      finish.setAttribute('aria-label', 'نهاية فعلية ' + row.task.id);
      status.disabled = !canRecord;
      for (const control of [status, start, finish]) tr.insertCell().append(control);
      for (const key of ['start', 'finish', 'duration']) tr.insertCell().textContent = row.variance ? varianceLabel(row.variance[key]) : '—';
      tr.insertCell().textContent = row.actual ? row.actual.updatedBy + ' · ' + row.actual.updatedAt : '—';
      const actions = tr.insertCell();
      if (canRecord) {
        const save = element('button', 'تسجيل');
        save.type = 'button';
        save.onclick = () => void recordActual(actualPayload(row, { status: status.value, actualStart: start.value, actualFinish: finish.value }));
        actions.append(save);
      }
      const history = element('button', 'السجل');
      history.type = 'button';
      history.onclick = () => void showHistory(row.task.id, logBox);
      actions.append(history);
    }
    section.append(table, logBox);
    return section;
  }

  async function showHistory(activityId, box) {
    try {
      const { events } = (await call({ action: 'actualHistory', projectId, activityId })).data;
      const list = element('ul');
      for (const event of events) list.append(element('li', historyLine(event)));
      box.replaceChildren(element('strong', 'سجل ' + activityId), events.length ? list : element('p', 'لا توجد تعديلات.'));
    } catch (error) { fail(error); }
  }

  // Recording touches only the actual; the plan table and its unsaved edits are kept as they are.
  async function recordActual(payload) {
    const fingerprint = JSON.stringify(payload);
    if (pending && pending.fingerprint !== fingerprint) {
      status.textContent = 'تحقق من نتيجة الطلب السابق بإعادة قراءة الخطة قبل إرسال تعديل مختلف.';
      return;
    }
    pending ??= { fingerprint, requestId: crypto.randomUUID() };
    for (const control of form.elements) control.disabled = true;
    try {
      await call({ action: 'recordActual', projectId, ...payload, requestId: pending.requestId });
      paint((await call({ action: 'read', projectId })).data, current);
      pending = null;
      status.textContent = 'سُجّل الفعلي.';
    } catch (error) {
      const code = String(error?.code || '').replace(/^functions\//, '');
      if (['invalid-argument', 'permission-denied', 'not-found', 'aborted', 'already-exists', 'failed-precondition', 'resource-exhausted'].includes(code)) pending = null;
      fail(error);
    } finally {
      for (const control of form.elements) control.disabled = false;
    }
  }

  function fail(error) {
    const reason = error?.message;
    const messages = {
      NOT_AUTHORIZED: 'حسابك غير مخوّل بهذا الإجراء.',
      PROJECT_NOT_FOUND: 'لا توجد خطة تجريبية مجهّزة لهذه الفرصة.',
      REVISION_CONFLICT: 'الخطة تغيّرت عند مستخدم آخر. تعديلك ما زال ظاهرًا؛ أعد القراءة عندما تكون جاهزًا.',
      DECISION_CONDITIONS_OPEN: 'شروط قرار الفرصة لم تستوفَ بعد.',
      DECISION_CHANGED: 'قرار الفرصة تغيّر ويحتاج مراجعة قبل اعتماد الخطة.',
      INVALID_PLAN: 'راجع الأنشطة: الاسم والمرحلة مطلوبان، والمعلم بمدة صفر والنشاط بمدة يوم فأكثر، ولا تبعية دائرية ولا سابق مفقود.',
      INVALID_START_DATE: 'تاريخ بداية المشروع غير صالح.',
      OWNER_NOT_ELIGIBLE: 'أحد المالكين ليس عضوًا فعّالًا في الفريق. اختر مالكًا آخر.',
      ACTUAL_DATE_NOT_WORKDAY: 'التاريخ يوم إجازة (الجمعة أو السبت). العمل في الإجازة غير مدعوم بعد في التجربة.',
      ACTUAL_DATE_IN_FUTURE: 'لا يُسجَّل تاريخ بعد اليوم.',
      INVALID_ACTUAL: 'بيانات الفعلي غير متسقة: البداية للجاري والمكتمل، والنهاية للمكتمل بعد البداية، والمعلم بلا بداية ولا «قيد التنفيذ».',
      ACTUAL_VERSION_CONFLICT: 'سُجّل فعلي هذا النشاط من مكان آخر. أعد قراءة الخطة ثم كرر التسجيل.',
      ACTUAL_VERSION_LIMIT: 'بلغ هذا النشاط الحد الأقصى لتعديلات الفعلي.',
      ACTIVITY_NOT_FOUND: 'النشاط لم يعد في الخطة.',
      OWNER_REQUIRED: 'لا يُعتمد خط الأساس قبل تعيين مالك لكل نشاط ومعلم.',
      APPROVER_OWNS_ACTIVITY: 'المعتمد مالك لأحد الأنشطة. غيّر المالك قبل الاعتماد حفاظًا على استقلال الاعتماد.',
      PLAN_NOT_UPGRADED: 'الخطة قديمة. أكمل التاريخ والمراحل ثم احفظ قبل الاعتماد.',
    };
    status.textContent = messages[reason] || 'تعذّر تأكيد العملية. يمكنك إعادة المحاولة بنفس المدخلات.';
  }

  async function load() {
    try {
      const result = await call({ action: 'read', projectId });
      paint(result.data);
      pending = null;
      status.textContent = 'تم تحميل الخطة.';
    } catch (error) { fail(error); }
  }

  async function run(action, plan) {
    const payload = { action, projectId, expectedRevision: revision, ...(plan ?? {}) };
    const fingerprint = JSON.stringify(payload);
    if (pending && pending.fingerprint !== fingerprint) {
      status.textContent = 'تحقق من نتيجة الطلب السابق بإعادة قراءة الخطة قبل إرسال تعديل مختلف.';
      return;
    }
    pending ??= { fingerprint, requestId: crypto.randomUUID() };
    for (const control of form.elements) control.disabled = true;
    try {
      await call({ ...payload, requestId: pending.requestId });
      paint((await call({ action: 'read', projectId })).data);
      pending = null;
      status.textContent = action === 'save' ? 'حُفظ التوقع.' : 'اعتُمد خط الأساس.';
    } catch (error) {
      const code = String(error?.code || '').replace(/^functions\//, '');
      if (['invalid-argument','permission-denied','not-found','aborted','already-exists','failed-precondition','resource-exhausted'].includes(code)) pending = null;
      fail(error);
    } finally {
      for (const control of form.elements) control.disabled = false;
    }
  }

  await load();
}

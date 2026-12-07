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

export function registerProjectExecutionPilot(core) {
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

  // `carried` keeps unsaved edits when rows are added or removed; `data` is always the last server read.
  function paint(data, carried) {
    revision = data.revision;
    const draft = carried?.draft ?? draftFromData(data);
    const saved = carried?.saved ?? JSON.stringify(payloadFromDraft(draftFromData(data)));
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

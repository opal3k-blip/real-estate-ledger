// Staging-only editor for a provisioned pilot project keyed by opportunity ID.
const pilotProject = 'real-estate-ledger-staging';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderTimeline(working, baseline = []) {
  function schedule(tasks) {
    const byId = new Map(tasks.map(task => [task.id, task]));
    const dates = new Map();
    const visiting = new Set();
    function visit(id) {
      if (dates.has(id)) return dates.get(id);
      const task = byId.get(id);
      if (!task || visiting.has(id)) throw new Error('Invalid task dependency');
      visiting.add(id);
      const start = Math.max(0, ...task.after.map(parent => visit(parent).end));
      const span = { start, end: start + task.duration };
      visiting.delete(id);
      dates.set(id, span);
      return span;
    }
    for (const id of byId.keys()) visit(id);
    return dates;
  }

  const section = element('section');
  section.append(element('h4', 'الجدول الزمني للمشروع'));
  let forecast;
  let approved;
  try {
    forecast = schedule(working);
    approved = schedule(baseline);
  } catch {
    section.append(element('p', 'تعذّر رسم الجدول. راجع تبعيات الأنشطة.'));
    return section;
  }
  const ids = [...new Set([...forecast.keys(), ...approved.keys()])];
  if (!ids.length) {
    section.append(element('p', 'لا توجد أنشطة لعرضها.'));
    return section;
  }
  const lastDay = Math.max(0, ...[...forecast.values(), ...approved.values()].map(span => span.end));
  const scale = Math.max(1, lastDay);
  section.append(element('p', 'الأيام من بداية الخطة: 0 إلى ' + lastDay));
  for (const id of ids) {
    const row = element('div');
    row.append(element('strong', id));
    for (const [label, span, color] of [
      ['التوقع المحفوظ', forecast.get(id), '#2563eb'],
      ['خط الأساس المعتمد', approved.get(id), '#15803d'],
    ]) {
      row.append(element('div', span ? label + ': يوم ' + span.start + ' إلى ' + span.end : label + ': -'));
      if (!span) continue;
      const track = element('div');
      track.setAttribute('aria-hidden', 'true');
      track.style.cssText = 'position:relative;height:10px;background:#e2e8f0;margin:4px 0 8px';
      const bar = element('span');
      bar.style.cssText = 'position:absolute;height:100%;border-radius:3px;min-width:3px';
      bar.style.insetInlineStart = (span.start / scale * 100) + '%';
      bar.style.width = ((span.end - span.start) / scale * 100) + '%';
      bar.style.backgroundColor = color;
      track.append(bar);
      row.append(track);
    }
    section.append(row);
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

  function paint(data) {
    revision = data.revision;
    form.replaceChildren();
    const latest = data.baselines.at(-1);
    form.append(element('p', 'إصدار الخطة: ' + revision + ' · نسخ خط الأساس: ' + data.baselines.length));
    const table = element('table');
    const head = element('tr');
    for (const label of ['النشاط', 'المدة في الخط المعتمد', 'مدة التوقع', 'المهام السابقة']) {
      const cell = element('th', label);
      cell.scope = 'col';
      head.append(cell);
    }
    table.createTHead().append(head);
    const body = table.createTBody();
    const inputs = data.working.map(task => {
      const row = body.insertRow();
      row.insertCell().textContent = task.id;
      row.insertCell().textContent = latest?.tasks?.find(item => item.id === task.id)?.duration ?? '—';
      const duration = element('input');
      duration.type = 'number';
      duration.min = '0';
      duration.max = '3650';
      duration.required = true;
      duration.value = task.duration;
      duration.setAttribute('aria-label', 'مدة ' + task.id);
      row.insertCell().append(duration);
      const predecessors = element('input');
      predecessors.value = task.after.join(', ');
      predecessors.setAttribute('aria-label', 'المهام السابقة لـ ' + task.id);
      row.insertCell().append(predecessors);
      return { task, duration, predecessors };
    });
    form.append(table);
    form.append(renderTimeline(data.working, latest?.tasks));
    const save = element('button', 'حفظ التوقع');
    const approve = element('button', 'اعتماد الخط المحفوظ');
    const reload = element('button', 'إعادة قراءة الخطة');
    save.type = 'submit';
    approve.type = reload.type = 'button';
    form.append(save, approve, reload);

    const tasks = () => inputs.map(({ task, duration, predecessors }) => ({
      id: task.id,
      duration: duration.valueAsNumber,
      after: predecessors.value.split(/[,،]/).map(value => value.trim()).filter(Boolean),
    }));
    const dirty = () => JSON.stringify(tasks()) !== JSON.stringify(data.working);

    form.onsubmit = event => {
      event.preventDefault();
      void run('save', tasks());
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
      INVALID_PLAN: 'راجع المدد والتبعيات. لا يُسمح بتبعية دائرية أو نشاط سابق مفقود.',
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

  async function run(action, tasks) {
    const payload = { action, projectId, expectedRevision: revision, ...(tasks && { tasks }) };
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

// Pilot plan panel vs. core.render(): a presence beat (or any snapshot) must not close the panel, drop the unsaved draft or the caret,
// and an opportunity opened afterwards must start with its own plan. Real Chrome, REAL index.html, core.js, main.js and pilot client.
// Faked: Firebase SDK + CDN scripts (in-page double below; presence beats go through the app's own onSnapshot handler) and the callable.
// Usage: node tests/browser/pilot-panel-presence-real.mjs   (ROOT = repo root; PLAYWRIGHT_MODULE and CHROME_PATH optional; exit 1 on any FAIL)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ROOT = process.env.ROOT ? path.resolve(process.env.ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fake = String.raw`// Test double for the Firebase compat SDK. Real app code (core.js, main.js, the pilot client) runs unchanged on top of it.
(function () {
  const listeners = {};          // name -> callbacks registered through onSnapshot
  const docsByColl = { opportunities: [], presence: [], team_members: [] };
  const calls = [];              // callable invocations seen by the fake backend
  const mkSnap = (name) => {
    const docs = (docsByColl[name] || []).map(d => ({ id: d.id, exists: true, data: () => (typeof d.data === 'function' ? d.data() : d.data) }));
    return { docs, empty: !docs.length, size: docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [], forEach: f => docs.forEach(f) };
  };
  const timestamp = (ms) => ({ toMillis: () => ms, toDate: () => new Date(ms) });
  function coll(name) {
    const c = {
      onSnapshot(a, b, c2) {
        const cb = typeof a === 'function' ? a : b;
        (listeners[name] ||= []).push(cb);
        Promise.resolve().then(() => cb(mkSnap(name)));
        return () => { listeners[name] = (listeners[name] || []).filter(f => f !== cb); };
      },
      doc(id) {
        return {
          set: () => Promise.resolve(), delete: () => Promise.resolve(), get: () => Promise.resolve({ exists: false, data: () => ({}) }),
          onSnapshot(a, b) { const cb = typeof a === 'function' ? a : b; Promise.resolve().then(() => cb({ exists: false, data: () => ({}) })); return () => {}; },
        };
      },
      get: () => Promise.resolve(mkSnap(name)), where() { return c; }, orderBy() { return c; }, limit() { return c; },
    };
    return c;
  }
  const projectId = new URLSearchParams(location.search).get('project') || 'real-estate-ledger-staging';
  const callable = (name) => async (payload) => {
    calls.push({ name, payload });
    const fn = window.__pilotBackend;
    return fn ? fn(payload) : { data: {} };
  };
  const app = { options: { projectId }, functions: () => ({ httpsCallable: callable }) };
  const fb = {
    apps: [app], initializeApp: () => app, app: () => app,
    firestore: Object.assign(() => ({ collection: coll, batch: () => ({}), runTransaction: () => Promise.resolve() }), {
      FieldValue: { serverTimestamp: () => ({ __ts: true }), delete: () => ({}) },
      Timestamp: { now: () => timestamp(Date.now()), fromMillis: timestamp },
    }),
    auth: Object.assign(() => ({
      onAuthStateChanged(cb) { Promise.resolve().then(() => cb({ uid: 'u-admin', email: 'opal3k@gmail.com' })); return () => {}; },
      signOut: () => Promise.resolve(),
    }), { GoogleAuthProvider: function () {} }),
    functions: () => ({ httpsCallable: callable }),
    storage: () => ({ ref: () => ({}) }),
  };
  window.firebase = fb;
  window.__fs = {
    listeners, calls, docsByColl,
    setOpportunities(list) { docsByColl.opportunities = list; (listeners.opportunities || []).forEach(cb => cb(mkSnap('opportunities'))); },
    // A presence heartbeat from a colleague: goes through the app's own onSnapshot handler, which calls render().
    presence(emails) {
      docsByColl.presence = emails.map(e => ({ id: e, data: { email: e, lastSeen: timestamp(Date.now()) } }));
      (listeners.presence || []).forEach(cb => cb(mkSnap('presence')));
    },
  };
})();
`;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.statusCode = 404; return res.end('nf'); }
  res.setHeader('content-type', types[path.extname(p)] || 'application/octet-stream'); res.setHeader('cache-control', 'no-store'); fs.createReadStream(p).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const label = process.env.LABEL || 'run';
const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}), args: ['--no-sandbox'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
await page.route('**/*', route => {
  const u = route.request().url();
  if (u.startsWith('http://127.0.0.1')) return route.continue();
  if (u.includes('firebase-app-compat')) return route.fulfill({ contentType: 'text/javascript', body: fake });
  if (u.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: u.includes('chart') ? 'window.Chart=function(){};' : '' });
  return route.fulfill({ contentType: 'text/css', body: '' });
});
await page.addInitScript(() => {
  const plan = (tag) => ({ data: { schemaVersion: 2, revision: 4, startDate: '2026-12-13', baselines: [], viewer: { role: 'manager', canRecordActual: true }, actuals: [], variance: [],
    working: [{ id: 'A1', name: 'حفر ' + tag, phase: 'تأسيس', kind: 'task', duration: 3, owner: null, after: [] },
              { id: 'A2', name: 'صب ' + tag, phase: 'تأسيس', kind: 'task', duration: 2, owner: null, after: ['A1'] }],
    workingSchedule: [{ id: 'A1', start: 0, end: 2, startDate: '2026-12-13', endDate: '2026-12-15' }, { id: 'A2', start: 3, end: 4, startDate: '2026-12-16', endDate: '2026-12-17' }] } });
  window.__pilotBackend = async (p) => plan(p.projectId === 'opp2' ? 'B' : 'A');
});
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForFunction(() => window.__fs && typeof window.openOpportunityDetail === 'function' && document.getElementById('app').children.length > 0);
await page.evaluate(() => { const mk = (name) => { const d = window.blankOpportunity(); d.meta = { ...(d.meta || {}), name }; return d; };
  window.__fs.setOpportunities([{ id: 'opp1', data: mk('فرصة أ') }, { id: 'opp2', data: mk('فرصة ب') }]); });
const snap = (sel) => page.evaluate((sel) => {
  const body = document.querySelector('[data-project-execution-body]');
  const a = document.activeElement;
  const f = sel && document.querySelector(sel);
  return { panelPresent: !!body, formPresent: !!body?.querySelector('form'), rows: body?.querySelectorAll('tbody tr').length ?? 0,
    status: body?.querySelector('[role=status]')?.textContent ?? null,
    fieldValue: f ? f.value : null, sameNode: f ? f.__mark === 'kept' : null,
    focusLabel: a?.getAttribute?.('aria-label') ?? a?.tagName, selStart: a?.selectionStart ?? null, selEnd: a?.selectionEnd ?? null,
    bodyText: body?.textContent?.includes('DRAFT-A') ?? false };
}, sel);
const out = { label, steps: {} };
const openPilot = async (id) => { await page.evaluate(id => window.openOpportunityDetail(id), id); await page.waitForSelector('[data-action=project-execution-load]'); await page.click('[data-action=project-execution-load]'); await page.waitForSelector('[data-project-execution-body] form input'); };

await page.evaluate(() => { window.__rc = 0; window.registerRenderEnd(() => { window.__rc++; }); });
// 1. open A, type an unsaved edit in the middle of a name, keep focus there
await openPilot('opp1');
const NAME = '[aria-label="اسم النشاط A1"]', OWNER = '[aria-label="مالك A1"]';
await page.focus(NAME); await page.keyboard.press('End'); await page.keyboard.type(' DRAFT-A');
await page.evaluate(sel => document.querySelector(sel).setSelectionRange(6, 6), NAME);
await page.evaluate(sel => { document.querySelector(sel).__mark = 'kept'; }, NAME);
const ACT_STATUS = '[aria-label="حالة A1"]', ACT_START = '[aria-label="بداية فعلية A1"]';
if (await page.$(ACT_STATUS)) {   // present only on a client that has the actual-versus-planned editor
  await page.selectOption(ACT_STATUS, 'in_progress'); await page.fill(ACT_START, '2026-12-07');
  await page.focus(NAME);
  out.steps.actualDraft = { status: 'in_progress', start: '2026-12-07' };
}
out.steps.beforePresence = await snap(NAME);
// 2. presence heartbeat arrives through the app's real onSnapshot handler
await page.evaluate(() => window.__fs.presence(['colleague@opalco.sa']));
await page.waitForTimeout(400);
out.steps.afterPresence = await snap(NAME);
if (out.steps.actualDraft) out.steps.actualDraft.after = await page.evaluate(([a, b]) => ({ status: document.querySelector(a)?.value ?? null, start: document.querySelector(b)?.value ?? null }), [ACT_STATUS, ACT_START]);
await page.keyboard.type('X');   // does typing continue at the same caret?
out.steps.typedAfter = await snap(NAME);
if (await page.$('text=اعتماد الخط المحفوظ')) await page.click('text=اعتماد الخط المحفوظ');
out.steps.dirtyGuard = { status: await page.evaluate(() => document.querySelector('[data-project-execution-body] [role=status]')?.textContent ?? null) };
// 3. a second heartbeat while an owner (email) field has the caret
if (await page.$(OWNER)) { await page.focus(OWNER); await page.keyboard.type('abc@x.sa'); await page.keyboard.press('ArrowLeft'); }
await page.evaluate(() => window.__fs.presence(['colleague@opalco.sa', 'second@opalco.sa']));
await page.waitForTimeout(400);
await page.keyboard.type('Q');
out.steps.emailAfterPresence = { ...(await snap(OWNER)) };
// 4. composition (IME) in progress: the render must wait, then catch up
if (await page.$(NAME)) await page.focus(NAME);
await page.evaluate(sel => { document.querySelector(sel)?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); }, NAME);
const rc0 = await page.evaluate(() => window.__rc);
await page.evaluate(() => window.__fs.presence(['c1@opalco.sa']));
await page.waitForTimeout(300);
out.steps.duringComposition = { ...(await snap(NAME)), rendersDuring: (await page.evaluate(() => window.__rc)) - rc0 };
await page.evaluate(sel => { document.querySelector(sel)?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); }, NAME);
await page.waitForTimeout(600);
out.steps.afterComposition = { ...(await snap(NAME)), rendersAfter: (await page.evaluate(() => window.__rc)) - rc0 };
// 5. another opportunity must start with its own plan, never A's draft
await page.evaluate(() => window.openOpportunityDetail('opp2'));
await page.waitForTimeout(300);
out.steps.openOtherBefore = await snap(null);
await openPilot('opp2');
out.steps.openOtherAfterLoad = { ...(await snap(NAME)), texts: await page.$$eval('[data-project-execution-body] input', els => els.map(e => e.value)) };
if (await page.$(NAME)) { await page.focus(NAME); await page.keyboard.type(' DRAFT-B'); }
await page.evaluate(() => window.openOpportunityDetail('opp1'));
await page.waitForTimeout(300);
await openPilot('opp1');
out.steps.backToFirst = { texts: await page.$$eval('[data-project-execution-body] input', els => els.map(e => e.value)) };
out.pageErrors = errors;
const st = out.steps, A = [];
const check = (name, ok) => A.push({ name, ok: !!ok });
check('اللوحة تبقى مفتوحة بعد تحديث الحضور (النموذج وصفوفه كما كانت)', st.afterPresence.formPresent && st.afterPresence.rows > 0 && st.afterPresence.rows === st.beforePresence.rows);
check('مسودة الفعلي غير المسجّلة (الحالة والتاريخ) تبقى إن وُجد محرر الفعلي', !st.actualDraft || (st.actualDraft.after.status === 'in_progress' && st.actualDraft.after.start === '2026-12-07'));
check('القيمة غير المحفوظة تبقى كما هي', st.afterPresence.fieldValue === st.beforePresence.fieldValue);
check('نفس عقدة الحقل (لم يُعَد بناؤها)', st.afterPresence.sameNode === true);
check('التركيز يبقى على نفس الحقل', st.afterPresence.focusLabel === 'اسم النشاط A1');
check('موضع المؤشر داخل النص يبقى', st.afterPresence.selStart === 6 && st.afterPresence.selEnd === 6);
check('الكتابة التالية تدخل عند المؤشر نفسه', st.typedAfter.fieldValue === st.beforePresence.fieldValue.slice(0, 6) + 'X' + st.beforePresence.fieldValue.slice(6));
check('حالة المسودة حيّة: الاعتماد يُرفض قبل الحفظ', (st.dirtyGuard.status || '').includes('احفظ التوقع قبل اعتماد'));
check('حقل البريد يبقى فيه نصه والتركيز عليه', st.emailAfterPresence.focusLabel === 'مالك A1' && (st.emailAfterPresence.fieldValue || '').startsWith('abc@x.sa'));
check('أثناء تركيب IME لا إعادة رسم، والنص كما هو', st.duringComposition.rendersDuring === 0 && st.duringComposition.fieldValue === st.typedAfter.fieldValue);
check('بعد انتهاء التركيب تلحق إعادة الرسم المؤجلة واللوحة سليمة', st.afterComposition.rendersAfter >= 1 && st.afterComposition.formPresent && st.afterComposition.fieldValue === st.typedAfter.fieldValue);
check('فتح فرصة أخرى: لا لوحة ولا مسودة منقولة قبل الفتح', !st.openOtherBefore.formPresent && !st.openOtherBefore.bodyText);
check('الفرصة الأخرى تبدأ بخطتها هي لا بمسودة الأولى', st.openOtherAfterLoad.texts.includes('حفر B') && !st.openOtherAfterLoad.texts.some(t => t.includes('DRAFT')));
check('العودة للأولى: لا تحمل مسودة الثانية ولا مسودتها القديمة', st.backToFirst.texts.includes('حفر A') && !st.backToFirst.texts.some(t => t.includes('DRAFT')));
check('لا أخطاء صفحة', errors.length === 0);
out.checks = A;
if (process.env.OUT_JSON) fs.writeFileSync(process.env.OUT_JSON, JSON.stringify(out, null, 1));
console.log(out.checks.map(c => (c.ok ? 'PASS ' : 'FAIL ') + c.name).join('\n'));
process.exitCode = out.checks.every(c => c.ok) ? 0 : 1;
await browser.close(); server.close();

/* =========================================================================
   Cloud Function — سجل التدقيق غير القابل للتلاعب (Immutable Audit Trail)
   المرحلة السابعة، P0 #3: "الـ Audit Trail ليس Immutable بالكامل"
   ---------------------------------------------------------------------------
   السياق: كانت firestore.rules تسمح لأي عميل مصرَّح له بالكتابة المباشرة على
   مجموعة oppAuditLog (allow read, create: if isAuthorized()) — أي أن العميل
   (حتى لو مطابقاً لعمليته الحقيقية) هو من يكتب "دليل" سلوكه بنفسه، وهذا يُبطل
   قيمة السجل كإثبات موثوق. القاعدة الآن (../../firestore.rules):

       match /oppAuditLog/{id} {
         allow read: if isAuthorized();
         allow write: if false;   // لا كتابة عميل نهائياً — ولا حتى الأدمن
       }

   الكتابة الوحيدة المسموحة هي من هذه الدالة، التي تعمل بصلاحيات Admin SDK —
   والتي تتجاوز Security Rules تماماً بتصميم Firebase نفسه (هذا ليس التفافاً
   حول الحماية، بل هو "الخادم الموثوق" الذي تتحدث عنه الحوكمة: User →
   Application → Server Function → Immutable Audit Event). أي تعديل على وثيقة
   فرصة عبر أي طريق (الواجهة، سكربت لاحق، استيراد بيانات) سيُنتج سجل تدقيق
   تلقائياً — العميل لا يتحكم بذلك ولا يمكنه منعه أو تزييفه.

   ---------------------------------------------------------------------------
   ⚠️ نشر هذه الدالة يتطلب:
     ١. مشروع Firebase على خطة Blaze (الدفع بحسب الاستخدام) — Cloud Functions
        من الجيل الثاني (v2، onDocumentWritten) لا تعمل على خطة Spark المجانية.
        التكلفة المتوقعة لحجم استخدام معتاد لصندوق عقاري (عشرات-مئات الفرص،
        تعديلات يومية محدودة) ضئيلة جداً (ضِمن الحد المجاني لـ Blaze نفسه في
        الغالب: أول مليونَي استدعاء شهرياً مجانية).
     ٢. تسجيل الدخول عبر Firebase CLI (firebase login) وربط المشروع الصحيح
        (firebase use real-estate-ledger-f85a6 — أو أي مشروع آخر لديك بحسب
        .firebaserc).
     ٣. من داخل مجلد functions/: npm install، ثم من جذر المستودع:
        firebase deploy --only functions
     لا يمكنني (Claude) نشر هذه الدالة نيابةً عنك على مشروع Firebase الحقيقي —
     الكود مكتمل ومُختبَر بنيوياً هنا، لكن النشر الفعلي يتطلب صلاحياتك أنت على
     حسابك السحابي. راجع README.md في هذا المجلد لخطوات مفصَّلة.
   ========================================================================= */

const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { recompute: recomputeIC, documentHash, validateInput: validateStoredInput } = require('./trusted-ic.cjs');
const { createFundValuationService, makeDomainLoader } = require('./fund-valuations.cjs');


initializeApp();
const db = getFirestore();

const AUDIT_COLLECTION = 'oppAuditLog';
const APPROVAL_DECISIONS = new Set(['approve', 'approve_conditions']);

// نفس FIELD_LABELS بالضبط من src/features/audit-trail.js — أي إضافة/تعديل
// هناك يجب أن يُنسَخ هنا أيضاً (بيئتان منفصلتان: المتصفح ES module هنا Node
// CommonJS، لا استيراد مشترك ممكن بين bundle العميل ودالة الخادم بلا أداة
// بناء إضافية — النسخ المتعمَّد هنا أبسط وأوضح من تعقيد مشاركة كود لملف واحد
// صغير نسبياً).
const FIELD_LABELS = {
  'meta.name': 'اسم الفرصة', 'meta.city': 'المدينة', 'meta.neighborhood': 'الحي', 'meta.tier': 'الفئة',
  'meta.oppType': 'نوع الفرصة', 'meta.useType': 'نوع الاستخدام', 'meta.analyst': 'المحلل المسؤول',
  'land.area': 'مساحة الأرض', 'land.price': 'سعر متر الأرض', 'land.far': 'معامل البناء (FAR)', 'land.bar': 'نسبة البناء (BAR)',
  'strategy.exitStrategy': 'استراتيجية الخروج', 'strategy.salePct': 'نسبة البيع',
  'income.rent': 'الإيجار السنوي/م²', 'income.occupancy': 'نسبة الإشغال', 'income.opex': 'نسبة المصاريف التشغيلية',
  'development.salePrice': 'سعر البيع المتوقع/م²', 'development.buildCost': 'تكلفة البناء/م²',
  'development.constructionYears': 'مدة الإنشاء (سنوات)', 'development.exitCapRate': 'معدل رسملة الخروج',
  'landbank.appreciation': 'معدل نمو قيمة الأرض', 'landbank.holdingYears': 'مدة الاحتفاظ',
  'financing.ltc': 'نسبة التمويل إلى التكلفة (LTC)', 'financing.saibor': 'السايبور', 'financing.margin': 'هامش البنك',
  'financing.shariahStructure': 'الهيكل الشرعي للتمويل',
  'criteria.irrMin': 'الحد الأدنى لـ Equity IRR', 'criteria.moicMin': 'الحد الأدنى لـ MOIC',
  'subscription.minInvestment': 'الحد الأدنى للاستثمار', 'economics.hurdle': 'العائد التفضيلي (Hurdle)', 'economics.carry': 'حصة الأرباح (Carry)',
};
// نفس IGNORE_PATHS بالضبط من audit-trail.js.
const IGNORE_PATHS = new Set(['meta.updatedAt', 'meta.updatedBy', 'meta.createdAt', 'meta.createdBy', 'id', 'audit.changeReason']);

function fieldLabel(path) { return FIELD_LABELS[path] || path; }
function isPlainObject(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }

/* نفس منطق deepDiff بالضبط من audit-trail.js — أي تعديل على قواعد الفرق نفسها
   (حقول تُتجاهَل، طريقة مقارنة المصفوفات...) يجب أن يُطبَّق في الملفين معاً. */
function deepDiff(oldObj, newObj, prefix, out) {
  out = out || [];
  const keys = new Set([...(oldObj ? Object.keys(oldObj) : []), ...(newObj ? Object.keys(newObj) : [])]);
  for (const k of keys) {
    const path = prefix ? prefix + '.' + k : k;
    if (IGNORE_PATHS.has(path)) continue;
    const ov = oldObj ? oldObj[k] : undefined;
    const nv = newObj ? newObj[k] : undefined;
    if (isPlainObject(ov) || isPlainObject(nv)) {
      deepDiff(isPlainObject(ov) ? ov : {}, isPlainObject(nv) ? nv : {}, path, out);
      continue;
    }
    const ovs = Array.isArray(ov) ? JSON.stringify(ov) : ov;
    const nvs = Array.isArray(nv) ? JSON.stringify(nv) : nv;
    if (ovs !== nvs) {
      out.push({ path, before: ov === undefined ? null : ov, after: nv === undefined ? null : nv });
    }
  }
  return out;
}

/* من قام بالتغيير فعلياً؟ نعتمد على meta.updatedBy/createdBy في المستند نفسه —
   وهذا الحقل محمي الآن في firestore.rules بقاعدة attributionHonest() التي
   تفرض أن يطابق دائماً بريد المستخدم المصادَق عليه فعلياً (request.auth.token.
   email) وقت الكتابة، فلا يمكن لعميل تزييف هوية "مَن غيَّر ماذا" في المستند —
   وهذا بالضبط ما يجعل الاعتماد على هذا الحقل هنا (من دالة خادم موثوقة) آمناً. */
function actorFromData(data, isCreate) {
  const meta = (data && data.meta) || {};
  return (isCreate ? meta.createdBy : meta.updatedBy) || meta.updatedBy || meta.createdBy || 'unknown';
}

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

function roleRank(role) {
  return { analyst: 1, senior_ic: 2, fund_manager: 3, admin: 4 }[role] || 0;
}

function requireEmail(request) {
  const email = request.auth && request.auth.token && request.auth.token.email;
  if (!email) throw new HttpsError('unauthenticated', 'Authentication required.');
  return String(email).toLowerCase();
}

// نفس بريدَي الأدمن بالضبط من isAdminEmail() في firestore.rules — يجب أن يتطابق التعريفان دائماً
// (تكرار متعمَّد: بيئتان منفصلتان بلا استيراد مشترك ممكن، كما في FIELD_LABELS أعلاه).
const ADMIN_EMAILS = new Set(['opal3k@gmail.com', 'ggocss@gmail.com']);
function isAdminEmail(email) {
  return ADMIN_EMAILS.has(email);
}

async function roleForEmail(email) {
  if (isAdminEmail(email)) return 'admin';
  const snap = await db.collection('team_roles').doc(email).get();
  return snap.exists ? ((snap.data() || {}).role || 'analyst') : 'analyst';
}

/* =========================================================================
   P0 — Trusted Transaction Layer، إغلاق إضافي مكتشَف أثناء هذه المرحلة (لم يطلبه
   المستخدم صراحةً، لكنه بنفس روح "لا ثقة بالعميل" التي تحكم هذه المرحلة كاملة):
   requireRole() كانت تتحقق من الدور (team_roles) فقط، بلا أي تحقق من أن البريد
   لا يزال ضمن قائمة الفريق المصرَّح لها أصلاً (team_members) ولم تنتهِ مدة وصوله
   (expiresAt) — بعكس isAllowlisted() في firestore.rules التي تفرض الشرطين معاً.
   عضو فريق أُزيل من team_members، أو انتهت مدة عضويته، كان يبقى قادراً تقنياً على
   استدعاء أي من دوال هذا الملف طالما بقي مستنداً في team_roles (الذي لا يُحذَف
   تلقائياً عند إزالة العضو من team_members). requireAuthorized() هنا تُطابق منطق
   isAllowlisted() تماماً (الأدمن دائماً مُستثنى، كما في القواعد). */
async function requireAuthorized(email) {
  if (isAdminEmail(email)) return;
  const snap = await db.collection('team_members').doc(email).get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'Not an authorized team member.');
  const expiresAt = (snap.data() || {}).expiresAt;
  if (expiresAt) {
    const expiryMs = typeof expiresAt.toMillis === 'function' ? expiresAt.toMillis() : new Date(expiresAt).getTime();
    if (Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
      throw new HttpsError('permission-denied', 'Team access has expired.');
    }
  }
}

async function requireRole(email, minRole) {
  await requireAuthorized(email);
  const role = await roleForEmail(email);
  if (roleRank(role) < roleRank(minRole)) {
    throw new HttpsError('permission-denied', `Requires ${minRole} role.`);
  }
  return role;
}

function basicReadinessOk(readiness) {
  if (!readiness || readiness.ready !== true) return false;
  const gates = readiness.gates || {};
  return Object.keys(gates).every((k) => !gates[k] || gates[k].ok !== false);
}

function decisionConditionsMet(decision) {
  if (!decision || decision.decision !== 'approve_conditions') return true;
  const conditions = Array.isArray(decision.conditions) ? decision.conditions : [];
  return conditions.length > 0 && conditions.every((c) => c && c.status === 'met');
}

function assertLedgerAmount(data, fieldName) {
  const amount = n(data && data[fieldName]);
  if ((data && data.reversalOfId) ? amount >= 0 : amount < 0) {
    throw new HttpsError('failed-precondition', 'Negative ledger entries must be linked reversals only.');
  }
}

async function committedForInvestorTx(tx, fundId, investorId) {
  const snap = await tx.get(db.collection('commitments').where('fundId', '==', fundId).where('investorId', '==', investorId));
  let total = 0;
  snap.forEach((doc) => { total += n((doc.data() || {}).commitmentAmount); });
  return total;
}

async function paidCallsForInvestorTx(tx, fundId, investorId) {
  const snap = await tx.get(db.collection('capitalCalls').where('fundId', '==', fundId).where('investorId', '==', investorId).where('status', '==', 'paid'));
  let total = 0;
  snap.forEach((doc) => { total += n((doc.data() || {}).amount); });
  return total;
}

async function allocatedElsewhereTx(tx, fundId, fund, excludeOppId) {
  const ids = (fund.assetIds || []).filter((id) => id !== excludeOppId);
  let total = 0;
  for (const id of ids) {
    const oppSnap = await tx.get(db.collection('opportunities').doc(id));
    if (!oppSnap.exists) continue;
    const alloc = ((oppSnap.data() || {}).capitalAllocation) || {};
    const targetEquity = n(alloc.targetEquity);
    // Phase 2R-4D4-C (land-first, two-asset correction — see linkAssetToFund's own
    // earmarkedForThisAsset comment below): a linked asset's executed in-kind earmark covers
    // ONLY its own targetEquity and never draws on the fund's shared cash pool. Subtracting that
    // asset's FULL targetEquity here, as before, wrongly counted its land value as cash already
    // consumed — a second time — against every OTHER asset evaluated afterward: an already-linked,
    // fully land-funded asset would zero out cash availability for a later, genuinely cash-funded
    // asset (order-dependent; empirically confirmed before this fix with a real two-asset scenario).
    // Only the asset's CASH portion (targetEquity minus its own paid, eligible in-kind coverage,
    // floored at zero so surplus in-kind coverage beyond that asset's own targetEquity never
    // manufactures spare cash for this sum) is deducted from the shared pool.
    const inKind = await earmarkedInKindForAssetTx(tx, fundId, id);
    total += Math.max(0, targetEquity - inKind);
  }
  return total;
}

/* Phase 2R-4C: saved opportunity inputs are read and recomputed inside the
   decision transaction. Client readiness, metrics and audit identity are ignored.
   A justified override applies only to computed policy failures, never a failed
   calculation or undefined financial metrics.

   Phase 2R-4E (بطلب المستخدم صراحةً، بعد مراجعته لمسار underwritingVersions/icDecisions
   وتصحيحه لتصميمين مقترحين سابقين): إغلاق ثلاث ثغرات إضافية بقيت بعد 2R-4C أعلاه:

   ١) لم يكن هناك requestId إطلاقاً — إعادة إرسال نفس طلب الاعتماد (نقرة مزدوجة، أو إعادة محاولة
      بعد Timeout مجهول النتيجة) كانت تُنشئ *قرار icDecisions ثانياً* لكل محاولة، رغم أن كلاً منها
      نجحت فعلياً في المرة الأولى — لا حماية على مستوى approveOpportunity نفسها (بعكس
      linkAssetToFund من 2R-4D4-C، الذي كان محمياً بـassetLinkRequests). الحل هنا مطابق تماماً
      لذلك النمط: icDecisionRequests أدناه (icDecisionRequestPayloadsMatch) تُخزِّن نتيجة كل طلب
      بمعرّفه، وإعادة إرسال requestId+حمولة مطابقين تُعيد *نفس* النتيجة الأصلية بلا معاملة جديدة
      إطلاقاً؛ requestId بحمولة مختلفة (بريد آخر، فرصة أخرى، نوع قرار آخر، شروط/أسباب/تجاوز مختلفة)
      يُرفَض بوضوح (already-exists). لا آلية expectedVersion هنا كما في linkAssetToFund — بقرار
      صريح من المستخدم، طلب متأخر يصل بعد تعديل الفرصة، أو طلبان *مختلفان* متنافسان على نفس الفرصة،
      يبقيان مسألة سياسة مستقلة لم تُحَل في هذه المرحلة (انظر docs/PHASE_2R_4E_HANDOFF.md) —
      requestId هنا يحل فقط "نفس الطلب المنطقي، أُعيد إرساله، يُنفَّذ مرة واحدة على الأكثر".

   ٢) لم تكن نسخة v4_ic_approved (underwritingVersions) تُكتَب هنا إطلاقاً — كانت تُكتَب لاحقاً من
      العميل (ic-workflow.js، كتابة منفصلة عن هذه المعاملة تماماً)، بمقاييس (metrics) مُعاد حسابها
      من جديد على العميل بدل القيم المُحتسَبة هنا فعلاً على الخادم، وبنافذة زمنية حقيقية بين كتابة
      icDecisions هنا وكتابة underwritingVersions هناك يمكن أن تفشل جزئياً (فشل شبكة بين الطلبين)
      فتترك قراراً معتمَداً بلا لقطة تسعير مقابلة له إطلاقاً. تُكتَب النسخة الآن هنا، ضمن *نفس*
      المعاملة الذرّية على قرار approve/approve_conditions فقط تحديداً (سطر tx.set أدناه) — لا نسخة
      لقرار reject/hold/revise (يبقى مسجَّلاً في icDecisions ونتيجة طلبه فقط، بلا نسخة باسم
      v4_ic_approved، بالضبط كما طلب المستخدم). القيم المخزَّنة في metrics.equityIRR/projectIRR/
      MOIC/dscrMin هي evaluated.audit.metrics نفسها المُحتسَبة أعلاه بالضبط (لا حساب ثانٍ منفصل) —
      لا ثقة بأي قيمة عميل لهذه اللقطة إطلاقاً؛ price/oppType وحدهما (حقلا عرض فقط، لا يدخلان أي
      حساب مالي) يُقرآن من نفس opp المقروءة هنا لأن trusted-ic.cjs (غير مُعدَّل في هذه المرحلة، لا
      علاقة له بالاقتصاديات/Golden Master) لا يُعيدهما. thesisSnapshot أيضاً من نفس opp المقروءة
      هنا بالضبط (لا من أي حقل يرسله العميل).

      تعريف بصمة الإدخال (inputHash) وحدودها — كما طلب المستخدم صراحةً: inputHash هو
      sha256(inputJson)، وinputJson هو JSON.stringify(auditValue(engine.withDefaults(input)))
      حيث input هو *كامل* وثيقة الفرصة المحفوظة ناقص حقل ic فقط (انظر trusted-ic.cjs::recompute).
      هذا يعني أن inputHash يشمل *كل* حقل آخر في الوثيقة — بما فيها meta.updatedBy/meta.updatedAt
      — لا فقط الحقول التي تدخل فعلاً في engine.compute(): حفظان لنفس الفرصة بنفس الاقتصاديات
      تماماً لكن بـmeta.updatedAt مختلف يُنتجان inputHash مختلفاً. هذا سلوك موجود أصلاً في
      trusted-ic.cjs من قبل هذه المرحلة ولم يُغيَّر هنا؛ يُوثَّق فقط الآن بدقة. المدخلات *الفعلية*
      نفسها (لا بصمتها وحدها) محفوظة بالكامل وبشكل غير قابل للتعديل في evaluated.audit.inputJson
      داخل سجل icDecisions/{sourceDecisionId} نفسه (immutable، Admin SDK فقط، انظر firestore.rules)
      — sourceDecisionId أدناه هو ذلك المرجع الثابت، لا حاجة لتكرار inputJson (قد يبلغ 350KB) في
      وثيقة النسخة نفسها؛ inputHash/engineVersion يُكرَّران هنا فقط لعرض/تحقق سريع بلا الحاجة لقراءة
      السجل الكامل.

      معرّف الوثيقة UWV-<icRef.id> حتمي (لا عشوائي) — كل قرار اعتماد ناجح واحد فعلياً (icRef.id
      عشوائي جديد فقط عند التنفيذ الحقيقي، لا عند إعادة تشغيل داخلي لنفس المعاملة من Firestore عند
      تعارض، ولا عند إعادة تنفيذ requestId مطابق التي تُعيد النتيجة الأصلية بلا تنفيذ إطلاقاً) —
      يحمل نسخة v4 واحدة بمعرّف يربطها بقراره بوضوح، دفاعاً إضافياً بعد أن أصبحت الحماية الأساسية
      من التكرار هي requestId نفسه أعلاه.

   ٣) ترتيب القراءات/الكتابات: طلب سجل الحالة (icDecisionRequests) وطلب الفرصة يُقرآن معاً
      (Promise.all) قبل أي تحقق أو كتابة، بالضبط كما تتطلب معاملات Firestore (كل القراءات قبل أي
      كتابة) — والمصادقة/الصلاحية (requireEmail/requireRole أعلاه) تحدث *دائماً* قبل الدخول في
      المعاملة أصلاً، بما فيها عند إعادة تنفيذ requestId ستُعيد نتيجة محفوظة: لا مسار "سريع" يتجاوز
      التحقق من الهوية لمجرد أن النتيجة ستكون من ذاكرة التخزين. نتيجة الطلب (icDecisionRequests)
      وتحديث حالة الفرصة (opportunities.ic) وسجل القرار (icDecisions) ونسخة الاعتماد
      (underwritingVersions، إن وُجدت) تُكتَب جميعها معاً في نفس المعاملة — فشل أي تحقق (هوية غير
      مصرَّحة، شروط اعتماد غير مستوفاة) يرفض *قبل* أي كتابة إطلاقاً (استثناء JS قبل أول tx.set/
      tx.update يُلغي المعاملة الذرّية كاملة تلقائياً، بلا كتابة جزئية بأي حال) — فلا قرار ولا نسخة
      تُكتَب لطلب فاشل، تماماً كما طلب المستخدم. */
function icDecisionRequestPayloadsMatch(a, b) {
  return a.email === b.email && a.oppId === b.oppId && a.decisionType === b.decisionType
    && a.override === b.override
    && a.warningsAcknowledged === b.warningsAcknowledged
    && a.expectedDocHash === b.expectedDocHash
    && JSON.stringify(a.reasons) === JSON.stringify(b.reasons)
    && JSON.stringify(a.conditions) === JSON.stringify(b.conditions);
}

/* 3A-3 — Phase L0 (transport) whitelist. A request carries ONLY what a person decides; every status,
   colour, label, metric and readiness value is derived on the server from the stored document. An unknown
   field is a probe or a bug, so it is REJECTED rather than silently ignored. */
const APPROVE_ALLOWED_KEYS = new Set(['oppId', 'decision', 'reasons', 'conditions', 'override', 'warningsAcknowledged', 'requestId', 'expectedDocHash']);
const DECISION_ALLOWED_KEYS = new Set(['decision']);
const CONDITION_ALLOWED_KEYS = new Set(['text', 'owner', 'dueDate', 'status']);
const DOC_HASH_RE = /^[0-9a-f]{64}$/;
const isStrictPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
function unexpectedKeys(obj, allowed) {
  return Object.keys(obj).filter(k => !allowed.has(k));
}
function rejectUnexpected(obj, allowed, where) {
  const extra = unexpectedKeys(obj, allowed);
  if (extra.length) {
    throw new HttpsError('invalid-argument', `Unexpected field(s) in ${where}.`, { rejectionCode: 'UNEXPECTED_FIELD', where, fields: extra.slice(0, 10).map(k => String(k).slice(0, 40)) });
  }
}
// Unsafe keys are rejected outright even if a future whitelist were widened by mistake.
function rejectUnsafeKeys(value, depth = 0) {
  if (depth > 6 || !value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      throw new HttpsError('invalid-argument', 'Unsafe key in request.', { rejectionCode: 'UNSAFE_KEY' });
    }
    rejectUnsafeKeys(value[key], depth + 1);
  }
}

/* 3A-3 — structured, figure-free rejection log (Cloud Logging, severity WARNING). One JSON line per refused call so the
   rate of INPUTS_BLOCKED / DOC_CHANGED / WARNINGS_ACK_REQUIRED / UNEXPECTED_FIELD ... can be watched with a log-based
   metric. It carries ONLY codes and identifiers: never an input value, a figure, a reason text or an email address. */
const LOGGED_DECISIONS = new Set(['approve', 'approve_conditions', 'revise', 'hold', 'reject']);
function logApprovalRejection(fn, request, error) {
  try {
    const data = request && isStrictPlainObject(request.data) ? request.data : {};
    const details = error && error.details && typeof error.details === 'object' ? error.details : {};
    const entry = {
      event: 'IC_APPROVAL_REJECTED', fn,
      code: String((error && error.code) || 'internal').slice(0, 40),
      rejectionCode: typeof details.rejectionCode === 'string' ? details.rejectionCode.slice(0, 40) : null,
      verdictStatus: typeof details.status === 'string' ? details.status.slice(0, 20) : null,
      verdictColor: typeof details.color === 'string' ? details.color.slice(0, 10) : null,
      decision: data.decision && typeof data.decision.decision === 'string' && LOGGED_DECISIONS.has(data.decision.decision) ? data.decision.decision : null,
      oppId: typeof data.oppId === 'string' ? data.oppId.slice(0, 80) : null,
    };
    console.warn(JSON.stringify(entry));
  } catch (e) { /* logging must never change the outcome of a call */ }
}

async function approveOpportunityImpl(request) {
  const email = requireEmail(request);
  await requireRole(email, 'senior_ic');
  const raw = request.data;
  if (!isStrictPlainObject(raw)) throw new HttpsError('invalid-argument', 'A request object is required.');
  rejectUnsafeKeys(raw);
  rejectUnexpected(raw, APPROVE_ALLOWED_KEYS, 'request');
  const { oppId, decision, reasons = [], conditions = [], override, warningsAcknowledged, requestId, expectedDocHash } = raw;
  const allowed = new Set(['approve', 'approve_conditions', 'revise', 'hold', 'reject']);
  if (typeof oppId !== 'string' || !oppId.trim() || oppId.includes('/') || !isStrictPlainObject(decision) || typeof decision.decision !== 'string' || !allowed.has(decision.decision)) {
    throw new HttpsError('invalid-argument', 'A valid oppId and IC decision are required.');
  }
  rejectUnexpected(decision, DECISION_ALLOWED_KEYS, 'decision');
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new HttpsError('invalid-argument', 'requestId (a stable identifier for this specific decision, unchanged on retry) is required.');
  }
  for (const [name, v] of [['override', override], ['warningsAcknowledged', warningsAcknowledged]]) {
    if (v !== undefined && typeof v !== 'boolean') throw new HttpsError('invalid-argument', `${name} must be a boolean.`);
  }
  if (expectedDocHash !== undefined && (typeof expectedDocHash !== 'string' || !DOC_HASH_RE.test(expectedDocHash))) {
    throw new HttpsError('invalid-argument', 'expectedDocHash must be the document hash returned by getApprovalPreview.');
  }
  if (APPROVAL_DECISIONS.has(decision.decision) && expectedDocHash === undefined) {
    throw new HttpsError('invalid-argument', 'An approval must name the reviewed document (expectedDocHash from getApprovalPreview).');
  }
  if (Array.isArray(conditions)) conditions.forEach(c => { if (isStrictPlainObject(c)) rejectUnexpected(c, CONDITION_ALLOWED_KEYS, 'condition'); });
  if (!Array.isArray(reasons) || reasons.length > 100 || reasons.some(r => typeof r !== 'string' || r.length > 4000)) {
    throw new HttpsError('invalid-argument', 'Reasons must be text.');
  }
  const cleanReasons = reasons.map(r => r.trim()).filter(Boolean);
  if (!Array.isArray(conditions) || conditions.length > 100 || conditions.some(c => !c || typeof c.text !== 'string' || !c.text.trim() || c.text.length > 4000 ||
    (c.owner != null && (typeof c.owner !== 'string' || c.owner.length > 300)) ||
    (c.dueDate != null && (typeof c.dueDate !== 'string' || (c.dueDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(c.dueDate)))))) {
    throw new HttpsError('invalid-argument', 'Conditions must contain text, owner and an optional YYYY-MM-DD due date.');
  }
  const cleanConditions = conditions.map(c => ({ text: c.text.trim(), owner: (c.owner || '').trim(), dueDate: c.dueDate || '', status: 'pending' }));
  const payload = { email, oppId, decisionType: decision.decision, reasons: cleanReasons, conditions: cleanConditions, override: override === true, warningsAcknowledged: warningsAcknowledged === true, expectedDocHash: expectedDocHash || null };

  const oppRef = db.collection('opportunities').doc(oppId);
  const icRef = db.collection('icDecisions').doc();
  const requestRef = db.collection('icDecisionRequests').doc(requestId.trim());
  return db.runTransaction(async (tx) => {
    const [requestSnap, oppSnap] = await Promise.all([tx.get(requestRef), tx.get(oppRef)]);
    if (requestSnap.exists) {
      const prior = requestSnap.data() || {};
      if (icDecisionRequestPayloadsMatch(prior.payload || {}, payload)) return prior.result;
      throw new HttpsError('already-exists', 'This requestId was already used for a different IC decision — a retry must reuse the exact same parameters, never new ones.');
    }
    if (!oppSnap.exists) throw new HttpsError('not-found', 'Opportunity not found.');
    const opp = oppSnap.data() || {};
    const nowMs = Date.now();
    const approving = APPROVAL_DECISIONS.has(decision.decision);
    /* 3A-3: the approval is bound to the exact stored document the approver reviewed. The hash is taken from the
       document read INSIDE this transaction (Firestore retries the callback if it changes before commit), so a
       change between preview and approval — to ANY field, financial or not — aborts the approval. */
    let currentDocHash;
    try { currentDocHash = documentHash(opp); }
    catch (error) {
      throw new HttpsError('failed-precondition', 'The saved opportunity could not be fingerprinted.', { rejectionCode: error.rejectionCode || 'DOC_HASH_FAILED' });
    }
    if (approving && expectedDocHash !== currentDocHash) {
      throw new HttpsError('failed-precondition', 'The opportunity changed after it was reviewed. Reload, review it again and then approve.', { rejectionCode: 'DOC_CHANGED' });
    }
    let evaluated;
    try { evaluated = await recomputeIC(opp, nowMs); }
    catch (error) {
      console.error('Trusted IC calculation failed', error.message);
      throw new HttpsError('failed-precondition', 'Server IC calculation could not complete. Review the saved opportunity and domain deployment.',
        error.rejectionCode ? { rejectionCode: error.rejectionCode, path: error.rejectionPath || null } : undefined);
    }
    const verdict = evaluated.verdict;
    /* Red (INVALID / INCOMPLETE / classification error) never approves — no override, no client label can change it. */
    if (approving && verdict.blocked) {
      throw new HttpsError('failed-precondition', 'Approval requires valid, complete inputs.', {
        rejectionCode: 'INPUTS_BLOCKED', status: verdict.status, color: verdict.color,
        issueCodes: verdict.issueCodes.filter(i => i.severity !== 'WARNING').slice(0, 50),
      });
    }
    if (approving && evaluated.invalidMetrics.length) {
      throw new HttpsError('failed-precondition', 'Approval requires valid financial metrics.', { invalidMetrics: evaluated.invalidMetrics });
    }
    const overridden = approving && !evaluated.readiness.ready && override === true && cleanReasons.length > 0;
    if (approving && !evaluated.readiness.ready && !overridden) {
      throw new HttpsError('failed-precondition', 'Approval requires server IC readiness or an explicit written override.', { readiness: evaluated.audit.readiness });
    }
    /* Compound financial risk (yellow, count >= threshold) is not blocked, but needs a written acknowledgement
       that the server records with the exact reasons. Separate from the readiness override. */
    const warningsAck = approving && verdict.compound.requiresAcknowledgement && warningsAcknowledged === true && cleanReasons.length > 0;
    if (approving && verdict.compound.requiresAcknowledgement && !warningsAck) {
      throw new HttpsError('failed-precondition', 'Several high-risk conditions apply together; approval needs a written acknowledgement.', {
        rejectionCode: 'WARNINGS_ACK_REQUIRED', color: verdict.color, highRiskCodes: verdict.highRiskCodes, count: verdict.compound.count, threshold: verdict.compound.threshold,
      });
    }
    const icDecision = {
      decision: decision.decision,
      reasons: cleanReasons,
      conditions: cleanConditions,
      decidedBy: email,
      decidedAt: new Date(nowMs).toISOString(),
      readiness: evaluated.audit.readiness,
      readinessSchema: 'canonical-ic-v1',
      gateReasonsAtDecision: overridden ? evaluated.legacyReasons : [],
      engineVersion: evaluated.audit.engineVersion,
      inputHash: evaluated.audit.inputHash,
      docHash: currentDocHash,
      validation: verdict,
      warningsAcknowledged: warningsAck,
      decisionId: icRef.id,
      overridden,
    };
    const ic = opp.ic || {};
    const decisions = Array.isArray(ic.decisions) ? ic.decisions.slice() : [];
    decisions.push(icDecision);
    tx.update(oppRef, {
      ic: Object.assign({}, ic, { decisions }),
      'meta.updatedBy': email,
      'meta.updatedAt': new Date(nowMs).toISOString().slice(0, 10),
    });
    tx.set(icRef, {
      oppId,
      decision: icDecision,
      readiness: evaluated.audit.readiness,
      evaluation: evaluated.audit,
      recordedBy: email,
      recordedAt: FieldValue.serverTimestamp(),
      source: 'approveOpportunity',
      version: 2,
    });
    let versionId = null;
    if (approving) {
      versionId = 'UWV-' + icRef.id;
      const price = (opp.land && opp.land.price != null) ? opp.land.price : null;
      const oppType = (opp.meta && opp.meta.oppType) || null;
      tx.set(db.collection('underwritingVersions').doc(versionId), {
        oppId,
        stage: 'v4_ic_approved',
        label: 'v4 — معتمَدة من اللجنة',
        savedAt: new Date(nowMs).toISOString(),
        savedBy: email,
        trigger: 'ic_decision',
        sourceDecisionId: icRef.id,
        metrics: {
          oppType,
          price,
          equityIRR: evaluated.audit.metrics.equityIRR,
          projectIRR: evaluated.audit.metrics.projectIRR,
          MOIC: evaluated.audit.metrics.MOIC,
          dscrMin: evaluated.audit.metrics.dscrMin,
        },
        thesisSnapshot: (opp.thesis || '').trim(),
        engineVersion: evaluated.audit.engineVersion,
        inputHash: evaluated.audit.inputHash,
        docHash: currentDocHash,
        validationStatus: verdict.status,
        validationColor: verdict.color,
      });
    }
    const result = { ok: true, decisionId: icRef.id, versionId };
    tx.set(requestRef, { payload, result, at: FieldValue.serverTimestamp() });
    return result;
  });
}
exports.approveOpportunity = onCall(async (request) => {
  try { return await approveOpportunityImpl(request); }
  catch (error) { logApprovalRejection('approveOpportunity', request, error); throw error; }
});

/* 3A-3 — read-only approval preview. Returns what the SERVER computes for the stored document: the fingerprint to
   send back as expectedDocHash and the colour/verdict. No figures leave the server here (codes only). */
async function getApprovalPreviewImpl(request) {
  const email = requireEmail(request);
  await requireRole(email, 'senior_ic');
  const raw = request.data;
  if (!isStrictPlainObject(raw)) throw new HttpsError('invalid-argument', 'A request object is required.');
  rejectUnsafeKeys(raw);
  rejectUnexpected(raw, new Set(['oppId', 'displayedDocHash']), 'request');
  const { oppId, displayedDocHash } = raw;
  if (typeof oppId !== 'string' || !oppId.trim() || oppId.includes('/')) throw new HttpsError('invalid-argument', 'A valid oppId is required.');
  if (displayedDocHash !== undefined && (typeof displayedDocHash !== 'string' || !/^[0-9a-f]{64}$/.test(displayedDocHash))) {
    throw new HttpsError('invalid-argument', 'displayedDocHash must be a 64-character lowercase hex string.');
  }
  const snap = await db.collection('opportunities').doc(oppId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Opportunity not found.');
  const opp = snap.data() || {};
  let evaluated;
  try { evaluated = await recomputeIC(opp, Date.now()); }
  catch (error) {
    throw new HttpsError('failed-precondition', 'Server IC calculation could not complete.',
      error.rejectionCode ? { rejectionCode: error.rejectionCode, path: error.rejectionPath || null } : undefined);
  }
  return {
    docHash: evaluated.docHash, inputHash: evaluated.audit.inputHash, engineVersion: evaluated.audit.engineVersion,
    verdict: evaluated.verdict, ready: !!evaluated.readiness.ready, invalidMetrics: evaluated.invalidMetrics,
    // 3A-3: did the server's stored document hash to exactly what the client displayed? null = client sent no hash.
    displayedMatches: displayedDocHash === undefined ? null : displayedDocHash === evaluated.docHash,
  };
}
exports.getApprovalPreview = onCall(async (request) => {
  try { return await getApprovalPreviewImpl(request); }
  catch (error) { logApprovalRejection('getApprovalPreview', request, error); throw error; }
});

/* P0 — Trusted Transaction Layer: يُبقي ميزة "تبديل حالة شرط اعتماد" (ic-toggle-condition في
   ic-workflow.js) تعمل بعد إغلاق ثغرة icOnlyChange في firestore.rules تماماً (لم يعد opportunity.ic
   قابلاً للكتابة من أي عميل مباشرة، لا بمسار icOnlyChange القديم ولا حتى بمسار "المالك العادي"
   ownsOpp — انظر التعليق الجديد في firestore.rules). تُطابق هذه الدالة *حرفياً* نفس صلاحية
   core.canEditOpp(rec) من جانب العميل (المالك أو الأدمن)، منقولة للخادم: لا نرفع صلاحية التبديل
   لتصبح دور "عضو لجنة" كما في approveOpportunity — التبديل هنا مجرد تتبّع تنفيذي لشرط سبق واعتمدته
   اللجنة فعلاً في قرار موجود، وهذا بالضبط ما كان core.canEditOpp يحرسه من قبل، فلا داعي لتضييق
   الصلاحية أو توسيعها هنا. */
exports.updateIcConditionStatus = onCall(async (request) => {
  const email = requireEmail(request);
  await requireAuthorized(email);
  const { oppId, decisionIdx, conditionIdx } = request.data || {};
  if (!oppId || decisionIdx == null || conditionIdx == null) {
    throw new HttpsError('invalid-argument', 'oppId, decisionIdx and conditionIdx are required.');
  }
  const oppRef = db.collection('opportunities').doc(oppId);
  await db.runTransaction(async (tx) => {
    const oppSnap = await tx.get(oppRef);
    if (!oppSnap.exists) throw new HttpsError('not-found', 'Opportunity not found.');
    const opp = oppSnap.data() || {};
    const owner = (opp.meta || {}).createdBy;
    const isOwner = !owner || String(owner).toLowerCase() === email;
    if (!isAdminEmail(email) && !isOwner) {
      throw new HttpsError('permission-denied', 'Only the opportunity owner or an admin can toggle IC conditions.');
    }
    const ic = opp.ic || {};
    const decisions = Array.isArray(ic.decisions) ? ic.decisions.slice() : [];
    const decision = decisions[decisionIdx];
    if (!decision || !Array.isArray(decision.conditions) || !decision.conditions[conditionIdx]) {
      throw new HttpsError('not-found', 'Condition not found.');
    }
    const conditions = decision.conditions.slice();
    const cond = Object.assign({}, conditions[conditionIdx]);
    cond.status = cond.status === 'met' ? 'pending' : 'met';
    conditions[conditionIdx] = cond;
    decisions[decisionIdx] = Object.assign({}, decision, { conditions });
    tx.update(oppRef, {
      ic: Object.assign({}, ic, { decisions }),
      'meta.updatedBy': email,
      'meta.updatedAt': new Date().toISOString().slice(0, 10),
    });
  });
  return { ok: true };
});

/* Phase 2R-4D4-C: unlinking an asset with an executed in-kind transfer earmarked to it (a real,
   already-transferred contribution — see linkedCommitmentOk in firestore.rules) would orphan that
   transfer: it stays 'paid' in capitalCalls, pointing at an asset no longer linked to any fund, with
   no trace back to why. Blocked by default; an admin may override with a documented reason, itself
   audited as its own distinct action ('unlink-override'), never silently folded into a plain unlink. */
async function earmarkedInKindForAssetTx(tx, fundId, oppId) {
  const snap = await tx.get(db.collection('capitalCalls')
    .where('fundId', '==', fundId).where('inKindAssetId', '==', oppId).where('status', '==', 'paid'));
  let total = 0;
  snap.forEach((doc) => { total += n((doc.data() || {}).amount); });
  return total;
}

// Phase 2R-4D4-C (الجولة الرابعة من المراجعة -- تصحيح تصنيف الاستبعاد النقدي): استبعاد نداء رأس مال
// من paidIn بالاعتماد على inKindAssetId وحده (كما كان في الجولة السابقة من هذه المرحلة) أغفل شكلين
// حقيقيين لسجلات عينية يجب استبعادهما أيضاً، لا اعتبارهما نقداً:
//   (أ) سجل سابق لمرحلة 2R-4D4-B (لم يكن حقل inKindAssetId موجوداً أصلاً حين كُتب) لا يحمل سوى
//       linkedCommitmentId -- تماماً تصنيف 'missingAssetLink' في
//       functions/scripts/legacy-inkind-audit.cjs لهذا الشكل بالذات.
//   (ب) القيد العكسي لسجل كهذا: reverseTransaction (أدناه) يُصفِّر linkedCommitmentId دائماً على أي
//       عكس غير commitment، والسجل القديم أصلاً بلا inKindAssetId ليرتكز عليه القيد العكسي -- فيغدو
//       عكسه بلا أي علامة مباشرة إطلاقاً، غير قابل للتمييز عن عكس نقدي عادي بالنظر إلى وثيقة العكس
//       وحدها.
// الدالة أدناه تتحقق أولاً من العلامتين المباشرتين (inKindAssetId أو linkedCommitmentId)؛ إن غابتا
// كلتاهما على سجل هو نفسه عكس (reversalOfId)، ترجع لتصنيف السجل الأصلي (يبقى 'paid' ضمن نفس هذه
// المجموعة دائماً -- انظر isPostedForReversal وreverseTransaction). سجل يتعذّر إيجاد أصله إطلاقاً
// (مرجع مفقود أو سجل تالف) لا يُفترَض نقداً افتراضياً بأي حال -- يُستبعَد تماماً كسجل عيني مؤكَّد، دون
// أي محاولة لتخمين تصنيفه. هذا لا يمنح أي سجل غامض تغطيةً لأصل بعينه: earmarkedInKindForAssetTx
// أعلاه يبقى صارماً بمطابقة inKindAssetId تماماً، غير متأثر بهذا التعديل إطلاقاً.
function isInKindCapitalCallRecord(data, byId, seen) {
  if (data.inKindAssetId || data.linkedCommitmentId) return true;
  if (data.reversalOfId) {
    seen = seen || new Set();
    if (seen.has(data.reversalOfId)) return true; // حارس دوري (غير متوقَّع عملياً) -- نتحفَّظ ونستبعد
    const orig = byId.get(data.reversalOfId);
    if (!orig) return true; // مرجع أصل غير موجود ضمن هذه المجموعة -- لا يُفترَض نقداً افتراضياً
    seen.add(data.reversalOfId);
    return isInKindCapitalCallRecord(orig, byId, seen);
  }
  return false;
}

// Phase 2R-4D4-C (assetLink hardening): client creation of `type:'assetLink'` transactions is now
// closed entirely in firestore.rules (see its own comment) — these records are written only here,
// via the Admin SDK, inside the same transaction that changes fund.assetIds. The id embeds fundId
// (not just oppId+seq) so the same oppId linked to a DIFFERENT fund at a different point in its
// lifetime — nothing elsewhere in this codebase prevents that — can never collide on the same
// document id (Phase 2R-4D4-C third review round). `assetLinkEventCountTx` returns how many
// assetLink events have already been recorded for this exact (fundId, oppId) pair — this doubles as
// both the next event's sequence number (count+1, for the deterministic transaction id) AND the
// "version" a caller must present back to prove its request was formed against current state (see
// linkAssetToFund below).
async function assetLinkEventCountTx(tx, fundId, oppId) {
  const snap = await tx.get(db.collection('transactions')
    .where('fundId', '==', fundId).where('relatedId', '==', oppId).where('type', '==', 'assetLink'));
  return snap.size;
}

// Phase 2R-4D4-C (third review round — stale/out-of-order request protection): the original
// already-linked/already-unlinked no-op guards correctly deduped an IMMEDIATE retry of the very
// same undelivered request, but had no way to tell a genuinely STALE request — one superseded by a
// later, real link/unlink that already changed the state — from a fresh, legitimate one carrying
// identical parameters; both look the same on the wire, and a state-only check (linked/unlinked)
// can't tell them apart once the state has cycled back to the same value (link → unlink → link
// again leaves the boolean exactly where it started, but a stale request meant for the middle event
// is not safe to apply against the final one). Replaced by two combined mechanisms, both enforced
// inside the same Firestore transaction as the mutation itself, so they never diverge from it:
//   1. expectedVersion: the caller states which version of this exact (fundId, oppId) link history
//      it believes is current (assetLinkEventCountTx above). The server re-derives the ACTUAL
//      current version fresh, inside the transaction, and rejects outright — HttpsError('aborted')
//      — on any mismatch. A stale request's expectedVersion can never match once a real intervening
//      event has happened, however the boolean linked/unlinked state has cycled. Missing or
//      malformed expectedVersion is rejected up front as invalid-argument, never treated as "skip
//      the check" — an old, unpatched client that never learned to send one gets a loud, clear
//      rejection, not silent unprotected access.
//   2. requestId: a caller-chosen, stable identifier for one specific logical action, unchanged on
//      retry, bound to (email, fundId, oppId, unlink, correctionReason, expectedVersion) via
//      assetLinkRequestPayloadsMatch. A retry of an ALREADY-SUCCEEDED request — same id, identical
//      parameters — returns the ORIGINAL result again, with no new read of business state and no new
//      write at all: true idempotent replay, not a second event. Reusing the same id with ANY
//      different parameter — HttpsError('already-exists') — is rejected: an id is a promise about
//      one specific action, never a license to overwrite it with something else.
// assetLinkRequests is Admin-SDK-only bookkeeping (see firestore.rules — clients have no read or
// write access to it at all); it is not part of the audit trail itself (that remains `transactions`)
// and records only enough to answer "was this exact request already done, and with what result".
function assetLinkRequestPayloadsMatch(a, b) {
  return a.email === b.email && a.fundId === b.fundId && a.oppId === b.oppId
    && a.unlink === b.unlink && a.correctionReason === b.correctionReason
    && a.expectedVersion === b.expectedVersion;
}

exports.linkAssetToFund = onCall(async (request) => {
  const email = requireEmail(request);
  await requireRole(email, 'fund_manager');
  const { fundId, oppId, unlink, correctionReason, expectedVersion, requestId } = request.data || {};
  if (!fundId || !oppId) throw new HttpsError('invalid-argument', 'fundId and oppId are required.');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    throw new HttpsError('invalid-argument', 'expectedVersion (a non-negative integer reflecting the last known link state for this asset) is required — it protects against a stale or out-of-order request silently overriding a more recent link/unlink. An old client that does not send it cannot bypass this check.');
  }
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new HttpsError('invalid-argument', 'requestId (a stable identifier for this specific action, unchanged on retry) is required.');
  }
  const normalizedCorrectionReason = typeof correctionReason === 'string' && correctionReason.trim() ? correctionReason.trim() : null;
  const payload = { email, fundId, oppId, unlink: !!unlink, correctionReason: normalizedCorrectionReason, expectedVersion };
  const fundRef = db.collection('funds').doc(fundId);
  const oppRef = db.collection('opportunities').doc(oppId);
  const requestRef = db.collection('assetLinkRequests').doc(requestId.trim());
  return db.runTransaction(async (tx) => {
    const requestSnap = await tx.get(requestRef);
    if (requestSnap.exists) {
      const prior = requestSnap.data() || {};
      if (assetLinkRequestPayloadsMatch(prior.payload || {}, payload)) return prior.result;
      throw new HttpsError('already-exists', 'This requestId was already used for a different link/unlink action — a retry must reuse the exact same parameters, never new ones.');
    }
    const [fundSnap, oppSnap] = await Promise.all([tx.get(fundRef), tx.get(oppRef)]);
    if (!fundSnap.exists || !oppSnap.exists) throw new HttpsError('not-found', 'Fund or opportunity not found.');
    const fund = fundSnap.data() || {};
    const opp = oppSnap.data() || {};
    const assetIds = Array.isArray(fund.assetIds) ? fund.assetIds.slice() : [];
    const existing = assetIds.includes(oppId);
    const currentVersion = await assetLinkEventCountTx(tx, fundId, oppId);
    if (currentVersion !== expectedVersion) {
      throw new HttpsError('aborted', `This action is stale: the link state for this asset changed since it was prepared (expected version ${expectedVersion}, actual ${currentVersion}). Refresh and retry against the current state.`);
    }
    // إذا تطابق الإصدار فالحالة الراهنة (existing) يجب أن تتوافق حتماً مع العملية المطلوبة، لأن كل
    // حدث assetLink ناجح سابق يُبدّل existing ويزيد العدّاد معاً بخطوة ذرّية واحدة؛ أي تعارض هنا (غير
    // متوقَّع في الاستخدام الطبيعي) يُرفَض بوضوح بدل تجاهله أو التخمين.
    if (unlink && !existing) throw new HttpsError('failed-precondition', 'Version matched but the asset is not currently linked — inconsistent state, refusing to guess.');
    if (!unlink && existing) throw new HttpsError('failed-precondition', 'Version matched but the asset is already linked — inconsistent state, refusing to guess.');
    const newVersion = currentVersion + 1;
    const txnId = 'assetLink-' + fundId + '-' + oppId + '-' + newVersion;
    let result;
    if (unlink) {
      const earmarked = await earmarkedInKindForAssetTx(tx, fundId, oppId);
      const hasExecutedInKind = earmarked > 0;
      const overridden = hasExecutedInKind && isAdminEmail(email) && !!normalizedCorrectionReason;
      if (hasExecutedInKind && !overridden) {
        throw new HttpsError('failed-precondition', 'This asset has an executed in-kind contribution earmarked to it — unlinking would orphan that transfer. Only an admin may override this, with a documented correction reason.');
      }
      tx.update(fundRef, { assetIds: assetIds.filter((id) => id !== oppId), updatedAt: new Date().toISOString().slice(0, 10) });
      const txn = { type: 'assetLink', action: 'unlink', relatedId: oppId, fundId, amount: 0, by: email, at: FieldValue.serverTimestamp(), version: 1 };
      if (overridden) { txn.action = 'unlink-override'; txn.correctionReason = normalizedCorrectionReason; }
      // Phase 2R-4D4-C: the link path has always logged its own transactions entry; unlink never did
      // (link/unlink audit asymmetry) — closed here so every state change to fund.assetIds is
      // traceable, not only additions.
      tx.set(db.collection('transactions').doc(txnId), txn);
      result = { ok: true, newVersion };
    } else {
      const decisions = (((opp.ic || {}).decisions) || []);
      const latest = decisions.length ? decisions[decisions.length - 1] : null;
      if (!latest || !APPROVAL_DECISIONS.has(latest.decision) || !decisionConditionsMet(latest)) {
        throw new HttpsError('failed-precondition', 'Asset linking requires approved IC decision with conditions met.');
      }
      const allocation = opp.capitalAllocation || {};
      const targetEquity = n(allocation.targetEquity);
      const maxAllocation = n(allocation.maxAllocation);
      if (!(targetEquity > 0)) throw new HttpsError('failed-precondition', 'Target equity allocation is required.');
      if (maxAllocation > 0 && targetEquity > maxAllocation) throw new HttpsError('failed-precondition', 'Target allocation exceeds maxAllocation.');
      const paidSnap = await tx.get(db.collection('capitalCalls').where('fundId', '==', fundId).where('status', '==', 'paid'));
      const distSnap = await tx.get(db.collection('distributions').where('fundId', '==', fundId).where('status', '==', 'paid'));
      let paidIn = 0; let distPaid = 0;
      // Phase 2R-4D4-B: نداءات رأس المال المرتبطة بمساهمة عينية (linkedCommitmentId) تمثّل نقل
      // ملكية أصل (مثل أرض) لا نقداً فعلياً — تُستبعد من السيولة القابلة للنشر (deployable) رغم
      // بقائها ضمن رأس المال المسدّد (paidIn) لأغراض PIC/DPI/TVPI على مستوى المستثمر (غير مُغيّر هنا).
      // Phase 2R-4D4-C (تصحيح): كان الاستبعاد يعتمد على linkedCommitmentId وحده — لكن عكس
      // مساهمة عينية (reverseTransaction) يُصفِّر linkedCommitmentId على القيد العكسي نفسه مع إبقاء
      // inKindAssetId كما هو، فكان القيد العكسي (مبلغ سالب) يسقط ضمن paidIn كأنه نقد حقيقي منخفض
      // بدل أن يُصفِّر تغطية الأصل الأصلي — عكس كامل لمساهمة عينية كان يُنتج نقداً وهمياً سالباً
      // بدل تصفير التغطية إلى صفر كما يجب. المعيار الأصح هو وجود inKindAssetId نفسه (يبقى على القيد
      // العكسي أيضاً)، لا linkedCommitmentId (يُصفَّر عليه فقط)؛ earmarkedForThisAsset تُحسَب الآن
      // عبر نفس earmarkedInKindForAssetTx المستخدَمة في بوابة فك الربط أعلاه وفي allocatedElsewhereTx،
      // فتُصفِّر تلقائياً أي عكس بمبلغ سالب بنفس inKindAssetId، بدل حسابها هنا بمنطق منفصل قد ينحرف.
      // Phase 2R-4D4-C (الجولة الرابعة): التصنيف يمر الآن عبر isInKindCapitalCallRecord (انظر
      // تعليقها أعلاه) لا فحص inKindAssetId المباشر وحده -- يبني أولاً خريطة كل نداءات هذا الصندوق
      // المُرحَّلة (paid) بمعرّفاتها، لأن تتبع عكس سجل قديم يحتاج الرجوع إلى السجل الأصلي بالمعرّف.
      const paidCallsById = new Map();
      paidSnap.forEach((doc) => { paidCallsById.set(doc.id, doc.data() || {}); });
      paidCallsById.forEach((d) => {
        if (!isInKindCapitalCallRecord(d, paidCallsById)) paidIn += n(d.amount);
      });
      distSnap.forEach((doc) => { distPaid += n((doc.data() || {}).amount); });
      const earmarkedForThisAsset = await earmarkedInKindForAssetTx(tx, fundId, oppId);
      const allocated = await allocatedElsewhereTx(tx, fundId, fund, oppId);
      const deployable = Math.max(0, paidIn - distPaid - allocated) + earmarkedForThisAsset;
      if (targetEquity > deployable) throw new HttpsError('failed-precondition', 'Insufficient deployable fund cash.');
      assetIds.push(oppId);
      tx.update(fundRef, { assetIds, updatedAt: new Date().toISOString().slice(0, 10) });
      tx.set(db.collection('transactions').doc(txnId), { type: 'assetLink', action: 'create', relatedId: oppId, fundId, amount: targetEquity, by: email, at: FieldValue.serverTimestamp(), version: 1 });
      result = { ok: true, newVersion };
    }
    tx.set(requestRef, { payload, result, at: FieldValue.serverTimestamp() });
    return result;
  });
});

/* Phase 2R-4D4-C: direct client deletion of a fund (firestore.rules) only ever checked assetIds —
   never whether any commitments/capitalCalls/distributions/transactions still reference it, which
   rules cannot query. That allowed link → execute real in-kind transfer → unlink → delete to leave
   every ledger record pointing at a deleted fund, permanently orphaned. firestore.rules now locks
   funds' allow delete to false unconditionally; this callable is the only path left, and it checks
   all four collections (plus assetIds) with the Admin SDK before deciding: any history at all means
   archive (status:'archived'), never an actual delete; true hard-delete is reserved for a fund that
   is genuinely empty and has never had any history. */
exports.archiveOrDeleteFund = onCall(async (request) => {
  const email = requireEmail(request);
  await requireRole(email, 'fund_manager');
  const { fundId } = request.data || {};
  if (!fundId) throw new HttpsError('invalid-argument', 'fundId is required.');
  const fundRef = db.collection('funds').doc(fundId);
  await db.runTransaction(async (tx) => {
    const fundSnap = await tx.get(fundRef);
    if (!fundSnap.exists) throw new HttpsError('not-found', 'Fund not found.');
    const fund = fundSnap.data() || {};
    if (fund.status === 'archived') throw new HttpsError('failed-precondition', 'Fund is already archived.');
    const assetIds = Array.isArray(fund.assetIds) ? fund.assetIds : [];
    const [cmtSnap, ccSnap, dstSnap, txnSnap] = await Promise.all([
      tx.get(db.collection('commitments').where('fundId', '==', fundId)),
      tx.get(db.collection('capitalCalls').where('fundId', '==', fundId)),
      tx.get(db.collection('distributions').where('fundId', '==', fundId)),
      tx.get(db.collection('transactions').where('fundId', '==', fundId)),
    ]);
    const hasHistory = assetIds.length > 0 || !cmtSnap.empty || !ccSnap.empty || !dstSnap.empty || !txnSnap.empty;
    if (!hasHistory) {
      tx.delete(fundRef);
      tx.set(db.collection('transactions').doc(), { type: 'fund', action: 'delete', relatedId: fundId, fundId, amount: 0, by: email, at: FieldValue.serverTimestamp(), version: 1 });
      return;
    }
    tx.update(fundRef, { status: 'archived', archivedAt: new Date().toISOString().slice(0, 10), archivedBy: email });
    tx.set(db.collection('transactions').doc(), { type: 'fund', action: 'archive', relatedId: fundId, fundId, amount: 0, by: email, at: FieldValue.serverTimestamp(), version: 1 });
  });
  return { ok: true };
});

exports.postCapitalCall = onCall(async (request) => {
  const email = requireEmail(request);
  await requireRole(email, 'fund_manager');
  const data = request.data || {};
  // P0 — Trusted Transaction Layer: قيود عكسية (reversalOfId) لم تعد تُنشأ عبر هذه الدالة إطلاقاً —
  // كانت (قبل هذه المرحلة) تتجاوز فحص السقف بالكامل (الشرط أدناه في المعاملة يستثنيها عمداً) بلا أي
  // تحقق بديل (لا فحص "السجل الأصل موجود؟"، ولا "لم يُعكَس من قبل؟"، ولا أن المبلغ هو فعلاً معكوس
  // الأصل بالضبط) — ثغرة حقيقية أُغلقت الآن بتحويل كل إنشاء قيد عكسي حصرياً لدالة reverseTransaction
  // المخصَّصة أدناه، التي تشتق كل الحقول من السجل الأصل نفسه بدل قبولها من العميل.
  if (data.reversalOfId !== undefined && data.reversalOfId !== null) {
    throw new HttpsError('invalid-argument', 'Reversal entries must be created via reverseTransaction, not postCapitalCall.');
  }
  // D7: هذه الدالة تنشئ نداءً نقدياً بحالة pending فقط، بلا أي ختم اعتماد. الاعتماد ينتقل حصراً عبر
  // transitionLedgerRecord (الخادم وحده يكتب approvedBy/approvedAt عند approved)، والدفعة العينية
  // (paid) لها مسار خادم مستقل في contribution-approvals.js. لذلك يُرفض هنا أي status غير pending
  // وأي ختم اعتماد أو ربط عيني يرسله العميل بدل تجاهله بصمت، ليظهر أي تلاعب أو عميل قديم.
  // توحيد "الفارغ" مع firestore.rules: الفارغ = غائب أو null فقط. السلسلة الفارغة '' ليست فارغة هنا
  // (القواعد ترفضها لأن '' != null)، فتُرفض صراحةً بدل تجاهلها بصمت.
  const filled = (v) => v !== undefined && v !== null;
  if (filled(data.status) && data.status !== 'pending') {
    throw new HttpsError('invalid-argument', 'postCapitalCall creates pending calls only; use transitionLedgerRecord to approve.');
  }
  if (filled(data.approvedBy) || filled(data.approvedAt)) {
    throw new HttpsError('invalid-argument', 'approvedBy/approvedAt are server-written and cannot be supplied.');
  }
  if (filled(data.linkedCommitmentId) || filled(data.inKindAssetId) || filled(data.assetId) || filled(data.approvalRef)) {
    throw new HttpsError('invalid-argument', 'In-kind or linked calls cannot be created via postCapitalCall.');
  }
  assertLedgerAmount(data, 'amount');
  if (!data.fundId || !data.investorId || !data.callDate) throw new HttpsError('invalid-argument', 'fundId, investorId and callDate are required.');
  // قائمة سماح بالحقول بدل نسخ كل ما يرسله العميل (Object.assign سابقاً).
  const record = {
    fundId: data.fundId,
    investorId: data.investorId,
    callNumber: data.callNumber,
    callDate: data.callDate,
    amount: data.amount,
    notes: data.notes || '',
  };
  Object.keys(record).forEach((k) => { if (record[k] === undefined) delete record[k]; });
  // حقول يرسلها العميل ولا تُخزَّن: لا تُرفض حالياً لأن حمولة الواجهة المنشورة لم تُطابَق بعد مع المصدر
  // المحلي (انظر خطة النشر). أسماؤها نص يرسله العميل، فلا تدخل السجل إطلاقاً (يُسجَّل العدد فقط)،
  // وما يُعاد للعميل نفسه محدود: حتى 10 أسماء، كل اسم مقصوص إلى 40 محرفاً ومقيَّد بـ[A-Za-z0-9_]؛
  // أي اسم خارج ذلك يُستبدل بالعلامة '(invalid-name)'.
  const HANDLED_KEYS = new Set(['fundId', 'investorId', 'callNumber', 'callDate', 'amount', 'notes', 'status', 'approvedBy', 'approvedAt', 'linkedCommitmentId', 'reversalOfId', 'inKindAssetId', 'assetId', 'approvalRef']);
  const unknownKeys = Object.keys(data).filter((k) => !HANDLED_KEYS.has(k)).sort();
  const SAFE_NAME = /^[A-Za-z0-9_]{1,40}$/;
  const ignoredFields = unknownKeys.slice(0, 10).map((k) => (SAFE_NAME.test(k) ? k : '(invalid-name)'));
  const ignoredFieldCount = unknownKeys.length;
  if (ignoredFieldCount) console.warn('postCapitalCall ignored unknown fields: count=' + ignoredFieldCount);
  // معرّف الوثيقة يُولَّد هنا مسبقاً (خارج المعاملة — doc() لا يحتاج معاملة) ليُعاد للعميل، الذي
  // يحتاجه لربط سجل التدقيق المحلي (transactions، منفصل تماماً عن oppAuditLog المُقفَل) بنفس معرّف
  // نداء رأس المال الذي أنشأه الخادم فعلياً — دون هذا، يفقد العميل القدرة على تسجيل تلك الحركة
  // بمعرّف صحيح في دفتر يومية المعاملات الخاص به.
  const ref = db.collection('capitalCalls').doc();
  // سقف الالتزام يُعاد فرضه عند الترحيل إلى paid داخل transitionLedgerRecord، لا هنا.
  await db.runTransaction(async (tx) => {
    // D6/D7: إعادة فحص العضوية الفعالة والدور داخل المعاملة نفسها (قبل أي كتابة). الفحص الأول (requireRole)
    // خارج المعاملة، فسحب العضوية أو خفض الدور بعده وقبل الكتابة يجب أن يمنع الإنشاء. يطابق ما يفعله
    // المصدر المنشور (authorizeInTx داخل المعاملة).
    await authorizeContributionTx(tx, email, 'fund_manager');
    tx.set(ref, Object.assign(record, {
      status: 'pending',
      linkedCommitmentId: null,
      reversalOfId: null,
      approvedBy: null,
      approvedAt: null,
      createdBy: email,
      createdAt: FieldValue.serverTimestamp(),
    }));
  });
  return ignoredFieldCount ? { ok: true, id: ref.id, ignoredFields, ignoredFieldCount } : { ok: true, id: ref.id };
});

/* =========================================================================
   P0 — Trusted Transaction Layer: دورة حياة نداء رأس المال/التوزيعة (pending/declared →
   approved → paid/waived) بالكامل من جانب الخادم الآن. قبل هذه المرحلة، كانت الانتقالات الثلاثة
   (if-approve/if-mark-paid/if-waive في core.js) كتابة عميل مباشرة (persistIfRecord) بلا أي
   إعادة تحقق خادمية عند لحظة الانتقال نفسها — تحديداً انتقال "الترحيل النهائي" (paid)، الذي هو
   بالضبط اللحظة التي يُفترض أن يُقفَل فيها السقف (المدفوع + هذا النداء ≤ الملتزَم به) بلا أي مجال
   للتلاعب؛ postCapitalCall كانت تتحقق من هذا السقف فقط عند *الإنشاء الأولي* (status: 'pending')،
   لا عند لحظة السداد الفعلية لاحقاً — وبين اللحظتين قد يتغيّر الملتزَم به (قيد عكسي على التزام
   المستثمر نفسه، مثلاً)، فيصبح نداء كان صحيحاً وقت إنشائه غير صحيح وقت سداده، بلا أي حارس خادمي
   يمنعه. firestore.rules الآن تمنع أي `update` مباشر من العميل على capitalCalls/distributions
   بالكامل (`allow update: if false`) — المسار الوحيد المتبقي لأي انتقال حالة هو هذه الدالة. */
const LEDGER_COLLECTIONS = { capitalCall: 'capitalCalls', distribution: 'distributions' };
const LEDGER_INITIAL_STATUS = { capitalCall: 'pending', distribution: 'declared' };

// تُطابق ledgerStatusTransitionOk() في firestore.rules بالضبط (قبل إزالتها من القاعدة نفسها الآن
// أنها لم تعد ضرورية هناك بعد قفل allow update بالكامل — المنطق نفسه ضروري هنا، مصدر الحقيقة
// الوحيد الآن). waived قاصرة على capitalCall فقط (لا مقابل لها في DISTRIBUTION_STATUS).
function ledgerTransitionAllowed(kind, before, to) {
  const initial = LEDGER_INITIAL_STATUS[kind];
  if (before === initial && to === 'approved') return true;
  if (before === 'approved' && to === 'paid') return true;
  if (before === 'approved' && to === 'waived' && kind === 'capitalCall') return true;
  return false;
}

exports.transitionLedgerRecord = onCall(async (request) => {
  const email = requireEmail(request);
  await requireRole(email, 'fund_manager');
  const { kind, id, toStatus } = request.data || {};
  const coll = LEDGER_COLLECTIONS[kind];
  if (!coll || !id || !toStatus) throw new HttpsError('invalid-argument', 'kind, id and toStatus are required.');
  if (!['approved', 'paid', 'waived'].includes(toStatus)) throw new HttpsError('invalid-argument', 'Invalid target status.');

  const ref = db.collection(coll).doc(id);
  await db.runTransaction(async (tx) => {
    await authorizeContributionTx(tx, email, 'fund_manager');
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Record not found.');
    const data = snap.data() || {};
    if (!ledgerTransitionAllowed(kind, data.status, toStatus)) {
      throw new HttpsError('failed-precondition', `Cannot transition ${kind} from "${data.status}" to "${toStatus}".`);
    }
    // إعادة التحقق اللحظية من سقف الالتزام — بالضبط اللحظة التي وصفها المستخدم: "يعيد التحقق من
    // المدفوع التراكمي مقابل الالتزام (الذي ربما عُدِّل) في تلك اللحظة بالذات". نداء تلقائي مرتبط
    // بمساهمة عينية (linkedCommitmentId) لا يمر بهذه الدالة أصلاً (يُنشأ 'paid' مباشرة من if-save)
    // فلا حاجة لاستثنائه هنا.
    if (toStatus === 'paid' && kind === 'capitalCall') {
      const committed = await committedForInvestorTx(tx, data.fundId, data.investorId);
      const paid = await paidCallsForInvestorTx(tx, data.fundId, data.investorId);
      if (paid + n(data.amount) > committed) {
        throw new HttpsError('failed-precondition', 'Capital call exceeds investor commitment at payment time.');
      }
    }
    const update = { status: toStatus };
    if (toStatus === 'approved') {
      update.approvedBy = email;
      update.approvedAt = new Date().toISOString();
    }
    tx.update(ref, update);
    tx.set(db.collection('transactions').doc(), {
      type: kind,
      action: toStatus === 'approved' ? 'approve' : (toStatus === 'waived' ? 'waive' : 'post'),
      relatedId: id,
      fundId: data.fundId,
      investorId: data.investorId,
      amount: toStatus === 'waived' ? 0 : n(data.amount),
      by: email,
      at: FieldValue.serverTimestamp(),
      version: 1,
    });
  });
  return { ok: true };
});

/* =========================================================================
   P0 — Trusted Transaction Layer: reverseTransaction() — القيد العكسي الوحيد الموثوق. قبل هذه
   المرحلة كان يمكن إنشاء سجل بحقل reversalOfId مباشرة من العميل (firestore.rules كانت تتحقق فقط
   من إشارة المبلغ) بلا أي تحقق فعلي أن: السجل الأصل موجود، لم يُعكَس من قبل (لا عكس مزدوج)، نفس
   المستثمر/الصندوق/نوع السجل، والمبلغ هو فعلاً المعكوس الدقيق للأصل. الإصلاح هنا أقوى من "التحقق"
   فقط: العميل لا يرسل شيئاً سوى (النوع، معرّف السجل الأصل، سبب العكس) — كل حقل آخر (المبلغ العكسي،
   المستثمر، الصندوق) يُشتَق من السجل الأصل نفسه داخل الخادم، فلا مجال أصلاً لإرسال قيمة مزيَّفة
   لأي منها. */
const REVERSAL_COLLECTIONS = { commitment: 'commitments', capitalCall: 'capitalCalls', distribution: 'distributions' };
const REVERSAL_AMOUNT_FIELD = { commitment: 'commitmentAmount', capitalCall: 'amount', distribution: 'amount' };

// تُطابق isPostedIfRecord(kind, rec) في core.js بالضبط: لا يجوز عكس سجل لم يُرحَّل بعد (له مسار
// حذف مباشر أبسط لذلك، انظر if-delete) — commitments مُرحَّلة من الإنشاء دوماً؛ capitalCalls
// مُرحَّلة عند paid/waived أو أي نداء تلقائي مرتبط بمساهمة عينية (linkedCommitmentId)؛
// distributions فقط عند paid.
function isPostedForReversal(kind, data) {
  if (kind === 'commitment') return true;
  if (kind === 'capitalCall') return data.status === 'paid' || data.status === 'waived' || !!data.linkedCommitmentId;
  if (kind === 'distribution') return data.status === 'paid';
  return false;
}

exports.reverseTransaction = onCall(async (request) => {
  const email = requireEmail(request);
  await requireRole(email, 'fund_manager');
  const { kind, id, notes } = request.data || {};
  const coll = REVERSAL_COLLECTIONS[kind];
  const amtField = REVERSAL_AMOUNT_FIELD[kind];
  if (!coll || !id) throw new HttpsError('invalid-argument', 'kind and id are required.');

  const originalRef = db.collection(coll).doc(id);
  const newRef = db.collection(coll).doc();
  await db.runTransaction(async (tx) => {
    await authorizeContributionTx(tx, email, 'fund_manager');
    const origSnap = await tx.get(originalRef);
    if (!origSnap.exists) throw new HttpsError('not-found', 'Original record not found.');
    const orig = origSnap.data() || {};
    if (orig.reversalOfId) {
      throw new HttpsError('failed-precondition', 'Cannot reverse a record that is itself a reversal entry.');
    }
    if (!isPostedForReversal(kind, orig)) {
      throw new HttpsError('failed-precondition', 'Only a posted record can be reversed.');
    }
    // لا عكس مزدوج: لا سجل آخر في نفس المجموعة يشير reversalOfId إليه بالفعل.
    const existingReversal = await tx.get(db.collection(coll).where('reversalOfId', '==', id).limit(1));
    if (!existingReversal.empty) {
      throw new HttpsError('failed-precondition', 'This record has already been reversed.');
    }
    const origAmount = n(orig[amtField]);
    const reversal = Object.assign({}, orig, {
      reversalOfId: id,
      notes: (notes || '').toString(),
      [amtField]: -origAmount,
      createdBy: email,
      createdAt: FieldValue.serverTimestamp(),
    });
    delete reversal.id;
    if (kind !== 'commitment') {
      // القيد العكسي لدفعة نداء/توزيعة تلقائية يبقى قائماً بذاته — لا يُعاد ربطه بذات الالتزام
      // العيني تلقائياً (يطابق تماماً سلوك if-reverse من جانب العميل قبل هذه المرحلة).
      reversal.linkedCommitmentId = null;
      // القيد العكسي نفسه سجل مُرحَّل فوراً — نفس حالة الأصل (paid يبقى paid، waived يبقى waived).
      reversal.status = orig.status;
      reversal.approvedBy = orig.approvedBy || email;
      reversal.approvedAt = orig.approvedAt || new Date().toISOString();
    }
    tx.set(newRef, reversal);
    tx.set(db.collection('transactions').doc(), {
      type: kind,
      action: 'reverse',
      relatedId: newRef.id,
      reversalOfId: id,
      fundId: orig.fundId,
      investorId: orig.investorId,
      amount: -origAmount,
      by: email,
      at: FieldValue.serverTimestamp(),
      version: 1,
    });
  });
  return { ok: true, id: newRef.id };
});

// ⚠️ ملاحظة توافق (لا علاقة لها بمرحلة P0 هذه): هذا الـtrigger مكتوب بصيغة firebase-functions/v1
// (لا v2/onDocumentWritten كباقي هذا الملف) — تعديل محلي سابق على هذا الجهاز لأغراض توافق النشر،
// أبقيته كما هو دون لمسه فلا علاقة له بطبقة المعاملات الموثوقة نفسها.
exports.mirrorOpportunityAuditLog = require('firebase-functions/v1').firestore.document('opportunities/{oppId}').onWrite(async (change, context) => {
  const oppId = context.params.oppId;
  const beforeSnap = change.before; const afterSnap = change.after; 

  const afterExists = !!(afterSnap && afterSnap.exists);
  const beforeExists = !!(beforeSnap && beforeSnap.exists);

  if (!afterExists) {
    // حذف فرصة بالكامل — لا نُسجِّل "فرق حقول" له معنى؛ نسجّل حدث حذف مبسَّط
    // (وثيقة الفرصة نفسها اختفت، فسجل تدقيقها هنا هو الأثر الوحيد المتبقي).
    if (beforeExists) {
      await db.collection(AUDIT_COLLECTION).add({
        oppId, action: 'deleted', changes: [], reason: '',
        changedBy: actorFromData(beforeSnap.data(), false),
        changedAt: FieldValue.serverTimestamp(),
      });
    }
    return;
  }

  const newData = afterSnap.data();
  const oldData = beforeExists ? beforeSnap.data() : null;
  const reason = (newData.audit && newData.audit.changeReason) ? String(newData.audit.changeReason).trim() : '';

  if (!oldData) {
    await db.collection(AUDIT_COLLECTION).add({
      oppId, action: 'created', changes: [], reason,
      changedBy: actorFromData(newData, true),
      changedAt: FieldValue.serverTimestamp(),
    });
    return;
  }

  let diffs;
  try {
    diffs = deepDiff(oldData, newData, '', []);
  } catch (e) {
    console.error('audit diff error for', oppId, e);
    diffs = [];
  }
  if (diffs.length === 0) return; // لا تغييرات حقيقية (مثلاً كتابة متطابقة) — لا داعي لتسجيل شيء

  await db.collection(AUDIT_COLLECTION).add({
    oppId, action: 'updated', reason,
    changedBy: actorFromData(newData, false),
    changedAt: FieldValue.serverTimestamp(),
    changes: diffs.map(d => ({ field: d.path, label: fieldLabel(d.path), before: d.before, after: d.after })),
  });
});

// مُصدَّرة للاختبار البنيوي المباشر (test_functions.mjs) بلا الحاجة لمحاكي Functions كامل.
/* =========================================================================
   R1-B1 — fund residual valuations: draft, review, approval, eligibility suspension (server only).
   No UI and no Net XIRR rate. Roles are GLOBAL (declared limitation: the ledger has no per-fund entitlement).
   Logic and its contract: ./fund-valuations.cjs, ../docs/XIRR_RESIDUAL_VALUATION_WORKFLOW_CONTRACT.md
   ========================================================================= */
const fundValuations = createFundValuationService({
  db, FieldValue, HttpsError, documentHash, validateInput: validateStoredInput,
  requireAuthorized, roleForEmail, isAdminEmail, loadDomain: makeDomainLoader(__dirname),
});
exports.createValuationDraft = onCall((request) => fundValuations.createDraft(request, requireEmail));
exports.updateValuationDraft = onCall((request) => fundValuations.updateDraft(request, requireEmail));
exports.submitValuation = onCall((request) => fundValuations.submit(request, requireEmail));
exports.reviewValuation = onCall((request) => fundValuations.review(request, requireEmail));
exports.returnValuation = onCall((request) => fundValuations.returnDraft(request, requireEmail));
exports.rejectValuation = onCall((request) => fundValuations.reject(request, requireEmail));
exports.withdrawValuation = onCall((request) => fundValuations.withdraw(request, requireEmail));
exports.approveValuation = onCall((request) => fundValuations.approve(request, requireEmail));
exports.suspendValuationEligibility = onCall((request) => fundValuations.suspend(request, requireEmail));
exports.reinstateValuationEligibility = onCall((request) => fundValuations.reinstate(request, requireEmail));
exports.getValuationPreview = onCall((request) => fundValuations.preview(request, requireEmail));
exports._fundValuations = fundValuations; // test seam (clock injection); not a callable

exports._internal = { deepDiff, fieldLabel, FIELD_LABELS, IGNORE_PATHS, actorFromData, basicReadinessOk, decisionConditionsMet, assertLedgerAmount, roleRank, isAdminEmail, ledgerTransitionAllowed, isPostedForReversal };

// تكامل Monday.com الخلفي الآمن: يعالج mondayTaskQueue من الخادم فقط، بعد ضبط
// MONDAY_API_TOKEN في Secret Manager. لا يوجد أي رمز API في واجهة العميل.
Object.assign(exports, require('./monday-sync'));
  
Object.assign(exports, require('./monday-webhook'));  

function membershipProblem(snap) {
  if (!snap || !snap.exists) return 'Not an authorized team member.';
  const expiresAt = (snap.data() || {}).expiresAt;
  if (expiresAt === null) return null;
  if (expiresAt === undefined || typeof expiresAt !== 'object' || typeof expiresAt.toMillis !== 'function') return 'Team access expiry is missing or not a valid timestamp.';
  const expiryMs = expiresAt.toMillis();
  if (!Number.isFinite(expiryMs)) return 'Team access expiry is invalid.';
  if (expiryMs <= Date.now()) return 'Team access has expired.';
  return null;
}

function safeId(v) { return typeof v === 'string' && v.length > 0 && v.length <= 200 && !v.includes('/') && v !== '.' && v !== '..'; }
async function lockCapGuardTx(tx, fundId, investorId) {
  if (!safeId(fundId) || !safeId(investorId)) throw new HttpsError('invalid-argument', 'fundId and investorId must be plain ids.');
  const ref = db.collection('capGuards').doc(`${fundId}__${investorId}`);
  await tx.get(ref);
  return ref;
}
function bumpCapGuardTx(tx, ref) { tx.set(ref, { v: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() }, { merge: true }); }
function requireContributionEmail(request) {
  const email = requireEmail(request);
  if (request.auth.token.email_verified !== true) {
    throw new HttpsError('permission-denied', 'E-mail address is not verified.');
  }
  return email;
}

async function authorizeContributionTx(tx, email, minRole) {
  if (isAdminEmail(email)) return;
  const problem = membershipProblem(await tx.get(db.collection('team_members').doc(email)));
  if (problem) throw new HttpsError('permission-denied', problem);
  const snapshot = await tx.get(db.collection('team_roles').doc(email));
  const role = snapshot.data()?.role;
  const ranks = { analyst: 1, senior_ic: 2, fund_manager: 3, admin: 4 };
  if (!Object.hasOwn(ranks, role) || ranks[role] < ranks[minRole]) {
    throw new HttpsError('permission-denied', `Requires ${minRole} role.`);
  }
}

// Project execution uses separate documents and never writes the financial ledger.
// pilot-registration:begin
const projectExecutionPilotProjectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
const projectExecutionPilotFirestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const projectExecutionPilot = require('./project-execution-pilot.cjs')({
  db, HttpsError, requireEmail: requireContributionEmail, membershipProblem,
  projectId: projectExecutionPilotProjectId,
  emulatorHost: projectExecutionPilotFirestoreHost,
});
// The same condition as the runtime guard: outside Staging and a local emulator the function is not exported at all.
const projectExecutionPilotRegistration = require('./project-execution-pilot.cjs').registrationFor(
  projectExecutionPilotProjectId, projectExecutionPilotFirestoreHost);
if (projectExecutionPilotRegistration) exports.projectExecutionPilot = onCall(projectExecutionPilotRegistration, projectExecutionPilot);
// pilot-registration:end

const contributionApprovals = require('./contribution-approvals')({
  db, FieldValue, onCall, HttpsError, requireEmail: requireContributionEmail,
  membershipProblem, safeId, lockCapGuardTx, bumpCapGuardTx,
  authorizeInTx: authorizeContributionTx,
});
Object.assign(exports, contributionApprovals.callables);

async function postApprovedInKindContribution(request) {
  const email = requireContributionEmail(request);
  if (request.data?.approvalRef == null) {
    throw new HttpsError('failed-precondition', 'MANUAL_REVIEW: a documented contribution approval is required.');
  }
  return contributionApprovals.postInKindTranche(request, email);
}

// Stage the new endpoint first. At cutover the old name enforces the same approval gate.
exports.postInKindContributionV2 = onCall(postApprovedInKindContribution);
exports.postInKindContribution = onCall(postApprovedInKindContribution);

// Versioned endpoints let the new Hosting release use the updated callable contracts.
exports.approveOpportunityV2 = exports.approveOpportunity;
exports.linkAssetToFundV2 = exports.linkAssetToFund;

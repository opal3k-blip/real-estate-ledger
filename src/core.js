/* =========================================================================
   مستكشف الفرص العقارية — Real Estate Opportunity Explorer
   Single-file interactive intake + underwriting engine + database.
   ========================================================================= */

import { createFinancialEngine } from './domain/financial/financial-engine.js';
import { CITIES, TIERS, USE_TYPES, SITE_FACTORS, DEV_REFI_STRATEGY_KEY, CRITERIA_DEFAULTS, isResidentialUseType, blankOpportunity as baseBlankOpportunity } from './domain/financial/financial-context.js';
function blankOpportunity(){ return baseBlankOpportunity(); }

let DB = null;
let claudeReady = false;
let currentUser = null;      // كائن المستخدم المسجّل دخوله عبر Firebase Auth (null = لا أحد مسجّل)
let authReady = false;       // هل انتهينا من التحقق الأولي من حالة تسجيل الدخول؟
// Phase 2R-4D4-C (الجولة الرابعة من المراجعة): يزداد عند كل حدود جلسة مصادقة حقيقية فقط -- تسجيل
// دخول، تسجيل خروج، أو تبديل مباشر من uid إلى uid آخر (انظر onAuthStateChanged أدناه) -- لا عند
// استدعاء onAuthStateChanged لنفس uid (مثل تجديد الرمز). طلب خادم معلَّق (if-toggle-asset) يلتقط
// هذه القيمة لحظة بدئه؛ إن تغيّرت بحلول لحظة استقراره، فنتيجته تخص جلسة لم تعد سارية ويجب تجاهلها
// كلياً (بلا كتابة على STORE، بلا alert، بلا render) بدل كتابة بيانات جلسة سابقة فوق الجلسة الحالية.
let authSessionSeq = 0;
let unsubscribeOpportunities = null;
let unsubscribePresence = null;
let authError = '';
let authBusy = false;
let accessDenied = false;    // مسجّل دخول لكن بريده مش في قائمة المصرَّح لهم
let onlineUsers = [];        // [{email, lastSeen}] — من متصل الآن (آخر 90 ثانية)
let allowlistEmails = [];    // نسخة محلية من قائمة المصرَّح لهم (للوحة إدارة الفريق)
let teamPanelOpen = false;
let teamPanelBusy = false;
let teamPanelError = '';
let presenceHeartbeatTimer = null;
let recentActivity = [];     // [{id, oppId, name, by, at, seen}] — سجل "فرصة جديدة أضافها زميل" (لحظي، من onSnapshot)
let recentActivityOpen = false;
let oppSnapshotInitialized = false; // نتجاهل أول لقطة (كل الفرص الموجودة أصلاً) ونبلّغ فقط عمّا يُضاف بعدها
let notifPermission = (typeof Notification!=='undefined'? Notification.permission : 'unsupported'); // إذن تنبيهات المتصفح
let branding = { companyName:'', logoDataUrl:'' }; // العلامة التجارية لتقارير الطباعة/PDF — مشتركة لكل الفريق
let brandingPanelOpen = false;
let brandingBusy = false;
let brandingError = '';
let brandingLogoDraft = null; // dataURL لشعار محدَّد للتو ولسه ما اتحفظش (null = لا تغيير، '' = إزالة)
let brandingNameDraft = null; // نص اسم الشركة اللي لسه مكتوب ولسه ما اتحفظش (يحافظ عليه لو اختيار ملف الشعار سبَّب إعادة رسم اللوحة)
let unsubscribeBranding = null;

/* =========================================================================
   نقاط توسّع معمارية (Extension Points) — بداية الانتقال إلى بنية متعددة
   الملفات (Opal Real Estate Intelligence Platform). core.js يبقى المحرك
   الأساسي كما هو (محرك الفرص/التمويل/المستثمرين والصناديق) بدون أي تعديل
   على منطقه الداخلي، وكل نظام جديد (Pipeline، Investment Score، Risk Engine،
   Due Diligence، IC Workflow، Data Quality، Audit Trail...) يُبنى في ملف
   مستقل تحت src/features/ ويُسجَّل نفسه هنا عبر دوال التسجيل التالية بدل أن
   يُضاف كوده مباشرة داخل core.js. core.js يستدعي فقط نقاط الالتصاق التالية:
     registerTopbarButton(fn)   — زر إضافي في الشريط العلوي.
     registerBodyView(fn)       — قسم كامل بديل/إضافي في جسم الصفحة الرئيسي
                                   (كل دالة تقرر داخلياً هل تعرض شيئاً أم لا).
     registerDetailSection(fn)  — قسم إضافي داخل مذكرة تفاصيل الفرصة (fn(d,c)).
     registerActionHandler(fn) — معالج إجراء إضافي لنقر data-action؛ يُستدعى
                                  فقط لو لم يتعرّف عليه أي معالج مدمج أعلاه
                                  (fn(action, el, e) => true لو تعامل معه).
     registerAssetLinkGuard(fn) — بوابة خارجية (المرحلة الخامسة، محرك ربط رأس
                                  المال) تُستشار *قبل* ربط فرصة كأصل لصندوق
                                  (if-toggle-asset، اتجاه الربط فقط — الفك غير
                                  مقيَّد أبداً)؛ fn(fund, oppId) تُرجع إما
                                  null/undefined (لا اعتراض) أو {blocked:true,
                                  reason} لمنع الربط مع رسالة توضيحية. لا تُنفَّذ
                                  أي منطق حجب هنا في core.js نفسه — فقط الاستدعاء.
   ========================================================================= */
const _topbarButtonHooks = [];
const _bodyViewHooks = [];
const _detailSectionHooks = [];
const _actionHandlerHooks = [];
const _assetLinkGuardHooks = [];
function registerTopbarButton(fn){ _topbarButtonHooks.push(fn); }
function registerBodyView(fn){ _bodyViewHooks.push(fn); }
function registerDetailSection(fn){ _detailSectionHooks.push(fn); }
/* Phase 3A-2 — metric guard. A feature may register fn(d,c) that returns null (no objection)
   or {blocked:true, status, count}. When a guard blocks, headline profitability metrics
   (Equity/Project IRR, MOIC) and the verdict are replaced by a "not approved" badge on screen.
   No guard registered = zero behaviour change. A guard that throws FAILS CLOSED (blocks):
   a number that could not be validated is not shown as if it were validated. */
const _metricGuardHooks = [];
function registerMetricGuard(fn){ _metricGuardHooks.push(fn); }
function metricGuard(d,c){
  for(const fn of _metricGuardHooks){
    try{ const r = fn(d,c); if(r && r.blocked) return r; }
    catch(e){ console.error('metric guard error:', e); return { blocked:true, status:'GUARD_ERROR' }; }
  }
  return null;
}
function blockedBadge(g){
  const why = g.status==='INCOMPLETE' ? T('مدخلات ناقصة','Incomplete inputs')
    : g.status==='GUARD_ERROR' ? T('تعذّر التحقق من المدخلات','Input validation failed')
    : T('مدخلات غير صالحة','Invalid inputs');
  return `<span class="metric-blocked" style="color:var(--bad);" title="${esc(why)}">⛔ ${T('غير معتمد','Not approved')}</span>`;
}
/* Phase 3A-2c — يُستعمل في كل عرض/مجموع عابر للفرص: نفس قرار الحجب لفرصة واحدة. خطأ التقييم = حجب (fail-closed). */
function oppMetricGuard(rec,c){
  try{ const d = withDefaults(rec.data); return metricGuard(d, c||compute(d)); }
  catch(e){ console.error('opportunity guard evaluation error:', e); return { blocked:true, status:'GUARD_ERROR' }; }
}
function blockedVerdictLabel(g){
  return '⛔ ' + (g.status==='INCOMPLETE'
    ? T('مدخلات ناقصة — النتائج غير معتمدة حتى استكمالها','Incomplete inputs — results are not approved until completed')
    : g.status==='GUARD_ERROR'
      ? T('تعذّر التحقق من المدخلات — النتائج غير معتمدة','Input validation failed — results are not approved')
      : T('مدخلات غير صالحة — النتائج غير معتمدة حتى تصحيحها','Invalid inputs — results are not approved until corrected'));
}
/* Phase 3A-2b — memo-top sections: fn(d,c,rec) returning HTML shown directly under the verdict
   banner of the opportunity memo (used by the alert center). No hook = empty string. */
const _memoTopHooks = [];
function registerMemoTopSection(fn){ _memoTopHooks.push(fn); }
function renderMemoTopExtensions(d,c,rec,context){ return _memoTopHooks.map(fn=>{ try{ return fn(d,c,rec,context)||''; }catch(e){ console.error('memo top extension error:', e); return ''; } }).join(''); }
function registerActionHandler(fn){ _actionHandlerHooks.push(fn); }
function registerAssetLinkGuard(fn){ _assetLinkGuardHooks.push(fn); }
function renderTopbarExtensions(){ return _topbarButtonHooks.map(fn=>{ try{ return fn()||''; }catch(e){ console.error('topbar extension error:', e); return ''; } }).join(''); }
function renderBodyExtensions(){ return _bodyViewHooks.map(fn=>{ try{ return fn()||''; }catch(e){ console.error('body view extension error:', e); return ''; } }).join(''); }
function renderDetailExtensions(d,c){ return _detailSectionHooks.map(fn=>{ try{ return fn(d,c)||''; }catch(e){ console.error('detail section extension error:', e); return ''; } }).join(''); }
async function checkAssetLinkGuards(fund, oppId){
  for(const fn of _assetLinkGuardHooks){
    try{ const r = await fn(fund, oppId); if(r && r.blocked) return r; }catch(e){ console.error('asset-link guard error:', e); }
  }
  return { blocked:false };
}
async function runExternalActionHandlers(action, el, e){
  for(const fn of _actionHandlerHooks){
    try{ if(await fn(action, el, e)) return true; }catch(err){ console.error('action extension error:', err); }
  }
  return false;
}
/* R1-B2 / B2-1 — ثلاثة نقاط التصاق إضافية، بلا أي منطق مالي: (١) قسم داخل تفاصيل الصندوق، (٢) تفكيك عند
   إنهاء الجلسة (خروج/تبديل مستخدم مباشر)، (٣) نهاية كل رسم لمعرفة هل بقي القسم ظاهراً (مغادرة العرض/إغلاق
   الصندوق لا تمرّ بخطاف التفكيك). فشل أي خطاف يُسجَّل ولا يكسر الصفحة. */
const _fundDetailSectionHooks = [];
const _sessionTeardownHooks = [];
const _renderEndHooks = [];
function registerFundDetailSection(fn){ _fundDetailSectionHooks.push(fn); }
function registerSessionTeardown(fn){ _sessionTeardownHooks.push(fn); }
function registerRenderEnd(fn){ _renderEndHooks.push(fn); }
/* R1-B2 / B2-2b-b0 (مُطبَّقة في النسخة المعزولة؛ لم تُنقل ولم تُدمج) — بوابة رسم: تُؤجِّل render() *المتكرر لنفس العرض* فقط ما دامت دالة بوابة مسجَّلة تعيد true (مثلاً: تركيب IME مفتوح داخل حقل؛
   استبدال العقدة يُفسد التركيب). لا سقف زمني يكسر التركيب (الرسم الإجباري يفسده): الحجز ينتهي بحالة العقدة لا بالزمن، أي حين يفقد حقل التركيب التركيز أو يغادر الصفحة أو تنتهي الجلسة أو العرض أو الصلاحية. التفريغ مضمون بمؤقّت إعادة محاولة (250ms)، لا بانتظار render() تالٍ.
   لا تؤخّر أبداً: (١) الجلسة غير السليمة (خروج/تبديل/منع وصول) — تُفحص قبل أي بوابة؛ (٢) تغيّر العرض/الجلسة عمّا هو معروض فعلاً (توقيع _renderSig)؛
   (٣) أي لحظة تعيد فيها دالة البوابة false (فقدان الصلاحية وإغلاق القسم تعيدهما دالة اللوحة). */
const _renderGates = [];
const _RENDER_GATE_RETRY_MS = 250;
let _renderDeferred = false;
let _renderGateTimer = null;
let _renderShownSig = null;                         // توقيع العرض الذي رُسم آخر مرة
function _renderSig(){ return [DB?1:0, authReady?1:0, currentUser&&currentUser.uid||'', accessDenied?1:0, mainView||'', openDetailId||'', fundsViewOpen?1:0, openFundId||''].join('|'); }
function registerRenderGate(fn){ _renderGates.push(fn); }
function renderGateHolds(){
  if(DB && (!authReady || !currentUser || accessDenied)) return false;          // الجلسة/الصلاحية تغلب دائماً
  if(_renderShownSig !== _renderSig()) return false;                             // عرض آخر/مستخدم آخر: لا تأجيل
  for(const fn of _renderGates){ try{ if(fn()===true) return true; }catch(err){ console.error('render gate error:', err); } }
  return false;
}
function _renderGateRetry(){ _renderGateTimer = null; if(_renderDeferred) render(); }
function flushDeferredRender(){ if(_renderDeferred) render(); }
function renderFundDetailSections(fundId){
  let out = '';
  for(const fn of _fundDetailSectionHooks){
    try{ const h = fn(fundId); if(typeof h==='string') out += h; }
    catch(err){ console.error('fund detail section error:', err); out += `<div class="panel" style="margin-top:14px;"><p class="note" style="margin:0;">⚠️ ${T('تعذّر عرض هذا القسم.','This section could not be displayed.')}</p></div>`; }
  }
  return out;
}
function runSessionTeardownHooks(){
  for(const fn of _sessionTeardownHooks){ try{ fn(); }catch(err){ console.error('session teardown hook error:', err); } }
}
function runRenderEndHooks(){
  for(const fn of _renderEndHooks){ try{ fn(); }catch(err){ console.error('render-end hook error:', err); } }
}
/* هل وصلت مجموعة (مثل team_roles) لقطة مؤكدة من الخادم منذ بدء الجلسة الحالية؟ (قراءة فقط) */
function isIfCollectionServerConfirmed(name){ return ifCollSyncedOnce.has(name); }
/* registerMainView(key, fn) — عرض رئيسي كامل بديل (بنفس مبدأ "المستثمرون والصناديق" القائم
   أصلاً في core.js)، لأنظمة تحتاج شاشة كاملة خاصة بها بدل قسم إضافي صغير (مثال: لوحة خط
   الأنابيب الاستثماري، لوحة المحفظة، لوحة لجنة الاستثمار). mainView (حالة عامة، تُضبط عبر
   setCoreState) تحدد أي عرض مسجَّل هو الظاهر حالياً؛ null = اللوحة الافتراضية كالمعتاد. */
const _mainViews = {};
let mainView = null;
function registerMainView(key, fn){ _mainViews[key] = fn; }
function renderActiveMainView(){ return (mainView && _mainViews[mainView]) ? (_mainViews[mainView]()||'') : null; }

// بريد الحساب الذي يُعامَل دائماً كمسؤول (يقدر يدير قائمة الفريق المصرَّح لهم، ومصرَّح له بالدخول
// دائماً حتى لو قائمة الفريق فاضية أو لسه ما اتعملتلهاش). غيّره هنا لو حبيت تستخدم بريد تاني.
// أكثر من بريد أدمن مسموح — كلاهما بصلاحية كاملة دائمة (حساب Firebase وحساب GitHub منفصلين لنفس المالكة).
// لازم يطابق تماماً قائمة isAdminEmail() في firestore.rules.
const ADMIN_EMAILS = ['opal3k@gmail.com', 'ggocss@gmail.com'];
const ADMIN_EMAIL = ADMIN_EMAILS[0]; // للتوافق مع النصوص القديمة التي تعرض بريد أدمن واحد فقط
function isAdmin(user){ return !!user && !!user.email && ADMIN_EMAILS.includes(user.email.toLowerCase()); }
// أعضاء الفريق (غير الأدمن) يقدروا يعدّلوا/يحذفوا بس الفرص اللي هم نفسهم أضافوها — الأدمن يقدر على كل شيء،
// وأي فرصة قديمة بدون بيانات "أضافها" (من قبل تفعيل هذا القيد) تبقى قابلة للتعديل من الجميع.
function canEditOpp(rec){
  if(!DB) return true;
  if(isAdmin(currentUser)) return true;
  const owner = rec && rec.data && rec.data.meta && rec.data.meta.createdBy;
  if(!owner) return true;
  return !!currentUser && !!currentUser.email && owner.toLowerCase()===currentUser.email.toLowerCase();
}

// رابط الزوار للتجربة: أضف ?demo=1 لرابط الموقع (مثال: .../index.html?demo=1). في هذا الوضع
// يتجاهل التطبيق Firebase كليةً ويعمل محلياً في متصفح الزائر فقط (localStorage معزول تماماً عن
// قاعدة بياناتكم الحقيقية على السحابة) — أي إضافة/تعديل/حذف يفعله الزائر لا يصل لبياناتكم أبداً ولا يُكلّف أي شيء.
const DEMO_MODE = (()=>{ try{ return new URLSearchParams(location.search).get('demo')==='1'; }catch(e){ return false; } })();

// رابط "بوابة الفريق" (?team=1) — شاشة دخول بعنوان/شكل مختلف شكلياً عن رابطك الرئيسي كأدمن، لتوزيعه على
// فريق العمل بشكل منفصل وواضح. **النظام الفعلي واحد**: نفس تسجيل الدخول الحقيقي (Firebase Auth)، ونفس
// قواعد الصلاحيات — بريدك = أدمن كامل الصلاحيات من أي رابط، أي بريد آخر مضاف في "إدارة الفريق" = عضو
// فريق محدود من أي رابط أيضاً. الفرق هنا شكلي/تنظيمي فقط لتسهيل توزيع الروابط، مش صلاحية إضافية.
const TEAM_ENTRY = (()=>{ try{ return new URLSearchParams(location.search).get('team')==='1'; }catch(e){ return false; } })();

// ---- تبديل اللغة (عربي/إنجليزي) ----
// نسخة إنجليزية كاملة من واجهة الأداة مع تبديل فعلي لاتجاه الصفحة ومحاذاة العناصر إلى LTR عند الإنجليزية.
// شعار شركة أوبال — مضمّن كـ base64 حتى يعمل الملف بذاته دون اعتماد على مسار ملف خارجي.
const OPAL_LOGO_MARK = 'data:image/png;base64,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'; // الأيقونة فقط (بدون الاسم) — لأيقونة العلامة المدمجة
const OPAL_LOGO_FULL = 'data:image/png;base64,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'; // الأيقونة + اسم OPAL — للتذييل وشاشة الدخول

let LANG = (()=>{ try{ return localStorage.getItem('reop_lang')==='en' ? 'en' : 'ar'; }catch(e){ return 'ar'; } })();
function applyLangDirection(){
  try{
    const dir = LANG==='en' ? 'ltr' : 'rtl';
    document.documentElement.lang = LANG;
    document.documentElement.dir = dir;
    document.documentElement.setAttribute('data-lang', LANG);
    if(document.body && document.body.classList){
      document.body.classList.toggle('lang-en', LANG==='en');
      document.body.classList.toggle('lang-ar', LANG!=='en');
    }
  }catch(e){}
}
applyLangDirection();
function T(ar, en){ return LANG==='en' ? (en!=null? en : ar) : ar; }
function updateDocMeta(){
  try{
    document.title = LANG==='en' ? 'Opal Real Estate Opportunity Explorer' : 'مستكشف الفرص العقارية — أوبال';
    const metaDesc = document.querySelector('meta[name="description"]');
    if(metaDesc) metaDesc.setAttribute('content', LANG==='en'
      ? 'Opal Real Estate Opportunity Explorer — a real-estate investment underwriting and feasibility tool by Opal'
      : 'مستكشف الفرص العقارية — أداة تقييم وتحليل جدوى الفرص الاستثمارية العقارية من شركة أوبال القابضة (Opal Holding)');
  }catch(e){}
}
function setLang(l){
  LANG = (l==='en')? 'en' : 'ar';
  try{ localStorage.setItem('reop_lang', LANG); }catch(e){}
  applyLangDirection();
  updateDocMeta();
  render();
}
function toggleLang(){ setLang(LANG==='en'?'ar':'en'); }
updateDocMeta();

function authErrorMessage(err){
  const map = {
    'auth/invalid-email': T('صيغة البريد الإلكتروني غير صحيحة.','Invalid email format.'),
    'auth/user-not-found': T('لا يوجد حساب بهذا البريد الإلكتروني.','No account found with this email.'),
    'auth/wrong-password': T('كلمة المرور غير صحيحة.','Incorrect password.'),
    'auth/invalid-credential': T('البريد الإلكتروني أو كلمة المرور غير صحيحة.','Incorrect email or password.'),
    'auth/email-already-in-use': T('هذا البريد الإلكتروني مسجّل بالفعل.','This email is already registered.'),
    'auth/weak-password': T('كلمة المرور ضعيفة — يجب ألا تقل عن 6 أحرف.','Weak password — must be at least 6 characters.'),
    'auth/popup-closed-by-user': T('تم إغلاق نافذة تسجيل الدخول قبل إكمال العملية.','The sign-in window was closed before completing.'),
    'auth/unauthorized-domain': T('رابط هذا الموقع غير مُصرَّح له بتسجيل الدخول — أضفه في Firebase Console ← Authentication ← Settings ← Authorized domains.','This site is not authorized to sign in — add it in Firebase Console ← Authentication ← Settings ← Authorized domains.'),
    'auth/operation-not-allowed': T('طريقة تسجيل الدخول هذه غير مُفعّلة بعد في مشروع Firebase — فعّلها من Authentication ← Sign-in method.','This sign-in method is not enabled yet in the Firebase project — enable it under Authentication ← Sign-in method.'),
    'auth/network-request-failed': T('تعذّر الاتصال بالخادم — تحقق من اتصال الإنترنت.','Could not connect to the server — check your internet connection.'),
    'auth/too-many-requests': T('محاولات كثيرة جداً — حاول مرة أخرى بعد قليل.','Too many attempts — please try again shortly.'),
    'auth/user-disabled': T('هذا الحساب مُعطَّل.','This account is disabled.'),
  };
  return map[err && err.code] || (T('تعذّر تسجيل الدخول: ','Sign-in failed: ')+(err && err.message ? err.message : err));
}

function subscribeOpportunities(){
  if(unsubscribeOpportunities) return; // متصلة بالفعل
  oppSnapshotInitialized = false; // أول لقطة قادمة = الحالة الحالية (baseline)، مش "جديد"
  // مزامنة لحظية: أي تعديل يُحفظ في Firestore (من جهازك أو من زميل آخر) يظهر فوراً هنا بدون إعادة تحميل الصفحة.
  unsubscribeOpportunities = DB.collection('opportunities').onSnapshot(snap => {
    accessDenied = false;
    opportunities = snap.docs.map(d => ({ id: d.id, data: d.data() }));
    if(oppSnapshotInitialized){
      snap.docChanges().forEach(ch=>{
        if(ch.type!=='added') return;
        const data = ch.doc.data();
        const addedBy = data && data.meta && data.meta.createdBy;
        // نبلّغ فقط عن فرص أضافها زميل آخر (مش أنا) — حتى ما تتكرر إشعارات على إضافاتي أنا نفسي.
        if(addedBy && currentUser && currentUser.email && addedBy.toLowerCase()!==currentUser.email.toLowerCase()){
          pushRecentActivity({ oppId: ch.doc.id, name: (data.meta&&data.meta.name)||'فرصة بدون اسم', by: addedBy, at: Date.now() });
        }
      });
    } else {
      oppSnapshotInitialized = true;
    }
    render();
  }, err => {
    console.error('Firestore sync error:', err);
    if(err && err.code==='permission-denied'){
      accessDenied = true;
      if(unsubscribeOpportunities){ unsubscribeOpportunities(); unsubscribeOpportunities=null; }
      render();
    }
  });
}

/* ---------------- نشاط حديث / تنبيهات "فرصة جديدة أضافها زميل" ---------------- */
function pushRecentActivity(entry){
  recentActivity.unshift({ id: entry.oppId+'-'+entry.at, oppId: entry.oppId, name: entry.name, by: entry.by, at: entry.at, seen:false });
  if(recentActivity.length>30) recentActivity.length = 30;
  notifyBrowser(entry);
  render();
}
function unreadActivityCount(){ return recentActivity.filter(a=>!a.seen).length; }
function notifyBrowser(entry){
  try{
    if(typeof Notification==='undefined' || Notification.permission!=='granted') return;
    const n = new Notification('🏢 فرصة استثمارية جديدة', {
      body: `${entry.name} — أضافها ${entry.by}`,
      tag: 'reop-'+entry.oppId,
    });
    n.onclick = ()=>{ try{ window.focus(); }catch(e){} openDetailId = entry.oppId; recentActivityOpen=false; markActivitySeen(entry.oppId+'-'+entry.at); render(); };
  }catch(e){ console.error('Browser notification error:', e); }
}
function markActivitySeen(id){ const a = recentActivity.find(x=>x.id===id); if(a) a.seen = true; }
function markAllActivitySeen(){ recentActivity.forEach(a=> a.seen=true); }
function timeAgo(ts){
  const s = Math.max(0, Math.floor((Date.now()-ts)/1000));
  if(s<60) return 'الآن';
  const m = Math.floor(s/60); if(m<60) return `منذ ${m} د`;
  const h = Math.floor(m/60); if(h<24) return `منذ ${h} س`;
  const d = Math.floor(h/24); return `منذ ${d} يوم`;
}

/* ---------------- "من متصل الآن" — تحديث نبضة حضور كل ٢٥ ثانية + متابعة حضور الجميع ---------------- */
function startPresence(){
  if(!DB || !currentUser) return;
  const ref = DB.collection('presence').doc(currentUser.uid);
  const beat = () => ref.set({ email: currentUser.email, lastSeen: firebase.firestore.FieldValue.serverTimestamp() }, { merge:true }).catch(()=>{});
  beat();
  if(presenceHeartbeatTimer) clearInterval(presenceHeartbeatTimer);
  presenceHeartbeatTimer = setInterval(beat, 25000);
  if(!unsubscribePresence){
    unsubscribePresence = DB.collection('presence').onSnapshot(snap => {
      const now = Date.now();
      onlineUsers = snap.docs.map(d=>d.data())
        .filter(u => u.lastSeen && (now - u.lastSeen.toMillis()) < 90000)
        .sort((a,b)=> (a.email||'').localeCompare(b.email||''));
      render();
    }, err => { console.error('Presence sync error:', err); });
  }
}
function stopPresence(){
  if(presenceHeartbeatTimer){ clearInterval(presenceHeartbeatTimer); presenceHeartbeatTimer=null; }
  if(unsubscribePresence){ unsubscribePresence(); unsubscribePresence=null; }
  onlineUsers = [];
}

/* ---------------- لوحة إدارة الفريق (المسؤول فقط) — وصول مؤقت بمدة اختيارية ---------------- */
let unsubscribeAllowlist = null;
const TEAM_DURATIONS = { '7': 'أسبوع', '30': 'شهر', '90': '3 أشهر', 'permanent': 'دائم (بدون انتهاء)' };
function subscribeAllowlistIfAdmin(){
  if(!DB || !currentUser || !isAdmin(currentUser) || unsubscribeAllowlist) return;
  unsubscribeAllowlist = DB.collection('team_members').onSnapshot(snap=>{
    allowlistEmails = snap.docs.map(d=>{
      const v = d.data();
      return { email: d.id, expiresAt: v.expiresAt ? v.expiresAt.toDate() : null };
    }).sort((a,b)=>a.email.localeCompare(b.email));
    render();
  }, err=>{ console.error('Team members sync error:', err); });
}

/* ---------------- العلامة التجارية لتقارير الطباعة/PDF (شعار الشركة + الاسم) — مشتركة لكل الفريق ---------------- */
function subscribeBranding(){
  if(!DB || unsubscribeBranding) return;
  unsubscribeBranding = DB.collection('settings').doc('branding').onSnapshot(doc=>{
    const v = doc.exists? doc.data() : {};
    branding = { companyName: v.companyName||'', logoDataUrl: v.logoDataUrl||'' };
    render();
  }, err=>{ console.error('Branding sync error:', err); });
}
function loadLocalBranding(){
  try{ const raw = localStorageSafe('reop_branding'); if(raw) branding = JSON.parse(raw); }catch(e){}
}
function saveLocalBranding(){ try{ localStorage.setItem('reop_branding', JSON.stringify(branding)); }catch(e){} }
async function saveBranding(patch){
  branding = { ...branding, ...patch };
  if(!DB){ saveLocalBranding(); return; }
  await DB.collection('settings').doc('branding').set(branding, { merge:true });
}

/* تفكيك كل اشتراكات/بيانات المستخدم السابق عند الخروج أو التبديل المباشر بين مستخدمين. (نُقلت من داخل initDb
   كما هي حرفياً إلى المستوى الأعلى ليمكن اختبار توصيلها؛ أُضيف فقط النداء الأخير لخطافات إنهاء الجلسة.) */
function teardownUserSubscriptions(){
  if(unsubscribeOpportunities){ unsubscribeOpportunities(); unsubscribeOpportunities=null; }
  if(unsubscribeAllowlist){ unsubscribeAllowlist(); unsubscribeAllowlist=null; }
  if(unsubscribeBranding){ unsubscribeBranding(); unsubscribeBranding=null; }
  unsubscribeIfCollections();
  stopPresence();
  opportunities = [];
  allowlistEmails = [];
  branding = { companyName:'', logoDataUrl:'' };
  recentActivity = [];
  recentActivityOpen = false;
  fundsViewOpen = false; openFundId = null;
  runSessionTeardownHooks();
}

async function initDb(){
  try{
    if(DEMO_MODE){
      console.warn('وضع تجريبي (?demo=1) — Firebase مُتجاهَل عمداً، البيانات محلية في هذا المتصفح فقط.');
      authReady = true;
      loadLocalBranding();
    } else if(window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.apiKey && window.FIREBASE_CONFIG.apiKey !== 'REPLACE_ME'){
      firebase.initializeApp(window.FIREBASE_CONFIG);
      DB = firebase.firestore();
      firebase.auth().onAuthStateChanged(user => {
        // Phase 2R-4D4-C (third review round): a direct switch from one signed-in uid to a
        // different one (Firebase Auth can deliver this as a single non-null-to-non-null callback,
        // with no intervening null/sign-out callback in between) must be treated exactly like a
        // sign-out followed by a sign-in -- otherwise ifCollSyncedOnce and STORE would keep the
        // PREVIOUS user's "already synced" flags and cached collection data, and expectedVersion /
        // assetLink guards would silently trust stale state that was never actually confirmed for
        // the NEW user's session.
        const previousUid = currentUser ? currentUser.uid : null;
        const newUid = user ? user.uid : null;
        const isDirectUserSwitch = !!(previousUid && newUid && previousUid !== newUid);
        // Phase 2R-4D4-C (الجولة الرابعة): حدود جلسة حقيقية فقط (دخول/خروج/تبديل) تزيد العدّاد -- لا
        // نداء onAuthStateChanged لنفس uid (تجديد رمز مثلاً)، حتى لا يُلغي طلباً معلَّقاً شرعياً لنفس
        // المستخدم بلا داعٍ.
        if(previousUid !== newUid) authSessionSeq++;
        currentUser = user;
        authReady = true;
        accessDenied = false;
        if(isDirectUserSwitch) teardownUserSubscriptions();
        if(user){
          subscribeOpportunities();
          subscribeIfCollections();
          startPresence();
          subscribeAllowlistIfAdmin();
          subscribeBranding();
        } else {
          teardownUserSubscriptions();
        }
        render();
      });
    } else {
      console.warn('Firebase غير مُهيّأ — راجع firebase-config.js. سيتم استخدام تخزين محلي مؤقت (localStorage) في هذا المتصفح فقط.');
      authReady = true; // لا يوجد Firebase => لا حاجة لبوابة تسجيل دخول، الوضع المحلي مفتوح كالمعتاد
      loadLocalBranding();
    }
  }catch(e){ DB = null; authReady = true; console.error('Firebase init failed:', e); }
  claudeReady = true;
  await loadAll();
  render();
}

/* ---------------- utilities ---------------- */
function uid(prefix){ return prefix+'-'+Math.random().toString(36).slice(2,8).toUpperCase(); }
// تجزئة نصية بسيطة وحتمية (djb2) — تُستخدم فقط لبناء معرّفات طلب مستقرة تتضمّن نصاً حراً
// (سبب تصحيح فكّ الربط) دون تضخيم طول المعرّف أو إدخال رموز غير آمنة فيه؛ ليست تجزئة أمنية.
function hashStr(str){
  let h = 5381;
  const s = String(str||'');
  for(let i=0;i<s.length;i++){ h = ((h*33) ^ s.charCodeAt(i)) >>> 0; }
  return h.toString(36);
}
function getPath(obj,path){ return path.split('.').reduce((o,k)=> (o==null?undefined:o[k]), obj); }
function setPath(obj,path,val){
  const parts = path.split('.'); let o = obj;
  for(let i=0;i<parts.length-1;i++){ if(o[parts[i]]==null) o[parts[i]]={}; o = o[parts[i]]; }
  o[parts[parts.length-1]] = val;
}
function n(v,d){ v = parseFloat(v); return isFinite(v)? v : (d==null?0:d); }
function fmtSAR(v){
  if(v==null || !isFinite(v)) return '—';
  const sign = v<0? '-':''; v = Math.abs(v);
  const s = v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  if(LANG==='en') return sign+s+' '+T('ر.س','SAR');
  return '\u202B\u2066'+sign+s+'\u2069 '+T('ر.س','SAR')+'\u202C';
}
function fmtNum(v,dec){ if(v==null||!isFinite(v)) return '—'; return v.toLocaleString('en-US',{maximumFractionDigits:dec==null?0:dec, minimumFractionDigits:dec==null?0:dec}); }
function fmtPct(v,dec){ if(v==null||!isFinite(v)) return '—'; const n=(v*100).toFixed(dec==null?1:dec); return LANG==='en' ? n+'%' : '%'+n; }
function fmtUnit(numStr, unitAr, unitEn){ const unit = T(unitAr, unitEn); if(LANG==='en') return numStr+' '+unit; return '\u202B\u2066'+numStr+'\u2069 '+unit+'\u202C'; }
/* نسخ "نظيفة" من fmtSAR/fmtUnit بلا رموز تحكّم الاتجاه (Bidi) المخصّصة لعرض HTML في المتصفح —
   لاستخدامها حصراً عند كتابة نص داخل ملفات PowerPoint (PptxGenJS) حيث تُسبِّب هذه الرموز الخفية
   ظهور نص ملخبط أو مربعات فارغة بدل الاعتماد على اتجاه الفقرة نفسه (rtlMode) لعرض صحيح. */
function fmtSARplain(v){
  if(v==null || !isFinite(v)) return '—';
  const sign = v<0? '-':''; v = Math.abs(v);
  const s = v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  return sign+s+' '+T('ر.س','SAR');
}
function fmtUnitPlain(numStr, unitAr, unitEn){ return numStr+' '+T(unitAr, unitEn); }
const inKindUi = Object.create(null);   // commitmentId -> { status, loading, requested, error, amountStr, requestId, requestMinor, busy, msg, msgKind, syncN }
function ikUi(id){ return inKindUi[id] || (inKindUi[id] = { status:null, loading:false, requested:false, error:null, amountStr:'', requestId:null, requestMinor:null, busy:false, msg:null, msgKind:null, syncN:null }); }
function ikMinor(str){   // strict decimal parse (max 2 decimals) -> integer minor units, or null
  const t = String(str==null?'':str).trim().replace(/,/g,'');
  if(!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const parts = t.split('.'); return parseInt(parts[0],10)*100 + parseInt(((parts[1]||'')+'00').slice(0,2),10);
}
function ikFmt(m){ return (Number(m)/100).toLocaleString('en-US',{minimumFractionDigits:2, maximumFractionDigits:2}); }
function ikNewRequestId(){ try{ if(window.crypto && crypto.randomUUID) return 'PAY-'+crypto.randomUUID(); }catch(e){} return 'PAY-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10); }
function ikPaidCountInStore(id){ return STORE.capitalCalls.filter(cc=>cc.data.linkedCommitmentId===id && cc.data.status==='paid').length; }
function ikServerMsg(e){
  const m = (e && e.message) || '';
  if(/COMMITMENT_REMAINING_EXCEEDED/.test(m)) return T('مرفوض: المبلغ يتجاوز المتبقي من قيمة الالتزام. إن ارتفعت القيمة فحدّث الالتزام أولًا عبر مسار الاعتماد.','Refused: the amount exceeds the remaining commitment value. If the value rose, update the commitment through the approval path first.');
  if(/CAP_REMAINING_EXCEEDED/.test(m)) return T('مرفوض: المبلغ يتجاوز المتبقي من السقف المعتمد.','Refused: the amount exceeds the remaining approved cap.');
  if(/VALUE_MISMATCH/.test(m)) return T('مرفوض: قيمة الالتزام تختلف عن القيمة المعتمدة؛ استخدم مسار تعديل القيمة المعتمد.','Refused: the commitment value differs from the approved value; use the approved value-change path.');
  if(/ALREADY_EXISTS|already-exists|different payload/i.test(m)) return T('مرفوض: معرّف الطلب استُخدم سابقًا بمبلغ مختلف.','Refused: this request id was already used with a different amount.');
  return m || T('تعذّر تسجيل الدفعة عبر الخادم.','The server could not post the payment.');
}
async function refreshInKindStatus(id){
  const u = ikUi(id); if(u.loading) return; u.loading = true; u.requested = true;
  try{
    if(typeof firebase==='undefined' || !firebase.functions) throw new Error(T('خدمة الدوال غير متاحة.','Functions service is unavailable.'));
    const resp = await firebase.functions().httpsCallable('getInKindStatus')({ commitmentId:id });
    u.status = (resp && resp.data) || null; u.error = null; u.syncN = ikPaidCountInStore(id);
  }catch(e){
    u.error = (e && e.message) || 'status error';
    // A row for a commitment that was just saved can render from the local write before the server has it: retry a few times on not-found before showing the error (the refresh button remains).
    if(e && /not-found/.test(String(e.code||'')) && (u.nfRetry||0) < 4){ u.nfRetry = (u.nfRetry||0) + 1; u.loading = false; setTimeout(()=>{ u.error = null; refreshInKindStatus(id); }, 1500); return; }
  }
  u.loading = false; render();
}
function ikEnsureStatus(id){   // called while rendering a row; schedules at most one load, and one reload when the paid entries in the live data changed
  const u = ikUi(id); if(u.loading) return;
  if(!u.requested || (u.status && u.syncN!==null && u.syncN!==ikPaidCountInStore(id))){ u.requested = true; u.syncN = ikPaidCountInStore(id); setTimeout(()=>refreshInKindStatus(id),0); }
}
async function submitInKindPayment(id){
  const u = ikUi(id); if(u.busy) return;
  const minor = ikMinor(u.amountStr);
  if(minor===null || minor<=0){ u.msg = T('أدخل مبلغًا موجبًا بخانتين عشريتين كحد أقصى.','Enter a positive amount with at most 2 decimals.'); u.msgKind='bad'; render(); return; }
  const st = u.status; if(!st || !st.approvalId){ u.msg = T('لا يوجد اعتماد موثّق لهذا الالتزام.','No documented approval for this commitment.'); u.msgKind='bad'; render(); return; }
  if(u.requestId===null || u.requestMinor!==minor){ u.requestId = ikNewRequestId(); u.requestMinor = minor; }   // the SAME id is reused while the same amount is retried
  u.busy = true; u.msg = null; render();
  try{
    const resp = await firebase.functions().httpsCallable('postInKindContributionV2')({ commitmentId:id, approvalRef:st.approvalId, requestId:u.requestId, amount:minor/100 });
    const d = (resp && resp.data) || {};
    u.msg = d.replay ? T('هذا الطلب سُجّل سابقًا — أُعيد القيد نفسه ولم يُنشأ قيد إضافي.','This request was already recorded — the original entry was returned, no extra entry was created.')
                     : T('سُجّلت الدفعة.','Payment recorded.');
    u.msgKind = 'ok'; u.amountStr = ''; u.requestId = null; u.requestMinor = null;
  }catch(e){ u.msg = ikServerMsg(e); u.msgKind = 'bad'; }
  u.busy = false; u.requested = false; u.syncN = null; u.loading = false;
  await refreshInKindStatus(id);
}
function inKindCellHtml(c){
  const id = c.id, u = ikUi(id); ikEnsureStatus(id);
  const s = u.status; const m = u.msg ? `<div class="note" data-inkind-msg="${u.msgKind||''}" style="font-size:11px; margin-top:4px; color:${u.msgKind==='ok'?'var(--good,#15803d)':'var(--bad,#b91c1c)'};">${esc(u.msg)}</div>` : '';
  if(!s) return `<span class="note" style="font-size:11px;" data-inkind-state="${u.error?'error':'loading'}">${u.error? '⚠️ '+esc(u.error) : T('جارٍ تحميل حالة النقل…','Loading transfer status…')}</span>${m}`;
  const badge = { active:'✅ '+(s.canPay ? T('معتمد — الدفع متاح','Approved — payments open') : T('معتمد — الدفع غير متاح','Approved — payment unavailable')), draft:'📝 '+T('مسودة اعتماد','Approval draft'), value_approved:'⏳ '+T('بانتظار اعتماد النقل (FC وLG)','Awaiting transfer approvals (FC and LG)'),
    no_approval:'🛑 '+T('بلا اعتماد — مراجعة يدوية','No approval — manual review'), legacy_transferred:'✅ '+T('نُقل بالمسار القديم','Transferred (legacy flow)') }[s.state] || esc(s.state);
  const reason = {
    ASSET_NOT_LINKED: T('اربط الأصل المعتمد بالصندوق لإتاحة الدفع.','Link the approved asset to the fund before posting a payment.'),
    ASSET_NOT_FOUND: T('الأصل المعتمد لم يعد موجودًا.','The approved asset no longer exists.'),
    APPROVAL_SCOPE_MISMATCH: T('بيانات الموافقة لا تطابق بيانات الالتزام.','The approval does not match the commitment.')
  }[s.reasonCode] || s.reason;
  const money = `<div class="mono" data-inkind-numbers style="font-size:11px; margin-top:3px; line-height:1.7;">
      ${T('قيمة الالتزام','Commitment')}: <b data-k="commitment">${ikFmt(s.commitmentMinor)}</b> · ${T('المدفوع','Paid')}: <b data-k="paid">${ikFmt(s.paidCommitmentMinor)}</b><br>
      ${T('المتبقي من الالتزام','Remaining (commitment)')}: <b data-k="rem-commitment">${ikFmt(s.remainingCommitmentMinor)}</b>
      ${s.approvalId? ` · ${T('المتبقي من السقف المعتمد','Remaining (approved cap)')}: <b data-k="rem-cap">${ikFmt(s.remainingCapMinor)}</b> ${T('من','of')} ${ikFmt(s.capMinor)}` : ''}<br>
      ${s.canPay? `${T('أقصى دفعة تالية','Max next payment')}: <b data-k="max-next">${ikFmt(s.maxNextPaymentMinor)}</b>` : ''}</div>`;
  const pay = s.canPay ? `<div style="margin-top:5px; display:flex; gap:6px; align-items:center;">
      <input type="text" inputmode="decimal" dir="ltr" class="mono" style="width:120px;" placeholder="0.00" data-inkind-amount="${esc(id)}" value="${esc(u.amountStr)}" ${u.busy?'disabled':''}>
      <button class="btn btn-sm btn-primary" data-action="ik-pay" data-id="${esc(id)}" ${u.busy?'disabled':''}>${u.busy? T('جارٍ التسجيل…','Posting…') : T('تسجيل دفعة عينية','Post in-kind payment')}</button></div>`
    : (reason? `<div class="note" data-inkind-reason style="font-size:11px; margin-top:3px;">${esc(reason)}</div>` : '');
  const list = (s.payments&&s.payments.length)? `<div class="note" data-inkind-payments="${s.payments.length}" style="font-size:11px; margin-top:3px;">${s.payments.map(p=>`#${p.callNumber||'?'} ${ikFmt(p.amountMinor)}${p.reversed ? ' ('+T('معكوسة','Reversed')+')' : ''}`).join(' · ')}</div>` : '';
  return `<span class="note" style="font-size:11px;" data-inkind-state="${esc(s.state)}">${badge}</span> <button class="btn btn-sm btn-ghost" data-action="ik-refresh" data-id="${esc(id)}" title="${T('تحديث الحالة','Refresh status')}">🔄</button>${money}${pay}${list}${m}`;
}

function esc(s){ return (s==null?'':String(s)).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function todayStr(){ return new Date().toISOString().slice(0,10); }
/* التقويم الهجري — يعتمد على دعم المتصفح المدمج (Intl) بدون أي مكتبة خارجية؛ يعود بسلسلة فاضية بأمان لو غير مدعوم */
function fmtHijri(dateStr){
  try{
    const dt = new Date((dateStr||'')+'T00:00:00');
    if(isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', { year:'numeric', month:'2-digit', day:'2-digit' }).format(dt);
  }catch(e){ return ''; }
}
function fmtDateBilingual(dateStr){
  if(!dateStr) return '';
  let h = fmtHijri(dateStr);
  /* بعض بيئات ICU (مثل Node/Chrome الحديثة) تُلحق "هـ" تلقائياً ضمن تنسيق التقويم الهجري نفسه؛
     نزيل أي "هـ" موجودة مسبقاً في نهاية القيمة قبل إضافة اللاحقة الموحّدة أدناه، لمنع تكرارها (هـ هـ). */
  if(h) h = h.replace(/[\s\u200f]*ه[ـ.]?\s*$/,'').trim();
  return h? `${dateStr} ${T('م','CE')} — ${h} ${T('هـ','AH')}` : dateStr;
}
function reportDateMeta(d){
  const meta = (d && d.meta) || {};
  const rawAsOf = meta.updatedAt || meta.createdAt || todayStr();
  const asOfDate = String(rawAsOf || todayStr()).slice(0,10) || todayStr();
  const generatedDate = todayStr();
  return {
    asOfDate,
    asOfText: fmtDateBilingual(asOfDate),
    generatedDate,
    generatedText: fmtDateBilingual(generatedDate),
  };
}

/* ---------------- reference tables ---------------- */
// الاستخدامات السكنية (بيع وإيجار) مُعفاة من ضريبة القيمة المضافة في النظام السعودي (البيع السكني الأول
// خاضع لضريبة التصرفات العقارية 5% بدلاً منها)؛ بقية الاستخدامات (تجاري/مكاتب/فندقي/لوجستي...) خاضعة
// للنسبة الأساسية 15% — تحقق من آخر تحديث للنظام عند الاستخدام الفعلي.
// هياكل التمويل المتوافقة مع الشريعة — وصفية/عرضية بحتة (انظر التعليق على financing.shariahStructure
// في blankOpportunity): تُبدِّل فقط مسمّى "الفائدة" و"الدين البنكي" في العرض، دون أي تغيير حسابي.
const SHARIAH_STRUCTURES = {
  'تقليدي (فائدة تقليدية)':        { costTerm:'الفائدة', costTermEn:'Interest', debtTerm:'الدين البنكي', debtTermEn:'Bank Debt' },
  'مرابحة عقارية (Murabaha)':      { costTerm:'هامش الربح (مرابحة)', costTermEn:'Profit Margin (Murabaha)', debtTerm:'تمويل مرابحة', debtTermEn:'Murabaha Financing' },
  'إجارة منتهية بالتمليك (Ijara Muntahia Bittamleek)': { costTerm:'دفعة الإجارة (جزء التمويل)', costTermEn:'Ijara Payment (financing portion)', debtTerm:'تمويل إجارة منتهية بالتمليك', debtTermEn:'Ijara Muntahia Bittamleek Financing' },
  'مشاركة متناقصة (Musharaka Mutanaqisah)': { costTerm:'عائد حصة المموّل', costTermEn:'Financier Share Return', debtTerm:'تمويل مشاركة متناقصة', debtTermEn:'Musharaka Mutanaqisah Financing' },
};
function shariahLabels(o){
  return SHARIAH_STRUCTURES[o.financing.shariahStructure] || SHARIAH_STRUCTURES['تقليدي (فائدة تقليدية)'];
}
const ASSET_CLASSES = {
  "عام":            { t:'عام (دخل قياسي)', en:'Standard income' },
  "gas_station":     { t:'محطة وقود (NNN)', en:'Gas station — NNN' },
  "qsr_pharmacy":    { t:'مطعم / صيدلية (NNN)', en:'QSR / Pharmacy — NNN' },
  "hospitality":     { t:'فندقي', en:'Hospitality' },
  "logistics":       { t:'لوجستي / مستودعات', en:'Logistics / Warehouse' },
  "data_center":     { t:'مركز بيانات', en:'Data center' },
};
const CREDIT_TIERS = {
  "استثماري (Investment Grade)": '6.0%–7.0%',
  "وطني (National)":            '7.0%–8.5%',
  "إقليمي/مستقل (Regional/Independent)": '8.5%–10.0%+',
};
const EXIT_STRATEGIES = { "بيع كامل (Build-to-Sell)":1.00, "تأجير وإبقاء (Build-to-Rent)":0.00, "مختلط (Mixed Sell+Rent)":0.50, "إعادة تمويل (Hold/Refinance)":0.00 };
// مفتاح استراتيجية "إعادة التمويل" لفرص التطوير — يُستخدَم في compute() ليُفعِّل منطق إعادة التمويل الفعلي
// (بدل البيع بمعدل الرسملة) عند اختياره، بدل ما يبقى تسمية شكلية بدون أي أثر حسابي.
const STATUS_OPTS = [["⚪ لم يبدأ","not_started"],["🟡 قيد التنفيذ","in_progress"],["✅ مكتمل","completed"]];
const STATUS_LABEL = Object.fromEntries(STATUS_OPTS.map(([l,v])=>[v,l]));

/* توسيع مخطط بيانات الفرصة من ملفات خارجية (Pipeline/Risk/DD/IC/Score/Audit...) دون تعديل
   blankOpportunity() نفسها في كل مرة — كل دالة مسجَّلة تُعيد كائناً بحقول إضافية على مستوى
   الجذر (مثل { pipeline: {...} })، تُدمَج هنا، وتلتقطها withDefaults() تلقائياً للفرص القديمة. */
const _opportunitySchemaExtenders = [];
function registerOpportunitySchemaExtender(fn){ _opportunitySchemaExtenders.push(fn); }
const _blankOpportunityCore = blankOpportunity;
blankOpportunity = function(){
  const base = _blankOpportunityCore();
  _opportunitySchemaExtenders.forEach(fn=>{ try{ Object.assign(base, fn()); }catch(e){ console.error('schema extender error:', e); } });
  return base;
};
// قوالب افتراضية لقائمة تحقق المتطلبات النظامية — تُحمَّل عبر زر "تحميل القائمة الافتراضية" حسب نوع الطرح
// المختار، دون الكتابة فوق تعديلات المستخدم تلقائياً عند مجرد تغيير الاختيار.
const REGULATORY_TEMPLATES = {
  'طرح خاص (Private Placement)': [
    'عدد المستثمرين ضمن الحد الأقصى المسموح للطرح الخاص حسب لائحة صناديق الاستثمار العقارية',
    'الحد الأدنى للاستثمار للمستثمر الواحد مستوفى حسب اللائحة',
    'مذكرة معلومات خاصة (Private Placement Memorandum) مُعدَّة ومُعتمَدة',
    'لا حاجة لنشرة إصدار عامة معتمدة من الهيئة (معفى كطرح خاص محدود)',
    'مدير الصندوق مرخّص من هيئة السوق المالية لإدارة صناديق استثمار عقارية',
    'أمين الحفظ (Custodian) مُعيَّن ومرخّص',
  ],
  'طرح عام (Public Offering)': [
    'نشرة إصدار (Prospectus) معتمدة من هيئة السوق المالية',
    'الحد الأدنى لعدد المستثمرين المستهدفين للطرح العام مستوفى',
    'متطلبات الإفصاح الدوري (تقارير ربع سنوية/سنوية) مُجهَّزة',
    'إجراءات إدراج الصندوق (إن انطبقت) في السوق المعنية مكتملة',
    'مدير الصندوق وأمين الحفظ مرخّصان من الهيئة',
    'حوكمة الصندوق (لجنة صندوق مستقلة) مُشكَّلة حسب اللائحة',
  ],
};

/* ---------------- state ---------------- */
let opportunities = []; // list of saved records {id, data}
let sortKey = 'updatedAt', sortDir = 'desc';
let wizard = null; // { step, draft }
let openDetailId = null;
let confirmDeleteId = null;
let compareIds = [];
let compareOpen = false;
let dashFilterCity = 'all';
let dashFilterType = 'all';

async function loadAll(){
  if(!DB){
    if(DEMO_MODE){
      try{
        await demoLock(()=>{
          recoverDemo();
          opportunities = demoRead(demoRows);
          if(!opportunities.length){
            opportunities = demoSeedOpportunities();
            demoWrite(demoRows,opportunities);
          }
          STORE.oppAuditLog = demoRead(demoLog);
          loadIfLocal();
        });
      }catch(e){
        alert('تعذّر استرداد سجل التدقيق التجريبي. / Demo audit recovery failed.');
        throw e;
      }
      return;
    }
    const key = 'reop_fallback';
    opportunities = JSON.parse(localStorageSafe(key)||'[]');
    loadIfLocal();
    return;
  }
  // مع Firebase، المزامنة اللحظية (onSnapshot في initDb) هي التي تملأ opportunities — لا حاجة لجلب مرة واحدة هنا.
}
function localStorageSafe(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } }
function saveLocalFallback(){ try{ localStorage.setItem(DEMO_MODE?'reop_demo_fallback':'reop_fallback', JSON.stringify(opportunities)); }catch(e){} }

/* بيانات تجريبية أولية لرابط الزوار (وضع تجريبي معزول تماماً عن قاعدة البيانات الحقيقية) */
// بيانات توضيحية واقعية لفرص الوضع التجريبي فقط (رابط الزوار المعزول تماماً عن قاعدة البيانات
// الحقيقية) — مستقلة عمداً عن أصفار blankOpportunity() الآن (راجع تعليق blankOpportunity أعلاه:
// صُفِّرت كل الحقول الخاصة بكل مشروع بناءً على طلب المستخدم حتى لا تظهر أي أرقام جاهزة في معالج
// "فرصة جديدة" الفعلي). الزائر التجريبي يحتاج مثالاً محسوباً وواقعياً ليستكشف الأداة، فهذه القيم
// التوضيحية تُطبَّق هنا فقط على نسخة العرض التجريبي، دون أي أثر على معالج الإدخال الحقيقي.
const DEMO_REALISTIC_DEFAULTS = {
  land: { area:5000, price:3500, far:2.0, bar:0.5, basements:1, floorHeight:3.6 },
  income: { rent:1000, occupancy:0.92, opex:0.28, wale:4.0, tenantConc:0.20 },
  development: { salePrice:9000, buildCost:4800, constructionYears:2, operationYears:1, exitCapRate:0.08, efficiency:0.85, contingency:0.05 },
  financing: { ltc:0.60, saibor:0.055, margin:0.025, tenor:5 },
  wacc: { rf:0.045, mrp:0.065, beta:0.95, crp:0.012, sp:0.020, alpha:0.015, marketCap:0.075, growth:0.03 },
  exitCosts: { broker:0.025, legal:0.010, exitFee:0.005 },
  economics: { hurdle:0.12, carry:0.20, lpShare:0.60, gpShare:0.25, devShare:0.15 },
};
function demoSeedOpportunities(){
  const mk = (name, city, oppType, useType, landOverrides)=>{
    const d = blankOpportunity();
    (function merge(dst, src){
      for(const k in src){
        const sv = src[k];
        if(sv && typeof sv==='object' && !Array.isArray(sv)){ if(!dst[k]||typeof dst[k]!=='object') dst[k]={}; merge(dst[k], sv); }
        else dst[k] = sv;
      }
    })(d, DEMO_REALISTIC_DEFAULTS);
    d.meta.name = name; d.meta.city = city; d.meta.oppType = oppType; d.meta.useType = useType;
    d.meta.analyst = 'زائر تجريبي'; d.meta.createdBy = 'demo@visitor'; d.meta.updatedBy = 'demo@visitor';
    d.meta.createdAt = todayStr(); d.meta.updatedAt = todayStr();
    Object.assign(d.land, landOverrides||{});
    return { id: uid('demo'), data: d };
  };
  return [
    mk('مثال — مجمع سكني (تجريبي)', 'الرياض', 'income', Object.keys(USE_TYPES)[3], {}),
    mk('مثال — برج مكاتب (تجريبي)', 'جدة', 'development', Object.keys(USE_TYPES)[0], {}),
  ];
}

/* خطّاف "قبل الحفظ" (Before-Save Hook) — نقطة توسّع لأي وحدة خارجية تحتاج معرفة الفرق بين
   النسخة القديمة والجديدة من الفرصة عند كل حفظ (مثال: سجل التعديلات/Audit Trail). يُستدعى من
   داخل persistOpportunity نفسها (نقطة العبور الوحيدة لكل حفظ — من المعالج ومن تطبيق التوصيات
   الفورية معاً) قبل الكتابة الفعلية، بالنسخة القديمة المخزَّنة فعلياً (أو null لفرصة جديدة)
   والنسخة الجديدة المطلوب حفظها. fn(oldData, newData, id) — يمكن أن تكون async. */
const _beforeOpportunitySaveHooks = [];
function registerBeforeOpportunitySave(fn,{audit=false}={}){
  _beforeOpportunitySaveHooks.push({fn,audit});
}
async function runBeforeOpportunitySaveHooks(oldData, newData, id, stage){
  // In Demo, compute the audit only after all draft transformations.
  const hooks = stage ? [..._beforeOpportunitySaveHooks].sort((a,b)=>Number(a.audit)-Number(b.audit)) : _beforeOpportunitySaveHooks;
  for(const {fn} of hooks){
    if(stage){ await fn(oldData,newData,id,stage); continue; }
    try{ await fn(oldData, newData, id); }catch(e){ console.error('before-save hook error:', e); }
  }
}
// Demo only. Serialize cooperating tabs, including recovery on reload.
const demoPending = 'reop_demo_pending_audit_v1';
const demoRows = 'reop_demo_fallback';
const demoLog = 'reop_demo_oppAuditLog';
function demoLock(fn){
  if(!globalThis.navigator?.locks?.request) throw Error('Web Locks unavailable');
  return navigator.locks.request(demoPending, async()=>{
    // Chrome can grant a lock before another renderer sees the last localStorage
    // mutation. Compare against a cross-renderer checkpoint before reading.
    const db = await new Promise((resolve,reject)=>{
      const req = indexedDB.open('reop_demo_audit_sync_v1',1);
      req.onupgradeneeded = ()=>req.result.createObjectStore('sync');
      req.onsuccess = ()=>resolve(req.result);
      req.onerror = ()=>reject(req.error);
    });
    try{
      const checkpoint = value=>new Promise((resolve,reject)=>{
        const tx = db.transaction('sync',value?'readwrite':'readonly');
        const store = tx.objectStore('sync');
        const req = value ? store.put(value,'latest') : store.get('latest');
        tx.oncomplete = ()=>resolve(req.result);
        tx.onabort = ()=>reject(tx.error);
      });
      const expected = await checkpoint();
      const key = 'reop_demo_sync';
      if(expected){
        for(let i=0;!expected.includes(localStorage.getItem(key));i++){
          if(i===50) throw Error('Demo storage not synchronized');
          await new Promise(resolve=>setTimeout(resolve,20));
        }
      }
      // A crash between stores must leave a readable checkpoint on either side.
      const stamp = crypto.randomUUID();
      await checkpoint([localStorage.getItem(key),stamp]);
      try{
        return await fn();
      }finally{
        localStorage.setItem(key,stamp);
        if(localStorage.getItem(key)!==stamp) throw Error('Checkpoint write failed');
        await checkpoint([stamp]);
      }
    }finally{ db.close(); }
  });
}
function demoRead(key){
  const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
  if(!Array.isArray(rows)) throw Error('Invalid demo storage');
  return rows;
}
function demoWrite(key,value){
  const raw = JSON.stringify(value);
  localStorage.setItem(key,raw);
  if(localStorage.getItem(key)!==raw) throw Error('Demo write not confirmed');
}
function recoverDemo(){
  const raw = localStorage.getItem(demoPending);
  if(raw===null) return;
  const {before,after,event} = JSON.parse(raw);
  if(!after?.id || !after.data || !event?.id || event.data?.oppId!==after.id)
    throw Error('Invalid pending audit');
  const found = demoRead(demoRows).find(r=>r.id===after.id) ?? null;
  if(JSON.stringify(found)===JSON.stringify(after)){
    const log = demoRead(demoLog);
    const prior = log.find(r=>r.id===event.id);
    if(prior && JSON.stringify(prior)!==JSON.stringify(event)) throw Error('Audit collision');
    if(!prior) demoWrite(demoLog,[...log,event]);
  }else if(JSON.stringify(found)!==JSON.stringify(before)){
    throw Error('Conflicting pending opportunity');
  }
  localStorage.removeItem(demoPending);
  if(localStorage.getItem(demoPending)!==null) throw Error('Pending cleanup failed');
}
async function persistDemo(rec){
  try{
    return await demoLock(async()=>{
      recoverDemo();
      const rows = demoRead(demoRows);
      const i = rows.findIndex(r=>r.id===rec.id);
      const before = rows[i] ?? null;
      let event;
      await runBeforeOpportunitySaveHooks(before && structuredClone(before.data),rec.data,rec.id,
        entry=>{ event = entry && {...entry,id:'AUD-'+crypto.randomUUID()}; });
      if(event===undefined) throw Error('Demo audit hook missing');
      if(event) demoWrite(demoPending,{before,after:rec,event});
      if(i<0) rows.push(rec); else rows[i]=rec;
      demoWrite(demoRows,rows);
      recoverDemo();
      opportunities = rows;
      STORE.oppAuditLog = demoRead(demoLog);
      return true;
    });
  }catch(e){
    console.error('Demo save incomplete',e);
    alert('تعذّر تأكيد الحفظ والتدقيق. أعد فتح النسخة التجريبية بعد استعادة التخزين قبل تكرار العملية. / Demo save unconfirmed. Restore storage and reload before retrying.');
    return false;
  }
}


async function persistOpportunity(rec){
  if(DEMO_MODE && !DB) return persistDemo(rec);
  {
    const oldRec = opportunities.find(o=>o.id===rec.id);
    const oldData = oldRec ? JSON.parse(JSON.stringify(oldRec.data)) : null;
    await runBeforeOpportunitySaveHooks(oldData, rec.data, rec.id);
  }
  if(DB){
    try{
      // Firestore يرفض القيم undefined — تمريرها عبر JSON يحذفها تلقائياً بأمان.
      const clean = JSON.parse(JSON.stringify(rec.data));
      await DB.collection('opportunities').doc(rec.id).set(clean);
      return true;
    }
    catch(e){
      console.error(e);
      if(e && e.code==='permission-denied'){
        accessDenied = true; render();
      } else {
        alert('تعذّر الحفظ في قاعدة البيانات السحابية: '+e.message);
      }
      return false;
    }
  } else {
    const idx = opportunities.findIndex(o=>o.id===rec.id);
    if(idx>=0) opportunities[idx]=rec; else opportunities.push(rec);
    saveLocalFallback();
    return true;
  }
}
async function deleteOpportunity(id){
  if(DEMO_MODE && !DB){
    return demoLock(()=>{
      recoverDemo();
      const rows = demoRead(demoRows).filter(o=>o.id!==id);
      demoWrite(demoRows,rows);
      opportunities = rows;
      STORE.oppAuditLog = demoRead(demoLog);
    });
  }
  if(DB){
    try{ await DB.collection('opportunities').doc(id).delete(); }
    catch(e){
      console.error(e);
      if(e && e.code==='permission-denied'){ accessDenied = true; render(); }
      else { alert('تعذّر الحذف من قاعدة البيانات السحابية: '+e.message); }
      return; // لا نحذفها محلياً إلا لو نجح الحذف فعلاً في السحابة
    }
  }
  opportunities = opportunities.filter(o=>o.id!==id);
  if(!DB) saveLocalFallback();
}

/* =========================================================================
   المرحلة 4 — إعادة الهيكلة المعمارية: المستثمرون والصناديق (Investor/Fund Ledger)
   ---------------------------------------------------------------------------
   بنية علائقية حقيقية بمعرّفات مستقلة (بدل تضمين البيانات داخل الفرصة الواحدة):
     investors   — سجل كل مستثمر (اسم، فئة، بيانات تواصل).
     funds       — سجل كل صندوق (نوع، حجم مستهدف، الأصول المرتبطة به عبر assetIds
                   المشيرة لمعرّفات opportunities الحالية — ربط Fund↔Asset).
     commitments — ربط Investor↔Fund: التزام رأسمالي (Capital Commitment) لكل
                   مستثمر في كل صندوق يشترك فيه (علاقة N:N بجدول وسيط مستقل).
     capitalCalls — سجل نداءات رأسمال فعلية بتواريخ حقيقية (لا افتراضية/إسقاطية)،
                    لكل مستثمر في كل صندوق، بحالة (معلّق/مسدَّد/معفى).
     distributions — سجل توزيعات فعلية بتواريخ حقيقية، لكل مستثمر في كل صندوق،
                     بنوع (عائد رأس المال/عائد مفضّل/حصة أرباح) وحالة.
     transactions — سجل تدقيق (Audit Trail) تلقائي لكل عملية إنشاء/تعديل/حذف على
                    نداءات الرأسمال والتوزيعات: معرّف معاملة، الطابع الزمني، مُنفِّذ
                    العملية، رقم إصدار — لا يُعدَّل يدوياً أبداً.
   كل مجموعة Firestore منفصلة تماماً ومترابطة فقط عبر معرّفات (fundId/investorId)
   — قابلة للاستعلام والتصدير المباشر لأي أداة BI (Power BI / Excel Data Model)
   دون الحاجة لتفكيك بنية متداخلة. هذا القسم إضافي بالكامل ولا يُغيّر أي شيء في
   محرك حساب الفرص أعلاه (compute/withDefaults/blankOpportunity) — الفرص تبقى
   تعمل تماماً كما هي سواء استُخدمت هذه الوحدة أم لا.
   ========================================================================= */
const IF_COLLECTIONS = ['investors','funds','commitments','capitalCalls','distributions','transactions'];
const STORE = { investors: [], funds: [], commitments: [], capitalCalls: [], distributions: [], transactions: [] };
// Phase 2R-4D4-C (الجولة الخامسة من المراجعة): يستبدل وثيقة صندوق واحد في STORE.funds بمحتوى
// مجلوب فعلياً (سواء من onSnapshot أو من جلب صريح لحظة واحدة من الخادم)، بدل تخمين الحالة محلياً
// من اتجاه عملية سابقة. استُخرجت كدالة مستقلة قابلة للاختبار بمعزل عن Firebase/DOM الحقيقيين —
// انظر tests/features/asset-link-fund-sync.test.mjs، التي تختبرها مباشرة لإثبات أن "نجاح استجابة
// معادة (replay) بنسخة قديمة لا تُملي اتجاه التحديث؛ محتوى الوثيقة المجلوبة فعلياً هو الحكم الوحيد".
function applyFetchedFundSnapshot(fundId, fetchedData){
  const freshFund = { id: fundId, data: fetchedData };
  const fIdx = STORE.funds.findIndex(f=>f.id===fundId);
  if(fIdx>=0) STORE.funds[fIdx] = freshFund; else STORE.funds.push(freshFund);
  return freshFund;
}
let ifUnsub = {};
// Phase 2R-4D4-C (third review round): which IF_COLLECTIONS have delivered at least one
// SERVER-CONFIRMED onSnapshot payload since the current subscription started. STORE.transactions
// itself is never filtered/paginated (subscribeIfCollections below subscribes to the whole
// collection with no .where/.limit — see its own comment), so once a collection is in this set its
// STORE[...] array is genuinely complete, not a partial view. Before that first server-confirmed
// payload arrives, STORE[coll] is still its just-initialized empty array — reading it then would
// silently undercount, not truthfully report "no prior events".
//
// Deliberately gated on `!snap.metadata.fromCache`, not just "any onSnapshot callback fired": a
// Firestore onSnapshot listener can deliver its very first callback from the SDK's own local
// cache (an earlier write still buffered from this same session, or persisted cache if enabled)
// before the server round-trip completes — that callback is real, but it is not evidence the
// collection is caught up with the server, so it must not be treated as "sync complete" either.
// Only a snapshot whose metadata says it came from the server counts toward readiness here.
//
// Cleared by unsubscribeIfCollections (called on sign-out/user-switch, itself followed by a fresh
// subscribeIfCollections on the next sign-in) so a new user/session never inherits a stale "already
// synced" flag from a previous one; a mere network drop-and-reconnect on the SAME still-attached
// listener does not need a reset, since it already had a genuine server-confirmed baseline before
// the drop and the SDK reconciles the listener's state on reconnect rather than restarting it.
//
// Used by if-toggle-asset (assetLink expectedVersion) to refuse to guess a version from a
// collection that has not been server-confirmed even once, rather than risk sending a wrong
// (too-low) expectedVersion that the server would then reject as spuriously "stale".
let ifCollSyncedOnce = new Set();
/* تسجيل مجموعة بيانات (Firestore collection) إضافية من ملف خارجي (مثل oppAuditLog لسجل
   التدقيق، أو أي مجموعة Phase-1 قادمة) — تنضمّ تلقائياً لنفس آلية المزامنة/التخزين المحلي
   الموجودة أصلاً لـ investors/funds/... دون تكرار أي بنية تحتية. يجب استدعاؤها قبل initDb()
   (أي من src/main.js أثناء تسجيل الوحدات، قبل استدعاء core.initDb() في نهايته) لتُلتقَط من أول
   تحميل/اشتراك. استدعاؤها بعد initDb() لن يُنشئ اشتراك Firestore لها (فقط ستُهيَّأ كمصفوفة فاضية). */
function registerDataCollection(name){
  if(!IF_COLLECTIONS.includes(name)) IF_COLLECTIONS.push(name);
  if(!(name in STORE)) STORE[name] = [];
}
let fundsViewOpen = false;
let fundsSubTab = 'ledger'; // 'ledger' | 'investors' | 'funds'
let openFundId = null;
let ifForm = null;   // { kind:'investor'|'fund'|'commitment'|'capitalCall'|'distribution', draft:{...}, editId:null }
let ifConfirmDelete = null; // { kind, id }

function ifLocalKey(coll){ return (DEMO_MODE?'reop_demo_':'reop_')+coll; }
function loadIfLocal(){
  IF_COLLECTIONS.forEach(c=>{
    if(DEMO_MODE && c==='oppAuditLog') return;
    try{ STORE[c] = JSON.parse(localStorageSafe(ifLocalKey(c))||'[]'); }catch(e){ STORE[c]=[]; }
  });
  if(DEMO_MODE && STORE.investors.length===0 && STORE.funds.length===0){
    demoSeedIfData();
    IF_COLLECTIONS.forEach(c=>{ if(c!=='oppAuditLog') saveIfLocal(c); });
  }
}
function saveIfLocal(coll){ try{ localStorage.setItem(ifLocalKey(coll), JSON.stringify(STORE[coll])); }catch(e){} }

function subscribeIfCollections(){
  if(!DB) return;
  IF_COLLECTIONS.forEach(coll=>{
    if(ifUnsub[coll]) return;
    // لا .where()/.limit() هنا عمداً — هذا اشتراك على المجموعة كاملة غير مصفّاة وغير مقسَّمة صفحات،
    // بحيث يبقى STORE[coll] دائماً القائمة الكاملة الحقيقية (راجع تعليق ifCollSyncedOnce أعلاه).
    // { includeMetadataChanges: true } ضروري هنا تحديداً: بدونه، إن وصلت أول لقطة من الذاكرة المحلية
    // (fromCache=true) ثم تأكّد الخادم لاحقاً بنفس البيانات تماماً (بلا أي تغيير فعلي)، لن يُستدعى
    // الاستدعاء الثاني إطلاقاً افتراضياً (Firestore يُسكِت أحداث "تغيّر Metadata فقط" افتراضياً) --
    // فتبقى ifCollSyncedOnce غير مُفعَّلة أبداً رغم أن الخادم أكَّد البيانات فعلاً. مع هذا الخيار، كل
    // انتقال من fromCache=true إلى false يُستدعي الدالة من جديد حتى بلا تغيّر في البيانات نفسها.
    ifUnsub[coll] = DB.collection(coll).onSnapshot({ includeMetadataChanges: true }, snap=>{
      STORE[coll] = snap.docs.map(d=>({id:d.id, data:d.data()}));
      if(!snap.metadata.fromCache) ifCollSyncedOnce.add(coll);
      render();
    }, err=>console.error(coll+' sync error:', err));
  });
}
function unsubscribeIfCollections(){
  IF_COLLECTIONS.forEach(coll=>{ if(ifUnsub[coll]){ ifUnsub[coll](); ifUnsub[coll]=null; } });
  IF_COLLECTIONS.forEach(coll=>{ STORE[coll]=[]; });
  ifCollSyncedOnce.clear();
}

async function persistIfRecord(coll, rec){
  if(DB){
    try{
      const clean = JSON.parse(JSON.stringify(rec.data));
      await DB.collection(coll).doc(rec.id).set(clean);
      return true;
    }catch(e){
      console.error(e);
      if(e && e.code==='permission-denied'){ accessDenied = true; render(); }
      else { alert('تعذّر الحفظ في قاعدة البيانات السحابية: '+e.message); }
      return false;
    }
  } else {
    const idx = STORE[coll].findIndex(o=>o.id===rec.id);
    if(idx>=0) STORE[coll][idx]=rec; else STORE[coll].push(rec);
    saveIfLocal(coll);
    return true;
  }
}
async function deleteIfRecord(coll, id){
  if(DB){
    try{ await DB.collection(coll).doc(id).delete(); }
    catch(e){
      console.error(e);
      if(e && e.code==='permission-denied'){ accessDenied=true; render(); }
      else { alert('تعذّر الحذف من قاعدة البيانات السحابية: '+e.message); }
      return;
    }
  }
  STORE[coll] = STORE[coll].filter(o=>o.id!==id);
  if(!DB) saveIfLocal(coll);
}
/* سجل التدقيق (Audit Trail) — يُنشأ تلقائياً فقط، ولا واجهة لتعديله يدوياً */
async function logIfTransaction(entry, explicitId){
  // Phase 2R-4D4-C: معرّف صريح اختياري (type-action-relatedId) بدل uid() عشوائي دائماً — يسمح
  // لقاعدة firestore.rules (transactionCanonicalId) برفض أي تسجيل تدقيق مكرَّر لنفس الحدث
  // (نقرة مزدوجة/طلب متزامن/إعادة إرسال) كـ"تحديث" على مستند موجود، بدل الاعتماد على النية
  // الحسنة للعميل فقط. فشل متوقَّع بسبب هذا التكرار لا يُعامَل كخطأ وصول (accessDenied)، بل
  // يُسجَّل تحذيراً صامتاً فقط.
  const id = explicitId || uid('TXN');
  const rec = { id, data: Object.assign({
    at: new Date().toISOString(),
    by: currentUser? currentUser.email : (DEMO_MODE? 'زائر تجريبي' : 'محلي'),
    version: 1,
  }, entry) };
  if(DB){
    try{
      await DB.collection('transactions').doc(id).set(JSON.parse(JSON.stringify(rec.data)));
    }catch(e){
      console.warn('logIfTransaction: skipped (likely a duplicate audit entry for an already-logged event):', e && e.message);
    }
    return;
  }
  const idx = STORE.transactions.findIndex(o=>o.id===id);
  if(idx>=0) STORE.transactions[idx]=rec; else STORE.transactions.push(rec);
  saveIfLocal('transactions');
}

function netCommittedForInvestor(fundId, investorId){
  return commitmentsForFund(fundId, investorId).reduce((sum, rec)=>sum+n(rec.data.commitmentAmount),0);
}
function netPaidCallsForInvestor(fundId, investorId){
  return capitalCallsFor(fundId, investorId).filter(rec=>rec.data.status==='paid').reduce((sum, rec)=>sum+n(rec.data.amount),0);
}
function validateIfDraft(kind, draft, editId){
  if((kind==='capitalCall' || kind==='distribution') && !draft.reversalOfId && n(draft.amount)<0){
    return T('لا يمكن إنشاء نداء/توزيعة سالبة كقيد عادي. استخدم زر العكس ↩️ لإنشاء قيد تصحيحي مرتبط بسجل أصلي.','Negative capital calls/distributions are not allowed as normal records. Use the reverse ↩️ action to create a correcting entry linked to an original record.');
  }
  if(kind==='commitment' && !draft.reversalOfId && n(draft.commitmentAmount)<0){
    return T('لا يمكن إنشاء التزام سالب كقيد عادي. استخدم زر العكس ↩️ لإنشاء قيد تصحيحي مرتبط بسجل أصلي.','Negative commitments are not allowed as normal records. Use the reverse ↩️ action to create a correcting entry linked to an original record.');
  }
  if(kind==='capitalCall' && draft.status==='paid' && !draft.reversalOfId){
    const committed = netCommittedForInvestor(draft.fundId, draft.investorId);
    const existingPaid = netPaidCallsForInvestor(draft.fundId, draft.investorId);
    const before = editId ? STORE.capitalCalls.find(rec=>rec.id===editId) : null;
    const beforePaid = before && before.data.status==='paid' ? n(before.data.amount) : 0;
    const proposedPaid = existingPaid - beforePaid + n(draft.amount);
    if(proposedPaid > committed + 1e-6){
      return T(
        `لا يمكن ترحيل نداء رأس مال يتجاوز الالتزام: الالتزام ${fmtSAR(committed)}، المسدد الحالي ${fmtSAR(existingPaid)}، وبعد هذا القيد يصبح ${fmtSAR(proposedPaid)}.`,
        `Cannot post an over-call above commitment: commitment ${fmtSAR(committed)}, current paid-in ${fmtSAR(existingPaid)}, after this record ${fmtSAR(proposedPaid)}.`
      );
    }
  }
  return null;
}

const INVESTOR_CLASSES = ["مؤسسي (Institutional)","فردي مؤهَّل (Qualified Individual)","حكومي/سيادي (Sovereign)","عائلي (Family Office)"];
const FUND_TYPES = ["دخل تأجيري (Income)","تطوير (Development)","تخزين أراضٍ (Land Banking)","مختلط (Mixed)"];
const FUND_STATUS = [["🟡 تحت التأسيس","forming"],["🟢 مفتوح للاكتتاب","raising"],["🔵 مُغلَق ويستثمر","investing"],["⚪ في مرحلة التصفية","harvesting"],["⚫ مُصفَّى بالكامل","closed"]];
const FUND_STATUS_LABEL = Object.assign(Object.fromEntries(FUND_STATUS.map(([l,v])=>[v,l])), { archived: '🗄️ مؤرشف' });
// بوابة اعتماد صريحة ومنفصلة (المرحلة السادسة-ب، بطلب صريح من المستخدم بعد سؤاله تحديداً): حالة
// 'approved' جديدة بين pending/declared والترحيل النهائي — انظر تعليق firestore.rules عند
// ledgerStatusTransitionOk للتفصيل الكامل لماذا لا يمكن تخطّيها.
const CAPITAL_CALL_STATUS = [["🟡 معلَّق (لم يُسدَّد بعد)","pending"],["🔵 مُعتمَد (بانتظار السداد)","approved"],["🟢 مسدَّد","paid"],["⚪ معفى/مُلغى","waived"]];
const CAPITAL_CALL_STATUS_LABEL = Object.fromEntries(CAPITAL_CALL_STATUS.map(([l,v])=>[v,l]));
const DISTRIBUTION_TYPES = ["عائد رأس المال (Return of Capital)","عائد مفضَّل (Preferred Return)","حصة أرباح/كاري (Profit Share / Carry)","أخرى (Other)"];
const DISTRIBUTION_STATUS = [["🟡 مُعلَنة (لم تُصرَف بعد)","declared"],["🔵 مُعتمَدة (بانتظار الصرف)","approved"],["🟢 مصروفة","paid"]];
const DISTRIBUTION_STATUS_LABEL = Object.fromEntries(DISTRIBUTION_STATUS.map(([l,v])=>[v,l]));
// نوع مساهمة الالتزام — استثناء ضيّق ومقصود على قاعدة "عدم لمس core.js" (محرك التدفقات النقدية،
// بموافقة صريحة من المستخدم): مستثمر نقدي (Cash) يسدّد التزامه عبر نداءات رأسمال عادية، أو
// مستثمر عيني (In-Kind — الحالة النموذجية: مالك الأرض يُدخل الأرض نفسها كحصته في الصندوق بدل
// نقد). القيمة المتفَق عليها للحصة العينية تُخزَّن في نفس حقل commitmentAmount الموجود أصلاً
// (لا حقل مبلغ منفصل) حتى تبقى كل حسابات الالتزام الإجمالي (committed) تجمع الاثنين معاً
// بلا أي تمييز خاص مطلوب في أي مكان آخر. سبب اللمس هنا تحديداً: نماذج CRUD الالتزامات
// (commitments) مبنية بالكامل داخل core.js نفسه بلا أي نقطة توسّع تسمح لملف ميزة خارجي
// بالتقاطها (نفس القيد المُوثَّق في تعليق investors/funds/... في firestore.rules، المرحلة
// السابعة) — إضافة حقلين لسجل بيانات + حقل بنموذجه المبني هنا فعلاً هي أضيق تدخّل ممكن.
const CONTRIBUTION_TYPES = [["💵 نقدي (Cash)",'cash'],["🏗️ عيني (In-Kind — مثال: أرض)",'in_kind']];
const CONTRIBUTION_TYPE_LABEL = Object.fromEntries(CONTRIBUTION_TYPES.map(([l,v])=>[v,l]));

function blankInvestor(){ return { name:'', investorClass:INVESTOR_CLASSES[0], email:'', phone:'', notes:'', createdAt:null, updatedAt:null }; }
function blankFund(){ return { name:'', fundType:FUND_TYPES[0], vintageYear:new Date().getFullYear(), targetSize:0, status:'forming', assetIds:[], notes:'', createdAt:null, updatedAt:null }; }
// reversalOfId (المرحلة السادسة، بطلب صريح "إعادة هندسة كاملة الآن"): commitments/
// capitalCalls/distributions أصبحت سجلات محاسبية مُرحَّلة (posted/locked) بمجرد ترحيلها —
// انظر تعليق firestore.rules عند match /commitments،/capitalCalls،/distributions للتفصيل
// الكامل. التصحيح الوحيد لسجل مُرحَّل هو قيد عكسي جديد (سجل جديد يحمل reversalOfId يشير لمعرّف
// السجل الأصل، بمبلغ عكسي/سالب) — لا تعديل ولا حذف مطلقاً؛ null يعني "سجل أصلي، ليس عكسياً".
// notes أُضيف لـ commitment (كان موجوداً أصلاً في capitalCall/distribution) ليحمل سبب العكس عند
// إنشاء قيد عكسي — وإلا يبقى فارغاً كما كان.
function blankCommitment(fundId){ return { fundId:fundId||'', investorId:'', commitmentAmount:0, dateCommitted:todayStr(), contributionType:'cash', inKindDescription:'', inKindAssetId:'', notes:'', reversalOfId:null }; }
function blankCapitalCall(fundId){ return { fundId:fundId||'', investorId:'', callNumber:1, callDate:todayStr(), amount:0, status:'pending', notes:'', linkedCommitmentId:null, reversalOfId:null, approvedBy:null, approvedAt:null }; }
function blankDistribution(fundId){ return { fundId:fundId||'', investorId:'', distDate:todayStr(), amount:0, type:DISTRIBUTION_TYPES[0], status:'declared', notes:'', reversalOfId:null, approvedBy:null, approvedAt:null }; }

function ifCollFor(kind){ return {investor:'investors', fund:'funds', commitment:'commitments', capitalCall:'capitalCalls', distribution:'distributions'}[kind]; }
function ifPrefixFor(kind){ return {investor:'INV', fund:'FND', commitment:'CMT', capitalCall:'CC', distribution:'DST'}[kind]; }
function ifBlankFor(kind, fundId){
  if(kind==='investor') return blankInvestor();
  if(kind==='fund') return blankFund();
  if(kind==='commitment') return blankCommitment(fundId);
  if(kind==='capitalCall') return blankCapitalCall(fundId);
  if(kind==='distribution') return blankDistribution(fundId);
  return {};
}

/* بيانات تجريبية أولية لوحدة المستثمرين والصناديق في الوضع التجريبي فقط */
function demoSeedIfData(){
  const inv1 = { id: uid('INV'), data: Object.assign(blankInvestor(), { name:'صندوق التقاعد التجريبي', investorClass:INVESTOR_CLASSES[0], email:'demo-inv1@example.com', createdAt: todayStr(), updatedAt: todayStr() }) };
  const inv2 = { id: uid('INV'), data: Object.assign(blankInvestor(), { name:'عائلة الاستثمار التجريبية', investorClass:INVESTOR_CLASSES[3], email:'demo-inv2@example.com', createdAt: todayStr(), updatedAt: todayStr() }) };
  STORE.investors = [inv1, inv2];
  const assetIds = opportunities.slice(0,2).map(o=>o.id);
  const fund1 = { id: uid('FND'), data: Object.assign(blankFund(), { name:'صندوق عقاري تجريبي رقم 1', fundType:FUND_TYPES[3], targetSize:50000000, status:'investing', assetIds, createdAt: todayStr(), updatedAt: todayStr() }) };
  STORE.funds = [fund1];
  STORE.commitments = [
    { id: uid('CMT'), data: Object.assign(blankCommitment(fund1.id), { investorId: inv1.id, commitmentAmount: 30000000 }) },
    { id: uid('CMT'), data: Object.assign(blankCommitment(fund1.id), { investorId: inv2.id, commitmentAmount: 20000000 }) },
  ];
  STORE.capitalCalls = [
    { id: uid('CC'), data: Object.assign(blankCapitalCall(fund1.id), { investorId: inv1.id, callNumber:1, callDate:'2024-03-01', amount:15000000, status:'paid' }) },
    { id: uid('CC'), data: Object.assign(blankCapitalCall(fund1.id), { investorId: inv2.id, callNumber:1, callDate:'2024-03-01', amount:10000000, status:'paid' }) },
    { id: uid('CC'), data: Object.assign(blankCapitalCall(fund1.id), { investorId: inv1.id, callNumber:2, callDate:'2025-01-15', amount:7500000, status:'pending' }) },
  ];
  STORE.distributions = [
    { id: uid('DST'), data: Object.assign(blankDistribution(fund1.id), { investorId: inv1.id, distDate:'2025-06-01', amount:2000000, type:DISTRIBUTION_TYPES[1], status:'paid' }) },
    { id: uid('DST'), data: Object.assign(blankDistribution(fund1.id), { investorId: inv2.id, distDate:'2025-06-01', amount:1333333, type:DISTRIBUTION_TYPES[1], status:'paid' }) },
  ];
  STORE.transactions = [];
}

// هل هذا السجل "مُرحَّل نهائياً" (posted/locked — الحالة الوحيدة التي تُظهر زر "عكس")؟ — نفس
// المنطق المطبَّق في firestore.rules تماماً (مصدر واحد للحقيقة على مستوى الواجهة، والقاعدة
// الفعلية غير القابلة للتجاوز تبقى في firestore.rules نفسها، لا هنا؛ هذا فقط يمنع الواجهة من
// عرض زر حذف/تعديل لسجل سيُرفَض من الخادم). commitment مُرحَّل من لحظة إنشائه دائماً. capitalCall/
// distribution "قيد الاعتماد" (approved) مقفولة أيضاً لكنها *ليست* مُرحَّلة بعد — لا حذف ولا
// تعديل حر لها، لكن لا زر "عكس" أيضاً (لا شيء نُفِّذ فعلياً بعد لِيُعكَس)؛ استخدم isApprovedIfRecord
// لتلك الحالة الوسيطة تحديداً.
function isPostedIfRecord(kind, rec){
  if(!rec) return false;
  if(kind==='commitment') return true;
  if(kind==='capitalCall') return rec.data.status==='paid' || rec.data.status==='waived' || !!rec.data.linkedCommitmentId;
  if(kind==='distribution') return rec.data.status==='paid';
  return false;
}
// هل هذا السجل "قيد الاعتماد" (approved) — مُعتمَد لكن لم يُرحَّل/يُنفَّذ بعد؟ مقفول من التعديل
// الحر والحذف تماماً كالمُرحَّل، لكن مساره للأمام فقط عبر if-mark-paid/if-waive (لا if-reverse).
function isApprovedIfRecord(kind, rec){
  if(!rec) return false;
  if(kind==='capitalCall' || kind==='distribution') return rec.data.status==='approved';
  return false;
}
// أي سجل مقفول عن التعديل الحر/الحذف العادي، مُرحَّلاً كان أو قيد الاعتماد فقط — الفرق بينهما
// يهم فقط لأي زر يُعرَض (عكس مقابل ترحيل/اعتماد)، لا لسؤال "أقدر أعدّله بحرية؟".
function isLockedIfRecord(kind, rec){ return isPostedIfRecord(kind, rec) || isApprovedIfRecord(kind, rec); }

/* ---------------- حسابات دفتر المستثمرين (Investor Ledger) ---------------- */
function commitmentsForInvestor(investorId){ return STORE.commitments.filter(c=>c.data.investorId===investorId); }
function commitmentsForFund(fundId){ return STORE.commitments.filter(c=>c.data.fundId===fundId); }
function capitalCallsFor(fundId, investorId){ return STORE.capitalCalls.filter(c=>c.data.fundId===fundId && (investorId==null||c.data.investorId===investorId)); }
function distributionsFor(fundId, investorId){ return STORE.distributions.filter(d=>d.data.fundId===fundId && (investorId==null||d.data.investorId===investorId)); }

/* TVPI الصندوق — تقدير تقريبي مبني على القيمة الإجمالية المُتوقَّعة (equity*MOIC) لكل أصل مرتبط فعلياً
   بالصندوق عبر محرك compute() القائم أصلاً (ربط ديناميكي بالبيانات المصدرية — لا رقم ثابت يدوياً)، وليس
   تقييماً مستقلاً معتمَداً (NAV) — للتقديرات الرسمية يلزم تقييم مستقل لكل أصل. */
function fundEquityAndValue(fundId){
  const fund = STORE.funds.find(f=>f.id===fundId);
  if(!fund) return { totalEquity:0, totalValue:0, blockedAssets:0 };
  let totalEquity=0, totalValue=0, blockedAssets=0;
  (fund.data.assetIds||[]).forEach(oid=>{
    const rec = opportunities.find(o=>o.id===oid);
    if(!rec) return;
    try{
      const c = compute(withDefaults(rec.data));
      if(oppMetricGuard(rec,c)){ blockedAssets++; return; } // 3A-2c: أصل محجوب لا يدخل قيمة الصندوق
      totalEquity += c.equity||0;
      totalValue += (c.equity||0)*(isFinite(c.MOIC)?c.MOIC:0);
    }catch(e){}
  });
  return { totalEquity, totalValue, blockedAssets };
}
function investorLedgerRows(){
  return STORE.investors.map(inv=>{
    const cmts = commitmentsForInvestor(inv.id);
    const committed = cmts.reduce((a,c)=>a+n(c.data.commitmentAmount),0);
    const fundIds = [...new Set(cmts.map(c=>c.data.fundId))];
    const calls = STORE.capitalCalls.filter(c=>c.data.investorId===inv.id);
    const paidIn = calls.filter(c=>c.data.status==='paid').reduce((a,c)=>a+n(c.data.amount),0);
    const unfunded = Math.max(0, committed-paidIn);
    const overcalled = Math.max(0, paidIn-committed);
    const dists = STORE.distributions.filter(d=>d.data.investorId===inv.id);
    const cumDist = dists.filter(d=>d.data.status==='paid').reduce((a,d)=>a+n(d.data.amount),0);
    const dpi = paidIn>0 ? cumDist/paidIn : null;
    // RVPI/TVPI تقريبية: حصة المستثمر من القيمة الإجمالية المُقدَّرة لكل صندوق يشترك فيه، بحسب نسبة التزامه.
    let estRemainingValue = 0;
    fundIds.forEach(fid=>{
      const fund = STORE.funds.find(f=>f.id===fid);
      if(!fund) return;
      const fundCommitTotal = commitmentsForFund(fid).reduce((a,c)=>a+n(c.data.commitmentAmount),0);
      const myCommit = cmts.filter(c=>c.data.fundId===fid).reduce((a,c)=>a+n(c.data.commitmentAmount),0);
      const share = fundCommitTotal>0 ? myCommit/fundCommitTotal : 0;
      const { totalValue } = fundEquityAndValue(fid);
      const fundSpecificDist = distributionsFor(fid, inv.id).filter(d=>d.data.status==='paid').reduce((a,d)=>a+n(d.data.amount),0);
      estRemainingValue += Math.max(0, totalValue*share - fundSpecificDist);
    });
    const rvpi = paidIn>0 ? estRemainingValue/paidIn : null;
    const tvpi = (dpi!=null && rvpi!=null) ? dpi+rvpi : null;
    return { investor:inv, committed, paidIn, unfunded, overcalled, cumDist, dpi, rvpi, tvpi, fundCount:fundIds.length };
  });
}
// Phase 2R-4D4-C (الجولة الرابعة من المراجعة -- توحيد التصنيف مع functions/index.js): يطابق
// isInKindCapitalCallRecord في functions/index.js بالضبط (نفس المنطق، لا مجرد نفس النتيجة) --
// استبعاد نداء رأس مال من النقد الفعلي بفحص linkedCommitmentId وحده (كما كانت cashPaidIn تفعل هنا)
// أغفل عكس نداء عيني جديد (بعد 2R-4D4-B): reverseTransaction يُصفِّر linkedCommitmentId على عكسه
// دائماً بينما يُبقي inKindAssetId كما هو، فكان هذا العكس (رغم حمله inKindAssetId) يُحسَب كنقد هنا
// خطأً. الفحص أدناه يتحقق من العلامتين معاً (inKindAssetId أو linkedCommitmentId)، ويرجع لتصنيف
// السجل الأصلي عبر reversalOfId حين تغيبان كلتاهما عن قيد هو نفسه عكس -- يغطي أيضاً عكس سجل قديم
// (سابق لمرحلة 2R-4D4-B) لا يحمل سوى linkedCommitmentId على الأصل، فيغدو عكسه بلا أي علامة مباشرة
// إطلاقاً. سجل يتعذّر إيجاد أصله لا يُفترَض نقداً افتراضياً -- يُستبعَد تماماً بدل تخمين تصنيفه.
function isInKindCapitalCall(rec, byId, seen){
  const d = (rec && rec.data) || rec || {};
  if(d.inKindAssetId || d.linkedCommitmentId) return true;
  if(d.reversalOfId){
    seen = seen || new Set();
    if(seen.has(d.reversalOfId)) return true;
    const orig = byId.get(d.reversalOfId);
    if(!orig) return true;
    seen.add(d.reversalOfId);
    return isInKindCapitalCall(orig, byId, seen);
  }
  return false;
}
function fundLedgerSummary(fundId){
  const cmts = commitmentsForFund(fundId);
  const committed = cmts.reduce((a,c)=>a+n(c.data.commitmentAmount),0);
  const calls = capitalCallsFor(fundId);
  const activeCalls = calls.filter(c=>c.data.status!=='waived');
  const called = activeCalls.reduce((a,c)=>a+n(c.data.amount),0);
  const paidIn = calls.filter(c=>c.data.status==='paid').reduce((a,c)=>a+n(c.data.amount),0);
  // Phase 2R-4D4-B: paidIn أعلاه (يشمل نداءات النقل العيني) يبقى كما هو لأغراض DPI/التقارير
  // الرأسمالية (بلا تغيير) — deployableCash وحدها تستخدم cashPaidIn الذي يستبعد أي نداء عيني (قديم
  // أو جديد) أو عكس له، لأن قيمة الأرض ليست سيولة نقدية قابلة للنشر في استثمار جديد.
  // Phase 2R-4D4-C (الجولة الرابعة): التصنيف عبر isInKindCapitalCall أعلاه (توحيداً مع
  // functions/index.js) لا فحص linkedCommitmentId المباشر وحده -- انظر تعليقها.
  const paidCalls = calls.filter(c=>c.data.status==='paid');
  const paidCallsById = new Map(paidCalls.map(c=>[c.id, c]));
  const cashPaidIn = paidCalls.filter(c=>!isInKindCapitalCall(c, paidCallsById)).reduce((a,c)=>a+n(c.data.amount),0);
  const dists = distributionsFor(fundId);
  const distPaid = dists.filter(d=>d.data.status==='paid').reduce((a,d)=>a+n(d.data.amount),0);
  const dpi = paidIn>0? distPaid/paidIn : null;
  const { totalEquity, totalValue } = fundEquityAndValue(fundId);
  const calledPct = committed>0? called/committed : null;
  const deployableCash = Math.max(0, cashPaidIn - distPaid);
  const overcalled = Math.max(0, paidIn - committed);
  return { committed, called, calledPct, paidIn, distPaid, dpi, totalEquity, totalValue, deployableCash, overcalled, cashPaidIn };
}

/* =========================================================================
   محرك الحسابات — Underwriting / Feasibility engine
   ========================================================================= */
/* =========================================================================
   Canonical financial authority — Phase 2R-3
   -------------------------------------------------------------------------
   The financial economics now live only in src/domain/financial/financial-engine.js.
   core.js keeps the historical public names as compatibility bindings so existing
   UI/features/tests continue to call compute()/withDefaults()/irr()/npvAt() without
   carrying a second implementation. Dependencies remain owned by core for this
   recovery step and are injected explicitly into the shared engine.
   ========================================================================= */
const _financialEngine = createFinancialEngine({
  blankOpportunity,
  TIERS,
  USE_TYPES,
  SITE_FACTORS,
  DEV_REFI_STRATEGY_KEY,
  isResidentialUseType,
});
const { irr, npvAt, withDefaults, compute } = _financialEngine;

function sensitivityRows(o){
  const isDev = o.meta.oppType==='development';
  const isIncome = o.meta.oppType==='income';
  const isLandbank = o.meta.oppType==='landbank';
  const hasBasements = (o.land.basements||0) > 0 && !isLandbank;
  const hasHeightPremium = (o.land.floorHeight||3.6) > 3.6 && !isLandbank;
  const bumps = [
    { key:'land.price', label:T('سعر شراء الأرض (م²)','Land Purchase Price (sqm)'), deltaPct:0.10 },
  ];
  if(!isLandbank){
    bumps.push({ key: isDev?'development.salePrice':'income.rent', label: isDev?T('سعر البيع (م²)','Sale Price (sqm)'):T('سعر الإيجار (م²/سنة)','Rent Price (sqm/yr)'), deltaPct:0.10 });
    bumps.push({ key: isDev?'development.exitCapRate':'wacc.marketCap', label:T('معدل الرسملة عند الخروج','Exit Cap Rate'), deltaAbs:0.01 });
    bumps.push({ key:'financing.saibor', label:T('سعر الفائدة (SAIBOR)','Interest Rate (SAIBOR)'), deltaAbs:0.01 });
    bumps.push({ key:'financing.ltc', label:T('نسبة التمويل (LTC)','Financing Ratio (LTC)'), deltaAbs:0.05 });
    bumps.push({ key:'financing.margin', label:T('هامش التمويل فوق SAIBOR','Financing Margin over SAIBOR'), deltaAbs:0.005 });
  }
  if(isDev){
    bumps.push({ key:'development.buildCost', label:T('تكلفة البناء (م²)','Build Cost (sqm)'), deltaPct:0.08 });
    bumps.push({ key:'development.constructionYears', label:T('مدة الإنشاء (سنوات) — تعجيل/تأخير','Construction Duration (yrs) — accelerate/delay'), deltaAbs:0.5 });
    bumps.push({ key:'development.contingency', label:T('احتياطي الطوارئ الإنشائي (Contingency)','Construction Contingency'), deltaAbs:0.03 });
  }
  if(isIncome){
    bumps.push({ key:'income.occupancy', label:T('نسبة الإشغال','Occupancy Rate'), deltaAbs:0.05 });
    bumps.push({ key:'income.opex', label:T('نسبة المصاريف التشغيلية (OPEX)','Operating Expense Ratio (OPEX)'), deltaAbs:0.03 });
  }
  if(isLandbank){
    bumps.push({ key:'landbank.appreciation', label:T('معدل نمو قيمة الأرض السنوي','Annual Land Appreciation Rate'), deltaAbs:0.02 });
    bumps.push({ key:'landbank.carryAnnual', label:T('تكلفة الحمل السنوية (رسوم/صيانة/فرصة بديلة)','Annual Carry Cost'), deltaPct:0.20 });
    bumps.push({ key:'landbank.holdingYears', label:T('مدة الاحتفاظ (سنوات)','Holding Period (yrs)'), deltaAbs:1 });
  }
  if(hasBasements){
    bumps.push({ key:'land.basementCostPremiumPct', label:T('علاوة تكلفة البدروم الأول','1st Basement Cost Premium'), deltaAbs:0.10 });
    bumps.push({ key:'land.basementDepthEscalationPct', label:T('تصاعد علاوة عمق البدرومات','Basement Depth Escalation'), deltaAbs:0.03 });
  }
  if(hasBasements || hasHeightPremium){
    bumps.push({ key:'land.floorHeightPremiumPct', label:T('علاوة تكلفة ارتفاع الدور','Floor Height Cost Premium'), deltaAbs:0.02 });
  }
  if(!isLandbank){
    bumps.push({ key:'exitCosts.rett', label:T('ضريبة التصرفات العقارية عند الخروج (RETT)','Real Estate Transaction Tax at Exit (RETT)'), deltaAbs:0.01 });
  }
  const base = compute(o,'base');
  return bumps.map(b=>{
    const up = JSON.parse(JSON.stringify(o)); const down = JSON.parse(JSON.stringify(o));
    const cur = getPath(up,b.key);
    if(b.deltaPct!=null){ setPath(up,b.key, cur*(1+b.deltaPct)); setPath(down,b.key, cur*(1-b.deltaPct)); }
    else { setPath(up,b.key, cur+b.deltaAbs); setPath(down,b.key, Math.max(0.001,cur-b.deltaAbs)); }
    return { label:b.label, base:base.equityIRR, down:compute(down,'base').equityIRR, up:compute(up,'base').equityIRR };
  });
}

/* تجميعة أثر الرافعة المالية ورسوم الصندوق على العائد — Return Bridge / Leverage & Fee Impact.
   نُعيد حساب نفس الفرصة بمعزل عن رسوم الصندوق (LTC والدين كما هما) لعزل "أثر الرسوم" عن
   "أثر الرافعة" بأكبر قدر ممكن من الدقة، دون افتراض تفكيك رياضي مثالي (التفاعل بين الأثرين
   طبيعي وموجود دوماً في أي جسر عائد Return Bridge حقيقي). */
function returnBridgeRows(o){
  const c = compute(o,'base');
  const zeroFees = JSON.parse(JSON.stringify(o));
  zeroFees.fees = Object.assign({}, zeroFees.fees, {
    mgmt:0, structuring:0, arrangement:0, acquisition:0, disposition:0, assetMgmt:0,
    regAuditCustodian:0, cmaSetup:0, dueDiligence:0, valuation:0,
  });
  zeroFees.subscription = Object.assign({}, zeroFees.subscription, { subscriptionFee:0 });
  const cNoFees = compute(zeroFees,'base');
  return {
    projectIRR: c.projectIRR,
    leverageEffect: cNoFees.equityIRR - c.projectIRR,
    equityIRRGrossOfFees: cNoFees.equityIRR,
    feeDrag: c.equityIRR - cNoFees.equityIRR,
    equityIRRNet: c.equityIRR,
    moicGrossOfFees: cNoFees.MOIC,
    feeDragMOIC: c.MOIC - cNoFees.MOIC,
    moicNet: c.MOIC,
    ltc: o.financing.ltc, debt: c.debt, equity: c.equity, TPC: c.TPC,
    fundSideFees: c.fundSideFees, investorSideFees: c.investorSideFees, feesPctOfTPC: c.feesPctOfTPC,
  };
}

function scenarioCompareRows(o){
  return [
    {key:'pessimistic', label:'🔴 '+T('متشائم','Pessimistic')+' (Pessimistic)'},
    {key:'base', label:'🔵 '+T('الأساسي','Base')+' (Base)'},
    {key:'optimistic', label:'🟢 '+T('متفائل','Optimistic')+' (Optimistic)'},
  ].map(s=>{
    const c = compute(o, s.key);
    return { label:s.label, key:s.key, irr:c.equityIRR, npv:c.npvProject, moic:c.MOIC, verdict:c.verdict };
  });
}

/* =========================================================================
   توصيات لجنة الاستثمار التفصيلية — IC Detailed Recommendations
   ========================================================================= */
const IC_ACTION_LIBRARY = {
  'Equity IRR': ()=>T('خفّض تكلفة الأرض أو تفاوض على سداد مؤجّل لجزء منها، راجع هيكل الدين (LTC/الهامش)، أو أعد تسعير الإيجار/سعر البيع إذا سمح السوق.','Lower the land cost or negotiate deferred payment for part of it, review the debt structure (LTC/margin), or reprice the rent/sale price if the market allows.'),
  'DSCR': ()=>T('قلّل نسبة LTC، تفاوض على هامش تمويل أقل فوق SAIBOR، أو ارفع صافي الدخل التشغيلي (NOI) بزيادة الإيجار أو تقليل OPEX.','Reduce the LTC ratio, negotiate a lower financing margin over SAIBOR, or raise net operating income (NOI) by increasing rent or cutting OPEX.'),
  'MOIC': ()=>T('مدّد أفق الاحتفاظ بالأصل قبل البيع، حسّن هامش الربح التشغيلي، أو قلّل الرسوم والتكاليف غير الأساسية على الصندوق.','Extend the holding horizon before sale, improve the operating margin, or reduce non-essential fees and costs on the fund.'),
  'Yield on Cost': ()=>T('خفّض تكلفة البناء لكل م²، راجع مزيج الاستخدامات (Unit/Tenant Mix) لرفع متوسط الإيجار، أو قلّل التكاليف الناعمة (Soft Costs).','Lower the build cost per sqm, review the unit/tenant mix to raise average rent, or reduce soft costs.'),
  'Project IRR': ()=>T('راجع الجدول الزمني للإنشاء (تسريع التسليم يرفع IRR غير المموّل) أو خفّض التكلفة الإنشائية الإجمالية.','Review the construction schedule (faster delivery raises unlevered IRR) or lower total construction cost.'),
  'Pre-Leasing': ()=>T('كثّف التسويق قبل بدء الإنشاء أو قدّم حوافز إيجار مبكر (Rent-Free Period) لرفع نسبة التأجير المسبق قبل صرف التمويل البنكي.','Intensify marketing before construction starts or offer early-lease incentives (rent-free period) to raise pre-leasing before bank financing is disbursed.'),
  'Pre-Sale %': ()=>T('كثّف حملات البيع على الخارطة وقدّم حوافز حجز مبكر (خصم أو تسهيل سداد) لبلوغ نسبة ما قبل البيع المطلوبة قبل الترخيص بصرف دفعات حساب الضمان، أو أجّل الدفعة الإنشائية التالية حتى استيفاء النسبة النظامية.','Intensify off-plan sales campaigns and offer early-reservation incentives (discount or flexible payment) to reach the required pre-sale threshold before escrow disbursement is authorized, or delay the next construction-linked draw until the regulatory pre-sale percentage is met.'),
};
function icRecommendations(o, c){
  const recs = [];
  c.checks.forEach(chk=>{
    if(chk.skip || chk.v==null || !isFinite(chk.v)) return;
    if(chk.v >= chk.min) return; // معيار مستوفى — لا حاجة لتوصية
    const valStr = chk.fmt==='pct'? fmtPct(chk.v) : chk.v.toFixed(2)+'×';
    const minStr = chk.fmt==='pct'? fmtPct(chk.min) : chk.min.toFixed(2)+'×';
    const gapStr = chk.fmt==='pct'? ((chk.min-chk.v)*100).toFixed(1)+' '+T('نقطة','pts') : (chk.min-chk.v).toFixed(2)+'×';
    recs.push({ k:chk.k, valStr, minStr, gapStr, action: IC_ACTION_LIBRARY[chk.k]? IC_ACTION_LIBRARY[chk.k]() : T('يحتاج مراجعة تفصيلية من فريق الاستثمار.','Needs detailed review by the investment team.') });
  });
  return recs;
}

/* =========================================================================
   نقاط القوة ونقاط التفاوض — Strengths & Negotiation Points (محرك قواعد تلقائي)
   يفحص أرقام الفرصة الفعلية (compute() + المدخلات) لاستخراج: (أ) نقاط قوة جاهزة لعرضها في مذكرة لجنة
   الاستثمار، و(ب) نقاط تفاوض محددة وقابلة للتنفيذ مع الأطراف المقابلة (البائع، البنك، المقاول، مدير
   الصندوق) — كل نقطة مرتبطة برقم فعلي من الفرصة نفسها، وليست نصائح عامة عائمة.
   ========================================================================= */
function dealStrengthsAndNegotiationPoints(o, c){
  const strengths = [], negotiations = [];
  const type = o.meta.oppType;

  // ---- نقاط القوة ----
  if(isFinite(c.equityIRR) && o.criteria.irrMin!=null && (c.equityIRR - o.criteria.irrMin) >= 0.03){
    strengths.push(T(`عائد حقوق الملكية (Equity IRR) ${fmtPct(c.equityIRR)} يتجاوز الحد الأدنى المعتمد (${fmtPct(o.criteria.irrMin)}) بهامش أمان مريح (+${((c.equityIRR-o.criteria.irrMin)*100).toFixed(1)} نقطة).`,
      `Equity IRR of ${fmtPct(c.equityIRR)} clears the approved minimum (${fmtPct(o.criteria.irrMin)}) with a comfortable safety margin (+${((c.equityIRR-o.criteria.irrMin)*100).toFixed(1)} pts).`));
  }
  if(c.dscrMin!=null && isFinite(c.dscrMin) && o.criteria.dscrMin!=null && (c.dscrMin - o.criteria.dscrMin) >= 0.3){
    strengths.push(T(`تغطية خدمة الدين (DSCR) الدنيا ${c.dscrMin.toFixed(2)}× مريحة فوق الحد الأدنى المعتمد (${o.criteria.dscrMin.toFixed(2)}×) — مساحة أمان جيدة لصدمات الإيراد أو أسعار الفائدة.`,
      `Minimum DSCR of ${c.dscrMin.toFixed(2)}× sits comfortably above the approved minimum (${o.criteria.dscrMin.toFixed(2)}×) — good cushion against revenue or rate shocks.`));
  }
  if(type==='income' && isFinite(c.yieldOnCost)){
    const refNiy = USE_TYPES[o.meta.useType] ? USE_TYPES[o.meta.useType].niy : null;
    if(refNiy!=null && (c.yieldOnCost - refNiy) >= 0.01){
      strengths.push(T(`عائد التكلفة (Yield on Cost) ${fmtPct(c.yieldOnCost)} أعلى من المعيار المرجعي لنوع الاستخدام (${fmtPct(refNiy)}) — فارق تسعير إيجابي (Spread) لصالح الفرصة.`,
        `Yield on Cost of ${fmtPct(c.yieldOnCost)} beats the use-type benchmark NIY (${fmtPct(refNiy)}) — a positive pricing spread in the opportunity's favor.`));
    }
  }
  if(o.financing.ltc>0 && o.financing.ltc<=0.50){
    strengths.push(T(`رافعة مالية محافظة (LTC ${fmtPct(o.financing.ltc)}) — مخاطرة تمويلية منخفضة نسبياً، ومساحة للتفاوض على رفع الرافعة إن رغب الصندوق (انظر نقاط التفاوض).`,
      `Conservative leverage (LTC ${fmtPct(o.financing.ltc)}) — relatively low financing risk, with room to negotiate higher leverage if the fund wants it (see negotiation points).`));
  }
  if(type==='income' && o.income.tenantConc!=null && o.income.tenantConc<=0.15){
    strengths.push(T(`تركّز مستأجرين منخفض (${fmtPct(o.income.tenantConc)} لأكبر مستأجر) — مخاطرة إخلاء/تفاوض محدودة مقارنة بمبنى ذي مستأجر مهيمن.`,
      `Low tenant concentration (${fmtPct(o.income.tenantConc)} for the largest tenant) — limited vacancy/renegotiation risk compared to a building with a dominant tenant.`));
  }
  if(type==='income' && o.income.wale!=null && o.income.wale>=5){
    strengths.push(T(`متوسط العمر المتبقي للعقود (WALE) ${o.income.wale.toFixed(1)} سنة — دخل مؤجَّر مستقر نسبياً على المدى المتوسط.`,
      `Weighted Average Lease Expiry (WALE) of ${o.income.wale.toFixed(1)} years — relatively stable leased income over the medium term.`));
  }
  if(isFinite(c.MOIC) && c.MOIC>=2){
    strengths.push(T(`مضاعف رأس المال (MOIC) ${c.MOIC.toFixed(2)}× — مضاعفة رأس المال المستثمر مرتين أو أكثر على مدى عمر الفرصة.`,
      `Equity Multiple (MOIC) of ${c.MOIC.toFixed(2)}× — invested capital doubles or more over the opportunity's life.`));
  }
  if(!strengths.length){
    strengths.push(T('لا توجد نقاط قوة بارزة تتجاوز الحد الأدنى بهامش كبير حالياً — الفرصة قريبة من عتبات القبول دون هامش أمان إضافي واضح.','No standout strengths clear the minimum thresholds by a wide margin right now — the opportunity sits close to the acceptance thresholds without a clear extra safety margin.'));
  }

  // ---- نقاط التفاوض (مبنية على تحليل الحساسية + هيكل التكلفة/التمويل الفعلي) ----
  let maxImpact = null;
  try{
    sensitivityRows(o).forEach(s=>{
      const impact = Math.max(Math.abs((s.up||0)-(s.base||0)), Math.abs((s.down||0)-(s.base||0)));
      if(isFinite(impact) && (!maxImpact || impact>maxImpact.impact)) maxImpact = {label:s.label, impact};
    });
  }catch(e){ /* تحليل الحساسية قد يفشل لمدخلات ناقصة جداً — نتجاهله بأمان هنا فقط */ }
  if(maxImpact && maxImpact.impact>0.005){
    negotiations.push(T(`أكثر متغيّر يؤثر على العائد حسب تحليل الحساسية هو "${maxImpact.label}" (فرق حتى ${(maxImpact.impact*100).toFixed(1)} نقطة IRR) — هذا أول بند يستحق التركيز عليه في التفاوض قبل أي بند آخر.`,
      `The variable with the largest sensitivity impact on IRR is "${maxImpact.label}" (up to ${(maxImpact.impact*100).toFixed(1)} pts IRR swing) — this is the first item worth focusing negotiation on.`));
  }
  if(c.TPC>0 && c.landCost>0){
    const landSharePct = c.landCost/c.TPC;
    if(landSharePct>=0.35){
      negotiations.push(T(`تكلفة الأرض تمثّل ${fmtPct(landSharePct)} من إجمالي تكلفة المشروع (TPC) — حصة مرتفعة نسبياً، ما يجعلها أولوية تفاوضية مع البائع (خصم سعري مباشر، سداد مؤجل لجزء من الثمن، أو ربط جزء منه بأداء المشروع).`,
        `Land cost is ${fmtPct(landSharePct)} of Total Project Cost (TPC) — a relatively high share, making it a priority negotiation point with the seller (a direct price discount, deferred payment on part of the price, or tying part of it to project performance).`));
    }
  }
  if(o.financing.ltc>0 && o.financing.margin>=0.03){
    negotiations.push(T(`هامش البنك الحالي (${fmtPct(o.financing.margin)} فوق SAIBOR) في النطاق الأعلى نسبياً — يستحق طرح التمويل على أكثر من بنك للمنافسة، خصوصاً مع مؤشرات تغطية الدين الحالية.`,
      `The current bank margin (${fmtPct(o.financing.margin)} over SAIBOR) is on the higher side — worth shopping the financing across multiple banks, especially given the current debt coverage metrics.`));
  }
  if(o.financing.ltc>0 && o.financing.ltc<0.55 && type!=='landbank' && (c.dscrMin==null || !isFinite(c.dscrMin) || c.dscrMin >= (o.criteria.dscrMin||1.2)+0.5)){
    negotiations.push(T(`نسبة التمويل بالدين الحالية (LTC ${fmtPct(o.financing.ltc)}) محافظة، وتغطية خدمة الدين تتحمّل على الأرجح رافعة أعلى — فرصة للتفاوض مع البنك على رفع LTC أو تخفيض الهامش مقابل نفس مستوى المخاطرة المُقدَّرة.`,
      `The current LTC (${fmtPct(o.financing.ltc)}) is conservative, and debt coverage likely tolerates more leverage — an opportunity to negotiate a higher LTC or a lower margin for the same estimated risk level.`));
  }
  if(type!=='landbank' && o.financing.ltc>0 && (o.financing.amortType||'interest_only')==='interest_only'){
    negotiations.push(T('هيكل القرض الحالي "فوائد فقط ثم بالون كامل" يحمّل كل مخاطرة سداد أصل الدين على سنة الخروج — يستحق التفاوض مع البنك على جدول استهلاك جزئي (Partial Amortization) لتخفيف حجم البالون، أو تخفيض الهامش مقابل قبول هذا الخطر.',
      'The current "interest-only / full balloon" loan structure loads all principal-repayment risk onto the exit year — worth negotiating a partial amortization schedule with the bank to reduce the balloon size, or a lower margin in exchange for accepting this risk.'));
  }
  const exitCostPct = (o.exitCosts.broker||0)+(o.exitCosts.legal||0)+(o.exitCosts.rett||0)+(o.exitCosts.exitFee||0)+(o.fees.disposition||0);
  if(type!=='landbank' && exitCostPct>=0.08){
    negotiations.push(T(`إجمالي تكاليف التصرف عند الخروج (سمسرة + قانونية + RETT + رسوم تصرف) ${fmtPct(exitCostPct)} من قيمة البيع — عبء مرتفع نسبياً، يستحق التفاوض على تخفيض عمولة السمسرة أو دراسة قنوات بيع مباشرة تقلّل الوسطاء.`,
      `Total exit/disposition costs (broker + legal + RETT + disposition fee) are ${fmtPct(exitCostPct)} of sale value — a relatively heavy load, worth negotiating down the brokerage commission or exploring direct sale channels that reduce intermediaries.`));
  }
  if(isFinite(c.feesPctOfTPC) && c.feesPctOfTPC>=0.06){
    negotiations.push(T(`إجمالي رسوم الصندوق ${fmtPct(c.feesPctOfTPC)} من TPC — يستحق مراجعة هيكل الرسوم مع مدير الصندوق (خصوصاً الرسوم المتكررة كإدارة الصندوق وإدارة الأصول) قبل الإغلاق النهائي.`,
      `Total fund-side fees are ${fmtPct(c.feesPctOfTPC)} of TPC — worth revisiting the fee structure with the fund manager (especially recurring fees like management and asset management fees) before final close.`));
  }
  if(c.basementCostAmt>0 && (c.basementLevels||0)>=2){
    negotiations.push(T('علاوة تكلفة البدروم مرتفعة نسبياً في الافتراضات الحالية — يستحق التفاوض مع المقاول على طريقة تنفيذ بديلة (Top-down أو جدار حجز Diaphragm Wall) قد تخفّض العلاوة الفعلية.',
      'The basement cost premium is relatively high in the current assumptions — worth negotiating with the contractor over an alternative construction method (top-down or diaphragm wall) that may lower the actual premium.'));
  }
  if(!negotiations.length){
    negotiations.push(T('لا توجد نقاط تفاوض بارزة تتجاوز العتبات المعتادة حالياً حسب المدخلات المُدرجة.','No standout negotiation points clear the usual thresholds right now based on the entered inputs.'));
  }

  return { strengths, negotiations };
}

/* =========================================================================
   أفكار تحسين القيمة — Value Enhancer Ideas (استشارية، تحتاج مراجعة هندسية/تنظيمية)
   ========================================================================= */
function valueEnhancerIdeas(o){
  const type = o.meta.oppType;
  const ideas = [];
  if(type==='income' || type==='development'){
    ideas.push(T('إضافة بلكونات/تراسات مكشوفة للوحدات — في عدد من الأنظمة البلدية لا تُحسب (أو تُحسب جزئياً فقط) ضمن معامل البناء الأساسي (FAR)، وترفع القيمة التسويقية دون استهلاك حق بناء كامل — استخدم حقل "مساحات معفاة تقديرية" في خطوة الأرض لحساب الأثر المحتمل تقديرياً، بعد تأكيد النسبة الفعلية من كود البناء المحلي.',
      'Add balconies/open terraces to the units — a number of municipal codes do not count them (or only partially) toward the base building ratio (FAR), raising marketable value without consuming full built-up rights — use the "estimated exempt areas" field in the land step to estimate the potential impact, after confirming the actual percentage from the local building code.'));
    ideas.push(T('استغلال السطح (Roof Utilization) — غرف خدمات مؤجرة، أو مساحات لوحات إعلانية/معدات اتصالات كدخل إضافي هامشي منخفض التكلفة.','Roof utilization — leased utility rooms, or billboard/telecom-equipment space as low-cost incremental income.'));
    ideas.push(T('مراجعة مزيج الوحدات (Unit/Tenant Mix) لصالح الأحجام أو الأنشطة الأعلى طلباً محلياً، بما يرفع متوسط الإيجار أو سعر البيع للمتر.','Review the unit/tenant mix in favor of sizes or activities with higher local demand, raising the average rent or per-sqm sale price.'));
  }
  ideas.push(T('التفاوض على سداد مؤجّل لجزء من ثمن الأرض (Deferred Land Payment) لتخفيف رأس المال المبدئي المطلوب ورفع Equity IRR.','Negotiate deferred payment for part of the land price to reduce required upfront capital and raise Equity IRR.'));
  ideas.push(T('دراسة استراتيجية خروج مختلطة (بيع جزئي + تأجير الباقي) لتحسين التوازن بين السيولة الفورية والعائد المتكرر طويل الأجل.','Study a mixed exit strategy (partial sale + leasing the rest) to improve the balance between immediate liquidity and long-term recurring return.'));
  if(type==='development'){
    ideas.push(T('تسريع الجدول الإنشائي (مقاول/طريقة بناء أسرع) لتقليل فترة رسملة التمويل ورفع IRR غير المموّل (Project IRR).','Accelerate the construction schedule (contractor/faster build method) to shorten the interest-capitalization period and raise the unlevered IRR (Project IRR).'));
  }
  if(type==='landbank'){
    ideas.push(T('متابعة التغييرات التنظيمية/التصنيفية المرتقبة (Zoning) في المنطقة — أي ترقية تصنيف تزيد القيمة السوقية جوهرياً دون أي تكلفة تنموية إضافية.','Track upcoming zoning changes in the area — any zoning upgrade substantially raises market value with no additional development cost.'));
    ideas.push(T('دراسة تقسيم الأرض (Subdivision) لبيعها على قطع أصغر بسعر متر أعلى من البيع كقطعة واحدة، إن سمح النظام العمراني.','Study subdividing the land to sell it as smaller parcels at a higher per-sqm price than selling it as one piece, if the urban planning code allows it.'));
  }
  return ideas;
}

/* =========================================================================
   التوصيات الاستثمارية — Scenario Optimizer (بحث شبكي على عدة روافع مالية)
   يحترم الحد الأدنى لـ DSCR كقيد أساسي، ولا يقترح أي تعديل على حقوق البناء
   النظامية — فقط روافع مالية/تسعيرية ضمن تحكم الفريق.
   ========================================================================= */
function runOptimizer(o){
  const base = compute(o, 'base');
  const isDev = o.meta.oppType==='development';
  const ltcOptions = [o.financing.ltc, 0.55, 0.60, 0.65, 0.70].filter((v,i,a)=>a.indexOf(v)===i);
  const landDeltaOptions = [0, -0.05, -0.10];
  const priceDeltaOptions = [0, 0.03, 0.05];
  const candidates = [{ ltc:o.financing.ltc, landD:0, priceD:0, irr:base.equityIRR, moic:base.MOIC, dscr:base.dscrMin }];
  ltcOptions.forEach(ltc=>{
    landDeltaOptions.forEach(landD=>{
      priceDeltaOptions.forEach(priceD=>{
        if(ltc===o.financing.ltc && landD===0 && priceD===0) return; // نفس الوضع الحالي
        const clone = JSON.parse(JSON.stringify(o));
        clone.financing.ltc = Math.min(0.80, Math.max(0.30, ltc));
        clone.land.price = clone.land.price * (1+landD);
        if(isDev) clone.development.salePrice *= (1+priceD);
        else clone.income.rent *= (1+priceD);
        let cc;
        try{ cc = compute(clone, 'base'); }catch(e){ return; }
        if(!isFinite(cc.equityIRR)) return;
        const dscrOk = cc.dscrMin==null || cc.dscrMin >= (o.criteria.dscrMin||0);
        if(!dscrOk) return;
        candidates.push({ ltc:clone.financing.ltc, landD, priceD, irr:cc.equityIRR, moic:cc.MOIC, dscr:cc.dscrMin });
      });
    });
  });
  candidates.sort((a,b)=>b.irr-a.irr);
  return { base, best: candidates[0]||null, triedCount: candidates.length };
}

/* =========================================================================
   واجهة الإدخال — Field builder helpers
   ========================================================================= */
// نجمة حمراء صغيرة بجانب تسمية أي حقل "ضروري" (opts.required=true) — تشير إلى أن هذا
// الحقل يمس الحساب أو النسب مباشرة، ولم يعد له قيمة افتراضية جاهزة (صُفِّر عمداً — راجع
// blankOpportunity أعلاه) بل يجب على المستخدم تعبئته بنفسه حسب معطيات المشروع الفعلية.
function reqStar(opts){
  return opts && opts.required
    ? `<span class="req-star" title="${T('حقل ضروري — يؤثر مباشرة في الحساب/النسب','Required field — directly affects the calculation/ratios')}">*</span>`
    : '';
}
const F = {
  num(path,label,labelEn,val,opts={}){
    return `<div class="field ${opts.span2?'span2':''} ${opts.required?'is-required':''}"><label><span>${T(label,labelEn||label)}${reqStar(opts)}</span>${LANG==='ar'&&labelEn?`<span class="en">${labelEn}</span>`:''}</label>
      <div class="suffix-wrap"><input type="number" name="${path}" value="${val==null?'':val}" step="${opts.step||'any'}"
        ${opts.min!=null?'min="'+opts.min+'"':''} ${opts.max!=null?'max="'+opts.max+'"':''}>
        ${opts.suffix?'<span class="suffix">'+opts.suffix+'</span>':''}</div>
      ${opts.hint?'<div class="hint">'+opts.hint+'</div>':''}</div>`;
  },
  pct(path,label,labelEn,val,opts={}){
    return `<div class="field ${opts.span2?'span2':''} ${opts.required?'is-required':''}"><label><span>${T(label,labelEn||label)}${reqStar(opts)}</span>${LANG==='ar'&&labelEn?`<span class="en">${labelEn}</span>`:''}</label>
      <div class="suffix-wrap"><input type="number" data-pct="1" name="${path}" value="${h16EditFields.has(path) && !Number.isFinite(val) ? '' : (val*100).toFixed(opts.dec==null?2:opts.dec)}" step="${opts.step||'0.1'}">
        <span class="suffix">%</span></div>
      ${opts.hint?'<div class="hint">'+opts.hint+'</div>':''}</div>`;
  },
  select(path,label,labelEn,val,options,opts={}){
    // options: array of [label,value]
    const opts_html = options.map(([lab,v])=>`<option value="${esc(v)}" ${String(v)===String(val)?'selected':''}>${lab}</option>`).join('');
    return `<div class="field ${opts.span2?'span2':''}"><label><span>${T(label,labelEn||label)}</span>${LANG==='ar'&&labelEn?`<span class="en">${labelEn}</span>`:''}</label>
      <select name="${path}" ${opts.isInt?'data-int="1"':''} ${opts.rerender?'data-rerender="1"':''}>${opts_html}</select>
      ${opts.hint?'<div class="hint">'+opts.hint+'</div>':''}</div>`;
  },
  text(path,label,labelEn,val,opts={}){
    return `<div class="field ${opts.span2?'span2':''}"><label><span>${T(label,labelEn||label)}</span>${LANG==='ar'&&labelEn?`<span class="en">${labelEn}</span>`:''}</label>
      <input type="text" name="${path}" value="${esc(val||'')}" placeholder="${opts.placeholder||''}">
      ${opts.hint?'<div class="hint">'+opts.hint+'</div>':''}</div>`;
  },
  textarea(path,label,labelEn,val,opts={}){
    return `<div class="field span2"><label><span>${T(label,labelEn||label)}</span>${LANG==='ar'&&labelEn?`<span class="en">${labelEn}</span>`:''}</label>
      <textarea name="${path}" placeholder="${opts.placeholder||''}">${esc(val||'')}</textarea></div>`;
  },
  checkbox(path,label,labelEn,val,opts={}){
    return `<div class="field"><label><span>${T(label,labelEn||label)}</span>${LANG==='ar'&&labelEn?`<span class="en">${labelEn}</span>`:''}</label>
      <select name="${path}" data-bool="1" ${opts.rerender?'data-rerender="1"':''}><option value="true" ${val?'selected':''}>${T('نعم — Yes','Yes')}</option><option value="false" ${!val?'selected':''}>${T('لا — No','No')}</option></select></div>`;
  }
};

// حقول "البيع المباشر" (تمييز مشترٍ كاش عن مشترٍ بتمويل عقاري بنكي) — مشتركة بين خطوة التطوير (بيع عادي
// غير على الخارطة) وخطوة الدخل (استراتيجية مختلطة)، حيثما وُجدت نسبة بيع فعلية لمشترين.
function directSaleFieldsHtml(d){
  const ds = d.strategy.directSale||{bankFinancedPct:0, collectionLagYears:1};
  return `
    <p class="step-sub" style="margin-top:16px;">${T('البيع المباشر — كاش أم تمويل بنكي؟','Direct Sale — Cash or Bank-Financed?')}</p>
    <div class="grid3">
      ${F.pct('strategy.directSale.bankFinancedPct','نسبة المشترين بتمويل عقاري بنكي','Bank-financed buyers %', ds.bankFinancedPct, {dec:0, rerender:true, hint:'الباقي (١٠٠٪ - النسبة) يُفترض تحصيله كاش فور التعاقد. صفر = كل المشترين كاش (السلوك السابق دون تغيير)'})}
      ${ds.bankFinancedPct>0? F.num('strategy.directSale.collectionLagYears','تأخير تحصيل حصة التمويل البنكي','Collection lag (bank-financed portion)', ds.collectionLagYears, {suffix:'سنة', hint:'الفارق الزمني الفعلي بين التعاقد وتحويل مبلغ التمويل من البنك للمطوّر (عادة أشهر — يُقرَّب هنا لأقرب سنة كاملة لتوافق نموذج التدفقات السنوي)'}) : ''}
    </div>
    <p class="note" style="margin-top:8px;">${T('عند التفعيل: تُحسم حصة المشترين بالتمويل البنكي (من صافي عائد البيع فقط) من سنة الخروج وتُضاف كدفعة منفصلة بعد التأخير المحدد — يُبرز أثر بطء إجراءات التمويل البنكي على IRR (لا على مضاعف رأس المال الإجمالي MOIC، الذي يبقى كما هو لأن إجمالي المبلغ المُحصَّل لا يتغيّر، فقط توقيته). معطَّلة افتراضياً (٠٪) — لا تأثير على أي فرصة موجودة ما لم تُفعَّل صراحةً.','When enabled: the bank-financed buyers\' share (of net sale proceeds only) is deducted from the exit year and added as a separate payment after the specified lag — this highlights the effect of slow bank financing procedures on IRR (not on total MOIC, which is unchanged since the total amount collected does not change, only its timing). Disabled by default (0%) — no effect on any existing opportunity unless explicitly enabled.')}</p>`;
}

const OPP_TYPE_INFO = {
  income:      { ic:'🏢', t:'دخل تأجيري', en:'Income-Generating', d:'إيجار مستقر — NIY, إشغال, WALE' },
  development: { ic:'🏗️', t:'تطوير وبيع', en:'Development / Capital Growth', d:'IRR, بيع/تأجير, هامش تطوير' },
  landbank:    { ic:'🗺️', t:'بنك الأراضي', en:'Land Banking', d:'تثمين، تغيير تصنيف، أعلى استخدام' },
};

function siteSelectHtml(path,label,labelEn,key,val){
  const opts = SITE_FACTORS[key].map((o,i)=>[`${o[0]} — ×${o[1].toFixed(2)}`, i]);
  return F.select(path,label,labelEn,val||0,opts,{isInt:true});
}

/* =========================================================================
   خطوات المعالج — Wizard steps
   ========================================================================= */
const STEPS = [
  { t:'الهوية والموقع', en:'Identity & Location' },
  { t:'الأرض والأنظمة البلدية', en:'Land & Building Regs' },
  { t:'عوامل الموقع الفيزيائية', en:'Site Physical Factors' },
  { t:'نوع الاستخدام الرئيسي', en:'Primary Use Type' },
  { t:'الإيراد والخروج', en:'Revenue & Exit' },
  { t:'الاكتتاب والمستثمرون', en:'Subscription & Investors' },
  { t:'اقتصاديات الصندوق', en:'Fund Economics' },
  { t:'رسوم الصندوق', en:'Fund Fees' },
  { t:'التمويل وتكلفة رأس المال', en:'Financing & WACC' },
  { t:'معايير القبول', en:'IC Criteria' },
  { t:'شروط الإغلاق والعناية الواجبة', en:'Closing Conditions & DD' },
  { t:'المراجعة والحفظ', en:'Review & Save' },
];

const _wizardStepExtraHooks = {}; // { [stepIndex]: [fn(d), ...] } — يُلحَق ناتجها بنهاية حقول تلك الخطوة، دون تعديل أي خطوة موجودة.
function registerWizardStepExtra(stepIndex, fn){ (_wizardStepExtraHooks[stepIndex] = _wizardStepExtraHooks[stepIndex]||[]).push(fn); }
function renderStepFields(idx, d){
  const core = renderStepFieldsCore(idx, d);
  const extra = (_wizardStepExtraHooks[idx]||[]).map(fn=>{ try{ return fn(d)||''; }catch(e){ console.error('wizard step extension error:', e); return ''; } }).join('');
  return core + extra;
}
function renderStepFieldsCore(idx, d){
  switch(idx){
    case 0: return `
      <div class="chooser" style="margin-bottom:20px;">
        ${Object.entries(OPP_TYPE_INFO).map(([k,info])=>`
          <div class="opt ${d.meta.oppType===k?'sel':''}" data-action="choose" data-path="meta.oppType" data-value="${k}">
            <div class="ic">${info.ic}</div><div class="t">${info.t}</div><div class="d">${info.en}</div>
          </div>`).join('')}
      </div>
      <div class="grid2">
        ${F.text('meta.name','اسم الفرصة / المشروع','Opportunity name', d.meta.name, {placeholder:'مثال: برج مختلط — حي الهدا'})}
        ${F.select('meta.city','المدينة','City', d.meta.city, CITIES.map(c=>[c,c]))}
        ${F.text('meta.neighborhood','الحي / الموقع','District', d.meta.neighborhood, {placeholder:'مثال: الهدا'})}
        ${F.select('meta.tier','فئة الحي (Tier)','Tier', d.meta.tier, Object.keys(TIERS).map(k=>[`${k} — ×${TIERS[k].toFixed(2)}`,k]))}
      </div>`;
    case 1: return `
      <div class="grid3">
        ${F.num('land.area','مساحة الأرض','Land area', d.land.area, {required:true, suffix:'م²', min:0})}
        ${F.num('land.price','سعر شراء المتر','Price / m²', d.land.price, {required:true, suffix:'ر.س/م²', min:0})}
        ${F.num('land.far','معامل البناء (FAR)','FAR', d.land.far, {required:true, suffix:'×', step:0.1, hint:'سكني 1.5-3× · تجاري 4-6×'})}
        ${F.pct('land.bar','نسبة التغطية (BAR)','BAR', d.land.bar, {required:true, dec:0})}
        ${F.num('land.floorsAllowed','عدد الأدوار المسموحة','Floors allowed', d.land.floorsAllowed, {suffix:'دور'})}
        ${F.num('land.basements','عدد البدرومات','Basements', d.land.basements, {required:true, suffix:'بدروم'})}
        ${F.num('land.floorHeight','ارتفاع الدور','Floor height', d.land.floorHeight, {required:true, suffix:'م', step:0.1, hint:'المرجع القياسي 3.6م — أي زيادة تُحمَّل علاوة تكلفة ارتفاع أدناه'})}
        ${F.pct('land.setbacks','الارتدادات (Setbacks)','Setbacks', d.land.setbacks, {dec:0})}
        ${F.pct('land.bonusAreaPct','مساحات معفاة تقديرية (بلكونات/أسطح)','Exempt bonus area %', d.land.bonusAreaPct, {dec:0, hint:'تقديري - أكد النسبة من كود البلدية المحلي. معلوماتي فقط ولا يدخل في حسابات TPC/GFA الأساسية.'})}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('علاوات التكلفة الإنشائية للارتفاع والانخفاض — تُحمَّل تلقائياً على تكلفة البناء (Hard Cost) بحسب ارتفاع الدور وعمق البدرومات','Height & depth construction cost premiums — automatically loaded onto build cost (Hard Cost) based on floor height and basement depth')}</p>
      <div class="grid3">
        ${F.pct('land.floorHeightPremiumPct','علاوة الارتفاع (لكل متر زيادة عن 3.6م)','Height premium (per extra meter over 3.6m)', d.land.floorHeightPremiumPct, {required:true, dec:0, hint:'ترفع تكلفة البناء/م² للأدوار الأعلى من المرجع القياسي (هيكل/واجهات/مصاعد أثقل)'})}
        ${F.pct('land.basementCostPremiumPct','علاوة تكلفة البدروم الأول','1st basement cost premium', d.land.basementCostPremiumPct, {required:true, dec:0, hint:'فوق تكلفة البناء العادية للمتر — حفر، دعم جوانب، عزل مائي، خفض منسوب المياه'})}
        ${F.pct('land.basementDepthEscalationPct','تصاعد العلاوة لكل بدروم أعمق','Escalation per deeper level', d.land.basementDepthEscalationPct, {required:true, dec:0, hint:'يُضاف فوق علاوة البدروم الأول عن كل مستوى إضافي أعمق (2، 3...)'})}
      </div>
      ${d.meta.oppType!=='landbank'? `
      <p class="step-sub" style="margin-top:16px;">${T('نطاق التطوير — يحدد ما إذا كانت التكلفة تشمل البنية التحتية، الفوقية، أو كلاهما','Development scope — determines whether the cost includes infrastructure, vertical construction, or both')}</p>
      <div class="grid3">
        ${F.select('development.scopeType','نطاق التطوير','Development scope', d.development.scopeType,
          [['بنية تحتية وفوقية (Full Turnkey)','both'],['بنية فوقية فقط (Vertical Only — أرض مخدومة مسبقاً)','vertical_only']]
          .concat(d.meta.oppType==='development'? [['بنية تحتية فقط (Infra Only — أراضٍ مخدومة للبيع)','infra_only']] : []),
          {rerender:true, span2:true})}
        ${d.development.scopeType!=='vertical_only'? F.num('development.infraCostPerSqm','تكلفة البنية التحتية للمتر','Infra cost / m² (land)', d.development.infraCostPerSqm, {required:true, suffix:'ر.س/م²', hint:'طرق، شبكات، تسوية أرض'}) : ''}
      </div>
      ${d.development.scopeType==='infra_only'? `
      <p class="step-sub" style="margin-top:16px;">${T('تقسيم الأراضي (Land Subdivision) — بيع القطع على مراحل متعددة عبر سنوات بدل بيعة واحدة','Land Subdivision — sell plots across multiple phases over years instead of a single sale')}</p>
      <div class="grid3">
        ${F.checkbox('subdivision.phasedAbsorption','تفعيل البيع على مراحل (امتصاص تدريجي)','Enable phased sale (gradual absorption)', d.subdivision.phasedAbsorption, {rerender:true})}
      </div>
      <p class="hint">${T('لو معطّل، تُباع كل الأرض المخدَّمة دفعة واحدة عند نهاية مدة التشغيل (كما في نطاق "بنية تحتية فقط" العادي).','If disabled, the entire serviced land sells in one lump sum at the end of the operation period (the standard "Infra Only" behavior).')}</p>
      ${d.subdivision.phasedAbsorption? `
      <div class="grid3">
        ${F.num('subdivision.absorptionYears','عدد سنوات الامتصاص (عدد الشرائح)','Absorption years (number of tranches)', d.subdivision.absorptionYears, {suffix:'سنة'})}
        ${F.select('subdivision.curve','منحنى الامتصاص','Absorption curve', d.subdivision.curve, [
          ['متساوٍ كل سنة (Even)','even'],
          ['أسرع في البداية (Front-Loaded)','front_loaded'],
          ['أبطأ في البداية (Back-Loaded)','back_loaded'],
        ], {hint:T('يوزّع نسبة القطع المُباعة كل سنة — الأسرع في البداية يحسّن IRR (تدفق نقدي أبكر) حتى لو كان إجمالي الإيراد الاسمي أقل قليلاً.','Distributes the share of plots sold each year — front-loaded improves IRR (earlier cash return) even if total nominal revenue is slightly lower.')})}
        ${F.pct('subdivision.priceEscalationAnnual','تصاعد سعر البيع بين الشرائح (سنوياً)','Sale price escalation between tranches (annual)', d.subdivision.priceEscalationAnnual, {dec:1, hint:'الشرائح اللاحقة تُباع بسعر أعلى (تحسّن السوق/تكامل البنية التحتية)'})}
      </div>
      <p class="note" style="margin-top:8px;">${T('سداد الدين هنا يتم بآلية "تحرير رهن تناسبي": كل شريحة مباعة تُسدِّد حصتها النسبية من الدين الأصلي — بدل أنماط السداد الثلاثة المعتادة (فوائد فقط/استهلاك جزئي/استهلاك كامل) التي لا تنطبق على هذا الهيكل.','Debt here is repaid via a proportional "release-price" mechanism: each sold tranche retires its proportional share of the original debt — instead of the usual three repayment types (interest-only/partial/full amortization), which do not apply to this structure.')}</p>`:''}`:''}`:''}`;
    case 2: return `
      <p class="step-sub" style="margin-top:-8px;">${T('تُضرب هذه المعاملات معاً لتكوين معامل الموقع الإجمالي — تؤثر مباشرة على تكلفة البناء (Hard Cost)','These factors multiply together to form the overall site factor — they directly affect the construction cost (Hard Cost)')}</p>
      <div class="grid2">
        ${siteSelectHtml('site.soil','نوع التربة / قدرة التحمل','Soil bearing', 'soil', d.site.soil)}
        ${siteSelectHtml('site.water','منسوب المياه الجوفية','Groundwater', 'water', d.site.water)}
        ${siteSelectHtml('site.tower','علاوة الأبراج','Tower premium', 'tower', d.site.tower)}
        ${siteSelectHtml('site.topo','التضاريس / الميول','Topography', 'topo', d.site.topo)}
        ${siteSelectHtml('site.infra','جاهزية البنية التحتية','Infrastructure', 'infra', d.site.infra)}
      </div>`;
    case 3: return `
      <div class="grid2">
        ${F.select('meta.useType','نوع الاستخدام الرئيسي','Primary use', d.meta.useType, Object.keys(USE_TYPES).map(k=>[`${k} — ×${USE_TYPES[k].mult.toFixed(2)}`,k]), {rerender:true, span2:true})}
      </div>
      <div class="livebox" style="margin-top:8px;">
        <div class="lt">${T('مرجع السوق للاستخدام المختار','Reference market yield for the selected use')} — Reference market yield</div>
        <div class="lg">
          <div class="li">${T('معامل التكلفة','Cost Factor')}<b>${'×'+USE_TYPES[d.meta.useType].mult.toFixed(2)}</b></div>
          <div class="li">${T('NIY المرجعي','Benchmark NIY')}<b>${USE_TYPES[d.meta.useType].niy!=null? fmtPct(USE_TYPES[d.meta.useType].niy):'—'}</b></div>
        </div>
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('ضريبة القيمة المضافة (VAT)','Value-Added Tax (VAT)')}</p>
      <div class="grid3">
        ${F.checkbox('vat.enabled','احتساب أثر ضريبة القيمة المضافة؟','Account for VAT impact?', d.vat.enabled, {rerender:true})}
        ${d.vat.enabled? F.pct('vat.ratePct','النسبة الأساسية','Standard rate', d.vat.ratePct, {dec:0}) : ''}
      </div>
      ${d.vat.enabled? `<p class="note" style="margin-top:8px;">${isResidentialUseType(d.meta.useType)?
        T('نوع الاستخدام المختار سكني — معفى من ضريبة القيمة المضافة (والبيع السكني الأول خاضع لضريبة التصرفات العقارية 5% بدلاً منها). المؤجِّر المعفى لا يسترد ضريبة المدخلات على مصاريف التشغيل، فتُضاف كتكلفة إضافية حقيقية تُخصم من صافي الدخل التشغيلي (NOI) — يظهر أثرها في قائمة الدخل.','The selected use type is residential — exempt from VAT (and first residential sale is subject to a 5% real estate transaction tax instead). An exempt landlord cannot recover input VAT on operating expenses, so it is added as a real additional cost deducted from NOI — its impact appears in the P&L.')
        : T('نوع الاستخدام المختار خاضع للنسبة الأساسية — تُحصَّل الضريبة فوق الإيجار من المستأجر وتُورَّد للجهة الضريبية، وهي محايدة على صافي دخل المؤجِّر (بافتراض تسجيل ضريبي واسترداد كامل لضريبة المدخلات) فلا تُخصم من NOI — تظهر فقط كبند إفصاحي تقديري في قائمة الدخل والتصدير.','The selected use type is subject to the standard rate — VAT is collected on top of rent from the tenant and remitted to the tax authority; it is neutral to the landlord\'s net income (assuming VAT registration and full input tax recovery) and is not deducted from NOI — it appears only as an estimated disclosure line in the P&L and export.')}</p>` : ''}
      ${d.meta.oppType==='income'? `
      <p class="step-sub" style="margin-top:16px;">${T('الفئة الفرعية للأصل (اختياري) — تُظهر مدخلات متخصصة حسب طبيعة النشاط','Asset sub-class (optional) — shows specialized inputs based on the activity type')}</p>
      <div class="grid2">
        ${F.select('income.assetClass','الفئة الفرعية للأصل','Asset sub-class', d.income.assetClass, Object.entries(ASSET_CLASSES).map(([k,v])=>[`${v.t} — ${v.en}`,k]), {rerender:true, span2:true})}
      </div>`:''}`;
    case 4: {
      const cb = d.development.costBreakdown;
      const sumCB = (cb.structure||0)+(cb.mep||0)+(cb.finishes||0)+(cb.external||0)+(cb.fees||0);
      const costBreakdownHtml = `
        <p class="step-sub" style="margin-top:16px;">${T('توزيع التكلفة الإنشائية','Construction cost breakdown')} (Cost Breakdown) ${T('ونسبة الطوارئ','and contingency ratio')}</p>
        <div class="grid3">
          ${F.pct('development.costBreakdown.structure','الهيكل الإنشائي','Structure', cb.structure, {dec:0})}
          ${F.pct('development.costBreakdown.mep','الأعمال الكهروميكانيكية','MEP', cb.mep, {dec:0})}
          ${F.pct('development.costBreakdown.finishes','التشطيبات','Finishes', cb.finishes, {dec:0})}
          ${F.pct('development.costBreakdown.external','الأعمال الخارجية','External works', cb.external, {dec:0})}
          ${F.pct('development.costBreakdown.fees','رسوم استشارية وإشراف','Fees/Supervision', cb.fees, {dec:0})}
          ${F.pct('development.contingency','نسبة الطوارئ (Contingency)','Contingency', d.development.contingency, {required:true, dec:0})}
        </div>
        <div class="livebox"><div class="lt">${T('تحقق المجموع (بدون الطوارئ)','Sum check (excluding contingency)')} — Sum check</div>
          <div class="li">${T('مجموع النسب','Sum of percentages')}: <b class="num" style="display:inline">${fmtPct(sumCB,0)}</b> ${Math.abs(sumCB-1)<0.005?'✅':'⚠️ '+T('يجب أن يساوي 100%','must equal 100%')}</div>
        </div>`;
      if(d.meta.oppType==='income'){
        const ac = d.income.assetClass||'عام';
        const isHosp = ac==='hospitality';
        const isNNN = ac==='gas_station' || ac==='qsr_pharmacy';
        const holdStrategy = d.income.holdStrategy||'exit_sale';
        const rf = d.income.refinance;
        const revenueFieldsHtml = isHosp ? `
          <div class="grid3">
            ${F.num('income.hospitality.adr','متوسط سعر الغرفة (ADR)','ADR', d.income.hospitality.adr, {required:true, suffix:'ر.س/ليلة'})}
            ${F.num('income.hospitality.keys','عدد الغرف (Keys)','Keys', d.income.hospitality.keys, {required:true, suffix:'غرفة'})}
            ${F.pct('income.occupancy','نسبة الإشغال الفندقي','Hotel occupancy', d.income.occupancy, {required:true, dec:0})}
            ${F.pct('income.hospitality.gopMargin','هامش الربح التشغيلي (GOP)','GOP margin', d.income.hospitality.gopMargin, {required:true, dec:0, hint:'الهامش بعد جميع المصاريف التشغيلية الفندقية'})}
            ${F.num('development.constructionYears','مدة الإنشاء (إن وجدت)','Construction yrs', d.development.constructionYears, {suffix:'سنة'})}
            ${F.num('development.operationYears','مدة التشغيل حتى الخروج','Hold period', d.development.operationYears, {suffix:'سنة'})}
          </div>` : `
          <div class="grid3">
            ${F.num('income.gla','المساحة المؤجّرة (GLA)','GLA', d.income.gla||'', {suffix:'م²', hint:'اتركه فارغاً لاستخدام GFA × كفاءة 85%'})}
            ${F.num('income.rent','سعر الإيجار (إيجار أساسي)','Base rent / m² / yr', d.income.rent, {required:true, suffix:'ر.س/م²/سنة'})}
            ${F.pct('income.occupancy','نسبة الإشغال','Occupancy', d.income.occupancy, {required:true, dec:0})}
            ${isNNN? '' : F.pct('income.opex','مصاريف التشغيل (OpEx)','OpEx ratio', d.income.opex, {required:true, dec:0})}
            ${F.num('income.wale','متوسط عمر العقود (WALE)','WALE', d.income.wale, {required:true, suffix:'سنة', step:0.1})}
            ${F.pct('income.tenantConc','تركّز أكبر مستأجر','Tenant concentration', d.income.tenantConc, {required:true, dec:0})}
            ${F.select('income.distFreq','وتيرة التوزيع','Distribution freq', d.income.distFreq, ["ربع سنوي (Quarterly)","نصف سنوي (Semi-Annual)","سنوي (Annual)","عند الإغلاق فقط (At Exit Only)"].map(x=>[x,x]))}
            ${F.num('development.constructionYears','مدة الإنشاء (إن وجدت)','Construction yrs', d.development.constructionYears, {suffix:'سنة'})}
            ${F.num('development.operationYears','مدة التشغيل حتى الخروج','Hold period', d.development.operationYears, {suffix:'سنة'})}
          </div>`;
        const nnnHtml = isNNN? `
          <p class="step-sub" style="margin-top:16px;">${T('مدخلات عقد الإيجار الصافي (NNN) — المستأجر يتحمّل مصاريف التشغيل','Net lease (NNN) inputs — the tenant bears operating expenses')}</p>
          <div class="grid3">
            ${F.select('income.nnn.tenantCreditTier','تصنيف ائتمان المستأجر','Tenant credit tier', d.income.nnn.tenantCreditTier, Object.keys(CREDIT_TIERS).map(k=>[`${k} — Cap ${CREDIT_TIERS[k]}`,k]), {span2:true, hint:'مرجعي فقط — لا يُعدّل معدل الرسملة تلقائياً'})}
            ${F.num('income.nnn.leaseTermRemaining','مدة العقد المتبقية','Lease term remaining', d.income.nnn.leaseTermRemaining, {required:true, suffix:'سنة'})}
            ${F.checkbox('income.nnn.pctRent','تفعيل إيجار نسبي من المبيعات؟','Percentage rent?', d.income.nnn.pctRent, {rerender:true})}
            ${d.income.nnn.pctRent? F.pct('income.nnn.pctRentRate','نسبة الإيجار من المبيعات','Pct rent rate', d.income.nnn.pctRentRate, {required:true, dec:1}) : ''}
            ${d.income.nnn.pctRent? F.num('income.nnn.annualSales','المبيعات السنوية المقدّرة للمستأجر','Est. tenant annual sales', d.income.nnn.annualSales, {required:true, suffix:'ر.س', hint:'يُحتسب إيجار إضافي (Overage) فوق نقطة الارتكاز'}) : ''}
            ${ac==='gas_station'? F.num('income.nnn.envReserveAnnual','احتياطي بيئي سنوي (خزانات/تلوث)','Annual environmental reserve', d.income.nnn.envReserveAnnual, {suffix:'ر.س/سنة'}) : ''}
          </div>` : '';
        const specialtyHtml = ac==='logistics'? `
          <p class="step-sub" style="margin-top:16px;">${T('مواصفات مستودع/منشأة لوجستية (معلوماتية — تُعرض في المذكرة)','Warehouse/logistics facility specs (informational — shown in the memo)')}</p>
          <div class="grid3">
            ${F.num('income.logisticsSpec.clearHeight','الارتفاع الصافي (Clear Height)','Clear height', d.income.logisticsSpec.clearHeight, {suffix:'م'})}
            ${F.num('income.logisticsSpec.dockDoors','عدد أبواب الشحن (Dock Doors)','Dock doors', d.income.logisticsSpec.dockDoors, {suffix:'باب'})}
          </div>` : ac==='data_center'? `
          <p class="step-sub" style="margin-top:16px;">${T('مواصفات مركز البيانات (معلوماتية — تُعرض في المذكرة)','Data center specs (informational — shown in the memo)')}</p>
          <div class="grid3">
            ${F.num('income.dataCenterSpec.powerDensityKw','كثافة الطاقة','Power density', d.income.dataCenterSpec.powerDensityKw, {suffix:'kW/م²', step:0.1})}
            ${F.select('income.dataCenterSpec.redundancyTier','مستوى التكرار (Redundancy Tier)','Redundancy tier', d.income.dataCenterSpec.redundancyTier, ["Tier I (N)","Tier II (N+1 جزئي)","Tier III (N+1)","Tier IV (2N)"].map(x=>[x,x]), {span2:true})}
          </div>` : '';
        const mixedUseHtml = (!isHosp && !isNNN) ? `
          <p class="step-sub" style="margin-top:16px;">${T('استراتيجية مختلطة (بيع جزئي + إيجار)؟','Mixed strategy (partial sale + rent)?')}</p>
          <div class="grid3">
            ${F.checkbox('income.mixedUse','تفعيل البيع الجزئي مع الإيجار؟','Enable partial sale alongside rent?', d.income.mixedUse, {rerender:true, hint:'مثال: مبنى مختلط يُباع جزء من وحداته ويُؤجَّر الباقي'})}
            ${d.income.mixedUse? F.pct('strategy.salePct','نسبة البيع','Sale %', d.strategy.salePct, {required:true, dec:0, hint:'الباقي (١٠٠٪ - النسبة) يبقى مؤجَّراً طوال مدة التشغيل'}) : ''}
            ${d.income.mixedUse? F.num('development.salePrice','سعر بيع الجزء المُباع','Sale price / m² (sold portion)', d.development.salePrice, {required:true, suffix:'ر.س/م²', hint:'حقل مشترك مع فرص التطوير — يُستخدم هنا لتسعير الجزء المُباع فقط'}) : ''}
          </div>
          <p class="note" style="margin-top:8px;">${T('عند التفعيل: يقلّ الإشغال المؤجَّر تناسبياً بنسبة البيع طوال مدة التشغيل، وعند الخروج تُضاف قيمة الجزء المُباع (بسعر البيع أعلاه) إلى القيمة الرأسمالية للجزء المُبقى مؤجَّراً (مرسملة بمعدل الرسملة السوقي). معطَّل افتراضياً — لا يؤثر على أي فرصة دخل موجودة ما لم يُفعَّل صراحةً.','When enabled: rented occupancy shrinks proportionally by the sale percentage throughout the operating period, and at exit the sold portion\'s value (at the sale price above) is added to the capitalized value of the retained rented portion (at the market cap rate). Disabled by default — has no effect on any existing income opportunity unless explicitly enabled.')}</p>
          ${d.income.mixedUse? directSaleFieldsHtml(d) : ''}` : '';
        const holdStrategyHtml = `
          <p class="step-sub" style="margin-top:16px;">${T('استراتيجية الاحتفاظ والخروج','Hold & Exit Strategy')}</p>
          <div class="grid3">
            ${F.select('income.holdStrategy','استراتيجية الاحتفاظ','Hold strategy', holdStrategy,
              [['بيع عند نهاية المدة (Exit via Sale)','exit_sale'],['إعادة تمويل لإغلاق الصندوق (Refinance to Close)','refinance_close'],['احتفاظ دائم بدخل مستمر (Perpetual Hold)','perpetual_hold']],
              {rerender:true, span2:true})}
          </div>
          ${holdStrategy==='refinance_close'? `
          <div class="grid3">
            ${F.pct('income.refinance.refiLtv','نسبة التمويل عند إعادة التمويل (Refi LTV)','Refi LTV', rf.refiLtv, {required:true, dec:0})}
            ${F.pct('income.refinance.refiCostPct','تكاليف إعادة التمويل (% من القرض الجديد)','Refi cost %', rf.refiCostPct, {required:true, dec:1})}
          </div>
          <p class="note" style="margin-top:8px;">${T('بدلاً من بيع العقار، يتم تسييل قرض جديد بنهاية مدة الصندوق، سداد القرض القائم، وتوزيع الفائض على المستثمرين — إغلاق للصندوق دون بيع الأصل فعلياً.','Instead of selling the property, a new loan is drawn at the end of the fund term, the existing loan is paid off, and the surplus is distributed to investors — closing the fund without actually selling the asset.')}</p>`
          : holdStrategy==='perpetual_hold'? `
          <div class="grid3">
            ${F.num('income.refinance.analysisHorizon','أفق التحليل (لأغراض القياس فقط)','Analysis horizon', rf.analysisHorizon, {required:true, suffix:'سنة', hint:'الأصل يُحتفظ به إلى ما لا نهاية — هذا الأفق لغرض حساب العائد فقط'})}
            ${F.num('income.refinance.intervalYears','دورية إعادة التمويل','Refinance interval', rf.intervalYears, {required:true, suffix:'سنة'})}
            ${F.pct('income.refinance.refiLtv','نسبة التمويل عند كل إعادة تمويل','Refi LTV (each cycle)', rf.refiLtv, {required:true, dec:0})}
            ${F.pct('income.refinance.refiCostPct','تكاليف كل إعادة تمويل','Refi cost % (each cycle)', rf.refiCostPct, {required:true, dec:1})}
          </div>
          <p class="note" style="margin-top:8px;">${T('لا يُباع الأصل إطلاقاً — يُعاد تمويله دورياً لتوزيع جزء من رأس المال، مع استمرار توليد الدخل. سيتم عرض عائد "نقدي محقّق فقط" بجانب العائد الكلي (شامل القيمة غير المحققة) في المذكرة.','The asset is never sold — it is refinanced periodically to distribute part of the capital, while continuing to generate income. A "realized cash only" return will be shown alongside the total return (including unrealized value) in the memo.')}</p>`
          : ''}`;
        return `${revenueFieldsHtml}${nnnHtml}${specialtyHtml}${mixedUseHtml}${holdStrategyHtml}${costBreakdownHtml}`;
      }
      if(d.meta.oppType==='development'){
        const isDevRefi = d.strategy.exitStrategy===DEV_REFI_STRATEGY_KEY;
        const drf = d.income.refinance;
        const opSale = d.strategy.offPlanSale||{enabled:false};
        const canOffPlan = d.development.scopeType!=='infra_only';
        const offPlanHtml = canOffPlan? `
        <p class="step-sub" style="margin-top:16px;">${T('البيع على الخارطة (نظام "وافي")؟','Off-plan sale (WAFI system)?')}</p>
        <div class="grid3">
          ${F.checkbox('strategy.offPlanSale.enabled','تفعيل البيع على الخارطة؟','Enable off-plan sale?', opSale.enabled, {rerender:true, hint:'بيع 100% من الوحدات على مراحل الإنشاء بدل الانتظار للتسليم — يحل محل نسبة البيع/الإيجار المختلطة وأنماط السداد البنكي المعتادة'})}
          ${opSale.enabled? F.select('strategy.offPlanSale.curve','منحنى تحصيل دفعات المشترين','Buyer payment collection curve', opSale.curve||'even', [['متساوٍ كل سنة إنشاء','even'],['أسرع في البداية','front_loaded'],['أبطأ في البداية','back_loaded']]) : ''}
          ${opSale.enabled? F.num('strategy.offPlanSale.escrowLagYears','تأخير تحرير الضمان (سنوات)','Escrow release lag (yrs)', opSale.escrowLagYears, {required:true, step:0.5, hint:'الفارق الزمني بين اكتمال مرحلة الإنشاء وتحرير المبلغ فعلياً للمطوّر من حساب الضمان'}) : ''}
          ${opSale.enabled? F.pct('strategy.offPlanSale.priceEscalationAnnual','تصاعد سعر البيع بين الدفعات (سنوياً)','Sale price escalation (annual)', opSale.priceEscalationAnnual, {required:true, dec:1}) : ''}
          ${opSale.enabled? F.pct('strategy.offPlanSale.preSalePctThreshold','الحد الأدنى النظامي لنسبة البيع المسبق','Regulatory min. pre-sale %', opSale.preSalePctThreshold, {required:true, dec:0, hint:'الحد الأدنى المطلوب من الجهة المنظّمة قبل الترخيص ببدء تحصيل دفعات المشترين'}) : ''}
          ${opSale.enabled? F.pct('criteria.preSaleActual','نسبة البيع المسبق الفعلية المُحقَّقة','Actual pre-sale % achieved', d.criteria.preSaleActual, {required:true, dec:0}) : ''}
        </div>
        <p class="note" style="margin-top:8px;">${T('عند التفعيل: تُباع كل الوحدات (100%) على مراحل الإنشاء نفسها بدل انتظار التسليم، مع تأخير زمني لتحرير كل دفعة من حساب الضمان الإلزامي. يحل هذا محل نسبة البيع/الإيجار وأنماط السداد البنكي أدناه — لا حاجة لتعبئتها.','When enabled: all units (100%) are sold across the construction period itself instead of waiting for handover, with a time lag before each payment is released from the mandatory escrow account. This replaces the sale/rent split and the bank amortization pattern below — no need to fill those in.')}</p>`
        : '';
        return `
        ${offPlanHtml}
        ${!opSale.enabled? `
        <div class="grid3">
          ${F.select('strategy.exitStrategy','استراتيجية الخروج','Exit strategy', d.strategy.exitStrategy, Object.keys(EXIT_STRATEGIES).map(k=>[k,k]), {span2:true, rerender:true})}
          ${F.pct('strategy.salePct','نسبة البيع','Sale %', d.strategy.salePct, {required:true, dec:0, hint:'محسوبة تلقائياً حسب الاستراتيجية — قابلة للتعديل'})}
          ${F.num('development.salePrice','سعر البيع','Sale price / m²', d.development.salePrice, {required:true, suffix:'ر.س/م²'})}
          ${F.num('development.buildCost','تكلفة البناء','Build cost / m²', d.development.buildCost, {required:true, suffix:'ر.س/م²'})}
          ${F.pct('development.exitCapRate','معدل الرسملة عند الخروج','Exit cap rate (rented %)', d.development.exitCapRate, {required:true, dec:1})}
          ${F.pct('development.efficiency','كفاءة المساحة (GLA/GFA)','Efficiency', d.development.efficiency, {required:true, dec:0})}
          ${F.num('development.constructionYears','مدة الإنشاء','Construction', d.development.constructionYears, {required:true, suffix:'سنة'})}
          ${F.num('development.operationYears','مدة التشغيل حتى الخروج','Operation/hold', d.development.operationYears, {required:true, suffix:'سنة'})}
          ${F.num('income.rent','إيجار الجزء المُبقى (إن Mixed)','Retained rent / m²/yr', d.income.rent, {required:true, suffix:'ر.س/م²'})}
          ${F.pct('income.occupancy','إشغال الجزء المؤجّر','Occupancy (retained)', d.income.occupancy, {required:true, dec:0})}
          ${F.pct('income.opex','OpEx على الجزء المؤجّر','OpEx (retained)', d.income.opex, {required:true, dec:0})}
        </div>
        ${d.strategy.salePct>0? directSaleFieldsHtml(d) : ''}
        ${isDevRefi? `
        <div class="grid3" style="margin-top:12px;">
          ${F.pct('income.refinance.refiLtv','نسبة التمويل عند إعادة التمويل (Refi LTV)','Refi LTV', drf.refiLtv, {required:true, dec:0})}
          ${F.pct('income.refinance.refiCostPct','تكاليف إعادة التمويل (% من القرض الجديد)','Refi cost %', drf.refiCostPct, {required:true, dec:1})}
        </div>
        <p class="note" style="margin-top:8px;">${T('بدلاً من بيع الجزء المُبقى بمعدل الرسملة، يُسحب قرض جديد على قيمته العادلة عند نهاية مدة التشغيل، يُسدَّد به الدين القائم بالكامل، ويُوزَّع الفائض على حقوق الملكية — الأصل (أو الجزء المُبقى منه) لا يُباع فعلياً. لو كانت نسبة البيع أعلى من صفر (استراتيجية مختلطة)، عائد الجزء المُباع يُضاف لنفس عملية سداد الدين.','Instead of selling the retained portion at the cap rate, a new loan is drawn against its fair value at the end of the operating period, the existing debt is paid off in full, and the surplus is distributed to equity — the asset (or its retained portion) is not actually sold. If the sale percentage is above zero (a mixed strategy), proceeds from the sold portion feed into the same debt payoff.')}</p>`
        : ''}` : `
        <div class="grid3">
          ${F.num('development.salePrice','سعر البيع (بيع على الخارطة)','Sale price / m² (off-plan)', d.development.salePrice, {required:true, suffix:'ر.س/م²'})}
          ${F.num('development.buildCost','تكلفة البناء','Build cost / m²', d.development.buildCost, {required:true, suffix:'ر.س/م²'})}
          ${F.pct('development.efficiency','كفاءة المساحة (GLA/GFA)','Efficiency', d.development.efficiency, {required:true, dec:0})}
          ${F.num('development.constructionYears','مدة الإنشاء (= مدة الصندوق بالكامل)','Construction (= full fund term)', d.development.constructionYears, {suffix:'سنة'})}
        </div>`}
        ${costBreakdownHtml}`;
      }
      // landbank
      return `
        <div class="grid3">
          ${F.pct('landbank.appreciation','معدل الارتفاع السنوي المتوقع','Annual appreciation', d.landbank.appreciation, {required:true, dec:1})}
          ${F.num('landbank.holdingYears','مدة الاحتفاظ','Holding period', d.landbank.holdingYears, {required:true, suffix:'سنة'})}
          ${F.num('landbank.carryAnnual','تكاليف الحمل السنوية','Annual carry cost', d.landbank.carryAnnual, {required:true, suffix:'ر.س/سنة', hint:'رسوم، تأمين، صيانة أساسية'})}
          ${F.num('landbank.interimAnnualIncome','دخل تأجيري مؤقت سنوي (اختياري)','Annual interim lease income (optional)', d.landbank.interimAnnualIncome, {suffix:'ر.س/سنة', hint:'تأجير مؤقت للأرض بانتظار التطوير — موقف سيارات، زراعة، لوحات إعلانية. صفر = لا يوجد'})}
        </div>
        <p class="step-sub" style="margin-top:16px;">${T('رسوم الأراضي البيضاء','White Land Fee')}</p>
        <div class="grid3">
          ${F.checkbox('landbank.whiteLandFeeExempt','الأرض معفاة من رسوم الأراضي البيضاء؟','Exempt from white land fee?', d.landbank.whiteLandFeeExempt, {rerender:true})}
          ${!d.landbank.whiteLandFeeExempt? F.pct('landbank.whiteLandFeePct','نسبة الرسم السنوي من قيمة الأرض','Annual fee % of land value', d.landbank.whiteLandFeePct, {dec:2, hint:'2.5% هي النسبة النظامية المعتادة على الأراضي الفضاء داخل النطاق العمراني — تحقق من آخر تحديث لدى الجهة المختصة'}) : ''}
        </div>
        <div class="grid2" style="margin-top:12px;">
          ${F.textarea('landbank.zoningNote','احتمالية تغيير التصنيف (Zoning)','Zoning upside', d.landbank.zoningNote, {placeholder:'مثال: توسّع نطاق عمراني متوقع خلال 3 سنوات...'})}
          ${F.textarea('landbank.hbuNote','أعلى وأفضل استخدام (HBU)','Highest & Best Use', d.landbank.hbuNote, {placeholder:'التحليل المبدئي لأفضل استخدام مستقبلي...'})}
        </div>`;
    }
    case 5: return `
      <div class="grid3">
        ${F.num('subscription.minInvestment','حد أدنى للاستثمار','Min investment', d.subscription.minInvestment, {required:true, suffix:'ر.س'})}
        ${F.pct('subscription.subscriptionFee','رسوم الاشتراك (لمرة واحدة)','Subscription fee', d.subscription.subscriptionFee, {required:true, dec:1})}
        ${F.num('subscription.lockupYears','فترة حظر البيع / عمر الصندوق','Lock-up / fund life', d.subscription.lockupYears, {required:true, suffix:'سنة'})}
        ${F.select('subscription.distPolicy','سياسة توزيع الأرباح','Distribution policy', d.subscription.distPolicy, ["عند الإغلاق فقط (At Exit Only)","ربع سنوي (Quarterly)","نصف سنوي (Semi-Annual)","سنوي (Annual)","مرن (Hybrid)"].map(x=>[x,x]))}
        ${F.select('subscription.investorClass','فئة المستثمر','Investor class', d.subscription.investorClass, ["Class A - تجزئة (Retail)","Class B - مؤهل (Qualified)","Class C - مؤسسي (Institutional)"].map(x=>[x,x]))}
        ${F.checkbox('subscription.hwm','High-Water Mark','HWM', d.subscription.hwm)}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('الزكاة الشرعية (تقدير توضيحي)','Zakat (illustrative estimate)')}</p>
      <div class="grid3">
        ${F.checkbox('zakat.enabled','عرض تقدير أثر الزكاة على عائد المستثمر؟','Show estimated Zakat impact on investor return?', d.zakat.enabled, {rerender:true, hint:'للمستثمرين السعوديين/الخليجيين — لا ينطبق على مستثمر أجنبي يخضع لضريبة استقطاع مختلفة'})}
        ${d.zakat.enabled? F.pct('zakat.ratePct','النسبة السنوية التقديرية','Estimated annual rate', d.zakat.ratePct, {dec:3, hint:'2.5% تقريباً هي النسبة الشائعة — تقدير مبسّط على رأس المال المستثمر، وليس احتساباً زكوياً معتمداً على الوعاء الفعلي'}) : ''}
      </div>`;
    case 6: return `
      <div class="grid3">
        ${F.pct('economics.hurdle','معدل العائد المستهدف (Hurdle)','Hurdle rate', d.economics.hurdle, {required:true, dec:1})}
        ${F.pct('economics.carry','إجمالي حصة الأداء (Carried Interest)','Total carry', d.economics.carry, {required:true, dec:1})}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('توزيع حصة الأداء (Carried) داخلياً — يجب أن يساوي المجموع 100%','Internal split of carried interest — must total 100%')}</p>
      <div class="grid3">
        ${F.pct('economics.lpShare','🟢 حصة المستثمر (LP Bonus)','LP bonus share', d.economics.lpShare, {required:true, dec:0})}
        ${F.pct('economics.gpShare','🔵 حصة مدير الصندوق (GP)','GP share', d.economics.gpShare, {required:true, dec:0})}
        ${F.pct('economics.devShare','🟠 حصة المطور (Promote)','Developer promote', d.economics.devShare, {required:true, dec:0})}
      </div>
      <div class="livebox"><div class="lt">${T('تحقق المجموع','Sum check')} — Sum check</div>
        <div class="li">${T('مجموع الحصص','Total split')}: <b class="num" style="display:inline">${fmtPct(d.economics.lpShare+d.economics.gpShare+d.economics.devShare,0)}</b> ${Math.abs(d.economics.lpShare+d.economics.gpShare+d.economics.devShare-1)<0.005?'✅':'⚠️ '+T('يجب أن يساوي 100%','must equal 100%')}</div>
      </div>`;
    case 7: return `
      <div class="grid3">
        ${F.pct('fees.mgmt','رسوم إدارة الصندوق (سنوي)','Management fee /yr', d.fees.mgmt, {required:true, dec:2})}
        ${F.pct('fees.structuring','رسوم الهيكلة (لمرة واحدة)','Structuring fee', d.fees.structuring, {required:true, dec:2})}
        ${F.pct('fees.arrangement','رسوم ترتيب التمويل','Arrangement fee (on debt)', d.fees.arrangement, {required:true, dec:2})}
        ${F.pct('fees.acquisition','رسوم الاستحواذ','Acquisition fee (on land)', d.fees.acquisition, {required:true, dec:2})}
        ${F.pct('fees.disposition','رسوم البيع / الخروج','Disposition fee', d.fees.disposition, {required:true, dec:2})}
        ${F.pct('fees.assetMgmt','رسوم إدارة الأصول (سنوي)','Asset mgmt fee /yr', d.fees.assetMgmt, {required:true, dec:2})}
        ${F.pct('fees.propMgmt','رسوم إدارة العقارات (من الإيجار)','Property mgmt (of rent)', d.fees.propMgmt, {required:true, dec:1})}
        ${F.num('fees.regAuditCustodian','تدقيق + أمين حفظ (سنوي ثابت)','Audit + custodian /yr', d.fees.regAuditCustodian, {required:true, suffix:'ر.س'})}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('رسوم تأسيسية ثابتة (لمرة واحدة)','Fixed one-time setup fees')}</p>
      <div class="grid3">
        ${F.num('fees.cmaSetup','رسوم تأسيس الصندوق (CMA)','CMA setup', d.fees.cmaSetup, {required:true, suffix:'ر.س'})}
        ${F.num('fees.dueDiligence','العناية الواجبة','Due diligence', d.fees.dueDiligence, {required:true, suffix:'ر.س'})}
        ${F.num('fees.valuation','تثمين الأصول الأولي','Initial valuation', d.fees.valuation, {required:true, suffix:'ر.س'})}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('بنود منفصلة اختيارية لملخص الرسوم','Optional separate fee-summary line items')}</p>
      <div class="grid3">
        ${F.pct('fees.ejarFeePct','رسوم منصة "إيجار" (٪ من الإيراد الفعلي سنوياً)','Ejar platform fee (% of EGI/yr)', d.fees.ejarFeePct, {dec:2, hint:'تسجيل عقود الإيجار الإلزامي على منصة إيجار — اترك صفراً لو مُدرَجة أصلاً ضمن OPEX العامة'})}
        ${F.pct('fees.insuranceAnnualPct','تأمين الأصل (٪ من TPC سنوياً)','Asset insurance (% of TPC/yr)', d.fees.insuranceAnnualPct, {dec:2, hint:'اترك صفراً لو كان التأمين مُدرَجاً أصلاً ضمن نسبة OPEX العامة — فعِّله فقط للفصل والتفاوض عليه كبند مستقل'})}
      </div>`;
    case 8: return `
      <p class="step-sub">${T('الهيكل الشرعي للتمويل (وصفي — للعرض في المذكرة فقط)','Sharia-Compliant Financing Structure (display-only, for the memo)')}</p>
      <div class="grid3">
        ${F.select('financing.shariahStructure','مسمّى الهيكل','Structure label', d.financing.shariahStructure, Object.keys(SHARIAH_STRUCTURES).map(k=>[k,k]), {rerender:true, span2:true})}
      </div>
      <p class="note" style="margin-top:8px;">${T('يُغيّر هذا الاختيار فقط مسمّى "الفائدة/الدين البنكي" في المذكرة والتقارير إلى مسمّاها الشرعي المكافئ اقتصادياً (نفس معادلات SAIBOR+الهامش أدناه)، دون أي تغيير في التدفقات النقدية أو النتائج المالية (IRR/MOIC/DSCR). عقد التمويل الإسلامي الفعلي يحتاج صياغة قانونية واعتماداً من هيئة شرعية معتمدة.','This selection only changes how "Interest / Bank Debt" is labeled in the memo and reports to its economically-equivalent Sharia term (same SAIBOR + margin math below) — it does not change any cash flow or financial result (IRR/MOIC/DSCR). An actual Islamic financing contract requires separate legal drafting and Sharia board approval.')}</p>
      <div class="grid3">
        ${F.pct('financing.ltc','نسبة التمويل بالدين (LTC)','LTC', d.financing.ltc, {required:true, dec:0})}
        ${F.pct('financing.saibor','سايبور 3 أشهر (SAIBOR)','SAIBOR 3M', d.financing.saibor, {required:true, dec:2})}
        ${F.pct('financing.margin','هامش البنك (الشريحة الأولى)','Bank margin (senior)', d.financing.margin, {required:true, dec:2})}
        ${F.num('financing.tenor','مدة القرض','Loan tenor', d.financing.tenor, {required:true, suffix:'سنة'})}
        ${F.select('financing.structure','هيكل الدين','Debt structure', d.financing.structure, [['قرض واحد (Single Tranche)','single'],['أول + ثانوي (Senior + Mezzanine)','senior_mezz']], {rerender:true})}
        ${F.select('financing.amortType','نمط السداد (شكل القرض)','Amortization type (loan shape)', d.financing.amortType, [
          ['فوائد فقط ثم بالون كامل (Interest-Only / Full Balloon)','interest_only'],
          ['استهلاك جزئي + بالون عند الخروج (Partial Amortization + Balloon)','partial_amort_balloon'],
          ['استهلاك كامل (Fully Amortizing)','amortizing'],
        ], {rerender:true, span2:true, hint:T('هذا هو "شكل القرض" كما تعرضه البنوك: بالون = سداد أصل الدين دفعة واحدة عند الخروج/إعادة التمويل بدل توزيعه على أقساط.','This is the loan\'s repayment shape as banks quote it: balloon = principal repaid in one lump sum at exit/refinance instead of spread across installments.')})}
        ${F.select('financing.interestDuringConstruction','فائدة فترة الإنشاء','Interest during construction', d.financing.interestDuringConstruction, [
          ['نقدية من حقوق الملكية أولاً بأول (Cash-Pay)','cash'],
          ['مُرسملة على رصيد القرض (Capitalized)','capitalized'],
        ], {hint:T('هيكل تمويل بناء (Construction-to-Permanent) نموذجي: البنوك غالباً تُرسمل فائدة الإنشاء (تضيفها لرصيد القرض بدل تحصيلها نقداً) لعدم وجود إيراد تشغيلي بعد — هذا يغيّر توقيت مساهمة حقوق الملكية (وبالتالي IRR) رغم أن التكلفة الاقتصادية الإجمالية للفائدة واحدة في الحالتين.','A typical construction-to-permanent financing structure: banks commonly capitalize construction-period interest (add it to the loan balance instead of collecting it in cash) since there is no operating income yet — this shifts the timing of equity contributions (and therefore IRR) even though the total economic interest cost is the same either way.')})}
      </div>
      ${d.financing.structure==='senior_mezz'? `
      <p class="step-sub" style="margin-top:16px;">${T('هيكل الشريحتين','Two-tranche structure')} — Senior + Mezzanine</p>
      <div class="grid3">
        ${F.pct('financing.seniorPct','نسبة الشريحة الأولى (Senior) من إجمالي الدين','Senior % of total debt', d.financing.seniorPct, {required:true, dec:0})}
        ${F.pct('financing.mezzMarginAdj','هامش إضافي على الميزانين (Mezzanine)','Mezzanine margin add-on', d.financing.mezzMarginAdj, {required:true, dec:2})}
      </div>`:''}
      ${(d.financing.amortType==='amortizing'||d.financing.amortType==='partial_amort_balloon')? `
      <p class="step-sub" style="margin-top:16px;">${T('جدول الاستهلاك','Amortization schedule')} (Amortization Schedule)</p>
      <div class="grid3">
        ${F.num('financing.graceYears','سنوات السماح (بدون سداد أصل)','Grace years', d.financing.graceYears, {required:true, suffix:'سنة'})}
        ${F.num('financing.amortYears','مدة استهلاك الأصل (الجدول الافتراضي)','Amortization period (notional schedule)', d.financing.amortYears, {required:true, suffix:'سنة', hint:d.financing.amortType==='partial_amort_balloon'? T('اجعلها أطول من مدة الاحتفاظ بالفرصة (مثال: استهلاك 20-25 سنة على فرصة مدتها 7-10 سنوات) — يبقى رصيد لم يُسدَّد بعد يُدفع كبالون واحد عند الخروج/إعادة التمويل.','Set it longer than the opportunity\'s hold period (e.g. a 20-25yr amortization schedule on a 7-10yr hold) — the unpaid remainder becomes a single balloon payment due at exit/refinance.') : T('لو كانت مساوية أو أطول قليلاً من مدة الاحتفاظ، يُسدَّد كامل الدين تقريباً قبل الخروج (بدون بالون يُذكر).','If roughly equal to or longer than the hold period, nearly all the debt is paid down before exit (no meaningful balloon).')})}
      </div>`:''}
      <p class="step-sub" style="margin-top:16px;">${T('مدخلات السوق لحساب تكلفة رأس المال (WACC عبر CAPM)','Market inputs for cost of capital (WACC via CAPM)')}</p>
      <div class="grid3">
        ${F.pct('wacc.rf','العائد الخالي من المخاطر (Rf)','Risk-free (10y Sukuk)', d.wacc.rf, {required:true, dec:2})}
        ${F.pct('wacc.mrp','علاوة مخاطر السوق (MRP)','Market risk premium', d.wacc.mrp, {required:true, dec:2})}
        ${F.num('wacc.beta','بيتا القطاع العقاري','Sector beta (β)', d.wacc.beta, {required:true, step:0.05})}
        ${F.pct('wacc.crp','علاوة مخاطر الدولة (CRP)','Country risk premium', d.wacc.crp, {required:true, dec:2})}
        ${F.pct('wacc.sp','علاوة مخاطر الحجم (SP)','Size premium', d.wacc.sp, {required:true, dec:2})}
        ${F.pct('wacc.alpha','علاوة مخاطر المشروع (α)','Project-specific α', d.wacc.alpha, {required:true, dec:2})}
        ${F.pct('wacc.marketCap','معدل الرسملة السوقي (مرجعي)','Market cap rate', d.wacc.marketCap, {required:true, dec:2})}
        ${F.pct('wacc.growth','معدل النمو طويل الأجل (g)','Long-term growth', d.wacc.growth, {required:true, dec:1})}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('تكاليف الخروج (% من قيمة البيع)','Exit costs (% of sale value)')}</p>
      <div class="grid3">
        ${F.pct('exitCosts.broker','عمولة السمسرة','Broker commission', d.exitCosts.broker, {required:true, dec:2})}
        ${F.pct('exitCosts.legal','رسوم قانونية وتصرف','Legal / disposal', d.exitCosts.legal, {required:true, dec:2})}
        ${F.pct('exitCosts.rett','ضريبة التصرف العقاري (RETT)','RETT', d.exitCosts.rett, {dec:2})}
        ${F.pct('exitCosts.exitFee','رسوم خروج إضافية','Additional exit fee', d.exitCosts.exitFee, {dec:2})}
      </div>`;
    case 9: return `
      <div class="grid3">
        ${F.pct('criteria.irrMin','الحد الأدنى Equity IRR','Min equity IRR', d.criteria.irrMin, {dec:1})}
        ${F.num('criteria.dscrMin','الحد الأدنى DSCR','Min DSCR', d.criteria.dscrMin, {suffix:'×', step:0.05})}
        ${F.num('criteria.moicMin','الحد الأدنى MOIC','Min MOIC', d.criteria.moicMin, {suffix:'×', step:0.05})}
        ${F.pct('criteria.yocMin','الحد الأدنى Yield on Cost','Min yield on cost', d.criteria.yocMin, {dec:1})}
        ${F.pct('criteria.projIrrMin','الحد الأدنى Project IRR','Min project IRR', d.criteria.projIrrMin, {dec:1})}
        ${F.pct('criteria.preLeasingMin','الحد الأدنى للتأجير المسبق','Min pre-leasing', d.criteria.preLeasingMin, {dec:0})}
        ${F.pct('criteria.preLeasingActual','نسبة التأجير المسبق الفعلية','Actual pre-leasing', d.criteria.preLeasingActual, {required:true, dec:0})}
      </div>
      ${F.textarea('notes','ملاحظات إضافية','Notes', d.notes, {placeholder:'أي ملاحظات، شروط تفاوضية، أو مخاطر إضافية...'})}
      <div class="field span2" style="margin-top:8px;"></div>`;
    case 10: {
      const cd = d.closing;
      return `
      <div class="grid3">
        ${F.select('closing.titleDeed','صك الملكية','Title deed', cd.titleDeed, STATUS_OPTS)}
        ${F.select('closing.zoning','اعتماد التصنيف والمخطط','Zoning approval', cd.zoning, STATUS_OPTS)}
        ${F.select('closing.environmental','الموافقات البيئية','Environmental approvals', cd.environmental, STATUS_OPTS)}
      </div>
      <p class="step-sub" style="margin-top:16px;">${T('شروط الإغلاق وقائمة العناية الواجبة','Closing conditions & due diligence checklist')} (Closing Conditions Checklist)</p>
      <div class="cond-list">
        ${cd.conditions.map((row,i)=>`
          <div class="cond-row">
            <input type="text" name="closing.conditions.${i}.text" value="${esc(row.text)}" placeholder="${T('وصف الشرط...','Condition description...')}">
            <select name="closing.conditions.${i}.status">
              <option value="pending" ${row.status==='pending'?'selected':''}>⏳ ${T('قيد الانتظار','Pending')}</option>
              <option value="met" ${row.status==='met'?'selected':''}>✅ ${T('مستوفى','Met')}</option>
              <option value="waived" ${row.status==='waived'?'selected':''}>➖ ${T('متنازل عنه','Waived')}</option>
            </select>
            <button type="button" class="btn btn-sm btn-ghost" data-action="remove-condition" data-idx="${i}" title="${T('حذف','Delete')}">🗑️</button>
          </div>`).join('')}
      </div>
      <button type="button" class="btn btn-sm" data-action="add-condition" style="margin-top:10px;">＋ ${T('إضافة شرط','Add condition')}</button>
      ${F.textarea('closing.ddNotes','ملاحظات العناية الواجبة','Due diligence notes', cd.ddNotes, {placeholder:'نتائج مبدئية لفحص العناية الواجبة، مخاطر مكتشفة، إلخ...'})}
      <p class="step-sub" style="margin-top:24px;">${T('متطلبات نظام صناديق الاستثمار العقارية (لائحة هيئة السوق المالية)','Real Estate Investment Fund Regulatory Requirements (CMA Regulation)')}</p>
      <div class="grid3">
        ${F.select('regulatory.offeringType','نوع الطرح','Offering type', d.regulatory.offeringType, Object.keys(REGULATORY_TEMPLATES).map(k=>[k,k]), {rerender:true})}
      </div>
      <p class="note" style="margin-top:6px;">${T('الطرح الخاص محدود بعدد مستثمرين أقل ومتطلبات إفصاح أخف (مذكرة معلومات خاصة)؛ الطرح العام يتطلب نشرة إصدار معتمدة من الهيئة وإفصاحاً دورياً — تحقق دائماً من آخر تحديث للائحة صناديق الاستثمار العقارية عند الاستخدام الفعلي.','Private placement is limited to fewer investors with lighter disclosure (a private information memorandum); a public offering requires a CMA-approved prospectus and periodic disclosure — always verify the latest update to the REIT/real estate fund regulation before actual use.')}</p>
      <div class="cond-list" style="margin-top:10px;">
        ${d.regulatory.items.map((row,i)=>`
          <div class="cond-row">
            <input type="text" name="regulatory.items.${i}.text" value="${esc(row.text)}" placeholder="${T('وصف المتطلب النظامي...','Regulatory requirement description...')}">
            <select name="regulatory.items.${i}.status">
              <option value="pending" ${row.status==='pending'?'selected':''}>⏳ ${T('قيد الانتظار','Pending')}</option>
              <option value="met" ${row.status==='met'?'selected':''}>✅ ${T('مستوفى','Met')}</option>
              <option value="waived" ${row.status==='waived'?'selected':''}>➖ ${T('لا ينطبق','N/A')}</option>
            </select>
            <button type="button" class="btn btn-sm btn-ghost" data-action="remove-regulatory-item" data-idx="${i}" title="${T('حذف','Delete')}">🗑️</button>
          </div>`).join('')}
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button type="button" class="btn btn-sm" data-action="add-regulatory-item">＋ ${T('إضافة بند','Add item')}</button>
        <button type="button" class="btn btn-sm btn-ghost" data-action="load-regulatory-template" title="${T('يستبدل القائمة الحالية بالقالب الافتراضي لنوع الطرح المختار','Replaces the current list with the default template for the selected offering type')}">🔄 ${T('تحميل القالب الافتراضي','Load default template')}</button>
      </div>
      `;
    }
    case 11: {
      const c = compute(d);
      return renderReviewSummary(d,c);
    }
  }
  return '';
}

function liveMetricsHtml(d){
  const c = compute(d);
  return `<div class="lg">
    <div class="li">${T('تكلفة الأرض','Land cost')}<b>${fmtSAR(c.landCost)}</b></div>
    <div class="li">GFA<b>${fmtUnit(fmtNum(c.gfa),'م²','sqm')}</b></div>
    <div class="li">${T('إجمالي تكلفة المشروع','Total project cost')} (TPC)<b>${fmtSAR(c.TPC)}</b></div>
    <div class="li">${T('حقوق الملكية','Equity')}<b>${fmtSAR(c.equity)}</b></div>
    <div class="li">WACC<b>${fmtPct(c.WACC)}</b></div>
    <div class="li">Equity IRR<b>${fmtPct(c.equityIRR)}</b></div>
    <div class="li">MOIC<b>${c.MOIC.toFixed(2)}×</b></div>
    <div class="li">${T('الحكم الأولي','Initial verdict')}<b>${c.verdict==='good'?'🟢 '+T('قوي','Strong'):c.verdict==='warn'?'🟡 '+T('مراجعة','Review'):'🔴 '+T('دون المعايير','Below target')}</b></div>
  </div>`;
}

function updateLivePreview(){
  const el = document.getElementById('livePreviewBox');
  if(el) el.innerHTML = liveMetricsHtml(wizard.draft);
}

function renderReviewSummary(d,c){
  return `
  <div class="section" style="padding:0; border:none; background:transparent;">
    <div class="kv" style="background:var(--surface-2); border-radius:10px; padding:16px 18px; margin-bottom:14px;">
      <div class="k">${T('اسم الفرصة','Opportunity Name')}</div><div class="v" style="font-family:inherit; direction:rtl; unicode-bidi:plaintext;">${esc(d.meta.name||'—')}</div>
      <div class="k">${T('المدينة / الحي / الفئة','City / Neighborhood / Tier')}</div><div class="v" style="font-family:inherit; direction:rtl; unicode-bidi:plaintext;">${esc(d.meta.city)} · ${esc(d.meta.neighborhood||'—')} · ${esc(d.meta.tier)}</div>
      <div class="k">${T('نوع الفرصة','Opportunity Type')}</div><div class="v" style="font-family:inherit; direction:rtl; unicode-bidi:plaintext;">${OPP_TYPE_INFO[d.meta.oppType].ic} ${OPP_TYPE_INFO[d.meta.oppType].t}</div>
    </div>
    <div class="grid3">
      <div class="kpi" style="box-shadow:none;"><div class="l">${T('إجمالي تكلفة المشروع (TPC)','Total Project Cost (TPC)')}</div><div class="v">${fmtSAR(c.TPC)}</div></div>
      <div class="kpi" style="box-shadow:none;"><div class="l">Equity IRR</div><div class="v">${fmtPct(c.equityIRR)}</div></div>
      <div class="kpi" style="box-shadow:none;"><div class="l">MOIC</div><div class="v">${c.MOIC.toFixed(2)}<small>×</small></div></div>
      <div class="kpi" style="box-shadow:none;"><div class="l">${T('DSCR الأدنى','Minimum DSCR')}</div><div class="v">${c.dscrMin!=null?c.dscrMin.toFixed(2)+'×':'—'}</div></div>
      <div class="kpi" style="box-shadow:none;"><div class="l">WACC</div><div class="v">${fmtPct(c.WACC)}</div></div>
      <div class="kpi" style="box-shadow:none;"><div class="l">${T('NPV المشروع','Project NPV')}</div><div class="v" style="font-size:16px;">${fmtSAR(c.npvProject)}</div></div>
    </div>
    <div class="verdict-banner ${c.verdict==='good'?'verdict-good':c.verdict==='warn'?'verdict-warn':'verdict-bad'}" style="margin-top:14px;">
      ${c.verdict==='good'?'🟢 '+T('الفرصة تتجاوز معظم معايير القبول — جاهزة لعرضها على لجنة الاستثمار','The opportunity exceeds most acceptance criteria — ready to present to the Investment Committee'):
        c.verdict==='warn'?'🟡 '+T('الفرصة تحتاج مراجعة — بعض المؤشرات دون العتبة المحددة','The opportunity needs review — some metrics are below the set threshold'):
        '🔴 '+T('الفرصة دون معايير القبول الحالية — تحتاج إعادة هيكلة قبل العرض','The opportunity is below current acceptance standards — needs restructuring before presenting')}
    </div>
    <p class="note" style="margin-top:14px;">${T('بالحفظ، سيتم إنشاء سجل كامل في قاعدة بيانات الفرص مع مذكرة استثمارية تفصيلية قابلة للرجوع إليها ومقارنتها لاحقاً بفرص أخرى.','Upon saving, a complete record will be created in the opportunity database with a detailed investment memo you can revisit and compare against other opportunities later.')}</p>
  </div>`;
}

/* =========================================================================
   مستكشف الفرص العقارية — Database list view
   ========================================================================= */
function filteredOpportunities(){
  return opportunities.filter(o=>{
    if(dashFilterCity!=='all' && (o.data.meta.city||'')!==dashFilterCity) return false;
    if(dashFilterType!=='all' && (o.data.meta.oppType||'')!==dashFilterType) return false;
    return true;
  });
}

function portfolioKPIs(){
  const listAll = filteredOpportunities();
  const n_ = listAll.length;
  const list = []; let blockedN = 0;
  let tpcSum=0, debtSum=0, equitySum=0, navSum=0, irrs=[], projIrrs=[], rois=[], moics=[], dscrs=[], yocs=[], waccs=[], niys=[], good=0,warn=0,bad=0;
  const byType = {}, byCity = {}, byMonth = {};
  listAll.forEach(o=>{
    const c = compute(o.data);
    /* 3A-2c: فرصة محجوبة (INVALID/INCOMPLETE) لا تدخل أي مجموع/متوسط/حكم/تركّز/رسم — تُعدّ فقط في blockedN. */
    if(oppMetricGuard(o,c)){ blockedN++; return; }
    list.push(o);
    tpcSum += c.TPC||0; debtSum += c.debt||0; equitySum += c.equity||0; navSum += c.NAV||0;
    if(isFinite(c.equityIRR)) irrs.push(c.equityIRR);
    if(isFinite(c.projectIRR)) projIrrs.push(c.projectIRR);
    if(isFinite(c.ROI)) rois.push(c.ROI);
    if(isFinite(c.MOIC)) moics.push(c.MOIC);
    if(c.dscrMin!=null && isFinite(c.dscrMin)) dscrs.push(c.dscrMin);
    if(isFinite(c.yieldOnCost)) yocs.push(c.yieldOnCost);
    if(isFinite(c.WACC)) waccs.push(c.WACC);
    const refNiy = USE_TYPES[o.data.meta.useType] ? USE_TYPES[o.data.meta.useType].niy : null;
    if(refNiy!=null && isFinite(refNiy)) niys.push(refNiy);
    if(c.verdict==='good') good++; else if(c.verdict==='warn') warn++; else bad++;
    const ti = OPP_TYPE_INFO[o.data.meta.oppType];
    const tlabel = ti? T(ti.t, ti.en) : o.data.meta.oppType;
    byType[tlabel] = (byType[tlabel]||0) + (c.TPC||0);
    const city = o.data.meta.city || T('غير محدد','Unspecified');
    byCity[city] = (byCity[city]||0) + (c.TPC||0);
    const monthKey = (o.data.meta.createdAt||'').slice(0,7); // YYYY-MM
    if(monthKey) byMonth[monthKey] = (byMonth[monthKey]||0) + 1;
  });
  const avg = arr => arr.length? arr.reduce((a,b)=>a+b,0)/arr.length : null;
  return { n_, tpcSum, debtSum, equitySum, navSum, avgIrr:avg(irrs), avgProjIrr:avg(projIrrs), avgRoi:avg(rois), avgMoic:avg(moics), avgDscr:avg(dscrs), avgYoc:avg(yocs), avgWacc:avg(waccs), avgNiy:avg(niys), good, warn, bad, byType, byCity, byMonth, list, blockedN };
}

function renderBenchmarkPanel(k){
  const list = k.list.filter(o=>o.data.meta.oppType==='income');
  if(!list.length) return '';
  const byUse = {};
  list.forEach(o=>{
    const c = compute(o.data);
    const ut = o.data.meta.useType;
    if(!isFinite(c.yieldOnCost)) return;
    (byUse[ut] = byUse[ut]||[]).push(c.yieldOnCost);
  });
  const rows = Object.keys(byUse).map(ut=>{
    const arr = byUse[ut];
    const avgActual = arr.reduce((a,b)=>a+b,0)/arr.length;
    const ref = USE_TYPES[ut] ? USE_TYPES[ut].niy : null;
    return { ut, avgActual, ref, delta: ref!=null? avgActual-ref : null };
  }).filter(r=>r.ref!=null);
  if(!rows.length) return '';
  return `
  <div class="panel" style="margin-top:14px; padding:18px 20px;">
    <div class="panel-head" style="border:none; padding:0 0 4px;">
      <h2>🎯 ${T('الأداء مقابل المعايير المرجعية','Performance vs. Benchmarks')} <span style="color:var(--ink-faint); font-weight:500;">— Yield on Cost ${T('الفعلي مقابل NIY المرجعي','actual vs. benchmark NIY')}</span></h2>
    </div>
    <p class="note" style="margin:0 0 16px;">
      ${T('المعايير هنا هي جداول الأداة الداخلية (نفس أرقام "NIY المرجعي" المستخدمة أثناء إدخال كل فرصة) وليست بيانات سوق حية مباشرة — عدّلها في جدول USE_TYPES بملف','These benchmarks are the tools internal tables (the same "benchmark NIY" figures used when entering each opportunity) — not live market data. Update them in the USE_TYPES table in the file')} <span class="mono">index.html</span> ${T('كلما توفرت لك أرقام أحدث من تقارير السوق.','whenever newer figures are available from market reports.')}
    </p>
    <div class="bars">
      ${rows.map(r=>{
        const good = r.delta>=0;
        const maxV = Math.max(r.avgActual, r.ref, 0.001) * 1.15;
        return `
        <div class="barrow">
          <div class="lbl">
            <span>${esc(r.ut)}</span>
            <span class="num mono">${T('فعلي','Actual')} ${fmtPct(r.avgActual)}</span>
          </div>
          <div class="track" style="position:relative;">
            <div class="fill" style="width:${Math.min(100,(r.avgActual/maxV)*100)}%; background:${good?'var(--good)':'var(--bad)'};"></div>
            <div style="position:absolute; top:-2px; bottom:-2px; width:2px; background:var(--ink); right:${100-Math.min(100,(r.ref/maxV)*100)}%;" title="${T('المرجعي','Benchmark')}: ${fmtPct(r.ref)}"></div>
          </div>
          <div class="lbl" style="margin-top:2px;">
            <span style="font-size:10.5px; color:var(--ink-faint);">${T('مرجعي','Benchmark')}</span>
            <span class="num mono" style="font-size:10.5px; color:var(--ink-faint);">${fmtPct(r.ref)}</span>
          </div>
          <div class="lbl">
            <span style="font-size:10.5px; color:var(--ink-faint);">${T('الفارق عن المرجعي','Delta vs. Benchmark')}</span>
            <span class="num mono" style="font-size:10.5px;"><b style="color:${good?'var(--good)':'var(--bad)'};">${good?'+':''}${(r.delta*100).toFixed(1)} ${T('نقطة','pts')}</b></span>
          </div>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

/* تجميعة Waterfall على مستوى المحفظة كاملة (European Waterfall) مقابل توزيع الأرباح صفقة بصفقة
   (American Waterfall) — لحساب أثر "الاسترداد" (Clawback) لو دُفع للمدير عمولة تفوق استحقاقه الحقيقي
   على مستوى المحفظة بأكملها. منهجية مبسّطة: تُعامَل المحفظة كصفقة واحدة كبرى (نفس منطق ROC→Pref→Catch-up
   →تقسيم Carry المستخدم لكل فرصة على حدة)، تُطبَّق مرة واحدة على مجموع رأس المال الموزَّع/المُستثمَر لكل
   المحفظة — وليس محرك استحقاق تراكمي يومي بالتاريخ الفعلي لكل تدفق. الشروط المستخدمة (Hurdle/Carry/حصص
   التوزيع) هي متوسط مرجّح بحجم حقوق الملكية لكل فرصة (بما إنها قد تختلف فرصة عن أخرى في هذه الأداة).
   NOTE: A simplified fund-level aggregation — same ROC→Pref→Catch-up→Carry-split logic as each deal,
   applied once to portfolio totals, not a full date-accurate accrual engine. */
function portfolioWaterfall(list){
  let sumEquity=0, sumPIC=0, sumTotalDistrib=0, sumGpAmerican=0, sumLpAmerican=0, sumDevAmerican=0;
  let wHurdle=0, wCarry=0, wLp=0, wGp=0, wDev=0;
  let maxHorizon=0;
  const items = [];
  list.forEach(rec=>{
    const d = withDefaults(rec.data);
    const c = compute(d);
    if(!(c.equity>0)) return;
    sumEquity += c.equity;
    sumPIC += c.PIC || c.equity;
    sumTotalDistrib += c.totalDistrib||0;
    sumGpAmerican += c.gpTotal||0;
    sumLpAmerican += c.lpTotal||0;
    sumDevAmerican += c.devTotal||0;
    wHurdle += d.economics.hurdle*c.equity; wCarry += d.economics.carry*c.equity;
    wLp += d.economics.lpShare*c.equity; wGp += d.economics.gpShare*c.equity; wDev += d.economics.devShare*c.equity;
    maxHorizon = Math.max(maxHorizon, c.totalYears||0);
    items.push({ id:rec.id, name:d.meta.name||T('بدون اسم','Unnamed'), equity:c.equity, totalDistrib:c.totalDistrib, gpTotal:c.gpTotal, equityIRR:c.equityIRR });
  });
  if(sumEquity<=0) return null;
  const hurdle = wHurdle/sumEquity, carry = wCarry/sumEquity, lpShare = wLp/sumEquity, gpShare = wGp/sumEquity, devShare = wDev/sumEquity;

  const PIC = sumPIC || sumEquity;
  const roc = Math.min(PIC, sumTotalDistrib);
  let remaining = sumTotalDistrib - roc;
  const prefTarget = PIC*(Math.pow(1+hurdle, maxHorizon)-1);
  const pref = Math.min(remaining, Math.max(0,prefTarget));
  remaining -= pref;
  const catchupTarget = remaining>0 ? (carry/(1-carry))*pref : 0;
  const catchup = Math.min(remaining, Math.max(0,catchupTarget));
  remaining -= catchup;
  const lpStandard = (1-carry)*remaining;
  const carryPool = carry*remaining;
  const lpBonus = lpShare*carryPool;
  const gpManager = gpShare*carryPool;
  const devPromote = devShare*carryPool;
  const gpTotalEuro = catchup+gpManager;
  const lpTotalEuro = roc+pref+lpStandard+lpBonus;
  const devTotalEuro = devPromote;
  const clawback = Math.max(0, sumGpAmerican - gpTotalEuro);

  return {
    PIC, totalDistrib: sumTotalDistrib, hurdle, carry, lpShare, gpShare, devShare, maxHorizon,
    roc, pref, catchup, lpStandard, carryPool, lpBonus, gpManager, devPromote,
    gpTotalEuro, lpTotalEuro, devTotalEuro,
    gpTotalAmerican: sumGpAmerican, lpTotalAmerican: sumLpAmerican, devTotalAmerican: sumDevAmerican,
    clawback, dealCount: items.length, items,
  };
}

function renderPortfolioWaterfallPanel(k){
  const pw = portfolioWaterfall(k.list);
  if(!pw || pw.dealCount<2) return ''; // لا معنى لمقارنة المحفظة مقابل الصفقة الواحدة لفرصة واحدة فقط
  return `
  <div class="panel" style="margin-top:14px; padding:18px 20px;">
    <div class="panel-head" style="border:none; padding:0 0 4px;">
      <h2>💧 ${T('توزيع الأرباح على مستوى المحفظة الكاملة','Portfolio-Level Distribution Waterfall')} <span style="color:var(--ink-faint); font-weight:500;">— European vs. American Waterfall</span></h2>
    </div>
    <p class="note" style="margin:0 0 16px;">${T('مقارنة بين احتساب Carry صفقة بصفقة (Deal-by-Deal / American) — كما تُعرض كل فرصة على حدة أعلاه — واحتساب Carry على مستوى المحفظة كاملة كصفقة واحدة (European): في الهيكل الأوروبي، لا يستحق مدير الصندوق عمولته على الصفقات الرابحة إلا بعد أن تسترد المحفظة كاملة رأس مالها وعائدها التفضيلي (Hurdle) — فلو دُفعت له عمولة مبكرة على صفقات رابحة (أسلوب أمريكي) بينما صفقات أخرى لاحقة أضعف من المتوقع، يظهر "الاسترداد" (Clawback) أدناه كالمبلغ الذي يلتزم برده.','Comparing deal-by-deal (American) carry — as shown for each opportunity above — against carry computed on the whole portfolio as a single deal (European): under a European structure, the manager isn\'t entitled to carry until the WHOLE portfolio has returned its capital and preferred return, so if carry was paid early on winning deals (American-style) while other, later deals underperform, the "clawback" below is the amount the manager owes back.')}</p>
    <div class="kv" style="margin-bottom:14px;">
      <div class="k">${T('عدد الفرص المشمولة','Opportunities Included')}</div><div class="v">${pw.dealCount}</div>
      <div class="k">${T('إجمالي حقوق الملكية المُستثمَرة (PIC)','Total Paid-In Capital (PIC)')}</div><div class="v">${fmtSAR(pw.PIC)}</div>
      <div class="k">${T('إجمالي التوزيعات على مستوى المحفظة','Total Portfolio Distributions')}</div><div class="v">${fmtSAR(pw.totalDistrib)}</div>
      <div class="k">${T('نسبة العائد المُفضّل (Hurdle) المرجّحة','Weighted Hurdle Rate')}</div><div class="v">${fmtPct(pw.hurdle)}</div>
      <div class="k">${T('نسبة الكاري (Carry) المرجّحة','Weighted Carry')}</div><div class="v">${fmtPct(pw.carry)}</div>
    </div>
    <table class="report">
      <thead><tr><th>${T('البند','Item')}</th><th>${T('أسلوب صفقة بصفقة (American)','Deal-by-Deal (American)')}</th><th>${T('أسلوب المحفظة الكاملة (European)','Whole-Portfolio (European)')}</th></tr></thead>
      <tbody>
        <tr><td>${T('نصيب المستثمرين (LP)','LP Take')}</td><td class="num">${fmtSAR(pw.lpTotalAmerican)}</td><td class="num">${fmtSAR(pw.lpTotalEuro)}</td></tr>
        <tr><td>${T('نصيب مدير الصندوق (GP Carry)','GP Carry')}</td><td class="num">${fmtSAR(pw.gpTotalAmerican)}</td><td class="num">${fmtSAR(pw.gpTotalEuro)}</td></tr>
        <tr><td>${T('نصيب المطور (Developer Promote)','Developer Promote')}</td><td class="num">${fmtSAR(pw.devTotalAmerican)}</td><td class="num">${fmtSAR(pw.devTotalEuro)}</td></tr>
      </tbody>
    </table>
    <div class="kv" style="margin-top:14px;">
      <div class="k" style="font-weight:700;">${T('🎯 الاسترداد المطلوب من مدير الصندوق (Clawback)','🎯 Manager Clawback Required')}</div>
      <div class="v" style="font-weight:700; color:${pw.clawback>0?'var(--bad)':'var(--good)'};">${pw.clawback>0? fmtSAR(pw.clawback) : T('لا يوجد — الأسلوبان متوافقان تقريباً','None — both methods roughly agree')}</div>
    </div>
    <p class="note" style="margin-top:10px;">${T('ملاحظة منهجية: هذا احتساب مبسّط يُعامل المحفظة كصفقة واحدة كبرى بنفس منطق كل فرصة على حدة (استرداد رأس المال ← العائد التفضيلي ← Catch-up ← تقسيم الأرباح)، وليس محرك استحقاق تراكمي دقيق بتواريخ التدفقات الفعلية. الشروط المستخدمة (Hurdle/Carry/حصص التوزيع) هي متوسط مرجّح بحجم حقوق الملكية لكل فرصة.','Methodology note: this is a simplified calculation that treats the whole portfolio as one large deal using the same logic as each individual opportunity (return of capital → preferred return → catch-up → profit split), not a precise date-accurate accrual engine. The terms used (hurdle/carry/distribution shares) are an equity-weighted average across included opportunities.')}</p>
  </div>`;
}

function renderKPIs(){
  const k = portfolioKPIs();
  const cities = Array.from(new Set(opportunities.map(o=>o.data.meta.city).filter(Boolean))).sort();
  const filtersActive = dashFilterCity!=='all' || dashFilterType!=='all';
  return `
  <div class="panel" style="padding:12px 18px; margin-bottom:14px; display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
    <div style="font-weight:700; font-size:12.5px; color:var(--ink-soft); display:flex; align-items:center; gap:6px;">🎛️ ${T('فلاتر لوحة القيادة','Dashboard Filters')}</div>
    <select data-action="filter-city" style="border:1px solid var(--border); background:var(--paper); color:var(--ink); border-radius:8px; padding:7px 10px; font-size:12.5px;">
      <option value="all" ${dashFilterCity==='all'?'selected':''}>${T('كل المدن','All Cities')}</option>
      ${cities.map(c=>`<option value="${esc(c)}" ${dashFilterCity===c?'selected':''}>${esc(c)}</option>`).join('')}
    </select>
    <select data-action="filter-type" style="border:1px solid var(--border); background:var(--paper); color:var(--ink); border-radius:8px; padding:7px 10px; font-size:12.5px;">
      <option value="all" ${dashFilterType==='all'?'selected':''}>${T('كل الأنواع','All Types')}</option>
      ${Object.entries(OPP_TYPE_INFO).map(([tk,tv])=>`<option value="${tk}" ${dashFilterType===tk?'selected':''}>${tv.ic} ${T(tv.t,tv.en)}</option>`).join('')}
    </select>
    ${filtersActive? `<button class="btn btn-sm btn-ghost" data-action="filter-clear">✕ ${T('مسح الفلاتر','Clear Filters')}</button>`:''}
    ${filtersActive? `<span class="tag" style="background:var(--accent-soft); color:var(--accent-soft-ink);">${k.n_} ${T('من','of')} ${opportunities.length}</span>`:''}
  </div>

  <div class="dash-hero">
    <div class="dash-hero-card" style="--accent-color:var(--accent);"><span class="icon">🧮</span><div class="l">${T('عدد الفرص','Number of Opportunities')}</div><div class="v">${k.n_}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--gold);"><span class="icon">🏦</span><div class="l">${T('NAV التقديرية الإجمالية','Total Estimated NAV')}</div><div class="v" style="font-size:19px;">${fmtSAR(k.navSum)}</div><div class="sub">Net Asset Value — ${T('عند الاستقرار/الخروج','at stabilization/exit')}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--accent);"><span class="icon">📈</span><div class="l">${T('متوسط Project IRR','Average Project IRR')}</div><div class="v">${k.avgProjIrr!=null?fmtPct(k.avgProjIrr):'—'}</div><div class="sub">${T('غير مُمَوَّل (Unlevered)','Unlevered')}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--good);"><span class="icon">💰</span><div class="l">${T('متوسط ROI','Average ROI')}</div><div class="v">${k.avgRoi!=null?fmtPct(k.avgRoi):'—'}</div><div class="sub">${T('عائد نقدي على مدى العمر (Cash-on-Cash)','Lifetime cash-on-cash return')}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--gold);"><span class="icon">🎯</span><div class="l">${T('متوسط Equity IRR','Average Equity IRR')}</div><div class="v">${k.avgIrr!=null?fmtPct(k.avgIrr):'—'}</div></div>
  </div>

  ${k.blockedN>0? `<div class="panel" data-blocked-excluded="${k.blockedN}" style="margin:10px 0; padding:10px 14px; border:1px solid var(--bad);"><b style="color:var(--bad);">⛔ ${k.blockedN} ${T('فرصة محجوبة (مدخلات غير صالحة أو ناقصة) مستثناة من كل المجاميع والمتوسطات والرسوم أدناه','blocked opportunity(ies) (invalid or incomplete inputs) excluded from every total, average and chart below')}</b></div>` : ''}
  <div class="dash-section">
    <div class="dash-section-title"><span class="bar"></span>💼 ${T('الحجم والقيمة','Size and Value')}</div>
    <div class="kpis portfolio">
      <div class="kpi kpi-accent"><div class="l">${T('إجمالي حجم المحفظة (TPC)','Total Portfolio Size (TPC)')}</div><div class="v" style="font-size:17px;">${fmtSAR(k.tpcSum)}</div></div>
      <div class="kpi kpi-warn"><div class="l">${T('إجمالي الدين','Total Debt')}</div><div class="v" style="font-size:17px;">${fmtSAR(k.debtSum)}</div></div>
      <div class="kpi kpi-good"><div class="l">${T('إجمالي حقوق الملكية','Total Equity')}</div><div class="v" style="font-size:17px;">${fmtSAR(k.equitySum)}</div></div>
      <div class="kpi kpi-gold"><div class="l">${T('متوسط MOIC','Average MOIC')}</div><div class="v">${k.avgMoic!=null? k.avgMoic.toFixed(2)+'×':'—'}</div></div>
      <div class="kpi ${k.avgDscr==null?'':k.avgDscr>=1.25?'kpi-good':k.avgDscr>=1.0?'kpi-warn':'kpi-bad'}"><div class="l">${T('متوسط DSCR (أدنى)','Average DSCR (min)')}</div><div class="v">${k.avgDscr!=null? k.avgDscr.toFixed(2)+'×':'—'}</div></div>
    </div>
  </div>

  <div class="dash-section">
    <div class="dash-section-title"><span class="bar"></span>🎯 ${T('مقابل السوق المرجعي','vs. Reference Market')}</div>
    <div class="kpis portfolio">
      <div class="kpi kpi-accent"><div class="l">${T('متوسط Yield on Cost','Average Yield on Cost')}</div><div class="v">${k.avgYoc!=null? fmtPct(k.avgYoc):'—'}</div></div>
      <div class="kpi kpi-gold"><div class="l">${T('متوسط WACC (تكلفة رأس المال)','Average WACC (cost of capital)')}</div><div class="v">${k.avgWacc!=null? fmtPct(k.avgWacc):'—'}</div></div>
      <div class="kpi kpi-ink"><div class="l">${T('متوسط NIY المرجعي (حسب نوع الاستخدام)','Average benchmark NIY (by use type)')}</div><div class="v">${k.avgNiy!=null? fmtPct(k.avgNiy):'—'}</div></div>
      <div class="kpi ${(k.avgYoc!=null && k.avgNiy!=null)?((k.avgYoc-k.avgNiy)>=0?'kpi-good':'kpi-bad'):''}"><div class="l">${T('فارق Yield on Cost عن NIY المرجعي','Yield on Cost gap vs. benchmark NIY')}</div><div class="v">${(k.avgYoc!=null && k.avgNiy!=null)? fmtPct(k.avgYoc-k.avgNiy):'—'}</div></div>
    </div>
  </div>

  <div class="dash-section">
    <div class="dash-section-title"><span class="bar"></span>✅ ${T('الأحكام الاستثمارية','Investment Verdicts')}</div>
    <div class="kpis portfolio">
      <div class="kpi kpi-good"><div class="l">🟢 ${T('قوي','Strong')}</div><div class="v">${k.good}</div></div>
      <div class="kpi kpi-warn"><div class="l">🟡 ${T('تحت المراجعة','Under Review')}</div><div class="v">${k.warn}</div></div>
      <div class="kpi kpi-bad"><div class="l">🔴 ${T('دون المعايير','Below Standards')}</div><div class="v">${k.bad}</div></div>
      ${k.blockedN>0? `<div class="kpi kpi-bad"><div class="l">⛔ ${T('غير معتمد (مدخلات)','Not approved (inputs)')}</div><div class="v">${k.blockedN}</div></div>` : ''}
    </div>
  </div>
  ${k.n_>0? `
  <div class="panel" style="margin-top:14px; padding:18px 20px;">
    <div class="panel-head" style="border:none; padding:0 0 12px;"><h2>📊 ${T('لوحة القيادة','Dashboard')} <span style="color:var(--ink-faint); font-weight:500;">— Portfolio Dashboard</span></h2></div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px,1fr)); gap:22px;">
      <div><p class="step-sub" style="margin:0 0 6px;">${T('تركيبة المحفظة حسب النوع (TPC)','Portfolio mix by type (TPC)')}</p><div style="position:relative; height:190px;"><canvas id="chart-portfolio-type"></canvas></div></div>
      <div><p class="step-sub" style="margin:0 0 6px;">${T('توزيع الفرص حسب الحكم الاستثماري','Opportunity distribution by verdict')}</p><div style="position:relative; height:190px;"><canvas id="chart-portfolio-verdict"></canvas></div></div>
      <div><p class="step-sub" style="margin:0 0 6px;">${T('حجم المحفظة حسب المدينة (TPC)','Portfolio size by city (TPC)')}</p><div style="position:relative; height:190px;"><canvas id="chart-portfolio-city"></canvas></div></div>
      <div><p class="step-sub" style="margin:0 0 6px;">Equity IRR ${T('لكل فرصة','per opportunity')}</p><div style="position:relative; height:190px;"><canvas id="chart-portfolio-irr"></canvas></div></div>
      <div style="grid-column:1/-1;"><p class="step-sub" style="margin:0 0 6px;">${T('عدد الفرص المُضافة عبر الوقت','Opportunities added over time')}</p><div style="position:relative; height:170px;"><canvas id="chart-portfolio-timeline"></canvas></div></div>
    </div>
  </div>
  ${renderBenchmarkPanel(k)}
  ${renderPortfolioWaterfallPanel(k)}
  `:''}`;
}

/* =========================================================================
   مقارنة الفرص — Comparison view
   ========================================================================= */
function renderCompare(){
  if(!compareOpen) return '';
  const recs = compareIds.map(id=>opportunities.find(o=>o.id===id)).filter(Boolean);
  if(recs.length<2) return '';
  const rows0 = [
    [T('نوع الفرصة','Opportunity Type'), o=>`${OPP_TYPE_INFO[o.data.meta.oppType].ic} ${T(OPP_TYPE_INFO[o.data.meta.oppType].t,OPP_TYPE_INFO[o.data.meta.oppType].en)}`],
    [T('المدينة / الحي / الفئة','City / Neighborhood / Tier'), o=>`${esc(o.data.meta.city)} · ${esc(o.data.meta.neighborhood||'—')} · ${esc(o.data.meta.tier)}`],
    [T('إجمالي تكلفة المشروع (TPC)','Total Project Cost (TPC)'), o=>fmtSAR(compute(o.data).TPC)],
    [T('حقوق الملكية','Equity'), o=>fmtSAR(compute(o.data).equity)],
    [T('الدين','Debt'), o=>fmtSAR(compute(o.data).debt)],
    ['Equity IRR', o=>{ const c=compute(o.data), g=metricGuard(withDefaults(o.data),c); return g?blockedBadge(g):fmtPct(c.equityIRR); }],
    ['Project IRR', o=>{ const c=compute(o.data), g=metricGuard(withDefaults(o.data),c); return g?blockedBadge(g):fmtPct(c.projectIRR); }],
    ['MOIC', o=>{ const c=compute(o.data), g=metricGuard(withDefaults(o.data),c); return g?blockedBadge(g):c.MOIC.toFixed(2)+'×'; }],
    [T('DSCR الأدنى','Minimum DSCR'), o=>{const c=compute(o.data); return c.dscrMin!=null?c.dscrMin.toFixed(2)+'×':'—';}],
    ['WACC', o=>fmtPct(compute(o.data).WACC)],
    [T('NAV التقديرية','Estimated NAV'), o=>fmtSAR(compute(o.data).NAV)],
    ['ROI', o=>fmtPct(compute(o.data).ROI)],
    [T('NPV المشروع','Project NPV'), o=>fmtSAR(compute(o.data).npvProject)],
    [T('مدة الصندوق','Holding Period'), o=>compute(o.data).totalYears+' '+T('سنة','yrs')],
    [T('الحكم','Verdict'), o=>{const c=compute(o.data); if(metricGuard(withDefaults(o.data),c)) return '⛔ '+T('غير معتمد','Not approved'); return c.verdict==='good'?'🟢 '+T('قوي','Strong'):c.verdict==='warn'?'🟡 '+T('مراجعة','Review'):'🔴 '+T('دون المعايير','Below Standards');}],
  ];
  /* 3A-2c: كل صف محسوب (غير الهوية) يُستبدل بشارة «غير معتمد» لأي فرصة محجوبة — لا رقم مالي يظهر في المقارنة. */
  const rows = rows0.map(([label,fn],i)=> i<2 ? [label,fn] : [label, o=>{ const g = oppMetricGuard(o); return g? blockedBadge(g) : fn(o); }]);
  return `<div class="panel" style="margin-top:16px;">
    <div class="panel-head">
      <h2>⇄ ${T('مقارنة الفرص','Compare Opportunities')} <span style="color:var(--ink-faint); font-weight:500;">— Opportunity Comparison</span></h2>
      <button class="btn btn-sm btn-ghost" data-action="close-compare">✕ ${T('إغلاق','Close')}</button>
    </div>
    <div class="tablewrap"><table class="report">
      <thead><tr><th></th>${recs.map(r=>`<th style="direction:rtl; unicode-bidi:plaintext;">${esc(r.data.meta.name||r.id)}</th>`).join('')}</tr></thead>
      <tbody>
        ${rows.map(([label,fn])=>`<tr><td style="font-weight:600;">${label}</td>${recs.map(r=>`<td class="num" style="direction:rtl; unicode-bidi:plaintext;">${fn(r)}</td>`).join('')}</tr>`).join('')}
      </tbody>
    </table></div>
  </div>`;
}

function sortedOpportunities(){
  const arr = opportunities.slice();
  const _blk = new Map(); const isBlk = o=>{ if(!_blk.has(o.id)) _blk.set(o.id, !!oppMetricGuard(o)); return _blk.get(o.id); };
  const numericSort = (sortKey==='tpc'||sortKey==='irr'||sortKey==='moic'||sortKey==='verdict');
  arr.sort((a,b)=>{
    if(numericSort){ const ba=isBlk(a), bb=isBlk(b); if(ba||bb){ if(ba&&bb) return 0; /* المحجوبة دائمًا في آخر القائمة: لا ترتيب يكشف أرقامها */ return ba?1:-1; } }
    function val(o){
      if(sortKey==='name') return o.data.meta.name||'';
      if(sortKey==='city') return o.data.meta.city||'';
      if(sortKey==='type') return o.data.meta.oppType||'';
      if(sortKey==='tpc') return compute(o.data).TPC;
      if(sortKey==='irr') return compute(o.data).equityIRR||-999;
      if(sortKey==='moic') return compute(o.data).MOIC||0;
      if(sortKey==='verdict') return ({good:2,warn:1,bad:0})[compute(o.data).verdict];
      return o.data.meta.updatedAt||o.data.meta.createdAt||'';
    }
    const va=val(a), vb=val(b);
    let cmp = typeof va==='string'? va.localeCompare(vb) : (va-vb);
    return sortDir==='asc'? cmp : -cmp;
  });
  return arr;
}

function renderTable(){
  const rows = sortedOpportunities();
  if(rows.length===0){
    return `<div class="panel"><div class="empty">
      <div class="display">${T('لا توجد فرص مسجّلة بعد','No opportunities recorded yet')}</div>
      <p>${T('ابدأ بإضافة أول فرصة عقارية لبناء قاعدة بياناتك الاحترافية','Start by adding your first real estate opportunity to build your professional database')}</p>
      <button class="btn btn-primary" data-action="open-wizard" style="margin-top:8px;">＋ ${T('فرصة جديدة','New Opportunity')}</button>
    </div></div>`;
  }
  const th = (key,label)=>`<th data-action="sort" data-key="${key}">${label} ${sortKey===key?(sortDir==='asc'?'▲':'▼'):''}</th>`;
  return `<div class="panel">
    <div class="panel-head">
      <h2>📊 ${T('مستكشف الفرص العقارية','Real Estate Opportunity Explorer')} <span style="color:var(--ink-faint); font-weight:500;">— Real Estate Opportunity Explorer</span></h2>
      <div style="display:flex; gap:8px; align-items:center;">
        ${compareIds.length>0? `<span class="tag" style="background:var(--surface-2);">${compareIds.length} ${T('مُحددة للمقارنة','selected to compare')}</span>`:''}
        ${compareIds.length>0? `<button class="btn btn-sm btn-ghost" data-action="clear-compare">${T('إلغاء التحديد','Clear Selection')}</button>`:''}
        <button class="btn btn-sm" data-action="open-compare" ${compareIds.length<2?'disabled':''}>⇄ ${T('مقارنة الفرص المحددة','Compare Selected')}</button>
        <button class="btn btn-primary" data-action="open-wizard">＋ ${T('فرصة جديدة','New Opportunity')}</button>
      </div>
    </div>
    <div class="tablewrap"><table class="db">
      <thead><tr>
        <th></th>${th('name',T('الفرصة','Opportunity'))}${th('type',T('النوع','Type'))}${th('city',T('المدينة','City'))}
        <th>${T('الفئة','Tier')}</th>${th('tpc','TPC')}${th('irr','Equity IRR')}${th('moic','MOIC')}${th('verdict',T('الحكم','Verdict'))}<th></th>
      </tr></thead>
      <tbody>
        ${rows.map(o=>{
          const c = compute(o.data);
          const ti = OPP_TYPE_INFO[o.data.meta.oppType];
          const _g = metricGuard(withDefaults(o.data), c);
          const vcls = _g?'verdict-bad':c.verdict==='good'?'verdict-good':c.verdict==='warn'?'verdict-warn':'verdict-bad';
          const vlbl = _g?'⛔ '+T('غير معتمد','Not approved'):c.verdict==='good'?'🟢 '+T('قوي','Strong'):c.verdict==='warn'?'🟡 '+T('مراجعة','Review'):'🔴 '+T('دون المعايير','Below Standards');
          return `<tr data-action="open-detail" data-id="${o.id}">
            <td><input type="checkbox" data-action="toggle-compare" data-id="${o.id}" ${compareIds.includes(o.id)?'checked':''}></td>
            <td><b>${esc(o.data.meta.name||T('بدون اسم','Unnamed'))}</b><div style="font-size:11px;color:var(--ink-faint);" class="mono">${o.id}</div></td>
            <td><span class="tag tag-${o.data.meta.oppType==='income'?'income':o.data.meta.oppType==='development'?'dev':'land'}">${ti ? ti.ic + ' ' + T(ti.t,ti.en) : T('نوع غير محدد','Unknown type')}</span></td>
            <td>${esc(o.data.meta.city)}</td>
            <td>${esc(o.data.meta.tier)}</td>
            <td class="num mono">${_g?blockedBadge(_g):fmtSAR(c.TPC)}</td>
            <td class="num mono">${_g?blockedBadge(_g):fmtPct(c.equityIRR)}</td>
            <td class="num mono">${_g?blockedBadge(_g):c.MOIC.toFixed(2)+'×'}</td>
            <td><span class="tag ${vcls}">${vlbl}</span></td>
            <td>${canEditOpp(o)? `<button class="btn btn-sm btn-ghost" data-action="delete-opp" data-id="${o.id}" title="${T('حذف','Delete')}">🗑️</button>` : `<span title="${T('فرصة أضافها زميل آخر — للحذف تواصل معه أو مع الأدمن','Added by another teammate — contact them or the admin to delete')}" style="color:var(--ink-faint); font-size:12px;">🔒</span>`}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table></div>
  </div>`;
}

/* =========================================================================
   المذكرة التفصيلية — Detail / IC-memo view
   ========================================================================= */
function checkRow(c){
  const rows = c.checks.filter(x=>!x.skip && x.v!=null && isFinite(x.v));
  return rows.map(r=>{
    const pass = r.v>=r.min;
    const vs = r.fmt==='pct'? fmtPct(r.v) : r.v.toFixed(2)+'×';
    const ms = r.fmt==='pct'? fmtPct(r.min) : (r.min == null ? '—' : r.min.toFixed(2))+'×';
    return `<tr><td>${r.k}</td><td class="num">${vs}</td><td class="num">≥ ${ms}</td>
      <td><span class="pill" style="background:${pass?'var(--good-soft)':'var(--bad-soft)'};color:${pass?'var(--good)':'var(--bad)'}">${pass?'✅ '+T('متجاوز','Passed'):'❌ '+T('دون الهدف','Below Target')}</span></td></tr>`;
  }).join('');
}

function barRow(label,val,total,color){
  const pct = total>0? Math.max(0,Math.min(100,(val/total)*100)) : 0;
  return `<div class="barrow"><div class="lbl"><span>${label}</span><span class="num mono">${fmtSAR(val)}</span></div>
    <div class="track"><div class="fill" style="width:${pct}%; background:${color};"></div></div>
    <div class="lbl" style="margin-top:2px;"><span></span><span class="num mono" style="font-size:10.5px; color:var(--ink-faint);">${fmtPct(pct/100)}</span></div></div>`;
}

function memoHeaderHtml(rec,d,ti,reportDates,vcls,vlbl){
  return `
  <div class="memo" data-print-date="${esc(reportDates.asOfText)}">
    <div class="print-run-header">
      <span>${esc(branding.companyName||T('أوبال القابضة','Opal Holding'))} — ${esc(d.meta.name||T('بدون اسم','Unnamed'))}</span>
      <span>${T('مستكشف الفرص العقارية','Opal Real Estate Opportunity Explorer')} · ${T('تاريخ سريان البيانات','As-of Date')}: ${esc(reportDates.asOfText)}</span>
    </div>
    <div class="print-letterhead">
      ${branding.logoDataUrl? `<img src="${branding.logoDataUrl}" alt="${esc(branding.companyName||T('شعار الشركة','Company Logo'))}" class="print-letterhead-logo">` : ''}
      <div class="print-letterhead-text">
        <div class="print-letterhead-company">${esc(branding.companyName||'')}</div>
        <div class="print-letterhead-app">${T('مستكشف الفرص العقارية','Opal Real Estate Opportunity Explorer')} · Opal Real Estate Opportunity Explorer</div>
        <div class="print-letterhead-date">${T('تاريخ سريان البيانات','As-of Date')} ${esc(reportDates.asOfText)} · ${T('تم إنشاؤه في','Generated on')} ${esc(reportDates.generatedText)}</div>
      </div>
    </div>
    <div class="memo-hero">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:16px; flex-wrap:wrap;">
        <div>
          <div class="eyebrow">${T('مذكرة تقييم فرصة استثمارية','Investment Opportunity Memo')} — ${esc(rec.id)}</div>
          <h2>${esc(d.meta.name||T('فرصة بدون اسم','Unnamed Opportunity'))}</h2>
          <div class="meta">
            <span>📍 ${esc(d.meta.city)} · ${esc(d.meta.neighborhood||'—')} · ${esc(d.meta.tier)}</span>
            <span>${ti.ic} ${T(ti.t,ti.en)}</span>
            <span>🗓️ ${T('تاريخ سريان البيانات','As-of Date')}: ${esc(reportDates.asOfText)}</span>
            ${d.meta.updatedBy? `<span>👤 ${T('آخر تعديل','Last edited by')}: ${esc(d.meta.updatedBy)}</span>` : (d.meta.createdBy? `<span>👤 ${T('أضافها','Added by')}: ${esc(d.meta.createdBy)}</span>` : '')}
          </div>
        </div>
        <div class="small-btns">
          ${canEditOpp(rec)? `
          <button class="btn btn-sm" data-action="edit-opp" data-id="${rec.id}">✎ ${T('تعديل','Edit')}</button>
          <button class="btn btn-sm btn-danger" data-action="delete-opp" data-id="${rec.id}">🗑️ ${T('حذف','Delete')}</button>` : `
          <span class="tag" style="background:var(--surface-3); color:var(--ink-faint);" title="${T('فرصة أضافها زميل آخر','Added by another teammate')}">🔒 ${T('عرض فقط — أضافها زميل آخر','View only — added by a teammate')}</span>`}
          <button class="btn btn-sm btn-ghost" data-action="close-detail">✕ ${T('إغلاق','Close')}</button>
        </div>
      </div>
      <div class="verdict-banner ${vcls}">${vlbl}</div>
    </div>`;
}
function renderBlockedMemo(rec,d,c,g,ti,reportDates,vcls,vlbl){
  /* Phase 3A-2b — when inputs are invalid/incomplete NO profitability figure is rendered anywhere
     in the memo (no KPIs, sensitivity, benchmark, optimizer, scenarios, feature sections).
     Only identity, the not-approved verdict, the alert center and an explanatory note. */
  return `
  ${memoHeaderHtml(rec,d,ti,reportDates,vcls,vlbl)}${renderMemoTopExtensions(d,c,rec,{ interactive: true })}
    <div class="section" data-blocked-memo="1">
      <h3>⛔ ${T('تم حجب مؤشرات الربحية والتحليلات','Profitability metrics and analyses are withheld')}</h3>
      <p>${T('لا تُعرض هنا أي نتائج (العائد، المضاعف، الحساسية، المعايير، السيناريوهات، المحسِّن) ولا يمكن تصديرها حتى تُصحَّح المدخلات الموضَّحة أعلاه. هذا الحجب لا يغيّر البيانات المحفوظة ولا يمنع الحفظ.','No results (returns, multiples, sensitivity, benchmarks, scenarios, optimizer) are shown here or can be exported until the inputs listed above are corrected. Withholding does not change saved data or block saving.')}</p>
      ${canEditOpp(rec)? `<button class="btn btn-sm btn-primary" data-action="edit-opp" data-id="${rec.id}">✎ ${T('فتح التعديل لتصحيح المدخلات','Open editing to correct inputs')}</button>` : ''}
    </div>
  </div>`;
}
function renderDetail(id){
  const rec = opportunities.find(o=>o.id===id);
  if(!rec) return '';
  const d = withDefaults(rec.data), c = compute(d);
  const ti = OPP_TYPE_INFO[d.meta.oppType];
  const reportDates = reportDateMeta(d);
  const _g = metricGuard(d,c);
  if(_g) return renderBlockedMemo(rec,d,c,_g,ti,reportDates,'verdict-bad',blockedVerdictLabel(_g));
  const vcls = _g?'verdict-bad':c.verdict==='good'?'verdict-good':c.verdict==='warn'?'verdict-warn':'verdict-bad';
  const vlbl = _g?blockedVerdictLabel(_g):c.verdict==='good'?'🟢 '+T('التوصية: قابلة للعرض على لجنة الاستثمار','Recommendation: Ready to present to the Investment Committee'):c.verdict==='warn'?'🟡 '+T('التوصية: تحت المراجعة — تحتاج تحسين مؤشرات محددة','Recommendation: Under review — specific metrics need improvement'):'🔴 '+T('التوصية: دون معايير القبول — تحتاج إعادة هيكلة','Recommendation: Below acceptance standards — needs restructuring');

  return `${memoHeaderHtml(rec,d,ti,reportDates,vcls,vlbl)}${renderMemoTopExtensions(d,c,rec,{ interactive: true })}

    <div class="kpis">
      <div class="kpi"><div class="l">Equity IRR${c.holdStrategy==='perpetual_hold'?' ('+T('دفترية','Book')+' / Mark-to-Market)':''}</div><div class="v">${_g?blockedBadge(_g):fmtPct(c.equityIRR)}</div></div>
      <div class="kpi"><div class="l">Project IRR (Unlevered)</div><div class="v">${_g?blockedBadge(_g):fmtPct(c.projectIRR)}</div></div>
      <div class="kpi"><div class="l">MOIC${c.holdStrategy==='perpetual_hold'?' ('+T('دفترية','Book')+')':''}</div><div class="v">${_g?blockedBadge(_g):c.MOIC.toFixed(2)+'<small>×</small>'}</div></div>
      <div class="kpi"><div class="l">DSCR (${T('أدنى','min')})</div><div class="v" style="font-size:17px;">${c.dscrMin!=null?c.dscrMin.toFixed(2):'—'}<small>×</small></div></div>
      <div class="kpi"><div class="l">DSCR (${T('متوسط','avg')})</div><div class="v" style="font-size:17px;">${c.dscrAvg!=null?c.dscrAvg.toFixed(2):'—'}<small>×</small></div></div>
      <div class="kpi"><div class="l">WACC</div><div class="v">${fmtPct(c.WACC)}</div></div>
    </div>
    <div class="kpis" style="margin-top:12px;">
      <div class="kpi"><div class="l">${T('NAV التقديرية (عند الاستقرار/الخروج)','Estimated NAV (at stabilization/exit)')}</div><div class="v" style="font-size:17px;">${fmtSAR(c.NAV)}</div></div>
      <div class="kpi"><div class="l">${T('ROI (عائد نقدي على مدى العمر)','ROI (lifetime cash-on-cash)')}</div><div class="v">${fmtPct(c.ROI)}</div></div>
      <div class="kpi"><div class="l">${T('فترة استرداد رأس المال','Payback Period')}</div><div class="v">${c.paybackPeriod!=null? c.paybackPeriod.toFixed(1)+' '+T('سنة','yrs') : T('لم يُسترد بالكامل خلال المدة','Not fully recovered within hold period')}</div></div>
    </div>
    ${d.zakat && d.zakat.enabled? `
    <div class="section" style="margin-top:0;">
      <h3><span class="n">💡</span> ${T('أثر الزكاة الشرعية على عائد المستثمر (تقدير توضيحي)','Zakat Impact on Investor Return (Illustrative Estimate)')}</h3>
      <p style="color:var(--ink-faint); font-size:13px; margin:0 0 12px;">${T('تقدير مبسّط فقط — نسبة سنوية ثابتة مفترضة على رأس المال المستثمر، وليس احتساباً زكوياً معتمداً على وعاء زكاة فعلي (يعتمد على تفاصيل الأصول والمطلوبات ونوع الصندوق). لا ينطبق بالضرورة على مستثمر أجنبي يخضع لضريبة استقطاع مختلفة. راجع مستشاراً شرعياً/زكوياً معتمداً قبل الاعتماد على هذا الرقم.','A simplified estimate only — a flat assumed annual rate on invested capital, not an accredited Zakat calculation based on an actual Zakat base (which depends on asset/liability details and fund type). Does not necessarily apply to a foreign investor subject to a different withholding tax. Consult an accredited Zakat/Sharia advisor before relying on this figure.')}</p>
      <div class="kv">
        <div class="k">Equity IRR (${T('قبل الزكاة','before Zakat')})</div><div class="v">${c.equityIRR!=null? fmtPct(c.equityIRR) : '—'}</div>
        <div class="k">Equity IRR (${T('بعد تقدير الزكاة','after estimated Zakat')})</div><div class="v"><b>${c.equityIRRAfterZakat!=null? fmtPct(c.equityIRRAfterZakat) : '—'}</b></div>
        <div class="k">MOIC (${T('قبل الزكاة','before Zakat')})</div><div class="v">${c.MOIC.toFixed(2)}×</div>
        <div class="k">MOIC (${T('بعد تقدير الزكاة','after estimated Zakat')})</div><div class="v"><b>${c.MOICAfterZakat!=null? c.MOICAfterZakat.toFixed(2)+'×' : '—'}</b></div>
        <div class="k">${T('إجمالي الزكاة التقديرية على مدى العمر','Total Estimated Zakat Over Hold Period')}</div><div class="v">${fmtSAR(c.totalZakatEstimate)}</div>
      </div>
    </div>`:''}
    ${d.vat && d.vat.enabled? `
    <div class="section" style="margin-top:0;">
      <h3><span class="n">🧾</span> ${T('أثر ضريبة القيمة المضافة (VAT)','Value-Added Tax (VAT) Impact')}</h3>
      <p style="color:var(--ink-faint); font-size:13px; margin:0 0 12px;">${T('حسب نوع الاستخدام الرئيسي المختار — تحقق دائماً من آخر تحديث للنظام ومن وضع التسجيل الضريبي الفعلي قبل الاعتماد على هذا التقدير.','Based on the selected primary use type — always verify the latest regulation and the actual VAT registration status before relying on this estimate.')}</p>
      <div class="kv">
        <div class="k">${T('المعاملة الضريبية','VAT Treatment')}</div><div class="v" style="font-family:inherit; font-size:12.5px;">${c.vatIsResidentialExempt? T('معفاة (استخدام سكني)','Exempt (residential use)') : T('خاضعة للنسبة الأساسية ('+fmtPct(d.vat.ratePct)+')','Standard-rated ('+fmtPct(d.vat.ratePct)+')')}</div>
        ${c.vatIsResidentialExempt? `
        <div class="k">${T('إجمالي ضريبة المدخلات غير المستردة (تكلفة حقيقية)','Total Irrecoverable Input VAT (real cost)')}</div><div class="v" style="color:var(--bad); font-weight:600;">−${fmtSAR(c.totalVatIrrecoverableCost)}</div>` : `
        <div class="k">${T('إجمالي الضريبة المُقدَّرة على الإيراد (إفصاحي فقط، لا يخصم من NOI)','Total Estimated VAT on Revenue (disclosure only, not deducted from NOI)')}</div><div class="v">${fmtSAR(c.totalVatOnRevenueInfo)}</div>`}
      </div>
    </div>`:''}
    ${d.constructionFinancing? `
    <div class="section" style="margin-top:0;">
      <h3><span class="n">💡</span> ${T('التمويل الفعلي — على تكلفة الإنشاء فقط','Actual Financing — Construction Cost Only')} (${esc(d.constructionFinancing.note||'')})</h3>
      <p style="color:var(--ink-faint); font-size:13px; margin:0 0 12px;">
${T('المؤشرات أعلاه (Equity IRR / Project IRR / MOIC) محسوبة بافتراض شراء الأرض كاملة كاش — سيناريو استراتيجي/مرجعي فقط. الأرقام هنا تعكس وضع العميل الفعلي (الأرض مملوكة، التمويل على الإنشاء فقط) وهي المقياس المعتمد لقرار التمويل الفعلي.','The metrics above (Equity IRR / Project IRR / MOIC) assume the land is purchased fully in cash — a strategic/reference scenario only. The figures here reflect the clients actual situation (land already owned, financing on construction only) and are the metric used for the actual financing decision.')}
      </p>
      <div class="kv">
        <div class="k">${T('إجمالي التكلفة الإنشائية (تسليم مفتاح، شامل عمولة المقاول)','Total Construction Cost (turnkey, incl. contractor fee)')}</div><div class="v">${fmtSAR(d.constructionFinancing.fullConstructionCost)}</div>
        <div class="k">${T('إجمالي قابل للتمويل (إنشاء + أتعاب مطوّر + رسوم)','Total Fundable (construction + developer fee + costs)')}</div><div class="v">${fmtSAR(d.constructionFinancing.totalFundable)}</div>
        <div class="k">${T('القرض البنكي','Bank Loan')} (${fmtPct(d.constructionFinancing.ltcPct)} LTC)</div><div class="v">${fmtSAR(d.constructionFinancing.bankLoan)}</div>
        <div class="k">${T('النقد المطلوب من المالك/المستثمرين','Cash Required from Owner/Investors')}</div><div class="v" style="font-weight:700;">${fmtSAR(d.constructionFinancing.cashRequiredFromOwnerOrInvestors)}</div>
        <div class="k">${T('DSCR على تمويل الإنشاء','DSCR on Construction Financing')}</div><div class="v">${(d.constructionFinancing.dscr||0).toFixed(2)}×</div>
        <div class="k">${T('العائد النقدي السنوي (Cash-on-Cash)','Annual Cash Yield (Cash-on-Cash)')}</div><div class="v">${fmtPct(d.constructionFinancing.cashOnCashYieldPct)}</div>
        ${d.constructionFinancing.ownerActualIRR!=null? `<div class="k">Owner Actual Equity IRR (10 ${T('سنوات، بدون بيع','years, no sale')})</div><div class="v" style="font-weight:700;">${fmtPct(d.constructionFinancing.ownerActualIRR)}</div>`:''}
        ${d.constructionFinancing.ownerActualMOIC!=null? `<div class="k">${T('مضاعف رأس المال الفعلي للمالك (MOIC)','Owner Actual MOIC')}</div><div class="v">${d.constructionFinancing.ownerActualMOIC.toFixed(2)}×</div>`:''}
        <div class="k">${T('قيمة الأرض (للعلم فقط، غير مموَّلة)','Land Value (informational only, not financed)')}</div><div class="v">${fmtSAR(d.constructionFinancing.landValueInformationalOnly)}</div>
      </div>
      ${d.constructionFinancing.sourceFile? `<p class="note" style="margin-top:8px; font-size:12px;">${T('المرجع الرسمي للمعادلات الكاملة','Official reference for the full formulas')}: ${esc(d.constructionFinancing.sourceFile)}</p>`:''}
    </div>`:''}
    ${c.holdStrategy==='perpetual_hold'? `
    <div class="section" style="margin-top:0;">
      <h3><span class="n">💡</span> ${T('صندوق دخل دائم — عائد نقدي محقق مقابل عائد دفتري','Perpetual Income Fund — Realized Cash vs. Book Return')} (Perpetual Hold — Cash-Only vs Mark-to-Market)</h3>
      <p style="color:var(--ink-faint); font-size:13px; margin:0 0 12px;">
${T('هذا الأصل يُحتفظ به إلى ما لا نهاية ولا يُباع — لذا يُعرض مؤشرا أداء منفصلان: الأول','This asset is held indefinitely and is never sold — so two separate performance metrics are shown: the first is')} "${T('دفتري','book')}" ${T('يفترض بيع افتراضي/تقييم للأصل في نهاية أفق التحليل','assumes a hypothetical sale/valuation of the asset at the end of the analysis horizon')} (${fmtNum(c.totalYears)} ${T('سنة','yrs')}) ${T('شاملاً القيمة المتبقية غير المحققة، والثاني','including the unrealized residual value, and the second is')} "${T('نقدي محقق فقط','realized cash only')}" ${T('يعكس التوزيعات النقدية الفعلية التي استلمها المستثمر دون افتراض أي بيع — وهو المقياس الأكثر تحفظاً وواقعية لصندوق لا ينوي بيع الأصل.','reflects the actual cash distributions the investor received with no assumed sale — the more conservative, realistic metric for a fund that does not intend to sell the asset.')}
      </p>
      <div class="kv">
        <div class="k">Equity IRR — ${T('نقدي محقق فقط','realized cash only')} (Cash-Only)</div><div class="v">${fmtPct(c.equityIRRCashOnly)}</div>
        <div class="k">MOIC — ${T('نقدي محقق فقط','realized cash only')} (Cash-Only)</div><div class="v">${c.MOICCashOnly.toFixed(2)}×</div>
        <div class="k">${T('إجمالي التوزيعات النقدية المحققة','Total Realized Cash Distributions')}</div><div class="v">${fmtSAR(c.totalDistribCashOnly)}</div>
        <div class="k">${T('دورة إعادة التمويل','Refinance Cycle')}</div><div class="v">${T('كل','Every')} ${fmtNum(d.income.refinance.intervalYears)} ${T('سنوات','years')}</div>
        <div class="k">${T('نسبة التمويل عند إعادة التمويل (LTV)','Refinance LTV')}</div><div class="v">${fmtPct(d.income.refinance.refiLtv)}</div>
      </div>
    </div>`:''}
    ${c.holdStrategy==='refinance_close'? `
    <div class="section" style="margin-top:0;">
      <h3><span class="n">💡</span> ${T('إغلاق الصندوق عبر إعادة التمويل','Closing the Fund via Refinance')} (Refinance to Close)</h3>
      <p style="color:var(--ink-faint); font-size:13px; margin:0;">
${T('بدلاً من بيع الأصل في نهاية المدة، يقوم الصندوق بإعادة تمويل العقار (قرض جديد بنسبة','Instead of selling the asset at the end of the term, the fund refinances the property (a new loan at')} LTV ${fmtPct(d.income.refinance.refiLtv)} ${T('من قيمته السوقية)، وسداد الدين القائم، وتوزيع الفائض على المستثمرين — مع بقاء الملكية والقيمة المتبقية للأصل دون تحققها نقداً، وتفادي تكاليف بيع/تصرف كاملة (سمسرة، رسوم قانونية، رسوم تصرفات عقارية).','of its market value), pays off the existing debt, and distributes the surplus to investors — while ownership and the asset residual value remain unrealized in cash, avoiding full disposal costs (brokerage, legal fees, real estate transaction fees).')}
      </p>
    </div>`:''}

    <div class="chart-box" style="padding:16px 18px; margin-bottom:16px;">
      <p class="step-sub" style="margin:0 0 10px;">${T('مسار التدفقات النقدية لحقوق الملكية سنوياً','Annual equity cash flow profile')} (Equity Cash Flow Profile)</p>
      <div style="position:relative; height:220px;"><canvas id="chart-cashflow" data-opp-id="${esc(rec.id)}"></canvas></div>
    </div>

    <div class="grid-2col">
      <div style="display:flex; flex-direction:column; gap:16px;">

        <div class="section">
          <h3><span class="n">1</span> ${T('ملخص الأرض والبناء','Land & Building Summary')} (Land & Building Summary)</h3>
          <div class="kv">
            <div class="k">${T('مساحة الأرض','Land Area')}</div><div class="v">${fmtUnit(fmtNum(d.land.area),'م²','sqm')}</div>
            <div class="k">${T('سعر الشراء','Purchase Price')}</div><div class="v">${LANG==='en'? fmtNum(d.land.price)+' '+T('ر.س/م²','SAR/sqm') : '\u202B\u2066'+fmtNum(d.land.price)+'\u2069 '+T('ر.س/م²','SAR/sqm')+'\u202C'}</div>
            <div class="k">${T('التكلفة الإجمالية','Total Cost')}</div><div class="v">${fmtSAR(c.landCost)}</div>
            <div class="k">GFA (${T('حق البناء الإجمالي','Gross Floor Area')})</div><div class="v">${fmtUnit(fmtNum(c.gfa),'م²','sqm')}</div>
            <div class="k">${T('بصمة المبنى','Building Footprint')}</div><div class="v">${fmtUnit(fmtNum(c.footprint),'م²','sqm')}</div>
            <div class="k">${T('الأدوار اللازمة','Floors Needed')}</div><div class="v">${fmtUnit(fmtNum(c.floorsNeeded),'دور','floors')}</div>
            <div class="k">${T('الارتفاع الإجمالي','Total Height')}</div><div class="v">${fmtUnit(fmtNum(c.buildingHeight,1),'م','m')}</div>
            <div class="k">${T('تكلفة الأرض لكل م² GFA','Land Cost per sqm GFA')}</div><div class="v">${LANG==='en'? fmtNum(c.landCostPerGFA)+' '+T('ر.س/م²','SAR/sqm') : '\u202B\u2066'+fmtNum(c.landCostPerGFA)+'\u2069 '+T('ر.س/م²','SAR/sqm')+'\u202C'}</div>
            <div class="k">${T('معامل الموقع المجمّع (Site Factor)','Combined Site Factor')}</div><div class="v">×${c.siteFactor.toFixed(3)}</div>
            <div class="k">${T('المعامل المركّب الكلي (Master Multiplier)','Overall Master Multiplier')}</div><div class="v">×${c.masterMultiplier.toFixed(3)}</div>
            ${c.scopeType!=='both'? `<div class="k">${T('نطاق التطوير (Development Scope)','Development Scope')}</div><div class="v">${c.scopeType==='infra_only'?T('بنية تحتية فقط (Infrastructure Only)','Infrastructure Only'):T('بنية فوقية فقط (Vertical Only)','Vertical Only')}</div>`:''}
            ${c.isSubdivisionPhased? `<div class="k">${T('نمط بيع تقسيم الأراضي','Land Subdivision Sale Mode')}</div><div class="v">${T('بيع على مراحل — امتصاص تدريجي','Phased Sale — Gradual Absorption')} (${c.absorptionSchedule.length} ${T('شرائح','tranches')})</div>`:''}
            ${c.isOffPlanSale? `<div class="k">${T('نمط البيع','Sale Mode')}</div><div class="v">${T('بيع على الخارطة (وافي)','Off-Plan Sale (WAFI)')} (${c.offPlanSchedule.length} ${T('دفعات','installments')})</div>`:''}
            ${c.infraCostAmt>0? `<div class="k">${T('تكلفة البنية التحتية','Infrastructure Cost')}</div><div class="v">${fmtSAR(c.infraCostAmt)}</div>`:''}
            ${(c.heightPremiumMult>1 && d.meta.oppType!=='landbank')? `<div class="k">${T('علاوة تكلفة ارتفاع الدور','Floor Height Cost Premium')}</div><div class="v">+${fmtPct(c.heightPremiumMult-1)} ${T('على تكلفة البناء/م²','on build cost/sqm')}</div>`:''}
            ${c.basementCostAmt>0? `<div class="k">${T('عدد مستويات البدرومات','Basement Levels')}</div><div class="v">${fmtUnit(fmtNum(c.basementLevels),'بدروم','levels')}</div><div class="k">${T('المساحة الإجمالية للبدرومات','Total Basement Area')}</div><div class="v">${fmtUnit(fmtNum(c.basementArea),'م²','sqm')}</div>
            <div class="k">${T('علاوة تكلفة البدرومات (متوسطة)','Basement Cost Premium (avg)')}</div><div class="v">+${fmtPct(c.basementPremiumAvgPct)}</div>
            <div class="k">${T('إجمالي تكلفة البدرومات','Total Basement Cost')}</div><div class="v">${fmtSAR(c.basementCostAmt)}</div>`:''}
          </div>
          ${(d.land.bonusAreaPct||0)>0? (()=>{
            const bonusArea = c.gfa * d.land.bonusAreaPct;
            const isDev = d.meta.oppType==='development';
            const upperBoundRevenue = isDev ? bonusArea*(d.development.salePrice||0) : bonusArea*(d.income.rent||0);
            return `
            <div class="note" style="margin-top:12px; background:var(--warn-soft); color:var(--ink); padding:10px 12px; border-radius:8px; font-size:12px;">
              ⚠️ <b>${T('مساحات معفاة تقديرية (بلكونات/أسطح إلخ)','Estimated exempt areas (balconies/roofs etc.)')}</b>: ${fmtNum(bonusArea)} ${T('م² إضافية','sqm extra')} (${fmtPct(d.land.bonusAreaPct)} ${T('من GFA','of GFA')}) —
              <b>${T('معلومة استرشادية فقط، غير مُدرجة ضمن TPC/GFA/الإيرادات المحسوبة أعلاه','Informational only — not included in the TPC/GFA/revenue figures computed above')}</b>. ${T('أعلى حد تقديري للإيرادة الإضافية لو اتحسبت واتباعت/اتأجرت بنفس سعر المتر العادي','Upper-bound estimate of extra revenue if counted and sold/leased at the same regular per-sqm price')}: <b>${fmtSAR(upperBoundRevenue)}</b>${isDev?' ('+T('سنة الخروج','exit year')+')':' ('+T('سنوياً','annually')+')'} —
              ${T('أكّد أولاً مع البلدية المحلية أي جزء من هذه المساحة فعلاً معفى من معامل البناء قبل اعتمادها في أي قرار.','Confirm with the local municipality first which part of this area is actually exempt from the building ratio before relying on it in any decision.')}
            </div>`;
          })() : ''}
        </div>

        ${c.assetClass!=='عام'? `
        <div class="section">
          <h3><span class="n">2</span> ${T('مؤشرات الفئة المتخصصة','Specialized Asset-Class Metrics')} (Specialized Asset-Class Metrics)</h3>
          <div class="kv">
            <div class="k">${T('الفئة الفرعية','Sub-Category')}</div><div class="v">${esc(ASSET_CLASSES[c.assetClass]? ASSET_CLASSES[c.assetClass].t : c.assetClass)}</div>
            ${c.assetClass==='hospitality'? `
            <div class="k">ADR (${T('متوسط سعر الغرفة','average room rate')})</div><div class="v">${fmtSAR(d.income.hospitality.adr)}</div>
            <div class="k">${T('عدد الغرف (Keys)','Number of Rooms (Keys)')}</div><div class="v">${fmtNum(d.income.hospitality.keys)}</div>
            <div class="k">${T('نسبة الإشغال الفندقي','Hotel Occupancy Rate')}</div><div class="v">${fmtPct(d.income.occupancy)}</div>
            <div class="k">${T('الإيراد لكل غرفة متاحة (RevPAR)','RevPAR')}</div><div class="v">${fmtSAR(d.income.hospitality.adr*d.income.occupancy)}</div>
            <div class="k">GOP ${T('هامش','Margin')}</div><div class="v">${fmtPct(d.income.hospitality.gopMargin)}</div>`:''}
            ${(c.assetClass==='gas_station'||c.assetClass==='qsr_pharmacy')? `
            <div class="k">${T('الفئة الائتمانية للمستأجر','Tenant Credit Tier')}</div><div class="v">${esc(d.income.nnn.tenantCreditTier)} — ${T('نطاق Cap Rate مقترح','suggested Cap Rate range')}: ${CREDIT_TIERS[d.income.nnn.tenantCreditTier]||'—'}</div>
            <div class="k">${T('مدة العقد المتبقية','Remaining Lease Term')}</div><div class="v">${fmtNum(d.income.nnn.leaseTermRemaining)} ${T('سنة','yrs')}</div>
            <div class="k">${T('إيجار نسبي (Percentage Rent)','Percentage Rent')}</div><div class="v">${d.income.nnn.pctRent? T('مُفعّل — ','Enabled — ')+fmtPct(d.income.nnn.pctRentRate)+T(' فوق نقطة الكسر الطبيعية',' above the natural breakpoint'):T('غير مُفعّل — إيجار أساسي ثابت فقط','Disabled — fixed base rent only')}</div>
            ${c.assetClass==='gas_station'? `<div class="k">${T('احتياطي بيئي سنوي','Annual Environmental Reserve')}</div><div class="v">${fmtSAR(d.income.nnn.envReserveAnnual)}</div>`:''}`:''}
            ${c.assetClass==='logistics'? `
            <div class="k">${T('الارتفاع الصافي (Clear Height)','Clear Height')}</div><div class="v">${fmtNum(d.income.logisticsSpec.clearHeight)} م</div>
            <div class="k">${T('عدد أبواب الشحن (Dock Doors)','Number of Dock Doors')}</div><div class="v">${fmtNum(d.income.logisticsSpec.dockDoors)}</div>`:''}
            ${c.assetClass==='data_center'? `
            <div class="k">${T('كثافة الطاقة (Power Density)','Power Density')}</div><div class="v">${fmtNum(d.income.dataCenterSpec.powerDensityKw,2)} kW/م²</div>
            <div class="k">${T('مستوى التكرار (Redundancy Tier)','Redundancy Tier')}</div><div class="v">${esc(d.income.dataCenterSpec.redundancyTier)}</div>`:''}
          </div>
        </div>`:''}

        <div class="section">
          <h3><span class="n">3</span> ${T('مصادر واستخدامات التمويل','Sources & Uses')} (Sources & Uses)</h3>
          <div class="bars">
            ${barRow(T('حقوق الملكية (Equity)','Equity'), c.equity, c.TPC, 'var(--accent)')}
            ${d.financing.structure==='senior_mezz'
              ? barRow(T('الدين — الشريحة الأولى (Senior)','Debt — Senior Tranche'), c.seniorDebt, c.TPC, 'var(--gold)') + barRow(T('الدين — الميزانين (Mezzanine)','Debt — Mezzanine'), c.mezzDebt, c.TPC, 'var(--ink-faint)')
              : barRow(T('الدين (Debt)','Debt'), c.debt, c.TPC, 'var(--gold)')}
          </div>
          <div class="kv" style="margin-top:14px;">
            <div class="k">${T('إجمالي تكلفة المشروع (TPC)','Total Project Cost (TPC)')}</div><div class="v">${fmtSAR(c.TPC)}</div>
            <div class="k">${T('تكلفة الأرض','Land Cost')}</div><div class="v">${fmtSAR(c.landCost)}</div>
            <div class="k">${T('التكلفة الإنشائية (Hard Cost)','Construction Cost (Hard Cost)')}</div><div class="v">${fmtSAR(c.hardCost)}</div>
            <div class="k">${T('رسوم ومصاريف الصندوق (Soft Costs)','Fund Fees & Expenses (Soft Costs)')}</div><div class="v">${fmtSAR(c.TPC-c.landCost-c.hardCost)}</div>
            <div class="k">${T('نسبة LTC','LTC Ratio')}</div><div class="v">${fmtPct(d.financing.ltc)}</div>
            ${d.financing.shariahStructure!=='تقليدي (فائدة تقليدية)'? `<div class="k">${T('الهيكل الشرعي للتمويل','Sharia Financing Structure')}</div><div class="v" style="font-family:inherit; font-size:12px; direction:rtl; unicode-bidi:plaintext;">${esc(d.financing.shariahStructure)} <span style="color:var(--ink-faint); font-size:11px;">(${T('وصفي — نفس التدفقات النقدية','display-only — same cash flows')})</span></div>` : ''}
            <div class="k">${T('نمط السداد (شكل القرض)','Repayment Type (loan shape)')}</div><div class="v">${c.amortType==='amortizing'?T('استهلاك كامل (Fully Amortizing)','Fully Amortizing'):c.amortType==='partial_amort_balloon'?T('استهلاك جزئي + بالون (Partial Amortization + Balloon)','Partial Amortization + Balloon'):T('فوائد فقط ثم بالون كامل (Interest-Only / Full Balloon)','Interest-Only / Full Balloon')}</div>
            ${(d.development.constructionYears>0 && d.financing.ltc>0 && d.meta.oppType!=='landbank')? `<div class="k">${T('فائدة فترة الإنشاء','Interest During Construction')}</div><div class="v">${d.financing.interestDuringConstruction==='capitalized'?T('مُرسملة على رصيد القرض (Capitalized)','Capitalized onto Loan Balance'):T('نقدية من حقوق الملكية (Cash-Pay)','Cash-Pay from Equity')}</div>`:''}
            ${(c.balloonBalanceAtExit>1)? `<div class="k">${T('رصيد الدفعة الختامية (Balloon) عند الخروج','Balloon Balance Due at Exit')}</div><div class="v">${fmtSAR(c.balloonBalanceAtExit)}</div>`+(c.debt>0?`<div class="k">${T('نسبة الرصيد الختامي من أصل الدين','Balloon Balance as % of Original Debt')}</div><div class="v">${fmtPct(c.balloonBalanceAtExit/c.debt)}</div>`:''):''}
            ${d.financing.structure==='senior_mezz'? `<div class="k">${T('تكلفة الدين المرجّحة (Kd)','Weighted Cost of Debt (Kd)')}</div><div class="v">${fmtPct(c.Kd)}</div>`:''}
          </div>
          ${c.verticalCost>0? `
          <p class="step-sub" style="margin-top:14px;">${T('توزيع التكلفة الإنشائية للمبنى','Vertical building cost breakdown')} (Vertical Building Cost Breakdown)</p>
          <div class="bars">
            ${barRow(T('الهيكل الإنشائي (Structure)','Structure'), c.costBreakdownAmounts.structure, c.verticalCost, 'var(--accent)')}
            ${barRow('MEP', c.costBreakdownAmounts.mep, c.verticalCost, 'var(--gold)')}
            ${barRow(T('التشطيبات (Finishes)','Finishes'), c.costBreakdownAmounts.finishes, c.verticalCost, 'var(--good)')}
            ${barRow(T('الأعمال الخارجية (External)','External Works'), c.costBreakdownAmounts.external, c.verticalCost, 'var(--warn)')}
            ${barRow(T('رسوم استشارية وإشراف (Fees)','Consulting & Supervision Fees'), c.costBreakdownAmounts.fees, c.verticalCost, 'var(--ink-faint)')}
          </div>`:''}
          ${c.hardCostBase>0? `
          <div class="bars" style="margin-top:8px;">
            ${c.infraCostAmt>0? barRow(T('البنية التحتية (Infrastructure — خارج المبنى)','Infrastructure — outside the building'), c.infraCostAmt, c.hardCostBase, 'var(--info, #4a90d9)') : ''}
            ${barRow(T('الطوارئ (Contingency، على إجمالي التكلفة الإنشائية)','Contingency (on total construction cost)'), c.costBreakdownAmounts.contingency, c.hardCostBase, 'var(--bad)')}
          </div>`:''}
        </div>

        <div class="section">
          <h3><span class="n">4</span> ${T('تكلفة رأس المال','Cost of Capital')} (WACC Build-up — CAPM)</h3>
          <div class="kv">
            <div class="k">${T('تكلفة حقوق الملكية','Cost of Equity')} (Ke = Rf+β·MRP+CRP+SP+α)</div><div class="v">${fmtPct(c.Ke)}</div>
            <div class="k">${T('تكلفة الدين','Cost of Debt')} (Kd = SAIBOR + ${T('هامش','margin')})</div><div class="v">${fmtPct(c.Kd)}</div>
            <div class="k">${T('WACC المرجّح','Weighted WACC')}</div><div class="v">${fmtPct(c.WACC)}</div>
            <div class="k">${T('فارق Project IRR عن WACC (Spread)','Project IRR Spread over WACC')}</div><div class="v">${fmtPct(c.projectIRR-c.WACC)}</div>
          </div>
        </div>

        <div class="section">
          <h3><span class="n">5</span> ${T('تدفقات التوزيعات','Distribution Waterfall')} (Distribution Waterfall)</h3>
          <table class="report">
            <thead><tr><th>${T('الطبقة','Tier')}</th><th>${T('المبلغ','Amount')}</th><th>${T('المستفيد','Recipient')}</th></tr></thead>
            <tbody>
              <tr><td>1٠ ${T('عودة رأس المال (ROC)','Return of Capital (ROC)')}</td><td class="num">${fmtSAR(c.roc)}</td><td>100% LP</td></tr>
              <tr><td>2٠ ${T('العائد التفضيلي','Preferred Return')} (Pref @ ${fmtPct(d.economics.hurdle)})</td><td class="num">${fmtSAR(c.pref)}</td><td>100% LP</td></tr>
              <tr><td>3٠ ${T('اللحاق (GP Catch-up)','GP Catch-up')}</td><td class="num">${fmtSAR(c.catchup)}</td><td>100% GP</td></tr>
              <tr><td>4٠ ${T('التوزيع المتبقي','Remaining Split')} (<span class="ltr">${fmtPct(1-d.economics.carry)} / ${fmtPct(d.economics.carry)}</span>)</td><td class="num">${fmtSAR(c.lpStandard+c.carryPool)}</td><td>LP / Carry Pool</td></tr>
              <tr><td style="padding-right:20px; color:var(--ink-faint);">↳ ${T('حصة المستثمر الإضافية من الـ Carry','Investor bonus share of Carry')}</td><td class="num">${fmtSAR(c.lpBonus)}</td><td>LP Bonus</td></tr>
              <tr><td style="padding-right:20px; color:var(--ink-faint);">↳ ${T('حصة مدير الصندوق (GP)','Fund Manager Share (GP)')}</td><td class="num">${fmtSAR(c.gpManager)}</td><td>GP</td></tr>
              <tr><td style="padding-right:20px; color:var(--ink-faint);">↳ ${T('حصة المطور (Promote)','Developer Share (Promote)')}</td><td class="num">${fmtSAR(c.devPromote)}</td><td>Developer</td></tr>
              <tr style="font-weight:700;"><td>🎯 ${T('إجمالي التوزيعات','Total Distributions')}</td><td class="num">${fmtSAR(c.totalDistrib)}</td><td>—</td></tr>
            </tbody>
          </table>
          <div class="bars" style="margin-top:14px;">
            ${barRow('LP — '+T('المستثمرون','Investors'), c.lpTotal, c.totalDistrib, 'var(--accent)')}
            ${barRow('GP — '+T('مدير الصندوق','Fund Manager'), c.gpTotal, c.totalDistrib, 'var(--gold)')}
            ${barRow(T('المطور (Promote)','Developer (Promote)'), c.devTotal, c.totalDistrib, 'var(--ink-faint)')}
          </div>
        </div>

        <div class="section">
          <h3><span class="n">6</span> ${T('مضاعفات الصندوق','Fund Multiples')} (Fund Multiples)</h3>
          <div class="grid3">
            <div class="kv" style="grid-column:span 1;"><div class="k">${T('الموزَّع إلى المدفوع (DPI)','DPI')}</div><div class="v">${c.DPI.toFixed(2)}×</div></div>
            <div class="kv"><div class="k">${T('المتبقي إلى المدفوع (RVPI)','RVPI')}</div><div class="v">${c.RVPI.toFixed(2)}×</div></div>
            <div class="kv"><div class="k">${T('إجمالي القيمة إلى المدفوع (TVPI)','TVPI')}</div><div class="v">${c.TVPI.toFixed(2)}×</div></div>
          </div>
        </div>

        <div class="section">
          <h3><span class="n">7</span> ${T('إجمالي الرسوم','Fee Summary')} (Fee Summary)</h3>
          <div class="kv">
            <div class="k">${T('رسوم إدارة الصندوق (منظور الصندوق)','Fund Management Fees (fund side)')}</div><div class="v">${fmtSAR(c.fundSideFees)}</div>
            <div class="k">${T('نسبة الرسوم من TPC','Fees as % of TPC')}</div><div class="v">${fmtPct(c.feesPctOfTPC)}</div>
            <div class="k">${T('رسوم الاشتراك (منظور المستثمر)','Subscription Fees (investor side)')}</div><div class="v">${fmtSAR(c.investorSideFees)}</div>
            ${c.totalEjarFee>0? `<div class="k">${T('رسوم منصة "إيجار" (إجمالي مدة الاحتفاظ)','Ejar Platform Fees (total over hold period)')}</div><div class="v">${fmtSAR(c.totalEjarFee)}</div>` : ''}
            ${c.totalInsurance>0? `<div class="k">${T('تأمين الأصل (إجمالي مدة الاحتفاظ)','Asset Insurance (total over hold period)')}</div><div class="v">${fmtSAR(c.totalInsurance)}</div>` : ''}
          </div>
        </div>

        <div class="section">
          <h3><span class="n">8</span> ${T('قائمة الدخل التقديرية (سنوياً)','Projected Profit & Loss Statement (Annual)')} (P&L)</h3>
          <p class="step-sub" style="margin:0 0 10px;">${T('عرض محاسبي مبسّط لكل سنة — الإيراد الإجمالي المحتمل، خسارة الإشغال/الشغور، الإيراد الفعلي، المصاريف التشغيلية وأتعاب إدارة الملكية، ثم NOI، وبعدها فائدة الدين ورسوم الصندوق السنوية للوصول لصافي الدخل التشغيلي المحاسبي. لا يشمل سداد أصل الدين (بند ميزانية عمومية) ولا يفترض جدول إهلاك رسمي — أداة قرار استثماري وليست قوائم مالية معتمدة (GAAP/IFRS).','A simplified per-year accounting view — gross potential revenue, vacancy loss, effective revenue, operating expenses and property-management fees, then NOI, then debt interest and annual fund fees down to net operating income. Excludes debt principal repayment (a balance-sheet item) and assumes no formal depreciation schedule — an investment decision tool, not audited GAAP/IFRS financial statements.')}</p>
          <table class="report" style="font-size:11.5px;">
            <thead><tr>
              <th>${T('السنة','Year')}</th><th>${T('المرحلة','Phase')}</th>
              <th>${T('الإيراد الإجمالي المحتمل','Gross Potential Revenue')}</th>
              <th>${T('خسارة الإشغال/الشغور','Vacancy Loss')}</th>
              <th>${T('الإيراد الفعلي (EGI)','Effective Gross Income')}</th>
              <th>${T('المصاريف التشغيلية','Operating Expenses')}</th>
              <th>${T('أتعاب إدارة الملكية','Property Mgmt Fee')}</th>
              <th>${T('صافي الدخل التشغيلي (NOI)','NOI')}</th>
              <th>${T(shariahLabels(d).costTerm,shariahLabels(d).costTermEn)}</th>
              <th>${T('رسوم الصندوق السنوية','Annual Fund Fees')}</th>
              <th>${T('صافي الدخل التشغيلي المحاسبي','Net Operating Income (Accounting)')}</th>
            </tr></thead>
            <tbody>
              ${c.pnlRows.map(r=>`<tr ${r.isExitYear?'style="font-weight:700; border-top:1.5px solid var(--ink-faint);"':''}>
                <td>${r.yr}</td>
                <td>${r.phase==='construction'?T('إنشاء','Constr.'):T('تشغيل','Ops')}</td>
                <td class="num">${fmtSAR(r.revenue)}</td>
                <td class="num" style="color:${r.vacancyLoss>0?'var(--bad)':'inherit'};">${r.vacancyLoss>0?'−':''}${fmtSAR(r.vacancyLoss)}</td>
                <td class="num">${fmtSAR(r.egi)}</td>
                <td class="num">${r.opexAmt>0?'−':''}${fmtSAR(r.opexAmt)}</td>
                <td class="num">${r.propMgmtFeeAmt>0?'−':''}${fmtSAR(r.propMgmtFeeAmt)}</td>
                <td class="num" style="font-weight:600;">${fmtSAR(r.noi)}</td>
                <td class="num">${r.interestExpense>0?'−':''}${fmtSAR(r.interestExpense)}</td>
                <td class="num">${r.fundFee>0?'−':''}${fmtSAR(r.fundFee)}</td>
                <td class="num" style="font-weight:700; color:${r.netOperatingIncome>=0?'inherit':'var(--bad)'};">${fmtSAR(r.netOperatingIncome)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
          ${(()=>{
            const trancheRows = c.pnlRows.filter(r=>r.isExitYear && r.exitValue>0);
            if(!trancheRows.length) return '';
            if((c.isSubdivisionPhased || c.isOffPlanSale) && trancheRows.length>1){
              const trancheLabel = c.isOffPlanSale
                ? T('بنود دفعات البيع على الخارطة (لمرة واحدة لكل دفعة)','Off-Plan Sale Installment Items (one-time per installment)')
                : T('بنود بيع شرائح تقسيم الأراضي (لمرة واحدة لكل شريحة)','Land Subdivision Tranche Sale Items (one-time per tranche)');
              return `
          <p class="step-sub" style="margin-top:14px;">${trancheLabel}</p>
          <table class="report">
            <thead><tr><th>${T('السنة','Year')}</th><th>${T('قيمة الشريحة','Tranche Value')}</th><th>${T('تكاليف التصرف','Disposition Costs')}</th><th>${T('حصة سداد الدين','Debt Release Payment')}</th><th>${T('ربح/خسارة تقديرية','Est. Gain/Loss')}</th></tr></thead>
            <tbody>
              ${trancheRows.map(ex=>`<tr><td>${ex.yr}</td><td class="num">${fmtSAR(ex.exitValue)}</td><td class="num">−${fmtSAR(ex.exitCostsAmt)}</td><td class="num">−${fmtSAR(ex.debtPayoffAtExit)}</td><td class="num" style="font-weight:700; color:${ex.gainOnExit>=0?'var(--good)':'var(--bad)'};">${fmtSAR(ex.gainOnExit)}</td></tr>`).join('')}
            </tbody>
          </table>
          <p class="note" style="margin-top:8px;">${T('الربح/الخسارة الرأسمالية لكل شريحة تقديرية مقارنةً بحصتها النسبية من إجمالي تكلفة المشروع (TPC)، وليست محاسبة إهلاك رسمية.','Each tranche\'s capital gain/loss is estimated against its proportional share of Total Project Cost (TPC), not formal depreciation accounting.')}</p>`;
            }
            const ex = trancheRows[trancheRows.length-1];
            return `
          <div class="kv" style="margin-top:14px;">
            <div class="k">${T('قيمة الخروج/التصرف الإجمالية (سنة '+ex.yr+')','Gross Exit/Disposition Value (Year '+ex.yr+')')}</div><div class="v">${fmtSAR(ex.exitValue)}</div>
            <div class="k">${T('تكاليف التصرف (سمسرة/قانونية/RETT/رسوم)','Disposition Costs (broker/legal/RETT/fees)')}</div><div class="v">−${fmtSAR(ex.exitCostsAmt)}</div>
            <div class="k">${T('سداد رصيد الدين وقت الخروج','Debt Payoff at Exit')}</div><div class="v">−${fmtSAR(ex.debtPayoffAtExit)}</div>
            <div class="k">${T('ربح/خسارة رأسمالية تقديرية (مقابل إجمالي تكلفة المشروع)','Estimated Capital Gain/Loss (vs. Total Project Cost)')}</div><div class="v" style="font-weight:700; color:${ex.gainOnExit>=0?'var(--good)':'var(--bad)'};">${fmtSAR(ex.gainOnExit)}</div>
          </div>
          <p class="note" style="margin-top:8px;">${T('الربح/الخسارة الرأسمالية هنا تقديرية مقارنةً بإجمالي تكلفة المشروع (TPC) كأساس تكلفة مبسّط، وليست محاسبة إهلاك رسمية — لأن هذا النموذج لا يحتفظ بجدول إهلاك محاسبي.','The capital gain/loss shown is estimated against Total Project Cost (TPC) as a simplified cost basis, not formal depreciation accounting — this model does not maintain a depreciation schedule.')}</p>`;
          })()}
        </div>

        <div class="section">
          <h3><span class="n">9</span> ${T('أثر الرافعة المالية ورسوم الصندوق على العائد','Leverage & Fund Fee Impact on Returns')} (Return Bridge)</h3>
          <p class="step-sub" style="margin:0 0 10px;">${T('جسر عائد يوضّح كم يضيف الاقتراض (الرافعة) وكم تخصم رسوم الصندوق من عائد المستثمر مقارنة بعائد المشروع غير المرفوع — لكل فرصة على حدة بحسب هيكل تمويلها ورسومها الفعلية.','A return bridge showing how much borrowing (leverage) adds, and how much fund fees subtract, versus the unlevered project return — computed per-opportunity from its actual financing and fee structure.')}</p>
          ${(()=>{ const rb = returnBridgeRows(d); return `
          <table class="report">
            <thead><tr><th>${T('البند','Item')}</th><th>Equity IRR</th></tr></thead>
            <tbody>
              <tr><td>${T('Project IRR (غير مرفوع)','Project IRR (Unlevered)')}</td><td class="num">${fmtPct(rb.projectIRR,2)}</td></tr>
              <tr><td>${T('+ أثر الرافعة المالية (Leverage Effect)','+ Leverage Effect')}</td><td class="num" style="color:${rb.leverageEffect>=0?'var(--good)':'var(--bad)'};">${rb.leverageEffect>=0?'+':''}${fmtPct(rb.leverageEffect,2)}</td></tr>
              <tr style="font-weight:700;"><td>${T('= Equity IRR قبل رسوم الصندوق (إجمالي)','= Equity IRR — Gross of Fund Fees')}</td><td class="num">${fmtPct(rb.equityIRRGrossOfFees,2)}</td></tr>
              <tr><td>${T('− أثر رسوم الصندوق (Fee Drag)','− Fund Fee Drag')}</td><td class="num" style="color:var(--bad);">${fmtPct(rb.feeDrag,2)}</td></tr>
              <tr style="font-weight:700; border-top:1.5px solid var(--ink-faint);"><td>${T('= Equity IRR الصافي (كما هو معروض أعلاه)','= Equity IRR — Net (as reported above)')}</td><td class="num">${fmtPct(rb.equityIRRNet,2)}</td></tr>
            </tbody>
          </table>
          <div class="kv" style="margin-top:14px;">
            <div class="k">${T('MOIC — قبل رسوم الصندوق','MOIC — Gross of Fund Fees')}</div><div class="v">${rb.moicGrossOfFees.toFixed(2)}×</div>
            <div class="k">${T('أثر رسوم الصندوق على MOIC','Fund Fee Drag on MOIC')}</div><div class="v" style="color:var(--bad);">${rb.feeDragMOIC.toFixed(2)}×</div>
            <div class="k">${T('MOIC الصافي','MOIC — Net')}</div><div class="v">${rb.moicNet.toFixed(2)}×</div>
            <div class="k">${T('نسبة الرافعة (LTC)','Leverage (LTC)')}</div><div class="v">${fmtPct(rb.ltc,0)}</div>
            <div class="k">${T('حقوق الملكية','Equity')}</div><div class="v">${fmtSAR(rb.equity)}</div>
          </div>
          <p class="note" style="margin-top:10px;">${T('ملاحظة منهجية: "أثر الرافعة" و"أثر الرسوم" مُقدَّران بإعادة حساب الفرصة نفسها بمعزل عن رسوم الصندوق فقط (نفس نسبة التمويل والدين) — وليسا تفكيكاً محاسبياً مثالياً تماماً، لأن تأثيري الرافعة والرسوم يتفاعلان مع بعضهما في أي جسر عائد حقيقي.','Methodology note: the "leverage effect" and "fee drag" are estimated by re-running the same opportunity with only fund fees zeroed out (same debt/LTC) — not a perfectly additive accounting decomposition, since leverage and fees genuinely interact in any real return bridge.')}</p>`; })()}
        </div>

        <div class="section">
          <h3><span class="n">10</span> ${T('سيناريوهات وحساسية','Scenarios & Sensitivity')} (Scenarios & Sensitivity)</h3>
          <div style="position:relative; height:170px; margin-bottom:14px;"><canvas id="chart-scenarios" data-opp-id="${esc(rec.id)}"></canvas></div>
          <table class="report">
            <thead><tr><th>${T('السيناريو','Scenario')}</th><th>Equity IRR</th><th>${T('NPV المشروع','Project NPV')}</th><th>MOIC</th><th>${T('الحكم','Verdict')}</th></tr></thead>
            <tbody>
              ${scenarioCompareRows(d).map(s=>{
                const vlbl2 = s.verdict==='good'?'🟢 '+T('قوي','Strong'):s.verdict==='warn'?'🟡 '+T('مراجعة','Review'):'🔴 '+T('دون المعايير','Below Standards');
                return `<tr ${s.key==='base'?'style="font-weight:700;"':''}><td>${s.label}</td><td class="num">${fmtPct(s.irr)}</td><td class="num">${fmtSAR(s.npv)}</td><td class="num">${s.moic.toFixed(2)}×</td><td>${vlbl2}</td></tr>`;
              }).join('')}
            </tbody>
          </table>
          <p class="step-sub" style="margin-top:14px;">${T('تحليل حساسية Equity IRR — Sensitivity (± تغيير في كل متغير)','Equity IRR sensitivity analysis — Sensitivity (± change in each variable)')}</p>
          <div style="position:relative; height:200px; margin-bottom:14px;"><canvas id="chart-sensitivity" data-opp-id="${esc(rec.id)}"></canvas></div>
          <table class="report">
            <thead><tr><th>${T('المتغيّر','Variable')}</th><th>${T('سلبي (Down)','Down')}</th><th>${T('الأساسي (Base)','Base')}</th><th>${T('إيجابي (Up)','Up')}</th></tr></thead>
            <tbody>
              ${sensitivityRows(d).map(r=>`<tr><td>${r.label}</td><td class="num">${fmtPct(r.down)}</td><td class="num" style="font-weight:700;">${fmtPct(r.base)}</td><td class="num">${fmtPct(r.up)}</td></tr>`).join('')}
            </tbody>
          </table>
        </div>

        <div class="section">
          <h3><span class="n">11</span> ${T('شروط الإغلاق والعناية الواجبة','Closing Conditions & Due Diligence')} (Closing Conditions & DD)</h3>
          <div class="kv">
            <div class="k">${T('صك الملكية','Title Deed')}</div><div class="v">${STATUS_LABEL[d.closing.titleDeed]||'—'}</div>
            <div class="k">${T('اعتماد التصنيف والمخطط','Zoning & Plan Approval')}</div><div class="v">${STATUS_LABEL[d.closing.zoning]||'—'}</div>
            <div class="k">${T('الموافقات البيئية','Environmental Approvals')}</div><div class="v">${STATUS_LABEL[d.closing.environmental]||'—'}</div>
          </div>
          ${d.closing.conditions.length? `
          <table class="report" style="margin-top:12px;">
            <thead><tr><th>${T('الشرط','Condition')}</th><th>${T('الحالة','Status')}</th></tr></thead>
            <tbody>
              ${d.closing.conditions.map(row=>{
                const pillCls = row.status==='met'?'good':row.status==='waived'?'warn':'bad';
                const pillLbl = row.status==='met'?'✅ '+T('مستوفى','Met'):row.status==='waived'?'➖ '+T('متنازل عنه','Waived'):'⏳ '+T('قيد الانتظار','Pending');
                return `<tr><td style="direction:rtl; unicode-bidi:plaintext;">${esc(row.text||'—')}</td><td><span class="pill" style="background:var(--${pillCls}-soft);color:var(--${pillCls})">${pillLbl}</span></td></tr>`;
              }).join('')}
            </tbody>
          </table>`:''}
          ${d.closing.ddNotes? `<p class="note" style="margin-top:12px; font-size:13px; color:var(--ink);">${esc(d.closing.ddNotes)}</p>`:''}
        </div>

        <div class="section">
          <h3>📋 ${T('متطلبات نظام صناديق الاستثمار العقارية','Real Estate Fund Regulatory Requirements')} (CMA Regulation)</h3>
          <div class="kv">
            <div class="k">${T('نوع الطرح','Offering Type')}</div><div class="v" style="font-family:inherit; font-size:12.5px; direction:rtl; unicode-bidi:plaintext;">${esc(d.regulatory.offeringType)}</div>
          </div>
          ${d.regulatory.items.length? `
          <table class="report" style="margin-top:12px;">
            <thead><tr><th>${T('المتطلب النظامي','Regulatory Requirement')}</th><th>${T('الحالة','Status')}</th></tr></thead>
            <tbody>
              ${d.regulatory.items.map(row=>{
                const pillCls = row.status==='met'?'good':row.status==='waived'?'warn':'bad';
                const pillLbl = row.status==='met'?'✅ '+T('مستوفى','Met'):row.status==='waived'?'➖ '+T('لا ينطبق','N/A'):'⏳ '+T('قيد الانتظار','Pending');
                return `<tr><td style="direction:rtl; unicode-bidi:plaintext;">${esc(row.text||'—')}</td><td><span class="pill" style="background:var(--${pillCls}-soft);color:var(--${pillCls})">${pillLbl}</span></td></tr>`;
              }).join('')}
            </tbody>
          </table>`:''}
          <p class="note" style="margin-top:12px; font-size:12px;">${T('قائمة توضيحية عامة وليست استشارة نظامية معتمدة — تحقق دائماً من آخر تحديث للائحة صناديق الاستثمار العقارية الصادرة عن هيئة السوق المالية قبل الاعتماد عليها.','A general illustrative checklist, not accredited regulatory advice — always verify the latest update to the CMA real estate investment fund regulation before relying on it.')}</p>
        </div>

        ${d.notes? `<div class="section"><h3><span class="n">12</span> ${T('ملاحظات','Notes')}</h3><p class="note" style="font-size:13px; color:var(--ink);">${esc(d.notes)}</p></div>`:''}
      </div>

      <div style="display:flex; flex-direction:column; gap:16px;">
        <div class="section">
          <h3>✅ ${T('معايير القبول الاستثماري','Investment Committee Checklist')} (IC Checklist)</h3>
          <table class="report">
            <thead><tr><th>${T('المؤشر','Metric')}</th><th>${T('القيمة','Value')}</th><th>${T('المعيار','Standard')}</th><th>${T('الحكم','Verdict')}</th></tr></thead>
            <tbody>${checkRow(c)}</tbody>
          </table>
        </div>

        <div class="section">
          <h3>💪 ${T('نقاط القوة ونقاط التفاوض','Strengths & Negotiation Points')} (Strengths & Negotiation Points)</h3>
          <p class="step-sub" style="margin:0 0 10px;">${T('محرك قواعد تلقائي يفحص أرقام الفرصة الفعلية لاستخراج نقاط قوة جاهزة لمذكرة لجنة الاستثمار، ونقاط تفاوض محددة مع البائع/البنك/المقاول/مدير الصندوق — كل نقطة مرتبطة برقم فعلي من الفرصة.','An automatic rules engine that scans the opportunity\'s actual numbers to surface strengths ready for the IC memo, and specific negotiation points with the seller/bank/contractor/fund manager — each point grounded in a real number from the opportunity.')}</p>
          ${(()=>{ const sn = dealStrengthsAndNegotiationPoints(d,c); return `
          <p style="font-weight:700; font-size:13px; margin:0 0 6px; color:var(--good);">🟢 ${T('نقاط القوة','Strengths')}</p>
          <ul style="margin:0 0 14px; padding-right:20px; display:flex; flex-direction:column; gap:8px;">
            ${sn.strengths.map(s=>`<li style="font-size:13px; line-height:1.6;">${esc(s)}</li>`).join('')}
          </ul>
          <p style="font-weight:700; font-size:13px; margin:0 0 6px; color:var(--gold);">🤝 ${T('نقاط للتفاوض','Negotiation Points')}</p>
          <ul style="margin:0; padding-right:20px; display:flex; flex-direction:column; gap:8px;">
            ${sn.negotiations.map(s=>`<li style="font-size:13px; line-height:1.6;">${esc(s)}</li>`).join('')}
          </ul>`; })()}
        </div>

        <div class="section">
          <h3>📝 ${T('توصيات لجنة الاستثمار التفصيلية','Detailed Investment Committee Recommendations')} (Detailed IC Recommendations)</h3>
          ${(()=>{ const recs = icRecommendations(d,c); return recs.length? `
          <ol style="margin:0; padding-right:20px; display:flex; flex-direction:column; gap:10px;">
            ${recs.map(r=>`<li style="font-size:13px; line-height:1.6;"><b>${esc(r.k)}</b> — ${T('القيمة الحالية','Current value')} ${r.valStr} ${T('دون الحد الأدنى','is below the minimum')} ${r.minStr} <span style="color:var(--bad); font-weight:600;">(${T('فرق','gap')} ${r.gapStr})</span>. <span style="color:var(--ink-faint);">${esc(r.action)}</span></li>`).join('')}
          </ol>` : `<p class="note">✅ ${T('جميع المعايير مستوفاة — لا توجد توصيات تصحيحية مطلوبة حالياً، الفرصة جاهزة للعرض على لجنة الاستثمار.','All criteria are met — no corrective recommendations are currently required; the opportunity is ready to present to the Investment Committee.')}</p>`; })()}
        </div>

        <div class="section">
          <h3>🚀 ${T('محسّنات القيمة والتوصيات الاستثمارية','Value Enhancers & Investment Recommendations')} (Value Enhancers & Investment Recommendations)</h3>
          <p class="step-sub" style="margin:0 0 10px;">${T('أفكار استشارية عامة — تحتاج مراجعة هندسية/تنظيمية قبل الاعتماد','General advisory ideas — need engineering/regulatory review before adoption')}</p>
          <ul style="margin:0 0 16px; padding-right:20px; display:flex; flex-direction:column; gap:8px;">
            ${valueEnhancerIdeas(d).map(idea=>`<li style="font-size:12.5px; line-height:1.6; color:var(--ink-soft);">${esc(idea)}</li>`).join('')}
          </ul>
          ${(()=>{ const opt = runOptimizer(d); if(!opt.best) return `<p class="note">${T('لم يُعثر على تركيبة أفضل من الوضع الحالي ضمن','No combination better than the current position was found within')} ${opt.triedCount} ${T('محاولة مع الحفاظ على DSCR ≥ الحد الأدنى.','attempts while keeping DSCR ≥ the minimum.')}</p>`;
            const hasInputs = optimizerHasSourceInputs(rec.data, d);
            const b = opt.best, upliftPts = ((b.irr-opt.base.equityIRR)*100).toFixed(1);
            return `
            <div class="kv" style="background:var(--accent-soft); border-radius:10px; padding:12px 14px;">
              <div class="k">🎯 ${T('أفضل تركيبة وُجدت (من','Best combination found (of')} ${opt.triedCount} ${T('محاولة)','attempts)')}</div><div class="v" style="font-size:12.5px; font-family:inherit;">
                LTC ${fmtPct(b.ltc)}${b.landD!==0? ' · '+T('تعديل سعر الأرض','land price adj.')+' '+(b.landD>0?'+':'')+(b.landD*100).toFixed(0)+'%':''}${b.priceD!==0? ' · '+T('تعديل','adj.')+' '+(d.meta.oppType==='development'?T('سعر البيع','sale price'):T('الإيجار','rent'))+' +'+(b.priceD*100).toFixed(0)+'%':''}
              </div>
              <div class="k">Equity IRR (${T('الأساسي','base')})</div><div class="v">${fmtPct(opt.base.equityIRR)}</div>
              <div class="k">Equity IRR (${T('بعد التطبيق','after applying')})</div><div class="v" style="color:var(--good);">${fmtPct(b.irr)}</div>
              <div class="k">${T('التحسّن','Improvement')}</div><div class="v">${upliftPts>0?'+':''}${upliftPts} ${T('نقطة','pts')}</div>
              <div class="k">${T('MOIC الناتج','Resulting MOIC')}</div><div class="v">${b.moic.toFixed(2)}×</div>
              <div class="k">${T('DSCR الناتج','Resulting DSCR')}</div><div class="v">${b.dscr!=null?b.dscr.toFixed(2)+'×':'—'}</div>
            </div>
            ${canEditOpp(rec) && !hasInputs ? '<p data-source-missing>'+T('أكمل القيم الناقصة قبل تطبيق التوصية','Complete missing values before applying')+'</p>' : ''}
            ${canEditOpp(rec) && hasInputs? `<button type="button" class="btn btn-sm btn-primary" data-action="apply-optimizer" data-id="${rec.id}" style="margin-top:10px;">✅ ${T('تطبيق هذه التركيبة على الفرصة الآن','Apply this combination to the opportunity now')}</button>
            <p class="note" style="margin-top:6px; font-size:11px;">${T('يعدّل نسبة التمويل وسعر الأرض/الإيجار أو سعر البيع في بيانات الفرصة مباشرة ويعيد حساب كل المؤشرات — راجع القيم الجديدة بعد التطبيق، ويمكن التراجع بتعديلها يدوياً من زر "تعديل".','Updates the financing ratio and land price/rent or sale price directly in the opportunity data and recalculates every metric — review the new values after applying; you can revert by editing them manually via the "Edit" button.')}</p>` : ''}
            <p class="note" style="margin-top:10px; font-size:11.5px;">${T('بحث آلي بسيط على روافع مالية/تسعيرية فقط (نسبة التمويل، سعر الأرض، الإيجار أو سعر البيع) ضمن قيد DSCR — ليس توصية تفاوضية نهائية، ويتطلب تأكيد إمكانية تطبيقه فعلياً في السوق مع الطرف الآخر.','A simple automated search over financial/pricing levers only (financing ratio, land price, rent or sale price) subject to the DSCR constraint — not a final negotiating recommendation, and requires confirming it is actually achievable in the market with the counterparty.')}</p>`; })()}
        </div>

        <div class="section">
          <h3>📊 ${T('مقارنة بمعايير السوق','Comparison with Market Benchmarks')}</h3>
          <p class="note">${T('إصلاح حوكمة (P0): أُزيل معيار عام ثابت (15–20% IRR، 7–9% Cap Rate...) كان يظهر هنا بصرف النظر عن مدينة/نوع/استراتيجية الفرصة الفعلية — يتعارض مع مكتبة أوبال المرجعية الديناميكية (📚 الفرصة مقابل المعيار المرجعي أدناه) التي تطابق المدينة والنوع فعلياً أو تُفصح صراحة عن عدم توفر معيار مناسب بدل رقم عام مضلِّل. راجع قسم "الفرصة مقابل المعيار المرجعي" أسفل هذا القسم للمقارنة الفعلية.','Governance fix (P0): a fixed generic benchmark (15–20% IRR, 7–9% cap rate...) that used to appear here regardless of this deal\'s actual city/type/strategy has been removed — it conflicted with the dynamic OPAL Benchmark Library (see "Your Deal vs. Benchmark" below), which matches city+type or explicitly discloses that no suitable benchmark is available instead of showing a misleading generic number. See the "Your Deal vs. Benchmark" section below for the real comparison.')}</p>
        </div>

        <div class="section">
          <h3>🎯 ${T('الاستراتيجية والهيكل','Strategy & Structure')}</h3>
          <div class="kv">
            ${d.meta.oppType==='development' ? `
            <div class="k">${T('استراتيجية الخروج','Exit Strategy')}</div><div class="v" style="font-family:inherit; font-size:12.5px; direction:rtl; unicode-bidi:plaintext;">${esc(d.strategy.exitStrategy)}</div>
            <div class="k">${T('نسبة البيع','Sale Percentage')}</div><div class="v">${fmtPct(c.salePct)}</div>
            ${c.isDirectSaleSplit? `<div class="k">${T('مشترون بتمويل بنكي','Bank-Financed Buyers')}</div><div class="v">${fmtPct(d.strategy.directSale.bankFinancedPct)}</div><div class="k">${T('تأخير التحصيل','Collection Lag')}</div><div class="v">${d.strategy.directSale.collectionLagYears} ${T('سنة','yr(s)')}</div><div class="k">${T('حتى سنة','Deferred Into Year')}</div><div class="v">${c.directSaleDeferredYear}</div>` : ''}` : d.meta.oppType==='income' ? `
            <div class="k">${T('استراتيجية الاحتفاظ والخروج','Hold & Exit Strategy')}</div><div class="v" style="font-family:inherit; font-size:12.5px;">${d.income.holdStrategy==='refinance_close'?T('إعادة تمويل لإغلاق الصندوق','Refinance to Close'):d.income.holdStrategy==='perpetual_hold'?T('احتفاظ دائم بدخل مستمر','Perpetual Hold'):T('بيع عند نهاية المدة','Exit via Sale')}</div>
            ${c.applySalePctToIncome? `<div class="k">${T('نسبة البيع (استراتيجية مختلطة)','Sale Percentage (mixed strategy)')}</div><div class="v">${fmtPct(c.salePct)}</div>` : ''}
            ${c.isDirectSaleSplit? `<div class="k">${T('مشترون بتمويل بنكي','Bank-Financed Buyers')}</div><div class="v">${fmtPct(d.strategy.directSale.bankFinancedPct)}</div><div class="k">${T('تأخير التحصيل','Collection Lag')}</div><div class="v">${d.strategy.directSale.collectionLagYears} ${T('سنة','yr(s)')}</div><div class="k">${T('حتى سنة','Deferred Into Year')}</div><div class="v">${c.directSaleDeferredYear}</div>` : ''}` : `
            ${d.landbank.interimAnnualIncome>0? `<div class="k">${T('دخل تأجيري مؤقت سنوي','Annual Interim Lease Income')}</div><div class="v">${fmtSAR(d.landbank.interimAnnualIncome)}</div>` : ''}
            <div class="k">${T('رسوم الأراضي البيضاء','White Land Fee')}</div><div class="v" style="font-family:inherit; font-size:12.5px;">${d.landbank.whiteLandFeeExempt? T('معفاة','Exempt') : fmtPct(d.landbank.whiteLandFeePct,2)+' '+T('سنوياً من قيمة الأرض','yearly of land value')}</div>`}
            <div class="k">${T('مدة الصندوق','Fund Term')}</div><div class="v">${c.totalYears} ${T('سنة','yrs')}</div>
            <div class="k">${T('الحد الأدنى للاستثمار','Minimum Investment')}</div><div class="v">${fmtSAR(d.subscription.minInvestment)}</div>
            <div class="k">${T('فئة المستثمر','Investor Class')}</div><div class="v" style="font-family:inherit; font-size:12px; direction:rtl; unicode-bidi:plaintext;">${esc(d.subscription.investorClass)}</div>
            <div class="k">${T('العائد المستهدَف (Hurdle)','Hurdle')}</div><div class="v">${fmtPct(d.economics.hurdle)}</div>
            <div class="k">${T('حصة الأداء (Carry)','Carry')}</div><div class="v">${fmtPct(d.economics.carry)}</div>
          </div>
        </div>

        <div class="section" style="background:var(--surface-2); border-style:dashed;">
          <p class="note">${T('أداة فرز أولي لتقييم جدوى الفرص العقارية بمنهجية موحّدة عبر المحفظة. النتائج تقديرية بناءً على المدخلات المُدرجة، ولا تُغني عن نموذج تدفقات نقدية تفصيلي ودراسة جدوى معتمدة قبل اتخاذ قرار استثماري نهائي.','An initial screening tool for assessing real estate opportunity feasibility using a consistent methodology across the portfolio. Results are estimates based on the entered inputs and do not substitute for a detailed cash flow model and an accredited feasibility study before a final investment decision.')}</p>
        </div>
      </div>
    </div>
    ${renderDetailExtensions(d,c)}
  </div>`;
}

/* =========================================================================
   المعالج — Wizard modal
   ========================================================================= */
/* Phase 3A-2b — which wizard step edits a given field path (null if none). Pure lookup over the
   real step renderers, so it can never drift from the form. exitCosts.* resolves to its first field. */
function optimizerHasSourceInputs(source, normalized){
  // A blank/null rate can become an implicit zero in financial arithmetic.
  // Check the stored numbers themselves; explicit zero remains eligible.
  for(const key of ['saibor','margin','ltc']){
    if(!Number.isFinite(source?.financing?.[key])) return false;
  }
  // The two-tranche calculation substitutes rates for null inputs.
  // Do not treat those substitutes as a user-sourced proposal.
  if(normalized.financing?.structure==='senior_mezz' &&
     (!Number.isFinite(source?.financing?.seniorPct) ||
      !Number.isFinite(source?.financing?.mezzMarginAdj))) return false;
  // A closing refinance must not save missing terms as numeric defaults.
  // Require source numbers only; leave pricing and zero semantics unchanged.
  const closingRefi = (normalized.meta?.oppType==='income' &&
      normalized.income?.holdStrategy==='refinance_close') ||
    (normalized.meta?.oppType==='development' &&
      normalized.strategy?.exitStrategy===DEV_REFI_STRATEGY_KEY);
  if(closingRefi && (!Number.isFinite(source?.income?.refinance?.refiLtv) ||
      !Number.isFinite(source?.income?.refinance?.refiCostPct))) return false;
  // A perpetual hold proposal saves all four terms, even if the current
  // interval disables refinancing. Never create them from missing inputs.
  if(normalized.meta?.oppType==='income' && normalized.income?.holdStrategy==='perpetual_hold'){
    for(const key of ['intervalYears','analysisHorizon','refiLtv','refiCostPct']){
      if(!Number.isFinite(source?.income?.refinance?.[key])) return false;
    }
  }
  // Never persist an inferred income mix or silent cost defaults.
  // Sale inputs matter here only when rental and sale are combined.
  if(normalized.meta?.oppType==='income'){
    if(typeof source?.income?.mixedUse!=='boolean' ||
       !Number.isFinite(source.income.opex) ||
       !Number.isFinite(source.development?.contingency) ||
       !Number.isFinite(source.development?.efficiency)) return false;
    if(source.income.mixedUse && (!Number.isFinite(source.strategy?.salePct) ||
       !Number.isFinite(source.development?.salePrice))) return false;
  }
  // An absent exit rate may be filled in on save, while null can
  // silently price as zero. Only confirm costs sourced as numbers.
  for(const key of ['broker','legal','rett','exitFee']){
    if(!Number.isFinite(source?.exitCosts?.[key])) return false;
  }
  if(!Number.isFinite(source?.fees?.disposition)) return false;
  for(const group of ['financing','criteria','fees']){
    for(const [key,value] of Object.entries(normalized[group] || {})){
      if(typeof value==='number' && !Object.prototype.hasOwnProperty.call(source?.[group] || {},key)) return false;
    }
  }
  return true;
}
// H16: display defaults must not create evidence of user input on an existing record.
const h16EditFields = new Set([
  'income.refinance.refiLtv', 'income.refinance.refiCostPct',
  'exitCosts.broker', 'exitCosts.legal', 'exitCosts.rett', 'exitCosts.exitFee', 'fees.disposition',
]);
function removeH16Value(data, path){
  const keys = path.split('.');
  const key = keys.pop();
  const parent = keys.reduce((obj, k)=>obj?.[k], data);
  if(parent && typeof parent==='object') delete parent[key];
}
function editableOpportunity(data){
  const draft = withDefaults(data);
  for(const path of h16EditFields){
    const keys = path.split('.');
    const key = keys.pop();
    const source = keys.reduce((obj, k)=>obj?.[k], data);
    if(!Object.prototype.hasOwnProperty.call(source ?? {}, key)) removeH16Value(draft, path);
  }
  return draft;
}

function wizardStepForPath(path, d){
  const p = path==='exitCosts.*' ? 'exitCosts.rett' : path;
  for(let i=0;i<STEPS.length;i++){
    let html=''; try{ html = renderStepFields(i, d)||''; }catch(e){ html=''; }
    if(html.indexOf('name="'+p+'"')>=0) return { step:i, path:p };
  }
  return null;
}
function renderWizardModal(){
  if(!wizard) return '';
  const idx = wizard.step, d = wizard.draft;
  const isLast = idx===STEPS.length-1;
  const pct = ((idx+1)/STEPS.length)*100;
  const showLive = idx>=1 && idx<=10;
  return `<div class="overlay" data-action="overlay-noop">
    <div class="modal" id="wizard-modal">
      <div class="modal-head">
        <div>
          <div style="font-weight:700; font-size:14.5px;">${T(esc(STEPS[idx].t), STEPS[idx].en)} <span style="color:var(--ink-faint); font-weight:500;">— ${T(STEPS[idx].en, esc(STEPS[idx].t))}</span></div>
        </div>
        <div style="display:flex; align-items:center; gap:14px;">
          <div class="steps">${idx+1} / ${STEPS.length}</div>
          <button class="btn btn-sm btn-ghost" data-action="close-wizard">✕</button>
        </div>
      </div>
      <div class="progress"><i style="width:${pct}%"></i></div>
      <div class="modal-body" id="wizard-body">
        ${renderStepFields(idx,d)}
        ${showLive? `<div class="livebox" id="livePreviewBox">${liveMetricsHtml(d)}</div>` : ''}
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="wizard-back" ${idx===0?'style="visibility:hidden"':''}>→ ${T('السابق','Back')}</button>
        ${isLast
          ? `<button class="btn btn-primary" data-action="wizard-save">✅ ${T('حفظ الفرصة','Save Opportunity')}</button>`
          : `<button class="btn btn-primary" data-action="wizard-next">${T('التالي','Next')} ←</button>`}
      </div>
    </div>
  </div>`;
}

function renderConfirmDelete(){
  if(!confirmDeleteId) return '';
  const rec = opportunities.find(o=>o.id===confirmDeleteId);
  return `<div class="overlay" data-action="cancel-delete">
    <div class="modal" style="max-width:400px;">
      <div class="modal-body" style="text-align:center; padding:30px 26px;">
        <div style="font-size:32px; margin-bottom:10px;">🗑️</div>
        <h3 style="margin:0 0 8px; font-size:16px;">${T('حذف هذه الفرصة؟','Delete this opportunity?')}</h3>
        <p class="note" style="font-size:13px;">${T('سيتم حذف','This will permanently delete')} «${esc(rec? rec.data.meta.name||T('بدون اسم','Unnamed'):'')}» ${T('نهائياً من قاعدة البيانات. لا يمكن التراجع عن هذا الإجراء.','from the database. This action cannot be undone.')}</p>
      </div>
      <div class="modal-foot" style="justify-content:center;">
        <button class="btn" data-action="cancel-delete">${T('إلغاء','Cancel')}</button>
        <button class="btn btn-danger" data-action="confirm-delete">${T('حذف نهائياً','Delete Permanently')}</button>
      </div>
    </div>
  </div>`;
}

/* ---------------- charts (Chart.js) ---------------- */
const CHART_COLORS = { accent:'#1F5F6B', accentSoft:'rgba(31,95,107,0.16)', gold:'#A8823A', good:'#1F7A52', goodSoft:'rgba(31,122,82,0.18)', warn:'#A6741F', warnSoft:'rgba(166,116,31,0.18)', bad:'#B33A2C', badSoft:'rgba(179,58,44,0.18)', inkFaint:'#888C95', grid:'rgba(20,22,28,0.08)' };
let chartInstances = {};
function destroyChart(id){ if(chartInstances[id]){ try{ chartInstances[id].destroy(); }catch(e){} delete chartInstances[id]; } }
function mkChart(id, config){
  if(typeof Chart==='undefined') return; // CDN blocked/offline — charts are a visual enhancement, never load-bearing
  const canvas = document.getElementById(id);
  if(!canvas) return;
  destroyChart(id);
  try{ chartInstances[id] = new Chart(canvas, config); }catch(e){ console.error('chart render failed:', id, e); }
}
const CHART_BASE_OPTS = { responsive:true, maintainAspectRatio:false, plugins:{ legend:{ labels:{ color:CHART_COLORS.inkFaint, font:{ family:'IBM Plex Sans Arabic, sans-serif', size:11 } } } },
  scales:{ x:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 } }, grid:{ color:CHART_COLORS.grid } }, y:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 } }, grid:{ color:CHART_COLORS.grid } } } };

function initPortfolioCharts(){
  const k = portfolioKPIs();
  if(k.n_===0) return;
  const typeLabels = Object.keys(k.byType);
  mkChart('chart-portfolio-type', { type:'doughnut',
    data:{ labels:typeLabels, datasets:[{ data:typeLabels.map(t=>k.byType[t]), backgroundColor:[CHART_COLORS.accent, CHART_COLORS.gold, CHART_COLORS.inkFaint, CHART_COLORS.good, CHART_COLORS.warn], borderColor:'var(--surface)', borderWidth:2 }] },
    options:{ responsive:true, maintainAspectRatio:false, plugins:{ legend:{ position:'bottom', labels:{ color:CHART_COLORS.inkFaint, font:{ family:'IBM Plex Sans Arabic, sans-serif', size:10 }, boxWidth:10, padding:8 } } } } });
  mkChart('chart-portfolio-verdict', { type:'bar',
    data:{ labels:['🟢 '+T('قوي','Strong'),'🟡 '+T('مراجعة','Review'),'🔴 '+T('دون المعايير','Below Standards')], datasets:[{ data:[k.good,k.warn,k.bad], backgroundColor:[CHART_COLORS.good, CHART_COLORS.warn, CHART_COLORS.bad], borderRadius:6, maxBarThickness:40 }] },
    options:{ responsive:true, maintainAspectRatio:false, plugins:{ legend:{ display:false } },
      scales:{ x:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 } }, grid:{ display:false } }, y:{ beginAtZero:true, ticks:{ color:CHART_COLORS.inkFaint, precision:0 }, grid:{ color:CHART_COLORS.grid } } } } });

  // توزيع المحفظة حسب المدينة (TPC) — أعلى 8 مدن
  const cityEntries = Object.entries(k.byCity).sort((a,b)=>b[1]-a[1]).slice(0,8);
  if(document.getElementById('chart-portfolio-city')){
    mkChart('chart-portfolio-city', { type:'bar',
      data:{ labels:cityEntries.map(e=>e[0]), datasets:[{ label:'TPC', data:cityEntries.map(e=>e[1]),
        backgroundColor:CHART_COLORS.accentSoft, borderColor:CHART_COLORS.accent, borderWidth:1.5, borderRadius:6, maxBarThickness:26 }] },
      options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false,
        plugins:{ legend:{ display:false }, tooltip:{ callbacks:{ label:(ctx)=>fmtSAR(ctx.raw) } } },
        scales:{ x:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 }, callback:(v)=>fmtSAR(v) }, grid:{ color:CHART_COLORS.grid } },
          y:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 } }, grid:{ display:false } } } } });
  }

  // Equity IRR لكل فرصة — أعلى ١٢ فرصة حسب IRR
  const irrRows = k.list.map(o=>{
    const c = compute(o.data);
    return { name: o.data.meta.name || T('بدون اسم','Unnamed'), irr: c.equityIRR, verdict: c.verdict };
  }).filter(r=>isFinite(r.irr)).sort((a,b)=>b.irr-a.irr).slice(0,12);
  if(document.getElementById('chart-portfolio-irr')){
    mkChart('chart-portfolio-irr', { type:'bar',
      data:{ labels:irrRows.map(r=>r.name), datasets:[{ label:'Equity IRR', data:irrRows.map(r=>r.irr*100),
        backgroundColor:irrRows.map(r=>r.verdict==='good'?CHART_COLORS.goodSoft:r.verdict==='warn'?CHART_COLORS.warnSoft:CHART_COLORS.badSoft),
        borderColor:irrRows.map(r=>r.verdict==='good'?CHART_COLORS.good:r.verdict==='warn'?CHART_COLORS.warn:CHART_COLORS.bad),
        borderWidth:1.5, borderRadius:6, maxBarThickness:22 }] },
      options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false,
        plugins:{ legend:{ display:false }, tooltip:{ callbacks:{ label:(ctx)=>ctx.raw.toFixed(1)+'%' } } },
        scales:{ x:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 }, callback:(v)=>v+'%' }, grid:{ color:CHART_COLORS.grid } },
          y:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:9 } }, grid:{ display:false } } } } });
  }

  // خط زمني لعدد الفرص المضافة شهرياً
  const monthKeys = Object.keys(k.byMonth).sort();
  if(document.getElementById('chart-portfolio-timeline')){
    mkChart('chart-portfolio-timeline', { type:'line',
      data:{ labels:monthKeys, datasets:[{ label:T('فرص مُضافة','Opportunities Added'), data:monthKeys.map(m=>k.byMonth[m]),
        borderColor:CHART_COLORS.accent, backgroundColor:CHART_COLORS.accentSoft, fill:true, tension:0.25, pointRadius:3, pointBackgroundColor:CHART_COLORS.accent }] },
      options:{ responsive:true, maintainAspectRatio:false, plugins:{ legend:{ display:false } },
        scales:{ x:{ ticks:{ color:CHART_COLORS.inkFaint, font:{ size:10 } }, grid:{ display:false } },
          y:{ beginAtZero:true, ticks:{ color:CHART_COLORS.inkFaint, precision:0 }, grid:{ color:CHART_COLORS.grid } } } } });
  }
}

function initDetailCharts(id){
  const rec = opportunities.find(o=>o.id===id);
  if(!rec) return;
  const d = withDefaults(rec.data), c = compute(d);

  if(document.getElementById('chart-cashflow')){
    const years = c.equityCF.map((_,i)=>i===0?T('الإنشاء','Construction'):T('سنة ','Year ')+i);
    mkChart('chart-cashflow', { type:'bar',
      data:{ labels:years, datasets:[{ label:T('التدفق النقدي لحقوق الملكية','Equity Cash Flow'), data:c.equityCF,
        backgroundColor:c.equityCF.map(v=>v>=0?CHART_COLORS.goodSoft:CHART_COLORS.badSoft), borderColor:c.equityCF.map(v=>v>=0?CHART_COLORS.good:CHART_COLORS.bad), borderWidth:1.5, borderRadius:4 }] },
      options:Object.assign({}, CHART_BASE_OPTS, { plugins:{ legend:{ display:false }, tooltip:{ callbacks:{ label:(ctx)=>fmtSAR(ctx.raw) } } },
        scales:{ x:CHART_BASE_OPTS.scales.x, y:Object.assign({}, CHART_BASE_OPTS.scales.y, { ticks:{ color:CHART_COLORS.inkFaint, callback:(v)=>fmtSAR(v) } }) } }) });
  }
  if(document.getElementById('chart-scenarios')){
    const rows = scenarioCompareRows(d);
    mkChart('chart-scenarios', { type:'bar',
      data:{ labels:rows.map(r=>r.label), datasets:[{ label:'Equity IRR', data:rows.map(r=>r.irr*100),
        backgroundColor:[CHART_COLORS.badSoft, CHART_COLORS.accentSoft, CHART_COLORS.goodSoft], borderColor:[CHART_COLORS.bad, CHART_COLORS.accent, CHART_COLORS.good], borderWidth:1.5, borderRadius:6, maxBarThickness:60 }] },
      options:Object.assign({}, CHART_BASE_OPTS, { indexAxis:'y', plugins:{ legend:{ display:false }, tooltip:{ callbacks:{ label:(ctx)=>ctx.raw.toFixed(1)+'%' } } },
        scales:{ x:Object.assign({}, CHART_BASE_OPTS.scales.x, { ticks:{ color:CHART_COLORS.inkFaint, callback:(v)=>v+'%' } }), y:CHART_BASE_OPTS.scales.y } }) });
  }
  if(document.getElementById('chart-sensitivity')){
    const rows = sensitivityRows(d);
    // floating-bar tornado: each row spans [min(down,up), max(down,up)] around the base value
    mkChart('chart-sensitivity', { type:'bar',
      data:{ labels:rows.map(r=>r.label), datasets:[{ label:T('مدى Equity IRR','Equity IRR Range'), data:rows.map(r=>[Math.min(r.down,r.up)*100, Math.max(r.down,r.up)*100]),
        backgroundColor:CHART_COLORS.accentSoft, borderColor:CHART_COLORS.accent, borderWidth:1.5, borderRadius:6 }] },
      options:Object.assign({}, CHART_BASE_OPTS, { indexAxis:'y', plugins:{ legend:{ display:false },
        tooltip:{ callbacks:{ label:(ctx)=>`${T('سلبي','Down')} ${ctx.raw[0].toFixed(1)}% — ${T('إيجابي','Up')} ${ctx.raw[1].toFixed(1)}%` } } },
        scales:{ x:Object.assign({}, CHART_BASE_OPTS.scales.x, { ticks:{ color:CHART_COLORS.inkFaint, callback:(v)=>v+'%' } }), y:CHART_BASE_OPTS.scales.y } }) });
  }
}

function initCharts(){
  initPortfolioCharts();
  if(openDetailId) initDetailCharts(openDetailId);
}

/* ---------------- شاشة الدخول (Firebase Authentication) ---------------- */
function langToggleBtn(extraStyle){
  return `<button class="btn" data-action="toggle-lang" style="justify-content:center; font-size:11.5px; padding:5px 10px; ${extraStyle||''}" title="${T('English','العربية')}">🌐 ${LANG==='ar'? 'English' : 'العربية'}</button>`;
}
// تذييل حقوق الطبع والملكية الخاص بشركة أوبال — يظهر أسفل الواجهة الرئيسية لكل الشاشات المصادَق عليها.
function renderOpalFooter(){
  const year = new Date().getFullYear();
  return `
    <div class="opal-footer">
      <img src="${OPAL_LOGO_FULL}" alt="Opal">
      <div>${T(`جميع الحقوق محفوظة © ${year} شركة أوبال القابضة — Opal Holding`,`All rights reserved © ${year} Opal Holding Company`)}</div>
      <div>
        <a href="https://www.opalco.sa" target="_blank" rel="noopener">www.opalco.sa</a>
        &nbsp;·&nbsp;
        <a href="mailto:info@opalco.sa">info@opalco.sa</a>
      </div>
    </div>
  `;
}
function renderAuthLoading(){
  return `
    <div style="min-height:70vh; display:flex; align-items:center; justify-content:center; color:var(--ink-faint); font-size:13.5px;">
      ${T('جارِ التحقق من حالة تسجيل الدخول…','Checking sign-in status…')}
    </div>
  `;
}
let smsChallenge = null;
function handleSignInError(err){
  if(err.code === 'auth/multi-factor-auth-required'){
    const resolver = err.resolver;
    const hint = resolver?.hints?.find(item => item.factorId === 'phone');
    if(hint){ smsChallenge = { resolver, hint, verificationId: null }; return; }
  }
  authError = authErrorMessage(err);
}

function renderLogin(){
  if(smsChallenge){
    const busy = authBusy ? ' disabled' : '';
    const error = authError ? '<p role="alert">' + esc(authError) + '</p>' : '';
    const code = smsChallenge.verificationId ? '<div class="field"><label for="auth-mfa-code">' + T('رمز التحقق','Verification code') + '</label><input id="auth-mfa-code" inputmode="numeric" autocomplete="one-time-code" dir="ltr"></div>' : '';
    const action = smsChallenge.verificationId ? 'auth-mfa-verify' : 'auth-mfa-send';
    const label = smsChallenge.verificationId ? T('تحقق','Verify') : T('إرسال رمز SMS','Send SMS code');
    return '<div style="max-width:420px;margin:10vh auto;padding:24px" class="panel"><h2>' + T('التحقق الثنائي','Two-step verification') + '</h2>' + error + code + '<button class="btn btn-primary" data-action="' + action + '"' + busy + '>' + label + '</button> <button class="btn" data-action="auth-mfa-cancel"' + busy + '>' + T('إلغاء','Cancel') + '</button></div>';
  }
  return `
    <div style="min-height:90vh; display:flex; align-items:center; justify-content:center; padding:24px;">
      <div class="panel" style="width:100%; max-width:420px; padding:8px;">
        <div style="display:flex; justify-content:flex-end; padding:10px 12px 0;">${langToggleBtn()}</div>
        ${TEAM_ENTRY? `
        <div style="text-align:center; padding-top:6px;"><span class="tag" style="background:var(--accent-soft, var(--surface-2)); color:var(--accent);">👥 ${T('بوابة فريق العمل — Team Portal','Team Portal')}</span></div>
        ` : ''}
        <div style="padding:22px 24px 6px; text-align:center;">
          <div class="brand" style="justify-content:center; margin-bottom:14px;">
            <div class="mark"><img src="${OPAL_LOGO_MARK}" alt="Opal"></div>
            <div>
              <h1 style="font-size:17px;">${T('مستكشف الفرص العقارية','Real Estate Opportunity Explorer')}</h1>
              <div class="sub">${T('Real Estate Opportunity Explorer','مستكشف الفرص العقارية')}</div>
            </div>
          </div>
          <div class="step-title" style="font-size:16px;">${TEAM_ENTRY? T('تسجيل دخول أعضاء الفريق','Team Member Sign-in') : T('تسجيل الدخول','Sign In')}</div>
          <div class="step-sub">${TEAM_ENTRY
            ? T('ادخل بنفس البريد وكلمة المرور اللي جهّزهالك مسؤول النظام (أو "متابعة عبر Google" لو بريدك Gmail وأضافه المسؤول).','Sign in with the email and password your admin set up for you (or "Continue with Google" if your Gmail address was added by the admin).')
            : T('هذه الأداة لفريق العمل فقط — الحسابات تُنشأ من قِبل مسؤول النظام.','This tool is for the team only — accounts are created by the system admin.')}</div>
        </div>
        <div style="padding:6px 24px 24px; display:flex; flex-direction:column; gap:12px;">
          ${authError? `<div class="note" style="background:var(--bad-soft); color:var(--bad); padding:9px 12px; border-radius:8px;">${esc(authError)}</div>` : ''}
          <div class="field">
            <label>${T('البريد الإلكتروني','Email')} <span class="en">Email</span></label>
            <input type="email" id="auth-email" dir="ltr" autocomplete="email" placeholder="name@example.com">
          </div>
          <div class="field">
            <label>${T('كلمة المرور','Password')} <span class="en">Password</span></label>
            <div style="position:relative;">
              <input type="password" id="auth-password" dir="ltr" autocomplete="current-password" placeholder="••••••••" style="width:100%; padding-inline-end:38px;">
              <button type="button" data-action="toggle-password" title="${T('إظهار/إخفاء كلمة المرور','Show/hide password')}" style="position:absolute; inset-inline-end:6px; top:50%; transform:translateY(-50%); background:none; border:none; cursor:pointer; font-size:16px; padding:4px; line-height:1; color:var(--ink-faint);">👁️</button>
            </div>
          </div>
          <button class="btn btn-primary" style="justify-content:center;" data-action="auth-submit" ${authBusy?'disabled':''}>
            ${authBusy? T('جارِ المعالجة…','Processing…') : T('تسجيل الدخول','Sign In')}
          </button>
          <div style="display:flex; align-items:center; gap:10px; color:var(--ink-faint); font-size:11.5px;">
            <div style="flex:1; height:1px; background:var(--border);"></div>${T('أو','or')}<div style="flex:1; height:1px; background:var(--border);"></div>
          </div>
          <button class="btn" style="justify-content:center;" data-action="auth-google" ${authBusy?'disabled':''}>
            <span>🔵</span> ${T('متابعة عبر حساب Google','Continue with Google')}
          </button>
          <div style="text-align:center; font-size:11.5px; color:var(--ink-faint); margin-top:4px;">
            ${T('ليس لديك حساب؟ تواصل مع مسؤول النظام لإضافتك.','No account? Contact your system admin to be added.')}
          </div>
          ${!TEAM_ENTRY? `<a href="?demo=1" style="text-align:center; font-size:12px; color:var(--accent); font-weight:600; margin-top:2px;">🧪 ${T('أو جرّب الأداة كزائر بدون تسجيل دخول (نسخة تجريبية معزولة)','Or try the tool as a guest, no sign-in (isolated demo copy)')}</a>` : ''}
        </div>
      </div>
      <div style="text-align:center; font-size:10.5px; color:var(--ink-faint); margin-top:14px;">
        ${T(`جميع الحقوق محفوظة © ${new Date().getFullYear()} شركة أوبال القابضة`,`All rights reserved © ${new Date().getFullYear()} Opal Holding Company`)} —
        <a href="https://www.opalco.sa" target="_blank" rel="noopener" style="color:var(--accent); font-weight:600;">www.opalco.sa</a>
      </div>
    </div>
  `;
}

function renderAccessDenied(){
  return `
    <div style="min-height:90vh; display:flex; align-items:center; justify-content:center; padding:24px;">
      <div class="panel" style="width:100%; max-width:440px; padding:28px 26px; text-align:center;">
        <div style="display:flex; justify-content:flex-end;">${langToggleBtn()}</div>
        <div style="font-size:30px; margin-bottom:8px;">🔒</div>
        <div class="step-title" style="font-size:16px;">${T('غير مصرَّح لك بالدخول','Access Not Authorized')}</div>
        <div class="step-sub" style="margin-top:6px;">
          ${T('الحساب','The account')} <b class="ltr" style="direction:ltr; unicode-bidi:isolate;">${esc(currentUser&&currentUser.email||'')}</b>
          ${T('مسجّل دخوله بنجاح، لكنه غير مضاف لقائمة فريق العمل المصرَّح له بالوصول لقاعدة البيانات.','signed in successfully, but is not on the team list authorized to access the database.')}
        </div>
        <div class="note" style="margin:16px 0;">${T('تواصل مع مسؤول النظام لإضافة بريدك إلى قائمة الفريق.','Contact the system admin to add your email to the team list.')}</div>
        <button class="btn" style="justify-content:center; width:100%;" data-action="sign-out">${T('تسجيل الخروج','Sign Out')}</button>
      </div>
    </div>
  `;
}

/* ---------------- لوحة إدارة الفريق (تظهر للمسؤول فقط) ---------------- */
function renderTeamPanel(){
  return `
  <div class="overlay" data-action="close-team-panel">
    <div class="modal" style="max-width:480px;" data-action="overlay-noop">
      <div class="modal-head">
        <div class="step-title" style="font-size:15px; margin:0;">👥 ${T('إدارة الفريق المصرَّح له','Manage Authorized Team')}</div>
        <button class="btn btn-sm btn-ghost" data-action="close-team-panel">✕</button>
      </div>
      <div class="modal-body">
        <p class="note">
          ${T('أي بريد إلكتروني تضيفه هنا يقدر يسجّل دخول (بالبريد/كلمة مرور اللي تنشئها له من Firebase Console ← Authentication، أو عبر Google لو بريده Gmail) ويشوف قاعدة البيانات ويقدر يضيف/يعدّل فيها — لحد ما تنتهي المدة اللي تحدّدها (أو دائماً لو اخترت كده). بريدك ('+esc(ADMIN_EMAILS.join(' / '))+') مصرَّح له دائماً كمسؤول ومش بيتأثر بالمدة.','Any email you add here can sign in (with the email/password you create for them in Firebase Console ← Authentication, or via Google for a Gmail address), view the database, and add or edit in it — until the duration you set expires (or forever if you choose that). Your email ('+esc(ADMIN_EMAILS.join(' / '))+') is always authorized as admin and is unaffected by duration.')}
        </p>
        ${teamPanelError? `<div class="note" style="background:var(--bad-soft); color:var(--bad); padding:9px 12px; border-radius:8px; margin-bottom:10px;">${esc(teamPanelError)}</div>` : ''}
        <div style="display:flex; gap:8px; margin-bottom:10px;">
          <input type="email" id="team-new-email" dir="ltr" placeholder="teammate@example.com" style="flex:1; border:1px solid var(--border); background:var(--paper); color:var(--ink); border-radius:8px; padding:9px 11px; font-size:13.5px;">
        </div>
        <div style="display:flex; gap:8px; margin-bottom:16px;">
          <select id="team-new-duration" style="flex:1; border:1px solid var(--border); background:var(--paper); color:var(--ink); border-radius:8px; padding:9px 11px; font-size:13px;">
            ${Object.entries(TEAM_DURATIONS).map(([k,l])=>`<option value="${k}" ${k==='7'?'selected':''}>${esc(l)}</option>`).join('')}
          </select>
          <button class="btn btn-primary btn-sm" data-action="team-add" ${teamPanelBusy?'disabled':''}>${T('إضافة','Add')}</button>
        </div>
        ${allowlistEmails.length? `
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${allowlistEmails.map(m=>{
              const expired = m.expiresAt && m.expiresAt.getTime() < Date.now();
              const expiryLabel = m.expiresAt
                ? (expired? T('منتهي منذ ','Expired ')+m.expiresAt.toISOString().slice(0,10) : T('ينتهي: ','Expires: ')+m.expiresAt.toISOString().slice(0,10))
                : T('دائم','Permanent');
              return `
              <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; background:var(--surface-2); border-radius:8px;">
                <div>
                  <div class="ltr" style="direction:ltr; unicode-bidi:isolate; font-size:13px;">${esc(m.email)}</div>
                  <div style="font-size:11px; color:${expired?'var(--bad)':'var(--ink-faint)'};">${expiryLabel}</div>
                </div>
                <button class="btn btn-sm btn-danger" data-action="team-remove" data-email="${esc(m.email)}" ${teamPanelBusy?'disabled':''}>${T('إزالة','Remove')}</button>
              </div>
            `;}).join('')}
          </div>
        ` : `<div class="note">${T('لسه ما ضفتيش حد لقائمة الفريق.','No one added to the team list yet.')}</div>`}
      </div>
    </div>
  </div>
  `;
}

/* ---------------- لوحة العلامة التجارية (شعار الشركة لتقارير الطباعة، للمسؤول فقط) ---------------- */
function renderBrandingPanel(){
  const previewLogo = brandingLogoDraft!==null ? brandingLogoDraft : branding.logoDataUrl;
  return `
  <div class="overlay" data-action="close-branding-panel">
    <div class="modal" style="max-width:460px;" data-action="overlay-noop">
      <div class="modal-head">
        <div class="step-title" style="font-size:15px; margin:0;">🏢 ${T('العلامة التجارية لتقارير الطباعة','Branding for Printed Reports')}</div>
        <button class="btn btn-sm btn-ghost" data-action="close-branding-panel">✕</button>
      </div>
      <div class="modal-body">
        <p class="note">
          ${T('اسم الشركة وشعارها هنا يظهران في ترويسة تقارير الطباعة/PDF لكل أعضاء الفريق (القراءة للجميع، والتعديل للمسؤول فقط). الشعار يُحفظ كصورة داخل قاعدة البيانات — يُفضّل ملف صغير (أقل من 300KB).','The company name and logo here appear in the header of print/PDF reports for the whole team (readable by everyone, editable by the admin only). The logo is stored as an image in the database — a small file (under 300KB) is preferred.')}
        </p>
        ${brandingError? `<div class="note" style="background:var(--bad-soft); color:var(--bad); padding:9px 12px; border-radius:8px; margin-bottom:10px;">${esc(brandingError)}</div>` : ''}
        <label style="display:block; font-size:12.5px; color:var(--ink-soft); margin-bottom:5px;">${T('اسم الشركة (يظهر بجانب الشعار في الطباعة)','Company name (appears next to the logo when printing)')}</label>
        <div style="display:flex; gap:8px; margin-bottom:16px;">
          <input type="text" id="branding-company-name" dir="auto" placeholder="${T('مثال: شركة الفرص العقارية','e.g. Opportunity Real Estate Co.')}" value="${esc(brandingNameDraft!==null? brandingNameDraft : branding.companyName)}" style="flex:1; border:1px solid var(--border); background:var(--paper); color:var(--ink); border-radius:8px; padding:9px 11px; font-size:13.5px;">
          <button class="btn btn-primary btn-sm" data-action="branding-save" ${brandingBusy?'disabled':''}>${T('حفظ','Save')}</button>
        </div>
        <label style="display:block; font-size:12.5px; color:var(--ink-soft); margin-bottom:5px;">${T('شعار الشركة (صورة)','Company logo (image)')}</label>
        <div style="display:flex; align-items:center; gap:12px; margin-bottom:6px;">
          ${previewLogo? `<img src="${previewLogo}" alt="${T('شعار الشركة','Company logo')}" style="height:52px; max-width:120px; object-fit:contain; border:1px solid var(--border); border-radius:6px; background:#fff; padding:4px;">`
            : `<div style="height:52px; width:80px; border:1px dashed var(--border); border-radius:6px; display:flex; align-items:center; justify-content:center; color:var(--ink-faint); font-size:11px;">${T('لا يوجد شعار','No logo')}</div>`}
          <div style="display:flex; flex-direction:column; gap:6px;">
            <input type="file" id="branding-logo-file" data-action="branding-logo-file" accept="image/png,image/jpeg,image/svg+xml,image/webp" style="font-size:12px;">
            ${(branding.logoDataUrl || brandingLogoDraft)? `<button class="btn btn-sm btn-danger" data-action="branding-remove-logo" ${brandingBusy?'disabled':''} style="width:fit-content;">${T('إزالة الشعار','Remove Logo')}</button>` : ''}
          </div>
        </div>
        ${brandingLogoDraft!==null? `<div class="note" style="color:var(--warn);">${T('تم اختيار شعار جديد — اضغط «حفظ» بالأعلى لتثبيته.','A new logo was selected — click “Save” above to apply it.')}</div>` : ''}
      </div>
    </div>
  </div>
  `;
}

/* ---------------- جرس النشاط الحديث ("فرصة جديدة أضافها زميل") ---------------- */
function renderActivityBell(){
  const unread = unreadActivityCount();
  return `
  <span class="activity-bell-wrap">
    <button class="btn btn-sm activity-bell-btn" data-action="toggle-activity-panel" title="${T('نشاط حديث','Recent activity')}">
      🔔${unread>0? ` <span class="activity-badge">${unread>9?'9+':unread}</span>` : ''}
    </button>
    ${recentActivityOpen? renderActivityDropdown() : ''}
  </span>
  `;
}
function renderActivityDropdown(){
  const notifBtn = (typeof Notification==='undefined')
    ? `<div class="note">${T('المتصفح الحالي لا يدعم تنبيهات سطح المكتب.','This browser does not support desktop notifications.')}</div>`
    : notifPermission==='granted'
      ? `<div class="note">🔔 ${T('تنبيهات المتصفح مُفعَّلة — هتوصلك حتى لو التبويب مش مفتوح.','Browser notifications are enabled — you will get them even if the tab is not open.')}</div>`
      : notifPermission==='denied'
        ? `<div class="note">${T('تنبيهات المتصفح مرفوضة — فعّلها من إعدادات المتصفح لهذا الموقع لو حبيت.','Browser notifications are blocked — enable them from the browser settings for this site if you like.')}</div>`
        : `<button class="btn btn-sm" style="width:100%; justify-content:center; margin-bottom:8px;" data-action="request-notif-permission">🔔 ${T('تفعيل تنبيهات المتصفح','Enable Browser Notifications')}</button>`;
  return `
  <div class="activity-dropdown" data-action="overlay-noop">
    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
      <div style="font-size:13px; font-weight:700;">🔔 ${T('نشاط حديث','Recent Activity')}</div>
      ${recentActivity.length? `<button class="btn btn-sm btn-ghost" data-action="activity-mark-all-read" style="font-size:11px;">${T('تعليم الكل كمقروء','Mark All Read')}</button>` : ''}
    </div>
    ${notifBtn}
    ${recentActivity.length ? `
      <div style="display:flex; flex-direction:column; gap:4px; margin-top:8px;">
        ${recentActivity.map(a=>`
          <div class="activity-item ${a.seen?'':'unseen'}" data-action="open-activity-item" data-id="${esc(a.id)}" data-opp="${esc(a.oppId)}">
            <div class="t">${a.seen?'':'🆕 '}${esc(a.name)}</div>
            <div class="m">${T('أضافها','Added by')} ${esc(a.by)} · ${timeAgo(a.at)}</div>
          </div>
        `).join('')}
      </div>
    ` : `<div class="note" style="margin-top:8px;">${T('لسه ما فيه نشاط — هيظهر هنا أي فرصة يضيفها زميل آخر لحظياً.','No activity yet — any opportunity a teammate adds will appear here live.')}</div>`}
  </div>
  `;
}

/* =========================================================================
   واجهة المرحلة 4 — المستثمرون والصناديق (Investors & Funds view)
   ========================================================================= */
function ifField(label, labelEn, name, val, opts){
  opts = opts||{};
  const type = opts.type||'text';
  if(opts.select){
    return `<div class="field"><label><span>${T(label,labelEn||label)}</span></label>
      <select name="${name}" data-if-field="${name}">
        ${opts.select.map(o=>{
          const [lbl,v] = Array.isArray(o)? o : [o,o];
          return `<option value="${esc(v)}" ${String(val)===String(v)?'selected':''}>${esc(lbl)}</option>`;
        }).join('')}
      </select></div>`;
  }
  return `<div class="field"><label><span>${T(label,labelEn||label)}</span></label>
    <input type="${type}" name="${name}" data-if-field="${name}" value="${esc(val==null?'':val)}" ${opts.step?`step="${opts.step}"`:''}></div>`;
}
function ifReadForm(){
  // يقرأ كل حقول النموذج المفتوح حالياً (data-if-field) من الـ DOM إلى ifForm.draft قبل الحفظ.
  document.querySelectorAll('[data-if-field]').forEach(el=>{
    const path = el.dataset.ifField;
    let v = el.value;
    if(el.type==='number') v = n(v,0);
    setPath(ifForm.draft, path, v);
  });
}
function investorName(id){ const i = STORE.investors.find(x=>x.id===id); return i? i.data.name : T('(محذوف)','(deleted)'); }
function fundName(id){ const f = STORE.funds.find(x=>x.id===id); return f? f.data.name : T('(محذوف)','(deleted)'); }

function renderIfTabs(){
  const tabs = [['ledger','📒 '+T('دفتر المستثمرين','Investor Ledger')],['investors','👤 '+T('المستثمرون','Investors')],['funds','🏛️ '+T('الصناديق','Funds')]];
  return `<div style="display:flex; gap:8px; margin-bottom:14px;">
    ${tabs.map(([k,l])=>`<button class="btn btn-sm ${fundsSubTab===k?'btn-primary':'btn-ghost'}" data-action="if-tab" data-tab="${k}">${l}</button>`).join('')}
    <div style="flex:1;"></div>
    <button class="btn btn-sm" data-action="if-export-excel">⬇️ ${T('تصدير Excel','Export Excel')}</button>
    <button class="btn btn-sm btn-ghost" data-action="close-funds-view">✕ ${T('رجوع للفرص','Back to Opportunities')}</button>
  </div>`;
}

function renderIfLedgerTab(){
  const rows = investorLedgerRows();
  const totCommitted = rows.reduce((a,r)=>a+r.committed,0);
  const totPaidIn = rows.reduce((a,r)=>a+r.paidIn,0);
  const totUnfunded = rows.reduce((a,r)=>a+r.unfunded,0);
  const totDist = rows.reduce((a,r)=>a+r.cumDist,0);
  const blendedDpi = totPaidIn>0? totDist/totPaidIn : null;
  return `
  <div class="dash-hero" style="margin-bottom:16px;">
    <div class="dash-hero-card" style="--accent-color:var(--accent);"><span class="icon">🤝</span><div class="l">${T('إجمالي الالتزامات (Committed)','Total Committed')}</div><div class="v" style="font-size:18px;">${fmtSAR(totCommitted)}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--good);"><span class="icon">💵</span><div class="l">${T('رأس المال المسدَّد (Paid-in)','Paid-in Capital')}</div><div class="v" style="font-size:18px;">${fmtSAR(totPaidIn)}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--warn);"><span class="icon">⏳</span><div class="l">${T('الالتزام غير المسحوب (Unfunded)','Unfunded Commitment')}</div><div class="v" style="font-size:18px;">${fmtSAR(totUnfunded)}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--gold);"><span class="icon">📤</span><div class="l">${T('التوزيعات التراكمية','Cumulative Distributions')}</div><div class="v" style="font-size:18px;">${fmtSAR(totDist)}</div></div>
    <div class="dash-hero-card" style="--accent-color:var(--accent);"><span class="icon">📊</span><div class="l">${T('DPI الموزون','Blended DPI')}</div><div class="v">${blendedDpi!=null? blendedDpi.toFixed(2)+'×':'—'}</div></div>
  </div>
  <div class="panel">
    <div class="panel-head"><h2>📒 ${T('دفتر المستثمرين','Investor Ledger')}</h2></div>
    <div class="tablewrap"><table class="db">
      <thead><tr>
        <th>${T('المستثمر','Investor')}</th><th>${T('الفئة','Class')}</th><th>${T('عدد الصناديق','Funds')}</th>
        <th>${T('الالتزام الكلي','Committed')}</th><th>${T('المسدَّد','Paid-in')}</th><th>${T('غير المسحوب','Unfunded')}</th>
        <th>${T('التوزيعات التراكمية','Cum. Distributions')}</th><th>DPI</th><th>RVPI</th><th>TVPI</th>
      </tr></thead>
      <tbody>
        ${rows.length===0? `<tr><td colspan="10" style="text-align:center; color:var(--ink-faint); padding:24px;">${T('لا يوجد مستثمرون بعد','No investors yet')}</td></tr>` : rows.map(r=>`
          <tr>
            <td><b>${esc(r.investor.data.name)}</b></td>
            <td>${esc(r.investor.data.investorClass)}</td>
            <td class="num mono">${r.fundCount}</td>
            <td class="num mono">${fmtSAR(r.committed)}</td>
            <td class="num mono">${fmtSAR(r.paidIn)}</td>
            <td class="num mono">${fmtSAR(r.unfunded)}</td>
            <td class="num mono">${fmtSAR(r.cumDist)}</td>
            <td class="num mono">${r.dpi!=null? r.dpi.toFixed(2)+'×':'—'}</td>
            <td class="num mono">${r.rvpi!=null? r.rvpi.toFixed(2)+'×':'—'}</td>
            <td class="num mono">${r.tvpi!=null? r.tvpi.toFixed(2)+'×':'—'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table></div>
    <p class="note" style="margin-top:10px;">${T('ملاحظة منهجية: RVPI/TVPI تقديرية مبنية على القيمة الإجمالية المُتوقَّعة (equity×MOIC) للأصول المرتبطة بكل صندوق عبر محرك الاحتساب أعلاه — وليست تقييماً مستقلاً معتمَداً (NAV) للصندوق. Committed/Paid-in/Unfunded/التوزيعات مبنية على سجلات فعلية بتواريخ حقيقية (نداءات الرأسمال والتوزيعات).','Methodology note: RVPI/TVPI are estimates based on the projected total value (equity×MOIC) of each fund\'s linked assets via the engine above — not an independently audited fund NAV. Committed/Paid-in/Unfunded/Distributions are built from actual dated records (capital calls and distributions).')}</p>
  </div>`;
}

function renderIfInvestorsTab(){
  const form = ifForm && ifForm.kind==='investor' ? `
    <div class="panel" style="margin-bottom:14px; background:var(--surface-2);">
      <div class="panel-head"><h3 style="font-size:14px;">${ifForm.editId? T('تعديل مستثمر','Edit Investor') : T('مستثمر جديد','New Investor')}</h3></div>
      <div class="grid3">
        ${ifField('الاسم','Name','name', ifForm.draft.name)}
        ${ifField('الفئة','Class','investorClass', ifForm.draft.investorClass, {select:INVESTOR_CLASSES})}
        ${ifField('البريد الإلكتروني','Email','email', ifForm.draft.email)}
        ${ifField('الهاتف','Phone','phone', ifForm.draft.phone)}
      </div>
      <div class="field"><label><span>${T('ملاحظات','Notes')}</span></label><textarea data-if-field="notes" rows="2">${esc(ifForm.draft.notes)}</textarea></div>
      <div style="display:flex; gap:8px;">
        <button class="btn btn-primary btn-sm" data-action="if-save" data-kind="investor">💾 ${T('حفظ','Save')}</button>
        <button class="btn btn-ghost btn-sm" data-action="if-cancel-form">${T('إلغاء','Cancel')}</button>
      </div>
    </div>` : `<button class="btn btn-primary btn-sm" style="margin-bottom:14px;" data-action="if-open-form" data-kind="investor">＋ ${T('مستثمر جديد','New Investor')}</button>`;
  return `${form}
  <div class="panel">
    <div class="panel-head"><h2>👤 ${T('المستثمرون','Investors')}</h2></div>
    <div class="tablewrap"><table class="db">
      <thead><tr><th>${T('الاسم','Name')}</th><th>${T('الفئة','Class')}</th><th>${T('البريد','Email')}</th><th>${T('الهاتف','Phone')}</th><th></th></tr></thead>
      <tbody>
        ${STORE.investors.length===0? `<tr><td colspan="5" style="text-align:center; color:var(--ink-faint); padding:24px;">${T('لا يوجد مستثمرون بعد','No investors yet')}</td></tr>` : STORE.investors.map(inv=>`
          <tr>
            <td><b>${esc(inv.data.name||T('بدون اسم','Unnamed'))}</b><div class="mono" style="font-size:11px; color:var(--ink-faint);">${inv.id}</div></td>
            <td>${esc(inv.data.investorClass)}</td>
            <td class="mono">${esc(inv.data.email)}</td>
            <td class="mono">${esc(inv.data.phone)}</td>
            <td style="display:flex; gap:6px;">
              <button class="btn btn-sm btn-ghost" data-action="if-edit" data-kind="investor" data-id="${inv.id}">✎</button>
              ${canOperateFundLedger() ? `<button class="btn btn-sm btn-ghost" data-action="if-delete" data-kind="investor" data-id="${inv.id}">🗑️</button>` : ''}
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table></div>
  </div>`;
}

function renderIfFundsTab(){
  if(openFundId) return renderFundDetail(openFundId);
  const form = ifForm && ifForm.kind==='fund' ? `
    <div class="panel" style="margin-bottom:14px; background:var(--surface-2);">
      <div class="panel-head"><h3 style="font-size:14px;">${ifForm.editId? T('تعديل صندوق','Edit Fund') : T('صندوق جديد','New Fund')}</h3></div>
      <div class="grid3">
        ${ifField('اسم الصندوق','Fund Name','name', ifForm.draft.name)}
        ${ifField('نوع الصندوق','Fund Type','fundType', ifForm.draft.fundType, {select:FUND_TYPES})}
        ${ifField('سنة التأسيس (Vintage)','Vintage Year','vintageYear', ifForm.draft.vintageYear, {type:'number'})}
        ${ifField('الحجم المستهدف','Target Size','targetSize', ifForm.draft.targetSize, {type:'number'})}
        ${ifField('الحالة','Status','status', ifForm.draft.status, {select:FUND_STATUS.map(([l,v])=>[l,v])})}
      </div>
      <div style="display:flex; gap:8px;">
        <button class="btn btn-primary btn-sm" data-action="if-save" data-kind="fund">💾 ${T('حفظ','Save')}</button>
        <button class="btn btn-ghost btn-sm" data-action="if-cancel-form">${T('إلغاء','Cancel')}</button>
      </div>
    </div>` : `<button class="btn btn-primary btn-sm" style="margin-bottom:14px;" data-action="if-open-form" data-kind="fund">＋ ${T('صندوق جديد','New Fund')}</button>`;
  return `${form}
  <div class="panel">
    <div class="panel-head"><h2>🏛️ ${T('الصناديق','Funds')}</h2></div>
    <div class="tablewrap"><table class="db">
      <thead><tr><th>${T('الصندوق','Fund')}</th><th>${T('النوع','Type')}</th><th>${T('الحالة','Status')}</th><th>${T('الحجم المستهدف','Target Size')}</th><th>${T('نسبة السحب','Called %')}</th><th>DPI</th><th></th></tr></thead>
      <tbody>
        ${STORE.funds.length===0? `<tr><td colspan="7" style="text-align:center; color:var(--ink-faint); padding:24px;">${T('لا توجد صناديق بعد','No funds yet')}</td></tr>` : STORE.funds.map(f=>{
          const s = fundLedgerSummary(f.id);
          return `<tr>
            <td><b>${esc(f.data.name||T('بدون اسم','Unnamed'))}</b><div class="mono" style="font-size:11px; color:var(--ink-faint);">${f.id}</div></td>
            <td>${esc(f.data.fundType)}</td>
            <td><span class="tag">${FUND_STATUS_LABEL[f.data.status]||f.data.status}</span></td>
            <td class="num mono">${fmtSAR(f.data.targetSize)}</td>
            <td class="num mono">${s.calledPct!=null? fmtPct(s.calledPct):'—'}</td>
            <td class="num mono">${s.dpi!=null? s.dpi.toFixed(2)+'×':'—'}</td>
            <td style="display:flex; gap:6px;">
              <button class="btn btn-sm" data-action="if-open-fund" data-id="${f.id}">${T('فتح','Open')} ↗</button>
              <button class="btn btn-sm btn-ghost" data-action="if-edit" data-kind="fund" data-id="${f.id}">✎</button>
              ${canOperateFundLedger() ? `<button class="btn btn-sm btn-ghost" data-action="if-delete" data-kind="fund" data-id="${f.id}">🗑️</button>` : ''}
            </td>
          </tr>`;
        }).join('')}
      </tbody>
    </table></div>
  </div>`;
}

function canOperateFundLedger(){
  if(!DB) return true;
  if(!authReady || !currentUser?.email || accessDenied) return false;
  const email = currentUser.email.toLowerCase();
  return isAdmin(currentUser)
    || (STORE.team_roles || []).some(rec=>rec.id===email && rec.data.role==='fund_manager');
}

function renderFundDetail(fundId){
  const canOperateLedger = canOperateFundLedger();
  const fund = STORE.funds.find(f=>f.id===fundId);
  if(!fund) { return `<div class="panel"><div class="empty">${T('الصندوق غير موجود','Fund not found')}</div></div>`; }
  const s = fundLedgerSummary(fundId);
  const cmts = commitmentsForFund(fundId);
  const calls = capitalCallsFor(fundId);
  const reversedCallIds = new Set(calls.map(c => c.data.reversalOfId).filter(Boolean));
  const dists = distributionsFor(fundId);
  // فرز الالتزامات نقدي/عيني — يخدم سؤال المستخدم المباشر: هل يمكن أن يدخل نفس الصندوق
  // مستثمراً نقدياً (مثلاً بنك أو صندوق تقاعد) بجانب مستثمر عيني (مالك الأرض يُدخل الأرض
  // نفسها كحصته)؟ الإجابة: نعم — والفرز أدناه يُظهر ذلك بوضوح في لوحة الصندوق.
  const cashCommitted = cmts.filter(c=>c.data.contributionType!=='in_kind').reduce((a,c)=>a+n(c.data.commitmentAmount),0);
  const inKindCommitted = cmts.filter(c=>c.data.contributionType==='in_kind').reduce((a,c)=>a+n(c.data.commitmentAmount),0);
  // شارة "قيد عكسي" أعلى أي نموذج مفتوح بفعل زر ↩️ (if-reverse) — نفس البانر لكل الأنواع
  // الثلاثة. reversalOfId موجود دائماً في draft القيد العكسي نفسه (وضعه معالج if-reverse قبل
  // فتح النموذج)؛ لا نعرضه أبداً عند الإنشاء العادي (يبقى null).
  const reversalBanner = ifForm && ifForm.draft.reversalOfId ? `<p class="note" style="margin:0 0 8px; padding:6px 10px; background:var(--surface-3,#fff3cd); border-radius:6px;">↩️ ${T('قيد عكسي لتصحيح السجل المُرحَّل','Reversal entry correcting posted record')} <code>${esc(ifForm.draft.reversalOfId)}</code> — ${T('لا يمكن تعديل السجل الأصلي؛ هذا القيد الجديد هو التصحيح المحاسبي الرسمي.','the original record cannot be edited; this new entry is the official accounting correction.')}</p>` : '';
  const cmtForm = ifForm && ifForm.kind==='commitment' ? `
    <div class="panel" style="margin:10px 0; background:var(--surface-2);">
      ${reversalBanner}
      <div class="grid3">
        ${ifField('المستثمر','Investor','investorId', ifForm.draft.investorId, {select:[[T('اختر مستثمر...','Select investor...'),'']].concat(STORE.investors.map(i=>[i.data.name,i.id]))})}
        ${ifField('نوع المساهمة','Contribution Type','contributionType', ifForm.draft.contributionType, {select:CONTRIBUTION_TYPES})}
        ${ifField(ifForm.draft.contributionType==='in_kind'?'القيمة المتفَق عليها':'مبلغ الالتزام', ifForm.draft.contributionType==='in_kind'?'Agreed Value':'Commitment Amount','commitmentAmount', ifForm.draft.commitmentAmount, {type:'number'})}
        ${ifField('تاريخ الالتزام','Date Committed','dateCommitted', ifForm.draft.dateCommitted, {type:'date'})}
        ${ifForm.draft.contributionType==='in_kind'? ifField('وصف المساهمة العينية (مثال: أرض المشروع)','In-Kind Description (e.g. project land)','inKindDescription', ifForm.draft.inKindDescription) : ''}
        ${ifForm.draft.contributionType==='in_kind'? `<div class="field"><label><span>${T('الأصل/الفرصة المرتبطة بالمساهمة العينية','Asset linked to in-kind contribution')}</span></label><select name="inKindAssetId" data-if-field="inKindAssetId"><option value="">${T('غير مرتبطة بأصل محدد','Not tied to a specific asset')}</option>${(fund.data.assetIds||[]).map(oid=>{ const opp=opportunities.find(o=>o.id===oid); return `<option value="${oid}" ${ifForm.draft.inKindAssetId===oid?'selected':''}>${esc((opp&&opp.data&&opp.data.meta&&opp.data.meta.name)||oid)}</option>`; }).join('')}</select></div>` : ''}
        ${ifForm.draft.reversalOfId? ifField('سبب العكس/التصحيح','Reversal / Correction Reason','notes', ifForm.draft.notes) : ''}
      </div>
      ${ifForm.draft.contributionType==='in_kind' ? `<p class='note' data-inkind-form-note>${T('لا يُسجَّل أي نقل عيني عند الحفظ. بعد الاعتماد الموثّق، تُسجَّل الدفعات من صف الالتزام.','Saving records the commitment. After documented approval, post payments from the commitment row.')}</p>` : ''}
      <div style="display:flex; gap:8px; margin-top:8px;"><button class="btn btn-primary btn-sm" data-action="if-save" data-kind="commitment">💾 ${T('حفظ','Save')}</button><button class="btn btn-ghost btn-sm" data-action="if-cancel-form">${T('إلغاء','Cancel')}</button></div>
    </div>` : '';
  const execInKindForm = ifForm && ifForm.kind==='executeInKind' ? `
    <div class="panel" style="margin:10px 0; background:var(--surface-2);">
      <p class="note" style="margin:0 0 8px;">${T(`تسجيل تنفيذ فعلي لمساهمة عينية بالقيمة المتفَق عليها مسبقاً (${fmtSAR(ifForm.draft.commitmentAmount)}) — القيمة نفسها غير قابلة للتعديل هنا؛ أي تغيير في القيمة المعتمدة يحتاج قيداً عكسياً للالتزام الأصلي بدل تعديل التنفيذ. أدخل تاريخ النقل الفعلي والأصل الذي استُلمت المساهمة من أجله.`,`Recording the actual execution of an in-kind contribution at its previously agreed value (${fmtSAR(ifForm.draft.commitmentAmount)}) — that value cannot be edited here; changing the approved value requires a reversal of the original commitment, not an edit to the execution. Enter the actual transfer date and the asset this contribution was received for.`)}</p>
      <div class="grid3">
        ${ifField('تاريخ النقل الفعلي','Actual Transfer Date','callDate', ifForm.draft.callDate, {type:'date'})}
        <div class="field"><label><span>${T('الأصل المستلَم من أجله','Asset Received For')}</span></label><select name="inKindAssetId" data-if-field="inKindAssetId"><option value="">${T('اختر أصلاً...','Select an asset...')}</option>${opportunities.map(o=>`<option value="${o.id}" ${ifForm.draft.inKindAssetId===o.id?'selected':''}>${esc((o.data&&o.data.meta&&o.data.meta.name)||o.id)}</option>`).join('')}</select></div>
      </div>
      ${opportunities.length===0? `<p class="note" style="margin:6px 0 0; color:var(--danger,#b00);">${T('لا توجد فرص عقارية مسجَّلة في النظام بعد — أضِف الفرصة المستلَمة كمساهمة عينية أولاً (تبويب الفرص) قبل تسجيل التنفيذ. لم يعد يُشترَط ربط الأصل بالصندوق مسبقاً؛ يمكن تنفيذ النقل ثم ربط الأصل بالصندوق لاحقاً.','No opportunities are recorded in the system yet — add the opportunity received as the in-kind contribution first (Opportunities tab) before recording execution. The asset no longer needs to be linked to the fund beforehand; you can execute the transfer and link the asset afterward.')}</p>` : ''}
      <div style="display:flex; gap:8px; margin-top:8px;"><button class="btn btn-primary btn-sm" data-action="if-save" data-kind="executeInKind">💾 ${T('تأكيد التنفيذ','Confirm Execution')}</button><button class="btn btn-ghost btn-sm" data-action="if-cancel-form">${T('إلغاء','Cancel')}</button></div>
    </div>` : '';
  const ccForm = ifForm && ifForm.kind==='capitalCall' ? `
    <div class="panel" style="margin:10px 0; background:var(--surface-2);">
      ${reversalBanner}
      <div class="grid3">
        ${ifField('المستثمر','Investor','investorId', ifForm.draft.investorId, {select:[[T('اختر مستثمر...','Select investor...'),'']].concat(STORE.investors.map(i=>[i.data.name,i.id]))})}
        ${ifField('رقم النداء','Call #','callNumber', ifForm.draft.callNumber, {type:'number'})}
        ${ifField('تاريخ النداء','Call Date','callDate', ifForm.draft.callDate, {type:'date'})}
        ${ifField('المبلغ','Amount','amount', ifForm.draft.amount, {type:'number'})}
        ${ifForm.draft.reversalOfId? ifField('الحالة','Status','status', ifForm.draft.status, {select:CAPITAL_CALL_STATUS}) : ''}
        ${ifForm.draft.reversalOfId? ifField('سبب العكس/التصحيح','Reversal / Correction Reason','notes', ifForm.draft.notes) : ''}
      </div>
      ${!ifForm.draft.reversalOfId? `<p class="note" style="margin:6px 0 0;">${T('يبدأ النداء الجديد دائماً "معلَّق" — استخدم زر ✅ اعتماد ثم ✓ تعليم كمسدَّد لترحيله (بوابة اعتماد إلزامية).','A new call always starts "pending" — use the ✅ Approve button then the ✓ Mark Paid button to post it (mandatory approval gate).')}</p>` : ''}
      <div style="display:flex; gap:8px;"><button class="btn btn-primary btn-sm" data-action="if-save" data-kind="capitalCall">💾 ${T('حفظ','Save')}</button><button class="btn btn-ghost btn-sm" data-action="if-cancel-form">${T('إلغاء','Cancel')}</button></div>
    </div>` : '';
  const dsForm = ifForm && ifForm.kind==='distribution' ? `
    <div class="panel" style="margin:10px 0; background:var(--surface-2);">
      ${reversalBanner}
      <div class="grid3">
        ${ifField('المستثمر','Investor','investorId', ifForm.draft.investorId, {select:[[T('اختر مستثمر...','Select investor...'),'']].concat(STORE.investors.map(i=>[i.data.name,i.id]))})}
        ${ifField('تاريخ التوزيع','Distribution Date','distDate', ifForm.draft.distDate, {type:'date'})}
        ${ifField('المبلغ','Amount','amount', ifForm.draft.amount, {type:'number'})}
        ${ifField('النوع','Type','type', ifForm.draft.type, {select:DISTRIBUTION_TYPES})}
        ${ifForm.draft.reversalOfId? ifField('الحالة','Status','status', ifForm.draft.status, {select:DISTRIBUTION_STATUS}) : ''}
        ${ifForm.draft.reversalOfId? ifField('سبب العكس/التصحيح','Reversal / Correction Reason','notes', ifForm.draft.notes) : ''}
      </div>
      ${!ifForm.draft.reversalOfId? `<p class="note" style="margin:6px 0 0;">${T('تبدأ التوزيعة الجديدة دائماً "مُعلَنة" — استخدم زر ✅ اعتماد ثم ✓ تعليم كمصروف لترحيلها (بوابة اعتماد إلزامية).','A new distribution always starts "declared" — use the ✅ Approve button then the ✓ Mark Paid button to post it (mandatory approval gate).')}</p>` : ''}
      <div style="display:flex; gap:8px;"><button class="btn btn-primary btn-sm" data-action="if-save" data-kind="distribution">💾 ${T('حفظ','Save')}</button><button class="btn btn-ghost btn-sm" data-action="if-cancel-form">${T('إلغاء','Cancel')}</button></div>
    </div>` : '';
  return `
  <button class="btn btn-sm btn-ghost" style="margin-bottom:10px;" data-action="if-close-fund">← ${T('كل الصناديق','All Funds')}</button>
  <div class="panel">
    <div class="panel-head"><h2>🏛️ ${esc(fund.data.name)} <span class="tag">${FUND_STATUS_LABEL[fund.data.status]||fund.data.status}</span></h2></div>
    <div class="kv">
      <div class="k">${T('النوع','Type')}</div><div class="v">${esc(fund.data.fundType)}</div>
      <div class="k">${T('سنة التأسيس','Vintage')}</div><div class="v">${esc(fund.data.vintageYear)}</div>
      <div class="k">${T('الحجم المستهدف','Target Size')}</div><div class="v">${fmtSAR(fund.data.targetSize)}</div>
      <div class="k">${T('إجمالي الالتزامات','Total Committed')}</div><div class="v">${fmtSAR(s.committed)}</div>
      <div class="k">💵 ${T('منها: نقدي','Of which: Cash')}</div><div class="v">${fmtSAR(cashCommitted)}</div>
      <div class="k">🏗️ ${T('منها: عيني','Of which: In-Kind')}</div><div class="v">${fmtSAR(inKindCommitted)}</div>
      <div class="k">${T('إجمالي المسحوب (Called)','Total Called')}</div><div class="v">${fmtSAR(s.called)}</div>
      <div class="k">${T('نسبة المسحوب','Called %')}</div><div class="v">${s.calledPct!=null?fmtPct(s.calledPct):'—'}</div>
      <div class="k">${T('رأس المال المسدَّد','Paid-in Capital')}</div><div class="v">${fmtSAR(s.paidIn)}</div>
      <div class="k">${T('التوزيعات المصروفة','Distributions Paid')}</div><div class="v">${fmtSAR(s.distPaid)}</div>
      <div class="k">${T('الموزَّع إلى المدفوع (DPI)','DPI')}</div><div class="v">${s.dpi!=null? s.dpi.toFixed(2)+'×':'—'}</div>
      <div class="k">${T('القيمة الإجمالية المُقدَّرة للأصول المرتبطة','Estimated Total Value — Linked Assets')}</div><div class="v">${fmtSAR(s.totalValue)}</div>
    </div>

    <p class="step-sub" style="margin-top:20px;">${T('الأصول المرتبطة (من الفرص المسجّلة)','Linked Assets (from recorded opportunities)')}</p>
    <div style="display:flex; flex-wrap:wrap; gap:8px;">
      ${opportunities.map(o=>{
        const linked = (fund.data.assetIds||[]).includes(o.id);
        if(!canOperateLedger){
          const status = linked ? T('مرتبط','Linked') : T('غير مرتبط','Not linked');
          return `<span class="tag">${esc(o.data.meta.name||o.id)} · ${status}</span>`;
        }
        return `<button class="btn btn-sm ${linked?'btn-primary':'btn-ghost'}" data-action="if-toggle-asset" data-fund="${fundId}" data-opp="${o.id}">${linked?'✓ ':''}${esc(o.data.meta.name||o.id)}</button>`;
      }).join('') || `<span class="note">${T('لا توجد فرص مسجّلة بعد لربطها','No recorded opportunities to link yet')}</span>`}
    </div>

    <p class="step-sub" style="margin-top:20px;">${T('التزامات المستثمرين (Commitments)','Investor Commitments')}</p>
    ${cmtForm}
    ${execInKindForm}
    ${!cmtForm && !execInKindForm? `<button class="btn btn-sm" data-action="if-open-form" data-kind="commitment" data-fund="${fundId}">＋ ${T('التزام جديد','New Commitment')}</button>`:''}
    <div class="tablewrap" style="margin-top:8px;"><table class="db">
      <thead><tr><th>${T('المستثمر','Investor')}</th><th>${T('النوع','Type')}</th><th>${T('المبلغ / القيمة','Amount / Value')}</th><th>${T('التاريخ','Date')}</th><th></th></tr></thead>
      <tbody>
        ${cmts.length===0? `<tr><td colspan="5" style="text-align:center; color:var(--ink-faint); padding:16px;">${T('لا توجد التزامات بعد','No commitments yet')}</td></tr>` : cmts.map(c=>{
          // Phase 2R-4D4-B: نقل عيني منفَّذ = يوجد نداء رأس مال (paid) مرتبط بهذا الالتزام
          // (linkedCommitmentId) — لم يعد يُنشأ تلقائياً عند الحفظ، بل عبر زر "تنفيذ النقل" أدناه.
          const exec = calls.find(cc=>cc.data.linkedCommitmentId===c.id);
          return `
          <tr><td>${esc(investorName(c.data.investorId))}${c.data.reversalOfId? ` <span class="note" style="font-size:11px;" title="${T('قيد عكسي','reversal entry')}">↩️</span>`:''}</td>
          <td>${c.data.contributionType==='in_kind'? `<span class="badge" title="${esc(c.data.inKindDescription||'')}">🏗️ ${T('عيني','In-Kind')}</span>${c.data.inKindDescription? ` <span class="note" style="font-size:11px;">— ${esc(c.data.inKindDescription)}</span>`:''}${c.data.inKindAssetId? ` <span class="note" style="font-size:11px;">(${esc((opportunities.find(o=>o.id===c.data.inKindAssetId)?.data?.meta?.name)||c.data.inKindAssetId)})</span>`:''}` : `<span class="badge">💵 ${T('نقدي','Cash')}</span>`}</td>
          <td class="num mono">${fmtSAR(c.data.commitmentAmount)}</td><td class="mono">${esc(c.data.dateCommitted)}</td>
          <td style="display:flex; gap:4px; align-items:center; flex-wrap:wrap;">
            ${c.data.contributionType==='in_kind' && !c.data.reversalOfId ? (DB ? inKindCellHtml(c) : exec
              ? `<span class="badge" title="${T('تاريخ التنفيذ','Execution date')}: ${esc(exec.data.callDate)}">✅ ${T('مُنفَّذ','Executed')} <span class="note" style="font-size:11px;">${esc(exec.data.callDate)}</span></span>`
              : `<button class="btn btn-sm" data-action="if-open-execute-inkind" data-id="${c.id}" title="${T('تسجيل تنفيذ نقل الملكية العينية فعلياً (تاريخ ووثيقة النقل)','Record the actual in-kind transfer execution (date and asset)')}">🏗️ ${T('تنفيذ النقل','Execute Transfer')}</button>`
            ) : ''}
            ${canOperateLedger ? `<button class="btn btn-sm btn-ghost" data-action="if-reverse" data-kind="commitment" data-id="${c.id}" title="${T('التزام مُرحَّل — لا يمكن حذفه؛ أنشئ قيد عكسي بدل ذلك','Posted commitment — cannot be deleted; create a reversal entry instead')}">↩️</button>` : ''}
          </td></tr>
        `;}).join('')}
      </tbody>
    </table></div>

    <p class="step-sub" style="margin-top:20px;">${T('نداءات رأس المال (Capital Calls)','Capital Calls')}</p>
    ${ccForm}
    ${!ccForm? `<button class="btn btn-sm" data-action="if-open-form" data-kind="capitalCall" data-fund="${fundId}">＋ ${T('نداء رأسمال جديد','New Capital Call')}</button>`:''}
    <div class="tablewrap" style="margin-top:8px;"><table class="db">
      <thead><tr><th>${T('المستثمر','Investor')}</th><th>#</th><th>${T('التاريخ','Date')}</th><th>${T('المبلغ','Amount')}</th><th>${T('الحالة','Status')}</th><th></th></tr></thead>
      <tbody>
        ${calls.length===0? `<tr><td colspan="6" style="text-align:center; color:var(--ink-faint); padding:16px;">${T('لا توجد نداءات بعد','No capital calls yet')}</td></tr>` : calls.map(c=>`
          <tr><td>${esc(investorName(c.data.investorId))}${c.data.linkedCommitmentId? ` <span class="note" style="font-size:11px;">(🏗️ ${T('دفعة عينية','In-kind payment')})</span>`:''}${c.data.reversalOfId? ` <span class="note" style="font-size:11px;" title="${T('قيد عكسي','reversal entry')}">↩️</span>`:''}</td><td class="mono">${c.data.callNumber}</td><td class="mono">${esc(c.data.callDate)}</td><td class="num mono">${fmtSAR(c.data.amount)}</td>
          <td><span class="tag">${c.data.reversalOfId ? T('قيد عكسي','Reversal entry') : reversedCallIds.has(c.id) ? T('معكوس','Reversed') : CAPITAL_CALL_STATUS_LABEL[c.data.status]||c.data.status}</span></td>
          <td style="display:flex; gap:4px;">
            ${canOperateLedger && (!c.data.linkedCommitmentId && c.data.status==='pending')? `<button class="btn btn-sm btn-ghost" data-action="if-approve" data-kind="capitalCall" data-id="${c.id}" title="${T('اعتماد (بوابة إلزامية قبل الترحيل)','Approve (mandatory gate before posting)')}">✅</button>`:''}
            ${canOperateLedger && (!c.data.linkedCommitmentId && c.data.status==='pending')? `<button class="btn btn-sm btn-ghost" data-action="if-delete" data-kind="capitalCall" data-id="${c.id}">🗑️</button>`:''}
            ${canOperateLedger && (!c.data.linkedCommitmentId && c.data.status==='approved')? `<button class="btn btn-sm btn-ghost" data-action="if-mark-paid" data-kind="capitalCall" data-id="${c.id}" title="${T('تعليم كمسدَّد (ترحيل نهائي)','Mark paid (final posting)')}">✓</button>`:''}
            ${canOperateLedger && (!c.data.linkedCommitmentId && c.data.status==='approved')? `<button class="btn btn-sm btn-ghost" data-action="if-waive" data-kind="capitalCall" data-id="${c.id}" title="${T('تعليم كمعفى/مُلغى (ترحيل نهائي)','Mark waived (final posting)')}">⛔</button>`:''}
            ${c.data.reversalOfId || reversedCallIds.has(c.id) ? '' : c.data.linkedCommitmentId? `<span class="note" style="font-size:11px;" title="${T('نداء مرتبط بمساهمة عينية','Call linked to an in-kind commitment')}">🔒</span>` : ((canOperateLedger && (c.data.status==='paid'||c.data.status==='waived'))? `<button class="btn btn-sm btn-ghost" data-action="if-reverse" data-kind="capitalCall" data-id="${c.id}" title="${T('نداء مُرحَّل — لا يمكن حذفه؛ أنشئ قيد عكسي بدل ذلك','Posted capital call — cannot be deleted; create a reversal entry instead')}">↩️</button>` : '')}
          </td></tr>
        `).join('')}
      </tbody>
    </table></div>

    <p class="step-sub" style="margin-top:20px;">${T('التوزيعات (Distributions)','Distributions')}</p>
    ${dsForm}
    ${!dsForm? `<button class="btn btn-sm" data-action="if-open-form" data-kind="distribution" data-fund="${fundId}">＋ ${T('توزيعة جديدة','New Distribution')}</button>`:''}
    <div class="tablewrap" style="margin-top:8px;"><table class="db">
      <thead><tr><th>${T('المستثمر','Investor')}</th><th>${T('التاريخ','Date')}</th><th>${T('المبلغ','Amount')}</th><th>${T('النوع','Type')}</th><th>${T('الحالة','Status')}</th><th></th></tr></thead>
      <tbody>
        ${dists.length===0? `<tr><td colspan="6" style="text-align:center; color:var(--ink-faint); padding:16px;">${T('لا توجد توزيعات بعد','No distributions yet')}</td></tr>` : dists.map(d=>`
          <tr><td>${esc(investorName(d.data.investorId))}${d.data.reversalOfId? ` <span class="note" style="font-size:11px;" title="${T('قيد عكسي','reversal entry')}">↩️</span>`:''}</td><td class="mono">${esc(d.data.distDate)}</td><td class="num mono">${fmtSAR(d.data.amount)}</td><td>${esc(d.data.type)}</td>
          <td><span class="tag">${DISTRIBUTION_STATUS_LABEL[d.data.status]||d.data.status}</span></td>
          <td style="display:flex; gap:4px;">
            ${canOperateLedger && d.data.status==='declared'? `<button class="btn btn-sm btn-ghost" data-action="if-approve" data-kind="distribution" data-id="${d.id}" title="${T('اعتماد (بوابة إلزامية قبل الترحيل)','Approve (mandatory gate before posting)')}">✅</button>`:''}
            ${canOperateLedger && d.data.status==='declared'? `<button class="btn btn-sm btn-ghost" data-action="if-delete" data-kind="distribution" data-id="${d.id}">🗑️</button>`:''}
            ${canOperateLedger && d.data.status==='approved'? `<button class="btn btn-sm btn-ghost" data-action="if-mark-paid" data-kind="distribution" data-id="${d.id}" title="${T('تعليم كمصروف (ترحيل نهائي)','Mark paid (final posting)')}">✓</button>`:''}
            ${canOperateLedger && d.data.status==='paid'? `<button class="btn btn-sm btn-ghost" data-action="if-reverse" data-kind="distribution" data-id="${d.id}" title="${T('توزيعة مُرحَّلة — لا يمكن حذفها؛ أنشئ قيد عكسي بدل ذلك','Posted distribution — cannot be deleted; create a reversal entry instead')}">↩️</button>` : ''}
          </td></tr>
        `).join('')}
      </tbody>
    </table></div>
  </div>
  ${renderFundDetailSections(fundId)}`;
}

function renderInvestorFundsView(){
  return `<div>
    ${renderIfTabs()}
    ${fundsSubTab==='ledger'? renderIfLedgerTab() : fundsSubTab==='investors'? renderIfInvestorsTab() : renderIfFundsTab()}
  </div>`;
}

/* دالة تنقّل صغيرة مُصدَّرة (Exported) لتفتح شاشة تفاصيل فرصة معيّنة من أي ملف خارجي — بدل الحاجة
   لمنح الملفات الخارجية صلاحية إعادة تعيين openDetailId مباشرة (غير ممكن عبر استيراد ES module). */
function openOpportunityDetail(id){
  if(hasUnsavedEdits && openDetailId && openDetailId!==id && !confirmDiscardUnsavedEdits()) return;
  openDetailId = id; fundsViewOpen = false; render();
}

/* مُسنِد حالة عام (Generic State Setter) — مُصدَّر لأجل الوحدات الخارجية وسكربتات الاختبار.
   ES modules لا تسمح بإعادة تعيين متغيّر مُصدَّر (let) مباشرة من ملف آخر (الاستيراد للقراءة فقط) —
   لذلك أي كود خارجي يحتاج تغيير حالة داخلية في core.js (مثل فتح المعالج wizard أو تغيير الفرز) يجب
   أن يمر عبر هذه الدالة بدل محاولة `wizard = ...` مباشرة (لن تُحدِث أي أثر فعلي لو حاولتها من خارج
   core.js — window.wizard نسخة منفصلة وليست ربطاً حياً). لا تستدعي render() تلقائياً؛ الخيار caller
   يتحكم بذلك عبر { render:true } أو باستدعاء render() بنفسه بعدها. */
function setCoreState(patch){
  // نفس تحذير فقدان التعديلات غير المحفوظة أعلاه، لكن عام لكل الوحدات الخارجية
  // (src/features/*.js) اللي تتنقّل بعيداً عن تفاصيل الفرصة المفتوحة عبر هذه
  // الدالة (بتصفير أو تغيير openDetailId، أو بفتح عرض رئيسي mainView يُخفي قسم
  // التفاصيل بالكامل) بدل النقر المباشر على 'open-detail'/'close-detail'.
  const leavesUnsavedDetail = hasUnsavedEdits && openDetailId && (
    ('openDetailId' in patch && patch.openDetailId!==openDetailId) ||
    ('mainView' in patch && patch.mainView!=null && patch.mainView!==mainView)
  );
  if(leavesUnsavedDetail && !confirmDiscardUnsavedEdits()) return;
  if('wizard' in patch) wizard = patch.wizard;
  if('openDetailId' in patch) openDetailId = patch.openDetailId;
  if('confirmDeleteId' in patch) confirmDeleteId = patch.confirmDeleteId;
  if('compareIds' in patch) compareIds = patch.compareIds;
  if('compareOpen' in patch) compareOpen = patch.compareOpen;
  if('sortKey' in patch) sortKey = patch.sortKey;
  if('dashFilterCity' in patch) dashFilterCity = patch.dashFilterCity;
  if('dashFilterType' in patch) dashFilterType = patch.dashFilterType;
  if('fundsViewOpen' in patch) fundsViewOpen = patch.fundsViewOpen;
  if('fundsSubTab' in patch) fundsSubTab = patch.fundsSubTab;
  if('openFundId' in patch) openFundId = patch.openFundId;
  if('ifForm' in patch) ifForm = patch.ifForm;
  if('ifConfirmDelete' in patch) ifConfirmDelete = patch.ifConfirmDelete;
  if('mainView' in patch) mainView = patch.mainView;
  if(patch.render) render();
}

/* ---------------- main render ---------------- */
/* ---------------- حفظ قيم حقول النماذج غير المحفوظة عبر إعادة العرض ----------------
   المشكلة: render() يستبدل innerHTML الخاص بـ#app بالكامل في كل مرة يُستدعى فيها —
   بما في ذلك عند كل onSnapshot لحظي (تعديل حفظه زميل، نبضة حضور كل ٢٥ث، إلخ).
   لو كان المستخدم قد بدأ تعبئة نموذج قابل للتحرير (العناية الواجبة/سجل المخاطر/
   الأدلة/نقاط الاستثمار) ولم يضغط زر الحفظ بعد، فإعادة البناء الكاملة تفقد هذه
   القيم فوراً لأنها موجودة فقط في الـDOM (inputs) وليست في أي كائن حالة JS.
   الحل: نلتقط قيم كل الحقول ضمن صفوف تحمل data-*-item (مفتاح ثابت لكل بند — انظر
   تعليق التصميم في due-diligence.js) قبل استبدال innerHTML، ثم نعيدها بعد إعادة
   البناء إن وُجد نفس الصف/الحقل — بدل تعطيل المزامنة اللحظية بالكامل. */
const UNSAVED_ROW_SELECTOR = 'tr[data-dd-item], tr[data-risk-item], tr[data-ev-item], tr[data-score-item]';
function captureUnsavedFieldValues(){
  const out = {};
  document.querySelectorAll('#app '+UNSAVED_ROW_SELECTOR).forEach(row=>{
    const rowKeyAttr = Object.keys(row.dataset).find(k=>k.endsWith('Item'));
    if(!rowKeyAttr) return;
    const rowKey = rowKeyAttr+':'+row.dataset[rowKeyAttr];
    row.querySelectorAll('[name]').forEach(inp=>{ out[rowKey+'|'+inp.name] = inp.value; });
  });
  return out;
}

/* ---------------- شارة "تعديلات غير محفوظة" ----------------
   طبقة حماية إضافية فوق الحفظ التلقائي للقيم أعلاه: نتتبّع أي تغيير داخل نفس
   الصفوف القابلة للتحرير (عبر مستمعي input/change أسفل الملف) ونعرض شارة ثابتة
   *خارج* #app (فلا تتأثر بإعادة بناء innerHTML) لتنبيه المستخدم أنه لازم يضغط
   زر الحفظ في القسم المعني. كذلك نمنع (بتأكيد) إغلاق تفاصيل الفرصة أو التنقّل
   عنها أو تسجيل الخروج طالما فيه تعديلات لسه ما اتحفظتش، ونحذّر عند إغلاق/تحديث
   التبويب نفسه (beforeunload). تُصفَّر الشارة تلقائياً بعد أي حفظ ناجح عبر
   core.clearUnsavedEdits() (تستدعيها معالجات dd-save/risk-save/ev-save/score-save). */
let hasUnsavedEdits = false;
let unsavedEditsBadgeEl = null;
let unsavedEditsBadgeHideTimer = null;
/* شارة "تعديلات غير محفوظة" — نقطة حمراء نابضة + نص تحذيري طالما فيه تعديل معلّق،
   تتحوّل تلقائياً إلى نقطة خضراء + "تم الحفظ ✓" لحظة نجاح الحفظ (core.clearUnsavedEdits)،
   ثم تختفي بعد لحظة قصيرة بدل الاختفاء الفجائي — إشارة بصرية واضحة لحظة اكتمال الحفظ
   بدل مجرد زوال التحذير بصمت. */
function ensureUnsavedEditsBadge(){
  if(unsavedEditsBadgeEl) return unsavedEditsBadgeEl;
  const el = document.createElement('div');
  el.id = 'unsaved-edits-badge';
  el.innerHTML = '<span class="dot"></span><span class="txt"></span>';
  document.body.appendChild(el);
  unsavedEditsBadgeEl = el;
  return el;
}
function markUnsavedEdits(){
  clearTimeout(unsavedEditsBadgeHideTimer);
  hasUnsavedEdits = true;
  const el = ensureUnsavedEditsBadge();
  el.classList.remove('is-saved');
  el.classList.add('is-visible','is-warn');
  el.querySelector('.txt').textContent = T('لديك تعديلات غير محفوظة — اضغط زر "حفظ" في القسم المفتوح قبل المغادرة.','You have unsaved changes — click the "Save" button in the open section before leaving.');
}
function clearUnsavedEdits(){
  if(!hasUnsavedEdits) return;
  hasUnsavedEdits = false;
  const el = ensureUnsavedEditsBadge();
  el.classList.remove('is-warn');
  el.classList.add('is-visible','is-saved');
  el.querySelector('.txt').textContent = T('تم الحفظ بنجاح ✓','Saved successfully ✓');
  clearTimeout(unsavedEditsBadgeHideTimer);
  unsavedEditsBadgeHideTimer = setTimeout(()=>{ el.classList.remove('is-visible','is-saved'); }, 2200);
}
/* هل يُسمح بمغادرة/إغلاق تفاصيل الفرصة الحالية الآن؟ تسأل المستخدم تأكيداً لو
   فيه تعديلات معلّقة، وتُصفِّر الشارة لو وافق على المتابعة وفقدانها. */
function confirmDiscardUnsavedEdits(){
  if(!hasUnsavedEdits) return true;
  const ok = confirm(T(
    'لديك تعديلات غير محفوظة في هذه الفرصة (لم تضغط زر الحفظ بعد). هل تريد المتابعة وفقدانها؟',
    "You have unsaved edits on this opportunity (you haven't clicked Save yet). Continue and discard them?"
  ));
  if(ok) clearUnsavedEdits();
  return ok;
}
function restoreUnsavedFieldValues(values){
  if(!values) return;
  document.querySelectorAll('#app '+UNSAVED_ROW_SELECTOR).forEach(row=>{
    const rowKeyAttr = Object.keys(row.dataset).find(k=>k.endsWith('Item'));
    if(!rowKeyAttr) return;
    const rowKey = rowKeyAttr+':'+row.dataset[rowKeyAttr];
    row.querySelectorAll('[name]').forEach(inp=>{
      const v = values[rowKey+'|'+inp.name];
      if(v!==undefined && v!==inp.value) inp.value = v;
    });
  });
}

function render(){
  if(renderGateHolds()){ _renderDeferred = true; if(!_renderGateTimer) _renderGateTimer = setTimeout(_renderGateRetry, _RENDER_GATE_RETRY_MS); return; }
  _renderDeferred = false; if(_renderGateTimer){ clearTimeout(_renderGateTimer); _renderGateTimer = null; }
  try{ return renderInner(); } finally { _renderShownSig = _renderSig(); runRenderEndHooks(); }
}
function renderInner(){
  const app = document.getElementById('app');
  if(DB && !authReady){ app.innerHTML = renderAuthLoading(); return; }
  if(DB && authReady && !currentUser){ app.innerHTML = renderLogin(); return; }
  if(DB && authReady && currentUser && accessDenied){ app.innerHTML = renderAccessDenied(); return; }
  const preservedFieldValues = captureUnsavedFieldValues();
  const amAdmin = isAdmin(currentUser);
  let html = `
    <div class="topbar">
      <div class="brand brand-home" data-action="go-home" title="${T('الرئيسية — العودة لقائمة الفرص العقارية','Home — back to the opportunities list')}">
        <div class="mark"><img src="${OPAL_LOGO_MARK}" alt="Opal"></div>
        <div>
          <h1>${T('مستكشف الفرص العقارية','Real Estate Opportunity Explorer')}</h1>
          <div class="sub">${T('Real Estate Opportunity Explorer — SAR','مستكشف الفرص العقارية — ر.س')}</div>
        </div>
      </div>
      <div class="badge-row">
        <button class="btn btn-sm btn-home" data-action="go-home" title="${T('العودة للصفحة الرئيسية (قائمة الفرص العقارية)','Back to the home page (opportunities list)')}">🏠 ${T('الرئيسية','Home')}</button>
        ${DEMO_MODE? `<span class="tag" style="background:var(--gold); color:#fff; font-weight:700;">🧪 ${T('وضع تجريبي — بياناتك هنا محلية على متصفحك فقط ولن تصل لقاعدتنا الحقيقية','Demo mode — your data here stays local to this browser and never reaches our real database')}</span>`
          : (!DB? `<span class="tag" style="background:var(--warn-soft); color:var(--warn);">⚠️ ${T('وضع محلي (بدون قاعدة سحابية)','Local mode (no cloud database)')}</span>`:'')}
        ${onlineUsers.length? `<span class="tag" style="background:var(--good-soft); color:var(--good);" title="${esc(onlineUsers.map(u=>u.email).join('، '))}">🟢 ${T('متصل الآن','Online now')}: ${onlineUsers.length}</span>` : ''}
        ${DB? renderActivityBell() : ''}
        <button class="btn btn-sm" data-action="open-funds-view">💰 ${T('المستثمرون والصناديق','Investors & Funds')}</button>
        ${renderTopbarExtensions()}
        ${amAdmin? `<button class="btn btn-sm" data-action="open-team-panel">👥 ${T('إدارة الفريق','Manage Team')}</button>` : ''}
        ${amAdmin? `<button class="btn btn-sm" data-action="open-branding-panel">🏢 ${T('العلامة التجارية','Branding')}</button>` : ''}
        ${langToggleBtn()}
        ${currentUser? `<span class="tag" style="background:var(--surface-3); color:var(--ink-soft);" title="${esc(currentUser.email||'')}">👤 ${esc(currentUser.email||T('مستخدم','User'))}</span>
          <button class="btn btn-sm btn-ghost" data-action="sign-out">${T('تسجيل الخروج','Sign Out')}</button>` : ''}
      </div>
    </div>
    ${(()=>{ const mv = renderActiveMainView(); if(mv!=null) return mv; return fundsViewOpen? renderInvestorFundsView() : `
      ${renderKPIs()}
      ${renderTable()}
      ${compareOpen? renderCompare(): ''}
      ${openDetailId? renderDetail(openDetailId): ''}
    `; })()}
    ${renderBodyExtensions()}
    ${renderOpalFooter()}
  `;
  app.innerHTML = html;
  const overlay = document.createElement('div');
  overlay.innerHTML = renderWizardModal() + renderConfirmDelete() + (teamPanelOpen? renderTeamPanel(): '') + (brandingPanelOpen? renderBrandingPanel(): '');
  while(overlay.firstChild) app.appendChild(overlay.firstChild);
  restoreUnsavedFieldValues(preservedFieldValues);
  initCharts();
}

/* ---------------- event delegation ---------------- */
document.addEventListener('click', async (e)=>{
  const el = e.target.closest('[data-action]');
  // إغلاق قائمة "نشاط حديث" لو ضُغط خارجها (سواء الضغطة على عنصر له data-action أو لا) —
  // نحسب el قبل هذا الاستدعاء حتى لا تفقد المرجع بعد إعادة الرسم.
  if(recentActivityOpen && !e.target.closest('.activity-bell-wrap')){ recentActivityOpen = false; render(); }
  if(!el) return;
  const action = el.dataset.action;

  // تحذير قبل إغلاق/مغادرة تفاصيل الفرصة (أو تسجيل الخروج) لو فيه تعديلات لسه
  // ما اتحفظتش في قسم قابل للتحرير — بدل فقدانها بصمت عند إعادة الرسم التالية.
  // ملاحظة: التنقّل عبر 'open-detail' (نفس الفرصة أو فرصة أخرى) وعبر setCoreState
  // (مستخدَمة في أغلب ملفات src/features/*.js) محميان من داخل openOpportunityDetail()
  // و setCoreState() نفسيهما أدناه — فلا داعي لتكرار التحقق هنا لهما.
  if(hasUnsavedEdits && openDetailId){
    const leavingDetailActions = ['close-detail','edit-opp','open-activity-item','confirm-delete','sign-out','go-home'];
    if(leavingDetailActions.includes(action)){
      if(!confirmDiscardUnsavedEdits()) return;
    }
  }

  // زر/شعار "الرئيسية" — يعيد كل حالة العرض إلى الشاشة الافتراضية (قائمة الفرص العقارية)
  // بصرف النظر عن أي عرض رئيسي بديل مفتوح حالياً (المستثمرون والصناديق، أي شاشة مسجَّلة عبر
  // registerMainView مثل مكتبة كفاءة المساحات، إلخ) أو أي لوحة/تفصيلة/مقارنة مفتوحة.
  if(action==='go-home'){
    mainView = null; fundsViewOpen = false; openFundId = null; ifForm = null;
    openDetailId = null; compareOpen = false; teamPanelOpen = false; brandingPanelOpen = false;
    recentActivityOpen = false;
    render();
    return;
  }

  if(action==='toggle-lang'){ toggleLang(); return; }

  if(action==='toggle-password'){
    // تلاعب مباشر بالـ DOM (بدون render()) حتى لا تُمسح كلمة المرور اللي كتبتها المستخدمة في الحقل غير المتحكَّم فيه.
    const passEl = document.getElementById('auth-password');
    if(passEl){
      passEl.type = passEl.type === 'password' ? 'text' : 'password';
      el.textContent = passEl.type === 'password' ? '👁️' : '🙈';
    }
    return;
  }

  if(action==='auth-submit'){
    const emailEl = document.getElementById('auth-email');
    const passEl = document.getElementById('auth-password');
    const email = (emailEl && emailEl.value || '').trim();
    const password = passEl && passEl.value || '';
    if(!email || !password){ authError = T('الرجاء إدخال البريد الإلكتروني وكلمة المرور.','Please enter your email and password.'); render(); return; }
    authError = ''; authBusy = true; render();
    try{ await firebase.auth().signInWithEmailAndPassword(email, password); }
    catch(err){ handleSignInError(err); }
    authBusy = false; render();
    return;
  }
  if(action==='auth-google'){
    authError = ''; authBusy = true; render();
    try{
      const provider = new firebase.auth.GoogleAuthProvider();
      await firebase.auth().signInWithPopup(provider);
    }catch(err){ handleSignInError(err); }
    authBusy = false; render();
    return;
  }
  if(action==='auth-mfa-cancel' || action==='auth-mfa-send' || action==='auth-mfa-verify'){
    if(authBusy || !smsChallenge) return;
    if(action==='auth-mfa-cancel'){ smsChallenge = null; authError = ''; render(); return; }
    const challenge = smsChallenge;
    const sending = action === 'auth-mfa-send';
    const code = document.getElementById('auth-mfa-code')?.value.trim();
    if(sending ? challenge.verificationId : (!challenge.verificationId || !code)) return;
    authError = ''; authBusy = true; render();
    let captchaHost, verifier;
    try{
      if(sending){
        captchaHost = document.createElement('div');
        document.body.appendChild(captchaHost);
        verifier = new firebase.auth.RecaptchaVerifier(captchaHost, { size: 'invisible' });
        const provider = new firebase.auth.PhoneAuthProvider();
        challenge.verificationId = await provider.verifyPhoneNumber({ multiFactorHint: challenge.hint, session: challenge.resolver.session }, verifier);
      }else{
        const credential = firebase.auth.PhoneAuthProvider.credential(challenge.verificationId, code);
        await challenge.resolver.resolveSignIn(firebase.auth.PhoneMultiFactorGenerator.assertion(credential));
        smsChallenge = null;
      }
    }catch(err){ authError = authErrorMessage(err); }
    finally{
      try{ verifier?.clear(); } finally { captchaHost?.remove(); authBusy = false; render(); }
    }
    return;
  }
  if(action==='sign-out'){
    try{ await firebase.auth().signOut(); }catch(err){ console.error(err); }
    teamPanelOpen = false;
    brandingPanelOpen = false;
    return;
  }
  if(action==='open-team-panel'){ teamPanelOpen = true; teamPanelError=''; render(); return; }
  if(action==='close-team-panel'){ teamPanelOpen = false; render(); return; }
  if(action==='team-add'){
    const emEl = document.getElementById('team-new-email');
    const durEl = document.getElementById('team-new-duration');
    const email = (emEl && emEl.value || '').trim().toLowerCase();
    const durationKey = durEl ? durEl.value : '7';
    if(!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ teamPanelError='بريد إلكتروني غير صالح.'; render(); return; }
    teamPanelBusy = true; teamPanelError=''; render();
    try{
      const expiresAt = durationKey==='permanent' ? null : new Date(Date.now() + parseInt(durationKey,10)*86400000);
      await DB.collection('team_members').doc(email).set({
        email, expiresAt, addedBy: currentUser.email, addedAt: firebase.firestore.FieldValue.serverTimestamp(),
      });
      if(emEl) emEl.value = '';
    }catch(err){ teamPanelError = 'تعذّرت الإضافة: '+(err&&err.message||err); }
    teamPanelBusy = false; render();
    return;
  }
  if(action==='team-remove'){
    const email = el.dataset.email;
    teamPanelBusy = true; render();
    try{ await DB.collection('team_members').doc(email).delete(); }
    catch(err){ teamPanelError = 'تعذّرت الإزالة: '+(err&&err.message||err); }
    teamPanelBusy = false; render();
    return;
  }
  if(action==='toggle-activity-panel'){
    recentActivityOpen = !recentActivityOpen;
    render();
    return;
  }
  if(action==='activity-mark-all-read'){ markAllActivitySeen(); render(); return; }
  if(action==='open-activity-item'){
    markActivitySeen(el.dataset.id);
    recentActivityOpen = false;
    openDetailId = el.dataset.opp;
    render();
    return;
  }
  if(action==='request-notif-permission'){
    if(typeof Notification==='undefined'){ render(); return; }
    try{ notifPermission = await Notification.requestPermission(); }catch(e){ console.error(e); }
    render();
    return;
  }
  if(action==='open-branding-panel'){ brandingPanelOpen = true; brandingError=''; brandingLogoDraft=null; brandingNameDraft=null; render(); return; }
  if(action==='close-branding-panel'){ brandingPanelOpen = false; brandingLogoDraft=null; brandingNameDraft=null; render(); return; }
  if(action==='branding-save'){
    const nameEl = document.getElementById('branding-company-name');
    const companyName = (nameEl && nameEl.value || '').trim();
    const patch = { companyName };
    if(brandingLogoDraft!==null) patch.logoDataUrl = brandingLogoDraft;
    brandingBusy = true; brandingError=''; render();
    try{ await saveBranding(patch); brandingLogoDraft = null; brandingNameDraft = null; }
    catch(err){ brandingError = 'تعذّر الحفظ: '+(err&&err.message||err); }
    brandingBusy = false; render();
    return;
  }
  if(action==='branding-remove-logo'){
    brandingBusy = true; brandingError=''; render();
    try{ await saveBranding({ logoDataUrl: '' }); brandingLogoDraft = null; }
    catch(err){ brandingError = 'تعذّرت الإزالة: '+(err&&err.message||err); }
    brandingBusy = false; render();
    return;
  }
  if(action==='filter-clear'){
    dashFilterCity = 'all'; dashFilterType = 'all';
    render();
    return;
  }

  if(action==='overlay-noop' || action==='close-wizard'){
    if(action==='close-wizard' || e.target.classList.contains('overlay')){
      wizard = null; render();
    }
    return;
  }
  if(action==='cancel-delete'){ if(e.target===el || el.classList.contains('overlay')||el.dataset.action==='cancel-delete'){ confirmDeleteId=null; render(); } return; }

  if(action==='open-wizard'){ wizard = { step:0, draft: blankOpportunity(), editId:null }; render(); return; }
  if(action==='edit-opp'){
    const rec = opportunities.find(o=>o.id===el.dataset.id);
    if(rec && canEditOpp(rec)){ wizard = { step:0, draft: editableOpportunity(rec.data), editId: rec.id }; openDetailId=null; render(); }
    return;
  }
  if(action==='fix-field'){
    const rec = opportunities.find(o=>o.id===el.dataset.id);
    if(!rec || !canEditOpp(rec)) return;
    const dd = editableOpportunity(rec.data);
    const hit = wizardStepForPath(el.dataset.path, dd);
    if(!hit) return;
    wizard = { step:hit.step, draft: dd, editId: rec.id }; openDetailId=null; render();
    setTimeout(()=>{ try{
      const inp = document.querySelector('[name="'+hit.path.replace(/"/g,'')+'"]');
      if(inp){ inp.scrollIntoView({ block:'center' }); inp.focus(); if(typeof inp.select==='function') inp.select(); inp.style.outline='3px solid var(--bad)'; }
    }catch(e){} }, 50);
    return;
  }
  if(action==='apply-optimizer'){
    // تطبيق فوري بضغطة واحدة لأفضل تركيبة وجدتها التوصيات الاستثمارية — بدون المرور بالمعالج كامل.
    const rec = opportunities.find(o=>o.id===el.dataset.id);
    if(!rec || !canEditOpp(rec)) return;
    const normalized = withDefaults(rec.data);
    if(!optimizerHasSourceInputs(rec.data,normalized)) return;
    const {best:b} = runOptimizer(normalized);
    if(!b) return;
    // Apply only the recommended changes to the stored source, never the pricing defaults.
    const d = JSON.parse(JSON.stringify(rec.data));
    if(!d.meta || (b.landD && !Number.isFinite(d.land?.price))) return;
    if(b.priceD){
      const development = d.meta.oppType==='development';
      const group = development ? d.development : d.income;
      const key = development ? 'salePrice' : 'rent';
      if(!Number.isFinite(group?.[key])) return;
      group[key] *= 1+b.priceD;
    }
    d.financing.ltc = b.ltc;
    if(b.landD) d.land.price *= 1+b.landD;
    d.meta.updatedAt = todayStr();
    d.meta.updatedBy = currentUser? currentUser.email : (d.meta.updatedBy||null);
    if(!await persistOpportunity({ id: rec.id, data: d })) return;
    await loadAll();
    render();
    return;
  }
  if(action==='choose'){
    setPath(wizard.draft, el.dataset.path, el.dataset.value);
    render();
    return;
  }
  if(action==='wizard-next'){
    if(wizard.step < STEPS.length-1){ wizard.step++; render(); }
    return;
  }
  if(action==='wizard-back'){
    if(wizard.step>0){ wizard.step--; render(); }
    return;
  }
  if(action==='wizard-save'){
    const d = wizard.draft;
    const now = todayStr();
    if(!d.meta.createdAt){ d.meta.createdAt = now; d.meta.createdBy = currentUser? currentUser.email : (d.meta.createdBy||null); }
    d.meta.updatedAt = now;
    d.meta.updatedBy = currentUser? currentUser.email : (d.meta.updatedBy||null);
    const id = wizard.editId || uid('OPP');
    if(!await persistOpportunity({ id, data: d })) return;
    await loadAll();
    wizard = null;
    openDetailId = id;
    render();
    return;
  }
  if(action==='open-detail'){
    openOpportunityDetail(el.dataset.id); return;
  }
  if(action==='close-detail'){ openDetailId=null; render(); return; }
  if(action==='delete-opp'){
    const rec = opportunities.find(o=>o.id===el.dataset.id);
    if(rec && !canEditOpp(rec)) return;
    confirmDeleteId = el.dataset.id; render(); return;
  }
  if(action==='confirm-delete'){
    await deleteOpportunity(confirmDeleteId);
    if(openDetailId===confirmDeleteId) openDetailId=null;
    confirmDeleteId=null;
    render();
    return;
  }
  if(action==='sort'){
    const key = el.dataset.key;
    if(sortKey===key) sortDir = sortDir==='asc'?'desc':'asc'; else { sortKey=key; sortDir='desc'; }
    render();
    return;
  }
  if(action==='add-condition'){
    wizard.draft.closing.conditions.push({text:'', status:'pending'});
    render();
    return;
  }
  if(action==='remove-condition'){
    const idx = parseInt(el.dataset.idx,10);
    wizard.draft.closing.conditions.splice(idx,1);
    render();
    return;
  }
  if(action==='add-regulatory-item'){
    wizard.draft.regulatory.items.push({text:'', status:'pending'});
    render();
    return;
  }
  if(action==='remove-regulatory-item'){
    const idx = parseInt(el.dataset.idx,10);
    wizard.draft.regulatory.items.splice(idx,1);
    render();
    return;
  }
  if(action==='load-regulatory-template'){
    const tmpl = REGULATORY_TEMPLATES[wizard.draft.regulatory.offeringType] || REGULATORY_TEMPLATES['طرح خاص (Private Placement)'];
    wizard.draft.regulatory.items = tmpl.map(text=>({text, status:'pending'}));
    render();
    return;
  }
  if(action==='toggle-compare'){
    const id = el.dataset.id;
    const i = compareIds.indexOf(id);
    if(i>=0) compareIds.splice(i,1);
    else if(compareIds.length<3) compareIds.push(id);
    render();
    return;
  }
  if(action==='open-compare'){
    if(compareIds.length>=2){ compareOpen=true; openDetailId=null; render(); }
    return;
  }
  if(action==='close-compare'){ compareOpen=false; render(); return; }
  if(action==='clear-compare'){ compareIds=[]; render(); return; }
  if(action==='print-memo'){ window.print(); return; }
  if(action==='export-excel'){ exportOpportunityExcel(el.dataset.id); return; }
  if(action==='export-pptx'){ exportOpportunityPptx(el.dataset.id); return; }

  /* -------- المستثمرون والصناديق (Phase 4) -------- */
  if(action==='open-funds-view'){ fundsViewOpen=true; fundsSubTab='ledger'; openFundId=null; ifForm=null; render(); return; }
  if(action==='close-funds-view'){ fundsViewOpen=false; openFundId=null; ifForm=null; render(); return; }
  if(action==='if-tab'){ fundsSubTab = el.dataset.tab; openFundId=null; ifForm=null; render(); return; }
  if(action==='if-open-fund'){ openFundId = el.dataset.id; ifForm=null; render(); return; }
  if(action==='if-close-fund'){ openFundId = null; ifForm=null; render(); return; }
  if(action==='if-cancel-form'){ ifForm=null; render(); return; }
  if(action==='if-open-form'){
    const kind = el.dataset.kind;
    ifForm = { kind, draft: ifBlankFor(kind, el.dataset.fund), editId:null };
    render();
    return;
  }
  if(action==='ik-refresh'){ await refreshInKindStatus(el.dataset.id); return; }
  if(action==='ik-pay'){ await submitInKindPayment(el.dataset.id); return; }
  if(action==='if-open-execute-inkind'){
    if(DB){ await refreshInKindStatus(el.dataset.id); return; }
    // Phase 2R-4D4-B: فتح نموذج تنفيذ نقل عيني — القيمة (commitmentAmount) تُنسَخ من الالتزام
    // ولا تُعرَض كحقل قابل للتعديل (انظر execInKindForm)، فلا مجال لتزييف "القيمة المعتمدة" هنا؛
    // الحقول القابلة للتعديل فقط هما تاريخ النقل الفعلي والأصل المستلَم من أجله.
    const id = el.dataset.id;
    const rec = STORE.commitments.find(r=>r.id===id);
    if(!rec) return;
    if(rec.data.contributionType!=='in_kind'){ return; }
    if(STORE.capitalCalls.some(cc=>cc.data.linkedCommitmentId===id)){
      alert(T('تم تنفيذ نقل هذه المساهمة العينية مسبقاً.','This in-kind contribution has already been executed.'));
      return;
    }
    ifForm = { kind:'executeInKind', editId:null, draft:{
      commitmentId: id,
      fundId: rec.data.fundId,
      investorId: rec.data.investorId,
      commitmentAmount: rec.data.commitmentAmount,
      inKindDescription: rec.data.inKindDescription||'',
      callDate: todayStr(),
      inKindAssetId: rec.data.inKindAssetId||'',
    }};
    render();
    return;
  }
  if(action==='if-edit'){
    const kind = el.dataset.kind, id = el.dataset.id;
    const rec = STORE[ifCollFor(kind)].find(r=>r.id===id);
    if(!rec) return;
    // حارس دفاعي (المرحلة السادسة، ومُوسَّع في السادسة-ب ليشمل "قيد الاعتماد" أيضاً): لا واجهة
    // تفتح تعديلاً على commitment/capitalCall/distribution مُرحَّل أو مُعتمَد أصلاً (لا يوجد زر
    // "if-edit" لهذه الأنواع في renderFundDetail — تحقَّقنا من هذا قبل الكتابة هنا)، لكن نمنعه
    // هنا أيضاً دفاعياً؛ الحماية الحقيقية غير القابلة للتجاوز تبقى في firestore.rules.
    if((kind==='commitment'||kind==='capitalCall'||kind==='distribution') && isLockedIfRecord(kind, rec)){
      alert(T('سجل مُرحَّل أو مُعتمَد — لا يمكن تعديله. أنشئ قيد عكسي بدل ذلك.','Posted or approved record — cannot be edited. Create a reversal entry instead.'));
      return;
    }
    ifForm = { kind, draft: JSON.parse(JSON.stringify(rec.data)), editId:id };
    render();
    return;
  }
  if(action==='if-reverse'){
    if(!canOperateFundLedger()) return;
    // إنشاء قيد عكسي (المرحلة السادسة) — يفتح نموذج الإنشاء العادي (editId:null، فيُنشئ سجلاً
    // جديداً دائماً عبر if-save، لا يعدّل الأصل) مع مبلغ عكسي/سالب وreversalOfId يشير للأصل.
    // لماذا نفتح النموذج بدل الحفظ فوراً: يحتاج مدير الصندوق فرصة كتابة سبب العكس (notes) قبل
    // ترحيل التصحيح — نفس مبدأ أي قيد محاسبي حقيقي يحتاج تبريراً مكتوباً، لا مجرد ضغطة زر.
    const kind = el.dataset.kind, id = el.dataset.id;
    const coll = ifCollFor(kind);
    const rec = STORE[coll].find(r=>r.id===id);
    if(!rec) return;
    if(!isPostedIfRecord(kind, rec)){
      const msg = isApprovedIfRecord(kind, rec)
        ? T('هذا السجل "مُعتمَد" لكنه لم يُرحَّل (يُنفَّذ) بعد — أكمل ترحيله (تعليم كمسدَّد/معفى) أولاً، ثم اعكسه بعد ذلك إن لزم.','This record is "approved" but not yet posted (executed) — complete posting it (mark paid/waived) first, then reverse it afterward if needed.')
        : T('هذا السجل لم يُرحَّل بعد — يمكن حذفه مباشرة بدل عكسه.','This record is not yet posted — it can be deleted directly instead of reversed.');
      alert(msg);
      return;
    }
    const draft = JSON.parse(JSON.stringify(rec.data));
    draft.reversalOfId = id;
    if(kind==='commitment'){
      draft.commitmentAmount = -n(rec.data.commitmentAmount);
      draft.notes = '';
    } else {
      draft.amount = -n(rec.data.amount);
      draft.notes = '';
      draft.linkedCommitmentId = null; // القيد العكسي لدفعة نداء تلقائية يبقى قائماً بذاته — لا يُعاد ربطه بذات الالتزام تلقائياً
    }
    ifForm = { kind, draft, editId:null };
    render();
    return;
  }
  if(action==='if-save'){
    if(!ifForm) return;
    ifReadForm();
    // Phase 2R-4D4-B: تنفيذ نقل عيني — مسار مستقل تماماً عن التدفق العام أدناه (لا يمر بـifCollFor/
    // persistIfRecord العام على مستوى commitment، لأن الالتزام نفسه غير قابل للتعديل أصلاً). ينشئ
    // نداء رأس مال 'paid' واحداً مرتبطاً (linkedCommitmentId) بنفس شكل المسار القديم بالضبط (حتى
    // يستمر PIC/DPI/TVPI القائم يعمل بلا لمس)، لكن بفعل صريح موثَّق بدل توليد تلقائي عند الحفظ.
    if(ifForm.kind==='executeInKind'){
      const draft = ifForm.draft;
      if(!draft.inKindAssetId){ alert(T('اختر الأصل المستلَم قبل تأكيد التنفيذ.','Select the received asset before confirming execution.')); return; }
      if(!draft.callDate){ alert(T('أدخل تاريخ النقل الفعلي قبل تأكيد التنفيذ.','Enter the actual transfer date before confirming execution.')); return; }
      if(STORE.capitalCalls.some(cc=>cc.data.linkedCommitmentId===draft.commitmentId)){
        alert(T('تم تنفيذ نقل هذه المساهمة العينية مسبقاً.','This in-kind contribution has already been executed.'));
        ifForm = null; render(); return;
      }
      // Phase 2R-4D4-C: معرّف حتمي (CC-EXEC-<commitmentId>) بدل uid() عشوائي — يجعل قاعدة
      // firestore.rules (linkedCommitmentOk) ترفض أي تنفيذ ثانٍ لنفس الالتزام كـ"تحديث" على
      // مستند موجود (allow update: if false)، بصرف النظر عن نقرة مزدوجة أو طلب متزامن أو إعادة
      // إرسال متعمَّدة — الحماية هنا خادمية عبر معرّف المستند نفسه، لا تعتمد فقط على الفحص أعلاه.
      const ccId = 'CC-EXEC-' + draft.commitmentId;
      const ccRec = { id: ccId, data: Object.assign(blankCapitalCall(draft.fundId), {
        investorId: draft.investorId,
        amount: draft.commitmentAmount,
        callDate: draft.callDate,
        callNumber: 1,
        status: 'paid',
        notes: T('تنفيذ مساهمة عينية موثَّق — '+(draft.inKindDescription||''),'Documented in-kind contribution execution — '+(draft.inKindDescription||'')),
        linkedCommitmentId: draft.commitmentId,
        inKindAssetId: draft.inKindAssetId,
      }) };
      if(DB){
        ifForm = null;
        await refreshInKindStatus(draft.commitmentId);
        return;
      }
      if(STORE.capitalCalls.some(o=>o.id===ccId)){
        alert(T('تم تنفيذ نقل هذه المساهمة العينية مسبقاً.','This in-kind contribution has already been executed.'));
        ifForm = null;
        render();
        return;
      }
      STORE.capitalCalls.push(ccRec);
      saveIfLocal('capitalCalls');
      await logIfTransaction({ type:'capitalCall', action:'create', relatedId:ccId, fundId:draft.fundId, investorId:draft.investorId, amount:draft.commitmentAmount }, 'capitalCall-create-'+ccId);
      ifForm = null;
      render();
      return;
    }
    const kind = ifForm.kind, coll = ifCollFor(kind);
    const now = todayStr();
    if(kind==='investor' || kind==='fund'){
      if(!ifForm.draft.createdAt) ifForm.draft.createdAt = now;
      ifForm.draft.updatedAt = now;
    }
    const isNew = !ifForm.editId;
    // حارس دفاعي مركزي (المرحلة السادسة): يعمل بصرف النظر عن المسار الذي وصل به الطلب هنا
    // (زر if-edit الحقيقي — غير موجود لهذه الأنواع أصلاً — أو أي استدعاء آخر يضع editId مباشرة)،
    // لا نسمح بحفظ *تعديل* (isNew=false) على سجل كان مُرحَّلاً *قبل* هذا الحفظ. القيد العكسي
    // نفسه (isNew=true دائماً — انظر if-reverse) لا يتأثر بهذا الحارس؛ الحماية الحقيقية غير
    // القابلة للتجاوز تبقى في firestore.rules.
    if(!isNew && (kind==='commitment'||kind==='capitalCall'||kind==='distribution')){
      const before = STORE[coll].find(r=>r.id===ifForm.editId);
      if(isLockedIfRecord(kind, before)){
        alert(T('سجل مُرحَّل أو مُعتمَد — لا يمكن تعديله. أنشئ قيد عكسي بدل ذلك.','Posted or approved record — cannot be edited. Create a reversal entry instead.'));
        ifForm = null;
        render();
        return;
      }
    }
    const validationError = validateIfDraft(kind, ifForm.draft, ifForm.editId);
    if(validationError){ alert(validationError); return; }
    // قيد عكسي (P0 — Trusted Transaction Layer): يُنشَأ الآن حصراً عبر دالة الخادم reverseTransaction
    // (functions/index.js)، التي تشتق كل حقل (المبلغ العكسي، المستثمر، الصندوق، الحالة) من السجل
    // الأصل نفسه بصلاحيات Admin SDK داخل معاملة ذرّية — العميل لا يرسل سوى (النوع، معرّف السجل
    // الأصل، سبب العكس)، فلا مجال لتزييف "المبلغ العكسي الصحيح" من المتصفح. firestore.rules الآن
    // تمنع أي إنشاء مباشر لسجل بحقل reversalOfId من العميل (كان مسموحاً بشرط إشارة المبلغ فقط، بلا
    // أي تحقق أن الأصل موجود/لم يُعكَس من قبل)، فهذا المسار (لا المسار العادي أدناه) هو الوحيد
    // الممكن فعلياً الآن لأي قيد عكسي خارج وضع الديمو.
    if(isNew && ifForm.draft.reversalOfId && (kind==='commitment'||kind==='capitalCall'||kind==='distribution')){
      const useServerFunctionForReversal = !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
      if(useServerFunctionForReversal){
        try{
          await firebase.functions().httpsCallable('reverseTransaction')({ kind, id: ifForm.draft.reversalOfId, notes: ifForm.draft.notes||'' });
        }catch(e){
          alert((e && e.message) || T('تعذّر إنشاء القيد العكسي عبر الخادم.','The server could not create the reversal entry.'));
          return;
        }
        await loadAll();
        ifForm = null;
        render();
        return;
      }
      // لا Firebase حقيقي (وضع الديمو/تشغيل محلي) — يستمر بالمسار العادي أدناه بلا تغيير كما كان.
    }
    // إنشاء نداء رأس مال جديد (غير عكسي) من النموذج (لا يشمل نداء النقل العيني التلقائي أدناه
    // المرتبط بـcommitment — تدفق منفصل تماماً ويبقى محلياً بلا أي تغيير) فعلياً عبر الخادم (Cloud
    // Function postCapitalCall، functions/index.js) عند توفر Firebase حقيقي: يعيد فرض سقف التزام
    // المستثمر (المدفوع + هذا النداء ≤ الملتزَم به) بصلاحيات Admin SDK داخل معاملة ذرّية، بدل
    // الاعتماد فقط على validateIfDraft في المتصفح.
    const useServerFunctionForCall = isNew && kind==='capitalCall' && !ifForm.draft.reversalOfId && !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
    if(useServerFunctionForCall){
      let resp;
      try{
        resp = await firebase.functions().httpsCallable('postCapitalCall')(Object.assign({}, ifForm.draft));
      }catch(e){
        alert((e && e.message) || T('تعذّر إنشاء نداء رأس المال عبر الخادم.','The server could not create the capital call.'));
        return;
      }
      const newId = resp && resp.data && resp.data.id;
      await logIfTransaction({ type:kind, action:'create', relatedId:newId||null, fundId:ifForm.draft.fundId, investorId:ifForm.draft.investorId, amount:ifForm.draft.amount }, newId? (kind+'-create-'+newId) : undefined);
      await loadAll();
      ifForm = null;
      render();
      return;
    }
    const id = ifForm.editId || uid(ifPrefixFor(kind));
    await persistIfRecord(coll, { id, data: ifForm.draft });
    if(DB && isNew && kind==='commitment' && ifForm.draft.contributionType==='in_kind' && !ifForm.draft.reversalOfId) alert(T('لا يُسجَّل أي نقل عيني عند الحفظ. بعد الاعتماد الموثّق، تُسجَّل الدفعات من صف الالتزام.','Saving records the commitment. After documented approval, post payments from the commitment row.'));
    if(isNew && (kind==='capitalCall' || kind==='distribution')){
      await logIfTransaction({ type:kind, action:'create', relatedId:id, fundId:ifForm.draft.fundId, investorId:ifForm.draft.investorId, amount:ifForm.draft.amount }, kind+'-create-'+id);
    }
    // Phase 2R-4D4-B: حفظ الالتزام العيني يسجّل التعهّد (الوعد بنقل الأصل) فقط الآن — لم يعد يُنشئ
    // تلقائياً نداء رأس مال 'paid' يمثّل نقلاً لم يحدث بعد فعلياً (كان المسار القديم يُنشئه فور
    // الحفظ، فيُحسَب ضمن السيولة القابلة للنشر وكأن الأرض نقد فعلي — ثغرة اقتصادية موثَّقة في
    // PHASE_2R_4D3_FUND_ASSET_RULES.md وأُغلقت هنا). التنفيذ الفعلي (نقل ملكية الأرض) أصبح إجراءً
    // مستقلاً وموثَّقاً (زر "تنفيذ النقل" في جدول الالتزامات، يُعالَج في فرع if-save المخصَّص
    // لـexecuteInKind أعلى هذه الدالة) يسجّل تاريخ النقل والأصل صراحة، ويُنشئ عندها فقط نداء رأس
    // المال المرتبط (linkedCommitmentId). لا حذف تلقائي هنا أيضاً: الالتزامات غير قابلة للتعديل أو
    // الحذف في firestore.rules أصلاً (allow update, delete: if false)، فتغيّر نوع المساهمة بعد
    // الحفظ غير ممكن عبر هذا المسار.
    ifForm = null;
    render();
    return;
  }
  if(action==='if-delete'){
    if(!canOperateFundLedger()) return;
    const kind = el.dataset.kind, id = el.dataset.id;
    if(kind==='fund'){
      // Phase 2R-4D4-C: حذف الصندوق لم يعد عملية عميل مباشرة (firestore.rules: allow delete: if
      // false) — أي صندوق له تاريخ (أصول مرتبطة، التزامات، نداءات، توزيعات، أو سجلات تدقيق سابقة)
      // يُؤرشَف بدلاً من حذفه فعلياً (Cloud Function archiveOrDeleteFund، functions/index.js)، فلا
      // تُخفى التزامات/أصول ولا تُترَك سجلات يتيمة. صندوق بلا أي تاريخ إطلاقاً يُحذَف فعلياً.
      const useServerFunction = !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
      if(useServerFunction){
        if(!confirm(T('سيُؤرشَف هذا الصندوق (أو يُحذَف فعلياً فقط إن لم يكن له أي تاريخ إطلاقاً) — لا يمكن التراجع عن الحذف الفعلي. متابعة؟','This fund will be archived (or actually deleted only if it has no history at all) — actual deletion cannot be undone. Continue?'))) return;
        try{
          await firebase.functions().httpsCallable('archiveOrDeleteFund')({ fundId:id });
        }catch(e){
          alert((e && e.message) || T('تعذّر أرشفة/حذف الصندوق عبر الخادم.','The server could not archive/delete the fund.'));
          return;
        }
        await loadAll();
        render();
        return;
      }
      if(!confirm(T('هل أنت متأكد من الحذف؟ (وضع تجريبي/محلي) لا يمكن التراجع عن هذا الإجراء.','Are you sure you want to delete this? (demo/local mode) This cannot be undone.'))) return;
      await deleteIfRecord('funds', id);
      render();
      return;
    }
    if(kind==='capitalCall'){
      const rec = STORE.capitalCalls.find(r=>r.id===id);
      if(rec && rec.data.linkedCommitmentId){
        alert(T('هذه دفعة مرتبطة بتنفيذ مساهمة عينية — لا يمكن حذفها مباشرة (firestore.rules تمنع ذلك لأي نداء منفَّذ)؛ استخدم زر العكس (↩️) لتصحيحها إن لزم.','This capital call is linked to an in-kind contribution execution — it cannot be deleted directly (firestore.rules blocks that for any posted call); use the reverse (↩️) action to correct it if needed.'));
        return;
      }
    }
    // حارس دفاعي (المرحلة السادسة، ومُوسَّع في السادسة-ب): لا زر حذف يُعرَض أصلاً لسجل مُرحَّل أو
    // مُعتمَد (renderFundDetail يُظهر ↩️ if-reverse أو لا يُظهر شيئاً بدلاً منه) — هذا فقط يمنع أي
    // استدعاء مباشر للإجراء (مثلاً من الكونسول) بدل الاعتماد على غياب الزر فقط. الحماية الحقيقية
    // غير القابلة للتجاوز في firestore.rules.
    if((kind==='commitment'||kind==='capitalCall'||kind==='distribution')){
      const rec = STORE[ifCollFor(kind)].find(r=>r.id===id);
      if(isApprovedIfRecord(kind, rec)){
        alert(T('سجل قيد الاعتماد — لا يمكن حذفه. أكمل ترحيله أولاً (أو انتظر ترحيله ثم اعكسه إن لزم).','Record is pending approval-to-post — cannot be deleted. Complete posting it first (or reverse it after posting, if needed).'));
        return;
      }
      if(isPostedIfRecord(kind, rec)){
        alert(T('سجل مُرحَّل — لا يمكن حذفه. استخدم زر العكس (↩️) لإنشاء قيد تصحيحي.','Posted record — cannot be deleted. Use the reverse (↩️) button to create a correcting entry.'));
        return;
      }
    }
    if(!confirm(T('هل أنت متأكد من الحذف؟ لا يمكن التراجع عن هذا الإجراء.','Are you sure you want to delete this? This cannot be undone.'))) return;
    await deleteIfRecord(ifCollFor(kind), id);
    if(kind==='commitment'){
      const linked = STORE.capitalCalls.find(cc=>cc.data.linkedCommitmentId===id);
      if(linked) await deleteIfRecord('capitalCalls', linked.id);
    }
    render();
    return;
  }
  if(action==='if-toggle-asset'){
    if(!canOperateFundLedger()) return;
    const fundId = el.dataset.fund, oppId = el.dataset.opp;
    const fund = STORE.funds.find(f=>f.id===fundId);
    if(!fund) return;
    const ids = fund.data.assetIds||(fund.data.assetIds=[]);
    const i = ids.indexOf(oppId);
    const linking = i<0;
    // Phase 2R-4D4-C (الجولة الرابعة من المراجعة): يلتقط جلسة المصادقة الحالية لحظة بدء هذا الإجراء.
    // نداء الخادم أدناه غير متزامن وقد يستقر بعد تبديل مستخدم حقيقي (تسجيل خروج ثم دخول آخر، أو
    // تبديل مباشر) -- عندها تخص نتيجته جلسة لم تعد سارية، ويجب تجاهلها كلياً (بلا كتابة على STORE،
    // بلا alert، بلا render) بدل كتابة بيانات تلك الجلسة السابقة فوق الجلسة الحالية النشطة الآن.
    const __startAuthSessionSeq = authSessionSeq;
    const sessionStillCurrent = () => authSessionSeq === __startAuthSessionSeq;
    // محرك ربط رأس المال (المرحلة الخامسة) — بوابة خارجية *قبل* الربط فقط (فكّ الربط يبقى غير
    // مقيَّد كما كان دائماً، حتى لا يُحبَس صندوق في حالة لا يقدر الخروج منها). لا منطق حجب هنا،
    // فقط استدعاء registerAssetLinkGuard المُسجَّلة من capital-allocation-engine.js.
    if(linking){
      const guard = await checkAssetLinkGuards(fund, oppId);
      if(guard.blocked){ alert(guard.reason || T('لا يمكن ربط هذه الفرصة بالصندوق حالياً.','This opportunity cannot be linked to the fund right now.')); return; }
    }
    // تنفيذ فعلي عبر الخادم (Cloud Function linkAssetToFund، functions/index.js) عند توفر Firebase
    // حقيقي (غير وضع تجريبي/محلي): يعيد فرض كل قيود الربط (اعتماد IC نافذ، السقف المخصَّص للفرصة،
    // السيولة القابلة للتوزيع الفعلية للصندوق) بصلاحيات Admin SDK داخل معاملة (transaction) ذرّية،
    // بدل الاعتماد فقط على الحارس أعلاه في المتصفح. Phase 2R-4D4-C: فكّ الربط عاد يُفحَص خادمياً
    // أيضاً الآن (لم يعد دائماً غير مقيَّد كما كان) — يُرفَض إن وُجدت مساهمة عينية مُنفَّذة ومخصَّصة
    // لهذا الأصل، إلا لمشرف (admin) يقدّم سبب تصحيح موثَّق (correctionReason).
    const useServerFunction = !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
    if(useServerFunction){
      // Phase 2R-4D4-C (third review round): the server now requires expectedVersion -- how many
      // assetLink events it can already see for this exact fund+asset pair -- and rejects the call
      // outright if that has moved on since (a stale/out-of-order request), rather than silently
      // no-op'ing or applying it against the wrong baseline. Computed here from STORE.transactions,
      // the same in-memory data render() itself reads, refreshed by the loadAll() this handler
      // itself calls right after every successful attempt below -- so it can go stale only if this
      // asset was touched by someone else since this browser's last loadAll(), which is exactly the
      // case the server is meant to catch. requestId is built deterministically from the user, the
      // fund, the asset, the operation and this same expectedVersion (plus the correction reason
      // when overriding), so a genuine retry of this exact click -- nothing else has changed in the
      // meantime -- reproduces the identical id and replays the original result instead of
      // re-executing, while two different users can never collide on one id.
      // Phase 2R-4D4-C (third review round): never guess expectedVersion off an incomplete list.
      // STORE.transactions is complete once 'transactions' has synced at least once (see
      // ifCollSyncedOnce above) -- before that, it is just the initial empty array, and counting it
      // would silently undercount instead of truthfully reporting "unknown". Refuse and ask the user
      // to wait rather than sending a guessed (too-low) version the server would then reject as
      // spuriously stale.
      if(!ifCollSyncedOnce.has('transactions')){
        alert(T('لا يزال سجل معاملات هذا الصندوق قيد المزامنة الأولى مع الخادم — يُرجى الانتظار لحظة ثم إعادة المحاولة.','This fund\'s transaction history is still completing its first sync with the server — please wait a moment and try again.'));
        return;
      }
      const priorAssetLinkEvents = STORE.transactions.filter(t=>{
        const d = t.data||{};
        return d.fundId===fundId && d.relatedId===oppId && d.type==='assetLink';
      }).length;
      const actingEmail = (currentUser && currentUser.email || '').toLowerCase();
      const buildRequestId = (isUnlink, reason) => {
        let key = 'assetLink-'+actingEmail+'-'+fundId+'-'+oppId+'-'+(isUnlink?'unlink':'link')+'-'+priorAssetLinkEvents;
        if(reason) key += '-' + hashStr(reason);
        return key;
      };
      const handleStaleOrUnknown = async (msg) => {
        if(/stale|aborted|expected version|expectedversion/i.test(msg)){
          // Phase 2R-4D4-C (الجولة الرابعة): إن تبدّلت الجلسة أثناء انتظار هذا الرفض (تسجيل خروج/
          // دخول آخر بينما الطلب معلَّق)، فهذا الرفض يخص جلسة لم تعد سارية -- لا alert، لا تحديث على
          // STORE، لا render يخصّ المستخدم السابق فوق شاشة المستخدم الحالي.
          if(!sessionStillCurrent()) return true;
          alert(T('تغيّرت حالة ربط هذا الأصل منذ آخر تحديث — سيتم تحديث البيانات الآن، ثم يمكنك إعادة المحاولة.','This asset\'s link state changed since the last update — the data will now be refreshed, then you can try again.'));
          // Phase 2R-4D4-C (third review round): loadAll() is a documented no-op whenever DB is
          // configured (see loadAll() above) -- real-time onSnapshot listeners are what actually keep
          // STORE current, and calling loadAll() here would silently do nothing while looking like a
          // real refresh. The rejection itself proves a newer assetLink event already exists
          // server-side, so explicitly re-fetch 'transactions' straight FROM THE SERVER (bypassing any
          // stale local cache) here, rather than just hoping the passive onSnapshot listener has
          // already caught up by the time the user retries.
          // Phase 2R-4D4-C (الجولة الرابعة): يُعاد جلب وثيقة هذا الصندوق بعينه من الخادم أيضاً، لا
          // transactions فقط -- اتجاه الربط/الفك الفعلي يعتمد على fund.assetIds، لا على عدّ أحداث
          // transactions وحدها؛ إعادة المحاولة التالية يجب أن تُبنى على fund.assetIds حقيقي ومؤكَّد.
          if(DB){
            try{
              const [snap, fundSnap] = await Promise.all([
                DB.collection('transactions').get({ source: 'server' }),
                DB.collection('funds').doc(fundId).get({ source: 'server' }),
              ]);
              if(!sessionStillCurrent()) return true; // تبدّلت الجلسة أثناء هذا الجلب أيضاً -- تجاهل
              STORE.transactions = snap.docs.map(d=>({ id:d.id, data:d.data() }));
              ifCollSyncedOnce.add('transactions');
              if(fundSnap.exists) applyFetchedFundSnapshot(fundSnap.id, fundSnap.data());
            }catch(refreshErr){
              console.error('Explicit transactions/fund refresh after stale/aborted rejection failed:', refreshErr);
              // Phase 2R-4D4-C (الجولة الخامسة): فشل هذا الجلب نفسه لا يجوز أن يمرّ بصمت -- الشاشة
              // ستُعرَض بعده بحالة STORE القديمة (لم تُحدَّث) وكأنها الحالة الحقيقية الحالية، رغم
              // أنها قد لا تكون كذلك بعد الرفض الذي استدعى هذا الجلب أصلاً. يُخبَر المستخدم صراحة
              // بدل عرض حالة قديمة بصمت وكأنها مؤكَّدة.
              if(!sessionStillCurrent()) return true;
              alert(T('تعذّر تحديث بيانات هذا الأصل من الخادم بعد رفض العملية — الحالة المعروضة قد تكون قديمة ولا تعكس الوضع الحقيقي حالياً. يُرجى إعادة تحميل الصفحة قبل إعادة المحاولة.','Could not refresh this asset\'s data from the server after the rejection — the displayed state may be outdated and not reflect the real state right now. Please reload the page before retrying.'));
            }
          } else {
            await loadAll();
          }
          if(!sessionStillCurrent()) return true;
          render();
          return true;
        }
        return false;
      };
      // Phase 2R-4D4-C (الجولة الخامسة من المراجعة): نجاح نداء الخادم لا يعني أن اتجاه *هذا* النداء
      // تحديداً (ربط أم فك) هو ما نُفِّذ الآن فعلاً -- استجابة linkAssetToFund عند إعادة إرسال طلب
      // سبق تنفيذه بنجاح (replay بنفس requestId والحمولة، انظر FNDREPLAY في اختبارات Functions) هي
      // بالضبط prior.result المحفوظة من أول تنفيذ حقيقي ({ ok:true, newVersion })، دون أي حقل يميّز
      // أنها نتيجة مُعادة لا تنفيذاً جديداً. تطبيق applyConfirmedLinkChange محلياً بناءً على اتجاه
      // هذا النداء (linking المُلتقَط قبل أول await، أو isUnlinkOp) كان يفترض خطأً أن كل نجاح يعني
      // تنفيذ هذا الاتجاه الآن تحديداً -- بالضبط عكس ما يحدث في سيناريو ربط←فك←إعادة ربط←إعادة إرسال
      // طلب الفك القديم: يعيد الخادم نجاحاً محفوظاً (newVersion=2) بينما الحالة الحقيقية الحالية
      // مربوطة فعلاً (نسخة 3) -- applyConfirmedLinkChange(true) كانت ستُظهر الأصل "غير مربوط" محلياً
      // رغم بقائه مربوطاً على الخادم. كذلك كانت تُعدِّل الكائن fund المُلتقَط قبل أول await في هذا
      // المعالج، والذي onSnapshot قد يكون استبدله بكائن STORE.funds جديد كلياً بحلول لحظة النجاح --
      // التعديل على الكائن القديم لا يصل عندها إلى ما يُعرَض فعلياً. الإصلاح: لا تخمين محلي إطلاقاً؛
      // بعد أي نجاح (تنفيذ جديد أو نتيجة مُعادة، لا فرق) يُعاد جلب وثيقة هذا الصندوق بعينها من
      // الخادم مباشرة، محمياً بفحص الجلسة قبل الجلب وبعده؛ فشل هذا الجلب نفسه يُظهر تنبيهاً واضحاً
      // بدل عرض الحالة القديمة بصمت وكأنها مؤكَّدة.
      const refreshFundFromServerAfterSuccess = async () => {
        if(!sessionStillCurrent()) return;
        try{
          const fundSnap = await DB.collection('funds').doc(fundId).get({ source: 'server' });
          if(!sessionStillCurrent()) return;
          if(fundSnap.exists) applyFetchedFundSnapshot(fundSnap.id, fundSnap.data());
        }catch(refreshErr){
          console.error('Fund refresh after confirmed assetLink success failed:', refreshErr);
          if(!sessionStillCurrent()) return;
          alert(T('نجحت عملية الربط/الفك، لكن تعذّر تأكيد الحالة الحالية من الخادم بعدها — قد لا تعكس الشاشة الحالة الحقيقية الآن. يُرجى إعادة تحميل الصفحة قبل أي إجراء آخر على هذا الأصل.','The link/unlink call succeeded, but the current state could not be confirmed from the server afterward — the screen may not reflect the real state right now. Please reload the page before taking any further action on this asset.'));
        }
      };
      try{
        await firebase.functions().httpsCallable('linkAssetToFundV2')({ fundId, oppId, unlink: !linking, expectedVersion: priorAssetLinkEvents, requestId: buildRequestId(!linking, null) });
      }catch(e){
        const msg = (e && e.message) || '';
        if(await handleStaleOrUnknown(msg)) return;
        // Phase 2R-4D4-C (الجولة الرابعة): تبدّلت الجلسة أثناء انتظار هذا الرفض غير المتعلّق بالنسخة
        // (خطأ آخر تماماً) -- يخصّ جلسة لم تعد سارية، فلا alert ولا أي أثر على الشاشة الحالية.
        if(!sessionStillCurrent()) return;
        if(!linking && isAdmin(currentUser) && /earmarked|in-kind|orphan/i.test(msg)){
          const reason = prompt(T('هذا الأصل له مساهمة عينية مُنفَّذة ومخصَّصة له — فكّ الربط سيُتيم ذلك النقل. أدخل سبب تصحيح موثَّق لتجاوز هذا كمشرف، أو اترك الحقل فارغاً للإلغاء:','This asset has an executed in-kind contribution earmarked to it — unlinking would orphan that transfer. Enter a documented correction reason to override this as an admin, or leave blank to cancel:'));
          if(reason && reason.trim()){
            try{
              await firebase.functions().httpsCallable('linkAssetToFundV2')({ fundId, oppId, unlink: true, correctionReason: reason.trim(), expectedVersion: priorAssetLinkEvents, requestId: buildRequestId(true, reason.trim()) });
            }catch(e2){
              const msg2 = (e2 && e2.message) || '';
              if(await handleStaleOrUnknown(msg2)) return;
              if(!sessionStillCurrent()) return;
              alert(msg2 || T('تعذّر تجاوز فكّ الربط عبر الخادم.','The server could not override the unlink.'));
              return;
            }
            if(!sessionStillCurrent()) return;
            await refreshFundFromServerAfterSuccess();
            if(!sessionStillCurrent()) return;
            await loadAll();
            render();
            return;
          }
          return;
        }
        alert(msg || T('تعذّر تنفيذ عملية الربط عبر الخادم.','The server could not complete the linking operation.'));
        return;
      }
      // Phase 2R-4D4-C (الجولة الرابعة): نجح النداء -- إن تبدّلت الجلسة أثناء الانتظار، فهذه نتيجة
      // جلسة سابقة لم تعد سارية: لا تُكتَب على STORE، ولا render يعرضها فوق شاشة المستخدم الحالي.
      if(!sessionStillCurrent()) return;
      await refreshFundFromServerAfterSuccess();
      if(!sessionStillCurrent()) return;
      await loadAll();
      render();
      return;
    }
    // Phase 2R-4D4-C (assetLink hardening): linking/unlinking against a real Firestore backend
    // must go through linkAssetToFund (Admin SDK) -- firestore.rules blocks any client write to
    // funds.assetIds (changesAssetIds) AND, as of this phase, any client create of a transactions
    // doc with type:'assetLink' outright, for every role including admin. Reaching this fallback
    // with a real DB configured used to throw an uncaught permission-denied error from
    // persistIfRecord (assetIds was already blocked); it would now also fail identically on the
    // transactions write below. Fail clearly instead, and only fall through to the local
    // splice-and-log path below for the pure local/demo case (no DB at all), where neither rule
    // applies.
    if(DB){
      alert(T('غير متاح: يتطلب ربط/فك الأصول اتصالاً فعّالاً بخدمة Cloud Functions. تحقق من الاتصال وأعد المحاولة.','Not available: linking/unlinking assets requires a working connection to Cloud Functions. Check your connection and try again.'));
      return;
    }
    if(i>=0) ids.splice(i,1); else ids.push(oppId);
    fund.data.updatedAt = todayStr();
    await persistIfRecord('funds', fund);
    if(linking){
      const oppRec = opportunities.find(o=>o.id===oppId);
      const allocAmt = n(oppRec && oppRec.data.capitalAllocation && oppRec.data.capitalAllocation.targetEquity);
      await logIfTransaction({ type:'assetLink', action:'create', relatedId:oppId, fundId, amount:allocAmt });
    } else {
      await logIfTransaction({ type:'assetLink', action:'delete', relatedId:oppId, fundId, amount:0 });
    }
    render();
    return;
  }
  if(action==='if-approve'){
    if(!canOperateFundLedger()) return;
    // بوابة الاعتماد (المرحلة السادسة-ب) — الانتقال الإلزامي الوحيد من مسودة (pending/declared)
    // نحو الترحيل: pending/declared → approved. يعمل فقط لـ capitalCall/distribution (commitments
    // لا مسودة لها أصلاً — مُرحَّلة من لحظة الإنشاء كما صُمِّمت في المرحلة السادسة).
    // P0 — Trusted Transaction Layer: هذا الانتقال (وapproved→paid/waived أدناه) أصبح خادمياً
    // بالكامل الآن عبر transitionLedgerRecord (functions/index.js) — firestore.rules تمنع أي
    // update مباشر من العميل على capitalCalls/distributions إطلاقاً (allow update: if false)، فلا
    // مسار احتياطي "مباشر" حقيقي متبقٍ خارج وضع الديمو (الكتلة أدناه تبقى فقط لذلك الوضع).
    const kind = el.dataset.kind, id = el.dataset.id;
    const coll = ifCollFor(kind);
    const rec = STORE[coll].find(r=>r.id===id);
    if(!rec) return;
    const initial = kind==='distribution' ? 'declared' : 'pending';
    if(rec.data.status !== initial){
      alert(T('لا يمكن اعتماد سجل ليس في حالة المسودة الأولية.','Cannot approve a record that is not in its initial draft state.'));
      return;
    }
    const useServerFunction = !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
    if(useServerFunction){
      try{
        await firebase.functions().httpsCallable('transitionLedgerRecord')({ kind, id, toStatus:'approved' });
      }catch(e){
        alert((e && e.message) || T('تعذّر اعتماد السجل عبر الخادم.','The server could not approve the record.'));
        return;
      }
      await loadAll();
      render();
      return;
    }
    rec.data.status = 'approved';
    rec.data.approvedBy = currentUser? currentUser.email : (DEMO_MODE? T('زائر تجريبي','Demo visitor') : null);
    rec.data.approvedAt = todayStr();
    await persistIfRecord(coll, rec);
    await logIfTransaction({ type:kind, action:'approve', relatedId:id, fundId:rec.data.fundId, investorId:rec.data.investorId, amount:rec.data.amount }, kind+'-approve-'+id);
    render();
    return;
  }
  if(action==='if-mark-paid'){
    if(!canOperateFundLedger()) return;
    const kind = el.dataset.kind, id = el.dataset.id;
    const coll = ifCollFor(kind);
    const rec = STORE[coll].find(r=>r.id===id);
    if(!rec) return;
    // بوابة الاعتماد (المرحلة السادسة-ب): الترحيل النهائي (paid) لا يُسمَح به إلا من حالة
    // "مُعتمَد" — لا يجوز تخطّي الاعتماد والترحيل مباشرة من المسودة. نداء النقل العيني التلقائي
    // (linkedCommitmentId) يُستثنى تماماً (يُنشَأ 'paid' مباشرة من if-save، لا يمر بهذا المعالج
    // إطلاقاً في تدفق الواجهة الحالي، فهذا الشرط هنا دفاعي بحت لذلك المسار أيضاً).
    if(rec.data.status !== 'approved'){
      alert(T('يجب اعتماد السجل أولاً (زر ✅) قبل ترحيله كمسدَّد.','The record must be approved (✅ button) before it can be posted as paid.'));
      return;
    }
    // P0 — Trusted Transaction Layer: هذه بالضبط اللحظة التي كان يجب أن تُعاد فيها مراجعة سقف
    // الالتزام (المدفوع التراكمي + هذا النداء ≤ الملتزَم به، الذي ربما تغيَّر منذ الاعتماد) ولم تكن
    // تُعاد — transitionLedgerRecord تفعل هذا الآن على الخادم داخل معاملة ذرّية قبل الترحيل الفعلي.
    const useServerFunction = !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
    if(useServerFunction){
      try{
        await firebase.functions().httpsCallable('transitionLedgerRecord')({ kind, id, toStatus:'paid' });
      }catch(e){
        alert((e && e.message) || T('تعذّر ترحيل السجل كمسدَّد عبر الخادم.','The server could not post the record as paid.'));
        return;
      }
      await loadAll();
      render();
      return;
    }
    rec.data.status = 'paid';
    await persistIfRecord(coll, rec);
    await logIfTransaction({ type:kind, action:'post', relatedId:id, fundId:rec.data.fundId, investorId:rec.data.investorId, amount:rec.data.amount }, kind+'-post-'+id);
    render();
    return;
  }
  if(action==='if-waive'){
    if(!canOperateFundLedger()) return;
    // مسار الترحيل الثاني الوحيد لنداء رأس المال (capitalCall فقط — لا مقابل له في
    // DISTRIBUTION_STATUS): إعفاء/إلغاء بدل السداد، لكن بعد الاعتماد أيضاً — نفس البوابة تماماً.
    const kind = el.dataset.kind, id = el.dataset.id;
    if(kind!=='capitalCall') return;
    const rec = STORE.capitalCalls.find(r=>r.id===id);
    if(!rec) return;
    if(rec.data.status !== 'approved'){
      alert(T('يجب اعتماد النداء أولاً (زر ✅) قبل تعليمه كمعفى/مُلغى.','The call must be approved (✅ button) before it can be marked waived.'));
      return;
    }
    const useServerFunction = !DEMO_MODE && DB && typeof firebase!=='undefined' && firebase.functions;
    if(useServerFunction){
      try{
        await firebase.functions().httpsCallable('transitionLedgerRecord')({ kind, id, toStatus:'waived' });
      }catch(e){
        alert((e && e.message) || T('تعذّر تعليم النداء كمعفى عبر الخادم.','The server could not mark the call as waived.'));
        return;
      }
      await loadAll();
      render();
      return;
    }
    rec.data.status = 'waived';
    await persistIfRecord('capitalCalls', rec);
    await logIfTransaction({ type:kind, action:'waive', relatedId:id, fundId:rec.data.fundId, investorId:rec.data.investorId, amount:0 }, kind+'-waive-'+id);
    render();
    return;
  }
  if(action==='if-export-excel'){ exportInvestorLedgerExcel(); return; }

  // نقاط توسّع خارجية (Phase-1+ modules) — تُستدعى فقط لو لم يتعرّف عليها أي معالج مدمج أعلاه.
  if(await runExternalActionHandlers(action, el, e)) return;
});

/* ---------------- Excel / PowerPoint export ---------------- */
/* =========================================================================
   محرك بناء شيتات إكسل مهنية (ExcelJS) — تنسيق كامل حقيقي (لا يتوفر في SheetJS
   المجاني): رأس ملوّن بالخط الغامق، تجميد الصفوف العلوية، تكرار رأس الجدول في
   كل صفحة مطبوعة، إعداد طباعة (اتجاه/تكبير لعرض الصفحة)، خطوط حدود، تظليل
   متعرّج (Zebra)، وتنسيق أرقام حقيقي (فواصل الآلاف/النسب) — بدل خلايا نصّية عادية.
   ========================================================================= */
const XL = { navy:'FF5B4FE8', teal:'FFD6558B', tealLight:'FFFBE4EE', tealPale:'FFE8E4FB',
  white:'FFFFFFFF', border:'FFD9CFEA', teal2:'FFD6558B', font:'Sakkal Majalla', fontNum:'Aptos' };
function xlBorderAll(){ const b={style:'thin',color:{argb:XL.border}}; return {top:b,bottom:b,left:b,right:b}; }
function xlColLetter(n){ let s=''; while(n>0){ const m=(n-1)%26; s=String.fromCharCode(65+m)+s; n=Math.floor((n-1)/26); } return s; }
function xlRowsBuilder(){
  const rows=[], kinds=[];
  return { push(vals, kind){ rows.push(vals); kinds.push(kind||'data'); return rows.length; }, rows, kinds };
}
/* rows/kinds: مصفوفتان متوازيتان (قيم كل صف + نوعه: title|section|header|note|data) — كل شيت يُبنى ويُنسَّق دفعة واحدة. */
/* تنظيف نص أي خلية إكسل قبل الكتابة: إزالة رموز التحكّم غير المرئية بالاتجاه (Bidi Control
   Characters — RLE/LRI/PDI/PDF) التي تُستخدم فقط لعرض HTML في المتصفح (fmtSAR/fmtUnit) ولا
   معنى لها داخل خلية إكسل حقيقية (تسبب "لخبطة" في العرض)، وإزالة الرموز التعبيرية (Emoji) التي
   لا يدعمها خط Sakkal Majalla فتظهر كمربع فيه علامة استفهام (Tofu Glyph) بدل الرمز الفعلي. */
function xlCleanText(v){
  if(typeof v!=='string') return v;
  return v
    .replace(/[‪-‮⁦-⁩]/g,'')
    .replace(/[☀-➿\u{1F300}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}]️?/gu,'')
    .replace(/[ \t]{2,}/g,' ')
    .trim();
}
function xlNewSheet(wb, name, rows, kinds, opts={}){
  const span = opts.span || Math.max(2, ...rows.map(r=>r.length));
  const headerRowNums = kinds.reduce((a,k,i)=> k==='header'? a.concat(i+1) : a, []);
  const freezeAt = opts.freeze!=null ? opts.freeze : (headerRowNums.length? Math.max(...headerRowNums) : 1);
  const ws = wb.addWorksheet(name, {
    views: [{ rightToLeft:true, state:'frozen', ySplit:freezeAt, showGridLines:false }],
    pageSetup: Object.assign({
      orientation: opts.landscape?'landscape':'portrait', fitToPage:true, fitToWidth:1, fitToHeight:0,
      margins:{left:0.4,right:0.4,top:0.6,bottom:0.55,header:0.3,footer:0.3},
    }, headerRowNums.length? { printTitlesRow: `1:${Math.max(...headerRowNums)}` } : {}),
  });
  ws.columns = (opts.colWidths || rows[0].map(()=>22)).map(w=>({width:w}));
  let dataRowCount = 0;
  rows.forEach((r,i)=>{
    const rn = i+1;
    const isBlank = r.every(v=>v===''||v==null);
    const kind = isBlank ? 'blank' : (kinds[i]||'data');
    const rawFirst = r[0];
    const excelRow = ws.addRow(r.map(v=> v===undefined? '' : xlCleanText(v)));
    if(kind==='blank'){ excelRow.height=7; return; }
    if(kind==='title'){
      try{ ws.mergeCells(rn,1,rn,span); }catch(e){}
      const cell = excelRow.getCell(1);
      cell.font = { name:XL.font, bold:true, size:13, color:{argb:XL.white} };
      cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:XL.navy} };
      cell.alignment = { horizontal:'center', vertical:'middle', readingOrder:'rtl', wrapText:true };
      excelRow.height = 28;
      return;
    }
    if(kind==='section'){
      try{ ws.mergeCells(rn,1,rn,span); }catch(e){}
      const cell = excelRow.getCell(1);
      cell.font = { name:XL.font, bold:true, size:11, color:{argb:XL.teal} };
      cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:XL.tealLight} };
      cell.alignment = { horizontal:'right', vertical:'middle', readingOrder:'rtl', wrapText:true };
      excelRow.height = 20;
      return;
    }
    if(kind==='header'){
      for(let c2=1;c2<=span;c2++){
        const cell = excelRow.getCell(c2);
        cell.font = { name:XL.font, bold:true, size:10, color:{argb:XL.white} };
        cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:XL.teal} };
        cell.alignment = { horizontal:'center', vertical:'middle', readingOrder:'rtl', wrapText:true };
        cell.border = xlBorderAll();
      }
      excelRow.height = 24;
      return;
    }
    if(kind==='note'){
      for(let c2=1;c2<=span;c2++){
        const cell = excelRow.getCell(c2);
        cell.font = { name:XL.font, bold:c2===1, size:10, color:{argb: c2===1?XL.teal:'FF1A2E33'} };
        cell.border = xlBorderAll();
        cell.alignment = { horizontal:c2===1?'right':'center', vertical:'middle', readingOrder:'rtl', wrapText:true };
      }
      excelRow.height = 20;
      return;
    }
    // صف بيانات عادي
    dataRowCount++;
    const zebra = dataRowCount%2===0;
    for(let c2=1;c2<=span;c2++){
      const cell = excelRow.getCell(c2);
      const v = r[c2-1];
      cell.font = { name:(typeof v==='number' || v instanceof Date) ? XL.fontNum : XL.font, size:10 };
      cell.border = xlBorderAll();
      cell.alignment = { horizontal:c2===1?'right':'center', vertical:'middle', readingOrder:'rtl', wrapText:true };
      if(zebra) cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:XL.tealPale} };
      if(typeof v==='number' && Number.isFinite(v)){
        cell.numFmt = (Math.abs(v)<1 && v!==0 && !Number.isInteger(v)) ? '0.00' : '#,##0;(#,##0);"-"';
      } else if(v instanceof Date){
        cell.numFmt = 'yyyy-mm-dd';
      }
    }
    if(rawFirst && typeof rawFirst==='string' && /^🎯|^✅|^❌/.test(rawFirst)){
      excelRow.getCell(1).font = { name:XL.font, bold:true, size:10, color:{argb:XL.teal} };
    }
  });
  ws.pageSetup.printArea = `A1:${xlColLetter(span)}${rows.length}`;
  return ws;
}
function xlSetFormula(ws, row, col, formula, numFmt){
  const cell = ws.getCell(row, col);
  cell.value = { formula };
  cell.numFmt = numFmt || '#,##0;(#,##0);"-"';
  cell.font = { name:XL.fontNum, size:10 };
  cell.alignment = { horizontal:'center', vertical:'middle', readingOrder:'rtl' };
  cell.border = xlBorderAll();
}

async function exportOpportunityExcel(id){
  const rec = opportunities.find(o=>o.id===id);
  if(!rec) return;
  const d = withDefaults(rec.data), c = compute(d);
  if(metricGuard(d,c)){ alert(T('لا يمكن تصدير هذه الفرصة: مدخلاتها غير صالحة أو ناقصة. صحّحها أولًا.','This opportunity cannot be exported: its inputs are invalid or incomplete. Correct them first.')); return; }
  const yrs = c.projectCF.length;
  try{
    const wb = new ExcelJS.Workbook();
    wb.creator = 'مستكشف الفرص العقارية — أوبال';
    wb.calcProperties = { fullCalcOnLoad:true };

    // نبني صفوف الملخص مع تتبّع رقم كل صف، عشان نقدر نكتب معادلات Excel حقيقية (مش أرقام جامدة)
    // للبنود اللي هي نتيجة حسابية مباشرة لبنود أخرى في نفس الجدول (هوية جبرية مضمونة الصحة).
    const B1 = xlRowsBuilder();
    B1.push(['مستكشف الفرص العقارية — مذكرة تقييم فرصة',''],'title');
    B1.push(['معرّف الفرصة', rec.id]);
    B1.push(['اسم الفرصة', d.meta.name||'']);
    B1.push(['المدينة / الحي / الفئة', `${d.meta.city} · ${d.meta.neighborhood||'—'} · ${d.meta.tier}`]);
    B1.push(['نوع الفرصة', OPP_TYPE_INFO[d.meta.oppType].t]);
    const reportDates = reportDateMeta(d);
    B1.push(['تاريخ سريان البيانات (As-of Date)', reportDates.asOfText]);
    B1.push(['تاريخ إنشاء الملف (Generated on)', reportDates.generatedText]);
    B1.push(['', '']);
    B1.push(['المؤشر', 'القيمة'],'header');
    B1.push(['Equity IRR', fmtPct(c.equityIRR,2)]);
    B1.push(['Project IRR (Unlevered)', fmtPct(c.projectIRR,2)]);
    B1.push(['MOIC', c.MOIC.toFixed(2)+'x']);
    B1.push(['DSCR (أدنى/متوسط)', c.dscrMin!=null? `${c.dscrMin.toFixed(2)} / ${c.dscrAvg.toFixed(2)}` : '— (لا ينطبق على هذا النوع من الفرص)']);
    B1.push(['Yield on Cost', fmtPct(c.yieldOnCost,2)]);
    B1.push(['WACC', fmtPct(c.WACC,2)]);
    B1.push(['NAV التقديرية (عند الاستقرار/الخروج)', Math.round(c.NAV||0)]);
    B1.push(['ROI (عائد نقدي على مدى العمر)', fmtPct(c.ROI,2)]);
    B1.push(['فترة استرداد رأس المال (Payback Period)', c.paybackPeriod!=null? c.paybackPeriod.toFixed(1)+' سنة' : 'لم يُسترد بالكامل خلال مدة الاحتفاظ']);
    if(d.zakat && d.zakat.enabled){
      B1.push(['Equity IRR بعد تقدير الزكاة (تقديري)', c.equityIRRAfterZakat!=null? fmtPct(c.equityIRRAfterZakat,2) : '—']);
      B1.push(['MOIC بعد تقدير الزكاة (تقديري)', c.MOICAfterZakat!=null? c.MOICAfterZakat.toFixed(2)+'x' : '—']);
      B1.push(['إجمالي الزكاة التقديرية على مدى العمر', Math.round(c.totalZakatEstimate||0)]);
    }
    if(d.vat && d.vat.enabled){
      B1.push(['معاملة ضريبة القيمة المضافة (VAT)', c.vatIsResidentialExempt? 'معفاة (استخدام سكني)' : 'خاضعة للنسبة الأساسية ('+fmtPct(d.vat.ratePct)+')']);
      if(c.vatIsResidentialExempt) B1.push(['إجمالي ضريبة المدخلات غير المستردة (تكلفة حقيقية)', Math.round(c.totalVatIrrecoverableCost||0)]);
      else B1.push(['إجمالي الضريبة المُقدَّرة على الإيراد (إفصاحي فقط)', Math.round(c.totalVatOnRevenueInfo||0)]);
    }
    B1.push(['التوصية', c.verdict==='good'?'قابلة للعرض':c.verdict==='warn'?'تحت المراجعة':'دون معايير القبول']);
    B1.push(['', '']);
    B1.push(['البند', 'المبلغ (ريال)'],'header');
    const rLand = B1.push(['قيمة الأرض (Land Cost)', Math.round(c.landCost||0)]);
    const rHard = B1.push(['التكلفة الإنشائية (Hard Cost)', Math.round(c.hardCost||0)]);
    const rTPC  = B1.push(['إجمالي تكلفة المشروع (TPC)', Math.round(c.TPC||0)]);
    const rSoft = B1.push(['رسوم ومصاريف الصندوق (Soft Costs)', 0]); // معادلة: TPC - أرض - إنشاء
    const rDebt = B1.push(['التمويل بالدين (Debt)', Math.round(c.debt||0)]);
    const rEq   = B1.push(['حقوق الملكية (Equity)', 0]); // معادلة: TPC - Debt
    const rDebtPct = B1.push(['نسبة الدين من التكلفة (Debt / TPC)', 0]); // معادلة
    const rEqPct   = B1.push(['نسبة حقوق الملكية من التكلفة (Equity / TPC)', 0]); // معادلة
    B1.push(['صافي الدخل التشغيلي (سنة 1 مستقر)', Math.round(c.stabilizedNOIyr1||0)]);
    B1.push(['إجمالي التوزيعات', Math.round(c.totalDistrib||0)]);
    B1.push(['', '']);
    B1.push(['مضاعفات الصندوق (Fund Multiples)', ''],'section');
    B1.push(['DPI (Distributions to Paid-In)', c.DPI.toFixed(2)+'x']);
    B1.push(['RVPI (Residual Value to Paid-In)', c.RVPI.toFixed(2)+'x']);
    B1.push(['TVPI (Total Value to Paid-In)', c.TVPI.toFixed(2)+'x']);

    const wsSummary = xlNewSheet(wb, 'الملخص', B1.rows, B1.kinds, { colWidths:[42,28] });
    // معادلات حقيقية قابلة لإعادة الحساب في Excel — تتحدّث تلقائياً لو عدّلت أي بند مصدري:
    xlSetFormula(wsSummary, rSoft, 2, `B${rTPC}-B${rLand}-B${rHard}`);
    xlSetFormula(wsSummary, rEq, 2, `B${rTPC}-B${rDebt}`);
    xlSetFormula(wsSummary, rDebtPct, 2, `B${rDebt}/B${rTPC}`, '0.0%');
    xlSetFormula(wsSummary, rEqPct, 2, `B${rEq}/B${rTPC}`, '0.0%');

    // التدفقات النقدية — مع صفوف معادلات IRR()/XIRR() حقيقية (تحقّق تقاطعي بمعادلات Excel أصلية،
    // بجانب رقم التطبيق الدقيق أعلى). XIRR تستخدم تواريخ فعلية (تاريخ إنشاء الفرصة + سنة لكل صف)
    // فتُعطي نفس منهجية IRR غير المنتظمة الزمنية التي قد يعتمدها التطبيق داخلياً.
    const baseDateStr = d.meta.createdAt || todayStr();
    const baseDate = new Date(baseDateStr+'T00:00:00');
    const B2 = xlRowsBuilder();
    B2.push(['السنة','التاريخ','تدفق المشروع (غير مرفوع)','تدفق حقوق الملكية'],'header');
    for(let i=0;i<yrs;i++){
      const dt = new Date(baseDate); dt.setFullYear(dt.getFullYear()+i);
      B2.push([i, dt, Math.round(c.projectCF[i]||0), Math.round(c.equityCF[i]||0)]);
    }
    const cfDataRows = 1 + yrs; // رأس الجدول + صفوف السنوات
    const irrRow = B2.push(['IRR() — تحقّق Excel (فترات سنوية منتظمة)', '', 0, 0],'note');
    const xirrRow = B2.push(['XIRR() — بالتواريخ الفعلية', '', 0, 0],'note');
    const wsCF = xlNewSheet(wb, 'التدفقات النقدية', B2.rows, B2.kinds, { colWidths:[8,14,26,26] });
    xlSetFormula(wsCF, irrRow, 3, `IRR(C2:C${cfDataRows})`, '0.0%');
    xlSetFormula(wsCF, irrRow, 4, `IRR(D2:D${cfDataRows})`, '0.0%');
    xlSetFormula(wsCF, xirrRow, 3, `XIRR(C2:C${cfDataRows},B2:B${cfDataRows})`, '0.0%');
    xlSetFormula(wsCF, xirrRow, 4, `XIRR(D2:D${cfDataRows},B2:B${cfDataRows})`, '0.0%');

    // ورقة قائمة الدخل (P&L) — تفصيل محاسبي مبسّط سنوي: إيراد إجمالي محتمل → خسارة إشغال → EGI →
    // مصاريف تشغيلية/أتعاب إدارة ملكية → NOI → فائدة الدين ورسوم الصندوق → صافي الدخل التشغيلي المحاسبي.
    // بدون سداد أصل الدين (بند ميزانية عمومية) وبدون جدول إهلاك رسمي (أداة قرار استثماري لا قوائم معتمدة).
    const B_PNL = xlRowsBuilder();
    B_PNL.push(['قائمة الدخل التقديرية السنوية (P&L)', ''],'title');
    B_PNL.push(['السنة','المرحلة','الإيراد الإجمالي المحتمل','خسارة الإشغال/الشغور','الإيراد الفعلي (EGI)','المصاريف التشغيلية','أتعاب إدارة الملكية','NOI',shariahLabels(d).costTerm,'رسوم الصندوق السنوية','صافي الدخل التشغيلي المحاسبي'],'header');
    c.pnlRows.forEach(r=>{
      B_PNL.push([r.yr, r.phase==='construction'?'إنشاء':'تشغيل', Math.round(r.revenue), -Math.round(r.vacancyLoss), Math.round(r.egi), -Math.round(r.opexAmt), -Math.round(r.propMgmtFeeAmt), Math.round(r.noi), -Math.round(r.interestExpense), -Math.round(r.fundFee), Math.round(r.netOperatingIncome)]);
    });
    const pnlTrancheRows = c.pnlRows.filter(r=>r.isExitYear && r.exitValue>0);
    if(pnlTrancheRows.length>1 && (c.isSubdivisionPhased || c.isOffPlanSale)){
      B_PNL.push(['', '']);
      B_PNL.push([c.isOffPlanSale? 'بنود دفعات البيع على الخارطة (لمرة واحدة لكل دفعة)' : 'بنود بيع شرائح تقسيم الأراضي (لمرة واحدة لكل شريحة)', ''],'section');
      B_PNL.push(['السنة','قيمة الشريحة','تكاليف التصرف','حصة سداد الدين','ربح/خسارة تقديرية'],'header');
      pnlTrancheRows.forEach(ex=>{
        B_PNL.push([ex.yr, Math.round(ex.exitValue), -Math.round(ex.exitCostsAmt), -Math.round(ex.debtPayoffAtExit), Math.round(ex.gainOnExit)]);
      });
    } else if(pnlTrancheRows.length){
      const pnlExit = pnlTrancheRows[pnlTrancheRows.length-1];
      B_PNL.push(['', '']);
      B_PNL.push(['بنود الخروج/التصرف لمرة واحدة (سنة '+pnlExit.yr+')', ''],'section');
      B_PNL.push(['قيمة الخروج/التصرف الإجمالية', Math.round(pnlExit.exitValue)]);
      B_PNL.push(['تكاليف التصرف (سمسرة/قانونية/RETT/رسوم)', -Math.round(pnlExit.exitCostsAmt)]);
      B_PNL.push(['سداد رصيد الدين وقت الخروج', -Math.round(pnlExit.debtPayoffAtExit)]);
      B_PNL.push(['ربح/خسارة رأسمالية تقديرية (مقابل TPC)', Math.round(pnlExit.gainOnExit)]);
    }
    xlNewSheet(wb, 'قائمة الدخل', B_PNL.rows, B_PNL.kinds, { colWidths:[8,10,20,18,18,18,18,18,16,16,22], landscape:true });

    // ورقة المدخلات والافتراضات — كل مدخل رئيسي في مكان واحد، بدل تكراره داخل معادلات متفرقة.
    // نتتبّع أرقام صفوف هيكل حقوق الملكية والمدة عشان نربطها بمعادلات ورقة "تدفقات التوزيعات" التالية.
    const B3 = xlRowsBuilder();
    B3.push(['المدخلات والافتراضات الرئيسية', ''],'title');
    B3.push(['البند', 'القيمة'],'header');
    B3.push(['مساحة الأرض (م²)', d.land.area]);
    B3.push(['سعر الأرض (ر.س/م²)', d.land.price]);
    B3.push(['معامل البناء (FAR)', d.land.far]);
    if(d.financing.shariahStructure!=='تقليدي (فائدة تقليدية)') B3.push(['الهيكل الشرعي للتمويل (وصفي — نفس التدفقات النقدية)', d.financing.shariahStructure]);
    B3.push(['نسبة LTC (تمويل بالدين)', d.financing.ltc]);
    B3.push(['هامش التمويل فوق SAIBOR', d.financing.margin]);
    B3.push(['SAIBOR', d.financing.saibor]);
    B3.push(['مدة التمويل (سنوات)', d.financing.tenor]);
    B3.push(['نمط السداد (شكل القرض)', d.financing.amortType==='amortizing'?'استهلاك كامل':d.financing.amortType==='partial_amort_balloon'?'استهلاك جزئي + بالون':'فوائد فقط ثم بالون كامل']);
    if(d.development.constructionYears>0 && d.financing.ltc>0 && d.meta.oppType!=='landbank') B3.push(['فائدة فترة الإنشاء', d.financing.interestDuringConstruction==='capitalized'?'مُرسملة على رصيد القرض':'نقدية من حقوق الملكية']);
    if((c.balloonBalanceAtExit||0)>1) B3.push(['رصيد الدفعة الختامية (Balloon) عند الخروج', Math.round(c.balloonBalanceAtExit)]);
    if(d.meta.oppType==='development'){
      B3.push(['سعر البيع (ر.س/م²)', d.development.salePrice]);
      B3.push(['تكلفة البناء (ر.س/م²)', d.development.buildCost]);
      B3.push(['مدة الإنشاء (سنوات)', d.development.constructionYears]);
      B3.push(['معدل الرسملة عند الخروج (Exit Cap Rate)', d.development.exitCapRate]);
      if(c.isSubdivisionPhased){
        B3.push(['نمط بيع تقسيم الأراضي', 'بيع على مراحل — امتصاص تدريجي']);
        B3.push(['عدد شرائح الامتصاص', d.subdivision.absorptionYears]);
        B3.push(['منحنى الامتصاص', d.subdivision.curve==='front_loaded'?'أسرع في البداية':d.subdivision.curve==='back_loaded'?'أبطأ في البداية':'متساوٍ كل سنة']);
        B3.push(['تصاعد سعر البيع بين الشرائح (سنوياً)', d.subdivision.priceEscalationAnnual]);
        B3.push(['سداد الدين', 'تحرير رهن تناسبي مع كل شريحة مباعة (بدل أنماط السداد المعتادة)']);
      }
      if(c.isOffPlanSale){
        B3.push(['نمط البيع', 'بيع على الخارطة (نظام وافي) — 100% من الوحدات على مراحل الإنشاء']);
        B3.push(['منحنى تحصيل الدفعات', d.strategy.offPlanSale.curve==='front_loaded'?'أسرع في البداية':d.strategy.offPlanSale.curve==='back_loaded'?'أبطأ في البداية':'متساوٍ كل سنة إنشاء']);
        B3.push(['تأخير تحرير الضمان (سنوات)', d.strategy.offPlanSale.escrowLagYears]);
        B3.push(['تصاعد سعر البيع بين الدفعات (سنوياً)', d.strategy.offPlanSale.priceEscalationAnnual]);
        B3.push(['الحد الأدنى النظامي لنسبة البيع المسبق', d.strategy.offPlanSale.preSalePctThreshold]);
        B3.push(['نسبة البيع المسبق الفعلية المُحقَّقة', d.criteria.preSaleActual]);
        B3.push(['سداد الدين', 'تحرير رهن تناسبي مع كل دفعة مُحصَّلة (بدل أنماط السداد المعتادة)']);
      }
    }
    if(d.meta.oppType==='income'){
      B3.push(['الإيجار (ر.س/م²/سنة)', d.income.rent]);
      B3.push(['نسبة الإشغال', d.income.occupancy]);
      B3.push(['نسبة المصاريف التشغيلية (OPEX)', d.income.opex]);
      if(c.applySalePctToIncome){
        B3.push(['استراتيجية مختلطة (بيع جزئي + إيجار)', 'مُفعَّلة']);
        B3.push(['نسبة البيع', d.strategy.salePct]);
        B3.push(['سعر بيع الجزء المُباع (ر.س/م²)', d.development.salePrice]);
      }
    }
    if(d.meta.oppType==='landbank'){
      if((d.landbank.interimAnnualIncome||0)>0) B3.push(['دخل تأجيري مؤقت سنوي خلال الاحتفاظ', d.landbank.interimAnnualIncome]);
      B3.push(['رسوم الأراضي البيضاء', d.landbank.whiteLandFeeExempt? 'معفاة' : fmtPct(d.landbank.whiteLandFeePct,2)+' سنوياً من قيمة الأرض']);
    }
    if(c.isDirectSaleSplit){
      B3.push(['البيع المباشر — مشترون بتمويل بنكي', fmtPct(d.strategy.directSale.bankFinancedPct)]);
      B3.push(['تأخير تحصيل حصة التمويل البنكي', d.strategy.directSale.collectionLagYears+' سنة (حتى سنة '+c.directSaleDeferredYear+')']);
    }
    if(d.zakat && d.zakat.enabled){
      B3.push(['تقدير أثر الزكاة (نسبة سنوية تقديرية)', d.zakat.ratePct]);
    }
    if(d.vat && d.vat.enabled){
      B3.push(['ضريبة القيمة المضافة — المعاملة', c.vatIsResidentialExempt? 'معفاة (استخدام سكني)' : 'خاضعة للنسبة الأساسية']);
      B3.push(['ضريبة القيمة المضافة — النسبة الأساسية', d.vat.ratePct]);
    }
    B3.push(['', '']);
    B3.push(['ملخص الأرض والبناء (Land & Building Summary)', ''],'section');
    B3.push(['حق البناء الإجمالي GFA (م²)', Math.round(c.gfa||0)]);
    B3.push(['البصمة (Footprint, م²)', Math.round(c.footprint||0)]);
    B3.push(['عدد الأدوار اللازمة', c.floorsNeeded||0]);
    B3.push(['الارتفاع الإجمالي (م)', +(c.buildingHeight||0).toFixed(1)]);
    B3.push(['معامل الموقع المجمّع (Site Factor)', +(c.siteFactor||1).toFixed(3)]);
    B3.push(['المعامل المركّب الكلي (Master Multiplier)', +(c.masterMultiplier||1).toFixed(3)]);
    if((c.heightPremiumMult||1)>1 && d.meta.oppType!=='landbank') B3.push(['علاوة تكلفة ارتفاع الدور (فوق المرجع 3.6م)', c.heightPremiumMult-1]);
    if((c.basementCostAmt||0)>0){
      B3.push(['عدد مستويات البدرومات', c.basementLevels]);
      B3.push(['إجمالي مساحة البدرومات (م²)', Math.round(c.basementArea||0)]);
      B3.push(['علاوة تكلفة البدرومات (متوسطة على كل المستويات)', c.basementPremiumAvgPct||0]);
      B3.push(['إجمالي تكلفة البدرومات (ر.س)', Math.round(c.basementCostAmt||0)]);
    }
    B3.push(['', '']);
    B3.push(['بناء تكلفة رأس المال WACC (CAPM Build-up)', ''],'section');
    B3.push(['معدل العائد الخالي من المخاطر (Rf)', d.wacc.rf]);
    B3.push(['بيتا (Beta)', d.wacc.beta]);
    B3.push(['علاوة مخاطر السوق (MRP)', d.wacc.mrp]);
    B3.push(['علاوة مخاطر الدولة (CRP)', d.wacc.crp]);
    B3.push(['علاوة مخاطر خاصة (SP)', d.wacc.sp]);
    B3.push(['ألفا (تعديل إضافي)', d.wacc.alpha]);
    B3.push(['🎯 تكلفة حقوق الملكية (Ke)', +(c.Ke||0).toFixed(4)]);
    B3.push(['🎯 تكلفة الدين الفعلية (Kd)', +(c.Kd||0).toFixed(4)]);
    B3.push(['🎯 تكلفة رأس المال المرجّح (WACC)', +(c.WACC||0).toFixed(4)]);
    B3.push(['', '']);
    B3.push(['هيكل حقوق الملكية ومدة الصندوق (Equity Structure)', ''],'section');
    const rYears = B3.push(['مدة الصندوق الإجمالية (سنوات)', c.totalYears]);
    const rHurdle = B3.push(['هيكل حقوق الملكية — Hurdle (Pref)', d.economics.hurdle]);
    const rCarry = B3.push(['هيكل حقوق الملكية — Carry', d.economics.carry]);
    const rLpShare = B3.push(['حصة المستثمرين الإضافية من Carry Pool (LP Share)', d.economics.lpShare]);
    const rGpShare = B3.push(['حصة مدير الصندوق من Carry Pool (GP Share)', d.economics.gpShare]);
    const rDevShare = B3.push(['حصة المطور من Carry Pool (Developer Share)', d.economics.devShare]);

    const wsInputs = xlNewSheet(wb, 'المدخلات والافتراضات', B3.rows, B3.kinds, { colWidths:[46,22] });

    // تدفقات التوزيعات — معادلات Excel حية تُعيد بناء نفس منطق التدفقات المُستخدَم في التطبيق
    // (ROC → Pref → GP Catch-up → التوزيع المتبقي LP/Carry) خطوة بخطوة، بدل أرقام جامدة.
    const B4 = xlRowsBuilder();
    B4.push(['تدفقات التوزيعات — معادلات حية (Distribution Waterfall)', ''],'title');
    B4.push(['البند', 'المبلغ (ريال)'],'header');
    const rPIC = B4.push(['رأس المال المستثمر (PIC = Equity)', 0]);
    const rTotDist = B4.push(['إجمالي التوزيعات (من ورقة التدفقات النقدية)', 0]);
    const rROC = B4.push(['١. عودة رأس المال (ROC)', 0]);
    const rRem1 = B4.push(['المتبقي بعد ROC', 0]);
    const rPrefTarget = B4.push(['مستهدف العائد التفضيلي (Pref Target)', 0]);
    const rPref = B4.push(['٢. العائد التفضيلي (Pref)', 0]);
    const rRem2 = B4.push(['المتبقي بعد Pref', 0]);
    const rCatchupTarget = B4.push(['مستهدف اللحاق (Catch-up Target)', 0]);
    const rCatchup = B4.push(['٣. اللحاق (GP Catch-up)', 0]);
    const rRem3 = B4.push(['المتبقي بعد Catch-up (يُقسَّم LP/Carry)', 0]);
    const rLpStd = B4.push(['نصيب LP القياسي من المتبقي', 0]);
    const rCarryPool = B4.push(['مجمّع الـ Carry', 0]);
    const rLpBonus = B4.push(['↳ حصة المستثمر الإضافية (LP Bonus)', 0]);
    const rGpMgr = B4.push(['↳ حصة مدير الصندوق (GP)', 0]);
    const rDevProm = B4.push(['↳ حصة المطور (Developer Promote)', 0]);
    const rLpTotal = B4.push(['🎯 إجمالي حصة LP (المستثمرين)', 0]);
    const rGpTotal = B4.push(['🎯 إجمالي حصة GP (مدير الصندوق)', 0]);
    const rDevTotal = B4.push(['🎯 إجمالي حصة المطور (Developer Promote)', 0]);
    const rCheckSum = B4.push(['✅ تدقيق: مجموع LP+GP+المطور (لازم يساوي إجمالي التوزيعات)', 0]);

    const wsWf = xlNewSheet(wb, 'تدفقات التوزيعات', B4.rows, B4.kinds, { colWidths:[46,22] });
    const setWf = (row, formula, numFmt)=> xlSetFormula(wsWf, row, 2, formula, numFmt);
    const IN = (r)=>`'المدخلات والافتراضات'!B${r}`;
    const SUM_REF = `'الملخص'!B${rEq}`;
    const CF_RANGE = `'التدفقات النقدية'!D2:D${cfDataRows}`;
    setWf(rPIC, SUM_REF);
    setWf(rTotDist, `SUMIF(${CF_RANGE},">0")`);
    setWf(rROC, `MIN(B${rPIC},B${rTotDist})`);
    setWf(rRem1, `B${rTotDist}-B${rROC}`);
    setWf(rPrefTarget, `B${rPIC}*(POWER(1+${IN(rHurdle)},${IN(rYears)})-1)`);
    setWf(rPref, `MIN(B${rRem1},MAX(0,B${rPrefTarget}))`);
    setWf(rRem2, `B${rRem1}-B${rPref}`);
    setWf(rCatchupTarget, `IF(B${rRem2}>0,(${IN(rCarry)}/(1-${IN(rCarry)}))*B${rPref},0)`);
    setWf(rCatchup, `MIN(B${rRem2},MAX(0,B${rCatchupTarget}))`);
    setWf(rRem3, `B${rRem2}-B${rCatchup}`);
    setWf(rLpStd, `(1-${IN(rCarry)})*B${rRem3}`);
    setWf(rCarryPool, `${IN(rCarry)}*B${rRem3}`);
    setWf(rLpBonus, `${IN(rLpShare)}*B${rCarryPool}`);
    setWf(rGpMgr, `${IN(rGpShare)}*B${rCarryPool}`);
    setWf(rDevProm, `${IN(rDevShare)}*B${rCarryPool}`);
    setWf(rLpTotal, `B${rROC}+B${rPref}+B${rLpStd}+B${rLpBonus}`);
    setWf(rGpTotal, `B${rCatchup}+B${rGpMgr}`);
    setWf(rDevTotal, `B${rDevProm}`);
    setWf(rCheckSum, `B${rLpTotal}+B${rGpTotal}+B${rDevTotal}-B${rTotDist}`, '#,##0;(#,##0);"-"');

    if(d.constructionFinancing){
      const cfin = d.constructionFinancing;
      const B5 = xlRowsBuilder();
      B5.push(['التمويل الفعلي — على تكلفة الإنشاء فقط', ''],'title');
      if(cfin.note) B5.push([cfin.note, ''],'note');
      B5.push(['', '']);
      B5.push(['البند', 'المبلغ/النسبة'],'header');
      B5.push(['إجمالي التكلفة الإنشائية (تسليم مفتاح، شامل عمولة المقاول)', Math.round(cfin.fullConstructionCost||0)]);
      B5.push(['إجمالي قابل للتمويل (إنشاء + أتعاب مطوّر + رسوم)', Math.round(cfin.totalFundable||0)]);
      B5.push([`القرض البنكي (${Math.round((cfin.ltcPct||0)*100)}% LTC)`, Math.round(cfin.bankLoan||0)]);
      B5.push(['النقد المطلوب من المالك/المستثمرين', Math.round(cfin.cashRequiredFromOwnerOrInvestors||0)]);
      B5.push(['DSCR على تمويل الإنشاء', (cfin.dscr||0).toFixed(2)+'x']);
      B5.push(['العائد النقدي السنوي (Cash-on-Cash)', fmtPct(cfin.cashOnCashYieldPct,1)]);
      if(cfin.ownerActualIRR!=null) B5.push(['Owner Actual Equity IRR (10 سنوات، بدون بيع)', fmtPct(cfin.ownerActualIRR,1)]);
      if(cfin.ownerActualMOIC!=null) B5.push(['Owner Actual MOIC', cfin.ownerActualMOIC.toFixed(2)+'x']);
      B5.push(['قيمة الأرض (للعلم فقط، غير مموَّلة)', Math.round(cfin.landValueInformationalOnly||0)]);
      B5.push(['', '']);
      if(cfin.sourceFile) B5.push(['المرجع الرسمي للمعادلات الكاملة', cfin.sourceFile],'note');
      xlNewSheet(wb, 'التمويل الفعلي', B5.rows, B5.kinds, { colWidths:[50,28] });
    }

    // ورقة معايير القبول الاستثماري — نفس منطق IC Checklist المعروض في المذكرة، مع فجوة كل معيار وتوصية التصحيح.
    const B6 = xlRowsBuilder();
    B6.push(['معايير القبول الاستثماري (IC Checklist)', '', '', '', ''],'title');
    B6.push(['المؤشر', 'القيمة الحالية', 'الحد الأدنى المطلوب', 'الحكم', 'ملاحظة'],'header');
    c.checks.forEach(chk=>{
      if(chk.skip){ B6.push([chk.k, '—', '—', T('لا ينطبق','N/A'), T('غير ذي صلة بنوع هذه الفرصة','Not applicable to this opportunity type')]); return; }
      if(chk.v==null || !isFinite(chk.v)){ B6.push([chk.k, '—', chk.fmt==='pct'?fmtPct(chk.min):chk.min.toFixed(2)+'×', T('لا يوجد بيانات','No data'), '']); return; }
      const valStr = chk.fmt==='pct'? fmtPct(chk.v) : chk.v.toFixed(2)+'×';
      const minStr = chk.fmt==='pct'? fmtPct(chk.min) : chk.min.toFixed(2)+'×';
      const pass = chk.v>=chk.min;
      const gapStr = pass? '' : (chk.fmt==='pct'? ((chk.min-chk.v)*100).toFixed(1)+' '+T('نقطة دون الحد الأدنى','pts below minimum') : (chk.min-chk.v).toFixed(2)+'× '+T('دون الحد الأدنى','below minimum'));
      B6.push([chk.k, valStr, minStr, pass? '✅ '+T('مستوفى','Met') : '❌ '+T('دون الهدف','Below Target'), gapStr]);
    });
    B6.push(['', '', '', '', '']);
    B6.push([T('عدد المعايير القابلة للتطبيق','Applicable criteria'), c.applicable, '', '', ''],'note');
    B6.push([T('عدد المعايير المستوفاة','Criteria met'), c.passCount, '', '', ''],'note');
    B6.push([T('عدد المعايير دون الهدف','Criteria below target'), c.failCount, '', '', ''],'note');
    B6.push([T('التوصية الإجمالية','Overall verdict'), c.verdict==='good'?T('قابلة للعرض على لجنة الاستثمار','Ready to present'):c.verdict==='warn'?T('تحت المراجعة','Under review'):T('دون معايير القبول','Below acceptance standards'), '', '', ''],'note');
    xlNewSheet(wb, 'معايير القبول', B6.rows, B6.kinds, { colWidths:[24,18,22,18,38] });

    // ورقة توصيات لجنة الاستثمار التفصيلية — نفس نص icRecommendations() المعروض في المذكرة.
    const recs = icRecommendations(d, c);
    if(recs.length){
      const B7 = xlRowsBuilder();
      B7.push(['توصيات لجنة الاستثمار التفصيلية (Detailed IC Recommendations)', '', '', ''],'title');
      B7.push(['المؤشر','الفجوة','الإجراء المقترح',''],'header');
      recs.forEach(r=> B7.push([r.k, r.gapStr, r.action, '']));
      xlNewSheet(wb, 'توصيات التصحيح', B7.rows, B7.kinds, { colWidths:[18,22,90,6] });
    }

    // ورقة نقاط القوة ونقاط التفاوض — نفس محرك dealStrengthsAndNegotiationPoints() المعروض في المذكرة.
    const snPoints = dealStrengthsAndNegotiationPoints(d, c);
    const B_SN = xlRowsBuilder();
    B_SN.push(['نقاط القوة ونقاط التفاوض (Strengths & Negotiation Points)', ''],'title');
    B_SN.push(['نقاط القوة (Strengths)', ''],'section');
    snPoints.strengths.forEach(s=> B_SN.push([s, '']));
    B_SN.push(['', '']);
    B_SN.push(['نقاط للتفاوض (Negotiation Points)', ''],'section');
    snPoints.negotiations.forEach(s=> B_SN.push([s, '']));
    xlNewSheet(wb, 'القوة والتفاوض', B_SN.rows, B_SN.kinds, { colWidths:[100,6] });

    // ورقة ملخص الرسوم — تفصيل رسوم الصندوق (Fund-Side) ورسوم المستثمر (Investor-Side).
    const B8 = xlRowsBuilder();
    B8.push(['إجمالي الرسوم (Fee Summary)', ''],'title');
    B8.push(['البند', 'المبلغ (ريال)'],'header');
    B8.push(['رسوم ثابتة عند الإنشاء (CMA/Due Diligence/Valuation)', Math.round(c.oneTimeFixed||0)]);
    B8.push(['رسوم الهيكلة (Structuring Fee)', Math.round(c.structuringFee||0)]);
    B8.push(['رسوم الاستحواذ (Acquisition Fee)', Math.round(c.acquisitionFee||0)]);
    B8.push(['رسوم الترتيب البنكي (Arrangement Fee)', Math.round(c.arrangementFee||0)]);
    B8.push(['رسوم إدارة الصندوق التراكمية (Management Fee)', Math.round(c.mgmtFeeTotal||0)]);
    B8.push(['رسوم إدارة الأصول التراكمية (Asset Management Fee)', Math.round(c.assetMgmtTotal||0)]);
    B8.push(['رسوم تنظيمية/تدقيق/أمين حفظ تراكمية (Reg/Audit/Custodian)', Math.round(c.regAuditCustodianTotal||0)]);
    B8.push(['🎯 إجمالي رسوم الصندوق (Fund-Side Fees)', Math.round(c.fundSideFees||0)]);
    B8.push(['رسوم الاشتراك — جانب المستثمر (Subscription Fee)', Math.round(c.investorSideFees||0)]);
    B8.push(['نسبة إجمالي رسوم الصندوق من TPC', fmtPct(c.feesPctOfTPC,2)]);
    if((c.totalEjarFee||0)>0) B8.push(['رسوم منصة "إيجار" (إجمالي مدة الاحتفاظ)', Math.round(c.totalEjarFee)]);
    if((c.totalInsurance||0)>0) B8.push(['تأمين الأصل (إجمالي مدة الاحتفاظ)', Math.round(c.totalInsurance)]);
    B8.push(['', '']);
    B8.push(['جسر العائد — أثر الرافعة المالية ورسوم الصندوق (Return Bridge)', ''],'section');
    (()=>{ const rb = returnBridgeRows(d);
      B8.push(['Project IRR (غير مرفوع / Unlevered)', fmtPct(rb.projectIRR,2)]);
      B8.push(['+ أثر الرافعة المالية (Leverage Effect)', fmtPct(rb.leverageEffect,2)]);
      B8.push(['🎯 = Equity IRR قبل رسوم الصندوق (إجمالي)', fmtPct(rb.equityIRRGrossOfFees,2)]);
      B8.push(['− أثر رسوم الصندوق (Fee Drag)', fmtPct(rb.feeDrag,2)]);
      B8.push(['🎯 = Equity IRR الصافي (كما هو مُعتمَد)', fmtPct(rb.equityIRRNet,2)]);
      B8.push(['MOIC قبل رسوم الصندوق / أثر الرسوم / الصافي', `${rb.moicGrossOfFees.toFixed(2)}× / ${rb.feeDragMOIC.toFixed(2)}× / ${rb.moicNet.toFixed(2)}×`]);
    })();
    xlNewSheet(wb, 'ملخص الرسوم', B8.rows, B8.kinds, { colWidths:[50,24] });

    // ورقة السيناريوهات والحساسية — نفس منطق scenarioCompareRows() و sensitivityRows() المعروض في المذكرة.
    const B9 = xlRowsBuilder();
    B9.push(['مقارنة السيناريوهات (Scenario Comparison)', '', '', '', ''],'title');
    B9.push(['السيناريو', 'Equity IRR', 'NPV المشروع', 'MOIC', 'الحكم'],'header');
    scenarioCompareRows(d).forEach(s=>{
      B9.push([s.label.replace(/[🔴🔵🟢]\s*/g,''), fmtPct(s.irr,2), Math.round(s.npv||0), s.moic.toFixed(2)+'×', s.verdict==='good'?'🟢 جيد':s.verdict==='warn'?'🟡 تحت المراجعة':'🔴 دون المعايير']);
    });
    B9.push(['', '', '', '', '']);
    B9.push([T('تحليل حساسية Equity IRR — (± تغيير في كل متغير)','Equity IRR Sensitivity — (± change in each variable)'), '', '', '', ''],'section');
    B9.push([T('المتغيّر','Variable'), T('سلبي (Down)','Down'), T('الأساسي (Base)','Base'), T('إيجابي (Up)','Up'), ''],'header');
    sensitivityRows(d).forEach(row=>{
      B9.push([row.label, fmtPct(row.down,2), fmtPct(row.base,2), fmtPct(row.up,2), '']);
    });
    xlNewSheet(wb, 'السيناريوهات والحساسية', B9.rows, B9.kinds, { colWidths:[42,18,18,18,14], landscape:true });

    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], { type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${rec.id}.xlsx`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(()=>URL.revokeObjectURL(url), 8000);
  }catch(e){
    alert('تعذّر تصدير ملف Excel من داخل المتصفح: '+e.message+'\nافتح رابط الأداة مباشرة في تبويب متصفح جديد (وليس داخل نافذة المعاينة) ثم أعد المحاولة.');
  }
}

/* تصدير سجل المستثمرين والصناديق — ملف إكسل بشيتات بيانات خام (Investors/Funds/Commitments/
   CapitalCalls/Distributions) بمعرّفات مستقلة قابلة للربط المباشر في Power BI/Excel Data Model،
   بالإضافة إلى شيت "دفتر المستثمرين" الذي يحتسب Committed/Paid-in/Unfunded/التوزيعات التراكمية/DPI
   بمعادلات SUMIFS حقيقية تشير لشيتات البيانات الخام مباشرة (وليست أرقاماً جامدة) — أي تعديل يدوي على
   شيتات البيانات الخام (مثلاً تصحيح حالة نداء رأسمال) ينعكس تلقائياً على شيت الدفتر عند إعادة الحساب. */
async function exportInvestorLedgerExcel(){
  try{
    const wb = new ExcelJS.Workbook();
    wb.creator = 'مستكشف الفرص العقارية — أوبال';
    wb.calcProperties = { fullCalcOnLoad:true };

    // ---- شيت المستثمرون (بيانات خام) ----
    const BI = xlRowsBuilder();
    BI.push(['المستثمرون (Investors)','','','',''],'title');
    BI.push(['معرّف المستثمر','الاسم','الفئة','البريد الإلكتروني','الهاتف'],'header');
    const investorRowByOId = {};
    STORE.investors.forEach(inv=>{
      const rn = BI.push([inv.id, inv.data.name||'', inv.data.investorClass||'', inv.data.email||'', inv.data.phone||'']);
      investorRowByOId[inv.id] = rn;
    });
    xlNewSheet(wb, 'المستثمرون', BI.rows, BI.kinds, { colWidths:[16,26,26,26,16] });

    // ---- شيت الصناديق (بيانات خام) ----
    const BF = xlRowsBuilder();
    BF.push(['الصناديق (Funds)','','','','',''],'title');
    BF.push(['معرّف الصندوق','الاسم','النوع','سنة التأسيس','الحجم المستهدف','الحالة'],'header');
    STORE.funds.forEach(f=>{
      BF.push([f.id, f.data.name||'', f.data.fundType||'', f.data.vintageYear||'', n(f.data.targetSize), f.data.status||'']);
    });
    xlNewSheet(wb, 'الصناديق', BF.rows, BF.kinds, { colWidths:[16,26,20,14,18,16] });

    // ---- شيت الالتزامات (Investor↔Fund Commitments) ----
    // أعمدة "نوع المساهمة"/"وصف المساهمة العينية" مُضافة في النهاية (وليس بينها وبين المبلغ)
    // عمداً — حتى تبقى معادلات SUMIFS في شيت "دفتر المستثمرين" أدناه المشيرة لعمودي C/D
    // (المستثمر/المبلغ) صحيحة بلا أي تغيير (نوع مساهمة الالتزام).
    // عمود "عكس لسجل" (المرحلة السادسة، دفتر مُرحَّل posted/locked/reversal) مُضاف في آخر كل شيت
    // من الثلاثة أدناه — بعد كل الأعمدة القائمة، لا بينها — لنفس السبب المذكور أعلاه بالضبط: أي
    // SUMIFS يشير لعمود بحرفه (D/C في الالتزامات، F/C/G في نداءات رأس المال، E/C/G في
    // التوزيعات) يبقى صحيحاً بلا أي تغيير لأن الإضافة لا تُزحزح شيئاً قبلها.
    const BC = xlRowsBuilder();
    BC.push(['الالتزامات الرأسمالية (Commitments)','','','','','','',''],'title');
    BC.push(['معرّف الالتزام','معرّف الصندوق','معرّف المستثمر','المبلغ','تاريخ الالتزام','نوع المساهمة (Cash/In-Kind)','وصف المساهمة العينية','عكس لسجل (Reversal Of)'],'header');
    STORE.commitments.forEach(c=>{
      BC.push([c.id, c.data.fundId||'', c.data.investorId||'', n(c.data.commitmentAmount), c.data.dateCommitted||'', c.data.contributionType==='in_kind'?'In-Kind':'Cash', c.data.inKindDescription||'', c.data.reversalOfId||'']);
    });
    xlNewSheet(wb, 'الالتزامات', BC.rows, BC.kinds, { colWidths:[16,16,16,20,16,20,30,20] });

    // ---- شيت نداءات رأس المال (بتواريخ فعلية وحالة — status: pending|paid|waived) ----
    const BCC = xlRowsBuilder();
    BCC.push(['نداءات رأس المال (Capital Calls)','','','','','','','',''],'title');
    BCC.push(['معرّف النداء','معرّف الصندوق','معرّف المستثمر','رقم النداء','تاريخ النداء','المبلغ','الحالة (pending/approved/paid/waived)','مصدر النداء','عكس لسجل (Reversal Of)'],'header');
    STORE.capitalCalls.forEach(c=>{
      BCC.push([c.id, c.data.fundId||'', c.data.investorId||'', c.data.callNumber||'', c.data.callDate||'', n(c.data.amount), c.data.status||'', c.data.linkedCommitmentId?'Auto (In-Kind Transfer)':'Manual', c.data.reversalOfId||'']);
    });
    xlNewSheet(wb, 'نداءات رأس المال', BCC.rows, BCC.kinds, { colWidths:[14,16,16,10,16,18,22,24,20] });

    // ---- شيت التوزيعات (بتواريخ فعلية وحالة — status: declared|paid) ----
    const BD = xlRowsBuilder();
    BD.push(['التوزيعات (Distributions)','','','','','','',''],'title');
    BD.push(['معرّف التوزيعة','معرّف الصندوق','معرّف المستثمر','تاريخ التوزيع','المبلغ','النوع','الحالة (declared/approved/paid)','عكس لسجل (Reversal Of)'],'header');
    STORE.distributions.forEach(d=>{
      BD.push([d.id, d.data.fundId||'', d.data.investorId||'', d.data.distDate||'', n(d.data.amount), d.data.type||'', d.data.status||'', d.data.reversalOfId||'']);
    });
    xlNewSheet(wb, 'التوزيعات', BD.rows, BD.kinds, { colWidths:[14,16,16,16,18,26,20,20] });

    // ---- سجل التدقيق (Audit Trail) — إنشاء/تعديل تلقائي فقط، لا تعديل يدوي ----
    const BT = xlRowsBuilder();
    BT.push(['سجل التدقيق (Audit Trail — Transactions)','','','','',''],'title');
    BT.push(['معرّف المعاملة','النوع','المعرّف المرتبط','الصندوق','المستثمر','المبلغ','الإجراء','بواسطة','الطابع الزمني'],'header');
    STORE.transactions.slice().sort((a,b)=> (a.data.at||'')<(b.data.at||'')?1:-1).forEach(t=>{
      BT.push([t.id, t.data.type||'', t.data.relatedId||'', t.data.fundId||'', t.data.investorId||'', n(t.data.amount), t.data.action||'', t.data.by||'', t.data.at||'']);
    });
    xlNewSheet(wb, 'سجل التدقيق', BT.rows, BT.kinds, { colWidths:[14,14,14,14,14,16,10,20,20], landscape:true });

    // ---- دفتر المستثمرين (Investor Ledger) — معادلات SUMIFS حقيقية تشير لشيتات البيانات الخام أعلاه ----
    const BL = xlRowsBuilder();
    BL.push(['دفتر المستثمرين (Investor Ledger) — Committed / Paid-in / Unfunded / Cumulative Distributions / DPI','','','','','','','','',''],'title');
    BL.push(['معرّف المستثمر','الاسم','الفئة','الالتزام الكلي (Committed)','المسدَّد (Paid-in)','غير المسحوب (Unfunded)','التوزيعات التراكمية','DPI','منها عيني (In-Kind)','منها نقدي (Cash)'],'header');
    const ledgerStartRow = BL.rows.length+1;
    STORE.investors.forEach(inv=>{
      BL.push([inv.id, inv.data.name||'', inv.data.investorClass||'', 0, 0, 0, 0, 0, 0, 0]);
    });
    const wsLedger = xlNewSheet(wb, 'دفتر المستثمرين', BL.rows, BL.kinds, { colWidths:[16,26,24,20,20,20,20,12,18,18] });
    STORE.investors.forEach((inv,i)=>{
      const r = ledgerStartRow+i;
      const idCellRef = `$A${r}`;
      xlSetFormula(wsLedger, r, 4, `SUMIFS('الالتزامات'!$D:$D,'الالتزامات'!$C:$C,${idCellRef})`);
      xlSetFormula(wsLedger, r, 5, `SUMIFS('نداءات رأس المال'!$F:$F,'نداءات رأس المال'!$C:$C,${idCellRef},'نداءات رأس المال'!$G:$G,"paid")`);
      xlSetFormula(wsLedger, r, 6, `MAX(0,D${r}-E${r})`);
      xlSetFormula(wsLedger, r, 7, `SUMIFS('التوزيعات'!$E:$E,'التوزيعات'!$C:$C,${idCellRef},'التوزيعات'!$G:$G,"paid")`);
      xlSetFormula(wsLedger, r, 8, `IFERROR(G${r}/E${r},0)`, '0.00"×";;"-"');
      // منها عيني/نقدي — تُشير لعمود F الجديد في شيت "الالتزامات" (نوع المساهمة)
      xlSetFormula(wsLedger, r, 9, `SUMIFS('الالتزامات'!$D:$D,'الالتزامات'!$C:$C,${idCellRef},'الالتزامات'!$F:$F,"In-Kind")`);
      xlSetFormula(wsLedger, r, 10, `SUMIFS('الالتزامات'!$D:$D,'الالتزامات'!$C:$C,${idCellRef},'الالتزامات'!$F:$F,"Cash")`);
    });

    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], { type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `investor-ledger-${todayStr()}.xlsx`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(()=>URL.revokeObjectURL(url), 8000);
  }catch(e){
    alert('تعذّر تصدير سجل المستثمرين: '+e.message+'\nافتح رابط الأداة مباشرة في تبويب متصفح جديد (وليس داخل نافذة المعاينة) ثم أعد المحاولة.');
  }
}

function exportOpportunityPptx(id){
  const rec = opportunities.find(o=>o.id===id);
  if(!rec) return;
  const d = withDefaults(rec.data), c = compute(d);
  if(metricGuard(d,c)){ alert(T('لا يمكن تصدير هذه الفرصة: مدخلاتها غير صالحة أو ناقصة. صحّحها أولًا.','This opportunity cannot be exported: its inputs are invalid or incomplete. Correct them first.')); return; }
  // خلية جدول موحَّدة لهذا التصدير (نفس الإصلاح المطبَّق في ic-presentation.js): pptxgenjs
  // لا يُطبِّق rtlMode المضبوط على مستوى addTable على أي خلية فعلياً — تأكَّد هذا بفحص XML
  // الناتج مباشرةً — لذا يجب ضبط rtlMode وfontFace صراحة داخل خيارات كل خلية على حدة.
  const pcell = (text, extra)=> ({ text: xlCleanText(String(text==null?'':text)), options: Object.assign({ rtlMode:true, fontFace:'Sakkal Majalla' }, extra||{}) });
  try{
    const Ctor = window.PptxGenJS || (window.pptxgenjs && window.pptxgenjs.default);
    const pres = new Ctor();
    pres.defineLayout({ name:'WIDE', width:13.33, height:7.5 });
    pres.layout = 'WIDE';
    pres.theme = { headFontFace:'Sakkal Majalla', bodyFontFace:'Sakkal Majalla' };
    pres.rtlMode = true;

    const s1 = pres.addSlide();
    s1.addText(xlCleanText(d.meta.name||'فرصة استثمارية'), { x:0.5,y:0.5,w:12.3,h:1, fontSize:28, bold:true, color:'5B4FE8', align:'right', rtlMode:true, fontFace:'Sakkal Majalla' });
    s1.addText(xlCleanText(`${d.meta.city} · ${d.meta.neighborhood||'—'} · ${d.meta.tier}  |  ${rec.id}`), { x:0.5,y:1.4,w:12.3,h:0.5, fontSize:14, color:'5B5170', align:'right', rtlMode:true, fontFace:'Sakkal Majalla' });
    const vlbl = c.verdict==='good'?'التوصية: قابلة للعرض على لجنة الاستثمار':c.verdict==='warn'?'التوصية: تحت المراجعة':'التوصية: دون معايير القبول';
    s1.addText(vlbl, { x:0.5,y:2.0,w:12.3,h:0.5, fontSize:16, bold:true, color: c.verdict==='good'?'1FA67E':c.verdict==='warn'?'C98A2E':'C23B5B', align:'right', rtlMode:true, fontFace:'Sakkal Majalla' });

    const kpis = [
      ['Equity IRR', fmtPct(c.equityIRR,2)],
      ['Project IRR', fmtPct(c.projectIRR,2)],
      ['MOIC', c.MOIC.toFixed(2)+'x'],
      ['DSCR', c.dscrMin!=null? c.dscrMin.toFixed(2) : '—'],
      ['Yield on Cost', fmtPct(c.yieldOnCost,2)],
      ['WACC', fmtPct(c.WACC,2)],
    ];
    let kx = 0.5;
    kpis.forEach(([l,v])=>{
      s1.addText([{text:v+'\n',options:{fontSize:20,bold:true,color:'5B4FE8'}},{text:l,options:{fontSize:11,color:'5B5170'}}],
        { x:kx,y:2.8,w:1.95,h:1.1, align:'center', valign:'middle', fill:{color:'E8E4FB'}, line:{color:'D9CFEA',width:1}, rtlMode:true, fontFace:'Sakkal Majalla' });
      kx += 2.0;
    });

    s1.addText([
      {text:'قيمة الأرض: ', options:{bold:true}}, {text:fmtSARplain(c.landCost)+'\n'},
      {text:'التكلفة الإنشائية: ', options:{bold:true}}, {text:fmtSARplain(c.hardCost)+'\n'},
      {text:'إجمالي تكلفة المشروع: ', options:{bold:true}}, {text:fmtSARplain(c.TPC)+'\n'},
      {text:'صافي الدخل التشغيلي: ', options:{bold:true}}, {text:fmtSARplain(c.stabilizedNOIyr1)},
    ], { x:0.5,y:4.2,w:12.3,h:2, fontSize:14, align:'right', color:'241B36', rtlMode:true, fontFace:'Sakkal Majalla' });

    const s2 = pres.addSlide();
    s2.addText('التدفقات النقدية السنوية', { x:0.5,y:0.4,w:12.3,h:0.6, fontSize:22, bold:true, color:'5B4FE8', align:'right', rtlMode:true, fontFace:'Sakkal Majalla' });
    const rows = [[
      pcell('تدفق حقوق الملكية', {bold:true, fill:{color:'E8E4FB'}}),
      pcell('تدفق المشروع', {bold:true, fill:{color:'E8E4FB'}}),
      pcell('السنة', {bold:true, fill:{color:'E8E4FB'}}),
    ]];
    // ملاحظة: autoPage:true كان يُسبِّب استثناءً داخلياً حقيقياً في pptxgenjs 3.12.0 (addTableDefinition
    // تستدعي addTable داخلياً بصفٍّ فارغ أثناء التقسيم التلقائي للصفحات) فيفشل التصدير بالكامل بصمت —
    // نفس الخلل المؤكَّد والمُصلَح في ic-presentation.js. الحل هنا أيضاً: تحديد الصفوف المعروضة يدوياً
    // (أول ٦ + صف حذف + آخر ٣ عند تجاوز ١٠ سنوات) بدل الاعتماد على التقسيم التلقائي المعطوب.
    const maxRows = 10;
    const nYears = c.projectCF.length;
    const cfRow = (i)=> [ pcell(fmtSARplain(c.equityCF[i])), pcell(fmtSARplain(c.projectCF[i])), pcell(String(i)) ];
    if(nYears<=maxRows){
      for(let i=0;i<nYears;i++) rows.push(cfRow(i));
    } else {
      const headN = 6, tailN = maxRows-headN-1;
      for(let i=0;i<headN;i++) rows.push(cfRow(i));
      rows.push([ pcell('⋯'), pcell('⋯'), pcell('⋯') ]);
      for(let i=nYears-tailN;i<nYears;i++) rows.push(cfRow(i));
    }
    s2.addTable(rows, { x:0.5,y:1.1,w:12.3, fontSize:11, border:{type:'solid',color:'D9CFEA',pt:0.5} });

    if(d.constructionFinancing){
      const cfin = d.constructionFinancing;
      const s3 = pres.addSlide();
      s3.addText('التمويل الفعلي — على تكلفة الإنشاء فقط', { x:0.5,y:0.4,w:12.3,h:0.6, fontSize:22, bold:true, color:'5B4FE8', align:'right', rtlMode:true, fontFace:'Sakkal Majalla' });
      s3.addText(xlCleanText(cfin.note||''), { x:0.5,y:1.0,w:12.3,h:0.5, fontSize:13, color:'5B5170', align:'right', rtlMode:true, fontFace:'Sakkal Majalla' });
      const finKpis = [
        ['القرض البنكي', fmtSARplain(cfin.bankLoan)],
        ['النقد المطلوب من المالك', fmtSARplain(cfin.cashRequiredFromOwnerOrInvestors)],
        ['DSCR', (cfin.dscr||0).toFixed(2)+'x'],
        ['عائد نقدي سنوي', fmtPct(cfin.cashOnCashYieldPct,1)],
      ];
      let fx = 0.5;
      finKpis.forEach(([l,v])=>{
        s3.addText([{text:v+'\n',options:{fontSize:20,bold:true,color:'5B4FE8'}},{text:l,options:{fontSize:11,color:'5B5170'}}],
          { x:fx,y:1.7,w:2.95,h:1.1, align:'center', valign:'middle', fill:{color:'E8E4FB'}, line:{color:'D9CFEA',width:1}, rtlMode:true, fontFace:'Sakkal Majalla' });
        fx += 3.0;
      });
      const finRows = [
        {text:'إجمالي التكلفة الإنشائية (تسليم مفتاح)', options:{bold:true}}, {text:fmtSARplain(cfin.fullConstructionCost)+'\n'},
        {text:'إجمالي قابل للتمويل', options:{bold:true}}, {text:fmtSARplain(cfin.totalFundable)+'\n'},
      ];
      if(cfin.ownerActualIRR!=null){ finRows.push({text:'Owner Actual Equity IRR (10 سنوات)', options:{bold:true}}, {text:fmtPct(cfin.ownerActualIRR,1)+'\n'}); }
      if(cfin.ownerActualMOIC!=null){ finRows.push({text:'Owner Actual MOIC', options:{bold:true}}, {text:cfin.ownerActualMOIC.toFixed(2)+'x\n'}); }
      finRows.push({text:'قيمة الأرض (للعلم فقط، غير مموَّلة)', options:{bold:true}}, {text:fmtSARplain(cfin.landValueInformationalOnly)});
      s3.addText(finRows, { x:0.5,y:3.1,w:12.3,h:3, fontSize:14, align:'right', color:'241B36', rtlMode:true, fontFace:'Sakkal Majalla' });
    }

    pres.writeFile({ fileName: `${rec.id}.pptx` });
  }catch(e){
    alert('تعذّر تصدير ملف PowerPoint من داخل المتصفح: '+e.message+'\nافتح رابط الأداة مباشرة في تبويب متصفح جديد (وليس داخل نافذة المعاينة) ثم أعد المحاولة.');
  }
}

document.addEventListener('input', (e)=>{
  const field = e.target?.dataset?.ifField;
  if(ifForm && field !== undefined){
    // Keep unsaved values in the draft when background snapshots repaint the form.
    if(field !== 'contributionType') setPath(ifForm.draft, field, e.target.value);
    return;
  }
  if(e.target?.dataset?.inkindAmount !== undefined){ ikUi(e.target.dataset.inkindAmount).amountStr = e.target.value; return; }
  if(e.target.closest && e.target.closest('#app '+UNSAVED_ROW_SELECTOR)) markUnsavedEdits();
  if(!wizard) return;
  const t = e.target;
  if(!t.name) return;
  if(!t.closest('#wizard-modal')) return;
  let val;
  if(t.dataset.pct && h16EditFields.has(t.name) && !Number.isFinite(t.valueAsNumber)){
    removeH16Value(wizard.draft, t.name);
    updateLivePreview();
    return;
  }
  if(t.dataset.pct){ val = parseFloat(t.value); val = isFinite(val)? val/100 : 0; }
  else if(t.type==='number'){ val = parseFloat(t.value); if(!isFinite(val)) val=0; }
  else if(t.dataset.int){ val = parseInt(t.value,10)||0; }
  else if(t.dataset.bool){ val = t.value==='true'; }
  else val = t.value;
  setPath(wizard.draft, t.name, val);
  updateLivePreview();
});
document.addEventListener('change', (e)=>{
  if(ifForm && e.target?.dataset?.ifField === 'contributionType'){
    ifReadForm();
    render();
    return;
  }
  if(e.target.closest && e.target.closest('#app '+UNSAVED_ROW_SELECTOR)) markUnsavedEdits();
  const t = e.target;
  if(t.dataset && t.dataset.action==='filter-city'){ dashFilterCity = t.value; render(); return; }
  if(t.dataset && t.dataset.action==='filter-type'){ dashFilterType = t.value; render(); return; }
  if(t.dataset && t.dataset.action==='branding-logo-file'){
    const nameEl = document.getElementById('branding-company-name');
    if(nameEl) brandingNameDraft = nameEl.value; // نحافظ على أي اسم مكتوب لسه ما اتحفظش قبل إعادة الرسم
    const file = t.files && t.files[0];
    if(!file) return;
    if(file.size > 800*1024){ brandingError = 'حجم الصورة كبير جداً (الحد المفضّل أقل من 300KB، والأقصى 800KB) — رجاءً اختر صورة أصغر.'; render(); return; }
    const reader = new FileReader();
    reader.onload = ()=>{ brandingLogoDraft = reader.result; brandingError=''; render(); };
    reader.onerror = ()=>{ brandingError = 'تعذّرت قراءة الصورة.'; render(); };
    reader.readAsDataURL(file);
    return;
  }
  if(!wizard || !t.name) return;
  if(!t.closest('#wizard-modal')) return;
  if(t.tagName==='SELECT'){
    let val;
    if(t.dataset.int) val = parseInt(t.value,10)||0;
    else if(t.dataset.bool) val = t.value==='true';
    else val = t.value;
    setPath(wizard.draft, t.name, val);
    if(t.dataset.rerender) render(); else updateLivePreview();
  }
});

// تحذير المتصفح الأصلي (Are you sure you want to leave?) عند إغلاق/تحديث التبويب
// نفسه طالما فيه تعديلات لسه ما اتحفظتش في قسم قابل للتحرير داخل تفاصيل الفرصة.
// (typeof window.addEventListener==='function' — بيئة اختبار Node/vm تُحاكي window
// ككائن بسيط بلا هذه الدالة؛ core.js يجب أن يبقى قابلاً للتشغيل فيها بلا خطأ.)
if(typeof window!=='undefined' && typeof window.addEventListener==='function'){
  window.addEventListener('beforeunload', (e)=>{
    if(!hasUnsavedEdits) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

// ملاحظة: استدعاء initDb() لم يعد هنا — انتقل إلى src/main.js ليُستدعى بعد تسجيل كل الوحدات
// الإضافية (registerDataCollection/registerBeforeOpportunitySave/...)، حتى تلتقط التهيئة
// الأولى (تحميل البيانات المحلية أو الاشتراك في Firestore) كل مجموعة بيانات تُسجِّلها تلك
// الوحدات (مثل oppAuditLog) من أول تشغيل، بدل أن تُسجَّل متأخرة بعد فوات وقت التحميل الأول.

/* ==================== نهاية core.js — تصدير كل شيء لملفات src/features/*.js ==================== */
export {
  DB,
  claudeReady,
  currentUser,
  authReady,
  unsubscribeOpportunities,
  unsubscribePresence,
  authError,
  authBusy,
  accessDenied,
  onlineUsers,
  allowlistEmails,
  teamPanelOpen,
  teamPanelBusy,
  teamPanelError,
  presenceHeartbeatTimer,
  recentActivity,
  recentActivityOpen,
  oppSnapshotInitialized,
  notifPermission,
  branding,
  brandingPanelOpen,
  brandingBusy,
  brandingError,
  brandingLogoDraft,
  brandingNameDraft,
  unsubscribeBranding,
  hasUnsavedEdits,
  markUnsavedEdits,
  clearUnsavedEdits,
  _topbarButtonHooks,
  _bodyViewHooks,
  _detailSectionHooks,
  _actionHandlerHooks,
  registerTopbarButton,
  registerBodyView,
  registerDetailSection,
  registerMetricGuard,
  metricGuard,
  oppMetricGuard,
  registerMemoTopSection,
  renderMemoTopExtensions,
  wizardStepForPath,
  registerActionHandler,
  registerAssetLinkGuard,
  checkAssetLinkGuards,
  renderTopbarExtensions,
  renderBodyExtensions,
  renderDetailExtensions,
  runExternalActionHandlers,
  ADMIN_EMAILS,
  ADMIN_EMAIL,
  isAdmin,
  canEditOpp,
  DEMO_MODE,
  TEAM_ENTRY,
  OPAL_LOGO_MARK,
  OPAL_LOGO_FULL,
  LANG,
  T,
  updateDocMeta,
  setLang,
  toggleLang,
  authErrorMessage,
  subscribeOpportunities,
  pushRecentActivity,
  unreadActivityCount,
  notifyBrowser,
  markActivitySeen,
  markAllActivitySeen,
  timeAgo,
  startPresence,
  stopPresence,
  unsubscribeAllowlist,
  TEAM_DURATIONS,
  subscribeAllowlistIfAdmin,
  subscribeBranding,
  loadLocalBranding,
  saveLocalBranding,
  saveBranding,
  initDb,
  uid,
  getPath,
  setPath,
  n,
  fmtSAR,
  fmtSARplain,
  fmtUnitPlain,
  fmtNum,
  fmtPct,
  esc,
  todayStr,
  fmtHijri,
  fmtDateBilingual,
  reportDateMeta,
  CITIES,
  TIERS,
  isResidentialUseType,
  SHARIAH_STRUCTURES,
  shariahLabels,
  USE_TYPES,
  ASSET_CLASSES,
  CREDIT_TIERS,
  SITE_FACTORS,
  EXIT_STRATEGIES,
  DEV_REFI_STRATEGY_KEY,
  CRITERIA_DEFAULTS,
  STATUS_OPTS,
  STATUS_LABEL,
  blankOpportunity,
  _opportunitySchemaExtenders,
  registerOpportunitySchemaExtender,
  _blankOpportunityCore,
  REGULATORY_TEMPLATES,
  opportunities,
  sortKey,
  wizard,
  openDetailId,
  confirmDeleteId,
  compareIds,
  compareOpen,
  dashFilterCity,
  dashFilterType,
  loadAll,
  localStorageSafe,
  saveLocalFallback,
  demoSeedOpportunities,
  persistOpportunity,
  deleteOpportunity,
  IF_COLLECTIONS,
  STORE,
  ifUnsub,
  fundsViewOpen,
  fundsSubTab,
  openFundId,
  ifForm,
  ifConfirmDelete,
  ifLocalKey,
  loadIfLocal,
  saveIfLocal,
  subscribeIfCollections,
  unsubscribeIfCollections,
  persistIfRecord,
  deleteIfRecord,
  logIfTransaction,
  INVESTOR_CLASSES,
  FUND_TYPES,
  FUND_STATUS,
  FUND_STATUS_LABEL,
  CAPITAL_CALL_STATUS,
  CAPITAL_CALL_STATUS_LABEL,
  DISTRIBUTION_TYPES,
  DISTRIBUTION_STATUS,
  DISTRIBUTION_STATUS_LABEL,
  blankInvestor,
  blankFund,
  blankCommitment,
  blankCapitalCall,
  blankDistribution,
  ifCollFor,
  ifPrefixFor,
  ifBlankFor,
  demoSeedIfData,
  commitmentsForInvestor,
  commitmentsForFund,
  capitalCallsFor,
  distributionsFor,
  fundEquityAndValue,
  investorLedgerRows,
  fundLedgerSummary,
  applyFetchedFundSnapshot,
  irr,
  npvAt,
  withDefaults,
  editableOpportunity,
  compute,
  sensitivityRows,
  returnBridgeRows,
  scenarioCompareRows,
  IC_ACTION_LIBRARY,
  icRecommendations,
  dealStrengthsAndNegotiationPoints,
  valueEnhancerIdeas,
  runOptimizer,
  F,
  directSaleFieldsHtml,
  OPP_TYPE_INFO,
  siteSelectHtml,
  STEPS,
  _wizardStepExtraHooks,
  registerWizardStepExtra,
  renderStepFields,
  renderStepFieldsCore,
  liveMetricsHtml,
  updateLivePreview,
  renderReviewSummary,
  filteredOpportunities,
  portfolioKPIs,
  renderBenchmarkPanel,
  portfolioWaterfall,
  renderPortfolioWaterfallPanel,
  renderKPIs,
  renderCompare,
  sortedOpportunities,
  renderTable,
  checkRow,
  barRow,
  renderDetail,
  renderWizardModal,
  renderConfirmDelete,
  CHART_COLORS,
  chartInstances,
  destroyChart,
  mkChart,
  CHART_BASE_OPTS,
  initPortfolioCharts,
  initDetailCharts,
  initCharts,
  langToggleBtn,
  renderOpalFooter,
  renderAuthLoading,
  renderLogin,
  renderAccessDenied,
  renderTeamPanel,
  renderBrandingPanel,
  renderActivityBell,
  renderActivityDropdown,
  ifField,
  ifReadForm,
  investorName,
  fundName,
  renderIfTabs,
  renderIfLedgerTab,
  renderIfInvestorsTab,
  renderIfFundsTab,
  renderFundDetail,
  renderInvestorFundsView,
  render,
  registerFundDetailSection,
  registerSessionTeardown,
  registerRenderEnd,
  registerRenderGate,
  flushDeferredRender,
  isIfCollectionServerConfirmed,
  XL,
  xlBorderAll,
  xlColLetter,
  xlRowsBuilder,
  xlNewSheet,
  xlSetFormula,
  exportOpportunityExcel,
  exportInvestorLedgerExcel,
  exportOpportunityPptx,
  openOpportunityDetail,
  setCoreState,
  registerDataCollection,
  registerBeforeOpportunitySave,
  registerMainView,
  mainView,
};

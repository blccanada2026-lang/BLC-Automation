/**
 * timesheet-confirmation-dev-suite.test.js — Priority 1 step 8 (2026-12-10)
 * Dry-runs the GAS DEV suite src/setup/TimesheetConfirmationTest.gs here,
 * against the real handler/engine/RBAC/notifier with a fake queue + work-log
 * intake, so the suite's own logic is proven before Raj runs it in DEV.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_TIMESHEET_CONFIRMATIONS';
let store, queue, registered, mails, printed, isDev;

function setup(now) {
  jest.useFakeTimers().setSystemTime(now);
  queue = []; registered = {}; mails = []; printed = []; isDev = true;
  const month = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  store = { VW_JOB_CURRENT_STATE: [], DIM_CLIENT_MASTER: [], ['FACT_WORK_LOGS|' + month]: [],
    DIM_STAFF_ROSTER: [{ person_code: 'DS1', name: 'Test Designer', email: 'test-designer@test.blc.internal', active: 'TRUE' }] };
  global.Config = { TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
      DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER', DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', FACT_TIMESHEET_CONFIRMATIONS: T },
    FORM_TYPES: { WORK_LOG: 'WORK_LOG', TIMESHEET_CONFIRM: 'TIMESHEET_CONFIRM', TIMESHEET_CLIENT_SENT: 'TIMESHEET_CLIENT_SENT',
                  TIMESHEET_CLIENT_UNLOCK: 'TIMESHEET_CLIENT_UNLOCK' },
    isDev: () => isDev };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => { if (t === T && !(key(t, o) in store)) throw Object.assign(new Error('x'), { code: 'SHEET_NOT_FOUND' });
                         return (store[key(t, o)] || []).slice(); },
    readWhere: (t, c, o) => DAL.readAll(t, o).filter(r => Object.keys(c).every(k => r[k] === c[k])),
    ensurePartition: (t, p) => { if (!store[t + '|' + p]) store[t + '|' + p] = []; },
    appendRow: (t, r, o) => store[key(t, o)].push(Object.assign({}, r)),
    appendRows: (t, rs, o) => store[key(t, o)].push(...rs),
    _resetApiCallCount: () => {}
  };
  global.Logger = { info() {}, warn() {}, error() {}, log() {} };
  global.Identifiers = { generateId: () => 'EVT-' + Math.random().toString(36).slice(2),
    buildIdempotencyKey: (...p) => p.join('_').toUpperCase(), generateCurrentPeriodId: () => month };
  global.HealthMonitor = { isApproachingLimit: () => false };
  global.Utilities = { formatDate: (d) => d.toISOString().substring(0, 10) };
  global.Session = { getScriptTimeZone: () => 'UTC' };
  global.PropertiesService = { getScriptProperties: () => ({ getProperty: () => 'https://portal.test/exec' }) };
  global.PortalAuth = { buildPersonalLink: (pc) => 'https://portal.test/exec?pt=' + pc };
  global.MailApp = { sendEmail: (m) => mails.push(m) };
  global.isMigratedWorkLog = () => false;
  global.console = Object.assign({}, console, { log: (m) => printed.push(String(m)) });
  // TestHarness / TestRunner pieces the suite uses
  Object.assign(global, { TH_DESIGNER_EMAIL: 'test-designer@test.blc.internal', TH_HR_EMAIL: 'test-hr@test.blc.internal',
    TH_CEO_EMAIL: 'test-ceo@test.blc.internal', TH_PM_EMAIL: 'test-pm@test.blc.internal', TH_DESIGNER_CODE: 'DS1',
    TH_QC_CODE: 'QC1', TH_CLIENT_CODE: 'TEST-CLIENT' });
  global.assertH_ = (results, c, label, cond, detail) => { results.push((cond ? '  PASS: ' : '  FAIL: ') + label + (cond ? '' : ' — ' + (detail || ''))); cond ? c.passed++ : c.failed++; };
  global.printResultsH_ = (name, results) => printed.push(name, ...results);
  global.seedTestStaff = () => {};
  global.thCleanupTestArtifacts_ = () => {};
  let n = 0;
  global.thSetupInProgressJob_ = () => { const jn = 'BLC-9' + String(++n).padStart(4, '0');
    store.VW_JOB_CURRENT_STATE.push({ job_number: jn, client_code: 'TEST-CLIENT', product_code: 'TEST-PROD' }); return jn; };
  global.IntakeService = { processSubmission: (s) => { queue.push({ queue_id: 'Q' + (queue.length + 1), form_type: s.formType,
      submitter_email: s.submitterEmail, payload_json: JSON.stringify(s.payload), status: 'PENDING' }); return { ok: true }; } };
  global.QueueProcessor = { registerHandler: (f, fn) => { registered[f] = fn; } };
  registered.WORK_LOG = (q, a) => { const p = JSON.parse(q.payload_json);
    store['FACT_WORK_LOGS|' + month].push({ job_number: p.job_number, actor_code: a.personCode, work_date: p.work_date, hours: p.hours }); };
  global.processQueueFresh_ = () => queue.filter(q => q.status === 'PENDING').forEach(q => {
    try { registered[q.form_type](q, RBAC.resolveActor(q.submitter_email)); q.status = 'COMPLETED'; }
    catch (e) { q.status = 'FAILED'; q.error = e.message; } });
  loadSrc('../src/00-foundation/Constants.gs');
  loadSrc('../src/02-security/RBAC.gs');
  loadSrc('../src/04-validation/ValidationEngine.gs');
  loadSrc('../src/11-reporting/ClientTimesheetEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationHandler.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationNotifier.gs');
  loadSrc('../src/setup/TimesheetConfirmationTest.gs');
}
afterEach(() => jest.useRealTimers());

test('on the 17th: full suite passes, no queue failures, no emails (DEV)', () => {
  setup(new Date(2026, 11, 17, 10));
  const r = runTimesheetConfirmationTests();
  const fails = printed.filter(l => /FAIL|NOT RUN/.test(l) && !/0 failed/.test(l));
  expect(fails).toEqual([]);
  expect(r.failed).toBe(0);
  expect(r.passed).toBeGreaterThanOrEqual(20);
  expect(queue.filter(q => q.status !== 'COMPLETED')).toEqual([]);   // no FAILED / dead-letter leftovers
  expect(mails).toHaveLength(0);
});

test('re-running the suite (rows from the earlier run already present) still passes', () => {
  setup(new Date(2026, 11, 17, 10));
  runTimesheetConfirmationTests();
  printed = [];
  const r2 = runTimesheetConfirmationTests();
  expect(printed.filter(l => /FAIL:/.test(l))).toEqual([]);
  expect(r2.failed).toBe(0);
});

test('on the 10th: denial + invalid tests pass; closed-period block reported NOT RUN (counted as a failure)', () => {
  setup(new Date(2026, 11, 10, 10));
  const r = runTimesheetConfirmationTests();
  expect(r.failed).toBe(1);
  expect(printed.some(l => /NOT RUN: closed-period tests need the 16th/.test(l))).toBe(true);
  expect(queue).toHaveLength(0);
});

test('refuses to run in PROD', () => {
  setup(new Date(2026, 11, 17, 10));
  isDev = false;
  expect(() => runTimesheetConfirmationTests()).toThrow(/cannot run in PROD/);
  expect(() => tsctSubmit_('TIMESHEET_CONFIRM', 'x', {})).toThrow(/cannot run in PROD/);
});

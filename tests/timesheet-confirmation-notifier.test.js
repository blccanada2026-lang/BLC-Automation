/**
 * timesheet-confirmation-notifier.test.js — Priority 1 step 7 (2026-12-10)
 * Day 1 / 3 / 5 designer emails, once per person per stage, recorded as
 * REMINDER_SENT rows; DEV never emails staff. Synthetic actors only (R10).
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_TIMESHEET_CONFIRMATIONS';
let store, mails, isDev;

beforeEach(() => {
  mails = []; isDev = false;
  store = {
    VW_JOB_CURRENT_STATE: [
      { job_number: 'BLC-90001', client_code: 'TEST-CLIENT', product_code: 'TEST-PROD' },
      { job_number: 'BLC-90002', client_code: 'TEST-CLIENT-B', product_code: 'TEST-PROD' }
    ],
    'FACT_WORK_LOGS|2026-12': [
      { job_number: 'BLC-90001', actor_code: 'DS1', work_date: '2026-12-02', hours: 5 },
      { job_number: 'BLC-90002', actor_code: 'DS1', work_date: '2026-12-03', hours: 2 },
      { job_number: 'BLC-90001', actor_code: 'QC1', work_date: '2026-12-04', hours: 1 },
      { job_number: 'BLC-90001', actor_code: 'GONE', work_date: '2026-12-04', hours: 3 }
    ],
    DIM_CLIENT_MASTER: [{ client_code: 'TEST-CLIENT', client_name: 'Test Client' }, { client_code: 'TEST-CLIENT-B', client_name: 'Test Client B' }],
    DIM_STAFF_ROSTER: [
      { person_code: 'DS1', name: 'Test Designer', email: 'test-designer@test.blc.internal', active: 'TRUE', effective_to: '' },
      { person_code: 'QC1', name: 'Test QC', email: 'test-qc@test.blc.internal', active: true, effective_to: '' },
      { person_code: 'GONE', name: 'Test Leaver', email: 'test-leaver@test.blc.internal', active: 'TRUE', effective_to: '2026-12-10' }
    ]
  };
  store[T + '|2026-12'] = [];
  global.Config = { TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
    DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER', DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', FACT_TIMESHEET_CONFIRMATIONS: T },
    isDev: () => isDev };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => (store[key(t, o)] || []).slice(),
    ensurePartition: () => {},
    appendRows: (t, rows, o) => { expect(o.callerModule).toBe('TimesheetConfirmationNotifier'); store[key(t, o)].push(...rows); }
  };
  global.Logger = { info() {}, warn() {}, error() {}, log() {} };
  global.Identifiers = { generateId: () => 'EVT-' + Math.random().toString(36).slice(2) };
  global.HealthMonitor = { isApproachingLimit: () => false };
  global.Utilities = { formatDate: (d) => d.toISOString().substring(0, 10) };
  global.Session = { getScriptTimeZone: () => 'UTC' };
  global.PropertiesService = { getScriptProperties: () => ({ getProperty: () => 'https://portal.test/exec' }) };
  global.PortalAuth = { buildPersonalLink: (pc) => 'https://portal.test/exec?pt=TOKEN-' + pc };
  global.MailApp = { sendEmail: (m) => mails.push(m) };
  global.isMigratedWorkLog = () => false;
  loadSrc('../src/00-foundation/Constants.gs');
  loadSrc('../src/02-security/RBAC.gs');
  loadSrc('../src/11-reporting/ClientTimesheetEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationNotifier.gs');
});

const N = () => TimesheetConfirmationNotifier;
const at = (d) => new Date(2026, 11, d, 1, 30);   // ~01:30 script time, December
const reminderRows = () => store[T + '|2026-12'].filter(r => r.action === 'REMINDER_SENT');

test('schedule: day 1 = 16th for an A half; stages CLOSE / DAY3 / DAY5', () => {
  expect(N().daysSinceClose('2026-12A', at(15))).toBe(0);
  expect(N().daysSinceClose('2026-12A', at(16))).toBe(1);
  expect(N().daysSinceClose('2026-11B', new Date(2026, 11, 5))).toBe(5);
  expect([0, 1, 2, 3, 4, 5, 9].map(d => N().dueStage(d))).toEqual(['', 'CLOSE', 'CLOSE', 'DAY3', 'DAY3', 'DAY5', 'DAY5']);
  expect(N().periodLabel('2026-12B')).toBe('December 16–31, 2026');
});

test('day 1: close notice to each pending person with a personal link; leaver skipped; recorded once', () => {
  const r = N().runScheduled({ now: at(16) });
  expect(r).toMatchObject({ period_id: '2026-12A', stage: 'CLOSE', day: 1, sent: ['DS1', 'QC1'], skipped_no_contact: ['GONE'] });
  expect(mails.map(m => m.to)).toEqual(['test-designer@test.blc.internal', 'test-qc@test.blc.internal']);
  expect(mails[0].subject).toBe('[BLC] Your timesheet for December 1–15, 2026 is ready for review');
  expect(mails[0].htmlBody).toContain('TOKEN-DS1');
  expect(mails[0].htmlBody).toContain('Test Client B');
  expect(reminderRows().map(r => [r.person_code, r.dispute_notes, r.created_by])).toEqual([['DS1', 'CLOSE', 'SYSTEM'], ['QC1', 'CLOSE', 'SYSTEM']]);
  // second run the same day (trigger fired twice) / day 2: nothing new
  N().runScheduled({ now: at(16) });
  N().runScheduled({ now: at(17) });
  expect(mails).toHaveLength(2);
});

test('day 3 reminder only to people still pending; confirmed / disputed / locked-only people skipped', () => {
  N().runScheduled({ now: at(16) });
  mails = [];
  const t = TimesheetConfirmationEngine.getDesignerTimesheet('QC1', '2026-12A').clients[0];
  store[T + '|2026-12'].push({ period_id: '2026-12A', person_code: 'QC1', client_code: 'TEST-CLIENT', action: 'CONFIRMED',
                               total_hours: t.total_hours, entries_hash: t.entries_hash });
  store[T + '|2026-12'].push({ period_id: '2026-12A', person_code: '', client_code: 'TEST-CLIENT', action: 'SENT_TO_CLIENT' });
  const r = N().runScheduled({ now: at(18) });
  expect(r).toMatchObject({ stage: 'DAY3', sent: ['DS1'] });
  expect(mails[0].subject).toBe('[BLC] Reminder: Your timesheet for December 1–15, 2026 has not been confirmed yet');
  expect(mails[0].htmlBody).toContain('Test Client B');
  expect(mails[0].htmlBody).not.toContain('Test Client<');          // locked client not listed
});

test('missed days: on day 6 with nothing sent yet, only the URGENT email goes', () => {
  const r = N().runScheduled({ now: at(21) });
  expect(r.stage).toBe('DAY5');
  expect(mails.map(m => m.subject)).toEqual([
    '[BLC] URGENT: Your timesheet for December 1–15, 2026 must be confirmed today',
    '[BLC] URGENT: Your timesheet for December 1–15, 2026 must be confirmed today']);
  N().runScheduled({ now: at(22) });
  expect(mails).toHaveLength(2);
});

test('period still open → nothing', () => {
  expect(N().runScheduled({ now: at(10) }).sent).toEqual([]);   // default period on the 10th is 2026-11B — no Nov hours here
  expect(mails).toHaveLength(0);
});

test('DEV: never emails staff — logs only, records nothing; test address gets token-free links', () => {
  isDev = true;
  expect(N().runScheduled({ now: at(16) })).toMatchObject({ dev_logged: ['DS1', 'QC1'], sent: [] });
  expect(mails).toHaveLength(0);
  expect(reminderRows()).toHaveLength(0);
  N().runScheduled({ now: at(16), testEmail: 'test-ceo@test.blc.internal' });
  expect(mails.map(m => m.to)).toEqual(['test-ceo@test.blc.internal', 'test-ceo@test.blc.internal']);
  expect(mails[0].subject).toMatch(/^\[TEST DS1\] /);
  expect(mails.some(m => m.htmlBody.indexOf('TOKEN-') !== -1)).toBe(false);
  expect(reminderRows()).toHaveLength(0);
});

test('runTestTimesheetConfirmationNotifications refuses to run in PROD', () => {
  expect(() => runTestTimesheetConfirmationNotifications()).toThrow(/DEV-only/);
});

test('manual reminder: CEO/HR only; one person or all pending; recorded as MANUAL by the actor', () => {
  jest.useFakeTimers().setSystemTime(at(17));
  const HR = { email: 'test-hr@test.blc.internal', role: 'HR_ACCOUNTING', personCode: 'THR', _rbacResolved: true };
  const PM = { email: 'test-pm@test.blc.internal', role: 'PM', personCode: 'TPM', _rbacResolved: true };
  expect(() => N().sendManual(PM, '2026-12A', 'DS1')).toThrow();
  expect(N().sendManual(HR, '2026-12A', 'ds1').sent).toEqual(['DS1']);
  expect(N().sendManual(HR, '2026-12A', '').sent).toEqual(['DS1', 'QC1']);
  expect(reminderRows().map(r => [r.person_code, r.dispute_notes, r.created_by])).toEqual(
    [['DS1', 'MANUAL', 'THR'], ['DS1', 'MANUAL', 'THR'], ['QC1', 'MANUAL', 'THR']]);
  jest.useRealTimers();
});

test('email escapes names (no HTML injection from roster / client names)', () => {
  const m = N().buildEmail('DAY3', { name: '<b>x</b>' }, 'December 1–15, 2026', [{ client_name: '<script>', hours: 1 }], '');
  expect(m.htmlBody).not.toContain('<script>');
  expect(m.htmlBody).toContain('&lt;b&gt;x&lt;/b&gt;');
});

test('mail quota exhausted mid-run: stops, records only what was sent; next run sends the rest', () => {
  let quota = 1;
  MailApp.getRemainingDailyQuota = () => quota;
  MailApp.sendEmail = (m) => { mails.push(m); quota--; };
  const r = N().runScheduled({ now: at(16) });
  expect(r).toMatchObject({ sent: ['DS1'], partial: true });
  expect(reminderRows().map(x => x.person_code)).toEqual(['DS1']);
  quota = 100;
  expect(N().runScheduled({ now: at(17) }).sent).toEqual(['QC1']);
});

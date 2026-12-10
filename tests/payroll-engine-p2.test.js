/**
 * payroll-engine-p2.test.js — Priority 2 steps 8–11 (2026-12-10)
 * Real PayrollEngine + RBAC + PayrollPeriodState + SupplementalHoursEngine;
 * in-memory DAL; TimesheetConfirmationEngine stubbed per test. Synthetic
 * actors only (R10).
 *   8  supplemental pay row (hours × pay_design INR, no FX), paystub lines,
 *      re-run pays only new entries, supplemental-only person can confirm
 *   9  timesheet gate: blocked (no writes) unless forceRun, which is logged
 *   10 HR runs + approves payroll; HR cannot run bonus; CEO copied
 *   11 approve locks; locked month refuses run/bonus/approve; CEO-only unlock
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const L = 'FACT_PAYROLL_LEDGER', S = 'FACT_SUPPLEMENTAL_HOURS';
let store, mails, logs, tsStatus;

const ACT = {
  'test-ceo@test.blc.internal': { role: 'CEO', personCode: 'TCEO' },
  'test-hr@test.blc.internal':  { role: 'HR_ACCOUNTING', personCode: 'THR' },
  'test-pm@test.blc.internal':  { role: 'PM', personCode: 'TPM' },
  'test-designer@test.blc.internal': { role: 'DESIGNER', personCode: 'DS1' },
  'test-qc@test.blc.internal':  { role: 'QC', personCode: 'QC1' }
};
const CEO = 'test-ceo@test.blc.internal', HR = 'test-hr@test.blc.internal', PM = 'test-pm@test.blc.internal',
      DS1 = 'test-designer@test.blc.internal', QC1 = 'test-qc@test.blc.internal';
const ledger = () => store[L + '|2026-12'] || [];
const ofType = (t) => ledger().filter(r => r.event_type === t);
const supp = (id, pc, cat, hours, status) => {
  const rows = [{ event_id: id, period_id: '2026-12', person_code: pc, category: cat, hours: hours, work_date: '2026-12-05',
                  notes: 'n', status: 'PENDING_APPROVAL', submitted_by: 'TLM', created_at: '2026-12-06T00:00:00Z', ref_event_id: '' }];
  if (status) rows.push({ event_id: id + '-D', period_id: '2026-12', person_code: pc, category: cat, hours: hours,
                          status: status, approved_by: 'THR', created_at: '2026-12-07T00:00:00Z', ref_event_id: id });
  store[S + '|2026-12'] = (store[S + '|2026-12'] || []).concat(rows);
};
const allConfirmed = () => { tsStatus = (half) => ({ period_closed: true, persons: ['DS1', 'QC1'].map(pc => ({ person_code: pc, status: 'CONFIRMED', clients: [] })) }); };

beforeEach(() => {
  mails = []; logs = [];
  const staff = (pc, role, pay, extra) => Object.assign({ person_code: pc, name: 'Test ' + pc, email: pc.toLowerCase() + '@test.blc.internal',
    role: role, pay_design: pay, pay_qc: 200, pay_currency: 'INR', active: 'TRUE', effective_from: '2026-01-01', effective_to: '',
    supervisor_code: '', pm_code: '' }, extra || {});
  store = {
    DIM_STAFF_ROSTER: [staff('DS1', 'DESIGNER', 300), staff('QC1', 'QC', 250), staff('TLM', 'TEAM_LEAD', 400)],
    'FACT_WORK_LOGS|2026-12': [
      { event_type: 'WORK_LOG_SUBMITTED', actor_code: 'DS1', actor_role: 'DESIGNER', hours: 10, job_number: 'BLC-90001', work_date: '2026-12-05' },
      { event_type: 'WORK_LOG_SUBMITTED', actor_code: 'QC1', actor_role: 'QC', hours: 4, job_number: 'BLC-90001', work_date: '2026-12-06' }
    ],
    DIM_FX_RATES: [], MART_PAYROLL_SUMMARY: []
  };
  global.Config = { TABLES: { FACT_PAYROLL_LEDGER: L, FACT_SUPPLEMENTAL_HOURS: S, FACT_WORK_LOGS: 'FACT_WORK_LOGS',
      DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', DIM_FX_RATES: 'DIM_FX_RATES', MART_PAYROLL_SUMMARY: 'MART_PAYROLL_SUMMARY',
      VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE', DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER' }, isDev: () => true };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => { if (!(key(t, o) in store)) throw Object.assign(new Error('x'), { code: 'SHEET_NOT_FOUND' }); return store[key(t, o)].slice(); },
    readWhere: (t, c, o) => DAL.readAll(t, o).filter(r => Object.keys(c).every(k => r[k] === c[k])),
    ensurePartition: (t, p) => { if (!store[t + '|' + p]) store[t + '|' + p] = []; },
    appendRow: (t, r, o) => { if (!store[key(t, o)]) store[key(t, o)] = []; store[key(t, o)].push(Object.assign({}, r)); },
    appendRows: (t, rs, o) => rs.forEach(r => DAL.appendRow(t, r, o)),
    clearSheet: (t) => { store[t] = []; }
  };
  global.Logger = { info: (e, d) => logs.push(['info', e, d]), warn: (e, d) => logs.push(['warn', e, d]), error: (e, d) => logs.push(['error', e, d]), log() {} };
  let n = 0;
  global.Identifiers = { generateId: () => 'EVT-' + (++n), generateCurrentPeriodId: () => '2026-12',
                         buildIdempotencyKey: (...p) => p.join('_').toUpperCase() };
  global.HealthMonitor = { startExecution() {}, endExecution() {}, isApproachingLimit: () => false };
  global.MailApp = { sendEmail: (m) => mails.push(m) };
  global.PropertiesService = { getScriptProperties: () => ({ getProperty: (k) => k === 'CEO_BRIEFING_RECIPIENT' ? 'test-ceo@test.blc.internal'
                                                                              : k === 'PAYOUT_STATEMENT_REVIEW_RECIPIENT' ? 'test-hr@test.blc.internal' : null }) };
  global.Utilities = { formatDate: (d) => d.toISOString().substring(0, 10) };
  global.Session = { getScriptTimeZone: () => 'UTC' };
  allConfirmed();
  global.TimesheetConfirmationEngine = { getConfirmationStatus: (half) => tsStatus(half) };
  loadSrc('../src/00-foundation/Constants.gs');
  loadSrc('../src/02-security/RBAC.gs');
  RBAC.resolveActor = (email) => Object.assign({ email: email, displayName: 'x', _rbacResolved: true }, ACT[email]);
  loadSrc('../src/06-handlers/WorkLogExclusion.gs');
  loadSrc('../src/06-handlers/WorkLogAggregation.gs');
  loadSrc('../src/10-payroll/PayrollPeriodState.gs');
  loadSrc('../src/10-payroll/SupplementalHoursEngine.gs');
  loadSrc('../src/10-payroll/PayrollEngine.gs');
});

const P = () => PayrollEngine;

describe('step 8 — supplemental pay', () => {
  test('approved entries → one PAYROLL_SUPPLEMENTAL row per person: hours × pay_design INR; pending/rejected ignored', () => {
    supp('S1', 'DS1', 'TRAINING', 2, 'APPROVED');
    supp('S2', 'DS1', 'ADMIN', 1.5, 'APPROVED');
    supp('S3', 'DS1', 'MISC', 4);                 // pending
    supp('S4', 'QC1', 'MEETINGS', 3, 'REJECTED');
    const r = P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(r.processed).toBe(2);
    expect(r.supplemental).toEqual([{ person_code: 'DS1', name: 'Test DS1', hours: 3.5, pay: 1050,
                                      by_category: { TRAINING: 2, ADMIN: 1.5 }, entries: 2 }]);
    const row = ofType('PAYROLL_SUPPLEMENTAL');
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ person_code: 'DS1', total_pay: 1050, design_hours: 0, qc_hours: 0, status: 'PENDING_CONFIRMATION' });
    expect(JSON.parse(row[0].payload_json)).toMatchObject({ supplemental_hours: 3.5, rate_inr: 300, entry_ids: ['S1', 'S2'] });
    // base row untouched by supplemental (D7: design/qc hours only)
    expect(ofType('PAYROLL_CALCULATED').find(x => x.person_code === 'DS1')).toMatchObject({ design_hours: 10, total_pay: 3000 });
  });

  test('one paystub email per person with the supplemental line by category; MART total includes it', () => {
    supp('S1', 'DS1', 'TRAINING', 2, 'APPROVED');
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    const ds1 = mails.filter(m => /Payout Statement — Test DS1/.test(m.subject));
    expect(ds1).toHaveLength(1);
    expect(ds1[0].body).toMatch(/Supplemental: +2 hrs \(TRAINING 2h\)/);
    expect(ds1[0].body).toMatch(/Supplemental Pay: INR 600\.00 +\(2 hrs × INR 300\)/);
    expect(ds1[0].body).toMatch(/Total Pay: +INR 3600\.00/);
    expect(store.MART_PAYROLL_SUMMARY.find(m => m.person_code === 'DS1').total_pay).toBe(3600);
    const summary = mails.find(m => /Summary/.test(m.subject));
    expect(summary.body).toMatch(/SUPPLEMENTAL HOURS[\s\S]*DS1  Test DS1  2h \(TRAINING 2h\)  INR 600\.00/);
  });

  test('re-run pays only newly approved entries (late approval after the first run); identical re-run writes nothing', () => {
    supp('S1', 'DS1', 'TRAINING', 2, 'APPROVED');
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    supp('S2', 'DS1', 'ADMIN', 1, 'APPROVED');
    const r2 = P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(r2.processed).toBe(0);
    expect(r2.supplemental.map(s => [s.person_code, s.hours, s.pay])).toEqual([['DS1', 1, 300]]);
    expect(ofType('PAYROLL_SUPPLEMENTAL').map(r => JSON.parse(r.payload_json).entry_ids)).toEqual([['S1'], ['S2']]);
    const r3 = P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(r3.supplemental).toEqual([]);
    expect(ofType('PAYROLL_SUPPLEMENTAL')).toHaveLength(2);
  });

  test('a person with ONLY supplemental hours gets a row, a paystub, and can confirm it', () => {
    supp('S1', 'TLM', 'ADMIN', 5, 'APPROVED');
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(ofType('PAYROLL_SUPPLEMENTAL')[0]).toMatchObject({ person_code: 'TLM', total_pay: 2000 });
    expect(mails.some(m => /Test TLM/.test(m.subject) && /Design Hours: +0 hrs/.test(m.body))).toBe(true);
    ACT['test-tl@test.blc.internal'] = { role: 'TEAM_LEAD', personCode: 'TLM' };
    expect(P().confirmPaystub('test-tl@test.blc.internal', '2026-12').ok).toBe(true);
  });

  test('no FX: a legacy CAD pay_currency is NOT converted for supplemental (rates are INR)', () => {
    store.DIM_STAFF_ROSTER[2].pay_currency = 'CAD';
    store.DIM_FX_RATES = [{ from_currency: 'CAD', to_currency: 'INR', rate: 60, effective_from: '2026-01-01' }];
    supp('S1', 'TLM', 'ADMIN', 1, 'APPROVED');
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(ofType('PAYROLL_SUPPLEMENTAL')[0].total_pay).toBe(400);
  });
});

describe('step 9 — timesheet gate', () => {
  test('anyone not confirmed → blocked, nothing written, reasons listed', () => {
    tsStatus = (half) => ({ period_closed: true, persons: half === '2026-12A'
      ? [{ person_code: 'DS1', status: 'DISPUTED', clients: [{ client_code: 'TEST-CLIENT', status: 'DISPUTED' }] }]
      : [] });
    const r = P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(r).toMatchObject({ blocked: true, warning: 'TIMESHEETS_NOT_CONFIRMED', processed: 0 });
    expect(r.unconfirmed).toEqual([
      { person_code: 'DS1', name: 'Test DS1', issues: ['2026-12A: TEST-CLIENT disputed'] },
      { person_code: 'QC1', name: 'Test QC1', issues: ['hours are on no client timesheet (job does not resolve to a client)'] }]);
    expect(ledger()).toEqual([]);
    expect(mails).toEqual([]);
  });

  test('forceRun runs anyway, logs who was unconfirmed and puts them in the summary', () => {
    tsStatus = () => ({ period_closed: false, persons: [{ person_code: 'DS1', status: 'PENDING', clients: [{ client_code: 'TEST-CLIENT', status: 'PENDING' }] },
                                                        { person_code: 'QC1', status: 'CONFIRMED', clients: [] }] });
    const r = P().runPayrollRun(HR, { periodId: '2026-12', forceRun: true });
    expect(r).toMatchObject({ processed: 2, forced: true });
    const log = logs.find(l => l[1] === 'PAYROLL_FORCE_RUN');
    expect(log[2]).toMatchObject({ actor: 'THR', actor_role: 'HR_ACCOUNTING' });
    expect(log[2].unconfirmed).toMatch(/DS1 \[2026-12A: TEST-CLIENT pending \(period not closed yet\)/);
    expect(mails.find(m => /Summary/.test(m.subject)).body).toMatch(/RUN ANYWAY — TIMESHEETS NOT CONFIRMED[\s\S]*DS1/);
  });

  test('forceRun does NOT bring in unapproved supplemental hours (decision 10)', () => {
    supp('S1', 'DS1', 'TRAINING', 2);
    tsStatus = () => ({ period_closed: true, persons: [] });
    P().runPayrollRun(CEO, { periodId: '2026-12', forceRun: true });
    expect(ofType('PAYROLL_SUPPLEMENTAL')).toEqual([]);
  });

  test('a re-run only gates people not yet calculated', () => {
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    tsStatus = () => ({ period_closed: true, persons: [] });     // would block everyone
    supp('S1', 'DS1', 'TRAINING', 1, 'APPROVED');
    const r = P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(r.blocked).toBeUndefined();
    expect(r.supplemental).toHaveLength(1);
  });
});

describe('step 10 — HR approval path', () => {
  test('HR runs payroll; the CEO is copied on the summary (not when the CEO runs it)', () => {
    P().runPayrollRun(HR, { periodId: '2026-12' });
    const s = mails.find(m => /Summary/.test(m.subject));
    expect(s).toMatchObject({ to: 'test-hr@test.blc.internal', cc: 'test-ceo@test.blc.internal' });
    expect(s.body).toMatch(/Run by: THR \(HR_ACCOUNTING\)/);
    store[L + '|2026-12'] = []; mails = [];
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    expect(mails.find(m => /Summary/.test(m.subject)).cc).toBeUndefined();
  });

  test('HR cannot run the supervisor bonus (BONUS_COMMIT stays CEO-only); PM/designer cannot run payroll', () => {
    expect(() => P().runBonusRun(HR, { periodId: '2026-12' })).toThrow(/BONUS_COMMIT/);
    expect(() => P().runPayrollRun(PM, { periodId: '2026-12' })).toThrow(/PAYROLL_RUN/);
    expect(() => P().runPayrollRun(DS1, { periodId: '2026-12' })).toThrow(/PAYROLL_RUN/);
    expect(() => P().approveAllPayroll(PM, '2026-12')).toThrow(/APPROVE_ALL_PAYROLL/);
    expect(ledger()).toEqual([]);
  });
});

describe('step 11 — period lock', () => {
  function runConfirmApprove(who) {
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    P().confirmPaystub(DS1, '2026-12');
    P().confirmPaystub(QC1, '2026-12');
    return P().approveAllPayroll(who, '2026-12');
  }

  test('HR approves → everyone processed → PAYROLL_PERIOD_LOCKED row; locked month refuses run, bonus, approve', () => {
    const r = runConfirmApprove(HR);
    expect(r).toMatchObject({ processed: 2, locked: true, awaiting_confirmation: [] });
    expect(ofType('PAYROLL_PERIOD_LOCKED')).toHaveLength(1);
    expect(ofType('PAYROLL_PERIOD_LOCKED')[0]).toMatchObject({ person_code: '', actor_code: 'THR', status: 'LOCKED' });
    expect(() => P().runPayrollRun(CEO, { periodId: '2026-12' })).toThrow(/2026-12 is locked .* running payroll is not allowed/);
    expect(() => P().runBonusRun(CEO, { periodId: '2026-12' })).toThrow(/locked/);
    expect(() => P().approveAllPayroll(CEO, '2026-12')).toThrow(/locked/);
  });

  test('not locked while someone has not confirmed', () => {
    P().runPayrollRun(CEO, { periodId: '2026-12' });
    P().confirmPaystub(DS1, '2026-12');
    expect(P().approveAllPayroll(CEO, '2026-12')).toMatchObject({ processed: 1, locked: false, awaiting_confirmation: ['QC1'] });
    P().confirmPaystub(QC1, '2026-12');
    expect(P().approveAllPayroll(CEO, '2026-12')).toMatchObject({ processed: 1, locked: true });
  });

  test('CEO-only unlock; then late supplemental is paid by a re-run and processed by a second approval (re-locks)', () => {
    runConfirmApprove(CEO);
    expect(() => P().unlockPayrollPeriod(HR, '2026-12', 'x')).toThrow(/PAYROLL_PERIOD_UNLOCK/);
    expect(P().unlockPayrollPeriod(CEO, '2026-12', 'late training hours')).toMatchObject({ ok: true });
    expect(ofType('PAYROLL_PERIOD_UNLOCKED')[0]).toMatchObject({ notes: 'late training hours', actor_code: 'TCEO' });
    expect(P().unlockPayrollPeriod(CEO, '2026-12')).toMatchObject({ ok: false });   // not locked any more
    supp('S1', 'DS1', 'TRAINING', 2, 'APPROVED');
    expect(P().runPayrollRun(CEO, { periodId: '2026-12' }).supplemental).toHaveLength(1);
    expect(store.MART_PAYROLL_SUMMARY.find(m => m.person_code === 'DS1').status).toBe('CONFIRMED');
    const a = P().approveAllPayroll(HR, '2026-12');
    expect(a).toMatchObject({ processed: 1, locked: true });
    expect(ofType('PAYROLL_PROCESSED').filter(x => x.person_code === 'DS1')).toHaveLength(2);
    expect(store.MART_PAYROLL_SUMMARY.find(m => m.person_code === 'DS1')).toMatchObject({ status: 'PROCESSED', total_pay: 3600 });
    expect(PayrollPeriodState.getLock('2026-12').locked).toBe(true);
  });
});

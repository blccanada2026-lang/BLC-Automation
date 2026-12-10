/**
 * timesheet-confirmation-handler.test.js — Priority 1 step 3 (2026-12-09)
 * Real RBAC (matrix + getActionScope), ValidationEngine, ClientTimesheetEngine
 * and TimesheetConfirmationEngine; in-memory DAL. Synthetic actors only (R10).
 * T1: happy path, RBAC denial, invalid input, duplicate — plus on-behalf
 * scope, cross-month replay, stale-hours rejection, and Mark as Sent.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_TIMESHEET_CONFIRMATIONS';
let store, appendCalls, ensureCalls, registered;

function actor(role, code) {
  return { email: 'test-' + code.toLowerCase() + '@test.blc.internal', role: role, personCode: code,
           displayName: 'Test ' + code, _rbacResolved: true };
}
const DS1 = actor('DESIGNER', 'DS1'), QC1 = actor('QC_REVIEWER', 'QC1'), TL = actor('TEAM_LEAD', 'TLM'),
      PM = actor('PM', 'TPM'), CEO = actor('CEO', 'TCEO'), HR = actor('HR_ACCOUNTING', 'THR'),
      ADMIN = actor('ADMIN', 'TADM'), CLIENT = actor('CLIENT', 'TCL');

function item(id, payload) { return { queue_id: id, payload_json: JSON.stringify(payload) }; }
function rows() { return store[T + '|2026-12'] || []; }

beforeEach(() => {
  appendCalls = []; ensureCalls = []; registered = {};
  store = {
    'VW_JOB_CURRENT_STATE': [
      { job_number: 'BLC-90001', client_code: 'TEST-CLIENT', product_code: 'TEST-PROD' },
      { job_number: 'BLC-90002', client_code: 'TEST-CLIENT', product_code: 'TEST-PROD' }
    ],
    'FACT_WORK_LOGS|2026-12': [
      { job_number: 'BLC-90001', actor_code: 'DS1', work_date: '2026-12-20', hours: 5 },
      { job_number: 'BLC-90002', actor_code: 'DS1', work_date: '2026-12-21', hours: 1 },
      { job_number: 'BLC-90002', actor_code: 'QC1', work_date: '2026-12-22', hours: 2 }
    ]
  };
  global.Config = { TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
                              DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER', DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER',
                              FACT_TIMESHEET_CONFIRMATIONS: T },
                    FORM_TYPES: { TIMESHEET_CONFIRM: 'TIMESHEET_CONFIRM', TIMESHEET_CLIENT_SENT: 'TIMESHEET_CLIENT_SENT', TIMESHEET_CLIENT_UNLOCK: 'TIMESHEET_CLIENT_UNLOCK' },
                    isDev: () => true };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => {
      if (t === T && !(key(t, o) in store)) throw Object.assign(new Error('no tab'), { code: 'SHEET_NOT_FOUND' });
      return (store[key(t, o)] || []).slice();
    },
    readWhere: (t, c, o) => DAL.readAll(t, o).filter(r => Object.keys(c).every(k => r[k] === c[k])),
    ensurePartition: (t, p, m) => { ensureCalls.push([t, p, m]); if (!store[t + '|' + p]) store[t + '|' + p] = []; },
    appendRow: (t, r, o) => { appendCalls.push(o); store[key(t, o)].push(Object.assign({}, r)); }
  };
  global.Logger = { info() {}, warn() {}, error() {}, log() {} };
  global.Identifiers = { generateId: () => 'EVT-' + Math.random().toString(36).slice(2),
                         buildIdempotencyKey: (...p) => p.join('_').toUpperCase() };
  global.QueueProcessor = { registerHandler: (f, fn) => { registered[f] = fn; } };
  global.isMigratedWorkLog = () => false;
  loadSrc('../src/00-foundation/Constants.gs');
  loadSrc('../src/02-security/RBAC.gs');
  loadSrc('../src/04-validation/ValidationEngine.gs');
  loadSrc('../src/11-reporting/ClientTimesheetEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationHandler.gs');
  jest.useFakeTimers().setSystemTime(new Date(2027, 0, 3, 10));   // January — 12B is closed
});
afterEach(() => jest.useRealTimers());

const H = () => TimesheetConfirmationHandler;
const E = () => TimesheetConfirmationEngine;
const ds1Line = () => E().getDesignerTimesheet('DS1', '2026-12B').clients[0];
const payload = (o) => Object.assign({ period_id: '2026-12B', client_code: 'TEST-CLIENT', action: 'CONFIRMED',
  total_hours: ds1Line().total_hours, entries_hash: ds1Line().entries_hash }, o || {});

test('registers both form types', () => {
  expect(Object.keys(registered).sort()).toEqual(['TIMESHEET_CLIENT_SENT', 'TIMESHEET_CLIENT_UNLOCK', 'TIMESHEET_CONFIRM']);
});

describe('TIMESHEET_CONFIRM', () => {
  test('happy path: designer confirms own hours → one row in the 12B month partition (written in January)', () => {
    expect(H().handle(item('Q1', payload()), DS1)).toMatchObject({ success: true, status: 'CONFIRMED' });
    expect(ensureCalls).toEqual([[T, '2026-12', 'TimesheetConfirmationHandler']]);
    expect(appendCalls[0]).toEqual({ callerModule: 'TimesheetConfirmationHandler', periodId: '2026-12' });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ person_code: 'DS1', created_by: 'DS1', actor_role: 'DESIGNER',
      action: 'CONFIRMED', total_hours: 6, confirmed_on_behalf: 'FALSE', idempotency_key: 'TIMESHEET_CONFIRM_Q1' });
    expect(E().getDesignerTimesheet('DS1', '2026-12B').clients[0].status).toBe('CONFIRMED');
  });

  test('QC_REVIEWER alias, TEAM_LEAD and PM may confirm their own', () => {
    store['FACT_WORK_LOGS|2026-12'].push({ job_number: 'BLC-90001', actor_code: 'TLM', work_date: '2026-12-20', hours: 1 },
                                         { job_number: 'BLC-90001', actor_code: 'TPM', work_date: '2026-12-20', hours: 1 });
    const own = (a) => { const l = E().getDesignerTimesheet(a.personCode, '2026-12B').clients[0];
      return H().handle(item('Q-' + a.personCode, payload({ total_hours: l.total_hours, entries_hash: l.entries_hash })), a); };
    [QC1, TL, PM].forEach(a => expect(own(a)).toMatchObject({ success: true, status: 'CONFIRMED' }));
  });

  test('RBAC denial: ADMIN and CLIENT have no TIMESHEET_CONFIRM — nothing written', () => {
    expect(() => H().handle(item('Q2', payload()), ADMIN)).toThrow(/permission/i);
    expect(() => H().handle(item('Q3', payload()), CLIENT)).toThrow(/permission/i);
    expect(rows()).toHaveLength(0);
  });

  test('on behalf: PM, TEAM_LEAD, designer refused; CEO and HR allowed with confirmed_on_behalf TRUE', () => {
    [PM, TL, QC1].forEach(a => expect(() => H().handle(item('QX' + a.personCode, payload({ person_code: 'DS1' })), a))
      .toThrow(/own timesheet/));
    expect(rows()).toHaveLength(0);
    expect(H().handle(item('Q4', payload({ person_code: 'ds1' })), HR)).toMatchObject({ success: true });
    expect(rows()[0]).toMatchObject({ person_code: 'DS1', created_by: 'THR', actor_role: 'HR_ACCOUNTING', confirmed_on_behalf: 'TRUE' });
    expect(H().handle(item('Q5', payload({ person_code: 'DS1', action: 'DISPUTED', dispute_notes: 'n' })), CEO)).toMatchObject({ success: true });
    expect(rows()[1]).toMatchObject({ created_by: 'TCEO', confirmed_on_behalf: 'TRUE' });
  });

  test('CEO confirming own code is not on-behalf', () => {
    store['FACT_WORK_LOGS|2026-12'].push({ job_number: 'BLC-90001', actor_code: 'TCEO', work_date: '2026-12-20', hours: 1 });
    const l = E().getDesignerTimesheet('TCEO', '2026-12B').clients[0];
    H().handle(item('Q6', payload({ total_hours: l.total_hours, entries_hash: l.entries_hash })), CEO);
    expect(rows()[0].confirmed_on_behalf).toBe('FALSE');
  });

  test('invalid input throws (malformed); business rejection returns without writing or throwing', () => {
    expect(() => H().handle(item('Q7', payload({ action: 'MAYBE' })), DS1)).toThrow();
    expect(() => H().handle({ queue_id: 'Q8', payload_json: '{bad' }, DS1)).toThrow(/invalid JSON/);
    const stale = H().handle(item('Q9', payload({ total_hours: 5 })), DS1);
    expect(stale.success).toBe(false);
    expect(stale.errors.join()).toMatch(/HOURS_CHANGED/);
    expect(H().handle(item('Q10', payload({ action: 'DISPUTED' })), DS1).errors.join()).toMatch(/dispute_notes/);
    expect(rows()).toHaveLength(0);
  });

  test('period not closed → rejected', () => {
    jest.setSystemTime(new Date(2026, 11, 28));
    expect(H().handle(item('Q11', payload()), DS1)).toMatchObject({ success: false });
    expect(rows()).toHaveLength(0);
  });

  test('duplicate: the same queue item replayed (in a later month) writes nothing', () => {
    H().handle(item('Q12', payload()), DS1);
    jest.setSystemTime(new Date(2027, 1, 2));
    expect(H().handle(item('Q12', payload()), DS1)).toEqual({ success: true, status: 'DUPLICATE' });
    expect(rows()).toHaveLength(1);
  });

  test('re-confirming unchanged lines is a no-op; dispute → confirm writes', () => {
    H().handle(item('Q13', payload({ action: 'DISPUTED', dispute_notes: 'missing hour' })), DS1);
    expect(H().handle(item('Q14', payload()), DS1)).toMatchObject({ status: 'CONFIRMED' });
    expect(H().handle(item('Q15', payload()), DS1)).toMatchObject({ status: 'ALREADY_CONFIRMED' });
    expect(rows().map(r => r.action)).toEqual(['DISPUTED', 'CONFIRMED']);
  });
});

describe('TIMESHEET_CLIENT_SENT (Mark as Sent)', () => {
  const sent = (id) => item(id, { period_id: '2026-12B', client_code: 'test-client' });

  test('HR marks sent before all confirm → lock row, client LOCKED; second request is a no-op', () => {
    expect(H().handleMarkSent(sent('S1'), HR)).toMatchObject({ success: true, status: 'SENT_TO_CLIENT', ready: false });
    expect(rows()[0]).toMatchObject({ action: 'SENT_TO_CLIENT', person_code: '', client_code: 'TEST-CLIENT',
      created_by: 'THR', total_hours: 8, dispute_notes: 'Sent before all confirmations were in' });
    expect(E().getConfirmationStatus('2026-12B').clients[0].state).toBe('LOCKED');
    expect(H().handleMarkSent(sent('S2'), CEO)).toMatchObject({ status: 'ALREADY_SENT' });
    expect(rows()).toHaveLength(1);
  });

  test('late confirmation after the lock is still recorded', () => {
    H().handleMarkSent(sent('S3'), CEO);
    expect(H().handle(item('Q16', payload()), DS1)).toMatchObject({ status: 'CONFIRMED' });
    expect(E().getConfirmationStatus('2026-12B').clients[0]).toMatchObject({ state: 'LOCKED', confirmed_count: 1 });
  });

  test('designer, TL and PM cannot mark sent', () => {
    [DS1, TL, PM].forEach(a => expect(() => H().handleMarkSent(sent('S4' + a.personCode), a)).toThrow());
    expect(rows()).toHaveLength(0);
  });

  test('no hours for the client → rejected, nothing written', () => {
    expect(H().handleMarkSent(item('S5', { period_id: '2026-12B', client_code: 'TEST-CLIENT-X' }), HR))
      .toMatchObject({ success: false });
    expect(rows()).toHaveLength(0);
  });
});

describe('TIMESHEET_CLIENT_UNLOCK (CEO only)', () => {
  const unlock = (id, extra) => item(id, Object.assign({ period_id: '2026-12B', client_code: 'TEST-CLIENT' }, extra || {}));

  test('CEO unlocks a locked client: UNLOCK_SENT row appended, lock row kept, client no longer LOCKED', () => {
    H().handleMarkSent(item('S1', { period_id: '2026-12B', client_code: 'TEST-CLIENT' }), HR);
    expect(H().handleUnlock(unlock('U1', { reason: 'sent by mistake' }), CEO)).toMatchObject({ success: true, status: 'UNLOCKED' });
    expect(rows().map(r => r.action)).toEqual(['SENT_TO_CLIENT', 'UNLOCK_SENT']);
    expect(rows()[1]).toMatchObject({ created_by: 'TCEO', dispute_notes: 'sent by mistake', person_code: '' });
    expect(E().getConfirmationStatus('2026-12B').clients[0].state).toBe('IN_PROGRESS');
    expect(H().handleMarkSent(item('S2', { period_id: '2026-12B', client_code: 'TEST-CLIENT' }), HR)).toMatchObject({ status: 'SENT_TO_CLIENT' });
    expect(E().getConfirmationStatus('2026-12B').clients[0].state).toBe('LOCKED');
  });

  test('HR, ADMIN, PM, designer cannot unlock', () => {
    H().handleMarkSent(item('S1', { period_id: '2026-12B', client_code: 'TEST-CLIENT' }), HR);
    [HR, ADMIN, PM, DS1].forEach(a => expect(() => H().handleUnlock(unlock('U' + a.personCode), a)).toThrow(/permission/i));
    expect(rows()).toHaveLength(1);
  });

  test('not locked → rejected without writing; replayed queue item is a duplicate', () => {
    expect(H().handleUnlock(unlock('U2'), CEO)).toMatchObject({ success: false });
    expect(rows()).toHaveLength(0);
    H().handleMarkSent(item('S1', { period_id: '2026-12B', client_code: 'TEST-CLIENT' }), HR);
    H().handleUnlock(unlock('U3'), CEO);
    expect(H().handleUnlock(unlock('U3'), CEO)).toEqual({ success: true, status: 'DUPLICATE' });
    expect(rows()).toHaveLength(2);
  });
});

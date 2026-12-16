/**
 * timesheet-confirmation-engine.test.js — Priority 1 step 2 (2026-12-09)
 * Real ClientTimesheetEngine aggregation + TimesheetConfirmationEngine over
 * an in-memory DAL. Synthetic actors/clients only (R10).
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const CONF = 'FACT_TIMESHEET_CONFIRMATIONS';
let store, confPartitionMissing;

function wl(job, actor, date, hours, extra) {
  return Object.assign({ job_number: job, actor_code: actor, work_date: date, hours: hours, event_type: 'WORK_LOG_SUBMITTED' }, extra || {});
}
function conf(person, client, action, total, hash, extra) {
  return Object.assign({ event_id: 'E' + Math.random(), period_id: '2026-12A', person_code: person, client_code: client,
                         action: action, total_hours: total, entries_hash: hash, dispute_notes: '' }, extra || {});
}

beforeEach(() => {
  confPartitionMissing = false;
  store = {
    'VW_JOB_CURRENT_STATE': [
      { job_number: 'BLC-90001', client_code: 'TEST-CLIENT', product_code: 'TEST-PROD', client_job_ref: 'R1' },
      { job_number: 'BLC-90002', client_code: 'TEST-CLIENT', product_code: 'TEST-PROD', client_job_ref: 'R2' },
      { job_number: 'BLC-90003', client_code: 'TEST-CLIENT-B', product_code: 'TEST-PROD', client_job_ref: 'R3' }
    ],
    'FACT_WORK_LOGS|2026-12': [
      wl('BLC-90001', 'DS1', '2026-12-02', 3),
      wl('BLC-90001', 'DS1', '2026-12-04', 2),
      wl('BLC-90002', 'DS1', '2026-12-05', 1),
      wl('BLC-90002', 'QC1', '2026-12-06', 1.5),
      wl('BLC-90003', 'DS1', '2026-12-07', 4),
      wl('BLC-90003', 'DS1', '2026-12-20', 9),          // 12B — outside 12A window
      wl('BLC-90001', 'QC1', '2026-12-03', 2),
      wl('BLC-90001', 'QC1', '2026-12-03', -2, { event_type: 'WORK_LOG_AMENDED' })   // nets to zero
    ],
    'DIM_CLIENT_MASTER': [{ client_code: 'TEST-CLIENT', client_name: 'Test Client' },
                          { client_code: 'TEST-CLIENT-B', client_name: 'Test Client B' }],
    'DIM_STAFF_ROSTER':  [{ person_code: 'DS1', name: 'Test Designer' }, { person_code: 'QC1', name: 'Test QC' }]
  };
  store[CONF + '|2026-12'] = [];
  global.Config = { TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
    DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER', DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', DIM_PRODUCT_RATES: 'DIM_PRODUCT_RATES',
    FACT_TIMESHEET_CONFIRMATIONS: CONF } };
  global.DAL = { readAll: (t, o) => {
    const key = o && o.periodId ? t + '|' + o.periodId : t;
    if (t === CONF && confPartitionMissing) { const e = new Error('[DAL:SHEET_NOT_FOUND]'); e.code = 'SHEET_NOT_FOUND'; throw e; }
    if (t === CONF && !(key in store)) throw Object.assign(new Error('wrong partition ' + key), { code: 'SHEET_NOT_FOUND_UNEXPECTED' });
    return (store[key] || []).slice();
  } };
  global.Logger = { info() {}, warn() {}, error() {} };
  global.isMigratedWorkLog = () => false;
  loadSrc('../src/11-reporting/ClientTimesheetEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationEngine.gs');
});

const E = () => TimesheetConfirmationEngine;
const lineHash = (lines) => E().hashLines(lines);

describe('reuse of ClientTimesheetEngine', () => {
  test('per-client getEntries output is unchanged (no client_code field added)', () => {
    const per = ClientTimesheetEngine.getEntries('TEST-CLIENT', '2026-12A');
    expect(per.map(e => [e.job_number, e.designer_code, e.hours])).toEqual(
      [['BLC-90001', 'DS1', 5], ['BLC-90002', 'DS1', 1], ['BLC-90002', 'QC1', 1.5]]);
    per.forEach(e => expect(e).not.toHaveProperty('client_code'));
  });
  test('getAllEntries = union of per-client entries, each tagged with client_code', () => {
    const all = ClientTimesheetEngine.getAllEntries('2026-12A');
    const strip = (e) => { const c = Object.assign({}, e); delete c.client_code; return c; };
    expect(all.filter(e => e.client_code === 'TEST-CLIENT').map(strip)).toEqual(ClientTimesheetEngine.getEntries('TEST-CLIENT', '2026-12A'));
    expect(all.filter(e => e.client_code === 'TEST-CLIENT-B').map(strip)).toEqual(ClientTimesheetEngine.getEntries('TEST-CLIENT-B', '2026-12A'));
  });
});

describe('getDesignerTimesheet', () => {
  test('groups the person\'s lines by client with totals and hash; window + netting from the client sheet', () => {
    const t = E().getDesignerTimesheet('ds1', '2026-12A');
    expect(t.person_code).toBe('DS1');
    expect(t.total_hours).toBe(10);
    expect(t.clients.map(c => [c.client_code, c.client_name, c.total_hours, c.status])).toEqual(
      [['TEST-CLIENT', 'Test Client', 6, 'PENDING'], ['TEST-CLIENT-B', 'Test Client B', 4, 'PENDING']]);
    expect(t.clients[0].lines.map(l => [l.job_number, l.work_date, l.hours])).toEqual(
      [['BLC-90001', '2026-12-02', 5], ['BLC-90002', '2026-12-05', 1]]);
    expect(t.clients[0].entries_hash).toBe(lineHash([{ job_number: 'BLC-90001', hours: 5 }, { job_number: 'BLC-90002', hours: 1 }]));
  });
  test('a person with no hours gets an empty list', () => {
    expect(E().getDesignerTimesheet('NOBODY', '2026-12A')).toMatchObject({ total_hours: 0, clients: [] });
  });
  test('invalid period throws', () => {
    expect(() => E().getDesignerTimesheet('DS1', '2026-12')).toThrow(/invalid period/);
  });
});

describe('status rules', () => {
  const h = () => E().getDesignerTimesheet('DS1', '2026-12A').clients[0].entries_hash;

  test('no partition yet → everyone PENDING (not an error)', () => {
    confPartitionMissing = true;
    expect(E().getConfirmationStatus('2026-12A').summary).toMatchObject({ people: 2, pending: 2, confirmed: 0 });
  });

  test('matching CONFIRMED counts; client ready only when all on it confirm', () => {
    const hash = h();
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, hash));
    expect(E().isClientReady('TEST-CLIENT', '2026-12A')).toBe(false);          // QC1 still pending
    const qcHash = lineHash([{ job_number: 'BLC-90002', hours: 1.5 }]);
    store[CONF + '|2026-12'].push(conf('QC1', 'TEST-CLIENT', 'CONFIRMED', 1.5, qcHash));
    expect(E().isClientReady('TEST-CLIENT', '2026-12A')).toBe(true);
    expect(E().getAllReadyClients('2026-12A')).toEqual(['TEST-CLIENT']);
  });

  test('hours changed after confirming → PENDING with changed_since_confirmed', () => {
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, h()));
    store['FACT_WORK_LOGS|2026-12'].push(wl('BLC-90002', 'DS1', '2026-12-08', 0.5));
    const c = E().getDesignerTimesheet('DS1', '2026-12A').clients[0];
    expect(c).toMatchObject({ status: 'PENDING', changed_since_confirmed: true, total_hours: 6.5 });
  });

  test('hours moved between jobs at the same total still invalidates the confirmation', () => {
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, h()));
    store['FACT_WORK_LOGS|2026-12'].push(wl('BLC-90001', 'DS1', '2026-12-09', -1, { event_type: 'WORK_LOG_AMENDED' }));
    store['FACT_WORK_LOGS|2026-12'].push(wl('BLC-90002', 'DS1', '2026-12-09', 1));
    const c = E().getDesignerTimesheet('DS1', '2026-12A').clients[0];
    expect(c.total_hours).toBe(6);
    expect(c.status).toBe('PENDING');
  });

  test('latest row wins: DISPUTED then CONFIRMED → CONFIRMED; CONFIRMED then DISPUTED → DISPUTED', () => {
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'DISPUTED', 6, h(), { dispute_notes: 'missing 1h' }));
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0]).toMatchObject({ status: 'DISPUTED', dispute_notes: 'missing 1h' });
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, h()));
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0].status).toBe('CONFIRMED');
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'DISPUTED', 6, h(), { dispute_notes: 'x' }));
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0].status).toBe('DISPUTED');
  });

  test('rows for the other half-month in the same partition are ignored', () => {
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, h(), { period_id: '2026-12B' }));
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0].status).toBe('PENDING');
  });

  test('a client with no hours is never ready', () => {
    expect(E().isClientReady('TEST-CLIENT-EMPTY', '2026-12A')).toBe(false);
  });

  test('pending list excludes disputed and confirmed', () => {
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'DISPUTED', 6, h(), { dispute_notes: 'n' }));
    expect(E().getPendingConfirmations('2026-12A')).toEqual([
      { person_code: 'DS1', name: 'Test Designer', clients: ['TEST-CLIENT-B'], pending_hours: 4, reminders_sent: [], last_reminder_at: '' },
      { person_code: 'QC1', name: 'Test QC', clients: ['TEST-CLIENT'], pending_hours: 1.5, reminders_sent: [], last_reminder_at: '' }
    ]);
    // a locked client no longer counts as pending; reminder rows are tracked, not treated as confirmations
    store[CONF + '|2026-12'].push({ period_id: '2026-12A', person_code: '', client_code: 'TEST-CLIENT', action: 'SENT_TO_CLIENT' },
                                  { period_id: '2026-12A', person_code: 'DS1', client_code: '', action: 'REMINDER_SENT',
                                    dispute_notes: 'DAY3', created_at: '2026-12-18T07:00:00Z' });
    expect(E().getPendingConfirmations('2026-12A')).toEqual([
      { person_code: 'DS1', name: 'Test Designer', clients: ['TEST-CLIENT-B'], pending_hours: 4, reminders_sent: ['DAY3'],
        last_reminder_at: '2026-12-18T07:00:00Z' }
    ]);
    expect(E().getRemindersSent('2026-12A').DS1.DAY3.action).toBe('REMINDER_SENT');
  });
});

describe('validateSubmission', () => {
  const after = new Date(2026, 11, 16, 0, 0, 1);
  const sub = (o) => Object.assign({ person_code: 'DS1', period_id: '2026-12A', client_code: 'TEST-CLIENT',
    action: 'CONFIRMED', total_hours: 6, entries_hash: E().getDesignerTimesheet('DS1', '2026-12A').clients[0].entries_hash }, o || {});

  test('valid confirm', () => {
    expect(E().validateSubmission(sub(), after)).toMatchObject({ valid: true, errors: [] });
  });
  test('period not closed yet', () => {
    expect(E().validateSubmission(sub(), new Date(2026, 11, 15, 23, 59)).errors[0]).toMatch(/not closed/);
  });
  test('stale page: total or hash differs → HOURS_CHANGED', () => {
    expect(E().validateSubmission(sub({ total_hours: 5 }), after).errors.join()).toMatch(/HOURS_CHANGED/);
    expect(E().validateSubmission(sub({ entries_hash: 'deadbeef' }), after).errors.join()).toMatch(/HOURS_CHANGED/);
  });
  test('dispute needs notes; bad action; no hours on that client', () => {
    expect(E().validateSubmission(sub({ action: 'DISPUTED' }), after).errors.join()).toMatch(/dispute_notes/);
    expect(E().validateSubmission(sub({ action: 'MAYBE' }), after).errors.join()).toMatch(/action/);
    expect(E().validateSubmission(sub({ client_code: 'TEST-CLIENT-X' }), after).errors.join()).toMatch(/No hours/);
  });
  test('bad period format', () => {
    expect(E().validateSubmission(sub({ period_id: '2026-12' }), after)).toMatchObject({ valid: false });
  });
});

test('partitionOf maps a half-month period to its month', () => {
  expect(E().partitionOf('2026-12B')).toBe('2026-12');
});

test('entries_hash is always a v1:-prefixed string (never coerced to a number by Sheets)', () => {
  for (let i = 0; i < 300; i++) expect(E().hashLines([{ job_number: 'BLC-' + i, hours: i / 4 }])).toMatch(/^v1:[0-9a-f]{8}$/);
});

describe('client lock (Mark as Sent) + on-behalf', () => {
  const after = new Date(2026, 11, 16, 1);
  const sent = (client, extra) => Object.assign({ event_id: 'S' + Math.random(), period_id: '2026-12A', person_code: '',
    client_code: client, action: 'SENT_TO_CLIENT', total_hours: 7.5, created_by: 'THR', created_at: '2026-12-17T10:00:00Z' }, extra || {});

  test('LOCKED overrides READY / IN_PROGRESS; lock row is never treated as a person confirmation', () => {
    store[CONF + '|2026-12'].push(sent('TEST-CLIENT'));
    const st = E().getConfirmationStatus('2026-12A');
    const c = st.clients.find(x => x.client_code === 'TEST-CLIENT');
    expect(c).toMatchObject({ state: 'LOCKED', locked: true, ready: false, sent_by: 'THR', confirmed_count: 0, total_count: 2 });
    expect(st.persons.map(p => p.person_code)).toEqual(['DS1', 'QC1']);       // no '' person from the lock row
    expect(st.summary).toMatchObject({ locked_clients: 1, ready_clients: 0 });
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0]).toMatchObject({ locked: true, status: 'PENDING' });
  });

  test('late confirmation after lock is still recorded and shown; locked client leaves the ready list', () => {
    store[CONF + '|2026-12'].push(sent('TEST-CLIENT-B'));
    const h = E().getDesignerTimesheet('DS1', '2026-12A').clients[1].entries_hash;
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT-B', 'CONFIRMED', 4, h));
    const c = E().getConfirmationStatus('2026-12A').clients.find(x => x.client_code === 'TEST-CLIENT-B');
    expect(c).toMatchObject({ state: 'LOCKED', ready: true, confirmed_count: 1 });
    expect(E().getAllReadyClients('2026-12A')).toEqual([]);
    expect(E().isClientReady('TEST-CLIENT-B', '2026-12A')).toBe(true);
  });

  test('on-behalf flag and actor come through (Sheets may return TRUE as a boolean or string)', () => {
    const h = E().getDesignerTimesheet('DS1', '2026-12A').clients[0].entries_hash;
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, h, { created_by: 'THR', confirmed_on_behalf: true }));
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0]).toMatchObject({ status: 'CONFIRMED', on_behalf: true, acted_by: 'THR' });
    store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'CONFIRMED', 6, h, { created_by: 'DS1', confirmed_on_behalf: 'FALSE' }));
    expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0].on_behalf).toBe(false);
  });

  test('validateMarkSent: allowed before everyone confirms; reports ready/locked; refuses open period or no hours', () => {
    expect(E().validateMarkSent('2026-12A', 'TEST-CLIENT', after)).toMatchObject({ valid: true, ready: false, already_locked: false, total_hours: 7.5 });
    expect(E().validateMarkSent('2026-12A', 'TEST-CLIENT', new Date(2026, 11, 10)).errors.join()).toMatch(/not closed/);
    expect(E().validateMarkSent('2026-12A', 'TEST-CLIENT-X', after).errors.join()).toMatch(/No hours/);
    store[CONF + '|2026-12'].push(sent('TEST-CLIENT'));
    expect(E().validateMarkSent('2026-12A', 'TEST-CLIENT', after).already_locked).toBe(true);
  });

  test('validateSubmission never accepts SENT_TO_CLIENT as a person action', () => {
    const s = { person_code: 'DS1', period_id: '2026-12A', client_code: 'TEST-CLIENT', action: 'SENT_TO_CLIENT', total_hours: 6,
                entries_hash: E().getDesignerTimesheet('DS1', '2026-12A').clients[0].entries_hash };
    expect(E().validateSubmission(s, after).errors.join()).toMatch(/action must be/);
  });
});

test('getDefaultPeriod = most recent closed half-month', () => {
  expect(E().getDefaultPeriod(new Date(2027, 0, 3))).toBe('2026-12B');
  expect(E().getDefaultPeriod(new Date(2026, 11, 15))).toBe('2026-11B');
  expect(E().getDefaultPeriod(new Date(2026, 11, 16))).toBe('2026-12A');
});

test('getRecentPeriods steps back across the year boundary', () => {
  expect(E().getRecentPeriods(4, new Date(2027, 0, 20))).toEqual(['2027-01A', '2026-12B', '2026-12A', '2026-11B']);
});

test('latest lock/unlock row decides: SENT → UNLOCK → not locked; SENT again → locked', () => {
  const row = (action) => ({ event_id: 'L' + Math.random(), period_id: '2026-12A', person_code: '', client_code: 'TEST-CLIENT',
                             action, created_by: 'TCEO', created_at: '2026-12-17T10:00:00Z' });
  store[CONF + '|2026-12'].push(row('SENT_TO_CLIENT'));
  expect(E().getClientLock('TEST-CLIENT', '2026-12A')).not.toBeNull();
  store[CONF + '|2026-12'].push(row('UNLOCK_SENT'));
  expect(E().getClientLock('TEST-CLIENT', '2026-12A')).toBeNull();
  const st = E().getConfirmationStatus('2026-12A');
  expect(st.clients.find(c => c.client_code === 'TEST-CLIENT').state).toBe('IN_PROGRESS');
  expect(st.persons.map(p => p.person_code)).toEqual(['DS1', 'QC1']);   // unlock row is not a person
  store[CONF + '|2026-12'].push(row('SENT_TO_CLIENT'));
  expect(E().getConfirmationStatus('2026-12A').clients.find(c => c.client_code === 'TEST-CLIENT').state).toBe('LOCKED');
});

test('a dispute holds only while the disputed lines are unchanged; fixed hours → PENDING again, note kept', () => {
  const h = E().getDesignerTimesheet('DS1', '2026-12A').clients[0].entries_hash;
  store[CONF + '|2026-12'].push(conf('DS1', 'TEST-CLIENT', 'DISPUTED', 6, h, { dispute_notes: 'BLC-90002 should be 2h' }));
  expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0].status).toBe('DISPUTED');
  store['FACT_WORK_LOGS|2026-12'].push(wl('BLC-90002', 'DS1', '2026-12-05', 1, { event_type: 'WORK_LOG_AMENDED' }));  // HR fixes it
  expect(E().getDesignerTimesheet('DS1', '2026-12A').clients[0]).toMatchObject({ status: 'PENDING', changed_since_confirmed: true,
    last_action: 'DISPUTED', dispute_notes: 'BLC-90002 should be 2h', total_hours: 7 });
  expect(E().getPendingConfirmations('2026-12A').map(p => p.person_code)).toContain('DS1');
});

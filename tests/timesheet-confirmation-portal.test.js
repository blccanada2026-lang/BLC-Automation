/**
 * timesheet-confirmation-portal.test.js — Priority 1 step 4 (2026-12-09)
 * portal_* → queue → real TimesheetConfirmationHandler → engine, end to end.
 * The fake QueueProcessor runs the registered handler like the real one
 * (resolve actor from submitter_email, call handler(item, actor)).
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_TIMESHEET_CONFIRMATIONS';
let store, queue, registered, queueBusy;
const ACTORS = {
  'tok-ds1': { email: 'test-designer@test.blc.internal', role: 'DESIGNER',      personCode: 'DS1' },
  'tok-tl':  { email: 'test-tl@test.blc.internal',       role: 'TEAM_LEAD',     personCode: 'TLM' },
  'tok-pm':  { email: 'test-pm@test.blc.internal',       role: 'PM',            personCode: 'TPM' },
  'tok-hr':  { email: 'test-hr@test.blc.internal',       role: 'HR_ACCOUNTING', personCode: 'THR' },
  'tok-ceo': { email: 'test-ceo@test.blc.internal',      role: 'CEO',           personCode: 'TCEO' }
};
const byEmail = (e) => Object.values(ACTORS).find(a => a.email === e);

beforeEach(() => {
  queue = []; registered = {}; queueBusy = false;
  store = {
    VW_JOB_CURRENT_STATE: [{ job_number: 'BLC-90001', client_code: 'TEST-CLIENT', product_code: 'TEST-PROD' }],
    'FACT_WORK_LOGS|2026-12': [
      { job_number: 'BLC-90001', actor_code: 'DS1', work_date: '2026-12-20', hours: 5 },
      { job_number: 'BLC-90001', actor_code: 'QC1', work_date: '2026-12-21', hours: 2 }
    ],
    DIM_CLIENT_MASTER: [{ client_code: 'TEST-CLIENT', client_name: 'Test Client' }],
    DIM_STAFF_ROSTER:  [{ person_code: 'DS1', name: 'Test Designer' }, { person_code: 'QC1', name: 'Test QC' }]
  };
  global.Config = { TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
      DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER', DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', FACT_TIMESHEET_CONFIRMATIONS: T },
    FORM_TYPES: { TIMESHEET_CONFIRM: 'TIMESHEET_CONFIRM', TIMESHEET_CLIENT_SENT: 'TIMESHEET_CLIENT_SENT', TIMESHEET_CLIENT_UNLOCK: 'TIMESHEET_CLIENT_UNLOCK' }, isDev: () => true };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => { if (t === T && !(key(t, o) in store)) throw Object.assign(new Error('x'), { code: 'SHEET_NOT_FOUND' });
                         return (store[key(t, o)] || []).slice(); },
    readWhere: (t, c, o) => DAL.readAll(t, o).filter(r => Object.keys(c).every(k => r[k] === c[k])),
    ensurePartition: (t, p) => { if (!store[t + '|' + p]) store[t + '|' + p] = []; },
    appendRow: (t, r, o) => store[key(t, o)].push(Object.assign({}, r))
  };
  global.Logger = { info() {}, warn() {}, error() {}, log() {} };
  global.Identifiers = { generateId: () => 'EVT-' + Math.random().toString(36).slice(2),
                         buildIdempotencyKey: (...p) => p.join('_').toUpperCase() };
  global.isMigratedWorkLog = () => false;
  global.PortalAuth = { resolveEmail: (t) => { if (!ACTORS[t]) throw new Error('bad token'); return ACTORS[t].email; } };
  global.PortalData = { writeQueueItem: (ft, pj, email) => { const id = 'Q' + (queue.length + 1);
    queue.push({ queue_id: id, form_type: ft, payload_json: pj, submitter_email: email, status: 'PENDING' }); return id; } };
  global.QueueProcessor = {
    registerHandler: (f, fn) => { registered[f] = fn; },
    processQueue: () => { if (queueBusy) return;
      queue.filter(q => q.status === 'PENDING').forEach(q => {
        try { registered[q.form_type](q, RBAC.resolveActor(q.submitter_email)); q.status = 'COMPLETED'; }
        catch (e) { q.status = 'FAILED'; q.error = e.message; } }); }
  };
  loadSrc('../src/00-foundation/Constants.gs');
  loadSrc('../src/02-security/RBAC.gs');
  RBAC.resolveActor = (email) => Object.assign({ displayName: 'x', _rbacResolved: true }, byEmail(email));
  loadSrc('../src/04-validation/ValidationEngine.gs');
  loadSrc('../src/11-reporting/ClientTimesheetEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationEngine.gs');
  loadSrc('../src/11-reporting/TimesheetConfirmationHandler.gs');
  loadSrc('../src/07-portal/TimesheetConfirmationPortal.gs');
  jest.useFakeTimers().setSystemTime(new Date(2027, 0, 3, 10));
});
afterEach(() => jest.useRealTimers());

const J = (s) => JSON.parse(s);
const mine = (tok, pid, pc) => J(portal_getMyTimesheetForConfirmation(tok, pid || '', pc || ''));
const pay = (t, extra) => JSON.stringify(Object.assign({ period_id: t.period_id, client_code: t.clients[0].client_code,
  total_hours: t.clients[0].total_hours, entries_hash: t.clients[0].entries_hash }, extra || {}));

test('designer loads own timesheet (default = most recent closed period) and confirms end to end', () => {
  const t = mine('tok-ds1');
  expect(t).toMatchObject({ period_id: '2026-12B', person_code: 'DS1', self_code: 'DS1', can_act_for_others: false, on_behalf: false });
  expect(t.periods[0]).toBe('2026-12B');
  expect(J(portal_confirmTimesheet('tok-ds1', pay(t)))).toMatchObject({ ok: true, status: 'CONFIRMED' });
  expect(mine('tok-ds1').clients[0].status).toBe('CONFIRMED');
});

test('dispute needs notes — refused synchronously, nothing queued', () => {
  const t = mine('tok-ds1');
  const r = J(portal_disputeTimesheet('tok-ds1', pay(t)));
  expect(r.ok).toBe(false);
  expect(r.errors.join()).toMatch(/dispute_notes/);
  expect(queue).toHaveLength(0);
  expect(J(portal_disputeTimesheet('tok-ds1', pay(t, { dispute_notes: 'missing 1h on 12-22' })))).toMatchObject({ ok: true, status: 'DISPUTED' });
});

test('stale page (hours changed after load) → HOURS_CHANGED, nothing queued', () => {
  const t = mine('tok-ds1');
  store['FACT_WORK_LOGS|2026-12'].push({ job_number: 'BLC-90001', actor_code: 'DS1', work_date: '2026-12-22', hours: 1 });
  const r = J(portal_confirmTimesheet('tok-ds1', pay(t)));
  expect(r.ok).toBe(false);
  expect(r.errors.join()).toMatch(/HOURS_CHANGED/);
  expect(queue).toHaveLength(0);
});

test('reading or confirming someone else: TL and PM refused; HR allowed and flagged on behalf', () => {
  expect(() => mine('tok-tl', '', 'DS1')).toThrow(/own timesheet/);
  expect(() => mine('tok-pm', '', 'DS1')).toThrow(/own timesheet/);
  const t = mine('tok-hr', '', 'ds1');
  expect(t).toMatchObject({ person_code: 'DS1', on_behalf: true, can_act_for_others: true });
  expect(() => portal_confirmTimesheet('tok-pm', pay(t, { person_code: 'DS1' }))).toThrow(/own timesheet/);
  expect(J(portal_confirmTimesheet('tok-hr', pay(t, { person_code: 'DS1' })))).toMatchObject({ ok: true, status: 'CONFIRMED' });
  expect(store[T + '|2026-12'][0]).toMatchObject({ person_code: 'DS1', created_by: 'THR', confirmed_on_behalf: 'TRUE' });
});

test('queue busy → ok with pending message; the trigger run later records it', () => {
  queueBusy = true;
  const r = J(portal_confirmTimesheet('tok-ds1', pay(mine('tok-ds1'))));
  expect(r).toMatchObject({ ok: true, pending: true });
  queueBusy = false; QueueProcessor.processQueue();
  expect(mine('tok-ds1').clients[0].status).toBe('CONFIRMED');
});

test('tracker + Mark as Sent: CEO/HR only; client goes LOCKED; second click is ALREADY_SENT', () => {
  expect(() => portal_getConfirmationDashboard('tok-ds1', '2026-12B')).toThrow();
  expect(() => portal_getConfirmationDashboard('tok-pm', '2026-12B')).toThrow();
  const d = J(portal_getConfirmationDashboard('tok-hr', ''));
  expect(d).toMatchObject({ period_id: '2026-12B', summary: { people: 2, pending: 2 } });
  expect(d.clients[0]).toMatchObject({ client_code: 'TEST-CLIENT', state: 'IN_PROGRESS', confirmed_count: 0, total_count: 2 });
  expect(() => portal_markClientSentToClient('tok-tl', '2026-12B', 'TEST-CLIENT')).toThrow();
  expect(J(portal_markClientSentToClient('tok-hr', '2026-12B', 'test-client'))).toMatchObject({ ok: true, status: 'SENT_TO_CLIENT', ready: false });
  expect(J(portal_getConfirmationDashboard('tok-ceo', '2026-12B')).clients[0].state).toBe('LOCKED');
  expect(J(portal_markClientSentToClient('tok-ceo', '2026-12B', 'TEST-CLIENT'))).toMatchObject({ status: 'ALREADY_SENT' });
  expect(queue.filter(q => q.form_type === 'TIMESHEET_CLIENT_SENT')).toHaveLength(1);
});

test('Mark as Sent on an open period is refused synchronously', () => {
  expect(J(portal_markClientSentToClient('tok-hr', '2027-01A', 'TEST-CLIENT')).errors.join()).toMatch(/not closed|No hours/);
  expect(queue).toHaveLength(0);
});

test('unlock: CEO only, end to end; refused when not locked', () => {
  expect(J(portal_unlockClientSent('tok-ceo', '2026-12B', 'TEST-CLIENT', '')).ok).toBe(false);
  portal_markClientSentToClient('tok-hr', '2026-12B', 'TEST-CLIENT');
  expect(() => portal_unlockClientSent('tok-hr', '2026-12B', 'TEST-CLIENT', 'x')).toThrow();
  expect(J(portal_unlockClientSent('tok-ceo', '2026-12B', 'test-client', 'mistake'))).toMatchObject({ ok: true, status: 'UNLOCKED' });
  expect(J(portal_getConfirmationDashboard('tok-ceo', '2026-12B')).clients[0].state).toBe('IN_PROGRESS');
});

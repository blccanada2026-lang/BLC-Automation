/**
 * supplemental-hours-portal.test.js — Priority 2 step 5 (2026-12-10)
 * portal_* → queue → real handlers → engine, end to end. Fake QueueProcessor
 * runs the registered handler like the real one. Synthetic actors only.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_SUPPLEMENTAL_HOURS';
let store, queue, registered, queueBusy;
const ACTORS = {
  'tok-ds1': { email: 'test-designer@test.blc.internal', role: 'DESIGNER',      personCode: 'DS1' },
  'tok-tl':  { email: 'test-tl@test.blc.internal',       role: 'TEAM_LEAD',     personCode: 'TLM' },
  'tok-pm':  { email: 'test-pm@test.blc.internal',       role: 'PM',            personCode: 'TPM' },
  'tok-hr':  { email: 'test-hr@test.blc.internal',       role: 'HR_ACCOUNTING', personCode: 'THR' },
  'tok-ceo': { email: 'test-ceo@test.blc.internal',      role: 'CEO',           personCode: 'TCEO' }
};
const byEmail = (e) => Object.values(ACTORS).find(a => a.email === e);
const entry = (o) => Object.assign({ person_code: 'DS1', category: 'TRAINING', hours: 2, work_date: '2026-12-08', notes: 'TEST session' }, o || {});
const J = (s) => JSON.parse(s);

beforeEach(() => {
  queue = []; registered = {}; queueBusy = false;
  const r = (pc, sup) => ({ person_code: pc, name: 'Test ' + pc, active: 'TRUE', supervisor_code: sup, effective_from: '2026-01-01' });
  store = {
    DIM_STAFF_ROSTER: [r('DS1', 'TLM'), r('QC1', 'TLM'), r('DS2', 'TL2'), r('TLM', 'TPM'), r('THR', '')],
    DIM_CLIENT_MASTER: [{ client_code: 'TEST-CLIENT', client_name: 'Test Client', active: 'TRUE' }]
  };
  global.Config = { TABLES: { FACT_SUPPLEMENTAL_HOURS: T, FACT_PAYROLL_LEDGER: 'FACT_PAYROLL_LEDGER',
      DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER' },
    FORM_TYPES: { SUPPLEMENTAL_HOURS_SUBMIT: 'SUPPLEMENTAL_HOURS_SUBMIT', SUPPLEMENTAL_HOURS_DECISION: 'SUPPLEMENTAL_HOURS_DECISION' },
    isDev: () => true };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => { if (!(key(t, o) in store)) throw Object.assign(new Error('x'), { code: 'SHEET_NOT_FOUND' });
                         return store[key(t, o)].slice(); },
    readWhere: (t, c, o) => DAL.readAll(t, o).filter(x => Object.keys(c).every(k => x[k] === c[k])),
    ensurePartition: (t, p) => { if (!store[t + '|' + p]) store[t + '|' + p] = []; },
    appendRows: (t, rs, o) => rs.forEach(x => store[key(t, o)].push(Object.assign({}, x)))
  };
  global.Logger = { info() {}, warn() {}, error() {}, log() {} };
  global.HealthMonitor = { isApproachingLimit: () => false };
  global.Utilities = { formatDate: (d, tz, f) => { const s = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
                                                    return f === 'yyyy-MM' ? s.substring(0, 7) : s; } };
  global.Session = { getScriptTimeZone: () => 'America/Regina' };
  let n = 0;
  global.Identifiers = { generateId: () => 'EVT-' + (++n), buildIdempotencyKey: (...p) => p.join('_').toUpperCase() };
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
  loadSrc('../src/10-payroll/PayrollPeriodState.gs');
  loadSrc('../src/10-payroll/SupplementalHoursEngine.gs');
  loadSrc('../src/10-payroll/SupplementalHoursHandler.gs');
  loadSrc('../src/10-payroll/SupplementalHoursApprovalHandler.gs');
  loadSrc('../src/07-portal/SupplementalHoursPortal.gs');
  jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 10));
});
afterEach(() => jest.useRealTimers());

test('form: TL sees only direct reports; designer is refused', () => {
  const f = J(portal_getSupplementalForm('tok-tl'));
  expect(f.people.map(p => p.person_code)).toEqual(['DS1', 'QC1']);
  expect(f.categories).toEqual(['TRAINING', 'ADMIN', 'MEETINGS', 'SPECIAL', 'MISC']);
  expect(f.clients).toEqual([{ client_code: 'TEST-CLIENT', client_name: 'Test Client' }]);
  expect(f.today).toBe('2026-12-10');
  expect(() => portal_getSupplementalForm('tok-ds1')).toThrow(/permission/i);
});

test('submit → queue → written at once; appears in my_submissions and in HR pending list', () => {
  const r = J(portal_submitSupplementalHours('tok-tl', JSON.stringify({ entries: [entry(), entry({ person_code: 'qc1', category: 'admin' })] })));
  expect(r).toMatchObject({ ok: true, status: 'SUBMITTED', count: 2 });
  expect(queue.map(q => q.status)).toEqual(['COMPLETED']);
  expect(J(portal_getSupplementalForm('tok-tl')).my_submissions).toHaveLength(2);
  const a = J(portal_getSupplementalApprovals('tok-hr', ''));
  expect(a.pending.map(e => e.person_code).sort()).toEqual(['DS1', 'QC1']);
  expect(a.dashboard.count_by_status.PENDING_APPROVAL).toBe(2);
  expect(() => portal_getSupplementalApprovals('tok-tl', '')).toThrow(/permission/i);
});

test('submit errors come back synchronously — nothing queued (bad data, outside team, mixed months)', () => {
  expect(J(portal_submitSupplementalHours('tok-tl', JSON.stringify({ entries: [entry({ category: 'LUNCH' })] }))))
    .toMatchObject({ ok: false });
  expect(J(portal_submitSupplementalHours('tok-tl', JSON.stringify({ entries: [entry({ person_code: 'DS2' })] }))).errors[0])
    .toMatch(/own team/);
  expect(J(portal_submitSupplementalHours('tok-tl', JSON.stringify({ entries: [entry({ notes: '' })] }))).ok).toBe(false);
  expect(J(portal_submitSupplementalHours('tok-tl', JSON.stringify({ entries: [entry(), entry({ work_date: '2026-11-30' })] }))).errors[0])
    .toMatch(/same month/);
  expect(queue).toHaveLength(0);
});

test('busy queue: submit returns pending, item stays queued', () => {
  queueBusy = true;
  expect(J(portal_submitSupplementalHours('tok-pm', JSON.stringify({ entries: [entry()] })))).toMatchObject({ ok: true, pending: true });
  expect(queue[0].status).toBe('PENDING');
});

test('approve (no period given), reject with reason, bulk approve across two months (one queue item per month)', () => {
  portal_submitSupplementalHours('tok-pm', JSON.stringify({ entries: [entry(), entry({ hours: 1 }), entry({ hours: 3 })] }));
  portal_submitSupplementalHours('tok-pm', JSON.stringify({ entries: [entry({ work_date: '2026-11-20' })] }));
  const pend = J(portal_getSupplementalApprovals('tok-hr', '')).pending;
  const dec = pend.filter(e => e.period_id === '2026-12'), nov = pend.find(e => e.period_id === '2026-11');

  expect(J(portal_approveSupplementalHours('tok-hr', dec[0].event_id))).toMatchObject({ ok: true, applied: [dec[0].event_id] });
  expect(J(portal_rejectSupplementalHours('tok-ceo', dec[1].event_id, 'not training'))).toMatchObject({ ok: true, status: 'REJECTED' });
  const before = queue.length;
  const b = J(portal_bulkApproveSupplementalHours('tok-hr', JSON.stringify([{ event_id: dec[2].event_id, period_id: '2026-12' }, nov.event_id])));
  expect(b.applied.sort()).toEqual([dec[2].event_id, nov.event_id].sort());
  expect(queue.length - before).toBe(2);
  expect(J(portal_getSupplementalApprovals('tok-hr', '')).pending).toEqual([]);
  expect(SupplementalHoursEngine.getEntry(dec[1].event_id, '2026-12')).toMatchObject({ status: 'REJECTED', approval_notes: 'not training', approved_by: 'TCEO' });
});

test('approve errors: already decided / unknown id / own hours — nothing queued; TL refused', () => {
  portal_submitSupplementalHours('tok-pm', JSON.stringify({ entries: [entry({ person_code: 'THR' })] }));
  const id = J(portal_getSupplementalApprovals('tok-ceo', '')).pending[0].event_id;
  const before = queue.length;
  expect(J(portal_approveSupplementalHours('tok-hr', id)).errors[0]).toMatch(/your own/);
  expect(J(portal_approveSupplementalHours('tok-hr', 'EVT-NOPE')).errors[0]).toMatch(/not found/);
  expect(queue.length).toBe(before);
  expect(J(portal_approveSupplementalHours('tok-ceo', id)).ok).toBe(true);
  expect(J(portal_approveSupplementalHours('tok-ceo', id, '2026-12')).errors[0]).toMatch(/already approved/);
  expect(() => portal_approveSupplementalHours('tok-tl', id)).toThrow(/permission/i);
});

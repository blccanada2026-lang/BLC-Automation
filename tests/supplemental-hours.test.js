/**
 * supplemental-hours.test.js — Priority 2 steps 1–4 (2026-12-10)
 * Real RBAC (matrix + ACTION_SCOPES), ValidationEngine, SupplementalHoursEngine,
 * PayrollPeriodState and both handlers; in-memory DAL. Synthetic actors only (R10).
 * T1 for each handler: happy path, RBAC denial, invalid input, duplicate.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_SUPPLEMENTAL_HOURS', L = 'FACT_PAYROLL_LEDGER';
let store, registered, appendRowsCalls;

function actor(role, code) {
  return { email: 'test-' + code.toLowerCase() + '@test.blc.internal', role: role, personCode: code,
           displayName: 'Test ' + code, _rbacResolved: true };
}
const DS1 = actor('DESIGNER', 'DS1'), QC1 = actor('QC', 'QC1'), TL = actor('TEAM_LEAD', 'TLM'),
      TL2 = actor('TEAM_LEAD', 'TL2'), PM = actor('PM', 'TPM'), CEO = actor('CEO', 'TCEO'),
      HR = actor('HR_ACCOUNTING', 'THR'), ADMIN = actor('ADMIN', 'TADM'), SYS = actor('SYSTEM', 'SYS');

const item = (id, payload) => ({ queue_id: id, payload_json: JSON.stringify(payload) });
const entry = (o) => Object.assign({ person_code: 'DS1', category: 'TRAINING', hours: 2, work_date: '2026-12-08',
                                     notes: 'TEST client onboarding session' }, o || {});
const rows = (p) => store[T + '|' + (p || '2026-12')] || [];

beforeEach(() => {
  registered = {}; appendRowsCalls = [];
  const r = (pc, sup, extra) => Object.assign({ person_code: pc, name: 'Test ' + pc, active: 'TRUE', supervisor_code: sup,
                                                effective_from: '2026-01-01', effective_to: '' }, extra || {});
  store = {
    DIM_STAFF_ROSTER: [r('DS1', 'TLM'), r('QC1', 'TLM'), r('DS2', 'TL2'), r('TLM', 'TPM'), r('TL2', 'TPM'),
                       r('TPM', ''), r('THR', ''), r('TCEO', ''),
                       r('OLD', 'TLM', { effective_to: '2026-11-30' })],
    DIM_CLIENT_MASTER: [{ client_code: 'TEST-CLIENT', active: 'TRUE' }, { client_code: 'TEST-GONE', active: 'FALSE' }]
  };
  global.Config = { TABLES: { FACT_SUPPLEMENTAL_HOURS: T, FACT_PAYROLL_LEDGER: L, DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER',
                              DIM_CLIENT_MASTER: 'DIM_CLIENT_MASTER' },
                    FORM_TYPES: { SUPPLEMENTAL_HOURS_SUBMIT: 'SUPPLEMENTAL_HOURS_SUBMIT',
                                  SUPPLEMENTAL_HOURS_DECISION: 'SUPPLEMENTAL_HOURS_DECISION' },
                    isDev: () => true };
  const key = (t, o) => (o && o.periodId) ? t + '|' + o.periodId : t;
  global.DAL = {
    readAll: (t, o) => {
      if (!(key(t, o) in store)) throw Object.assign(new Error('no tab'), { code: 'SHEET_NOT_FOUND' });
      return store[key(t, o)].slice();
    },
    readWhere: (t, c, o) => DAL.readAll(t, o).filter(x => Object.keys(c).every(k => x[k] === c[k])),
    ensurePartition: (t, p) => { if (!store[t + '|' + p]) store[t + '|' + p] = []; },
    appendRows: (t, rs, o) => { appendRowsCalls.push([t, o.periodId, o.callerModule, rs.length]);
                                rs.forEach(x => store[key(t, o)].push(Object.assign({}, x))); }
  };
  global.Logger = { info() {}, warn() {}, error() {}, log() {} };
  global.HealthMonitor = { isApproachingLimit: () => false };
  global.Utilities = { formatDate: (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') };
  global.Session = { getScriptTimeZone: () => 'America/Regina' };
  let n = 0;
  global.Identifiers = { generateId: () => 'EVT-' + (++n), buildIdempotencyKey: (...p) => p.join('_').toUpperCase() };
  global.QueueProcessor = { registerHandler: (f, fn) => { registered[f] = fn; } };
  loadSrc('../src/00-foundation/Constants.gs');
  loadSrc('../src/02-security/RBAC.gs');
  loadSrc('../src/04-validation/ValidationEngine.gs');
  loadSrc('../src/10-payroll/PayrollPeriodState.gs');
  loadSrc('../src/10-payroll/SupplementalHoursEngine.gs');
  loadSrc('../src/10-payroll/SupplementalHoursHandler.gs');
  loadSrc('../src/10-payroll/SupplementalHoursApprovalHandler.gs');
  jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 10));
});
afterEach(() => jest.useRealTimers());

const E = () => SupplementalHoursEngine, S = () => SupplementalHoursHandler, A = () => SupplementalHoursApprovalHandler;
const submit = (who, entries, q) => S().handle(item(q || 'Q1', { entries: entries }), who);
const decide = (who, decision, ids, q, notes) => A().handle(item(q || 'D1', { decision: decision, approval_notes: notes,
  items: ids.map(id => ({ event_id: id, period_id: '2026-12' })) }), who);
const ledger = (p, ...rs) => { store[L + '|' + p] = rs.map((x, i) => Object.assign({ period_id: p, timestamp: '2026-12-0' + (i + 1) + 'T00:00:00Z' }, x)); };

test('registration + RBAC matrix: SUBMIT = TL/PM/CEO/HR; APPROVE = CEO/HR; not SYSTEM/ADMIN/DESIGNER/QC', () => {
  expect(Object.keys(registered).sort()).toEqual(['SUPPLEMENTAL_HOURS_DECISION', 'SUPPLEMENTAL_HOURS_SUBMIT']);
  const can = (a, x) => RBAC.hasPermission(a, RBAC.ACTIONS[x]);
  expect([TL, PM, CEO, HR].every(a => can(a, 'SUPPLEMENTAL_HOURS_SUBMIT'))).toBe(true);
  expect([DS1, QC1, ADMIN, SYS].some(a => can(a, 'SUPPLEMENTAL_HOURS_SUBMIT'))).toBe(false);
  expect([CEO, HR].every(a => can(a, 'SUPPLEMENTAL_HOURS_APPROVE'))).toBe(true);
  expect([TL, PM, DS1, ADMIN, SYS].some(a => can(a, 'SUPPLEMENTAL_HOURS_APPROVE'))).toBe(false);
  expect(['TEAM_LEAD', 'PM', 'CEO', 'HR_ACCOUNTING'].map(r => RBAC.getActionScope({ role: r }, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT)))
    .toEqual(['TEAM', 'ALL', 'ALL', 'ALL']);
});

describe('SUPPLEMENTAL_HOURS_SUBMIT', () => {
  test('happy path (bulk): TL submits for two direct reports → PENDING rows in the work month partition', () => {
    const r = submit(TL, [entry(), entry({ person_code: 'QC1', category: 'MEETINGS', hours: 1.5, client_code: 'test-client',
                                            billable: true, work_date: '2026-12-01' })]);
    expect(r).toMatchObject({ success: true, status: 'SUBMITTED' });
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({ person_code: 'DS1', category: 'TRAINING', hours: 2, status: 'PENDING_APPROVAL',
      submitted_by: 'TLM', actor_role: 'TEAM_LEAD', billable: 'FALSE', ref_event_id: '', period_id: '2026-12' });
    expect(rows()[1]).toMatchObject({ client_code: 'TEST-CLIENT', billable: 'TRUE', category: 'MEETINGS' });
    expect(appendRowsCalls).toEqual([[T, '2026-12', 'SupplementalHoursHandler', 2]]);   // one write
  });

  test('earlier month goes to its own partition; a batch spanning two months is refused (nothing written)', () => {
    expect(submit(TL, [entry({ work_date: '2026-11-28' })]).success).toBe(true);
    expect(rows('2026-11')[0]).toMatchObject({ period_id: '2026-11' });
    expect(() => submit(TL, [entry(), entry({ work_date: '2026-11-27' })], 'Q2')).toThrow(/same month/);
    expect(rows()).toHaveLength(0);
  });

  test('RBAC denial: designer / admin / system cannot submit', () => {
    [DS1, ADMIN, SYS].forEach(a => expect(() => submit(a, [entry()])).toThrow(/permission/i));
    expect(rows()).toHaveLength(0);
  });

  test('TEAM scope: TL cannot submit for another team, for themselves, or for a leaver; PM/HR/CEO can for anyone', () => {
    expect(() => submit(TL, [entry({ person_code: 'DS2' })])).toThrow(/own team/);
    expect(() => submit(TL, [entry({ person_code: 'TLM' })])).toThrow(/own team/);
    expect(() => submit(TL, [entry({ person_code: 'OLD' })])).toThrow(/not an active staff member/);
    expect(submit(TL2, [entry({ person_code: 'DS2' })], 'Q2').success).toBe(true);
    expect(submit(PM, [entry({ person_code: 'DS2' })], 'Q3').success).toBe(true);
    expect(submit(HR, [entry({ person_code: 'TLM' })], 'Q4').success).toBe(true);
    expect(submit(CEO, [entry({ person_code: 'THR' })], 'Q5').success).toBe(true);
    expect(rows()).toHaveLength(4);
  });

  test('invalid input: whole batch rejected (nothing written) with every reason', () => {
    const r = submit(PM, [entry(), entry({ category: 'LUNCH' }), entry({ billable: true }),
                          entry({ client_code: 'TEST-GONE' }), entry({ work_date: '2026-12-25' })]);
    expect(r.success).toBe(false);
    expect(r.errors.join('\n')).toMatch(/Entry 2.*category must be one of TRAINING, ADMIN, MEETINGS, SPECIAL, MISC/);
    expect(r.errors.join('\n')).toMatch(/Entry 3.*billable hours need a client/);
    expect(r.errors.join('\n')).toMatch(/Entry 4.*TEST-GONE is not an active client/);
    expect(r.errors.join('\n')).toMatch(/Entry 5.*in the future/);
    expect(rows()).toHaveLength(0);
    expect(() => submit(PM, [entry({ work_date: '8 Dec' })])).toThrow();        // shape → ValidationEngine
    expect(() => submit(PM, [entry({ notes: '' })])).toThrow();
    expect(() => submit(PM, [entry({ hours: 30 })])).toThrow();
    expect(() => submit(PM, [])).toThrow(/non-empty/);
  });

  test('duplicate: replaying the same queue item writes nothing more', () => {
    submit(TL, [entry(), entry({ person_code: 'QC1' })]);
    expect(submit(TL, [entry(), entry({ person_code: 'QC1' })])).toEqual({ success: true, status: 'DUPLICATE' });
    expect(rows()).toHaveLength(2);
  });

  test('locked payroll month rejects submission (decision 9); unlock re-opens it', () => {
    ledger('2026-12', { event_type: 'PAYROLL_PERIOD_LOCKED', actor_code: 'TCEO' });
    expect(submit(PM, [entry()]).errors[0]).toMatch(/2026-12 is locked — the CEO must unlock it/);
    store[L + '|2026-12'].push({ period_id: '2026-12', event_type: 'PAYROLL_PERIOD_UNLOCKED', timestamp: '2026-12-09T00:00:00Z' });
    expect(submit(PM, [entry()], 'Q2').success).toBe(true);
  });

  test('person already calculated this month (not locked) is rejected — hours would go unpaid', () => {
    ledger('2026-12', { event_type: 'PAYROLL_CALCULATED', person_code: 'DS1' });
    expect(submit(PM, [entry()]).errors[0]).toMatch(/DS1 in 2026-12 has already been calculated/);
    expect(submit(PM, [entry({ person_code: 'QC1' })], 'Q2').success).toBe(true);
  });
});

describe('SUPPLEMENTAL_HOURS_DECISION + engine', () => {
  let ids;
  beforeEach(() => {
    ids = submit(TL, [entry(), entry({ person_code: 'QC1', category: 'ADMIN', hours: 3, client_code: 'TEST-CLIENT', billable: true }),
                      entry({ category: 'ADMIN', hours: 1 })]).event_ids;
  });

  test('pending list, then HR bulk-approves two and CEO rejects one with a reason', () => {
    expect(E().getPendingApprovals().map(e => e.event_id).sort()).toEqual(ids.slice().sort());
    const r = decide(HR, 'APPROVED', [ids[0], ids[1]]);
    expect(r).toMatchObject({ success: true, status: 'APPROVED', applied: [ids[0], ids[1]], skipped: [] });
    const rj = decide(CEO, 'REJECTED', [ids[2]], 'D2', 'Duplicate of training entry');
    expect(rj.success).toBe(true);
    const dec = rows().filter(x => x.ref_event_id);
    expect(dec).toHaveLength(3);
    expect(dec[0]).toMatchObject({ status: 'APPROVED', approved_by: 'THR', actor_role: 'HR_ACCOUNTING', submitted_by: 'TLM',
                                    person_code: 'DS1', hours: 2, ref_event_id: ids[0] });
    expect(dec[2]).toMatchObject({ status: 'REJECTED', approved_by: 'TCEO', approval_notes: 'Duplicate of training entry' });
    expect(rows().filter(x => !x.ref_event_id).every(x => x.status === 'PENDING_APPROVAL')).toBe(true);   // A5: untouched
    expect(E().getPendingApprovals()).toEqual([]);
    expect(E().getApprovedHours('DS1', '2026-12')).toMatchObject({ total_hours: 2, by_category: { TRAINING: 2 } });
    expect(E().getApprovedHoursByPerson('2026-12')).toEqual({
      DS1: { total_hours: 2, by_category: { TRAINING: 2 } }, QC1: { total_hours: 3, by_category: { ADMIN: 3 } } });
    const d = E().getSupplementalDashboard('2026-12');
    expect(d).toMatchObject({ locked: false, hours_by_status: { PENDING_APPROVAL: 0, APPROVED: 5, REJECTED: 1 },
      approved_billable_hours: 3, approved_by_person: { DS1: 2, QC1: 3 } });
    expect(d.approved_by_category).toMatchObject({ TRAINING: 2, ADMIN: 3, MEETINGS: 0 });
  });

  test('RBAC denial: TL / PM / designer cannot approve', () => {
    [TL, PM, DS1].forEach(a => expect(() => decide(a, 'APPROVED', [ids[0]])).toThrow(/permission/i));
  });

  test('invalid: unknown decision throws; unknown id / already decided / own hours are skipped with reasons', () => {
    expect(() => decide(HR, 'MAYBE', [ids[0]])).toThrow();
    expect(() => A().handle(item('DX', { decision: 'APPROVED', items: [{ event_id: ids[0], period_id: '2026-12' },
                                                                       { event_id: 'X', period_id: '2026-11' }] }), HR)).toThrow(/same month/);
    decide(HR, 'APPROVED', [ids[0]]);
    const r = decide(CEO, 'APPROVED', [ids[0], 'EVT-NOPE', ids[1]], 'D2');
    expect(r.applied).toEqual([ids[1]]);
    expect(r.skipped.map(s => s.errors[0])).toEqual(['Entry is already approved', 'Entry not found']);
    const own = submit(CEO, [entry({ person_code: 'THR' })], 'Q9').event_ids[0];
    expect(decide(HR, 'APPROVED', [own], 'D3')).toMatchObject({ success: false });
    expect(decide(HR, 'APPROVED', [own], 'D3').errors[0]).toMatch(/your own supplemental hours/);
    expect(decide(CEO, 'APPROVED', [own], 'D4').success).toBe(true);
  });

  test('duplicate: replaying a decision writes nothing more', () => {
    decide(HR, 'APPROVED', [ids[0], ids[1]]);
    expect(decide(HR, 'APPROVED', [ids[0], ids[1]])).toEqual({ success: true, status: 'DUPLICATE' });
    expect(rows().filter(x => x.ref_event_id)).toHaveLength(2);
  });

  test('locked month blocks decisions; calculated person blocks approval but not rejection', () => {
    ledger('2026-12', { event_type: 'PAYROLL_CALCULATED', person_code: 'DS1' });
    const r = decide(HR, 'APPROVED', [ids[0], ids[1]]);
    expect(r.applied).toEqual([ids[1]]);
    expect(r.skipped[0].errors[0]).toMatch(/already been calculated/);
    expect(decide(HR, 'REJECTED', [ids[0]], 'D2').success).toBe(true);
    store[L + '|2026-12'].push({ period_id: '2026-12', event_type: 'PAYROLL_PERIOD_LOCKED', timestamp: '2026-12-09T00:00:00Z' });
    expect(decide(HR, 'REJECTED', [ids[2]], 'D3').errors[0]).toMatch(/locked/);
  });

  test('pending/rejected hours never count as approved (decision 10)', () => {
    decide(HR, 'REJECTED', [ids[0]]);
    expect(E().getApprovedHours('DS1', '2026-12').total_hours).toBe(0);
    expect(E().getApprovedHoursByPerson('2026-12')).toEqual({});
  });
});

test('engine: team = direct reports by supervisor_code; dropdown by scope; periodOf rejects impossible dates', () => {
  expect(E().getTeamCodes('TLM', '2026-12-10')).toEqual(['DS1', 'QC1']);
  expect(E().getTeamCodes('TLM', '2026-11-10')).toEqual(['DS1', 'OLD', 'QC1']);
  expect(E().getSubmittablePeople(TL, '2026-12-10').map(p => p.person_code)).toEqual(['DS1', 'QC1']);
  expect(E().getSubmittablePeople(PM, '2026-12-10')).toHaveLength(8);
  expect(E().getSubmittablePeople(DS1, '2026-12-10')).toEqual([]);
  expect(E().periodOf('2026-02-30')).toBe('');
  expect(E().periodOf('2026-12-08')).toBe('2026-12');
});

test('PayrollPeriodState: latest lock/unlock row wins; calculated persons', () => {
  expect(PayrollPeriodState.getLock('2026-12')).toMatchObject({ locked: false });
  ledger('2026-12', { event_type: 'PAYROLL_PERIOD_LOCKED', actor_code: 'TCEO' },
                    { event_type: 'PAYROLL_PERIOD_UNLOCKED', actor_code: 'TCEO', notes: 'fix DS1' },
                    { event_type: 'PAYROLL_CALCULATED', person_code: 'ds1' },
                    { event_type: 'PAYROLL_PERIOD_LOCKED', actor_code: 'THR' });
  expect(PayrollPeriodState.getLock('2026-12')).toMatchObject({ locked: true, by: 'THR' });
  expect(PayrollPeriodState.getCalculatedPersons('2026-12')).toEqual({ DS1: true });
});

test('no FX in supplemental code (INR-only rule)', () => {
  ['SupplementalHoursEngine', 'SupplementalHoursHandler', 'SupplementalHoursApprovalHandler', 'PayrollPeriodState'].forEach(f => {
    const src = fs.readFileSync(path.join(__dirname, '../src/10-payroll/' + f + '.gs'), 'utf8');
    expect(src).not.toMatch(/toInr_|fxCache|DIM_FX_RATES|pay_currency/);
  });
});

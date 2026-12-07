/**
 * portal-data-leader-dashboard-supervisor.test.js
 *
 * 2026-12-07: each team_hours row now carries supervisor_code and
 * supervisor_name (from the person's current DIM_STAFF_ROSTER row), so the
 * CEO/PM Leader Dashboard can group Team Hours by TL.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

let store;
beforeEach(() => {
  store = {};
  global.DAL = { readAll: (t) => (store[t] || []).slice() };
  global.Config = { TABLES: {
    DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER', FACT_WORK_LOGS: 'FACT_WORK_LOGS',
    MART_PAYROLL_SUMMARY: 'MART_PAYROLL_SUMMARY', FACT_QUARTERLY_BONUS: 'FACT_QUARTERLY_BONUS',
    REF_ACCOUNT_SUPERVISION: 'REF_ACCOUNT_SUPERVISION', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE' } };
  global.RBAC = { ACTIONS: { PAYROLL_VIEW: 'PAYROLL_VIEW' }, hasPermission: () => false,
                  resolveActor: () => ({ role: 'CEO', personCode: 'CEO1' }) };
  global.Identifiers = { generateCurrentPeriodId: () => '2026-12' };
  global.Logger = { info() {}, warn() {}, error() {} };
  loadSrc('../src/06-handlers/TeamLeadScope.gs');
  loadSrc('../src/07-portal/PortalData.gs');

  store.DIM_STAFF_ROSTER = [
    { person_code: 'TL1', name: 'Tia Lead',  role: 'TEAM_LEAD', supervisor_code: 'PM1', active: true },
    { person_code: 'PM1', name: 'Pat PM',    role: 'PM',        supervisor_code: '',    active: true },
    // DS1 changed supervisor: closed row (old TL2) then open row (TL1)
    { person_code: 'DS1', name: 'Dee One',   role: 'DESIGNER',  supervisor_code: 'TL2', active: true, effective_from: '2026-01-01', effective_to: '2026-11-30' },
    { person_code: 'DS1', name: 'Dee One',   role: 'DESIGNER',  supervisor_code: 'TL1', active: true, effective_from: '2026-12-01', effective_to: '' },
    { person_code: 'DS2', name: 'Dee Two',   role: 'DESIGNER',  supervisor_code: '',    active: true },
    { person_code: 'DS3', name: 'Dee Three', role: 'DESIGNER',  supervisor_code: 'GONE', active: true },
    { person_code: 'GONE', name: 'Left Co',  role: 'TEAM_LEAD', supervisor_code: '',    active: 'FALSE' }
  ];
  store.FACT_WORK_LOGS = ['DS1', 'DS2', 'DS3', 'TL1'].map((c, i) =>
    ({ actor_code: c, actor_role: 'DESIGNER', hours: i + 1, job_number: 'BLC-9990' + i, event_type: 'WORK_LOG_SUBMITTED' }));
});

function rows() {
  const out = {};
  JSON.parse(PortalData.getLeaderDashboard('test-ceo@test.blc.internal')).team_hours
    .forEach(r => { out[r.person_code] = r; });
  return out;
}

test('supervisor_code/name come from the current (open) roster row', () => {
  const r = rows();
  expect(r.DS1).toMatchObject({ supervisor_code: 'TL1', supervisor_name: 'Tia Lead' });
  expect(r.TL1).toMatchObject({ supervisor_code: 'PM1', supervisor_name: 'Pat PM' });
});

test('no supervisor → empty code and name', () => {
  expect(rows().DS2).toMatchObject({ supervisor_code: '', supervisor_name: '' });
});

test('inactive supervisor still groups by code, name falls back to the code', () => {
  expect(rows().DS3).toMatchObject({ supervisor_code: 'GONE', supervisor_name: 'GONE' });
});

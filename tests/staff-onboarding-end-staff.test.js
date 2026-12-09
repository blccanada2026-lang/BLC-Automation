/**
 * staff-onboarding-end-staff.test.js
 *
 * StaffOnboarding.endStaff() / deactivateStaff() (2026-12-09) — two-step
 * offboarding. endStaff sets effective_to on the person's single open row
 * (active stays TRUE so payroll for months they worked still finds them);
 * deactivateStaff later sets active=FALSE (blocks login), only once the
 * person has no open row.
 */
const fs   = require('fs');
const path = require('path');
const { installV3StaffMocks } = require('./gas-v3-staff-mocks');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

let mocks;
const CEO = 'ceo@test.blc.internal';

function seed(rows) {
  mocks.store.DIM_STAFF_ROSTER = rows.map(r => Object.assign({
    person_code: '', name: '', email: '', role: 'DESIGNER', supervisor_code: '', pm_code: '',
    active: 'TRUE', effective_from: '2024-01-01', effective_to: ''
  }, r));
}
const rowsOf = (c) => mocks.store.DIM_STAFF_ROSTER.filter(r => r.person_code === c);

beforeEach(() => {
  mocks = installV3StaffMocks();
  loadSrc('../src/08-staff/StaffOnboarding.gs');
  seed([
    { person_code: 'TLX', role: 'TEAM_LEAD', supervisor_code: 'SDA' },
    { person_code: 'DSA', supervisor_code: 'TLX', effective_from: '2024-01-01', effective_to: '2026-06-30' },
    { person_code: 'DSA', supervisor_code: 'TLX', effective_from: '2026-07-01' },
    { person_code: 'OLD', supervisor_code: 'TLX', active: 'FALSE' }
  ]);
});

describe('endStaff', () => {
  test('refuses while an active person still reports to them on an open row', () => {
    expect(() => StaffOnboarding.endStaff(CEO, 'TLX', '2026-10-31')).toThrow(/DSA still report/);
    expect(rowsOf('TLX')[0].effective_to).toBe('');
  });

  test('after the report moves, sets effective_to on the open row and keeps active TRUE', () => {
    StaffOnboarding.changeSupervisor(CEO, 'DSA', 'DBS', '2026-11-01');
    const r = StaffOnboarding.endStaff(CEO, 'TLX', '2026-10-31');
    expect(r).toMatchObject({ personCode: 'TLX', changed: true });
    expect(rowsOf('TLX')).toEqual([expect.objectContaining({ effective_to: '2026-10-31', active: 'TRUE' })]);
    // DSA history intact: Oct still under TLX, Nov under DBS
    expect(rowsOf('DSA').map(x => [x.supervisor_code, x.effective_from, x.effective_to]))
      .toEqual([['TLX', '2024-01-01', '2026-06-30'], ['TLX', '2026-07-01', '2026-10-31'], ['DBS', '2026-11-01', '']]);
  });

  test('a report whose open row starts after lastDay does not block (already moved)', () => {
    StaffOnboarding.changeSupervisor(CEO, 'DSA', 'DBS', '2026-11-01');
    expect(() => StaffOnboarding.endStaff(CEO, 'TLX', '2026-10-31')).not.toThrow();
  });

  test('idempotent: re-run with the same date is a no-op', () => {
    StaffOnboarding.changeSupervisor(CEO, 'DSA', 'DBS', '2026-11-01');
    StaffOnboarding.endStaff(CEO, 'TLX', '2026-10-31');
    expect(StaffOnboarding.endStaff(CEO, 'TLX', '2026-10-31')).toMatchObject({ changed: false, reason: 'already_ended' });
  });

  test('rejects a lastDay before the open row started, and a bad date', () => {
    expect(() => StaffOnboarding.endStaff(CEO, 'DSA', '2026-06-30')).toThrow(/before/);
    expect(() => StaffOnboarding.endStaff(CEO, 'DSA', '31/10/2026')).toThrow(/YYYY-MM-DD/);
  });
});

describe('deactivateStaff', () => {
  test('refuses while the person still has an open row', () => {
    expect(() => StaffOnboarding.deactivateStaff(CEO, 'TLX')).toThrow(/endStaff/);
    expect(rowsOf('TLX')[0].active).toBe('TRUE');
  });

  test('after endStaff, sets active FALSE on every row; idempotent', () => {
    StaffOnboarding.changeSupervisor(CEO, 'DSA', 'DBS', '2026-11-01');
    StaffOnboarding.endStaff(CEO, 'TLX', '2026-10-31');
    expect(StaffOnboarding.deactivateStaff(CEO, 'TLX')).toMatchObject({ changed: true });
    expect(rowsOf('TLX').every(r => r.active === 'FALSE')).toBe(true);
    expect(StaffOnboarding.deactivateStaff(CEO, 'TLX')).toMatchObject({ changed: false });
  });
});

describe('PbgOffboarding one-off (PROD roster shape)', () => {
  beforeEach(() => {
    global.Session = Object.assign(global.Session || {}, { getActiveUser: () => ({ getEmail: () => CEO }) });
    global.console = Object.assign({}, console, { log: () => {} });
    seed([
      { person_code: 'PBG', role: 'TEAM_LEAD', supervisor_code: 'SDA', pm_code: 'SGO', effective_from: '1/1/2024' },
      { person_code: 'PRS', supervisor_code: 'PBG', effective_from: '1/1/2024', effective_to: '2026-06-30' },
      { person_code: 'PRS', supervisor_code: 'PBG', effective_from: '2026-07-01' },
      { person_code: 'NMM', supervisor_code: 'PBG', active: 'FALSE' },
      { person_code: 'DBS', role: 'TEAM_LEAD', supervisor_code: 'SGO', effective_from: '2026-08-01' }
    ]);
    loadSrc('../src/12-migration/PbgOffboarding.gs');
  });

  test('dry run writes nothing', () => {
    const before = JSON.stringify(mocks.store.DIM_STAFF_ROSTER);
    expect(runPbgOffboarding()).toEqual({ pbgOpen: 1, prsSupervisor: 'PBG' });
    expect(JSON.stringify(mocks.store.DIM_STAFF_ROSTER)).toBe(before);
  });

  test('step 1 moves PRS to DBS from Nov 1, ends PBG Oct 31, keeps PBG active; re-run is safe', () => {
    runPbgOffboarding_Step1_LIVE();
    expect(rowsOf('PBG')).toEqual([expect.objectContaining({ effective_to: '2026-10-31', active: 'TRUE' })]);
    expect(rowsOf('PRS').map(x => [x.supervisor_code, x.effective_from, x.effective_to]))
      .toEqual([['PBG', '1/1/2024', '2026-06-30'], ['PBG', '2026-07-01', '2026-10-31'], ['DBS', '2026-11-01', '']]);
    const snap = JSON.stringify(mocks.store.DIM_STAFF_ROSTER);
    runPbgOffboarding_Step1_LIVE();
    expect(JSON.stringify(mocks.store.DIM_STAFF_ROSTER)).toBe(snap);
  });

  test('step 2 refuses before step 1, works after', () => {
    expect(() => runPbgOffboarding_Step2_LIVE()).toThrow(/endStaff/);
    runPbgOffboarding_Step1_LIVE();
    runPbgOffboarding_Step2_LIVE();
    expect(rowsOf('PBG')[0].active).toBe('FALSE');
  });
});

describe('ratings lists after step 1 (Q4 2026, today 2026-12-09)', () => {
  test('CEO no longer sees PBG; DBS rates PRS; PBG has no ratees', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-09T12:00:00Z'));
    try {
      global.Session = Object.assign(global.Session || {}, { getActiveUser: () => ({ getEmail: () => CEO }) });
      global.console = Object.assign({}, console, { log: () => {} });
      seed([
        { person_code: 'PBG', role: 'TEAM_LEAD', supervisor_code: 'SDA', pm_code: 'SGO', effective_from: '2024-01-01' },
        { person_code: 'PRS', supervisor_code: 'PBG', effective_from: '2026-07-01' },
        { person_code: 'DBS', role: 'TEAM_LEAD', supervisor_code: 'SGO', effective_from: '2026-08-01' },
        { person_code: 'BCH', role: 'TEAM_LEAD', supervisor_code: 'SGO' }
      ]);
      loadSrc('../src/12-migration/PbgOffboarding.gs');
      runPbgOffboarding_Step1_LIVE();
      loadSrc('../src/07-portal/PortalData.gs');
      const who = { 'ceo@x': { role: 'CEO', personCode: 'RAJ' }, 'dbs@x': { role: 'TEAM_LEAD', personCode: 'DBS' },
                    'pbg@x': { role: 'TEAM_LEAD', personCode: 'PBG' } };
      mocks.RBAC.resolveActor = (e) => Object.assign({ email: e }, who[e]);
      const list = (e) => JSON.parse(PortalData.getMyRatees(e, '2026-Q4')).map(r => r.person_code).sort();
      expect(list('ceo@x')).toEqual(['BCH', 'DBS']);
      expect(list('dbs@x')).toEqual(['PRS']);
      expect(list('pbg@x')).toEqual([]);
    } finally { jest.useRealTimers(); }
  });
});

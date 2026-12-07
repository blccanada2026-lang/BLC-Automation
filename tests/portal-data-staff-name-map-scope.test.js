/**
 * portal-data-staff-name-map-scope.test.js
 *
 * Security B4 (2026-12-07): getViewData/getViewDataAs no longer send the
 * full staff directory (every active code AND email -> name). The map
 * holds only the user themself plus the allocated_to keys of jobs the
 * user can already see — exactly what renderWorkloadPanel looks up.
 */
const fs   = require('fs');
const path = require('path');
const { installV3StaffMocks } = require('./gas-v3-staff-mocks');

function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

let mocks;

function staff(code, email, active) {
  return { person_code: code, name: 'Name ' + code, email: email, active: active === false ? 'FALSE' : 'TRUE' };
}
function job(num, allocatedTo) {
  return { job_number: num, client_code: 'TEST-CLIENT', current_state: 'IN_PROGRESS', allocated_to: allocatedTo };
}

beforeEach(() => {
  mocks = installV3StaffMocks();
  mocks.RBAC.SCOPES = { SELF: 'SELF', TEAM: 'TEAM', ACCOUNTS: 'ACCOUNTS', ALL: 'ALL' };
  Object.assign(mocks.Config.TABLES, {
    VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
    REF_ACCOUNT_DESIGNER_MAP: 'REF_ACCOUNT_DESIGNER_MAP'
  });
  mocks.RBAC.hasPermission = () => false;
  mocks.store.REF_ACCOUNT_DESIGNER_MAP = [];
  mocks.store.DIM_STAFF_ROSTER = [
    staff('DS1', 'test-designer@test.blc.internal'),
    staff('DS2', 'test-designer2@test.blc.internal'),
    staff('TL1', 'test-tl@test.blc.internal'),
    staff('PM1', 'test-pm@test.blc.internal'),
    staff('OLD', 'test-old@test.blc.internal', false)
  ];
  mocks.store.VW_JOB_CURRENT_STATE = [
    job('BLC-99901', 'DS1'),
    job('BLC-99902', 'DS2'),
    job('BLC-99903', 'test-designer2@test.blc.internal'),
    job('BLC-99904', 'OLD')
  ];
  loadSrc('../src/07-portal/PortalData.gs');
});

function viewFor(role, code, email, scope) {
  mocks.RBAC.resolveActor = (e) => ({ email: email, role: role, personCode: code, scope: scope || 'ALL' });
  return JSON.parse(PortalData.getViewData(email));
}

test('DESIGNER gets only their own name — no directory, no other emails', () => {
  const v = viewFor('DESIGNER', 'DS1', 'test-designer@test.blc.internal', 'SELF');
  expect(v.staffNameMap).toEqual({ 'DS1': 'Name DS1', 'test-designer@test.blc.internal': 'Name DS1' });
});

test('PM/CEO (ALL scope) get names for people on visible jobs, keyed as allocated_to', () => {
  const v = viewFor('PM', 'PM1', 'test-pm@test.blc.internal');
  expect(v.staffNameMap).toEqual({
    'PM1': 'Name PM1', 'test-pm@test.blc.internal': 'Name PM1',
    'DS1': 'Name DS1', 'DS2': 'Name DS2',
    'test-designer2@test.blc.internal': 'Name DS2'
  });
  // TL1 has no visible job → not included; inactive OLD never included
  expect(v.staffNameMap.TL1).toBeUndefined();
  expect(v.staffNameMap.OLD).toBeUndefined();
});

test('every allocated_to on a visible job that the full map knows is still named (workload panel unchanged)', () => {
  const v = viewFor('CEO', 'PM1', 'test-pm@test.blc.internal');
  v.jobs.forEach(j => {
    if (j.allocated_to !== 'OLD') expect(v.staffNameMap[j.allocated_to]).toBeDefined();
  });
});

test('getViewDataAs (CEO preview) scopes the map to the previewed user', () => {
  mocks.RBAC.resolveActor = (e) => e === 'test-designer@test.blc.internal'
    ? { email: e, role: 'DESIGNER', personCode: 'DS1', scope: 'SELF' }
    : { email: e, role: 'CEO', personCode: 'CEO1', scope: 'ALL' };
  mocks.RBAC.hasPermission = (a, action) => a.role === 'CEO';
  mocks.RBAC.ACTIONS.PAYROLL_RUN = 'PAYROLL_RUN';
  mocks.RBAC.enforcePermission = () => {};
  mocks.RBAC.ACTIONS.WORK_LOG_SUBMIT = 'WORK_LOG_SUBMIT';
  const v = JSON.parse(PortalData.getViewDataAs('test-ceo@test.blc.internal', 'DS1'));
  expect(Object.keys(v.staffNameMap).sort()).toEqual(['DS1', 'test-designer@test.blc.internal']);
});

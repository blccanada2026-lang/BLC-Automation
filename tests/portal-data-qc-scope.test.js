/**
 * portal-data-qc-scope.test.js
 *
 * Security B3 (2026-12-07): a QC/QC_REVIEWER sees only
 *   1. jobs allocated to them,
 *   2. jobs where they are qc_reviewer_code,
 *   3. ACTIVE jobs (any non-terminal state) on client accounts they are
 *      mapped to — the review queue plus teammates' in-progress work.
 * Before: every job of anyone sharing an account with them, on any client.
 */
const fs   = require('fs');
const path = require('path');
const { installV3StaffMocks } = require('./gas-v3-staff-mocks');

function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

let mocks;

function job(num, client, state, allocatedTo, reviewer) {
  return { job_number: num, client_code: client, current_state: state,
           allocated_to: allocatedTo, qc_reviewer_code: reviewer || '' };
}

beforeEach(() => {
  mocks = installV3StaffMocks();
  mocks.RBAC.SCOPES = { SELF: 'SELF', TEAM: 'TEAM', ACCOUNTS: 'ACCOUNTS', ALL: 'ALL' };
  Object.assign(mocks.Config.TABLES, {
    VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
    REF_ACCOUNT_DESIGNER_MAP: 'REF_ACCOUNT_DESIGNER_MAP'
  });
  mocks.RBAC.hasPermission = () => false;
  mocks.store.REF_ACCOUNT_DESIGNER_MAP = [
    { client_code: 'TEST-CLIENT', designer_code: 'QC1' },
    { client_code: 'TEST-CLIENT', designer_code: 'DS1' },
    { client_code: 'TEST-CLIENT-B', designer_code: 'DS1' }   // DS1 also on another account
  ];
  mocks.store.DIM_STAFF_ROSTER = [];
  mocks.store.VW_JOB_CURRENT_STATE = [
    job('BLC-99901', 'TEST-CLIENT',   'IN_PROGRESS',        'DS1'),        // teammate, active — visible
    job('BLC-99902', 'TEST-CLIENT',   'QC_REVIEW',          'DS1'),        // review queue — visible
    job('BLC-99903', 'TEST-CLIENT-B', 'QC_REVIEW',          'DS1'),        // other account — hidden
    job('BLC-99904', 'TEST-CLIENT',   'COMPLETED_BILLABLE', 'DS1'),        // history — hidden
    job('BLC-99905', 'TEST-CLIENT-B', 'IN_PROGRESS',        'QC1'),        // own job — visible
    job('BLC-99906', 'TEST-CLIENT-B', 'MINOR_FIX',          'DS1', 'QC1'), // assigned reviewer — visible
    job('BLC-99907', 'TEST-CLIENT',   'VOIDED',             'QC1')         // VOIDED — always hidden
  ];
  loadSrc('../src/07-portal/PortalData.gs');
});

function jobsFor(role, personCode, email) {
  mocks.RBAC.resolveActor = (e) => ({ email: email || e, role: role, personCode: personCode, scope: 'TEAM' });
  return JSON.parse(PortalData.getViewData(email || 'test-qc@test.blc.internal')).jobs
    .map(j => j.job_number).sort();
}

test.each(['QC', 'QC_REVIEWER'])('%s sees own, assigned-reviewer, and own-account active jobs only', (role) => {
  expect(jobsFor(role, 'QC1')).toEqual(['BLC-99901', 'BLC-99902', 'BLC-99905', 'BLC-99906']);
});

test('QC does not see finished teammate jobs on their account (INVOICED / COMPLETED / CANCELLED)', () => {
  mocks.store.VW_JOB_CURRENT_STATE.push(
    job('BLC-99910', 'TEST-CLIENT', 'INVOICED',  'DS1'),
    job('BLC-99911', 'TEST-CLIENT', 'COMPLETED', 'DS1'),
    job('BLC-99912', 'TEST-CLIENT', 'CANCELLED', 'DS1'),
    job('BLC-99913', 'TEST-CLIENT', 'MINOR_FIX', 'DS1'),
    job('BLC-99914', 'TEST-CLIENT', 'ON_HOLD',   'DS1'));
  const seen = jobsFor('QC', 'QC1');
  expect(seen).toEqual(expect.arrayContaining(['BLC-99913', 'BLC-99914']));
  ['BLC-99904', 'BLC-99910', 'BLC-99911', 'BLC-99912'].forEach(j => expect(seen).not.toContain(j));
});

test('QC matches own jobs allocated by email', () => {
  mocks.store.VW_JOB_CURRENT_STATE.push(job('BLC-99908', 'TEST-CLIENT-B', 'IN_PROGRESS', 'Test-QC@test.blc.internal'));
  expect(jobsFor('QC', 'QC1', 'test-qc@test.blc.internal')).toContain('BLC-99908');
});

test('QC with no account mapping sees only own/assigned jobs (fail closed)', () => {
  mocks.store.REF_ACCOUNT_DESIGNER_MAP = [];
  expect(jobsFor('QC', 'QC1')).toEqual(['BLC-99905', 'BLC-99906']);
});

test('TEAM_LEAD scope is unchanged (still account/team based)', () => {
  mocks.store.REF_ACCOUNT_DESIGNER_MAP.push({ client_code: 'TEST-CLIENT', designer_code: 'TL1' });
  const seen = jobsFor('TEAM_LEAD', 'TL1', 'test-pm@test.blc.internal');
  expect(seen).toEqual(expect.arrayContaining(['BLC-99901', 'BLC-99902', 'BLC-99903', 'BLC-99904']));
});

test('DESIGNER scope is unchanged (self only)', () => {
  expect(jobsFor('DESIGNER', 'QC1')).toEqual(['BLC-99905']);
});

/**
 * portal-data-submit-rating-authz.test.js
 *
 * Security B1 (2026-12-07): submitRating only accepts a ratee who is on the
 * rater's own ratee list (same list getMyRatees shows), or — for the CEO —
 * a designer whose pm_code is the CEO (CEO acting as PM).
 * 2026-12-09: a PM's list is every DESIGNER/QC/QC_REVIEWER, whatever their
 * pm_code (Raj: Sarty must be able to rate DBG/AR001).
 */
const fs   = require('fs');
const path = require('path');
const { installV3StaffMocks } = require('./gas-v3-staff-mocks');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

let mocks;
const Q = '2026-Q4';
const ACTORS = {
  'test-tl1@test.blc.internal': { role: 'TEAM_LEAD', personCode: 'TL1' },
  'test-tl2@test.blc.internal': { role: 'TEAM_LEAD', personCode: 'TL2' },
  'test-pm@test.blc.internal':  { role: 'PM',        personCode: 'PM1' },
  'test-ceo@test.blc.internal': { role: 'CEO',       personCode: 'CEO1' }
};

function staff(code, role, sup, pm) {
  return { person_code: code, name: 'Name ' + code, role: role, supervisor_code: sup || '',
           pm_code: pm || '', active: 'TRUE', effective_from: '2026-01-01', effective_to: '' };
}

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-07T12:00:00Z'));
  mocks = installV3StaffMocks();
  mocks.Config.TABLES.FACT_PERFORMANCE_RATINGS = 'FACT_PERFORMANCE_RATINGS';
  mocks.RBAC.resolveActor = (e) => Object.assign({ email: e }, ACTORS[e]);
  global.IdempotencyEngine = { checkAndMark: () => true };
  mocks.store.DIM_STAFF_ROSTER = [
    staff('TL1', 'TEAM_LEAD', 'PM1', 'PM1'),
    staff('TL2', 'TEAM_LEAD', 'PM1', 'PM1'),
    staff('DS1', 'DESIGNER',  'TL1', 'PM1'),   // TL1's designer
    staff('DS2', 'DESIGNER',  'TL2', 'PM1'),   // TL2's designer
    staff('DCE', 'DESIGNER',  '',    'CEO1')   // CEO-as-PM designer (like DBG)
  ];
  mocks.store.FACT_PERFORMANCE_RATINGS = [];
  loadSrc('../src/07-portal/PortalData.gs');
});
afterEach(() => jest.useRealTimers());

function rate(email, ratee) {
  return PortalData.submitRating(email, JSON.stringify({
    ratee_code: ratee, quarter_period_id: Q,
    score_quality: 4, score_sop: 4, score_communication: 4, score_initiative: 4 }));
}
const written = () => mocks.store.FACT_PERFORMANCE_RATINGS;

test('TL rates their own designer — written', () => {
  expect(JSON.parse(rate('test-tl1@test.blc.internal', 'DS1'))).toEqual({ ok: true });
  expect(written()).toHaveLength(1);
  expect(written()[0]).toMatchObject({ rater_code: 'TL1', ratee_code: 'DS1' });
});

test("TL rating another TL's designer is rejected and nothing is written", () => {
  expect(() => rate('test-tl1@test.blc.internal', 'DS2')).toThrow(/not authorized to rate DS2/);
  expect(written()).toHaveLength(0);
});

test('CEO rates a designer whose pm_code is the CEO — written', () => {
  rate('test-ceo@test.blc.internal', 'DCE');
  expect(written()[0]).toMatchObject({ rater_code: 'CEO1', ratee_code: 'DCE' });
});

test("PROD shape: pm_code is the roster CEO row code ('CEO') while the CEO logs in as a different code (RAJ)", () => {
  mocks.RBAC.resolveActor = (e) => ({ email: e, role: 'CEO', personCode: 'RAJ' });
  mocks.store.DIM_STAFF_ROSTER.push(staff('CEO', 'CEO', '', ''), staff('DCR', 'DESIGNER', '', 'CEO'));
  rate('test-ceo@test.blc.internal', 'DCR');
  expect(written()[0]).toMatchObject({ rater_code: 'RAJ', ratee_code: 'DCR' });
  expect(() => rate('test-ceo@test.blc.internal', 'DS1')).toThrow(/not authorized/);   // pm PM1, not CEO
});

test('CEO still rates TLs (normal CEO list)', () => {
  rate('test-ceo@test.blc.internal', 'TL1');
  expect(written()).toHaveLength(1);
});

test("CEO cannot rate a designer who belongs to another PM", () => {
  expect(() => rate('test-ceo@test.blc.internal', 'DS1')).toThrow(/not authorized/);
});

test('PM rates every designer/QC regardless of pm_code — incl. CEO-as-PM designers (DBG/AR001 case)', () => {
  mocks.store.DIM_STAFF_ROSTER.push(staff('QR1', 'QC_REVIEWER', 'TL1', 'CEO1'), staff('QQ1', 'QC', '', ''));
  ['DS2', 'DCE', 'QR1', 'QQ1'].forEach(c => rate('test-pm@test.blc.internal', c));
  expect(written().map(r => r.ratee_code)).toEqual(['DS2', 'DCE', 'QR1', 'QQ1']);
});

test('PM cannot rate TLs, other PMs or the CEO — those are the CEO\'s', () => {
  mocks.store.DIM_STAFF_ROSTER.push(staff('PM2', 'PM', '', ''), staff('CEO1', 'CEO', '', ''));
  ['TL1', 'PM2', 'CEO1'].forEach(c =>
    expect(() => rate('test-pm@test.blc.internal', c)).toThrow(/not authorized/));
  expect(written()).toHaveLength(0);
});

test('getMyRatees for PM lists all designers/QC, no TLs', () => {
  const list = JSON.parse(PortalData.getMyRatees('test-pm@test.blc.internal', Q)).map(r => r.person_code).sort();
  expect(list).toEqual(['DCE', 'DS1', 'DS2']);
});

test('unknown ratee code is rejected', () => {
  expect(() => rate('test-tl1@test.blc.internal', 'NOPE')).toThrow(/not authorized/);
});

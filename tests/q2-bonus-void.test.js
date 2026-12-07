/**
 * q2-bonus-void.test.js
 *
 * CTO directive 2026-12-07 — the 16 Q2 2026 QUARTERLY_BONUS rows (paid
 * manually outside Nexus, ₹24,771.23) are cancelled with negative-amount
 * rows so they drop out of the REAL runAnnualBonus_ total and no Q2
 * letter can be sent. Q1/Q3 must be untouched.
 */
const fs   = require('fs');
const path = require('path');
const { installV3Mocks } = require('./gas-v3-mocks');

function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')); }

// Amounts as written to PROD on 2026-12-04 15:52.
const Q2 = { SGO: 1236.95, BCH: 2113.36, SDA: 2390.37, SVN: 1971.2, PBG: 952.56, JYS: 1776.13, DBG: 3798.44,
             DBS: 531.25, RKU: 15.59, PRS: 640.34, ABB: 2145.79, SYR: 1434.38, VKV: 168.68, RKG: 706.61,
             AR001: 1275, BIT: 3614.58 };
const BQ = 'FACT_QUARTERLY_BONUS';

let mocks, sent, n;

function bonus(code, qpid, inr, extra) {
  n++;
  return Object.assign({ bonus_id: 'B' + n, event_type: 'QUARTERLY_BONUS', person_code: code, quarter_period_id: qpid,
    design_hours: 10, client_score: 0.75, error_score: 1, rating_score: 0.75, composite_score: 0.85,
    bonus_inr: inr, status: 'CALCULATED', pending_reason: '', actor_email: 'test-ceo@test.blc.internal',
    timestamp: '2026-12-04T15:52:0' + (n % 10) + '.000Z', idempotency_key: 'QUARTERLY_BONUS|' + code + '|' + qpid }, extra || {});
}
function annualFor(code) {
  const r = mocks.store[BQ].find(x => x.event_type === 'ANNUAL_BONUS' && x.person_code === code);
  return r ? r.bonus_inr : undefined;
}

beforeEach(() => {
  n = 0; sent = [];
  mocks = installV3Mocks();
  Object.assign(mocks.Config.TABLES, { FACT_QUARTERLY_BONUS: BQ, DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER',
    FACT_PERFORMANCE_RATINGS: 'FACT_PERFORMANCE_RATINGS', FACT_CLIENT_FEEDBACK: 'FACT_CLIENT_FEEDBACK' });
  mocks.Config.FORM_TYPES = { CLIENT_FEEDBACK: 'CLIENT_FEEDBACK' };
  mocks.Config.ID_PREFIXES = { FEEDBACK: 'FB' };
  global.QueueProcessor = { registerHandler: function () {} };
  global.console = Object.assign({}, console, { log: () => {} });
  global.Session = Object.assign({}, global.Session, {
    getActiveUser: () => ({ getEmail: () => 'test-ceo@test.blc.internal' }),
    getScriptTimeZone: () => 'UTC' });
  global.Utilities = Object.assign({}, global.Utilities, { formatDate: () => '07 Dec 2026' });
  global.GmailApp = { sendEmail: (to, subject) => sent.push(subject) };

  mocks.store['DIM_STAFF_ROSTER'] = Object.keys(Q2).map(c => ({ person_code: c, name: c, role: 'DESIGNER',
    email: c.toLowerCase() + '@test.blc.internal' }));
  mocks.store['FACT_PERFORMANCE_RATINGS'] = [];
  mocks.store[BQ] = [].concat(
    [bonus('ABB', '2026-Q1', 1000), bonus('JYS', '2026-Q1', 500)],
    Object.keys(Q2).map(c => bonus(c, '2026-Q2', Q2[c])),
    [bonus('ABB', '2026-Q3', 2000, { timestamp: '2026-12-04T16:46:00.000Z' })]);

  loadSrc('src/00-foundation/Constants.gs');
  loadSrc('src/06-handlers/WorkLogExclusion.gs');
  loadSrc('src/06-handlers/WorkLogAggregation.gs');
  loadSrc('src/09-feedback/ClientFeedback.gs');
  loadSrc('src/10-payroll/QuarterlyBonusEngine.gs');
  loadSrc('src/12-migration/Q2BonusVoidFixer.gs');
});

test('without the fix, the real annual run includes Q2', () => {
  QuarterlyBonusEngine.runAnnualBonus('test-ceo@test.blc.internal', 2026);
  expect(annualFor('ABB')).toBe(1000 + 2145.79 + 2000);
});

test('dry run (default) lists 16 rows / ₹24,771.23 and writes nothing', () => {
  const before = mocks.store[BQ].length;
  expect(runQ2BonusVoid()).toMatchObject({ dryRun: true, originals: 16, totalInr: 24771.23, toWrite: 16, written: 0 });
  expect(mocks.store[BQ]).toHaveLength(before);
});

test('live: 16 cancelling rows; real annual run drops Q2, keeps Q1 and Q3', () => {
  const r = runQ2BonusVoidLive();
  expect(r).toMatchObject({ dryRun: false, written: 16, verified: true });

  const voids = mocks.store[BQ].filter(x => /^QB_Q2_VOID\|/.test(x.idempotency_key));
  expect(voids).toHaveLength(16);
  voids.forEach(v => {
    const orig = mocks.store[BQ].find(o => o.idempotency_key === 'QUARTERLY_BONUS|' + v.person_code + '|2026-Q2');
    expect(v).toMatchObject({ event_type: 'QUARTERLY_BONUS', status: 'CALCULATED', quarter_period_id: '2026-Q2',
                              bonus_inr: -orig.bonus_inr, design_hours: -orig.design_hours });
    expect(v.pending_reason).toContain(orig.bonus_id);
  });

  QuarterlyBonusEngine.runAnnualBonus('test-ceo@test.blc.internal', 2026);
  expect(annualFor('ABB')).toBe(3000);   // Q1 1000 + Q3 2000
  expect(annualFor('JYS')).toBe(500);    // Q1 only
  expect(annualFor('BIT')).toBe(0);      // Q2 only → nets to 0
});

test('no Q2 bonus letter can be sent after the void; Q3 letters unaffected', () => {
  runQ2BonusVoidLive();
  runSendBonusLetters('2026-Q2');
  expect(sent).toHaveLength(0);
  runSendBonusLetters('2026-Q3');
  expect(sent).toHaveLength(1);
});

test('re-run writes nothing', () => {
  runQ2BonusVoidLive();
  const len = mocks.store[BQ].length;
  expect(runQ2BonusVoidLive()).toMatchObject({ toWrite: 0, written: 0, verified: true });
  expect(mocks.store[BQ]).toHaveLength(len);
});

test('refuses if the ledger is not exactly the 16 expected rows', () => {
  mocks.store[BQ] = mocks.store[BQ].filter(x => !(x.person_code === 'BIT' && x.quarter_period_id === '2026-Q2'));
  expect(() => runQ2BonusVoidLive()).toThrow(/missing BIT/);
  expect(mocks.store[BQ].some(x => /^QB_Q2_VOID/.test(x.idempotency_key))).toBe(false);
});

test('refuses if an amount differs from the pinned total', () => {
  mocks.store[BQ].find(x => x.person_code === 'RKU' && x.quarter_period_id === '2026-Q2').bonus_inr = 99;
  expect(() => runQ2BonusVoidLive()).toThrow(/total/);
});

test('refuses an unexpected extra Q2 person', () => {
  mocks.store[BQ].push(bonus('MARV', '2026-Q2', 10));
  expect(() => runQ2BonusVoidLive()).toThrow(/unexpected MARV/);
});

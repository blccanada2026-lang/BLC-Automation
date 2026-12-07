/**
 * test-worklog-void-wld-tlm.test.js
 *
 * R10.8 cleanup — WLD/TLM WorkLogCorrectionHandlerTest leftovers in 2026-07.
 * Fixture mirrors the PROD shape (2026-12-07): submit+amend chains that
 * still carry hours, submit+portal-void pairs already at zero, TL
 * reassignments, and zero-hour WORK_LOG_PERIOD_FIXED rows.
 * Net before: WLD +18, TLM +30. After the live run both must be 0
 * through the real payroll aggregation, with nothing else touched.
 */
const fs   = require('fs');
const path = require('path');
const { installV3Mocks } = require('./gas-v3-mocks');

function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')); }

let mocks, n;
const JUL = 'FACT_WORK_LOGS|2026-07';

function id() { n++; return ('00000000-0000-4000-8000-' + String(n).padStart(12, '0')); }
function row(code, role, hours, type, notes, extra) {
  return Object.assign({ event_id: id(), job_number: 'BLC-99' + String(n).padStart(3, '0'), period_id: '2026-07',
    event_type: type || 'WORK_LOG_SUBMITTED', timestamp: '2026-07-07T16:00:00Z', actor_code: code,
    actor_role: role, hours: hours, work_date: '2027-05-06', notes: notes || 'WorkLogCorrectionHandlerTest fixture',
    idempotency_key: '', payload_json: '' }, extra || {});
}
function amendChain(code, role, base, delta) {           // submit + amendment, still carries base+delta
  const s = row(code, 'DESIGNER', base);
  return [s, row(code, role, delta, 'WORK_LOG_AMENDED', 'Amendment of event_id ' + s.event_id + '.')];
}
function voidedPair(code, role, h) {                     // submit + portal void, already net zero
  const s = row(code, 'DESIGNER', h);
  return [s, row(code, role, -h, 'WORK_LOG_VOIDED', 'Void of event_id ' + s.event_id + '. -' + h + 'h.')];
}
function julyNet() { return aggregateNetWorkLogHours(mocks.store[JUL]); }

beforeEach(() => {
  n = 0;
  mocks = installV3Mocks();
  mocks.Config.TABLES.FACT_WORK_LOGS = 'FACT_WORK_LOGS';
  mocks.RBAC.ACTIONS.ADMIN_CONFIG = 'ADMIN_CONFIG';
  const marked = {};
  global.IdempotencyEngine = {
    checkAndMark: (k) => { if (marked[k]) return false; marked[k] = true; return true; },
    clear: (k) => { delete marked[k]; }
  };
  global.console = Object.assign({}, console, { log: () => {} });
  global.Session = Object.assign({}, global.Session, { getActiveUser: () => ({ getEmail: () => 'test-ceo@test.blc.internal' }) });

  const wld = [].concat(
    amendChain('WLD', 'DESIGNER', 5, 1), amendChain('WLD', 'DESIGNER', 5, 1), amendChain('WLD', 'DESIGNER', 5, 1),
    voidedPair('WLD', 'DESIGNER', 3), voidedPair('WLD', 'DESIGNER', 3), voidedPair('WLD', 'DESIGNER', 3),
    [row('WLD', 'DESIGNER', 0, 'WORK_LOG_PERIOD_FIXED', '')]);
  const tlm = [];
  for (let i = 0; i < 3; i++) {
    tlm.push(...amendChain('TLM', 'TEAM_LEAD', 5, 2));
    const pair = voidedPair('TLM', 'TEAM_LEAD', 3);
    tlm.push(...pair, row('TLM', 'TEAM_LEAD', 3, 'WORK_LOG_SUBMITTED',
      'Reassigned from job X (original event_id ' + pair[0].event_id + ').'));
  }
  mocks.store[JUL] = [].concat(
    [row('JYS', 'DESIGNER', 8, 'WORK_LOG_SUBMITTED', '')], wld, tlm,
    [row('DS1', 'DESIGNER', 4)],
    [row('DS1', 'DESIGNER', -4, 'WORK_LOG_VOIDED', 'Voided — test artifact (original event_id x)',
         { idempotency_key: 'TEST_WORKLOG_VOID_dummy' })]);
  mocks.store['FACT_WORK_LOGS|2026-06'] = [];

  loadSrc('src/00-foundation/Constants.gs');
  loadSrc('src/06-handlers/WorkLogExclusion.gs');
  loadSrc('src/06-handlers/WorkLogAggregation.gs');
  loadSrc('src/12-migration/TestWorkLogVoidFixer.gs');
});

test('fixture matches PROD: WLD +18, TLM +30 before', () => {
  expect(julyNet().WLD.design_hours).toBe(18);
  expect(julyNet().TLM.design_hours).toBe(30);
});

test('dry run lists only rows still carrying hours, writes nothing', () => {
  const before = mocks.store[JUL].length;
  const r = runTestWorkLogVoidWldTlm();
  expect(r).toMatchObject({ dryRun: true, matchCount: 15, totalHours: 48, hoursByCode: { WLD: 18, TLM: 30 } });
  expect(mocks.store[JUL]).toHaveLength(before);
});

test('live: WLD and TLM net to 0 via payroll aggregation; JYS and DS1 untouched', () => {
  const before = julyNet();
  const r = runTestWorkLogVoidWldTlm_LIVE();
  expect(r).toMatchObject({ voided: 15, alreadyDone: 0, failed: 0, totalHoursVoided: 48 });

  const after = julyNet();
  expect(after.WLD).toEqual({ design_hours: 0, qc_hours: 0 });
  expect(after.TLM).toEqual({ design_hours: 0, qc_hours: 0 });
  expect(after.JYS).toEqual(before.JYS);
  expect(after.DS1).toEqual(before.DS1);

  const voids = mocks.store[JUL].filter(x => /^TEST_WORKLOG_VOID_/.test(x.idempotency_key) && x.actor_code !== 'DS1');
  expect(voids).toHaveLength(15);
  voids.forEach(v => {
    expect(v.event_type).toBe('WORK_LOG_VOIDED');
    expect(v.hours).toBeLessThan(0);
    const orig = mocks.store[JUL].find(o => 'TEST_WORKLOG_VOID_' + o.event_id === v.idempotency_key);
    expect(v).toMatchObject({ actor_code: orig.actor_code, actor_role: orig.actor_role,
                              job_number: orig.job_number, work_date: orig.work_date, hours: -orig.hours });
  });
  // portal-voided pairs and zero-hour rows were not re-voided
  expect(voids.some(v => v.hours > 0)).toBe(false);
});

test('re-run writes nothing and keeps net at 0 (does not void its own voids)', () => {
  runTestWorkLogVoidWldTlm_LIVE();
  const len = mocks.store[JUL].length;
  expect(runTestWorkLogVoidWldTlm_LIVE()).toMatchObject({ voided: 0, alreadyDone: 15 });
  expect(mocks.store[JUL]).toHaveLength(len);
  expect(julyNet().WLD.design_hours).toBe(0);
  expect(runTestWorkLogVoidWldTlm()).toMatchObject({ matchCount: 15 });   // dry run still lists originals
});

test('resumes after a partial prior run', () => {
  const first = mocks.store[JUL].find(x => x.actor_code === 'WLD');
  mocks.store[JUL].push(row('WLD', first.actor_role, -first.hours, 'WORK_LOG_VOIDED', 'prior partial run',
    { idempotency_key: 'TEST_WORKLOG_VOID_' + first.event_id }));
  expect(runTestWorkLogVoidWldTlm_LIVE()).toMatchObject({ voided: 14, alreadyDone: 1 });
  expect(julyNet().WLD.design_hours).toBe(0);
  expect(julyNet().TLM.design_hours).toBe(0);
});

test('a failed write clears its idempotency key and is reported', () => {
  const real = mocks.DAL.appendRow;
  let calls = 0;
  global.DAL.appendRow = function () { calls++; if (calls === 1) throw new Error('sheet busy'); return real.apply(this, arguments); };
  expect(runTestWorkLogVoidWldTlm_LIVE()).toMatchObject({ voided: 14, failed: 1 });
  global.DAL.appendRow = real;
  expect(runTestWorkLogVoidWldTlm_LIVE()).toMatchObject({ voided: 1 });
  expect(julyNet().WLD.design_hours).toBe(0);
});

test('DS1 runner never touches WLD/TLM and skips its own earlier voids', () => {
  const r = runTestWorkLogVoid();
  expect(r.matchCount).toBe(1);                 // the +4 original, not the fixer-written -4
  expect(r.hoursByCode).toEqual({ DS1: 4 });
});

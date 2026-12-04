/**
 * q3-bonus-qc-hours-joiners.test.js
 *
 * CTO decisions 2026-12-04 for Q3 2026:
 *   1. QC/QC_REVIEWER hours count toward bonus hours (design + QC).
 *   2. Mid-quarter joiners (MARV, eff. 2026-07-22) are in the quarter's
 *      staff list — for the run, ratings and readiness.
 *   3. Q3FlatScoreFixer: flat 0.75 ratings / client feedback only where
 *      missing; real data kept; dry run by default; idempotent.
 */
const fs   = require('fs');
const path = require('path');
const { installV3Mocks } = require('./gas-v3-mocks');

function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')); }

let mocks;

function staff(code, role, sup, pm, from, to) {
  return { person_code: code, name: code, email: code.toLowerCase() + '@test.blc.internal', role: role,
           supervisor_code: sup, pm_code: pm, bonus_eligible: 'TRUE', active: 'TRUE',
           effective_from: from || '2024-01-01', effective_to: to || '' };
}
function wl(code, role, hours, type) {
  return { event_id: 'E' + Math.random(), job_number: 'BLC-1', event_type: type || 'WORK_LOG_SUBMITTED',
           actor_code: code, actor_role: role, hours: hours, work_date: '2026-07-10' };
}

beforeEach(() => {
  mocks = installV3Mocks();
  Object.assign(mocks.Config.TABLES, {
    FACT_CLIENT_FEEDBACK: 'FACT_CLIENT_FEEDBACK', DIM_STAFF_ROSTER: 'DIM_STAFF_ROSTER',
    FACT_WORK_LOGS: 'FACT_WORK_LOGS', FACT_PERFORMANCE_RATINGS: 'FACT_PERFORMANCE_RATINGS',
    VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE', FACT_QUARTERLY_BONUS: 'FACT_QUARTERLY_BONUS'
  });
  mocks.Config.FORM_TYPES = { CLIENT_FEEDBACK: 'CLIENT_FEEDBACK' };
  mocks.Config.ID_PREFIXES = { FEEDBACK: 'FB' };
  global.QueueProcessor = { registerHandler: function () {} };
  global.console = Object.assign({}, console, { log: () => {} });

  mocks.store['DIM_STAFF_ROSTER'] = [
    staff('SGO', 'PM', 'CEO', 'CEO', '2024-01-01', '2026-07-31'),
    staff('SGO', 'PM', 'CEO', 'CEO', '2026-08-01'),
    staff('BCH', 'TEAM_LEAD', 'SGO', 'CEO'),
    staff('SVN', 'TEAM_LEAD', 'SGO', 'SGO'),
    staff('JYS', 'DESIGNER', 'SVN', 'SGO'),
    staff('DBG', 'DESIGNER', 'SGO', 'CEO'),
    staff('DBS', 'QC_REVIEWER', 'SGO', 'CEO', '2026-07-01', '2026-07-31'),
    staff('DBS', 'TEAM_LEAD', 'SGO', 'CEO', '2026-08-01'),
    staff('RKU', 'QC_REVIEWER', 'BCH', 'SGO'),
    staff('MARV', 'DESIGNER', 'BCH', 'SGO', '2026-07-22'),
    Object.assign(staff('OLD', 'DESIGNER', 'BCH', 'SGO'), { active: 'FALSE', bonus_eligible: 'FALSE' })
  ];
  mocks.store['FACT_WORK_LOGS|2026-07'] = [
    wl('JYS', 'DESIGNER', 100), wl('RKU', 'QC_REVIEWER', 200), wl('RKU', 'DESIGNER', 10),
    wl('DBS', 'QC_REVIEWER', 50), wl('MARV', 'DESIGNER', 40), wl('JYS', 'DESIGNER', 999, 'WORK_LOG_MIGRATED')
  ];
  mocks.store['FACT_WORK_LOGS|2026-09'] = [wl('DBS', 'QC_REVIEWER', 30)];
  mocks.store['FACT_PERFORMANCE_RATINGS'] = [];
  // Real DAL ignores periodId for unpartitioned tables (DAL.gs resolveSheetName);
  // the mock doesn't, so alias the tab getInternalRatings_ reads.
  mocks.store['FACT_PERFORMANCE_RATINGS|2026-Q3'] = mocks.store['FACT_PERFORMANCE_RATINGS'];
  mocks.store['FACT_CLIENT_FEEDBACK'] = [];
  mocks.store['VW_JOB_CURRENT_STATE'] = [];

  loadSrc('src/00-foundation/Constants.gs');
  loadSrc('src/06-handlers/WorkLogExclusion.gs');
  loadSrc('src/06-handlers/WorkLogAggregation.gs');
  loadSrc('src/09-feedback/ClientFeedback.gs');
  loadSrc('src/10-payroll/QuarterlyBonusEngine.gs');
  loadSrc('src/12-migration/Q3FlatScoreFixer.gs');
});

describe('bonus hours = design + QC', () => {
  test('QC_REVIEWER hours count; migrated excluded; design-only function unchanged', () => {
    const bonus  = QuarterlyBonusEngine.aggregateQuarterBonusHours_('Q3', 2026);
    const design = QuarterlyBonusEngine.aggregateQuarterHours_('Q3', 2026);
    expect(bonus.RKU).toBe(210);
    expect(bonus.DBS).toBe(80);
    expect(bonus.JYS).toBe(100);
    expect(design.RKU).toBe(10);
    expect(design.DBS).toBe(0);
  });
});

describe('buildQuarterStaffCache_', () => {
  test('includes mid-quarter joiner; roles as of quarter start', () => {
    const c = QuarterlyBonusEngine.buildQuarterStaffCache_('Q3', 2026);
    expect(c.MARV).toMatchObject({ role: 'DESIGNER', supervisor_code: 'BCH', start_date: '2026-07-22' });
    expect(c.DBS.role).toBe('QC_REVIEWER');
    expect(c.SGO.role).toBe('PM');
  });

  test('a later roster change for an existing person is not a joiner', () => {
    const c = QuarterlyBonusEngine.buildQuarterStaffCache_('Q3', 2026);
    expect(Object.keys(c).filter(k => k === 'DBS')).toHaveLength(1);
  });
});

describe('rule changes apply from Q3 2026 only', () => {
  test('Q2 2026: design-only hours, no joiners', () => {
    mocks.store['FACT_WORK_LOGS|2026-06'] = [wl('RKU', 'QC_REVIEWER', 75), wl('RKU', 'DESIGNER', 0.75)];
    mocks.store['DIM_STAFF_ROSTER'].push(staff('NEWQ2', 'DESIGNER', 'BCH', 'SGO', '2026-05-10'));
    expect(QuarterlyBonusEngine.aggregateQuarterBonusHours_('Q2', 2026).RKU).toBe(0.75);
    expect(QuarterlyBonusEngine.buildQuarterStaffCache_('Q2', 2026).NEWQ2).toBeUndefined();
  });

  test('Q4 2026 and 2027 keep the new rules', () => {
    mocks.store['FACT_WORK_LOGS|2027-01'] = [wl('RKU', 'QC_REVIEWER', 5)];
    expect(QuarterlyBonusEngine.aggregateQuarterBonusHours_('Q1', 2027).RKU).toBe(5);
  });
});

describe('Q3FlatScoreFixer', () => {
  test('dry run plans engine-shaped ratings + feedback and writes nothing', () => {
    const r = runQ3FlatScores();
    expect(r).toMatchObject({ dryRun: true, written: 0, verified: false });
    expect(mocks.store['FACT_PERFORMANCE_RATINGS']).toHaveLength(0);
    expect(r.staff.map(s => s.code)).toEqual(['BCH', 'DBG', 'DBS', 'JYS', 'MARV', 'RKU', 'SGO', 'SVN']);
    expect(r.staff.find(s => s.code === 'RKU')).toMatchObject({ design_hours: 10, qc_hours: 200, bonus_hours: 210 });
    // TL/PM → CEO only (3); JYS SVN+SGO (2); DBG SGO+RAJ (2); DBS SGO+RAJ (2); RKU BCH+SGO (2); MARV BCH+SGO (2)
    expect(r.ratingsToWrite).toBe(13);
    expect(r.feedbackToWrite).toBe(8);
  });

  test('live: every eligible person rated 0.75 and client 0.75; preview pays QC hours and MARV', () => {
    const r = runQ3FlatScores(false);
    expect(r).toMatchObject({ written: 21, verified: true });
    const rows = mocks.store['FACT_PERFORMANCE_RATINGS'];
    expect(rows.filter(x => x.ratee_code === 'SVN').map(x => [x.rater_code, x.rater_role])).toEqual([['RAJ', 'CEO']]);
    expect(rows.filter(x => x.ratee_code === 'JYS').map(x => [x.rater_code, x.rater_role]))
      .toEqual([['SVN', 'TEAM_LEAD'], ['SGO', 'PM']]);
    expect(rows.filter(x => x.ratee_code === 'DBG').map(x => [x.rater_code, x.rater_role]))
      .toEqual([['SGO', 'PM'], ['RAJ', 'CEO']]);
    rows.forEach(x => expect(x).toMatchObject({ period_id: '2026-Q3', avg_score_normalized: 0.75 }));
    mocks.store['FACT_CLIENT_FEEDBACK'].forEach(x =>
      expect(x).toMatchObject({ period_id: '2026-09', normalized_score: 75, client_code: '' }));

    const ratings = QuarterlyBonusEngine.getInternalRatings_('2026-Q3');
    expect(ratings.MARV).toBe(0.75);
    const prev = QuarterlyBonusEngine.previewQuarterlyBonus('ceo@test.blc.internal', 'Q3', 2026);
    const rku  = prev.find(x => x.person_code === 'RKU');
    const marv = prev.find(x => x.person_code === 'MARV');
    // composite = 0.3*0.75 + 0.4*1.0 + 0.3*0.75 = 0.85
    expect(rku).toMatchObject({ status: 'CALCULATED', design_hours: 210, bonus_inr: 210 * 0.85 * 25 });
    expect(marv).toMatchObject({ status: 'CALCULATED', bonus_inr: 40 * 0.85 * 25 });
  });

  test('re-run writes nothing', () => {
    runQ3FlatScores(false);
    expect(runQ3FlatScores(false)).toMatchObject({ ratingsToWrite: 0, feedbackToWrite: 0, written: 0, verified: true });
  });

  test('real Q3 rating and real Q3 feedback are kept, not topped up', () => {
    mocks.store['FACT_PERFORMANCE_RATINGS'].push({ period_id: '2026-Q3', ratee_code: 'JYS', rater_code: 'SVN',
      rater_role: 'TEAM_LEAD', avg_score_normalized: 0.5, idempotency_key: 'PERF_RATING|SVN|JYS|2026-Q3|x' });
    mocks.store['FACT_CLIENT_FEEDBACK'].push({ period_id: new Date(2026, 7, 1), designer_code: 'DBG',
      client_code: 'SBS', normalized_score: 100, idempotency_key: 'FEEDBACK|SBS|DBG|2026-08' });
    runQ3FlatScores(false);
    expect(mocks.store['FACT_PERFORMANCE_RATINGS'].filter(x => x.ratee_code === 'JYS')).toHaveLength(1);
    expect(mocks.store['FACT_CLIENT_FEEDBACK'].filter(x => x.designer_code === 'DBG')).toHaveLength(1);
    expect(QuarterlyBonusEngine.getInternalRatings_('2026-Q3').JYS).toBe(0.5);
    expect(QuarterlyBonusEngine.getClientScores_('Q3', 2026).DBG).toBe(1);
  });

  test('unresolvable rater → throws, nothing written', () => {
    mocks.store['DIM_STAFF_ROSTER'].push(staff('XYZ', 'DESIGNER', 'NOBODY', 'SGO'));
    expect(() => runQ3FlatScores(false)).toThrow(/XYZ ← NOBODY/);
    expect(mocks.store['FACT_PERFORMANCE_RATINGS']).toHaveLength(0);
    expect(mocks.store['FACT_CLIENT_FEEDBACK']).toHaveLength(0);
  });
});

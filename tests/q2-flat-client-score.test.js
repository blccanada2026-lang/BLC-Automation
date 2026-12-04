/**
 * q2-flat-client-score.test.js
 *
 * CTO directive 2026-12-04 — flat 75% Q2 2026 client score for the 16 staff in
 * the Q2 bonus run. Two parts:
 *   1. ClientFeedback.getFeedbackSummary() must match period_id cells that
 *      Sheets has coerced to Date (PROD FACT_CLIENT_FEEDBACK.period_id holds
 *      serial dates formatted yyyy-mm, so String(cell) never equalled
 *      '2026-04' and every row — Q1 and Q2 — was silently skipped).
 *   2. runQ2FlatClientScore(): 16 x 75 rows + one 100 balancing row each for
 *      DBS / AR001 (NELSON 2026-04 = 50), so the engine's REAL
 *      getClientScores_('Q2', 2026) returns exactly 0.75 for all 16.
 */

const fs   = require('fs');
const path = require('path');
const { installV3Mocks } = require('./gas-v3-mocks');

function loadSrc(relPath) {
  (0, eval)(fs.readFileSync(path.join(__dirname, relPath), 'utf8'));
}

const SIXTEEN = ['SGO', 'BCH', 'SDA', 'SVN', 'PBG', 'JYS', 'DBG', 'DBS',
                 'RKU', 'PRS', 'ABB', 'SYR', 'VKV', 'RKG', 'AR001', 'BIT'];
const TL_PM = { SGO: 'PM', BCH: 'TEAM_LEAD', SDA: 'TEAM_LEAD', SVN: 'TEAM_LEAD', PBG: 'TEAM_LEAD' };

let mocks;

function sheetDate(y, m) { return new Date(y, m - 1, 1); }   // what Sheets hands back for a 'YYYY-MM' cell

function nelson(code) {
  return { event_id: 'E-' + code, period_id: sheetDate(2026, 4), quarter: 'Q2 2026', client_code: 'NELSON',
           designer_code: code, raw_score: 3, normalized_score: 50,
           idempotency_key: 'FEEDBACK|NELSON|' + code + '|2026-04', status: 'RECEIVED' };
}

beforeEach(() => {
  mocks = installV3Mocks();
  mocks.Config.TABLES.FACT_CLIENT_FEEDBACK = 'FACT_CLIENT_FEEDBACK';
  mocks.Config.TABLES.DIM_STAFF_ROSTER     = 'DIM_STAFF_ROSTER';
  mocks.Config.FORM_TYPES = { CLIENT_FEEDBACK: 'CLIENT_FEEDBACK' };
  mocks.Config.ID_PREFIXES = { FEEDBACK: 'FB' };
  global.QueueProcessor = { registerHandler: function () {} };
  global.console = Object.assign({}, console, { log: () => {} });

  mocks.store['DIM_STAFF_ROSTER'] = SIXTEEN.map(c => ({
    person_code: c, name: c, email: c.toLowerCase() + '@test.blc.internal',
    role: TL_PM[c] || 'DESIGNER', supervisor_code: '', pm_code: 'SGO',
    bonus_eligible: 'TRUE', active: 'TRUE', effective_from: '2025-01-01', effective_to: ''
  }));
  mocks.store['FACT_CLIENT_FEEDBACK'] = [nelson('DBS'), nelson('AR001'),
    // Q1 row (Date-typed) must not leak into Q2
    { period_id: sheetDate(2026, 1), designer_code: 'DBG', normalized_score: 75, client_code: 'SBS',
      idempotency_key: 'FEEDBACK|SBS|DBG|2026-01' }];

  loadSrc('../src/09-feedback/ClientFeedback.gs');
  loadSrc('../src/10-payroll/QuarterlyBonusEngine.gs');
  loadSrc('../src/12-migration/Q2FlatClientScoreFixer.gs');
});

describe('getFeedbackSummary — Date-coerced period_id', () => {
  test('matches a Date cell for the requested month, not other months', () => {
    const s = ClientFeedback.getFeedbackSummary('2026-04');
    expect(Object.keys(s).sort()).toEqual(['AR001', 'DBS']);
    expect(s.DBS).toMatchObject({ avg_normalized: 50, response_count: 1 });
    expect(ClientFeedback.getFeedbackSummary('2026-01').DBG.avg_normalized).toBe(75);
  });

  test('plain string period_id still matches', () => {
    mocks.store['FACT_CLIENT_FEEDBACK'].push({ period_id: '2026-05', designer_code: 'JYS', normalized_score: 100 });
    expect(ClientFeedback.getFeedbackSummary('2026-05').JYS.avg_normalized).toBe(100);
  });
});

describe('runQ2FlatClientScore', () => {
  test('dry run (default) writes nothing', () => {
    const before = mocks.store['FACT_CLIENT_FEEDBACK'].length;
    const r = runQ2FlatClientScore();
    expect(r).toMatchObject({ dryRun: true, toWrite: 18, written: 0 });
    expect(mocks.store['FACT_CLIENT_FEEDBACK'].length).toBe(before);
  });

  test('live: 18 rows, and the engine scores all 16 at exactly 0.75', () => {
    const r = runQ2FlatClientScore(false);
    expect(r).toMatchObject({ dryRun: false, written: 18 });
    const scores = QuarterlyBonusEngine.getClientScores_('Q2', 2026);
    SIXTEEN.forEach(c => expect(scores[c]).toBe(0.75));
    expect(r.verified).toBe(true);

    const mine = mocks.store['FACT_CLIENT_FEEDBACK'].filter(x => /^CTO_FLAT_CLIENT/.test(x.idempotency_key));
    expect(mine).toHaveLength(18);
    mine.forEach(x => {
      expect(x.comments.indexOf('CTO directive 2026-12-04 — flat 75% client score assigned, client feedback collection window expired.')).toBe(0);
      expect(x.period_id).toBe('2026-06');
      expect(x.quarter).toBe('Q2 2026');
      expect(x.client_code).toBe('');
    });
    const balance = mine.filter(x => x.normalized_score === 100).map(x => x.designer_code).sort();
    expect(balance).toEqual(['AR001', 'DBS']);
  });

  test('re-run writes nothing', () => {
    runQ2FlatClientScore(false);
    expect(runQ2FlatClientScore(false)).toMatchObject({ toWrite: 0, written: 0, verified: true });
  });

  test('refuses if Q2 feedback exists beyond the two known NELSON rows', () => {
    mocks.store['FACT_CLIENT_FEEDBACK'].push({ period_id: sheetDate(2026, 5), designer_code: 'JYS',
      normalized_score: 75, client_code: 'SBS', idempotency_key: 'FEEDBACK|SBS|JYS|2026-05' });
    expect(() => runQ2FlatClientScore(false)).toThrow(/unexpected/i);
    expect(mocks.store['FACT_CLIENT_FEEDBACK'].filter(x => /^CTO_FLAT/.test(x.idempotency_key || ''))).toHaveLength(0);
  });

  test('refuses if a NELSON row is not the expected 50', () => {
    mocks.store['FACT_CLIENT_FEEDBACK'][0].normalized_score = 75;
    expect(() => runQ2FlatClientScore(false)).toThrow(/unexpected/i);
  });

  test('refuses if one of the 16 is not in the Q2 bonus staff list', () => {
    mocks.store['DIM_STAFF_ROSTER'] = mocks.store['DIM_STAFF_ROSTER'].filter(r => r.person_code !== 'BIT');
    expect(() => runQ2FlatClientScore(false)).toThrow(/BIT/);
  });
});

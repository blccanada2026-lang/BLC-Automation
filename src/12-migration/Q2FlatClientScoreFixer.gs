// ============================================================
// Q2FlatClientScoreFixer.gs — BLC Nexus one-off (CTO directive 2026-12-04)
// src/12-migration/Q2FlatClientScoreFixer.gs
//
// Q2 2026 client feedback was never collected (requests went to hr@ in
// July). CTO directive: flat 75% client score for every person in the Q2
// bonus run. Appends to FACT_CLIENT_FEEDBACK (append-only, via DAL):
//   - one 75 row (raw 4) per person, period_id 2026-06;
//   - one 100 row (raw 5) each for DBS and AR001 — balancing entries that
//     offset NELSON's real 2026-04 score of 50, so the count-weighted
//     average getClientScores_() computes is exactly 75 (CTO decision).
// Rows carry no client_code (no client gave them).
//
// Guards (nothing is written unless all hold):
//   - each of the 16 is in the Q2 bonus staff list as of 2026-04-01;
//   - Q2 feedback already in the table is exactly NELSON's two 50 rows
//     (plus this fixer's own rows on a re-run).
// Idempotent by idempotency_key. Verifies through the REAL
// QuarterlyBonusEngine.getClientScores_('Q2', 2026).
//
// HOW TO RUN (PROD editor): runQ2FlatClientScore() — dry run;
// runQ2FlatClientScoreLive() — writes.
// ============================================================

var Q2FCS_MODULE_   = 'Q2FlatClientScoreFixer';
var Q2FCS_PERIOD_   = '2026-06';
var Q2FCS_QUARTER_  = 'Q2 2026';
var Q2FCS_STAFF_    = ['SGO', 'BCH', 'SDA', 'SVN', 'PBG', 'JYS', 'DBG', 'DBS',
                       'RKU', 'PRS', 'ABB', 'SYR', 'VKV', 'RKG', 'AR001', 'BIT'];
var Q2FCS_BALANCE_  = { DBS: 'FEEDBACK|NELSON|DBS|2026-04', AR001: 'FEEDBACK|NELSON|AR001|2026-04' };
var Q2FCS_NOTE_     = 'CTO directive 2026-12-04 — flat 75% client score assigned, client feedback collection window expired.';

/**
 * @param {boolean} [dryRun]  Pass false to write. Default true.
 * @returns {{dryRun: boolean, toWrite: number, written: number, verified: boolean, scores: Object}}
 */
function runQ2FlatClientScore(dryRun) {
  dryRun = dryRun !== false;

  // Guard 1 — all 16 are in the Q2 bonus staff list.
  var staff = QuarterlyBonusEngine.buildStaffCache_('2026-04-01');
  var notInRun = Q2FCS_STAFF_.filter(function(c) { return !staff[c]; });
  if (notInRun.length) {
    throw new Error(Q2FCS_MODULE_ + ': not in the Q2 staff list as of 2026-04-01: ' + notInRun.join(', ') + ' — nothing written.');
  }

  // Guard 2 — existing Q2 feedback is exactly the two known NELSON rows.
  var q2Months = { '2026-04': true, '2026-05': true, '2026-06': true };
  var rows = DAL.readAll(Config.TABLES.FACT_CLIENT_FEEDBACK, { callerModule: Q2FCS_MODULE_ });
  var have = {}, unexpected = [], nelsonSeen = {};
  rows.forEach(function(r) {
    var key = String(r.idempotency_key || '');
    have[key] = true;
    if (!q2Months[ClientFeedback.normalizePeriodId(r.period_id)]) return;
    if (key.indexOf('CTO_FLAT_CLIENT') === 0) return;
    var code = String(r.designer_code || '').trim();
    if (Q2FCS_BALANCE_[code] === key && parseFloat(r.normalized_score) === 50) { nelsonSeen[code] = true; return; }
    unexpected.push(key || ('row ' + r.event_id));
  });
  Object.keys(Q2FCS_BALANCE_).forEach(function(c) { if (!nelsonSeen[c]) unexpected.push('missing ' + Q2FCS_BALANCE_[c] + ' = 50'); });
  if (unexpected.length) {
    throw new Error(Q2FCS_MODULE_ + ': unexpected Q2 client feedback state — ' + unexpected.join('; ') + ' — nothing written.');
  }

  // Build missing rows.
  var toWrite = [];
  function add(code, raw, key, extra) {
    if (have[key]) return;
    toWrite.push({
      event_id:         Identifiers.generateId(Config.ID_PREFIXES.FEEDBACK),
      period_id:        Q2FCS_PERIOD_,
      quarter:          Q2FCS_QUARTER_,
      client_code:      '',
      designer_code:    code,
      submitted_at:     new Date().toISOString(),
      raw_score:        raw,
      normalized_score: Math.round((raw - 1) / 4 * 100 * 100) / 100,
      comments:         Q2FCS_NOTE_ + (extra ? ' ' + extra : ''),
      form_response_id: '',
      idempotency_key:  key,
      status:           'RECEIVED'
    });
  }
  Q2FCS_STAFF_.forEach(function(code) {
    add(code, 4, 'CTO_FLAT_CLIENT|' + code + '|2026-Q2');
    if (Q2FCS_BALANCE_[code]) {
      add(code, 5, 'CTO_FLAT_CLIENT_BALANCE|' + code + '|2026-Q2',
          'Balancing entry (100) offsetting ' + Q2FCS_BALANCE_[code] + ' (50) so the Q2 average is exactly 75%.');
    }
  });

  var written = 0;
  if (!dryRun && toWrite.length) {
    DAL.appendRows(Config.TABLES.FACT_CLIENT_FEEDBACK, toWrite, { callerModule: Q2FCS_MODULE_ });
    written = toWrite.length;
    Logger.info('Q2_FLAT_CLIENT_SCORE_WRITTEN', { module: Q2FCS_MODULE_, rows: written });
  }

  // Verify through the real aggregation (meaningful after a live run).
  var scores = QuarterlyBonusEngine.getClientScores_('Q2', 2026);
  var verified = Q2FCS_STAFF_.every(function(c) { return scores[c] === 0.75; });

  console.log((dryRun ? 'DRY RUN — ' : '') + 'rows to write: ' + toWrite.length + ' | written: ' + written);
  Q2FCS_STAFF_.forEach(function(c) {
    console.log('  ' + c + ': client_score = ' + (scores[c] === undefined ? '(none)' : scores[c]));
  });
  console.log(verified ? 'VERIFIED — all 16 at 0.75.' : (dryRun ? 'Not yet 0.75 (dry run).' : 'NOT VERIFIED — check the scores above.'));

  return { dryRun: dryRun, toWrite: toWrite.length, written: written, verified: verified, scores: scores };
}

/** Live run — appends the rows. */
function runQ2FlatClientScoreLive() { return runQ2FlatClientScore(false); }

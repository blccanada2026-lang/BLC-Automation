// ============================================================
// Q2BonusRecalcFixer.gs — BLC Nexus T12 Migration
// src/12-migration/Q2BonusRecalcFixer.gs
//
// CTO directive 2026-12-07: Q2 2026 quarterly bonus was originally
// calculated with ALL ratings marked PENDING (bonus=0) because the
// rating system was not yet live. HR manually paid 50% of those
// original amounts. Q2 originals have been voided by Q2BonusVoidFixer
// (16 negative-amount rows, nets to ₹0).
//
// This script recalculates Q2 bonus using:
//   1. Real ratings from FACT_PERFORMANCE_RATINGS for period 2026-Q2
//   2. Default 0.75 for any person still missing a rating
//   3. All other inputs (hours, error rates, client scores) from the
//      same data sources the standard engine uses
//
// ROW SHAPE — same as the standard engine:
//   event_type = 'QUARTERLY_BONUS', status = 'CALCULATED'
//   so runAnnualBonus_ sums them correctly.
//   Idempotency key: QB_Q2_RECALC|<code>|2026-Q2 (distinct from both
//   the original QUARTERLY_BONUS|<code>|2026-Q2 and the void
//   QB_Q2_VOID|<code>|2026-Q2 keys).
//
// After recalculation the FACT_QUARTERLY_BONUS ledger for Q2 will have:
//   Original:  +₹X  (QUARTERLY_BONUS|<code>|2026-Q2)
//   Void:      -₹X  (QB_Q2_VOID|<code>|2026-Q2)
//   Recalc:    +₹Y  (QB_Q2_RECALC|<code>|2026-Q2)
//   Annual sum: X + (-X) + Y = Y ✓
//
// HR CROSS-CHECK: The dry run prints per-person: new bonus, original
// bonus, 50% already paid, and balance owed.
//
// SAFETY: refuses to write unless the Q2 void is complete (all 16
// originals net to ₹0). Idempotent — re-run writes nothing.
//
// HOW TO RUN (Apps Script editor, PROD — CTO approval required):
//   runQ2BonusRecalc()      — DRY RUN (default). No writes.
//   runQ2BonusRecalcLive()  — LIVE. Writes recalculated rows.
// ============================================================

var Q2RC_MODULE_        = 'Q2BonusRecalcFixer';
var Q2RC_QPID_          = '2026-Q2';
var Q2RC_IDEM_PREFIX_   = 'QB_Q2_RECALC|';
var Q2RC_DEFAULT_RATING_ = 0.75;
var Q2RC_BONUS_PER_HOUR_ = 25;
var Q2RC_WEIGHTS_        = { client: 0.30, error: 0.40, rating: 0.30 };

// The 16 people from the original Q2 run (same as Q2BonusVoidFixer).
var Q2RC_CODES_ = ['SGO', 'BCH', 'SDA', 'SVN', 'PBG', 'JYS', 'DBG', 'DBS',
                   'RKU', 'PRS', 'ABB', 'SYR', 'VKV', 'RKG', 'AR001', 'BIT'];

// Original Q2 amounts (before void) — for the HR cross-check column.
var Q2RC_ORIGINALS_ = {
  SGO: 1236.95, BCH: 2113.36, SDA: 2390.37, SVN: 1971.20,
  PBG: 952.56,  JYS: 1776.13, DBG: 3798.44, DBS: 531.25,
  RKU: 15.59,   PRS: 640.34,  ABB: 2145.79, SYR: 1434.38,
  VKV: 168.68,  RKG: 706.61,  AR001: 1275.00, BIT: 3614.58
};

function q2rcRound_(n) { return Math.round(n * 100) / 100; }

function q2rcComposite_(clientScore, errorScore, ratingScore) {
  var c = Q2RC_WEIGHTS_.client * (parseFloat(clientScore) || 0);
  var e = Q2RC_WEIGHTS_.error  * (parseFloat(errorScore)  || 0);
  var r = Q2RC_WEIGHTS_.rating * (parseFloat(ratingScore) || 0);
  return Math.round((c + e + r) * 10000) / 10000;
}

/**
 * Verifies Q2 void is complete — all 16 originals net to ₹0.
 * @returns {boolean}
 */
function q2rcVerifyVoidComplete_() {
  var rows = DAL.readAll(Config.TABLES.FACT_QUARTERLY_BONUS, { callerModule: Q2RC_MODULE_ }) || [];
  var net = {};
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (String(r.event_type || '').trim() !== 'QUARTERLY_BONUS') continue;
    if (String(r.quarter_period_id || '').trim() !== Q2RC_QPID_) continue;
    if (String(r.status || '').trim() !== 'CALCULATED') continue;
    // Skip any recalc rows (our own output) — only count originals + voids
    var key = String(r.idempotency_key || '').trim();
    if (key.indexOf(Q2RC_IDEM_PREFIX_) === 0) continue;
    var code = String(r.person_code || '').trim();
    net[code] = q2rcRound_((net[code] || 0) + (parseFloat(r.bonus_inr) || 0));
  }
  for (var j = 0; j < Q2RC_CODES_.length; j++) {
    if ((net[Q2RC_CODES_[j]] || 0) !== 0) return false;
  }
  return true;
}

/**
 * @param {boolean} [dryRun=true]
 * @returns {Object} summary
 */
function runQ2BonusRecalc(dryRun) {
  dryRun = (dryRun !== false);
  var actorEmail = Session.getActiveUser().getEmail();
  var actor = RBAC.resolveActor(actorEmail);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
  RBAC.enforceFinancialAccess(actor);

  // ── Guard: Q2 void must be complete ──
  if (!q2rcVerifyVoidComplete_()) {
    throw new Error('Q2BonusRecalcFixer: Q2 void is not complete — run Q2BonusVoidFixer first.');
  }
  console.log('✓ Q2 void verified — all 16 originals net to ₹0.');

  // ── Idempotency: check which recalc rows already exist ──
  var existingRows = DAL.readAll(Config.TABLES.FACT_QUARTERLY_BONUS, { callerModule: Q2RC_MODULE_ }) || [];
  var doneKeys = {};
  for (var d = 0; d < existingRows.length; d++) {
    doneKeys[String(existingRows[d].idempotency_key || '').trim()] = true;
  }

  // ── Gather data using the same functions the standard engine uses ──
  var QBE        = QuarterlyBonusEngine;
  var staffCache = QBE.buildQuarterStaffCache_('Q2', 2026);
  var hoursMap   = QBE.aggregateQuarterBonusHours_('Q2', 2026);
  var errorRates = QBE.getQcErrorRates_('Q2', 2026);
  var clientScores = QBE.getClientScores_('Q2', 2026);
  var ratings    = QBE.getInternalRatings_(Q2RC_QPID_);

  console.log('=== Q2 2026 bonus recalculation — ' + (dryRun ? 'DRY RUN' : 'LIVE') + ' ===');
  console.log('Default rating for missing: ' + Q2RC_DEFAULT_RATING_);
  console.log('');

  // ── Build recalculated bonus rows ──
  var today  = new Date();
  var now    = today.toISOString();
  var toWrite = [];
  var hrReport = [];
  var totalNewBonus = 0;
  var ratingsUsed = { real: 0, defaulted: 0 };

  for (var i = 0; i < Q2RC_CODES_.length; i++) {
    var code  = Q2RC_CODES_[i];
    var staff = staffCache[code];

    if (!staff) {
      console.log('  WARN: ' + code + ' not found in staff cache — skipping');
      continue;
    }

    if (!QBE.isEligible_(staff, today)) {
      console.log('  ' + code + ' — not eligible, skipping');
      continue;
    }

    var designHours = hoursMap[code]    || 0;
    var errorScore  = (errorRates[code]  !== undefined) ? errorRates[code]  : 1.0;
    var clientScore = (clientScores[code] !== undefined) ? clientScores[code] : 0;
    var ratingScore = ratings[code];

    var ratingSource;
    if (ratingScore === null || ratingScore === undefined) {
      ratingScore = Q2RC_DEFAULT_RATING_;
      ratingSource = 'DEFAULT';
      ratingsUsed.defaulted++;
    } else {
      ratingSource = 'REAL';
      ratingsUsed.real++;
    }

    var composite = q2rcComposite_(clientScore, errorScore, ratingScore);
    var bonusInr  = q2rcRound_(designHours * composite * Q2RC_BONUS_PER_HOUR_);

    var idemKey = Q2RC_IDEM_PREFIX_ + code + '|' + Q2RC_QPID_;
    var alreadyDone = !!doneKeys[idemKey];

    var origAmount = Q2RC_ORIGINALS_[code] || 0;
    var paidAlready = q2rcRound_(origAmount * 0.5);
    var balanceOwed = q2rcRound_(bonusInr - paidAlready);

    totalNewBonus += bonusInr;

    console.log('  ' + code + ' | hrs=' + designHours +
                ' | client=' + clientScore.toFixed(4) +
                ' | error=' + errorScore.toFixed(4) +
                ' | rating=' + ratingScore.toFixed(4) + ' (' + ratingSource + ')' +
                ' | composite=' + composite.toFixed(4) +
                ' | NEW bonus=₹' + bonusInr +
                ' | orig=₹' + origAmount +
                ' | 50% paid=₹' + paidAlready +
                ' | balance=₹' + balanceOwed +
                (alreadyDone ? ' | ALREADY WRITTEN' : ''));

    hrReport.push({
      person_code: code,
      name: staff.name || code,
      role: staff.role || '',
      design_hours: designHours,
      client_score: clientScore,
      error_score: errorScore,
      rating_score: ratingScore,
      rating_source: ratingSource,
      composite_score: composite,
      new_bonus_inr: bonusInr,
      original_bonus_inr: origAmount,
      paid_50pct: paidAlready,
      balance_owed: balanceOwed
    });

    if (!alreadyDone) {
      toWrite.push({
        bonus_id:          Identifiers.generateId(),
        event_type:        'QUARTERLY_BONUS',
        person_code:       code,
        quarter_period_id: Q2RC_QPID_,
        design_hours:      designHours,
        client_score:      clientScore,
        error_score:       errorScore,
        rating_score:      ratingScore,
        composite_score:   composite,
        bonus_inr:         bonusInr,
        status:            'CALCULATED',
        pending_reason:    'Q2 recalc (CTO 2026-12-07) — rating ' + ratingSource +
                           (ratingSource === 'DEFAULT' ? ' @' + Q2RC_DEFAULT_RATING_ : ''),
        actor_email:       actorEmail,
        timestamp:         now,
        idempotency_key:   idemKey
      });
    }
  }

  console.log('');
  console.log('Ratings: ' + ratingsUsed.real + ' real, ' + ratingsUsed.defaulted + ' defaulted to ' + Q2RC_DEFAULT_RATING_);
  console.log('Total new Q2 bonus: ₹' + q2rcRound_(totalNewBonus));
  console.log('Rows to write: ' + toWrite.length);

  var written = 0;
  if (!dryRun && toWrite.length) {
    DAL.appendRows(Config.TABLES.FACT_QUARTERLY_BONUS, toWrite, { callerModule: Q2RC_MODULE_ });
    written = toWrite.length;
    Logger.info('Q2_BONUS_RECALC_DONE', { module: Q2RC_MODULE_,
      written: written, totalInr: q2rcRound_(totalNewBonus) });
    console.log('✓ ' + written + ' recalculated rows written.');
  } else if (dryRun) {
    console.log('No changes made — run runQ2BonusRecalcLive() to apply.');
  } else {
    console.log('Nothing to write — recalculation already applied.');
  }

  // ── HR cross-check summary ──
  console.log('');
  console.log('=== HR CROSS-CHECK ===');
  console.log('Code       | Name                 | Role      | Hours  | Rating (src)  | New Bonus   | Orig Bonus  | 50% Paid   | Balance Owed');
  console.log('-----------|----------------------|-----------|--------|---------------|-------------|-------------|------------|-------------');
  var totalPaid = 0;
  var totalBalance = 0;
  for (var h = 0; h < hrReport.length; h++) {
    var r = hrReport[h];
    totalPaid += r.paid_50pct;
    totalBalance += r.balance_owed;
    console.log(
      padR_(r.person_code, 10) + ' | ' +
      padR_(r.name, 20) + ' | ' +
      padR_(r.role, 9) + ' | ' +
      padL_(r.design_hours.toFixed(2), 6) + ' | ' +
      padL_(r.rating_score.toFixed(4), 6) + ' (' + padR_(r.rating_source, 4) + ')' + ' | ' +
      '₹' + padL_(r.new_bonus_inr.toFixed(2), 10) + ' | ' +
      '₹' + padL_(r.original_bonus_inr.toFixed(2), 10) + ' | ' +
      '₹' + padL_(r.paid_50pct.toFixed(2), 9) + ' | ' +
      '₹' + padL_(r.balance_owed.toFixed(2), 10)
    );
  }
  console.log('-----------|----------------------|-----------|--------|---------------|-------------|-------------|------------|-------------');
  console.log(
    padR_('TOTAL', 10) + ' | ' +
    padR_('', 20) + ' | ' +
    padR_('', 9) + ' | ' +
    padL_('', 6) + ' | ' +
    padL_('', 13) + ' | ' +
    '₹' + padL_(q2rcRound_(totalNewBonus).toFixed(2), 10) + ' | ' +
    '₹' + padL_(q2rcRound_(Object.keys(Q2RC_ORIGINALS_).reduce(function(s,k){return s+Q2RC_ORIGINALS_[k];},0)).toFixed(2), 10) + ' | ' +
    '₹' + padL_(q2rcRound_(totalPaid).toFixed(2), 9) + ' | ' +
    '₹' + padL_(q2rcRound_(totalBalance).toFixed(2), 10)
  );

  return {
    dryRun: dryRun,
    toWrite: toWrite.length,
    written: written,
    totalNewBonusInr: q2rcRound_(totalNewBonus),
    totalPaid50Pct: q2rcRound_(totalPaid),
    totalBalanceOwed: q2rcRound_(totalBalance),
    ratingsReal: ratingsUsed.real,
    ratingsDefaulted: ratingsUsed.defaulted,
    hrReport: hrReport
  };
}

/** LIVE — writes recalculated Q2 bonus rows. Run runQ2BonusRecalc() first. CTO approval required. */
function runQ2BonusRecalcLive() {
  return runQ2BonusRecalc(false);
}

// ── Formatting helpers ──
function padR_(s, len) { s = String(s); while (s.length < len) s += ' '; return s.slice(0, len); }
function padL_(s, len) { s = String(s); while (s.length < len) s = ' ' + s; return s.slice(0, len); }

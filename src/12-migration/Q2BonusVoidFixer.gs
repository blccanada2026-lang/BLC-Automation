// ============================================================
// Q2BonusVoidFixer.gs — BLC Nexus T12 Migration
// src/12-migration/Q2BonusVoidFixer.gs
//
// CTO directive 2026-12-07: Q2 2026 quarterly bonus was paid manually
// outside Nexus. The 16 QUARTERLY_BONUS rows written for 2026-Q2 on
// 2026-12-04 (total ₹24,771.23) must not carry into the 2026 annual
// bonus. FACT tables are append-only, so each original gets one
// cancelling row with the NEGATIVE amount.
//
// ROW SHAPE — why it is not BonusPeriodCommit's *_VOIDED/SUPERSEDED:
//   runAnnualBonus_() (QuarterlyBonusEngine.gs) sums every row with
//   event_type === 'QUARTERLY_BONUS' AND status === 'CALCULATED'. A
//   QUARTERLY_BONUS_VOIDED / SUPERSEDED row is ignored there, so it
//   would NOT remove Q2 from the annual total. The cancelling row is
//   therefore QUARTERLY_BONUS / CALCULATED with bonus_inr = -original,
//   a distinct idempotency_key (QB_Q2_VOID|<code>|2026-Q2) and
//   pending_reason naming the original bonus_id.
//   runSendBonusLetters() takes the latest row per person and sends
//   only when bonus_inr > 0, so no Q2 letter can go out afterwards.
//   If runAnnualBonus_ ever moves to "latest row wins", these rows
//   must be handled explicitly there.
//
// NOT covered: BonusPeriodCommit's annual preview (bpcPreviewAnnual_)
// recomputes each quarter from source data instead of reading this
// ledger, so it ignores both the originals and these voids.
//
// SAFETY: refuses to write unless the ledger holds exactly the 16
// expected Q2 originals with the pinned total. Idempotent — re-run
// writes nothing.
//
// HOW TO RUN (Apps Script editor, PROD — CTO approval required):
//   runQ2BonusVoid()      — DRY RUN (default). Lists the 16 rows. No writes.
//   runQ2BonusVoidLive()  — LIVE. Writes 16 cancelling rows and verifies
//                           Q2 nets to ₹0 per person.
// ============================================================

var Q2BV_MODULE_    = 'Q2BonusVoidFixer';
var Q2BV_QPID_      = '2026-Q2';
var Q2BV_KEY_       = 'QB_Q2_VOID|';
var Q2BV_CODES_     = ['SGO', 'BCH', 'SDA', 'SVN', 'PBG', 'JYS', 'DBG', 'DBS',
                       'RKU', 'PRS', 'ABB', 'SYR', 'VKV', 'RKG', 'AR001', 'BIT'];
var Q2BV_TOTAL_INR_ = 24771.23;
var Q2BV_REASON_    = 'CTO directive 2026-12-07 — Q2 2026 bonus paid manually outside Nexus; voids bonus_id ';

function q2bvRound_(n) { return Math.round(n * 100) / 100; }

function q2bvIsQ2Bonus_(r) {
  return String(r.event_type || '').trim() === 'QUARTERLY_BONUS' &&
         String(r.quarter_period_id || '').trim() === Q2BV_QPID_ &&
         String(r.status || '').trim() === 'CALCULATED';
}

/** Per-person net of Q2 QUARTERLY_BONUS/CALCULATED rows — what runAnnualBonus_ adds for Q2. */
function q2bvNetByCode_(rows) {
  var net = {};
  rows.forEach(function (r) {
    if (!q2bvIsQ2Bonus_(r)) return;
    var code = String(r.person_code || '').trim();
    net[code] = q2bvRound_((net[code] || 0) + (parseFloat(r.bonus_inr) || 0));
  });
  return net;
}

/**
 * @param {boolean} [dryRun=true]
 * @returns {{ dryRun: boolean, originals: number, totalInr: number,
 *             toWrite: number, written: number, verified: boolean }}
 */
function runQ2BonusVoid(dryRun) {
  dryRun = (dryRun !== false);
  var actorEmail = Session.getActiveUser().getEmail();
  var actor = RBAC.resolveActor(actorEmail);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
  RBAC.enforceFinancialAccess(actor);

  var rows = DAL.readAll(Config.TABLES.FACT_QUARTERLY_BONUS, { callerModule: Q2BV_MODULE_ }) || [];

  var originals = rows.filter(function (r) {
    return q2bvIsQ2Bonus_(r) &&
           String(r.idempotency_key || '').trim() === 'QUARTERLY_BONUS|' + String(r.person_code || '').trim() + '|' + Q2BV_QPID_;
  });
  var doneKeys = {};
  rows.forEach(function (r) { doneKeys[String(r.idempotency_key || '').trim()] = true; });

  // ── Guard: exactly the 16 expected originals, pinned total ──
  var codes = originals.map(function (r) { return String(r.person_code || '').trim(); });
  var total = q2bvRound_(originals.reduce(function (s, r) { return s + (parseFloat(r.bonus_inr) || 0); }, 0));
  var problems = [];
  if (originals.length !== Q2BV_CODES_.length) problems.push(originals.length + ' Q2 originals, expected ' + Q2BV_CODES_.length);
  Q2BV_CODES_.forEach(function (c) { if (codes.indexOf(c) === -1) problems.push('missing ' + c); });
  codes.forEach(function (c, i) {
    if (Q2BV_CODES_.indexOf(c) === -1) problems.push('unexpected ' + c);
    if (codes.indexOf(c) !== i) problems.push('duplicate ' + c);
  });
  if (total !== Q2BV_TOTAL_INR_) problems.push('total ₹' + total + ', expected ₹' + Q2BV_TOTAL_INR_);
  if (problems.length) {
    throw new Error('Q2BonusVoidFixer: ledger does not match the expected Q2 rows — nothing written. ' + problems.join('; '));
  }

  var now = new Date().toISOString();
  var toWrite = originals.filter(function (r) {
    return !doneKeys[Q2BV_KEY_ + String(r.person_code).trim() + '|' + Q2BV_QPID_];
  }).map(function (r) {
    var code = String(r.person_code).trim();
    return {
      bonus_id:          Identifiers.generateId(),
      event_type:        'QUARTERLY_BONUS',
      person_code:       code,
      quarter_period_id: Q2BV_QPID_,
      design_hours:      -(parseFloat(r.design_hours) || 0),
      client_score:      0,
      error_score:       0,
      rating_score:      0,
      composite_score:   0,
      bonus_inr:         -(parseFloat(r.bonus_inr) || 0),
      status:            'CALCULATED',
      pending_reason:    Q2BV_REASON_ + r.bonus_id,
      actor_email:       actorEmail,
      timestamp:         now,
      idempotency_key:   Q2BV_KEY_ + code + '|' + Q2BV_QPID_
    };
  });

  console.log('=== Q2 2026 bonus void — ' + (dryRun ? 'DRY RUN' : 'LIVE') + ' ===');
  console.log('Q2 originals: ' + originals.length + ' | total ₹' + total);
  originals.forEach(function (r) {
    var key  = Q2BV_KEY_ + String(r.person_code).trim() + '|' + Q2BV_QPID_;
    console.log('  ' + String(r.person_code) + ' | bonus_id=' + r.bonus_id + ' | ₹' + r.bonus_inr +
                (doneKeys[key] ? ' | already voided' : ' | → cancel ₹' + (-(parseFloat(r.bonus_inr) || 0))));
  });
  console.log('Cancelling rows to write: ' + toWrite.length);

  var written = 0;
  if (!dryRun && toWrite.length) {
    DAL.appendRows(Config.TABLES.FACT_QUARTERLY_BONUS, toWrite, { callerModule: Q2BV_MODULE_ });
    written = toWrite.length;
  }

  var verified = false;
  if (!dryRun) {
    var after = DAL.readAll(Config.TABLES.FACT_QUARTERLY_BONUS, { callerModule: Q2BV_MODULE_ }) || [];
    var net = q2bvNetByCode_(after);
    var off = Q2BV_CODES_.filter(function (c) { return net[c] !== 0; });
    verified = off.length === 0;
    console.log(verified ? 'VERIFIED — Q2 nets to ₹0 for all 16.' : 'NOT VERIFIED — non-zero Q2 net for: ' + off.join(', '));
    Logger.info('Q2_BONUS_VOID_DONE', { module: Q2BV_MODULE_, written: written, verified: verified });
  } else {
    console.log('No changes made — run runQ2BonusVoidLive() to apply.');
  }

  return { dryRun: dryRun, originals: originals.length, totalInr: total,
           toWrite: toWrite.length, written: written, verified: verified };
}

/** LIVE — writes the 16 cancelling rows. Run runQ2BonusVoid() first. CTO approval required. */
function runQ2BonusVoidLive() {
  return runQ2BonusVoid(false);
}

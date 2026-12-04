// ============================================================
// Q3FlatScoreFixer.gs — BLC Nexus one-off (CTO directive 2026-12-04)
// src/12-migration/Q3FlatScoreFixer.gs
//
// Q3 2026 (Jul–Sep) bonus inputs. No Q3 ratings or client feedback were
// collected. CTO directive: flat 75% where missing; real data wins.
//
//   FACT_PERFORMANCE_RATINGS (period_id '2026-Q3') — for every Q3-eligible
//   person with NO Q3 rating yet, the raters getInternalRatings_() reads:
//     TEAM_LEAD / PM ratee           → one CEO rating (rater RAJ)
//     DESIGNER / QC / QC_REVIEWER    → supervisor_code (rater_role = that
//       person's roster role) + pm_code (PM; CEO when pm_code = CEO),
//       one row if both are the same person.
//     Scores 4/4/4/4 → avg_score_normalized 0.75.
//   FACT_CLIENT_FEEDBACK — for every Q3-eligible person with NO feedback
//   in 2026-07/08/09: one row, period_id 2026-09, raw 4 → normalized 75
//   (0–100 scale; the engine divides by 100 → client_score 0.75).
//
// Staff list = QuarterlyBonusEngine.buildQuarterStaffCache_('Q3', 2026)
// filtered by isEligible_ — the SAME list the bonus run uses (includes
// mid-quarter joiners such as MARV).
//
// Append-only via DAL, idempotent by idempotency_key, refuses (writes
// nothing) if any rater cannot be resolved. Dry run by default.
//
// HOW TO RUN (PROD editor), in order:
//   runQ3FlatScores()          — dry run: staff/hours + rows to write
//   runQ3FlatScoresLive()      — writes ratings + feedback, verifies
//   runQ3ReadinessCheck()      — expect every eligible person rated
//   runPreviewQ3Bonus()        — bonus table, writes nothing
//   runCommitQ3Bonus()         — writes FACT_QUARTERLY_BONUS (CTO approval)
// ============================================================

var Q3FS_MODULE_  = 'Q3FlatScoreFixer';
var Q3FS_QUARTER_ = 'Q3';
var Q3FS_YEAR_    = 2026;
var Q3FS_QPID_    = '2026-Q3';
var Q3FS_FB_PERIOD_ = '2026-09';
var Q3FS_CEO_RATER_ = 'RAJ';   // CEO person code on existing CEO rating rows
var Q3FS_CEO_EMAIL_ = 'raj.nair@bluelotuscanada.ca';
var Q3FS_NOTE_    = 'CTO directive 2026-12-04 — flat 75% client score assigned (Q3 2026), no client feedback received.';
var Q3FS_ROLES_   = { DESIGNER: true, QC: true, QC_REVIEWER: true, TEAM_LEAD: true, PM: true };

/**
 * Builds the Q3 plan from live data. Pure read.
 * @returns {{staff: Object[], ratings: Object[], feedback: Object[], skippedRatees: string[], skippedFeedback: string[]}}
 */
function q3fsPlan_() {
  var cache = QuarterlyBonusEngine.buildQuarterStaffCache_(Q3FS_QUARTER_, Q3FS_YEAR_);
  var today = new Date();
  var codes = Object.keys(cache).filter(function (c) {
    return Q3FS_ROLES_[cache[c].role] && QuarterlyBonusEngine.isEligible_(cache[c], today);
  }).sort();

  var bonusHours  = QuarterlyBonusEngine.aggregateQuarterBonusHours_(Q3FS_QUARTER_, Q3FS_YEAR_);
  var designHours = QuarterlyBonusEngine.aggregateQuarterHours_(Q3FS_QUARTER_, Q3FS_YEAR_);
  var staff = codes.map(function (c) {
    var total = bonusHours[c] || 0, des = designHours[c] || 0;
    return { code: c, name: cache[c].name, role: cache[c].role, start: cache[c].start_date,
             design_hours: des, qc_hours: Math.round((total - des) * 100) / 100, bonus_hours: total };
  });

  // ── Ratings ──
  var ratingRows = DAL.readAll(Config.TABLES.FACT_PERFORMANCE_RATINGS, { callerModule: Q3FS_MODULE_ });
  var haveKey = {}, realRated = {};
  ratingRows.forEach(function (r) {
    var key = String(r.idempotency_key || '');
    haveKey[key] = true;
    if (String(r.period_id || '').trim() !== Q3FS_QPID_) return;
    if (key.indexOf('CTO_FLAT_RATING|') !== 0) realRated[String(r.ratee_code || '').trim()] = true;
  });

  function rater(code) {
    if (code === 'CEO') return { code: Q3FS_CEO_RATER_, role: 'CEO' };
    var r = cache[code] && cache[code].role;
    if (r === 'TEAM_LEAD' || r === 'PM') return { code: code, role: r };
    return null;
  }

  var ratings = [], skippedRatees = [], unresolved = [];
  codes.forEach(function (c) {
    if (realRated[c]) { skippedRatees.push(c); return; }
    var s = cache[c], raters = [];
    if (s.role === 'TEAM_LEAD' || s.role === 'PM') {
      raters.push({ code: Q3FS_CEO_RATER_, role: 'CEO' });
    } else {
      var sup = s.supervisor_code, pm = s.pm_code;
      [sup, pm === sup ? '' : pm].forEach(function (rc) {
        if (!rc) return;
        var rr = rater(rc);
        if (rr) raters.push(rr); else unresolved.push(c + ' ← ' + rc);
      });
      if (!raters.length && !unresolved.length) unresolved.push(c + ' ← (no supervisor_code / pm_code)');
    }
    raters.forEach(function (rr) {
      var key = 'CTO_FLAT_RATING|' + rr.code + '|' + c + '|' + Q3FS_QPID_;
      if (haveKey[key]) return;
      ratings.push({
        rating_id: Identifiers.generateId(), period_id: Q3FS_QPID_,
        ratee_code: c, rater_code: rr.code, rater_role: rr.role,
        score_quality: 4, score_sop: 4, score_communication: 4, score_initiative: 4,
        avg_score_normalized: 0.75, submitted_at: new Date().toISOString(), idempotency_key: key
      });
    });
  });
  if (unresolved.length) {
    throw new Error(Q3FS_MODULE_ + ': cannot resolve a rater for: ' + unresolved.join('; ') + ' — nothing written.');
  }

  // ── Client feedback ──
  var q3Months = {}; QuarterlyBonusEngine.monthPeriodIds_(Q3FS_QUARTER_, Q3FS_YEAR_).forEach(function (m) { q3Months[m] = true; });
  var fbRows = DAL.readAll(Config.TABLES.FACT_CLIENT_FEEDBACK, { callerModule: Q3FS_MODULE_ });
  var fbKey = {}, realFb = {};
  fbRows.forEach(function (r) {
    var key = String(r.idempotency_key || '');
    fbKey[key] = true;
    if (!q3Months[ClientFeedback.normalizePeriodId(r.period_id)]) return;
    if (key.indexOf('CTO_FLAT_CLIENT|') !== 0) realFb[String(r.designer_code || '').trim().toUpperCase()] = true;
  });
  var feedback = [], skippedFeedback = [];
  codes.forEach(function (c) {
    if (realFb[c]) { skippedFeedback.push(c); return; }
    var key = 'CTO_FLAT_CLIENT|' + c + '|' + Q3FS_QPID_;
    if (fbKey[key]) return;
    feedback.push({
      event_id: Identifiers.generateId(Config.ID_PREFIXES.FEEDBACK), period_id: Q3FS_FB_PERIOD_,
      quarter: 'Q3 2026', client_code: '', designer_code: c, submitted_at: new Date().toISOString(),
      raw_score: 4, normalized_score: 75, comments: Q3FS_NOTE_, form_response_id: '',
      idempotency_key: key, status: 'RECEIVED'
    });
  });

  return { staff: staff, ratings: ratings, feedback: feedback,
           skippedRatees: skippedRatees, skippedFeedback: skippedFeedback };
}

/**
 * @param {boolean} [dryRun]  Pass false to write. Default true.
 * @returns {{dryRun, staff, ratingsToWrite, feedbackToWrite, written, verified}}
 */
function runQ3FlatScores(dryRun) {
  dryRun = dryRun !== false;
  var plan = q3fsPlan_();

  console.log((dryRun ? 'DRY RUN — ' : 'LIVE — ') + 'Q3 2026 eligible staff: ' + plan.staff.length);
  plan.staff.forEach(function (s) {
    console.log('  ' + s.code + ' ' + s.role + ' (from ' + s.start + ')  design ' + s.design_hours +
                ' + QC ' + s.qc_hours + ' = ' + s.bonus_hours + ' h');
  });
  console.log('Ratings to write: ' + plan.ratings.length + (plan.skippedRatees.length ? ' | real Q3 ratings kept: ' + plan.skippedRatees.join(', ') : ''));
  plan.ratings.forEach(function (r) { console.log('  ' + r.ratee_code + ' ← ' + r.rater_code + ' (' + r.rater_role + ') 0.75'); });
  console.log('Client feedback rows to write: ' + plan.feedback.length + (plan.skippedFeedback.length ? ' | real Q3 feedback kept: ' + plan.skippedFeedback.join(', ') : ''));
  plan.feedback.forEach(function (f) { console.log('  ' + f.designer_code + ' 2026-09 75'); });

  var written = 0;
  if (!dryRun) {
    if (plan.ratings.length)  DAL.appendRows(Config.TABLES.FACT_PERFORMANCE_RATINGS, plan.ratings,  { callerModule: Q3FS_MODULE_ });
    if (plan.feedback.length) DAL.appendRows(Config.TABLES.FACT_CLIENT_FEEDBACK,     plan.feedback, { callerModule: Q3FS_MODULE_ });
    written = plan.ratings.length + plan.feedback.length;
    Logger.info('Q3_FLAT_SCORES_WRITTEN', { module: Q3FS_MODULE_, ratings: plan.ratings.length, feedback: plan.feedback.length });
  }

  // Verify through the real engine functions.
  var ratings = QuarterlyBonusEngine.getInternalRatings_(Q3FS_QPID_);
  var client  = QuarterlyBonusEngine.getClientScores_(Q3FS_QUARTER_, Q3FS_YEAR_);
  var gaps = plan.staff.filter(function (s) {
    return ratings[s.code] === null || ratings[s.code] === undefined || client[s.code] === undefined;
  }).map(function (s) { return s.code; });
  var verified = gaps.length === 0;
  console.log(verified ? 'VERIFIED — every eligible person has a rating and a client score.'
                       : (dryRun ? 'Not yet complete (dry run): ' : 'NOT VERIFIED — missing: ') + gaps.join(', '));

  return { dryRun: dryRun, staff: plan.staff, ratingsToWrite: plan.ratings.length,
           feedbackToWrite: plan.feedback.length, written: written, verified: verified };
}

/** Live run — appends the rating and feedback rows. */
function runQ3FlatScoresLive() { return runQ3FlatScores(false); }

/** Readiness check for Q3 2026 (editor). */
function runQ3ReadinessCheck() {
  return QuarterlyReadinessEngine.runQuarterlyReadinessCheck(Q3FS_CEO_EMAIL_, Q3FS_QUARTER_, Q3FS_YEAR_);
}

/** Q3 2026 bonus preview — writes nothing. */
function runPreviewQ3Bonus() {
  var rows = QuarterlyBonusEngine.previewQuarterlyBonus(Q3FS_CEO_EMAIL_, Q3FS_QUARTER_, Q3FS_YEAR_);
  var total = 0;
  rows.filter(function (r) { return r.status !== 'SKIPPED'; }).forEach(function (r) {
    total += r.bonus_inr || 0;
    console.log(r.person_code + ' ' + r.role + ' | hrs ' + r.design_hours + ' | client ' + r.client_score +
                ' | error ' + r.error_score + ' | rating ' + r.rating_score + ' | composite ' + r.composite_score +
                ' | ₹' + r.bonus_inr + ' | ' + r.status + (r.pending_reason ? ' (' + r.pending_reason + ')' : ''));
  });
  console.log('TOTAL ₹' + Math.round(total * 100) / 100);
  return rows;
}

/** Writes Q3 2026 to FACT_QUARTERLY_BONUS. Only after CTO approves the preview. */
function runCommitQ3Bonus() {
  var result = QuarterlyBonusEngine.runQuarterlyBonus(Q3FS_CEO_EMAIL_, Q3FS_QUARTER_, Q3FS_YEAR_);
  console.log(JSON.stringify(result));
  return result;
}

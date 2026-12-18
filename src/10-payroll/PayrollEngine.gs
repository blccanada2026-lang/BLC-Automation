// ============================================================
// PayrollEngine.gs — BLC Nexus T10 Payroll
// src/10-payroll/PayrollEngine.gs
//
// LOAD ORDER: T10. Loads after all T0–T9 files.
// DEPENDENCIES: Config (T0), Identifiers (T0), DAL (T1),
//               RBAC (T2), Logger (T3), HealthMonitor (T3),
//               WorkLogExclusion (T6), WorkLogAggregation (T6)
//
// ╔══════════════════════════════════════════════════════════╗
// ║  Two separate entry points — run independently:         ║
// ║                                                         ║
// ║  runPayrollRun(actorEmail, options)                     ║
// ║    → Base pay (design + QC) in INR for all staff        ║
// ║    → Converts CAD/USD rates via DIM_FX_RATES at runtime ║
// ║    → Sends payout statement email to each staff member           ║
// ║    → Writes PAYROLL_CALCULATED rows, status=PENDING     ║
// ║                                                         ║
// ║  runBonusRun(actorEmail, options)                       ║
// ║    → Supervisor bonus only (INR 25 × supervised hrs)    ║
// ║    → TL: Σ(design_hours of direct reports)              ║
// ║    → PM: Σ(design_hours of all mapped staff, excl. PM)  ║
// ║    → Writes PAYROLL_BONUS_SUPERVISOR rows                ║
// ║                                                         ║
// ║  Payout statement approval workflow:                             ║
// ║    1. PayrollEngine writes PAYROLL_CALCULATED            ║
// ║    2. Email sent to staff                               ║
// ║    3. Staff confirms via portal → PAYROLL_CONFIRMED      ║
// ║    4. CEO approves all → PAYROLL_PROCESSED              ║
// ║                                                         ║
// ║  Permission: PAYROLL_RUN (CEO + HR) +                    ║
// ║              APPROVE_ALL_PAYROLL (CEO + HR) +            ║
// ║              enforceFinancialAccess(actor, action)       ║
// ╚══════════════════════════════════════════════════════════╝
//
// CURRENCY RULE:
//   ALL amounts written to FACT_PAYROLL_LEDGER are in INR.
//   Staff with pay_currency=CAD: rate converted at run time
//   via DIM_FX_RATES (from_currency=CAD, to_currency=INR).
//   Supervisor bonus is always INR 25/hr — no conversion.
//
// IDEMPOTENCY:
//   Key: {TYPE}|{person_code}|{periodId}
//   Types: PAYROLL_BASE, PAYROLL_BONUS
//   Safe to re-run — existing keys are skipped.
//
// CALL PATTERN:
//   PayrollEngine.runPayrollRun('raj.nair@bluelotuscanada.ca');
//   PayrollEngine.runBonusRun('raj.nair@bluelotuscanada.ca');
// ============================================================

var PayrollEngine = (function () {

  var MODULE               = 'PayrollEngine';
  var SUPERVISOR_BONUS_INR = 25;   // INR per supervised design hour

  // 2026-09-11 → ~2026-12: every individual paystub/bonus email routes to HR
  // for review-and-forward instead of straight to the person, while the new
  // product-scoped bonus calc is being trusted. Flip to false (one-line
  // change + deploy) once the numbers have been verified for three cycles.
  var PAYSTUB_ROUTE_TO_HR_ = true;

  // ============================================================
  // SECTION 1: STAFF CACHE
  //
  // Shape: { personCode → { name, email, role, pay_design, pay_qc,
  //                         pay_currency, supervisor_code, pm_code,
  //                         bonus_eligible } }
  // ============================================================

  /** 'YYYY-MM-DDTHH:mm:ss...' or Date -> 'YYYY-MM-DD'. Mirrors QuarterlyBonusEngine's toIsoDate_ — separate module, can't share it. */
  function toIsoDate_(val) {
    if (!val) return '';
    if (val instanceof Date) {
      return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    return String(val).slice(0, 10);
  }

  /**
   * Builds the staff lookup cache, resolving each person_code to the ONE
   * DIM_STAFF_ROSTER row whose effective_from/effective_to range covers
   * asOfDate (Task 2 — effective-dated supervisor_code, per
   * data-integrity.md Rule D4). Inclusive on both ends:
   * effective_from <= asOfDate <= effective_to, or effective_to blank
   * for the current/open-ended row. Defaults to today if asOfDate is
   * omitted, as a backward-compatible safety net for any caller not
   * updated to pass one explicitly — every caller in THIS file passes
   * one explicitly (see runPayrollRun/runBonusRun).
   *
   * @param {string} [asOfDate]  'YYYY-MM-DD'. Defaults to today.
   * @returns {Object}  { person_code: { name, email, role, pay_design,
   *                       pay_qc, pay_currency, supervisor_code, pm_code,
   *                       bonus_eligible } }
   */
  function buildStaffCache_(asOfDate) {
    asOfDate = asOfDate || toIsoDate_(new Date());

    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') {
        Logger.warn('PAYROLL_NO_STAFF_TABLE', { module: MODULE,
          message: 'DIM_STAFF_ROSTER not found — run runSetup() first' });
        return {};
      }
      throw e;
    }

    var cache = {};
    for (var i = 0; i < rows.length; i++) {
      var row    = rows[i];
      var active = String(row.active || '').toUpperCase();
      if (active !== 'TRUE' && active !== 'YES' && active !== '1') continue;

      var code = String(row.person_code || '').trim();
      if (!code) continue;

      var effFrom = toIsoDate_(row.effective_from);
      var effTo   = toIsoDate_(row.effective_to);

      // Integrity check, unconditional — fires regardless of whether this
      // row would otherwise match asOfDate. An inverted window is data
      // corruption, not something to silently skip past. Added 2026-07-27
      // after a broken changeSupervisor() idempotency check produced
      // exactly this shape in DEV.
      if (effFrom && effTo && effTo < effFrom) {
        throw new Error('PayrollEngine.buildStaffCache_: person_code "' + code + '" has a DIM_STAFF_ROSTER row ' +
                         'with an inverted validity window (effective_from="' + effFrom + '" is AFTER ' +
                         'effective_to="' + effTo + '") — this is data corruption, not a query issue. ' +
                         'Clean up the row before re-running.');
      }

      if (effFrom && effFrom > asOfDate) continue; // not yet effective as of asOfDate
      if (effTo   && effTo   < asOfDate) continue; // already closed out as of asOfDate

      if (cache[code]) {
        throw new Error('PayrollEngine.buildStaffCache_: more than one DIM_STAFF_ROSTER row resolves as ' +
                         'valid for person_code "' + code + '" as of ' + asOfDate + ' — refusing to silently ' +
                         'pick one (would silently corrupt payroll/bonus attribution). Conflicting rows: ' +
                         'supervisor_code="' + cache[code].supervisor_code + '" vs "' + String(row.supervisor_code || '').trim() +
                         '". Clean up DIM_STAFF_ROSTER for this person_code before re-running.');
      }

      cache[code] = {
        name:            String(row.name            || code),
        email:           String(row.email           || '').trim().toLowerCase(),
        role:            String(row.role            || '').toUpperCase().trim(),
        pay_design:      parseFloat(row.pay_design) || 0,
        pay_qc:          parseFloat(row.pay_qc)     || 0,
        pay_currency:    String(row.pay_currency    || 'INR').toUpperCase().trim(),
        supervisor_code: String(row.supervisor_code || '').trim(),
        pm_code:         String(row.pm_code         || '').trim(),
        bonus_eligible:  String(row.bonus_eligible  || '').toUpperCase() === 'TRUE'
      };
    }
    return cache;
  }

  // ============================================================
  // SECTION 3b: JOB → CLIENT+PRODUCT RESOLUTION
  //
  // Resolves job_number to { client_code, product_code } for
  // product-scoped supervisor bonus attribution (2026-09-10 design spec)
  // — FACT_WORK_LOGS rows carry job_number only, not client_code or
  // product_code directly.
  // ============================================================

  /**
   * @returns {Object}  { job_number: { client_code, product_code } }
   */
  function buildJobToClientProductMap_() {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.VW_JOB_CURRENT_STATE, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return {};
      throw e;
    }

    var map = {};
    for (var i = 0; i < rows.length; i++) {
      var jobNumber = String(rows[i].job_number || '').trim();
      if (!jobNumber) continue;
      map[jobNumber] = {
        client_code:  String(rows[i].client_code  || '').trim(),
        product_code: String(rows[i].product_code || '').trim().toUpperCase()
      };
    }
    return map;
  }

  // ============================================================
  // SECTION 2: FX RATE CACHE
  //
  // Reads DIM_FX_RATES and builds a lookup: { 'CAD': 62.5, 'USD': 83.0 }
  // Only X→INR rates are loaded (to_currency must be 'INR').
  // INR itself is always 1.0.
  // ============================================================

  function buildFxRateCache_() {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.DIM_FX_RATES, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') {
        Logger.warn('PAYROLL_NO_FX_TABLE', { module: MODULE,
          message: 'DIM_FX_RATES not found — only INR staff will be processed' });
        return { INR: 1.0 };
      }
      throw e;
    }

    var cache  = { INR: 1.0 };
    var today  = new Date().toISOString().slice(0, 10);

    for (var i = 0; i < rows.length; i++) {
      var row  = rows[i];
      var from = String(row.from_currency || '').toUpperCase().trim();
      var to   = String(row.to_currency   || '').toUpperCase().trim();
      if (to !== 'INR' || !from) continue;

      var effFrom = String(row.effective_from || '').slice(0, 10);
      var effTo   = String(row.effective_to   || '').slice(0, 10);
      if (effFrom && effFrom > today) continue;
      if (effTo   && effTo   < today) continue;

      var rate = parseFloat(row.rate) || 0;
      if (rate > 0) cache[from] = rate;   // last row wins per currency
    }

    return cache;
  }

  // ============================================================
  // SECTION 3: CURRENCY CONVERSION
  // ============================================================

  /**
   * Converts an amount in the given currency to INR.
   * Throws if no FX rate is configured for the currency.
   *
   * @param {number} amount
   * @param {string} currency  e.g. 'CAD', 'USD', 'INR'
   * @param {Object} fxCache   From buildFxRateCache_()
   * @returns {number}  Amount in INR, rounded to 2dp
   */
  function toInr_(amount, currency, fxCache) {
    var cur = (currency || 'INR').toUpperCase().trim();
    if (cur === 'INR') return Math.round(amount * 100) / 100;
    var rate = fxCache[cur];
    if (!rate) {
      throw new Error(
        'No FX rate configured for ' + cur + '→INR. ' +
        'Add a row to DIM_FX_RATES with from_currency=' + cur + ', to_currency=INR.'
      );
    }
    return Math.round(amount * rate * 100) / 100;
  }

  // ============================================================
  // SECTION 4: HOURS AGGREGATION
  //
  // Reads FACT_WORK_LOGS for the period.
  // actor_role='QC' → qc_hours, all others → design_hours
  //
  // Returns: { 'DS1': { design_hours: 12.5, qc_hours: 0 }, ... }
  // ============================================================

  function aggregateHours_(periodId) {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.FACT_WORK_LOGS, {
        callerModule: MODULE,
        periodId:     periodId
      });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return {};
      throw e;
    }

    // Shared NET-hours aggregation — see WorkLogAggregation.gs. Excludes
    // migrated historical rows (event_type-based, not the dead
    // row.migration_batch field — see WorkLogExclusion.gs) and correctly
    // nets void/amendment corrections instead of double-counting them
    // (ADR-WL-004 follow-up fix).
    return aggregateNetWorkLogHours(rows);
  }

  // ============================================================
  // SECTION 4c: HOURS AGGREGATION — BY ACCOUNT+PRODUCT (cutover,
  // 2026-09-11)
  //
  // Product/account-scoped counterpart to aggregateHours_(), needed by
  // buildSupervisorBonusMapByAccount_(). Reads the same FACT_WORK_LOGS
  // partition a second time rather than sharing aggregateHours_()'s
  // read, so that function (already covered by its own long-standing
  // test suite) stays untouched by this cutover.
  //
  // Returns: { personCode: { clientCode: { productCode: { design_hours, qc_hours } } } }
  // ============================================================

  function aggregateHoursByAccount_(periodId) {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.FACT_WORK_LOGS, {
        callerModule: MODULE,
        periodId:     periodId
      });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return {};
      throw e;
    }

    var jobToClientProductMap = buildJobToClientProductMap_();
    return aggregateNetWorkLogHoursByAccount(rows, jobToClientProductMap);
  }

  // ============================================================
  // SECTION 4a: PER-PERSON PAY CALCULATION (pure)
  //
  // Extracted from runPayrollRun()'s per-person loop (Payout Statement
  // feature, 2026-08) so the same math is reused by both the real commit
  // run and the no-write preview path (previewPayoutStatement, Task 3).
  // Deliberately excludes everything row-assembly-related (event_id,
  // actor_code, idempotency_key, status, payload_json) — those stay in
  // runPayrollRun's own loop, which wraps this function's result into the
  // full FACT_PAYROLL_LEDGER row exactly as it always has. See
  // docs/superpowers/specs/2026-08-26-payout-statement-design.md §4.1 for
  // why the signature is scoped this way — an earlier draft that included
  // actor/idempotencyKey here would have silently broken the idempotency
  // check in hasEvent_() if that field were ever dropped by mistake.
  // ============================================================

  function computePersonPay_(staff, personCode, hours, fxCache) {
    // Rounding must match exactly: design_pay and qc_pay are each rounded
    // independently inside toInr_(), then total_pay is rounded again after
    // summing the two already-rounded values — do not collapse this into a
    // single rounding pass, it changes totals by a cent in edge cases.
    var designPayInr = toInr_(hours.design_hours * staff.pay_design, staff.pay_currency, fxCache);
    var qcPayInr     = toInr_(hours.qc_hours     * staff.pay_qc,     staff.pay_currency, fxCache);
    var totalInr     = Math.round((designPayInr + qcPayInr) * 100) / 100;

    return {
      person_code:  personCode,
      name:         staff.name,
      design_hours: hours.design_hours,
      qc_hours:     hours.qc_hours,
      design_pay:   designPayInr,
      qc_pay:       qcPayInr,
      total_pay:    totalInr,
      currency:     'INR'
    };
  }

  // ============================================================
  // SECTION 5: SUPERVISOR BONUS CALCULATION (TEAM_LEAD only)
  //
  // Returns: { personCode → bonusAmountINR }
  //
  // TEAM_LEAD: bonus = INR 25 × Σ(design_hours of designers
  //            where staffCache[designer].supervisor_code = TL.code)
  //
  // PM bonus moved to buildPmBonusMap_() (Phase B1, payroll automation,
  // 2026-07) — architecturally distinct: a flat, roster-wide sum with
  // no supervisor_code/pm_code lookup at all, not a variant of this
  // direct-report logic. See PAYROLL_AUTOMATION_ARCHITECTURE.md §2.3
  // for why: the old PM branch here was already non-recursive, but its
  // correctness depended on every non-PM staff row having pm_code
  // correctly populated — a data-integrity dependency the new flat
  // rule deliberately has none of.
  // ============================================================

  function buildSupervisorBonusMap_(staffCache, hoursMap) {
    var bonusMap = {};

    var staffCodes = Object.keys(staffCache);

    for (var i = 0; i < staffCodes.length; i++) {
      var supervisorCode = staffCodes[i];
      var supervisor     = staffCache[supervisorCode];
      var role           = supervisor.role;

      if (role !== 'TEAM_LEAD') continue;

      var supervisedDesignHours = 0;

      // Sum design hours of all designers whose supervisor_code = this TL
      for (var j = 0; j < staffCodes.length; j++) {
        var designerCode = staffCodes[j];
        var designer     = staffCache[designerCode];
        if (designer.supervisor_code !== supervisorCode) continue;
        var designerHours = hoursMap[designerCode];
        if (designerHours) supervisedDesignHours += designerHours.design_hours;
      }

      if (supervisedDesignHours > 0) {
        bonusMap[supervisorCode] = Math.round(supervisedDesignHours * SUPERVISOR_BONUS_INR * 100) / 100;
      }
    }

    return bonusMap;
  }

  // ============================================================
  // SECTION 5a: ACCOUNT-SCOPED SUPERVISOR BONUS (2026-09-08 design spec)
  //
  // Rewrite of buildSupervisorBonusMap_ that attributes each designer's
  // hours to whoever REF_ACCOUNT_SUPERVISION says supervises them on
  // THAT SPECIFIC client account, instead of summing a designer's entire
  // period total and crediting one flat supervisor_code. Built and
  // tested standalone — NOT wired into runBonusRun/previewPayoutStatement
  // until a separate, later cutover task confirms REF_ACCOUNT_SUPERVISION
  // has been backfilled with every active designer's real current
  // account/supervisor pairing (spec §7 — the table starts empty, and
  // this function blocks any pair with no assignment row).
  //
  // Design and QC hours count equally here (user rule, 2026-09-13,
  // matching the same change made to buildPmBonusMap_ the same day):
  // clients are billed identically for both, so a TL's bonus pool is
  // each of their designers' design_hours + qc_hours, not design_hours
  // alone. In practice this rarely changes anything — per the user, a
  // regular designer essentially never logs QC hours; only someone with
  // an actual QC_REVIEWER role does (e.g. Rajkumar today), and QC
  // reviewers aren't usually a TL's own team member being counted here.
  // Kept anyway for the same billing-parity reason as the PM path.
  // ============================================================

  /**
   * A REF_ACCOUNT_SUPERVISION row with an exact product_code match wins over
   * a wildcard (blank product_code) row for that product; the wildcard
   * still covers other products for the same client/designer (2026-09-10
   * design spec §5).
   *
   * @param {Object} staffCache          From buildStaffCache_(asOfDate).
   * @param {Object} hoursMapByAccount   From aggregateNetWorkLogHoursByAccount().
   *                                     { designerCode: { clientCode: { productCode: { design_hours, qc_hours } } } }
   * @param {string} asOfDate            'YYYY-MM-DD' — resolves REF_ACCOUNT_SUPERVISION
   *                                     as of this date, same convention as buildStaffCache_.
   * @returns {{ bonusMap: Object, blockedPairs: Array<{client_code, product_code, designer_code, hours}>,
   *             skippedNonTeamLead: Array<{client_code, product_code, designer_code, supervisor_code, role, hours}> }}
   */
  function buildSupervisorBonusMapByAccount_(staffCache, hoursMapByAccount, asOfDate) {
    var supervisionRows;
    try {
      supervisionRows = DAL.readAll(Config.TABLES.REF_ACCOUNT_SUPERVISION, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') supervisionRows = [];
      else throw e;
    }

    var bonusMap     = {};
    var blockedPairs = [];
    var skippedNonTeamLead = [];
    var designerCodes = Object.keys(hoursMapByAccount);

    for (var i = 0; i < designerCodes.length; i++) {
      var designerCode  = designerCodes[i];
      var clientCodes   = Object.keys(hoursMapByAccount[designerCode]);

      for (var j = 0; j < clientCodes.length; j++) {
        var clientCode   = clientCodes[j];
        var productCodes = Object.keys(hoursMapByAccount[designerCode][clientCode]);

        for (var p = 0; p < productCodes.length; p++) {
          var productCode = productCodes[p];
          var pairBucket  = hoursMapByAccount[designerCode][clientCode][productCode];
          var pairHours   = pairBucket.design_hours + pairBucket.qc_hours;
          if (!pairHours) continue;

          var candidateRows = [];
          for (var k = 0; k < supervisionRows.length; k++) {
            var row = supervisionRows[k];
            if (String(row.client_code).trim() !== clientCode) continue;
            if (String(row.designer_code).trim() !== designerCode) continue;
            var rowProduct = String(row.product_code || '').trim().toUpperCase();
            if (rowProduct !== '' && rowProduct !== productCode) continue;
            var effFrom = toIsoDate_(row.effective_from);
            var effTo   = toIsoDate_(row.effective_to);
            if (effFrom && effFrom > asOfDate) continue;
            if (effTo   && effTo   < asOfDate) continue;
            candidateRows.push(row);
          }

          // Most-specific-wins: an exact-product row beats a wildcard row
          // for this bucket. Only fall back to wildcards when no exact
          // match exists. (2026-09-10 design spec §5, step 2.)
          var exactRows = candidateRows.filter(function (r) { return String(r.product_code || '').trim().toUpperCase() === productCode; });
          // Note: if an exact-product row exists, duplicate WILDCARD rows for this pair are
          // silently discarded here (not an ambiguity error) — only duplicate rows within the
          // winning tier trigger the throw below. Intentional.
          var matchingRows = exactRows.length > 0
            ? exactRows
            : candidateRows.filter(function (r) { return String(r.product_code || '').trim().toUpperCase() === ''; });

          if (matchingRows.length > 1) {
            throw new Error('PayrollEngine.buildSupervisorBonusMapByAccount_: ' + matchingRows.length +
                             ' REF_ACCOUNT_SUPERVISION rows resolve as valid for ' + clientCode + '/' + productCode + '/' + designerCode +
                             ' as of ' + asOfDate + ' — refusing to silently pick one (would silently corrupt bonus ' +
                             'attribution). This means assignAccountSupervisor\'s own guards were bypassed somehow ' +
                             '(e.g. a manual sheet edit) — clean up the duplicate rows before retrying.');
          }

          var matchingRow = matchingRows[0];

          if (!matchingRow) {
            Logger.warn('SUPERVISOR_BONUS_UNASSIGNED_PAIR', {
              module: MODULE, client_code: clientCode, product_code: productCode, designer_code: designerCode, hours: pairHours
            });
            blockedPairs.push({ client_code: clientCode, product_code: productCode, designer_code: designerCode, hours: pairHours });
            continue;
          }

          var supervisorCode = String(matchingRow.supervisor_code).trim();
          var supervisor      = staffCache[supervisorCode];

          // Case 1: supervisor_code not found in staffCache (typo, inactive, etc.) — log and block
          if (!supervisor) {
            Logger.warn('SUPERVISOR_BONUS_UNRESOLVED_SUPERVISOR', {
              module: MODULE, supervisor_code: supervisorCode, client_code: clientCode,
              product_code: productCode, designer_code: designerCode, hours: pairHours
            });
            blockedPairs.push({ client_code: clientCode, product_code: productCode, designer_code: designerCode, hours: pairHours });
            continue;
          }

          // Case 2: supervisor found but wrong role (e.g., PM) — not gating (spec §4.5's PM-fallback
          // skip stays in force: this pair still pays no TEAM_LEAD-tier bonus), but visible for
          // reconciliation instead of silent, closing the asymmetry with cases 1 and above.
          if (supervisor.role !== 'TEAM_LEAD') {
            Logger.warn('SUPERVISOR_BONUS_NON_TEAM_LEAD_SKIP', {
              module: MODULE, supervisor_code: supervisorCode, role: supervisor.role, client_code: clientCode,
              product_code: productCode, designer_code: designerCode, hours: pairHours
            });
            skippedNonTeamLead.push({
              client_code: clientCode, product_code: productCode, designer_code: designerCode,
              supervisor_code: supervisorCode, role: supervisor.role, hours: pairHours
            });
            continue;
          }

          bonusMap[supervisorCode] = Math.round(((bonusMap[supervisorCode] || 0) + pairHours * SUPERVISOR_BONUS_INR) * 100) / 100;
        }
      }
    }

    // Final defensive filter: ensure no bonusMap entry has a non-positive value.
    // Under current system invariants (per-pair guard skips falsy pairHours, only positive
    // accumulation), this should never occur. But if hoursMapByAccount is ever built by a
    // future code path with different guarantees (e.g., smaller minimum units, or rounding
    // edge cases), this filter ensures no zero/negative entry ever reaches production.
    // Matches the old buildSupervisorBonusMap_'s own final gate (if (supervisedDesignHours > 0)),
    // now applied defensively to the account-scoped variant.
    var finalBonusMap = {};
    var bonusKeys = Object.keys(bonusMap);
    for (var m = 0; m < bonusKeys.length; m++) {
      var code = bonusKeys[m];
      if (bonusMap[code] > 0) {
        finalBonusMap[code] = bonusMap[code];
      }
    }

    return { bonusMap: finalBonusMap, blockedPairs: blockedPairs, skippedNonTeamLead: skippedNonTeamLead };
  }

  // ============================================================
  // SECTION 5c: PRE-CUTOVER ACCEPTED-EXCEPTIONS GATE
  //
  // Some blocked pairs are permanent by design under product-scoped
  // supervision — e.g. a designer's I-Joist hours on an account whose
  // I-Joist work is intentionally outside TEAM_LEAD-tier supervision
  // (already covered by a different bonus mechanism, e.g. Sarty's flat
  // company-wide PM bonus). The pre-cutover gate must not require these
  // to disappear — it requires every remaining blocked pair to be on
  // this explicit, reviewed list. (2026-09-10 design spec §6.)
  //
  // A hardcoded code constant, not a table, deliberately — user's
  // explicit choice given how few of these exist today. Update this
  // list (and get it reviewed like any other code change) whenever a
  // new intentional exception is identified.
  // ============================================================

  var ACCEPTED_UNSUPERVISED_PAIRS_ = [
    // Deb Sen's Truss-only scope on Alberta Truss/Nelson leaves I-Joist
    // there intentionally unsupervised at the TEAM_LEAD tier — Sarty's
    // flat, company-wide PM bonus already covers it (buildPmBonusMap_).
    { client_code: 'ALBERTA TRUSS', product_code: 'FLOOR_JOIST', designer_code: 'PRS' },
    { client_code: 'NELSON',        product_code: 'FLOOR_JOIST', designer_code: 'AR001' },

    // Sarty Gosh (SGO) is himself the PM — his own design hours have no
    // TEAM_LEAD above him to credit, and per explicit user decision
    // (2026-09-10, August 2026 backfill), his own hours must NOT flow
    // into his own PM bonus either (buildPmBonusMap_ already excludes
    // role === 'PM' from its sum, so this is a no-op there, but no
    // REF_ACCOUNT_SUPERVISION row is written for these pairs — they
    // stay genuinely, visibly unsupervised at the TEAM_LEAD tier by
    // design, not silently dropped).
    { client_code: 'ALBERTA TRUSS', product_code: 'FLOOR_JOIST',  designer_code: 'SGO' },
    { client_code: 'MATIX-SK',      product_code: 'FLOOR_JOIST',  designer_code: 'SGO' },
    { client_code: 'MATIX-SK',      product_code: 'FLOOR_TRUSS',  designer_code: 'SGO' },
    { client_code: 'MATIX-SK',      product_code: 'ROOF_TRUSS',   designer_code: 'SGO' },
    { client_code: 'SBS',           product_code: 'FLOOR_JOIST',  designer_code: 'SGO' },
    { client_code: 'SBS',           product_code: 'ROOF_TRUSS',   designer_code: 'SGO' },
    { client_code: 'NELSON',        product_code: 'FLOOR_JOIST',  designer_code: 'SGO' }
  ];

  /**
   * Filters blockedPairs (from buildSupervisorBonusMapByAccount_) down
   * to only the ones NOT on the accepted-exceptions list above. The
   * pre-cutover gate is: this returns an empty array.
   *
   * @param {Array<{client_code, product_code, designer_code, hours}>} blockedPairs
   * @returns {Array} the subset not covered by an accepted exception
   */
  function filterUnexpectedBlockedPairs_(blockedPairs) {
    return (blockedPairs || []).filter(function (pair) {
      return !ACCEPTED_UNSUPERVISED_PAIRS_.some(function (accepted) {
        return accepted.client_code === pair.client_code &&
               accepted.product_code === pair.product_code &&
               accepted.designer_code === pair.designer_code;
      });
    });
  }

  // ============================================================
  // SECTION 5b: PM BONUS CALCULATION (flat, roster-wide)
  //
  // Returns: { personCode → bonusAmountINR }
  //
  // PM: bonus = INR 25 × Σ(design_hours + qc_hours of every staff member
  //     in staffCache whose role !== 'PM') — company-wide, flat, no
  //     supervisor_code/pm_code lookup. Deliberately NOT a superset
  //     of buildSupervisorBonusMap_'s TL logic and NOT recursive —
  //     see PAYROLL_AUTOMATION_ARCHITECTURE.md §2.3.
  //
  // Design and QC hours count equally here (user rule, 2026-09-13,
  // Sarty Aug-2026 bonus audit): ClientTimesheetEngine bills clients for
  // both at the same rate with no role split, so the PM bonus pool
  // mirrors that — everyone's total billable hours, not just the
  // subset that happened to be logged under a non-QC role. Prior to
  // this, the pool was design_hours only, which undercounted anyone who
  // logged QC hours (e.g. a TEAM_LEAD or QC_REVIEWER) even though those
  // hours were billed identically to design hours. The TL bonus path
  // (buildSupervisorBonusMapByAccount_, see its own header comment) got
  // the same design+QC-parity treatment the same day, user-confirmed.
  //
  // Consequence of "flat, company-wide" worth restating here (not a
  // bug): if more than one PM is active simultaneously, EVERY PM is
  // credited the identical total — this function has no attribution
  // mechanism between multiple PMs. Not a concern today (one PM), but
  // a real, documented implication of the rule as specified.
  // ============================================================

  function buildPmBonusMap_(staffCache, hoursMap) {
    var bonusMap = {};

    var staffCodes        = Object.keys(staffCache);
    var nonPmBillableHours = 0;

    for (var j = 0; j < staffCodes.length; j++) {
      var code   = staffCodes[j];
      var member = staffCache[code];
      if (member.role === 'PM') continue; // excludes every PM's own hours (design + QC), not just "this" PM's
      var memberHours = hoursMap[code];
      if (memberHours) nonPmBillableHours += memberHours.design_hours + memberHours.qc_hours;
    }

    if (nonPmBillableHours <= 0) return bonusMap;

    var bonusAmount = Math.round(nonPmBillableHours * SUPERVISOR_BONUS_INR * 100) / 100;

    for (var i = 0; i < staffCodes.length; i++) {
      var supervisorCode = staffCodes[i];
      if (staffCache[supervisorCode].role !== 'PM') continue;
      bonusMap[supervisorCode] = bonusAmount;
    }

    return bonusMap;
  }

  // ============================================================
  // SECTION 6: IDEMPOTENCY
  // ============================================================

  function buildIdempotencyKey_(type, personCode, periodId) {
    return type + '|' + personCode + '|' + periodId;
  }

  function hasEvent_(idempotencyKey, periodId) {
    try {
      var existing = DAL.readWhere(
        Config.TABLES.FACT_PAYROLL_LEDGER,
        { idempotency_key: idempotencyKey },
        { periodId: periodId }
      );
      return existing.length > 0;
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return false;
      throw e;
    }
  }

  // ============================================================
  // SECTION 7: PAYOUT STATEMENT EMAIL
  //
  // Sends a payout statement summary to the staff member via MailApp.
  // Non-fatal — if email fails, payroll row is still written.
  // ============================================================

  // Shared HR recipient lookup — used by sendPayoutStatementSummary_ (the
  // aggregate, always HR-bound) and, while PAYSTUB_ROUTE_TO_HR_ is true, by
  // every individual paystub/bonus email below.
  function resolveHrReviewRecipient_() {
    return PropertiesService.getScriptProperties().getProperty('PAYOUT_STATEMENT_REVIEW_RECIPIENT')
      || 'HR@bluelotuscanada.ca';
  }

  /**
   * Returns CEO email for CC when HR triggers payroll. P2 (2026-12).
   * @returns {string}
   */
  function resolveCeoRecipient_() {
    return PropertiesService.getScriptProperties().getProperty('CEO_BRIEFING_RECIPIENT')
      || 'raj.nair@bluelotuscanada.ca';
  }

  function sendPaystubEmail_(staff, personCode, periodId, row) {
    // Under HR routing the recipient no longer depends on staff.email — a
    // missing address must not suppress the email HR still needs to see.
    if (!PAYSTUB_ROUTE_TO_HR_ && !staff.email) {
      Logger.warn('PAYROLL_NO_EMAIL', {
        module:      MODULE,
        message:     'No email for staff member — payout statement not sent',
        person_code: personCode
      });
      return;
    }

    try {
      var recipient = PAYSTUB_ROUTE_TO_HR_ ? resolveHrReviewRecipient_() : staff.email;
      var subject   = 'BLC Payout Statement — ' + staff.name + ' — ' + periodId + ' (Action Required)';
      var bodyLines = [
        'Hi ' + staff.name + ',',
        '',
        'Your payroll has been calculated for period: ' + periodId,
        '',
        'PAYOUT STATEMENT SUMMARY',
        '───────────────────────────────',
        'Period:          ' + periodId,
        'Design Hours:    ' + (row.design_hours || 0) + ' hrs',
        'QC Hours:        ' + (row.qc_hours     || 0) + ' hrs',
        'Design Pay:      INR ' + (row.design_pay || 0).toFixed(2),
        'QC Pay:          INR ' + (row.qc_pay    || 0).toFixed(2),
        'Total Pay:       INR ' + (row.total_pay || 0).toFixed(2),
        '───────────────────────────────',
        ''
      ];
      if (PAYSTUB_ROUTE_TO_HR_) {
        bodyLines.push(
          '(HR review copy — forward to ' + staff.name + ' <' + (staff.email || 'no email on file') + '> after checking.)',
          ''
        );
      }
      bodyLines.push(
        'ACTION REQUIRED:',
        'Please review and confirm your payout statement by logging in to the BLC Portal.',
        'Payroll will not be processed until you confirm.',
        '',
        'If you have any questions, contact your PM or CEO.',
        '',
        '— BLC Payroll System'
      );

      MailApp.sendEmail({
        to:      recipient,
        subject: subject,
        body:    bodyLines.join('\n')
      });

      Logger.info('PAYROLL_EMAIL_SENT', {
        module:       MODULE,
        message:      'Payout statement email sent',
        person_code:  personCode,
        email:        recipient,
        period_id:    periodId,
        routed_to_hr: PAYSTUB_ROUTE_TO_HR_
      });
    } catch (emailErr) {
      Logger.warn('PAYROLL_EMAIL_FAILED', {
        module:      MODULE,
        message:     'Payout statement email failed — payroll row still written',
        person_code: personCode,
        error:       emailErr.message
      });
    }
  }

  // ============================================================
  // SECTION 8: BONUS EMAIL
  // ============================================================

  function sendBonusEmail_(staff, personCode, periodId, bonusAmount) {
    if (!PAYSTUB_ROUTE_TO_HR_ && !staff.email) return;

    try {
      var recipient = PAYSTUB_ROUTE_TO_HR_ ? resolveHrReviewRecipient_() : staff.email;
      var subject   = 'BLC Supervisor Bonus — ' + staff.name + ' — ' + periodId + ' (Action Required)';
      var bodyLines = [
        'Hi ' + staff.name + ',',
        '',
        'Your supervisor bonus has been calculated for period: ' + periodId,
        '',
        'BONUS SUMMARY',
        '───────────────────────────────',
        'Period:           ' + periodId,
        'Supervisor Bonus: INR ' + bonusAmount.toFixed(2),
        '───────────────────────────────',
        ''
      ];
      if (PAYSTUB_ROUTE_TO_HR_) {
        bodyLines.push(
          '(HR review copy — forward to ' + staff.name + ' <' + (staff.email || 'no email on file') + '> after checking.)',
          ''
        );
      }
      bodyLines.push(
        'ACTION REQUIRED:',
        'Please confirm your payout statement in the BLC Portal.',
        '',
        '— BLC Payroll System'
      );

      MailApp.sendEmail({ to: recipient, subject: subject, body: bodyLines.join('\n') });
    } catch (e) {
      Logger.warn('PAYROLL_BONUS_EMAIL_FAILED', {
        module: MODULE, person_code: personCode, error: e.message
      });
    }
  }

  // ============================================================
  // SECTION 7b: BONUS ADJUSTMENT EMAIL
  //
  // Correction email for a PAYROLL_BONUS_ADJUSTED row (2026-09-14 —
  // see docs/superpowers/specs/2026-09-14-payroll-bonus-adjustment-design.md).
  // Distinct from sendBonusEmail_ above: this shows OLD -> NEW and a
  // reason, not a fresh bonus notice — sending sendBonusEmail_ with the
  // new total would read as a duplicate, not a correction, to whoever
  // opens it. Same PAYSTUB_ROUTE_TO_HR_/resolveHrReviewRecipient_
  // HR-routing convention as every other payout email in this file.
  // ============================================================

  function sendBonusAdjustmentEmail_(staff, personCode, periodId, oldAmount, newAmount, correctionNote) {
    if (!PAYSTUB_ROUTE_TO_HR_ && !staff.email) return;

    try {
      var recipient = PAYSTUB_ROUTE_TO_HR_ ? resolveHrReviewRecipient_() : staff.email;
      var subject   = 'BLC Supervisor Bonus CORRECTION — ' + staff.name + ' — ' + periodId;
      var bodyLines = [
        'Hi ' + staff.name + ',',
        '',
        'Your supervisor bonus for period ' + periodId + ' has been corrected.',
        '',
        'BONUS CORRECTION',
        '───────────────────────────────',
        'Period:            ' + periodId,
        'Previous amount:   INR ' + oldAmount.toFixed(2),
        'Corrected amount:  INR ' + newAmount.toFixed(2),
        '───────────────────────────────',
        '',
        correctionNote,
        ''
      ];
      if (PAYSTUB_ROUTE_TO_HR_) {
        bodyLines.push(
          '(HR review copy — forward to ' + staff.name + ' <' + (staff.email || 'no email on file') + '> after checking.)',
          ''
        );
      }
      bodyLines.push(
        'ACTION REQUIRED:',
        'Please confirm your corrected payout statement in the BLC Portal.',
        '',
        '— BLC Payroll System'
      );

      MailApp.sendEmail({ to: recipient, subject: subject, body: bodyLines.join('\n') });
    } catch (e) {
      Logger.warn('PAYROLL_BONUS_ADJUSTMENT_EMAIL_FAILED', {
        module: MODULE, person_code: personCode, error: e.message
      });
    }
  }

  // ============================================================
  // SECTION 8b: PAYOUT STATEMENT SUMMARY EMAIL
  //
  // Sends one combined review email to PAYOUT_STATEMENT_REVIEW_RECIPIENT
  // covering whichever of base pay / supervisor bonus / quarterly bonus
  // preview are present. Called by previewPayoutStatement (Task 3, no
  // write) and, additively, by runPayrollRun/runBonusRun (Task 4, on
  // real commit) — each caller passes only the section(s) it has data
  // for. Non-fatal on MailApp failure, same convention as
  // sendPaystubEmail_/sendBonusEmail_ above.
  // ============================================================

  function sendPayoutStatementSummary_(periodId, sections, meta) {
    var recipient = resolveHrReviewRecipient_();

    if (!recipient) {
      Logger.warn('PAYOUT_STATEMENT_NO_RECIPIENT', {
        module: MODULE, message: 'No recipient resolved — summary not sent', period_id: periodId
      });
      return;
    }

    // P2 (2026-12): When HR triggers payroll, CC the CEO so both see the summary.
    // When CEO triggers, HR is already the primary recipient (via PAYSTUB_ROUTE_TO_HR_).
    var ccRecipient = '';
    if (meta && meta.actorRole === 'HR_ACCOUNTING') {
      ccRecipient = resolveCeoRecipient_();
    }

    try {
      var lines = ['Hi,', '', 'Payout statement summary for period: ' + periodId, ''];
      var anySectionRendered = false;

      if (sections.basePay && sections.basePay.length > 0) {
        lines = lines.concat(formatBasePaySection_(sections.basePay));
        anySectionRendered = true;
      }
      if (sections.supervisorBonus && sections.supervisorBonus.length > 0) {
        lines = lines.concat(formatSupervisorBonusSection_(sections.supervisorBonus));
        anySectionRendered = true;
      }
      if (sections.unexpectedBlockedPairs && sections.unexpectedBlockedPairs.length > 0) {
        lines = lines.concat(formatUnexpectedBlockedPairsSection_(sections.unexpectedBlockedPairs));
        anySectionRendered = true;
      }
      if (sections.skippedNonTeamLead && sections.skippedNonTeamLead.length > 0) {
        lines = lines.concat(formatSkippedNonTeamLeadSection_(sections.skippedNonTeamLead));
        anySectionRendered = true;
      }
      if (sections.quarterlyBonus && sections.quarterlyBonus.length > 0) {
        lines = lines.concat(formatQuarterlyBonusSection_(sections.quarterlyBonus, meta.quarterPeriodId));
        anySectionRendered = true;
      }

      if (!anySectionRendered) {
        lines.push('No amounts to report for this period.');
      }

      lines.push(meta.committed
        ? 'This reflects payroll already committed for this period; confirmation emails have already been sent to affected staff.'
        : 'This is a review summary only — generating it did not commit any payroll.');
      lines.push('');
      lines.push('— BLC Payout System');

      var emailOpts = {
        to:      recipient,
        subject: 'BLC Payout Statement Summary — ' + periodId + ' (Review)',
        body:    lines.join('\n')
      };
      if (ccRecipient) emailOpts.cc = ccRecipient;

      MailApp.sendEmail(emailOpts);

      Logger.info('PAYOUT_STATEMENT_SUMMARY_SENT', {
        module: MODULE, message: 'Payout statement summary sent', period_id: periodId,
        recipient: recipient, cc: ccRecipient || 'none'
      });
    } catch (emailErr) {
      Logger.warn('PAYOUT_STATEMENT_SUMMARY_FAILED', {
        module: MODULE, message: 'Payout statement summary email failed', period_id: periodId, error: emailErr.message
      });
    }
  }

  function formatBasePaySection_(basePay) {
    var lines = ['BASE PAY', '───────────────────────────────'];
    var total = 0;
    basePay.forEach(function (row) {
      lines.push(row.person_code + '  ' + row.name + '  Design ' + row.design_hours + 'h  QC ' +
        row.qc_hours + 'h  Design Pay INR ' + row.design_pay.toFixed(2) + '  QC Pay INR ' +
        row.qc_pay.toFixed(2) + '  Total INR ' + row.total_pay.toFixed(2));
      total += row.total_pay;
    });
    lines.push('Period Total: INR ' + (Math.round(total * 100) / 100).toFixed(2));
    lines.push('───────────────────────────────');
    lines.push('');
    return lines;
  }

  function formatSupervisorBonusSection_(supervisorBonus) {
    var lines = ['SUPERVISOR BONUS', '───────────────────────────────'];
    var total = 0;
    supervisorBonus.forEach(function (row) {
      lines.push(row.person_code + '  ' + row.name + '  ' + row.role + '  INR ' + row.bonus_amount.toFixed(2));
      total += row.bonus_amount;
    });
    lines.push('Total: INR ' + (Math.round(total * 100) / 100).toFixed(2));
    lines.push('───────────────────────────────');
    lines.push('');
    return lines;
  }

  // Preview-only section (2026-09-11 cutover) — surfaces
  // buildSupervisorBonusMapByAccount_()'s unexpectedBlockedPairs so HR's
  // review email shows exactly which real hours have NO supervisor
  // bonus attribution, instead of the total silently under-reporting.
  // runBonusRun() never reaches this — it aborts before any write when
  // this list is non-empty (see runBonusRun's own comment).
  function formatUnexpectedBlockedPairsSection_(unexpectedBlockedPairs) {
    var lines = ['⚠ UNATTRIBUTED SUPERVISOR HOURS — needs a REF_ACCOUNT_SUPERVISION assignment',
                 '───────────────────────────────'];
    unexpectedBlockedPairs.forEach(function (p) {
      lines.push(p.client_code + ' / ' + (p.product_code || '(blank product_code)') + ' / ' +
                 p.designer_code + '  ' + p.hours + 'h — NO supervisor bonus paid for these hours');
    });
    lines.push('───────────────────────────────');
    lines.push('');
    return lines;
  }

  // Preview-only, informational (2026-09-11) — surfaces
  // buildSupervisorBonusMapByAccount_()'s skippedNonTeamLead so the pairs
  // deliberately left unsupervised because their assigned supervisor
  // isn't TEAM_LEAD-tier (spec §4.5's PM-fallback skip) are visible for
  // reconciliation instead of silent. This list is NEVER gating — it does
  // not feed filterUnexpectedBlockedPairs_ or the abort check in
  // runBonusRun.
  function formatSkippedNonTeamLeadSection_(skippedNonTeamLead) {
    var lines = ['ℹ SUPERVISED BY NON-TEAM_LEAD (bonus intentionally not paid — informational only)',
                 '───────────────────────────────'];
    skippedNonTeamLead.forEach(function (p) {
      lines.push(p.client_code + ' / ' + (p.product_code || '(blank product_code)') + ' / ' +
                 p.designer_code + '  ' + p.hours + 'h — supervisor ' + p.supervisor_code +
                 ' is ' + p.role + ', not TEAM_LEAD');
    });
    lines.push('───────────────────────────────');
    lines.push('');
    return lines;
  }

  function formatQuarterlyBonusSection_(quarterlyBonus, quarterPeriodId) {
    var lines = ['QUARTERLY BONUS PREVIEW — ' + quarterPeriodId + ' (preview, not yet committed)',
                 '───────────────────────────────'];
    quarterlyBonus.forEach(function (row) {
      lines.push(row.person_code + '  ' + row.name + '  ' + row.role + '  status=' + row.status +
        '  INR ' + (row.bonus_inr || 0).toFixed(2));
    });
    lines.push('───────────────────────────────');
    lines.push('');
    return lines;
  }

  // ============================================================
  // SECTION 9: MART REFRESH
  //
  // Reads FACT_PAYROLL_LEDGER for the period, aggregates by
  // person_code. Shows latest status + totals per person.
  // Replace-all (MART is disposable — FACT is source of truth).
  // ============================================================

  function refreshMartPayrollSummary_(periodId) {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, {
        callerModule: MODULE,
        periodId:     periodId
      });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return;
      throw e;
    }

    // Aggregate by person_code
    var personData = {};
    for (var i = 0; i < rows.length; i++) {
      var row   = rows[i];
      var code  = String(row.person_code || '');
      var etype = String(row.event_type  || '');
      if (!code) continue;

      if (!personData[code]) {
        personData[code] = {
          design_pay:       0,
          qc_pay:           0,
          supervisor_bonus: 0,
          total_pay:        0,
          status:           'PENDING_CONFIRMATION'
        };
      }

      if (etype === 'PAYROLL_CALCULATED') {
        personData[code].design_pay += parseFloat(row.design_pay) || 0;
        personData[code].qc_pay     += parseFloat(row.qc_pay)     || 0;
      } else if (etype === 'PAYROLL_BONUS_SUPERVISOR' || etype === 'PAYROLL_BONUS_ADJUSTED') {
        personData[code].supervisor_bonus += parseFloat(row.bonus_amount) || 0;
      } else if (etype === 'PAYROLL_CONFIRMED') {
        personData[code].status = 'CONFIRMED';
      } else if (etype === 'PAYROLL_PROCESSED') {
        personData[code].status = 'PROCESSED';
      }
    }

    var updatedAt = new Date().toISOString();
    var martRows  = [];
    var codes     = Object.keys(personData);
    for (var j = 0; j < codes.length; j++) {
      var p = personData[codes[j]];
      var total = Math.round((p.design_pay + p.qc_pay + p.supervisor_bonus) * 100) / 100;
      martRows.push({
        period_id:        periodId,
        person_code:      codes[j],
        design_pay:       Math.round(p.design_pay       * 100) / 100,
        qc_pay:           Math.round(p.qc_pay           * 100) / 100,
        supervisor_bonus: Math.round(p.supervisor_bonus * 100) / 100,
        total_pay:        total,
        status:           p.status,
        updated_at:       updatedAt
      });
    }

    // Clear MART and rebuild
    try {
      DAL.clearSheet(Config.TABLES.MART_PAYROLL_SUMMARY);
    } catch (e) {
      Logger.warn('PAYROLL_MART_CLEAR_FAILED', {
        module: MODULE, message: 'Could not clear MART_PAYROLL_SUMMARY', error: e.message
      });
    }

    if (martRows.length > 0) {
      DAL.appendRows(Config.TABLES.MART_PAYROLL_SUMMARY, martRows, { callerModule: MODULE });
    }

    Logger.info('PAYROLL_MART_REFRESHED', {
      module: MODULE, message: 'MART_PAYROLL_SUMMARY refreshed',
      period_id: periodId, rows: martRows.length
    });
  }

  // ============================================================
  // SECTION 9B: Period Lock helpers
  //
  // isPeriodLocked_() reads FACT_PAYROLL_LEDGER for the latest
  // PAYROLL_PERIOD_LOCKED / PAYROLL_PERIOD_UNLOCKED event. The
  // most recent one wins: locked if LOCKED, unlocked if UNLOCKED.
  // No event = unlocked (backwards-compatible).
  // ============================================================

  /**
   * @param {string} periodId
   * @returns {boolean}
   */
  function isPeriodLocked_(periodId) {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, {
        callerModule: MODULE,
        periodId:     periodId
      });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return false;
      throw e;
    }

    // Find the latest lock/unlock event by timestamp
    var latestLockEvent = null;
    var latestTimestamp  = '';
    for (var i = 0; i < rows.length; i++) {
      var etype = String(rows[i].event_type || '');
      if (etype === 'PAYROLL_PERIOD_LOCKED' || etype === 'PAYROLL_PERIOD_UNLOCKED') {
        var ts = String(rows[i].timestamp || '');
        if (ts > latestTimestamp) {
          latestTimestamp  = ts;
          latestLockEvent = etype;
        }
      }
    }

    return latestLockEvent === 'PAYROLL_PERIOD_LOCKED';
  }

  // ============================================================
  // SECTION 10: runPayrollRun — BASE PAY ONLY
  //
  // Calculates design_pay + qc_pay in INR for all staff with
  // work log hours in the period. Sends payout statement email to each.
  // Writes PAYROLL_CALCULATED rows with status=PENDING_CONFIRMATION.
  //
  // Run SEPARATELY from runBonusRun().
  // ============================================================

  /**
   * @param {string} actorEmail
   * @param {Object} [options]
   * @param {string} [options.periodId]  Default: current period
   * @returns {{ processed, skipped, errors, by_person, period_id }}
   */
  function runPayrollRun(actorEmail, options) {
    options = options || {};
    HealthMonitor.startExecution(MODULE);

    try {
      // ── 1. Auth — double-guard ────────────────────────────
      var actor = RBAC.resolveActor(actorEmail);
      RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
      RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.PAYROLL_RUN);

      var periodId = options.periodId || Identifiers.generateCurrentPeriodId();

      // ── P2: Period lock gate ──────────────────────────────
      if (isPeriodLocked_(periodId)) {
        return {
          success: false, processed: 0, skipped: 0, errors: [],
          period_id: periodId,
          error: 'PERIOD_LOCKED',
          message: 'Payroll period ' + periodId + ' is locked. Contact CEO to unlock before re-running.'
        };
      }

      Logger.info('PAYROLL_RUN_START', {
        module: MODULE, message: 'Base pay run started',
        period_id: periodId, actor: actorEmail
      });

      // ── 2. Load caches ────────────────────────────────────
      // asOfDate = first day of the period being run — Task 2 effective-dating.
      // periodId is 'YYYY-MM'; a run for a given month resolves supervisor_code
      // (and every other roster field) as of that month's start, not "today" —
      // so re-running a past month's payroll after a later roster change still
      // reflects who was actually supervising during that month.
      var staffCache = buildStaffCache_(periodId + '-01');
      var fxCache    = buildFxRateCache_();

      if (Object.keys(staffCache).length === 0) {
        Logger.warn('PAYROLL_NO_STAFF', {
          module: MODULE, message: 'DIM_STAFF_ROSTER is empty'
        });
      }

      // ── 3. Aggregate hours ────────────────────────────────
      var hoursMap    = aggregateHours_(periodId);
      var personCodes = Object.keys(hoursMap);

      if (personCodes.length === 0) {
        Logger.warn('PAYROLL_NO_HOURS', {
          module: MODULE, message: 'No work logs found for period', period_id: periodId
        });
        return { processed: 0, skipped: 0, errors: [], by_person: [], period_id: periodId };
      }

      // ── 4. Ensure FACT partition ──────────────────────────
      DAL.ensurePartition(Config.TABLES.FACT_PAYROLL_LEDGER, periodId, MODULE);

      // ── 5. Process each person ────────────────────────────
      var processed = 0, skipped = 0, errors = [], byPerson = [];
      var wasPartial = false;

      for (var i = 0; i < personCodes.length; i++) {

        if (HealthMonitor.isApproachingLimit()) {
          wasPartial = true;
          Logger.warn('PAYROLL_RUN_PARTIAL', {
            module: MODULE, message: 'Stopping — quota limit approaching',
            processed: processed, remaining: personCodes.length - i
          });
          break;
        }

        var personCode     = personCodes[i];
        var idempotencyKey = buildIdempotencyKey_('PAYROLL_BASE', personCode, periodId);

        try {
          if (hasEvent_(idempotencyKey, periodId)) {
            Logger.info('PAYROLL_PERSON_SKIPPED', {
              module: MODULE, message: 'Already calculated this period', person_code: personCode
            });
            skipped++;
            continue;
          }

          var staff = staffCache[personCode];
          if (!staff) {
            errors.push(personCode + ': not found in DIM_STAFF_ROSTER');
            skipped++;
            continue;
          }

          var hours   = hoursMap[personCode];
          var payCalc = computePersonPay_(staff, personCode, hours, fxCache);

          var payrollRow = {
            event_id:        Identifiers.generateId(),
            period_id:       periodId,
            event_type:      'PAYROLL_CALCULATED',
            timestamp:       new Date().toISOString(),
            actor_code:      actor.personCode || '',
            actor_role:      actor.role       || '',
            person_code:     personCode,
            design_hours:    payCalc.design_hours,
            qc_hours:        payCalc.qc_hours,
            design_pay:      payCalc.design_pay,
            qc_pay:          payCalc.qc_pay,
            bonus_amount:    0,
            total_pay:       payCalc.total_pay,
            status:          'PENDING_CONFIRMATION',
            notes:           'Base pay (' + staff.pay_currency + '→INR)',
            idempotency_key: idempotencyKey,
            payload_json:    JSON.stringify({
              name:         staff.name,
              pay_currency: staff.pay_currency,
              pay_design:   staff.pay_design,
              pay_qc:       staff.pay_qc
            })
          };

          DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, payrollRow, {
            callerModule: MODULE, periodId: periodId
          });

          sendPaystubEmail_(staff, personCode, periodId, payrollRow);

          byPerson.push(payCalc);
          processed++;

          Logger.info('PAYROLL_PERSON_CALCULATED', {
            module: MODULE, person_code: personCode, name: staff.name,
            design_hours: payCalc.design_hours, qc_hours: payCalc.qc_hours,
            total_inr: payCalc.total_pay
          });

        } catch (personErr) {
          Logger.error('PAYROLL_PERSON_ERROR', {
            module: MODULE, person_code: personCode, error: personErr.message
          });
          errors.push(personCode + ': ' + personErr.message);
          skipped++;
        }
      }

      // ── 6. Send HR summary ────────────────────────────────
      if (processed > 0) sendPayoutStatementSummary_(periodId, { basePay: byPerson }, { committed: true, quarterPeriodId: null, actorRole: actor.role });

      // ── 7. Refresh MART ───────────────────────────────────
      if (processed > 0) refreshMartPayrollSummary_(periodId);

      var result = { processed: processed, skipped: skipped, errors: errors,
                     by_person: byPerson, period_id: periodId, partial: wasPartial };
      Logger.info('PAYROLL_RUN_COMPLETE', {
        module: MODULE, message: 'Base pay run complete', result: JSON.stringify(result)
      });
      return result;

    } finally {
      HealthMonitor.endExecution();
    }
  }

  // ============================================================
  // SECTION 11: runBonusRun — SUPERVISOR BONUS ONLY
  //
  // Run AFTER base pay has been calculated for the period.
  // Calculates INR 25 × supervised design hours per TL and PM.
  // Writes PAYROLL_BONUS_SUPERVISOR rows.
  //
  // Can be re-run if new hours come in — idempotent.
  // ============================================================

  /**
   * @param {string} actorEmail
   * @param {Object} [options]
   * @param {string} [options.periodId]  Default: current period
   * @returns {{ processed, total_bonus_inr, by_supervisor, period_id }}
   */
  function runBonusRun(actorEmail, options) {
    options = options || {};
    HealthMonitor.startExecution(MODULE);

    try {
      // ── 1. Auth ───────────────────────────────────────────
      var actor = RBAC.resolveActor(actorEmail);
      RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
      RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.PAYROLL_RUN);

      var periodId = options.periodId || Identifiers.generateCurrentPeriodId();

      // ── P2: Period lock gate ──────────────────────────────
      if (isPeriodLocked_(periodId)) {
        return {
          success: false, processed: 0,
          period_id: periodId,
          error: 'PERIOD_LOCKED',
          message: 'Payroll period ' + periodId + ' is locked. Contact CEO to unlock before re-running.'
        };
      }

      // asOfDate = first day of the period — Task 2 effective-dating. This is
      // the supervisor-bonus attribution path itself: a re-run of a past
      // month's bonus after a later supervisor_code change must still credit
      // whoever actually supervised that month, not today's supervisor. Used
      // for BOTH buildStaffCache_ and buildSupervisorBonusMapByAccount_'s
      // REF_ACCOUNT_SUPERVISION date filtering — must be the same value for
      // both, or attribution is correct for neither date.
      var asOfDate = periodId + '-01';

      Logger.info('PAYROLL_BONUS_START', {
        module: MODULE, message: 'Supervisor bonus run started',
        period_id: periodId, actor: actorEmail
      });

      // ── 2. Load staff + hours ─────────────────────────────
      var staffCache        = buildStaffCache_(asOfDate);
      var hoursMap          = aggregateHours_(periodId);
      var hoursMapByAccount = aggregateHoursByAccount_(periodId);

      // Product/account-scoped supervisor bonus (2026-09-10 design spec,
      // cutover 2026-09-11) — replaces the old flat buildSupervisorBonusMap_.
      // Pre-cutover gate, enforced here on every real run, not just checked
      // manually beforehand: if any real hours have no resolvable TEAM_LEAD
      // supervisor and aren't on the reviewed ACCEPTED_UNSUPERVISED_PAIRS_
      // list, ABORT WITH NO WRITES rather than silently pay nobody for
      // those hours. This is what stops next month's new hire (or a
      // designer added to a new account) from silently zeroing out.
      var tlResult = buildSupervisorBonusMapByAccount_(staffCache, hoursMapByAccount, asOfDate);
      var unexpectedBlockedPairs = filterUnexpectedBlockedPairs_(tlResult.blockedPairs);
      if (unexpectedBlockedPairs.length > 0) {
        var blockedDesc = unexpectedBlockedPairs.map(function (p) {
          return p.client_code + '/' + p.product_code + '/' + p.designer_code + ' (' + p.hours + 'h)';
        }).join(', ');
        throw new Error(
          'PayrollEngine.runBonusRun: ' + unexpectedBlockedPairs.length + ' unexpected blocked pair(s) — ' +
          'refusing to write. ' + blockedDesc + '. Each needs a REF_ACCOUNT_SUPERVISION row ' +
          '(StaffOnboarding.assignAccountSupervisor) or an entry in ACCEPTED_UNSUPERVISED_PAIRS_. ' +
          'Run runSupervisorBonusByAccountDryRun(\'' + periodId + '\') to inspect.'
        );
      }

      // TL (account-scoped) and PM (flat, roster-wide sum) are two
      // architecturally distinct calculations (Phase B1, payroll
      // automation — see buildPmBonusMap_'s own header comment) merged
      // into one map here. Person codes never collide — role is
      // singular per person in staffCache — so a plain merge is safe;
      // the write loop below is agnostic to which function produced
      // which amount.
      var tlBonusMap = tlResult.bonusMap;
      var pmBonusMap = buildPmBonusMap_(staffCache, hoursMap);
      var bonusMap   = {};
      Object.keys(tlBonusMap).forEach(function (code) { bonusMap[code] = tlBonusMap[code]; });
      Object.keys(pmBonusMap).forEach(function (code) { bonusMap[code] = pmBonusMap[code]; });

      var supervisorCodes = Object.keys(bonusMap);
      if (supervisorCodes.length === 0) {
        Logger.warn('PAYROLL_BONUS_NONE', {
          module: MODULE, message: 'No supervisors with supervised hours found', period_id: periodId
        });
        return { processed: 0, total_bonus_inr: 0, by_supervisor: [], period_id: periodId };
      }

      DAL.ensurePartition(Config.TABLES.FACT_PAYROLL_LEDGER, periodId, MODULE);

      // ── 3. Write bonus rows ───────────────────────────────
      var processed = 0, totalBonusInr = 0, bySupervisor = [];

      for (var i = 0; i < supervisorCodes.length; i++) {
        var supervisorCode = supervisorCodes[i];
        var bonusAmount    = bonusMap[supervisorCode];
        var idempotencyKey = buildIdempotencyKey_('PAYROLL_BONUS', supervisorCode, periodId);

        try {
          if (hasEvent_(idempotencyKey, periodId)) {
            Logger.info('PAYROLL_BONUS_SKIPPED', {
              module: MODULE, message: 'Bonus already written this period', person_code: supervisorCode
            });
            continue;
          }

          var staff = staffCache[supervisorCode];
          if (!staff) { continue; }

          var bonusRow = {
            event_id:        Identifiers.generateId(),
            period_id:       periodId,
            event_type:      'PAYROLL_BONUS_SUPERVISOR',
            timestamp:       new Date().toISOString(),
            actor_code:      actor.personCode || '',
            actor_role:      actor.role       || '',
            person_code:     supervisorCode,
            design_hours:    0,
            qc_hours:        0,
            design_pay:      0,
            qc_pay:          0,
            bonus_amount:    bonusAmount,
            total_pay:       bonusAmount,
            status:          'PENDING_CONFIRMATION',
            notes:           'Supervisor bonus INR 25/hr (' + staff.role + ')',
            idempotency_key: idempotencyKey,
            payload_json:    JSON.stringify({
              supervisor_role: staff.role,
              bonus_rate:      SUPERVISOR_BONUS_INR
            })
          };

          DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, bonusRow, {
            callerModule: MODULE, periodId: periodId
          });

          sendBonusEmail_(staff, supervisorCode, periodId, bonusAmount);

          bySupervisor.push({
            person_code:  supervisorCode,
            name:         staff.name,
            role:         staff.role,
            bonus_amount: bonusAmount
          });
          processed++;
          totalBonusInr += bonusAmount;

          Logger.info('PAYROLL_BONUS_CALCULATED', {
            module: MODULE, person_code: supervisorCode, role: staff.role, bonus_inr: bonusAmount
          });

        } catch (bonusErr) {
          Logger.error('PAYROLL_BONUS_ERROR', {
            module: MODULE, person_code: supervisorCode, error: bonusErr.message
          });
        }
      }

      if (processed > 0) sendPayoutStatementSummary_(periodId, { supervisorBonus: bySupervisor }, { committed: true, quarterPeriodId: null, actorRole: actor.role });

      if (processed > 0) refreshMartPayrollSummary_(periodId);

      var result = {
        processed:       processed,
        total_bonus_inr: Math.round(totalBonusInr * 100) / 100,
        by_supervisor:   bySupervisor,
        period_id:       periodId
      };
      Logger.info('PAYROLL_BONUS_COMPLETE', {
        module: MODULE, message: 'Supervisor bonus run complete', result: JSON.stringify(result)
      });
      return result;

    } finally {
      HealthMonitor.endExecution();
    }
  }

  // ============================================================
  // SECTION 12: confirmPaystub — Staff confirms their payout statement
  //
  // Called from the portal by the staff member themselves.
  // Writes a PAYROLL_CONFIRMED event row.
  // ============================================================

  /**
   * @param {string} actorEmail  The staff member confirming
   * @param {string} periodId
   * @returns {{ ok: boolean, message: string }}
   */
  function confirmPaystub(actorEmail, periodId) {
    var actor = RBAC.resolveActor(actorEmail);
    periodId  = periodId || Identifiers.generateCurrentPeriodId();

    var personCode     = actor.personCode;
    var idempotencyKey = buildIdempotencyKey_('PAYROLL_CONFIRMED', personCode, periodId);

    // Check they have a calculated row to confirm
    var calculated;
    try {
      calculated = DAL.readWhere(
        Config.TABLES.FACT_PAYROLL_LEDGER,
        { person_code: personCode, event_type: 'PAYROLL_CALCULATED' },
        { periodId: periodId }
      );
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') calculated = [];
      else throw e;
    }

    if (!calculated || calculated.length === 0) {
      return { ok: false, message: 'No payroll found for ' + periodId + '. Payroll may not have been run yet.' };
    }

    if (hasEvent_(idempotencyKey, periodId)) {
      return { ok: true, message: 'Payout statement already confirmed for ' + periodId + '.' };
    }

    var confirmRow = {
      event_id:        Identifiers.generateId(),
      period_id:       periodId,
      event_type:      'PAYROLL_CONFIRMED',
      timestamp:       new Date().toISOString(),
      actor_code:      personCode,
      actor_role:      actor.role || '',
      person_code:     personCode,
      design_hours:    0,
      qc_hours:        0,
      design_pay:      0,
      qc_pay:          0,
      bonus_amount:    0,
      total_pay:       0,
      status:          'CONFIRMED',
      notes:           'Staff self-confirmation',
      idempotency_key: idempotencyKey,
      payload_json:    JSON.stringify({ confirmed_at: new Date().toISOString() })
    };

    DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, confirmRow, {
      callerModule: MODULE, periodId: periodId
    });

    refreshMartPayrollSummary_(periodId);

    Logger.info('PAYROLL_CONFIRMED', {
      module: MODULE, person_code: personCode, period_id: periodId
    });

    return { ok: true, message: 'Payout statement confirmed for ' + periodId + '. Thank you!' };
  }

  // ============================================================
  // SECTION 13: approveAllPayroll — CEO final approval
  //
  // Writes PAYROLL_PROCESSED rows for all CONFIRMED staff.
  // Staff without a PAYROLL_CONFIRMED row are skipped.
  // ============================================================

  /**
   * @param {string} actorEmail  CEO only
   * @param {string} periodId
   * @returns {{ processed, skipped, period_id, partial }}
   */
  function approveAllPayroll(actorEmail, periodId) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.APPROVE_ALL_PAYROLL);
    RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.APPROVE_ALL_PAYROLL);

    HealthMonitor.startExecution(MODULE);
    var wasPartial = false;

    try {
      periodId = periodId || Identifiers.generateCurrentPeriodId();

      // Read all payroll rows for the period to find confirmed persons
      var allRows;
      try {
        allRows = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, {
          callerModule: MODULE,
          periodId:     periodId
        });
      } catch (e) {
        if (e.code === 'SHEET_NOT_FOUND') allRows = [];
        else throw e;
      }

      // Group by person_code → track which events exist
      var personEvents = {};
      for (var i = 0; i < allRows.length; i++) {
        var row   = allRows[i];
        var code  = String(row.person_code  || '');
        var etype = String(row.event_type   || '');
        if (!code) continue;
        if (!personEvents[code]) personEvents[code] = {};
        personEvents[code][etype] = true;
      }

      var processed = 0, skipped = 0;
      var codes     = Object.keys(personEvents);

      for (var j = 0; j < codes.length; j++) {
        if (HealthMonitor.isApproachingLimit()) {
          wasPartial = true;
          Logger.warn('APPROVE_ALL_PARTIAL', {
            module: MODULE, message: 'Stopping — quota limit approaching',
            processed: processed, remaining: codes.length - j
          });
          break;
        }

        var personCode = codes[j];
        var events     = personEvents[personCode];

        // Only process staff who have confirmed but not yet been processed
        if (!events['PAYROLL_CONFIRMED']) { skipped++; continue; }
        if (events['PAYROLL_PROCESSED'])  { skipped++; continue; }

        var idempotencyKey = buildIdempotencyKey_('PAYROLL_PROCESSED', personCode, periodId);

        var processRow = {
          event_id:        Identifiers.generateId(),
          period_id:       periodId,
          event_type:      'PAYROLL_PROCESSED',
          timestamp:       new Date().toISOString(),
          actor_code:      actor.personCode || '',
          actor_role:      actor.role       || '',
          person_code:     personCode,
          design_hours:    0,
          qc_hours:        0,
          design_pay:      0,
          qc_pay:          0,
          bonus_amount:    0,
          total_pay:       0,
          status:          'PROCESSED',
          notes:           'CEO final approval',
          idempotency_key: idempotencyKey,
          payload_json:    JSON.stringify({ approved_at: new Date().toISOString() })
        };

        DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, processRow, {
          callerModule: MODULE, periodId: periodId
        });
        processed++;
      }

      if (processed > 0) refreshMartPayrollSummary_(periodId);

      // ── P2: Auto-lock the period after approval ───────────
      if (processed > 0 && !wasPartial) {
        var lockRow = {
          event_id:        Identifiers.generateId(),
          period_id:       periodId,
          event_type:      'PAYROLL_PERIOD_LOCKED',
          timestamp:       new Date().toISOString(),
          actor_code:      actor.personCode || '',
          actor_role:      actor.role       || '',
          person_code:     '',
          design_hours:    0,
          qc_hours:        0,
          design_pay:      0,
          qc_pay:          0,
          bonus_amount:    0,
          total_pay:       0,
          status:          'LOCKED',
          notes:           'Period auto-locked after payroll approval',
          idempotency_key: '',
          payload_json:    JSON.stringify({ locked_at: new Date().toISOString(), locked_by: actorEmail })
        };
        DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, lockRow, {
          callerModule: MODULE, periodId: periodId
        });
        Logger.info('PAYROLL_PERIOD_LOCKED', {
          module: MODULE, period_id: periodId, actor: actorEmail
        });
      }

      Logger.info('PAYROLL_ALL_APPROVED', {
        module: MODULE, processed: processed, skipped: skipped, period_id: periodId
      });

      return { processed: processed, skipped: skipped, period_id: periodId, partial: wasPartial, locked: (processed > 0 && !wasPartial) };

    } finally {
      HealthMonitor.endExecution();
    }
  }

  // ============================================================
  // SECTION 13B: unlockPayrollPeriod — CEO-only unlock
  //
  // Appends a PAYROLL_PERIOD_UNLOCKED row. The latest lock/unlock
  // row in the period determines the state.
  // ============================================================

  /**
   * @param {string} actorEmail  CEO only
   * @param {string} periodId
   * @returns {{ ok: boolean, period_id: string, message: string }}
   */
  function unlockPayrollPeriod(actorEmail, periodId) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_PERIOD_UNLOCK);
    RBAC.enforceFinancialAccess(actor);  // CEO-only — no action override

    if (!periodId) {
      return { ok: false, period_id: '', message: 'Period ID is required.' };
    }

    if (!isPeriodLocked_(periodId)) {
      return { ok: true, period_id: periodId, message: 'Period ' + periodId + ' is already unlocked.' };
    }

    var unlockRow = {
      event_id:        Identifiers.generateId(),
      period_id:       periodId,
      event_type:      'PAYROLL_PERIOD_UNLOCKED',
      timestamp:       new Date().toISOString(),
      actor_code:      actor.personCode || '',
      actor_role:      actor.role       || '',
      person_code:     '',
      design_hours:    0,
      qc_hours:        0,
      design_pay:      0,
      qc_pay:          0,
      bonus_amount:    0,
      total_pay:       0,
      status:          'UNLOCKED',
      notes:           'Period unlocked by CEO',
      idempotency_key: '',
      payload_json:    JSON.stringify({ unlocked_at: new Date().toISOString(), unlocked_by: actorEmail })
    };

    DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, unlockRow, {
      callerModule: MODULE, periodId: periodId
    });

    Logger.info('PAYROLL_PERIOD_UNLOCKED', {
      module: MODULE, period_id: periodId, actor: actorEmail
    });

    return { ok: true, period_id: periodId, message: 'Period ' + periodId + ' has been unlocked.' };
  }

  // ============================================================
  // SECTION 14: previewPayoutStatement — no-write preview for HR review
  //
  // CEO/HR_ACCOUNTING trigger. Computes base pay + supervisor bonus (and,
  // optionally, a quarterly bonus preview) for a period WITHOUT writing
  // to FACT_PAYROLL_LEDGER and WITHOUT sending any per-consultant/
  // per-supervisor confirm-gate email — only the one combined HR review
  // summary (sendPayoutStatementSummary_, Task 2). Fully repeatable: no
  // idempotency marking, same period can be previewed any number of
  // times. See docs/superpowers/specs/2026-08-26-payout-statement-design.md
  // §4.2.
  // ============================================================

  /**
   * @param {string} actorEmail
   * @param {string} periodId  'YYYY-MM'
   * @param {{ includeQuarterly: boolean, quarter: string, year: number, silent: boolean }} options
   *   silent — when true, skips the HR review email (sendPayoutStatementSummary_).
   *   Used by the portal's run buttons to fetch review numbers for their own
   *   confirm dialog without also firing HR's separate review email each click.
   *   Defaults to false — every existing caller keeps sending the email.
   * @returns {{ previewed: boolean, period_id: string, by_person: Object[],
   *   by_supervisor: Object[], unexpectedBlockedPairs: Array, skippedNonTeamLead: Array,
   *   quarterly: Object[]|null }}
   */
  function previewPayoutStatement(actorEmail, periodId, options) {
    options = options || {};
    HealthMonitor.startExecution(MODULE);

    try {
      var actor = RBAC.resolveActor(actorEmail);
      RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_PREVIEW);
      RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.PAYROLL_PREVIEW);

      periodId = periodId || Identifiers.generateCurrentPeriodId();
      // Same asOfDate convention as runBonusRun — see that function's comment.
      var asOfDate = periodId + '-01';

      var staffCache        = buildStaffCache_(asOfDate);
      var fxCache            = buildFxRateCache_();
      var hoursMap           = aggregateHours_(periodId);
      var hoursMapByAccount  = aggregateHoursByAccount_(periodId);

      var basePay      = [];
      var personCodes  = Object.keys(hoursMap);

      for (var i = 0; i < personCodes.length; i++) {
        if (i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
          Logger.warn('PAYOUT_STATEMENT_PREVIEW_PARTIAL', {
            module: MODULE, message: 'Stopping preview — quota limit approaching',
            processed: i, remaining: personCodes.length - i
          });
          break;
        }
        var personCode = personCodes[i];
        var staff       = staffCache[personCode];
        if (!staff) continue;
        basePay.push(computePersonPay_(staff, personCode, hoursMap[personCode], fxCache));
      }

      // Product/account-scoped supervisor bonus (2026-09-10 design spec,
      // cutover 2026-09-11). Unlike runBonusRun, preview does NOT abort on
      // unexpected blocked pairs — its job is to show what would happen,
      // so the list is surfaced in the email/return value instead of
      // turning the diagnostic into a dead end.
      var tlResult = buildSupervisorBonusMapByAccount_(staffCache, hoursMapByAccount, asOfDate);
      var tlBonusMap = tlResult.bonusMap;
      var unexpectedBlockedPairs = filterUnexpectedBlockedPairs_(tlResult.blockedPairs);
      var skippedNonTeamLead = tlResult.skippedNonTeamLead;
      var pmBonusMap = buildPmBonusMap_(staffCache, hoursMap);
      var bonusMap   = {};
      Object.keys(tlBonusMap).forEach(function (code) { bonusMap[code] = tlBonusMap[code]; });
      Object.keys(pmBonusMap).forEach(function (code) { bonusMap[code] = pmBonusMap[code]; });

      var supervisorBonus = Object.keys(bonusMap).map(function (code) {
        var staff = staffCache[code];
        return { person_code: code, name: staff.name, role: staff.role, bonus_amount: bonusMap[code] };
      });

      var quarterlyBonus     = null;
      var quarterPeriodId    = null;
      if (options.includeQuarterly) {
        quarterlyBonus  = QuarterlyBonusEngine.previewQuarterlyBonus(actorEmail, options.quarter, options.year);
        quarterPeriodId = options.quarter + '-' + options.year;
      }

      if (!options.silent) {
        sendPayoutStatementSummary_(periodId, {
          basePay:                 basePay,
          supervisorBonus:         supervisorBonus,
          unexpectedBlockedPairs:  unexpectedBlockedPairs,
          skippedNonTeamLead:      skippedNonTeamLead,
          quarterlyBonus:          quarterlyBonus
        }, { committed: false, quarterPeriodId: quarterPeriodId, actorRole: actor.role });
      }

      Logger.info('PAYOUT_STATEMENT_PREVIEWED', {
        module: MODULE, message: 'Payout statement previewed', period_id: periodId,
        base_pay_count: basePay.length, supervisor_bonus_count: supervisorBonus.length,
        unexpected_blocked_pair_count: unexpectedBlockedPairs.length,
        skipped_non_team_lead_count: skippedNonTeamLead.length
      });

      return {
        previewed:               true,
        period_id:               periodId,
        by_person:               basePay,
        by_supervisor:           supervisorBonus,
        unexpectedBlockedPairs:  unexpectedBlockedPairs,
        skippedNonTeamLead:      skippedNonTeamLead,
        quarterly:               quarterlyBonus
      };

    } finally {
      HealthMonitor.endExecution();
    }
  }

  // ============================================================
  // SECTION 14a: SEND ALL TEST PAYSTUB EMAILS — whole-team on-demand check
  //
  // Fires a real sendPaystubEmail_ for EVERY person with hours in the
  // period, using their actual computed pay — same population runPayrollRun
  // would process, but no FACT write, fully repeatable. Lets HR see every
  // individual paystub email they'd receive on a real run, before that run
  // actually happens. Only meaningful while PAYSTUB_ROUTE_TO_HR_ is true
  // (refuses otherwise — see the guard below): once routing flips to
  // direct-send, this same call would email every designer a real "Action
  // Required" statement with no ledger row behind any of it, so this tool
  // has no safe use until it's revisited alongside that flip.
  // ============================================================

  /**
   * @param {string} actorEmail
   * @param {string} periodId  'YYYY-MM', blank = current period
   * @returns {{ sent: boolean, period_id: string, sent_count: number,
   *   skipped_count: number, people: Array<{person_code, name, total_pay}> }}
   * @throws {Error} if PAYSTUB_ROUTE_TO_HR_ is false (see guard comment below)
   */
  function sendAllTestPaystubEmails(actorEmail, periodId) {
    HealthMonitor.startExecution(MODULE);
    try {
      var actor = RBAC.resolveActor(actorEmail);
      RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_PREVIEW);
      RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.PAYROLL_PREVIEW);

      // Safe today only because sendPaystubEmail_ routes to HR while
      // PAYSTUB_ROUTE_TO_HR_ is true. The moment that flips to direct-send,
      // this same call would fire a real "Action Required" payout email —
      // with no ledger row behind it — straight at every designer, with no
      // confirm() anywhere in the path. Refuse outright instead, so
      // whoever flips the flag is forced to also revisit this function.
      if (!PAYSTUB_ROUTE_TO_HR_) {
        throw new Error('PayrollEngine.sendAllTestPaystubEmails: refusing — PAYSTUB_ROUTE_TO_HR_ is false, ' +
          'so this would send real "Action Required" paystub emails directly to every person with no ' +
          'payroll rows behind them. Use a real runPayrollRun() instead, or re-enable this tool deliberately.');
      }

      periodId = periodId || Identifiers.generateCurrentPeriodId();
      var asOfDate = periodId + '-01';

      var staffCache  = buildStaffCache_(asOfDate);
      var fxCache     = buildFxRateCache_();
      var hoursMap    = aggregateHours_(periodId);
      var personCodes = Object.keys(hoursMap);

      var sentCount = 0, skippedCount = 0, people = [];

      for (var i = 0; i < personCodes.length; i++) {
        if (i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
          Logger.warn('SEND_ALL_TEST_PAYSTUBS_PARTIAL', {
            module: MODULE, message: 'Stopping — quota limit approaching',
            processed: i, remaining: personCodes.length - i
          });
          break;
        }

        var personCode = personCodes[i];
        var staff = staffCache[personCode];
        if (!staff) { skippedCount++; continue; }

        var row = computePersonPay_(staff, personCode, hoursMap[personCode], fxCache);
        sendPaystubEmail_(staff, personCode, periodId, row);
        sentCount++;
        people.push({ person_code: personCode, name: staff.name, total_pay: row.total_pay });
      }

      return {
        sent:          true,
        period_id:     periodId,
        sent_count:    sentCount,
        skipped_count: skippedCount,
        people:        people
      };
    } finally {
      HealthMonitor.endExecution();
    }
  }

  // ============================================================
  // PUBLIC API
  // ============================================================
  return {
    /**
     * Run base pay (design + QC) for all staff in the period.
     * CEO only. Idempotent. Sends payout statement emails.
     * Run SEPARATELY from runBonusRun().
     */
    runPayrollRun: runPayrollRun,

    /**
     * Run supervisor bonus (INR 25 × supervised design hours).
     * CEO only. Idempotent. Run AFTER runPayrollRun().
     */
    runBonusRun: runBonusRun,

    /**
     * Staff member confirms their own payout statement for the period.
     * Called from portal by the staff member.
     */
    confirmPaystub: confirmPaystub,

    /**
     * CEO final approval — marks all CONFIRMED records as PROCESSED.
     * Only processes staff who have confirmed their payout statement.
     */
    approveAllPayroll: approveAllPayroll,

    /**
     * CEO/HR_ACCOUNTING preview trigger — computes base pay + supervisor
     * bonus (+ optional quarterly bonus) for a period and sends ONE
     * combined summary to the HR review recipient. No FACT write, no
     * per-consultant/per-supervisor email, fully repeatable.
     */
    previewPayoutStatement: previewPayoutStatement,

    /**
     * CEO/HR_ACCOUNTING on-demand check — fires a real paystub email for
     * every person with hours in the period, using their actual computed
     * pay. No FACT write, repeatable.
     */
    sendAllTestPaystubEmails: sendAllTestPaystubEmails,

    // Exposed 2026-07-23 (payroll-hardening effort, Phase 4 promotion
    // dry-run) — same precedent as QuarterlyBonusEngine.aggregateQuarterHours_
    // (see that file's public return object) — so a read-only dry-run tool
    // (AggregationFixDryRun.gs) can call the REAL hours-aggregation function
    // runPayrollRun() actually uses, not a reimplementation. Read-only by
    // construction: only calls DAL.readAll() (never appendRow/appendRows/
    // ensurePartition) — see this function's own body above.
    aggregateHours_: aggregateHours_,

    // Exposed 2026-09-11 (product-scoped supervisor bonus cutover) —
    // same precedent as aggregateHours_ above.
    aggregateHoursByAccount_: aggregateHoursByAccount_,

    // Exposed 2026-07-24 (Task 2, supervisor_code effective-dating) — same
    // precedent as aggregateHours_ above — so the Jest suite can test the
    // real date-filtering and supervisor-attribution logic runPayrollRun()/
    // runBonusRun() actually use, not a reimplementation. Both read-only.
    buildStaffCache_:         buildStaffCache_,
    buildJobToClientProductMap_: buildJobToClientProductMap_,
    buildSupervisorBonusMap_: buildSupervisorBonusMap_,
    buildSupervisorBonusMapByAccount_: buildSupervisorBonusMapByAccount_,
    filterUnexpectedBlockedPairs_: filterUnexpectedBlockedPairs_,

    // Exposed 2026-07-28 (Phase B1, payroll automation) — same
    // precedent as buildSupervisorBonusMap_ above, so the Jest suite
    // can test the real, flat PM bonus calculation runBonusRun()
    // actually uses, not a reimplementation.
    buildPmBonusMap_: buildPmBonusMap_,

    // Exposed 2026-08-26 (Payout Statement feature) — same precedent as
    // buildPmBonusMap_ above, so the Jest suite can test the real
    // per-person pay math both runPayrollRun() and previewPayoutStatement()
    // (Task 3) use, not a reimplementation. Pure — no DAL/Logger calls.
    computePersonPay_: computePersonPay_,

    // Exposed 2026-08-26 (Payout Statement feature) — same precedent as
    // computePersonPay_ above, so the Jest suite can test the real email
    // builder both previewPayoutStatement (Task 3) and the runPayrollRun/
    // runBonusRun commit-path wiring (Task 4) use.
    sendPayoutStatementSummary_: sendPayoutStatementSummary_,

    // Exposed 2026-09-14 (Aug-2026 bonus-adjustment correction) — so the
    // one-off migration script in src/12-migration/Aug2026BonusAdjustment.gs
    // can rebuild the summary and send the correction email after writing
    // correction rows, same precedent as every other function exposed above.
    refreshMartPayrollSummary_:   refreshMartPayrollSummary_,
    sendBonusAdjustmentEmail_:    sendBonusAdjustmentEmail_,

    /**
     * P2: Unlock a locked payroll period. CEO-only.
     */
    unlockPayrollPeriod: unlockPayrollPeriod,

    /**
     * P2: Check if a period is locked. Exposed for portal/tests.
     */
    isPeriodLocked: isPeriodLocked_
  };

}());

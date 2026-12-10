// ============================================================
// PayrollPeriodState.gs — BLC Nexus T10 Payroll
// src/10-payroll/PayrollPeriodState.gs
//
// Priority 2 (2026-12-10). READ-ONLY view of a payroll month's state in
// FACT_PAYROLL_LEDGER, shared by PayrollEngine (step 11: refuse runs on a
// locked period) and the supplemental-hours engine/handlers (reject late
// hours). Writes stay in PayrollEngine (the ledger's only writer).
//
//   getLock(periodId)              → { locked, at, by, reason }
//       Latest PAYROLL_PERIOD_LOCKED / PAYROLL_PERIOD_UNLOCKED row wins
//       (brief Piece 4). No rows → not locked.
//   getCalculatedPersons(periodId) → { PERSON_CODE: true } for everyone
//       with a PAYROLL_CALCULATED row this month.
// ============================================================

var PayrollPeriodState = (function () {

  var MODULE = 'PayrollPeriodState';
  var EVENTS = { LOCKED: 'PAYROLL_PERIOD_LOCKED', UNLOCKED: 'PAYROLL_PERIOD_UNLOCKED',
                 CALCULATED: 'PAYROLL_CALCULATED' };

  function rows_(periodId) {
    try {
      return DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, { callerModule: MODULE, periodId: periodId });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }
  }

  function isoOf_(v) {
    if (v instanceof Date) return v.toISOString();
    return String(v || '');
  }

  /**
   * @param {string} periodId  'YYYY-MM'
   * @param {Object[]=} rows   ledger rows already read (avoids a second read)
   * @returns {{ locked: boolean, at: string, by: string, reason: string }}
   */
  function getLock(periodId, rows) {
    rows = rows || rows_(periodId);
    var latest = null;
    for (var i = 0; i < rows.length; i++) {
      var t = String(rows[i].event_type || '').trim();
      if (t !== EVENTS.LOCKED && t !== EVENTS.UNLOCKED) continue;
      if (String(rows[i].period_id || '') !== periodId) continue;
      // Sheet order is append order; ISO timestamps break ties if a sort ever happens.
      if (!latest || isoOf_(rows[i].timestamp) >= isoOf_(latest.timestamp)) latest = rows[i];
    }
    if (!latest || String(latest.event_type).trim() !== EVENTS.LOCKED) {
      return { locked: false, at: latest ? isoOf_(latest.timestamp) : '', by: latest ? String(latest.actor_code || '') : '',
               reason: latest ? String(latest.notes || '') : '' };
    }
    return { locked: true, at: isoOf_(latest.timestamp), by: String(latest.actor_code || ''),
             reason: String(latest.notes || '') };
  }

  /** @returns {Object<string, boolean>} */
  function getCalculatedPersons(periodId, rows) {
    rows = rows || rows_(periodId);
    var out = {};
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i].event_type || '').trim() !== EVENTS.CALCULATED) continue;
      var pc = String(rows[i].person_code || '').trim().toUpperCase();
      if (pc) out[pc] = true;
    }
    return out;
  }

  /** Both at once — one ledger read. */
  function getState(periodId) {
    var rows = rows_(periodId);
    return { lock: getLock(periodId, rows), calculated: getCalculatedPersons(periodId, rows) };
  }

  return { EVENTS: EVENTS, getLock: getLock, getCalculatedPersons: getCalculatedPersons, getState: getState };

}());

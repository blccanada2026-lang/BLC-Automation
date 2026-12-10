// ============================================================
// PayrollLockPortal.gs — BLC Nexus T7 Portal
// src/07-portal/PayrollLockPortal.gs
//
// Priority 2 step 11 (2026-12-10) — CEO-only payroll period unlock.
// Separate file: Portal.gs is far past the A8 cap.
//
//   portal_getLockedPayrollPeriods(ptoken)               → locked months (last 6)
//   portal_unlockPayrollPeriod(ptoken, periodId, reason) → PayrollEngine.unlockPayrollPeriod
// ============================================================

/**
 * Locked payroll months among the last 6, newest first — the Leader
 * Dashboard shows "Unlock Payroll" only when there is one.
 * @returns {string} JSON [{ period_id, at, by }]
 */
function portal_getLockedPayrollPeriods(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_PERIOD_UNLOCK);
  var now = new Date(), out = [];
  for (var i = 0; i < 6; i++) {
    var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    var p = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM');
    var lock = PayrollPeriodState.getLock(p);
    if (lock.locked) out.push({ period_id: p, at: lock.at, by: lock.by });
  }
  return JSON.stringify(out);
}

/**
 * CEO-only: re-open a locked payroll month.
 * @returns {string} JSON { ok, period_id, message }
 */
function portal_unlockPayrollPeriod(ptoken, periodId, reason) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(PayrollEngine.unlockPayrollPeriod(email, periodId, reason || ''));
}

// ============================================================
// TimesheetConfirmationPortal.gs — BLC Nexus T7 Portal
// src/07-portal/TimesheetConfirmationPortal.gs
//
// Priority 1 (2026-12-09) — portal_* entry points for timesheet
// confirmation. Separate file because Portal.gs is far past the A8 cap.
// Top-level globals so google.script.run can call them; PortalView.html's
// TOKEN_RUN prepends ptoken to every call.
//
// Reads are synchronous (engine is read-only). Writes go through the queue
// (A3): PortalData.writeQueueItem → QueueProcessor.processQueue() →
// TimesheetConfirmationHandler. Before queueing, the SAME RBAC + validation
// checks run here so the user sees "hours changed — reload" at once instead
// of a queue item that silently fails; the handler re-checks before writing.
//
//   portal_getMyTimesheetForConfirmation(ptoken, periodId, personCode)
//   portal_confirmTimesheet(ptoken, payloadJson)
//   portal_disputeTimesheet(ptoken, payloadJson)
//   portal_getConfirmationDashboard(ptoken, periodId)   — CEO/HR tracker
//   portal_markClientSentToClient(ptoken, periodId, clientCode)  — lock
//   portal_unlockClientSent(ptoken, periodId, clientCode, reason) — CEO unlock
//
//   portal_sendTimesheetReminder(ptoken, periodId, personCode)  — CEO/HR, blank = all pending
// ============================================================

/**
 * One person's lines for a closed period, grouped by client, with status.
 * Own hours for every TIMESHEET_CONFIRM role; any person for CEO/HR.
 * @param {string} ptoken
 * @param {string} periodId    'YYYY-MMA'|'YYYY-MMB'; blank = most recent closed
 * @param {string} personCode  blank = self
 * @returns {string} JSON: engine.getDesignerTimesheet + { periods, can_act_for_others, self_code }
 */
function portal_getMyTimesheetForConfirmation(ptoken, periodId, personCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_CONFIRM);
  var target = TimesheetConfirmationHandler.resolveTarget(actor, personCode);   // throws if not allowed

  var pid = String(periodId || '').trim() || TimesheetConfirmationEngine.getDefaultPeriod();
  var out = TimesheetConfirmationEngine.getDesignerTimesheet(target.personCode, pid);
  out.periods            = TimesheetConfirmationEngine.getRecentPeriods(6);
  out.self_code          = String(actor.personCode || '').toUpperCase();
  out.on_behalf          = target.onBehalf;
  out.can_act_for_others = RBAC.getActionScope(actor, RBAC.ACTIONS.TIMESHEET_CONFIRM) === RBAC.SCOPES.ALL;
  return JSON.stringify(out);
}

/** @param {string} payloadJson { period_id, client_code, total_hours, entries_hash, person_code? } */
function portal_confirmTimesheet(ptoken, payloadJson) {
  return tsConfirmSubmit_(ptoken, payloadJson, 'CONFIRMED');
}

/** @param {string} payloadJson { period_id, client_code, total_hours, entries_hash, dispute_notes, person_code? } */
function portal_disputeTimesheet(ptoken, payloadJson) {
  return tsConfirmSubmit_(ptoken, payloadJson, 'DISPUTED');
}

/**
 * CEO/HR tracker: every person with hours in the period, by client.
 * Same gate as client-timesheet generation.
 * @returns {string} JSON: engine.getConfirmationStatus + { periods }
 */
function portal_getConfirmationDashboard(ptoken, periodId) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
  RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);

  var pid = String(periodId || '').trim() || TimesheetConfirmationEngine.getDefaultPeriod();
  var out = TimesheetConfirmationEngine.getConfirmationStatus(pid);
  out.periods = TimesheetConfirmationEngine.getRecentPeriods(6);
  return JSON.stringify(out);
}

/**
 * CEO/HR "Mark as Sent" — locks the client+period. Allowed before everyone
 * has confirmed (CTO 2026-12-09); the response says whether it was ready.
 * @returns {string} JSON: { ok, status|errors, ready, pending? }
 */
function portal_markClientSentToClient(ptoken, periodId, clientCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
  RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);

  var pid = String(periodId || '').trim();
  var cc  = String(clientCode || '').trim().toUpperCase();
  var v = TimesheetConfirmationEngine.validateMarkSent(pid, cc);
  if (!v.valid)          return JSON.stringify({ ok: false, errors: v.errors });
  if (v.already_locked)  return JSON.stringify({ ok: true, status: 'ALREADY_SENT', ready: v.ready });

  var queueId = tsQueueAndProcess_(Config.FORM_TYPES.TIMESHEET_CLIENT_SENT,
                                   { period_id: pid, client_code: cc }, email);
  var locked = !!TimesheetConfirmationEngine.getClientLock(cc, pid);
  return JSON.stringify(locked
    ? { ok: true, status: 'SENT_TO_CLIENT', ready: v.ready, queue_id: queueId }
    : { ok: true, pending: true, ready: v.ready, queue_id: queueId,
        message: 'Submitted — the tracker will show LOCKED within a few minutes.' });
}

/**
 * CEO-only: undo a mistaken "Mark as Sent" (TIMESHEET_UNLOCK_SENT).
 * @returns {string} JSON: { ok, status|errors, pending? }
 */
function portal_unlockClientSent(ptoken, periodId, clientCode, reason) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT);

  var pid = String(periodId || '').trim();
  var cc  = String(clientCode || '').trim().toUpperCase();
  if (!TimesheetConfirmationEngine.getClientLock(cc, pid)) {
    return JSON.stringify({ ok: false, errors: [cc + ' / ' + pid + ' is not marked as sent'] });
  }
  var queueId = tsQueueAndProcess_(Config.FORM_TYPES.TIMESHEET_CLIENT_UNLOCK,
                                   { period_id: pid, client_code: cc, reason: String(reason || '').trim() }, email);
  var stillLocked = !!TimesheetConfirmationEngine.getClientLock(cc, pid);
  return JSON.stringify(stillLocked
    ? { ok: true, pending: true, queue_id: queueId, message: 'Submitted — the tracker will show it unlocked within a few minutes.' }
    : { ok: true, status: 'UNLOCKED', queue_id: queueId });
}

/**
 * CEO/HR "Send reminder" (one person) / "Remind all pending" (personCode blank).
 * DEV logs instead of emailing (see TimesheetConfirmationNotifier).
 * @returns {string} JSON: { ok, sent, skipped_no_contact, errors, dev_logged }
 */
function portal_sendTimesheetReminder(ptoken, periodId, personCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
  RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
  var pid = String(periodId || '').trim() || TimesheetConfirmationEngine.getDefaultPeriod();
  var r = TimesheetConfirmationNotifier.sendManual(actor, pid, personCode);
  return JSON.stringify({ ok: true, sent: r.sent, skipped_no_contact: r.skipped_no_contact,
                          errors: r.errors, dev_logged: r.dev_logged, partial: r.partial });
}

// ── private helpers ─────────────────────────────────────────

function tsConfirmSubmit_(ptoken, payloadJson, action) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_CONFIRM);

  var p;
  try { p = JSON.parse(payloadJson || '{}'); }
  catch (e) { throw new Error('portal timesheet confirmation: invalid JSON payload.'); }
  var target = TimesheetConfirmationHandler.resolveTarget(actor, p.person_code);

  var payload = {
    period_id:     String(p.period_id || '').trim(),
    client_code:   String(p.client_code || '').trim().toUpperCase(),
    person_code:   target.personCode,
    action:        action,
    total_hours:   Number(p.total_hours),
    entries_hash:  String(p.entries_hash || ''),
    dispute_notes: action === 'DISPUTED' ? String(p.dispute_notes || '').trim() : ''
  };
  var v = TimesheetConfirmationEngine.validateSubmission(payload);
  if (!v.valid) return JSON.stringify({ ok: false, errors: v.errors });

  var queueId = tsQueueAndProcess_(Config.FORM_TYPES.TIMESHEET_CONFIRM, payload, email);

  var latest = TimesheetConfirmationEngine.getLatestConfirmation(target.personCode, payload.period_id, payload.client_code);
  var done = latest && String(latest.action).trim() === action &&
             String(latest.entries_hash || '') === v.current.hash;
  return JSON.stringify(done
    ? { ok: true, status: action, queue_id: queueId }
    : { ok: true, pending: true, queue_id: queueId,
        message: 'Submitted — it will show as ' + action.toLowerCase() + ' within a few minutes.' });
}

// Same path as portal_submitAction: queue row, then drain the queue now so
// the result is usually visible immediately. A busy lock just leaves the
// item for the next trigger run.
function tsQueueAndProcess_(formType, payload, email) {
  var queueId = PortalData.writeQueueItem(formType, JSON.stringify(payload), email);
  try {
    QueueProcessor.processQueue();
  } catch (e) {
    Logger.warn('PORTAL_PROCESS_QUEUE_FAILED', { module: 'TimesheetConfirmationPortal',
      message: 'Immediate processQueue() failed — item remains queued', queue_id: queueId, error: e.message });
  }
  return queueId;
}

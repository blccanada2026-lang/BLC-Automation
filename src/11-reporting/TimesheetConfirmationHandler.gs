// ============================================================
// TimesheetConfirmationHandler.gs — BLC Nexus T11 Reporting
// src/11-reporting/TimesheetConfirmationHandler.gs
//
// LOAD ORDER: T11, after TimesheetConfirmationEngine.gs.
// DEPENDENCIES: Config, Identifiers (T0), DAL (T1), RBAC (T2), Logger (T3),
//               ValidationEngine (T4), QueueProcessor (T5),
//               TimesheetConfirmationEngine (T11)
//
// Priority 1 (2026-12-09). Two queue form types:
//
//   TIMESHEET_CONFIRM      → handle()          — CONFIRMED / DISPUTED row
//   TIMESHEET_CLIENT_SENT  → handleMarkSent()  — SENT_TO_CLIENT lock row
//   TIMESHEET_CLIENT_UNLOCK → handleUnlock()   — UNLOCK_SENT row (CEO only,
//                                                 TIMESHEET_UNLOCK_SENT, 2026-12-10)
//
// Writes ONLY FACT_TIMESHEET_CONFIRMATIONS (append-only), in the partition
// of the CONFIRMED period's month (TimesheetConfirmationEngine.partitionOf).
//
// RBAC (CTO-approved 2026-12-09):
//   TIMESHEET_CONFIRM — DESIGNER/QC/TEAM_LEAD/PM: own hours only;
//     CEO/HR_ACCOUNTING: anyone (confirmed_on_behalf = TRUE when the
//     target is not the actor). Scope comes from RBAC.getActionScope, NOT
//     the role's general scope (PM is ALL there, TL is TEAM).
//   Mark as Sent — TIMESHEET_GENERATE + enforceFinancialAccess, the same
//     gate as client-timesheet generation.
//
// Business rejections (stale hours, period not closed, no hours) RETURN
// { success:false, errors } without writing — a throw would be retried and
// dead-lettered for something retrying can never fix. The portal runs the
// same checks synchronously before queueing, so this is the race backstop.
// RBAC denials and malformed payloads throw, as in every other handler.
// ============================================================

var TimesheetConfirmationHandler = (function () {

  var MODULE = 'TimesheetConfirmationHandler';

  var CONFIRM_SCHEMA = {
    period_id:     { type: 'string', required: true,  maxLength: 8,    label: 'Period' },
    client_code:   { type: 'string', required: true,  maxLength: 50,   label: 'Client' },
    person_code:   { type: 'string', required: false, maxLength: 20,   label: 'Person' },
    action:        { type: 'string', required: true,  allowedValues: ['CONFIRMED', 'DISPUTED'], label: 'Action' },
    total_hours:   { type: 'number', required: true,  min: 0, max: 10000, label: 'Total hours' },
    entries_hash:  { type: 'string', required: true,  maxLength: 20,   label: 'Entries hash' },
    dispute_notes: { type: 'string', required: false, maxLength: 1000, label: 'Dispute notes' }
  };

  var SENT_SCHEMA = {
    period_id:   { type: 'string', required: true, maxLength: 8,  label: 'Period' },
    client_code: { type: 'string', required: true, maxLength: 50, label: 'Client' }
  };

  var UNLOCK_SCHEMA = {
    period_id:   { type: 'string', required: true,  maxLength: 8,   label: 'Period' },
    client_code: { type: 'string', required: true,  maxLength: 50,  label: 'Client' },
    reason:      { type: 'string', required: false, maxLength: 500, label: 'Reason' }
  };

  function table_() { return Config.TABLES.FACT_TIMESHEET_CONFIRMATIONS; }

  function parse_(queueItem) {
    try { return JSON.parse(queueItem.payload_json || '{}'); }
    catch (e) { throw new Error(MODULE + ': invalid JSON in payload_json: ' + e.message); }
  }

  // Reads the CONFIRMED period's partition — not the current month — so a
  // 12B item replayed in January still finds its own earlier write.
  function isDuplicate_(idempotencyKey, partition) {
    try {
      return DAL.readWhere(table_(), { idempotency_key: idempotencyKey },
                           { callerModule: MODULE, periodId: partition }).length > 0;
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return false;
      throw e;
    }
  }

  /**
   * Whose hours this actor is acting on. Own code unless person_code names
   * someone else, which needs TIMESHEET_CONFIRM scope ALL (CEO/HR only).
   * Leavers are deliberately NOT checked against the active roster.
   * @returns {{ personCode: string, onBehalf: boolean }}
   */
  function resolveTarget(actor, requestedCode) {
    var self   = String(actor.personCode || '').trim().toUpperCase();
    var target = String(requestedCode || '').trim().toUpperCase() || self;
    if (!target) throw new Error(MODULE + ': actor has no person_code');
    if (target === self) return { personCode: target, onBehalf: false };
    if (RBAC.getActionScope(actor, RBAC.ACTIONS.TIMESHEET_CONFIRM) !== RBAC.SCOPES.ALL) {
      Logger.warn('TIMESHEET_CONFIRM_ON_BEHALF_DENIED', { module: MODULE, actor: self, target: target, role: actor.role });
      throw new Error(MODULE + ': ' + (actor.role || 'this role') +
                      ' may only confirm their own timesheet (CEO/HR_ACCOUNTING may act on behalf).');
    }
    return { personCode: target, onBehalf: true };
  }

  function reject_(event, ctx, errors) {
    Logger.warn(event, Object.assign({ module: MODULE, errors: errors.join(' | ') }, ctx));
    return { success: false, errors: errors };
  }

  /**
   * TIMESHEET_CONFIRM — one CONFIRMED or DISPUTED row.
   * @param {Object} queueItem
   * @param {Object} actor  resolver-produced
   * @returns {{ success: boolean, status?: string, errors?: string[], event_id?: string }}
   */
  function handle(queueItem, actor) {
    RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_CONFIRM);   // R3 — first

    var queueId = queueItem.queue_id || '(unknown)';
    var clean   = ValidationEngine.validate(CONFIRM_SCHEMA, parse_(queueItem), { module: MODULE, actor: actor });
    var target  = resolveTarget(actor, clean.person_code);

    var periodId  = String(clean.period_id).trim();
    var partition = TimesheetConfirmationEngine.partitionOf(periodId);
    var clientCode = String(clean.client_code).trim().toUpperCase();
    var ctx = { queue_id: queueId, period_id: periodId, client_code: clientCode, person_code: target.personCode };

    var idemKey = Identifiers.buildIdempotencyKey('TIMESHEET_CONFIRM', queueId);
    if (isDuplicate_(idemKey, partition)) {
      Logger.warn('TIMESHEET_CONFIRM_DUPLICATE', Object.assign({ module: MODULE }, ctx));
      return { success: true, status: 'DUPLICATE' };
    }

    var sub = {
      person_code: target.personCode, period_id: periodId, client_code: clientCode,
      action: clean.action, total_hours: clean.total_hours, entries_hash: clean.entries_hash,
      dispute_notes: clean.dispute_notes || ''
    };
    var v = TimesheetConfirmationEngine.validateSubmission(sub);
    if (!v.valid) return reject_('TIMESHEET_CONFIRM_REJECTED', ctx, v.errors);

    // Re-confirming the same, unchanged lines is a no-op (brief: one
    // confirmation per person+period+client; dispute → confirm is allowed).
    var latest = TimesheetConfirmationEngine.getLatestConfirmation(target.personCode, periodId, clientCode);
    if (latest && sub.action === 'CONFIRMED' && String(latest.action).trim() === 'CONFIRMED' &&
        String(latest.entries_hash || '') === v.current.hash) {
      Logger.info('TIMESHEET_ALREADY_CONFIRMED', Object.assign({ module: MODULE }, ctx));
      return { success: true, status: 'ALREADY_CONFIRMED' };
    }

    var row = {
      event_id:            Identifiers.generateId(),
      period_id:           periodId,
      person_code:         target.personCode,
      client_code:         clientCode,
      action:              sub.action,
      total_hours:         v.current.total,
      entries_hash:        v.current.hash,
      dispute_notes:       sub.action === 'DISPUTED' ? String(sub.dispute_notes).trim() : '',
      created_at:          new Date().toISOString(),
      created_by:          String(actor.personCode || '').toUpperCase(),
      actor_role:          actor.role || '',
      confirmed_on_behalf: target.onBehalf ? 'TRUE' : 'FALSE',
      idempotency_key:     idemKey
    };
    DAL.ensurePartition(table_(), partition, MODULE);
    DAL.appendRow(table_(), row, { callerModule: MODULE, periodId: partition });

    Logger.info('TIMESHEET_' + sub.action, Object.assign({ module: MODULE, event_id: row.event_id,
      total_hours: row.total_hours, on_behalf: target.onBehalf, actor_code: row.created_by }, ctx));
    return { success: true, status: sub.action, event_id: row.event_id };
  }

  /**
   * TIMESHEET_CLIENT_SENT — CEO/HR marks a client+period sent to the
   * client. Writes one SENT_TO_CLIENT row (the lock). Allowed even when
   * not every person has confirmed; a second request is a no-op.
   */
  function handleMarkSent(queueItem, actor) {
    RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);   // R3 — first
    RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);

    var queueId    = queueItem.queue_id || '(unknown)';
    var clean      = ValidationEngine.validate(SENT_SCHEMA, parse_(queueItem), { module: MODULE, actor: actor });
    var periodId   = String(clean.period_id).trim();
    var clientCode = String(clean.client_code).trim().toUpperCase();
    var partition  = TimesheetConfirmationEngine.partitionOf(periodId);
    var ctx = { queue_id: queueId, period_id: periodId, client_code: clientCode };

    var idemKey = Identifiers.buildIdempotencyKey('TIMESHEET_CLIENT_SENT', queueId);
    if (isDuplicate_(idemKey, partition)) return { success: true, status: 'DUPLICATE' };

    var v = TimesheetConfirmationEngine.validateMarkSent(periodId, clientCode);
    if (!v.valid) return reject_('TIMESHEET_MARK_SENT_REJECTED', ctx, v.errors);
    if (v.already_locked) return { success: true, status: 'ALREADY_SENT' };

    var row = {
      event_id: Identifiers.generateId(), period_id: periodId, person_code: '', client_code: clientCode,
      action: TimesheetConfirmationEngine.ACTIONS.SENT_TO_CLIENT, total_hours: v.total_hours,
      entries_hash: '', dispute_notes: v.ready ? '' : 'Sent before all confirmations were in',
      created_at: new Date().toISOString(), created_by: String(actor.personCode || '').toUpperCase(),
      actor_role: actor.role || '', confirmed_on_behalf: 'FALSE', idempotency_key: idemKey
    };
    DAL.ensurePartition(table_(), partition, MODULE);
    DAL.appendRow(table_(), row, { callerModule: MODULE, periodId: partition });

    Logger.info('TIMESHEET_CLIENT_SENT', Object.assign({ module: MODULE, event_id: row.event_id,
      ready: v.ready, actor_code: row.created_by }, ctx));
    return { success: true, status: 'SENT_TO_CLIENT', ready: v.ready, event_id: row.event_id };
  }

  /**
   * TIMESHEET_CLIENT_UNLOCK — CEO undoes a mistaken Mark as Sent. Appends an
   * UNLOCK_SENT row (A5 — the SENT_TO_CLIENT row stays as history); the
   * latest lock/unlock row decides. Not locked → rejected, nothing written.
   */
  function handleUnlock(queueItem, actor) {
    RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT);   // R3 — first

    var queueId    = queueItem.queue_id || '(unknown)';
    var clean      = ValidationEngine.validate(UNLOCK_SCHEMA, parse_(queueItem), { module: MODULE, actor: actor });
    var periodId   = String(clean.period_id).trim();
    var clientCode = String(clean.client_code).trim().toUpperCase();
    var partition  = TimesheetConfirmationEngine.partitionOf(periodId);
    var ctx = { queue_id: queueId, period_id: periodId, client_code: clientCode };

    var idemKey = Identifiers.buildIdempotencyKey('TIMESHEET_CLIENT_UNLOCK', queueId);
    if (isDuplicate_(idemKey, partition)) return { success: true, status: 'DUPLICATE' };

    if (!TimesheetConfirmationEngine.getClientLock(clientCode, periodId)) {
      return reject_('TIMESHEET_UNLOCK_REJECTED', ctx, [clientCode + ' / ' + periodId + ' is not marked as sent']);
    }

    var row = {
      event_id: Identifiers.generateId(), period_id: periodId, person_code: '', client_code: clientCode,
      action: TimesheetConfirmationEngine.ACTIONS.UNLOCK_SENT, total_hours: '', entries_hash: '',
      dispute_notes: String(clean.reason || '').trim(),
      created_at: new Date().toISOString(), created_by: String(actor.personCode || '').toUpperCase(),
      actor_role: actor.role || '', confirmed_on_behalf: 'FALSE', idempotency_key: idemKey
    };
    DAL.ensurePartition(table_(), partition, MODULE);
    DAL.appendRow(table_(), row, { callerModule: MODULE, periodId: partition });

    Logger.info('TIMESHEET_CLIENT_UNLOCKED', Object.assign({ module: MODULE, event_id: row.event_id,
      actor_code: row.created_by, reason: row.dispute_notes }, ctx));
    return { success: true, status: 'UNLOCKED', event_id: row.event_id };
  }

  (function register_() {
    try {
      QueueProcessor.registerHandler(Config.FORM_TYPES.TIMESHEET_CONFIRM,     handle);
      QueueProcessor.registerHandler(Config.FORM_TYPES.TIMESHEET_CLIENT_SENT, handleMarkSent);
      QueueProcessor.registerHandler(Config.FORM_TYPES.TIMESHEET_CLIENT_UNLOCK, handleUnlock);
    } catch (e) {
      console.log('[TimesheetConfirmationHandler REGISTRATION FAILED] ' + e.message);
    }
  }());

  return {
    handle:          handle,
    handleMarkSent:  handleMarkSent,
    handleUnlock:    handleUnlock,
    resolveTarget:   resolveTarget,
    CONFIRM_SCHEMA:  CONFIRM_SCHEMA
  };

}());

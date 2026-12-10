// ============================================================
// SupplementalHoursApprovalHandler.gs — BLC Nexus T10 Payroll
// src/10-payroll/SupplementalHoursApprovalHandler.gs
//
// LOAD ORDER: T10, after SupplementalHoursEngine.gs.
// DEPENDENCIES: Config, Identifiers (T0), DAL (T1), RBAC (T2), Logger,
//               HealthMonitor (T3), ValidationEngine (T4), QueueProcessor (T5),
//               SupplementalHoursEngine, PayrollPeriodState (T10)
//
// Priority 2 step 3 (2026-12-10). Queue form type SUPPLEMENTAL_HOURS_DECISION.
// Payload: { decision: 'APPROVED'|'REJECTED', approval_notes?,
//            items: [ { event_id, period_id } ] }   (1–100 items, ALL in the
//            same month — one partition, one write, so a retry can't skip any)
//
// Appends one APPROVED / REJECTED row per item to FACT_SUPPLEMENTAL_HOURS
// (A5 — the PENDING_APPROVAL row is never touched), ref_event_id = the entry,
// in the entry's own partition. Entry fields are copied so the decision row
// reads on its own.
//
// RBAC: SUPPLEMENTAL_HOURS_APPROVE first (R3) — CEO + HR_ACCOUNTING only.
// Per item, an entry that is not pending, belongs to the approver, sits in a
// locked month, or (for APPROVED) whose person is already paid this month is
// skipped with a reason; the rest are applied. Nothing valid → success:false.
// ============================================================

var SupplementalHoursApprovalHandler = (function () {

  var MODULE    = 'SupplementalHoursApprovalHandler';
  var MAX_ITEMS = 100;

  var DECISION_SCHEMA = {
    decision:       { type: 'string', required: true,  allowedValues: ['APPROVED', 'REJECTED'], label: 'Decision' },
    approval_notes: { type: 'string', required: false, maxLength: 500, label: 'Reason' }
  };
  var ITEM_SCHEMA = {
    event_id:  { type: 'string', required: true, maxLength: 60, label: 'Entry id' },
    period_id: { type: 'string', required: true, minLength: 7, maxLength: 7, pattern: /^\d{4}-\d{2}$/, label: 'Period' }
  };

  function table_() { return Config.TABLES.FACT_SUPPLEMENTAL_HOURS; }

  function parse_(queueItem) {
    try { return JSON.parse(queueItem.payload_json || '{}'); }
    catch (e) { throw new Error(MODULE + ': invalid JSON in payload_json: ' + e.message); }
  }

  function keyOf_(queueId, eventId) {
    return Identifiers.buildIdempotencyKey('SUPPLEMENTAL_DECISION', queueId, eventId);
  }

  /**
   * Checks every item; shared with the portal. Returns which can be applied.
   * @returns {{ decision, notes, ok: Object[] (entries), skipped: {event_id, errors}[] }}
   */
  function checkDecisions(actor, payload) {
    var head  = ValidationEngine.validate(DECISION_SCHEMA, payload || {}, { module: MODULE, actor: actor });
    var items = payload && payload.items;
    if (!Array.isArray(items) || items.length === 0) throw new Error(MODULE + ': items must be a non-empty list');
    if (items.length > MAX_ITEMS) throw new Error(MODULE + ': at most ' + MAX_ITEMS + ' items at once');

    var entriesByPeriod = {}, stateByPeriod = {}, ok = [], skipped = [], seen = {};
    for (var i = 0; i < items.length; i++) {
      if (i > 0 && i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
        throw new Error(MODULE + ': quota limit approaching — decide fewer entries at once');
      }
      var it = ValidationEngine.validate(ITEM_SCHEMA, items[i], { module: MODULE, actor: actor });
      var id = String(it.event_id).trim(), p = String(it.period_id).trim();
      if (p !== String(items[0].period_id).trim()) {
        throw new Error(MODULE + ': all items in one decision must be in the same month — decide ' + p + ' separately');
      }
      if (seen[id]) continue;
      seen[id] = true;
      if (!entriesByPeriod[p]) {
        entriesByPeriod[p] = {};
        SupplementalHoursEngine.getEntries(p).forEach(function (e) { entriesByPeriod[p][e.event_id] = e; });
        stateByPeriod[p] = PayrollPeriodState.getState(p);
      }
      var entry = entriesByPeriod[p][id] || null;
      var v = SupplementalHoursEngine.validateDecision(entry, head.decision, actor, stateByPeriod[p]);
      if (v.valid) ok.push(entry); else skipped.push({ event_id: id, errors: v.errors });
    }
    return { decision: head.decision, notes: String(head.approval_notes || '').trim(), ok: ok, skipped: skipped };
  }

  /**
   * SUPPLEMENTAL_HOURS_DECISION — approve or reject one or more entries.
   * @returns {{ success: boolean, status?: string, applied?: string[], skipped?: Object[], errors?: string[] }}
   */
  function handle(queueItem, actor) {
    RBAC.enforcePermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_APPROVE);   // R3 — first

    var queueId = queueItem.queue_id || '(unknown)';
    var payload = parse_(queueItem);
    var ctx = { module: MODULE, queue_id: queueId, actor_code: actor.personCode };

    // Idempotency (D1): the first item's key marks the whole queue item.
    var first = payload.items && payload.items[0];
    if (first && /^\d{4}-\d{2}$/.test(String(first.period_id || ''))) {
      try {
        if (DAL.readWhere(table_(), { idempotency_key: keyOf_(queueId, String(first.event_id || '').trim()) },
                          { callerModule: MODULE, periodId: String(first.period_id) }).length > 0) {
          Logger.warn('SUPPLEMENTAL_DECISION_DUPLICATE', ctx);
          return { success: true, status: 'DUPLICATE' };
        }
      } catch (e) { if (e.code !== 'SHEET_NOT_FOUND') throw e; }
    }

    var c = checkDecisions(actor, payload);
    if (c.ok.length === 0) {
      var errs = c.skipped.map(function (s) { return s.event_id + ': ' + s.errors.join('; '); });
      Logger.warn('SUPPLEMENTAL_DECISION_REJECTED', Object.assign({ errors: errs.join(' | ') }, ctx));
      return { success: false, errors: errs, skipped: c.skipped };
    }

    var now = new Date().toISOString(), self = String(actor.personCode || '').toUpperCase();
    var byPartition = {};
    c.ok.forEach(function (e) {
      (byPartition[e.period_id] = byPartition[e.period_id] || []).push({
        event_id: Identifiers.generateId(), period_id: e.period_id, person_code: e.person_code,
        category: e.category, hours: e.hours, work_date: e.work_date, client_code: e.client_code,
        billable: e.billable ? 'TRUE' : 'FALSE', notes: e.notes,
        status: c.decision, submitted_by: e.submitted_by, approved_by: self, approval_notes: c.notes,
        created_at: now, actor_role: actor.role || '', idempotency_key: keyOf_(queueId, e.event_id),
        ref_event_id: e.event_id
      });
    });
    // Write the first item's partition first so its idempotency key is the
    // first thing a retry finds.
    var firstP = String(first.period_id), parts = Object.keys(byPartition).sort(function (a, b) {
      return a === firstP ? -1 : b === firstP ? 1 : 0;
    });
    parts.forEach(function (p) {
      DAL.ensurePartition(table_(), p, MODULE);
      DAL.appendRows(table_(), byPartition[p], { callerModule: MODULE, periodId: p });
    });

    var applied = c.ok.map(function (e) { return e.event_id; });
    Logger.info('SUPPLEMENTAL_' + c.decision, Object.assign({ applied: applied.join(','),
      skipped: c.skipped.length, reason: c.notes }, ctx));
    return { success: true, status: c.decision, applied: applied, skipped: c.skipped };
  }

  (function register_() {
    try {
      QueueProcessor.registerHandler(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_DECISION, handle);
    } catch (e) {
      console.log('[SupplementalHoursApprovalHandler REGISTRATION FAILED] ' + e.message);
    }
  }());

  return { handle: handle, checkDecisions: checkDecisions, MAX_ITEMS: MAX_ITEMS };

}());

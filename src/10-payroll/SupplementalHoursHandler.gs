// ============================================================
// SupplementalHoursHandler.gs — BLC Nexus T10 Payroll
// src/10-payroll/SupplementalHoursHandler.gs
//
// LOAD ORDER: T10, after SupplementalHoursEngine.gs.
// DEPENDENCIES: Config, Identifiers (T0), DAL (T1), RBAC (T2), Logger,
//               HealthMonitor (T3), ValidationEngine (T4), QueueProcessor (T5),
//               SupplementalHoursEngine, PayrollPeriodState (T10)
//
// Priority 2 step 2 (2026-12-10). Queue form type SUPPLEMENTAL_HOURS_SUBMIT.
// Payload: { entries: [ { person_code, category, hours, work_date,
//                         client_code?, billable?, notes } ] }  (1–50 entries,
//          ALL in the same month — bulk mode is "many entries for one
//          period" per the brief. One month = one partition = one write, so a
//          retry after a partial failure can never skip unwritten entries.)
//
// Writes one PENDING_APPROVAL row per entry to FACT_SUPPLEMENTAL_HOURS, in
// the partition of the entry's work month. ALL-OR-NOTHING: if any entry is
// invalid nothing is written, so a TL never has to work out which half of a
// batch went in. The portal runs the same checks before queueing.
//
// RBAC: SUPPLEMENTAL_HOURS_SUBMIT first (R3). Scope per entry (decision 11):
//   TEAM_LEAD → staff whose supervisor_code on work_date is the TL (not self)
//   PM / CEO / HR_ACCOUNTING → anyone on the roster that day
// A scope violation THROWS (an RBAC denial, like every handler); business
// rejections (locked month, bad category…) RETURN { success:false } so they
// are not retried and dead-lettered.
// ============================================================

var SupplementalHoursHandler = (function () {

  var MODULE      = 'SupplementalHoursHandler';
  var MAX_ENTRIES = 50;

  var ENTRY_SCHEMA = {
    person_code: { type: 'string',  required: true,  maxLength: 20,   label: 'Staff member' },
    category:    { type: 'string',  required: true,  maxLength: 20,   label: 'Category' },
    hours:       { type: 'number',  required: true,  min: 0.01, max: 24, label: 'Hours' },
    work_date:   { type: 'string',  required: true,  minLength: 10, maxLength: 10,
                   pattern: /^\d{4}-\d{2}-\d{2}$/, label: 'Work date (YYYY-MM-DD)' },
    client_code: { type: 'string',  required: false, maxLength: 50,   label: 'Client' },
    billable:    { type: 'boolean', required: false, label: 'Billable' },
    notes:       { type: 'string',  required: true,  maxLength: 500,  label: 'Notes' }
  };

  function table_() { return Config.TABLES.FACT_SUPPLEMENTAL_HOURS; }

  function parse_(queueItem) {
    try { return JSON.parse(queueItem.payload_json || '{}'); }
    catch (e) { throw new Error(MODULE + ': invalid JSON in payload_json: ' + e.message); }
  }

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
   * Shape + scope + business checks for a whole batch. Shared with the
   * portal (pre-queue) so the TL sees errors at once.
   * Throws on RBAC scope violations; returns per-entry business errors.
   * @returns {{ valid: boolean, errors: string[], entries: Object[] }}
   */
  function checkBatch(actor, payload, now) {
    var list = payload && payload.entries;
    if (!Array.isArray(list) || list.length === 0) throw new Error(MODULE + ': entries must be a non-empty list');
    if (list.length > MAX_ENTRIES) throw new Error(MODULE + ': at most ' + MAX_ENTRIES + ' entries per submission');

    var errors = [], clean = [], stateCache = {};
    for (var i = 0; i < list.length; i++) {
      if (i > 0 && i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
        throw new Error(MODULE + ': quota limit approaching — submit fewer entries at once');
      }
      var shaped = ValidationEngine.validate(ENTRY_SCHEMA, list[i], { module: MODULE, actor: actor });
      var label  = 'Entry ' + (i + 1) + ' (' + String(shaped.person_code || '').toUpperCase() + ' ' + shaped.work_date + ')';

      var scope = SupplementalHoursEngine.canSubmitFor(actor, shaped.person_code, shaped.work_date);
      if (!scope.ok) {
        Logger.warn('SUPPLEMENTAL_SCOPE_DENIED', { module: MODULE, actor: actor.personCode, role: actor.role,
                                                    person_code: shaped.person_code, reason: scope.error });
        throw new Error(MODULE + ': ' + label + ': ' + scope.error);
      }

      var month = SupplementalHoursEngine.periodOf(shaped.work_date);
      if (i > 0 && month && clean[0].period_id && month !== clean[0].period_id) {
        throw new Error(MODULE + ': all entries in one submission must be in the same month (' + clean[0].period_id +
                        ') — submit ' + month + ' separately');
      }
      var v = SupplementalHoursEngine.validateSubmission(shaped, now, stateCache);
      v.errors.forEach(function (e) { errors.push(label + ': ' + e); });
      clean.push(v.clean);
    }
    return { valid: errors.length === 0, errors: errors, entries: clean };
  }

  /**
   * SUPPLEMENTAL_HOURS_SUBMIT — one PENDING_APPROVAL row per entry.
   * @returns {{ success: boolean, status?: string, event_ids?: string[], errors?: string[] }}
   */
  function handle(queueItem, actor) {
    RBAC.enforcePermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT);   // R3 — first

    var queueId = queueItem.queue_id || '(unknown)';
    var payload = parse_(queueItem);
    var ctx = { module: MODULE, queue_id: queueId, actor_code: actor.personCode };

    // Idempotency (D1): key per entry; the first entry's key marks the batch.
    var firstPeriod = SupplementalHoursEngine.periodOf(payload.entries && payload.entries[0] && payload.entries[0].work_date);
    var keyOf = function (i) { return Identifiers.buildIdempotencyKey('SUPPLEMENTAL_SUBMIT', queueId, String(i)); };
    if (firstPeriod && isDuplicate_(keyOf(0), firstPeriod)) {
      Logger.warn('SUPPLEMENTAL_SUBMIT_DUPLICATE', ctx);
      return { success: true, status: 'DUPLICATE' };
    }

    var batch = checkBatch(actor, payload);
    if (!batch.valid) {
      Logger.warn('SUPPLEMENTAL_SUBMIT_REJECTED', Object.assign({ errors: batch.errors.join(' | ') }, ctx));
      return { success: false, errors: batch.errors };
    }

    var now = new Date().toISOString(), self = String(actor.personCode || '').toUpperCase();
    var byPartition = {}, ids = [];
    batch.entries.forEach(function (e, i) {
      var row = {
        event_id: Identifiers.generateId(), period_id: e.period_id, person_code: e.person_code,
        category: e.category, hours: e.hours, work_date: e.work_date, client_code: e.client_code,
        billable: e.billable ? 'TRUE' : 'FALSE', notes: e.notes,
        status: SupplementalHoursEngine.STATUS.PENDING, submitted_by: self, approved_by: '', approval_notes: '',
        created_at: now, actor_role: actor.role || '', idempotency_key: keyOf(i), ref_event_id: ''
      };
      (byPartition[e.period_id] = byPartition[e.period_id] || []).push(row);
      ids.push(row.event_id);
    });

    Object.keys(byPartition).forEach(function (p) {
      DAL.ensurePartition(table_(), p, MODULE);
      DAL.appendRows(table_(), byPartition[p], { callerModule: MODULE, periodId: p });   // P2 — one call per month
    });

    Logger.info('SUPPLEMENTAL_SUBMITTED', Object.assign({ entries: ids.length, event_ids: ids.join(',') }, ctx));
    return { success: true, status: 'SUBMITTED', event_ids: ids };
  }

  (function register_() {
    try {
      QueueProcessor.registerHandler(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_SUBMIT, handle);
    } catch (e) {
      console.log('[SupplementalHoursHandler REGISTRATION FAILED] ' + e.message);
    }
  }());

  return { handle: handle, checkBatch: checkBatch, ENTRY_SCHEMA: ENTRY_SCHEMA, MAX_ENTRIES: MAX_ENTRIES };

}());

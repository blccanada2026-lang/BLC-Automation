// ============================================================
// SupplementalHoursPortal.gs — BLC Nexus T7 Portal
// src/07-portal/SupplementalHoursPortal.gs
//
// Priority 2 step 5 (2026-12-10) — portal_* entry points for supplemental
// hours. Separate file: Portal.gs is far past the A8 cap. Top-level
// globals so google.script.run can call them; PortalView.html's TOKEN_RUN
// prepends ptoken to every call.
//
// Reads are synchronous (SupplementalHoursEngine is read-only). Writes go
// through the queue (A3): PortalData.writeQueueItem → processQueue() →
// SupplementalHoursHandler / SupplementalHoursApprovalHandler. The SAME
// checks run here first, so the user sees "month is locked" at once; the
// handler re-checks before writing.
//
//   portal_getSupplementalForm(ptoken)                       — TL/PM/CEO/HR
//   portal_submitSupplementalHours(ptoken, payloadJson)      — TL/PM/CEO/HR
//   portal_getSupplementalApprovals(ptoken, periodId)        — CEO/HR
//   portal_approveSupplementalHours(ptoken, eventId, periodId?)
//   portal_rejectSupplementalHours(ptoken, eventId, reason, periodId?)
//   portal_bulkApproveSupplementalHours(ptoken, itemsJson)   — [{event_id, period_id}] or [event_id]
// ============================================================

/**
 * Data for the "Submit Supplemental Hours" form.
 * @returns {string} JSON { people, categories, clients, max_entries, max_hours, my_submissions, today }
 */
function portal_getSupplementalForm(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT);
  var today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return JSON.stringify({
    people:         SupplementalHoursEngine.getSubmittablePeople(actor, today),
    categories:     SupplementalHoursEngine.CATEGORIES,
    clients:        SupplementalHoursEngine.getActiveClients(),
    max_entries:    SupplementalHoursHandler.MAX_ENTRIES,
    max_hours:      SupplementalHoursEngine.MAX_HOURS_PER_ENTRY,
    my_submissions: SupplementalHoursEngine.getSubmittedBy(actor.personCode),
    today:          today
  });
}

/**
 * @param {string} payloadJson { entries: [ { person_code, category, hours, work_date, client_code?, billable?, notes } ] }
 *   All entries in one month.
 * @returns {string} JSON { ok, status|errors, event_ids?, pending?, message? }
 */
function portal_submitSupplementalHours(ptoken, payloadJson) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT);

  var payload;
  try { payload = JSON.parse(payloadJson || '{}'); }
  catch (e) { throw new Error('portal_submitSupplementalHours: invalid JSON payload.'); }
  var entries = (payload.entries || []).map(function (e) {
    return {
      person_code: String(e.person_code || '').trim().toUpperCase(),
      category:    String(e.category || '').trim().toUpperCase(),
      hours:       Number(e.hours),
      work_date:   String(e.work_date || '').trim(),
      client_code: String(e.client_code || '').trim().toUpperCase(),
      billable:    e.billable === true,
      notes:       String(e.notes || '').trim()
    };
  });

  var check;
  try { check = SupplementalHoursHandler.checkBatch(actor, { entries: entries }); }
  catch (e) { return JSON.stringify({ ok: false, errors: [e.message.replace(/^SupplementalHoursHandler: /, '')] }); }
  if (!check.valid) return JSON.stringify({ ok: false, errors: check.errors });

  var queueId = spQueueAndProcess_(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_SUBMIT, { entries: entries }, email);
  var written = spWritten_(Identifiers.buildIdempotencyKey('SUPPLEMENTAL_SUBMIT', queueId, '0'), check.entries[0].period_id);
  return JSON.stringify(written
    ? { ok: true, status: 'SUBMITTED', count: entries.length, queue_id: queueId }
    : { ok: true, pending: true, queue_id: queueId, message: 'Submitted — it will appear for approval within a few minutes.' });
}

/**
 * CEO/HR approvals panel: pending entries (blank period = this + last
 * month) and the month's dashboard.
 * @returns {string} JSON { pending, dashboard }
 */
function portal_getSupplementalApprovals(ptoken, periodId) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_APPROVE);
  var pid  = String(periodId || '').trim();
  var dash = SupplementalHoursEngine.getSupplementalDashboard(
    pid || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM'));
  return JSON.stringify({
    pending:   SupplementalHoursEngine.getPendingApprovals(pid),
    dashboard: dash,
    self_code: String(actor.personCode || '').toUpperCase()
  });
}

/** Approve one entry. periodId optional — found among this + last month's pending if blank. */
function portal_approveSupplementalHours(ptoken, eventId, periodId) {
  return spDecide_(ptoken, 'APPROVED', [{ event_id: eventId, period_id: periodId }], '');
}

/** Reject one entry with an optional reason. */
function portal_rejectSupplementalHours(ptoken, eventId, reason, periodId) {
  return spDecide_(ptoken, 'REJECTED', [{ event_id: eventId, period_id: periodId }], reason);
}

/**
 * Approve several entries. itemsJson: [{ event_id, period_id }] or [event_id].
 * One queue item per month (a decision batch must be one month).
 */
function portal_bulkApproveSupplementalHours(ptoken, itemsJson) {
  var items;
  try { items = JSON.parse(itemsJson || '[]'); }
  catch (e) { throw new Error('portal_bulkApproveSupplementalHours: invalid JSON.'); }
  items = (items || []).map(function (x) { return typeof x === 'string' ? { event_id: x } : x; });
  return spDecide_(ptoken, 'APPROVED', items, '');
}

// ── private helpers ─────────────────────────────────────────

function spDecide_(ptoken, decision, items, reason) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_APPROVE);

  // Fill in missing period_ids from the pending list.
  var pending = null, byMonth = {}, notFound = [];
  items.forEach(function (it) {
    var id = String(it.event_id || '').trim(), p = String(it.period_id || '').trim();
    if (!id) return;
    if (!p) {
      pending = pending || SupplementalHoursEngine.getPendingApprovals('');
      var hit = pending.filter(function (e) { return e.event_id === id; })[0];
      if (!hit) { notFound.push(id); return; }
      p = hit.period_id;
    }
    (byMonth[p] = byMonth[p] || []).push({ event_id: id, period_id: p });
  });

  var applied = [], skipped = notFound.map(function (id) { return { event_id: id, errors: ['Entry not found or no longer pending'] }; });
  var pendingQueue = false;
  Object.keys(byMonth).forEach(function (p) {
    var payload = { decision: decision, approval_notes: String(reason || '').trim(), items: byMonth[p] };
    var c;
    try { c = SupplementalHoursApprovalHandler.checkDecisions(actor, payload); }
    catch (e) { byMonth[p].forEach(function (it) { skipped.push({ event_id: it.event_id, errors: [e.message] }); }); return; }
    skipped = skipped.concat(c.skipped);
    if (c.ok.length === 0) return;
    payload.items = c.ok.map(function (e) { return { event_id: e.event_id, period_id: e.period_id }; });
    var queueId = spQueueAndProcess_(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_DECISION, payload, email);
    if (spWritten_(Identifiers.buildIdempotencyKey('SUPPLEMENTAL_DECISION', queueId, payload.items[0].event_id), p)) {
      applied = applied.concat(payload.items.map(function (i) { return i.event_id; }));
    } else {
      pendingQueue = true;
    }
  });

  var out = { ok: applied.length > 0 || pendingQueue, status: decision, applied: applied, skipped: skipped };
  if (pendingQueue) { out.pending = true; out.message = 'Submitted — the list will update within a few minutes.'; }
  if (!out.ok) out.errors = skipped.map(function (s) { return s.errors.join('; '); });
  return JSON.stringify(out);
}

function spWritten_(idempotencyKey, periodId) {
  try {
    return DAL.readWhere(Config.TABLES.FACT_SUPPLEMENTAL_HOURS, { idempotency_key: idempotencyKey },
                         { callerModule: 'SupplementalHoursPortal', periodId: periodId }).length > 0;
  } catch (e) {
    if (e.code === 'SHEET_NOT_FOUND') return false;
    throw e;
  }
}

// Same path as portal_submitAction: queue row, then drain the queue now so
// the result is usually visible at once. A busy lock leaves the item for the
// next trigger run.
function spQueueAndProcess_(formType, payload, email) {
  var queueId = PortalData.writeQueueItem(formType, JSON.stringify(payload), email);
  try {
    QueueProcessor.processQueue();
  } catch (e) {
    Logger.warn('PORTAL_PROCESS_QUEUE_FAILED', { module: 'SupplementalHoursPortal',
      message: 'Immediate processQueue() failed — item remains queued', queue_id: queueId, error: e.message });
  }
  return queueId;
}

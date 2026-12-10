// ============================================================
// Portal.gs — BLC Nexus T7 Portal
// src/07-portal/Portal.gs
//
// LOAD ORDER: T7. Loads after all T0–T6 files.
// DEPENDENCIES: Config (T0), Identifiers (T0), DAL (T1),
//               RBAC (T2), Logger (T3), QueueProcessor (T5),
//               PortalData (T7 — loads before this)
//
// ╔══════════════════════════════════════════════════════════╗
// ║  GAS Web App entry point.                               ║
// ║                                                         ║
// ║  doGet(e)              → serves PortalView.html         ║
// ║  portal_getViewData()  → called by google.script.run    ║
// ║  portal_submitAction() → submits to STG_PROCESSING_QUEUE║
// ║  portal_processQueue() → manual queue drain (dev only)  ║
// ╚══════════════════════════════════════════════════════════╝
//
// DEPLOY INSTRUCTIONS:
//   Extensions → Deploy → New Deployment → Web App
//   Execute as: Me (service account)
//   Who has access: Anyone within your Google Workspace domain
//
// ALL FUNCTIONS exposed to google.script.run must be top-level
// global functions — GAS does not expose IIFE module methods.
//
// ============================================================

// ============================================================
// doGet — Web App entry point
// ============================================================

/**
 * Entry point for the GAS Web App.
 * Serves PortalView.html with title and sandboxing set.
 * Does not pass data at render time — client JS calls
 * portal_getViewData() via google.script.run after load.
 *
 * @param {Object} e  GAS event object (unused but required by platform)
 * @returns {HtmlOutput}
 */
function doGet(e) {
  var page   = e && e.parameter && e.parameter.page   ? e.parameter.page   : '';
  var period = e && e.parameter && e.parameter.period ? e.parameter.period : '';

  if (page === 'rate-staff') {
    var preview   = e && e.parameter && e.parameter.preview ? e.parameter.preview : '';
    var raterCode  = e && e.parameter && e.parameter.rater  ? e.parameter.rater  : '';
    var raterToken = e && e.parameter && e.parameter.rtoken ? e.parameter.rtoken : '';
    var html      = HtmlService.createHtmlOutputFromFile('07-portal/QuarterlyRating');
    var content   = '<script>var INJECTED_PERIOD = '       + JSON.stringify(period)     + ';<\/script>\n'
                  + '<script>var INJECTED_PREVIEW_CODE = ' + JSON.stringify(preview)    + ';<\/script>\n'
                  + '<script>var INJECTED_RATER_CODE = '   + JSON.stringify(raterCode)  + ';<\/script>\n'
                  + '<script>var INJECTED_RATER_TOKEN = '  + JSON.stringify(raterToken) + ';<\/script>\n'
                  + html.getContent();
    return HtmlService.createHtmlOutput(content)
      .setTitle('BLC Quarterly Ratings')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  if (page === 'review-sop') {
    var uploadId    = e && e.parameter && e.parameter.uploadId ? e.parameter.uploadId : '';
    var reviewToken = e && e.parameter && e.parameter.token    ? e.parameter.token    : '';
    var reviewHtml  = HtmlService.createHtmlOutputFromFile('07-portal/ReviewSop');
    // Escape </script> sequences — this page is reached via an unauthenticated,
    // link-distributed URL (no login), so uploadId/token are attacker-controlled
    // and JSON.stringify alone does not escape '<'.
    var reviewContent =
        '<script>var INJECTED_UPLOAD_ID = ' + JSON.stringify(uploadId).replace(/</g, '\\u003c')    + ';<\/script>\n'
      + '<script>var INJECTED_TOKEN = '     + JSON.stringify(reviewToken).replace(/</g, '\\u003c') + ';<\/script>\n'
      + reviewHtml.getContent();
    return HtmlService.createHtmlOutput(reviewContent)
      .setTitle('BLC SOP Review')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  // B1: pass the capability token (if present) into the page so the
  // client can attach it to every server call.
  var portalToken = e && e.parameter && e.parameter.pt ? e.parameter.pt : '';
  var portalHtml  = HtmlService.createHtmlOutputFromFile('07-portal/PortalView');
  var portalContent =
      '<script>var INJECTED_PORTAL_TOKEN = ' + JSON.stringify(portalToken) + ';<\/script>\n'
    + portalHtml.getContent();
  return HtmlService.createHtmlOutput(portalContent)
    .setTitle('BLC Job Portal')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ============================================================
// portal_getViewData — main data fetch for the portal page
// ============================================================

/**
 * Returns all data needed to render the portal for the current user.
 * Called immediately after page load via google.script.run.
 *
 * @returns {string}  JSON-encoded view data. Shape:
 *   {
 *     actor:  { email, personCode, role, displayName, scope },
 *     jobs:   [ { job_number, client_code, job_type, product_code,
 *                 quantity, current_state, allocated_to, rework_cycle,
 *                 client_return_count, created_at, updated_at } ],
 *     stats:  { total, byState: { STATE: count } },
 *     perms:  { canCreateJob, canViewAll, isQcReviewer, isDesigner }
 *   }
 */
function portal_getViewData(ptoken) {
  // Wave 0 perf instrumentation (2026-08-09) — reuses HealthMonitor's
  // existing startExecution/endExecution pattern (already used by
  // QueueProcessor/BillingEngine/PayrollEngine), not new infrastructure.
  // Logs one EXECUTION_COMPLETE (duration_ms, api_calls) to _SYS_LOGS
  // per call — this is the single highest-traffic entry point (every
  // portal load hits it), the first place to get real "is it slow"
  // signal instead of guessing.
  HealthMonitor.startExecution('portal_getViewData');
  try {
    var email = PortalAuth.resolveEmail(ptoken);
    return PortalData.getViewData(email);
  } finally {
    HealthMonitor.endExecution();
  }
}

// portal_getViewDataWithEmail REMOVED (B1 fix).
// It trusted a client-typed email with no verification. Identity now
// comes from PortalAuth.resolveEmail(ptoken) — see PortalAuth.gs.

// ============================================================
// portal_submitAction — submits a job action to the queue
// ============================================================

/**
 * Submits a job action to STG_PROCESSING_QUEUE.
 * The queue processor picks it up on the next trigger run.
 * For dev convenience, also calls processQueue() immediately
 * so the result is visible when the page refreshes.
 *
 * @param {string} formType   Config.FORM_TYPES value (e.g. 'WORK_LOG')
 * @param {string} payloadJson  JSON-encoded payload for the handler
 * @returns {string}  JSON: { ok: true, queueId } on success
 * @throws {Error}  on validation failure or permission error
 */
function portal_submitAction(ptoken, formType, payloadJson) {
  var email = PortalAuth.resolveEmail(ptoken);

  Logger.info('PORTAL_ACTION_SUBMIT', {
    module:    'Portal',
    message:   'Portal action submitted',
    form_type: formType,
    actor:     email
  });

  var queueId = PortalData.writeQueueItem(formType, payloadJson, email);

  // Drain the queue immediately so the user sees the result on refresh.
  // Safe to call even if the trigger runs concurrently — QueueProcessor
  // uses a distributed lock to prevent double-processing.
  try {
    QueueProcessor.processQueue();
  } catch (e) {
    // Non-fatal — the item is queued; the trigger will process it.
    Logger.warn('PORTAL_PROCESS_QUEUE_FAILED', {
      module:   'Portal',
      message:  'Immediate processQueue() failed — item remains queued',
      queue_id: queueId,
      error:    e.message
    });
  }

  return JSON.stringify({ ok: true, queueId: queueId });
}

// ============================================================
// portal_createJob — synchronous create + optional assign
// ============================================================

/**
 * Creates a job and optionally assigns it to a designer in one call.
 * Calls handlers directly (no queue round-trip) so the job_number
 * is returned immediately to the client.
 *
 * @param {string} payloadJson   JSON: JOB_CREATE payload fields
 * @param {string} designerCode  person_code to assign (empty = skip assign)
 * @returns {string}  JSON: { ok: true, job_number }
 */
function portal_createJob(ptoken, payloadJson, designerCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);

  var payload;
  try { payload = JSON.parse(payloadJson); }
  catch (e) { throw new Error('portal_createJob: invalid JSON payload.'); }

  // Not a JOB_CREATE_SCHEMA field — ValidationEngine drops it from
  // JobCreateHandler's cleanPayload, so it never affects initial state
  // or VW_JOB_CURRENT_STATE.allocated_to (designerCode is applied via
  // the separate JobAssignHandler call below, as before). Embedded
  // here purely so JobCreateHandler's recent-content-duplicate guard
  // can tell two same-client/same-product/same-description submissions
  // apart when they're legitimately being split across different
  // designers (confirmed real pattern for some clients — 2026-08-05) —
  // designerCode is otherwise invisible to JobCreateHandler entirely,
  // since it's only ever used for the assign call, never part of this
  // payload.
  if (designerCode) payload._intended_designer = designerCode;

  var now      = new Date().toISOString();
  var queueId  = Identifiers.generateId();

  var createItem = {
    queue_id:        queueId,
    form_type:       'JOB_CREATE',
    submitter_email: email,
    status:          'PROCESSING',
    attempt_count:   1,
    payload_json:    JSON.stringify(payload),
    error_message:   '',
    created_at:      now,
    updated_at:      now
  };

  var jobNumber = JobCreateHandler.handle(createItem, actor);

  if (jobNumber && jobNumber !== 'DUPLICATE' && designerCode) {
    var assignItem = {
      queue_id:        Identifiers.generateId(),
      form_type:       'JOB_ALLOCATE',
      submitter_email: email,
      status:          'PROCESSING',
      attempt_count:   1,
      payload_json:    JSON.stringify({ job_number: jobNumber, designer_code: designerCode }),
      error_message:   '',
      created_at:      now,
      updated_at:      now
    };
    JobAssignHandler.handle(assignItem, actor);
  }

  return JSON.stringify({ ok: true, job_number: jobNumber || '' });
}

// ============================================================
// portal_processQueue — manual queue drain (dev helper)
// ============================================================

/**
 * Manually triggers a queue drain. Useful in development when the
 * time-based trigger hasn't fired yet.
 *
 * @returns {string}  JSON: { ok: true, message }
 */
function portal_processQueue(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.QUEUE_MODIFY);
  try {
    QueueProcessor.processQueue();
    return JSON.stringify({ ok: true, message: 'Queue processed.' });
  } catch (e) {
    return JSON.stringify({ ok: false, message: e.message });
  }
}

// ============================================================
// portal_getClients — returns active clients with their rates
// ============================================================

/**
 * Returns all active clients from DIM_CLIENT_MASTER enriched
 * with their flat hourly rate from DIM_CLIENT_RATES.
 *
 * @returns {string}  JSON array of client objects
 */
function portal_getClients(ptoken) {
  var email   = PortalAuth.resolveEmail(ptoken);
  var clients = ClientOnboarding.getClients(email);
  return JSON.stringify(clients);
}

// ============================================================
// portal_onboardClient — creates a new client + rate
// ============================================================

/**
 * Onboards a new client (writes DIM_CLIENT_MASTER + DIM_CLIENT_RATES).
 * Safe to call for existing clients — adds a new rate row.
 *
 * @param {string} payloadJson  JSON-encoded onboarding payload
 * @returns {string}  JSON: { ok: true, clientCode, isNew }
 */
function portal_onboardClient(ptoken, payloadJson) {
  var email   = PortalAuth.resolveEmail(ptoken);
  var payload;
  try {
    payload = JSON.parse(payloadJson);
  } catch (e) {
    throw new Error('portal_onboardClient: invalid JSON payload.');
  }
  var result = ClientOnboarding.onboardClient(email, payload);
  return JSON.stringify({ ok: true, clientCode: result.clientCode, isNew: result.isNew });
}

// ============================================================
// portal_bulkOnboardStaff — imports staff from STG_STAFF_IMPORT
// ============================================================

/**
 * Reads STG_STAFF_IMPORT and onboards every unprocessed row.
 * Status is written back to the sheet per row.
 * CEO + Admin only.
 *
 * @returns {string}  JSON: { total, created, skipped, errors, results[] }
 */
function portal_bulkOnboardStaff(ptoken) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = StaffOnboarding.bulkOnboardStaff(email);
  return JSON.stringify(result);
}

// ============================================================
// portal_getActiveDesigners — returns assignable staff (CEO/PM/TL)
// ============================================================

/**
 * Returns active DESIGNER and TEAM_LEAD staff for job assignment.
 * Requires JOB_ALLOCATE permission.
 * @returns {string}  JSON array of { personCode, name, role }
 */
function portal_getActiveDesigners(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(PortalData.getActiveDesigners(email));
}

// ============================================================
// portal_getQCReviewers — returns staff eligible to review QC
// (QC, QC_REVIEWER, TEAM_LEAD, PM, CEO) for the reassign modal
// ============================================================

/**
 * @returns {string}  JSON array of { personCode, name, role }
 */
function portal_getQCReviewers(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.JOB_ALLOCATE);
  var QC_ROLES = { QC: true, QC_REVIEWER: true, TEAM_LEAD: true, PM: true, CEO: true };
  try {
    var rows = DAL.readAll('DIM_STAFF_ROSTER', { callerModule: 'Portal' });
    var result = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (r.active !== false && r.active !== 'false' && QC_ROLES[r.role]) {
        result.push({ personCode: r.person_code, name: r.name || r.person_code, role: r.role });
      }
    }
    return JSON.stringify(result);
  } catch (e) {
    return JSON.stringify([]);
  }
}

// ============================================================
// portal_getClientList — returns active clients for job creation
// ============================================================

/**
 * Returns active client names and codes for the job creation dropdown.
 * Requires JOB_CREATE permission (CEO, PM, TEAM_LEAD).
 * @returns {string}  JSON array of { client_code, client_name }
 */
function portal_getClientList(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(PortalData.getClientList(email));
}

// ============================================================
// portal_getDesignersForClient — returns designers for a client
// ============================================================

/**
 * Returns designers assigned to a client via REF_ACCOUNT_DESIGNER_MAP.
 * Falls back to all active DESIGNERs if no mapping found.
 * Requires JOB_ALLOCATE permission.
 *
 * @param {string} clientCode
 * @returns {string}  JSON array of { personCode, name, role }
 */
function portal_getDesignersForClient(ptoken, clientCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(PortalData.getDesignersForClient(email, clientCode));
}

// ============================================================
// portal_getStaffList — returns all active staff (CEO/Admin)
// ============================================================

/**
 * Returns all active staff with contract + banking status.
 * Does NOT expose sensitive banking details.
 * @returns {string}  JSON array of staff summary objects
 */
function portal_getStaffList(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(StaffOnboarding.getStaffList(email));
}

// ============================================================
// portal_onboardStaff — onboards a new staff member
// ============================================================

/**
 * Onboards a new staff member. Writes DIM_STAFF_ROSTER + DIM_STAFF_BANKING.
 * @param {string} payloadJson  JSON-encoded onboarding payload
 * @returns {string}  JSON: { ok, personCode, isNew }
 */
function portal_onboardStaff(ptoken, payloadJson) {
  var email = PortalAuth.resolveEmail(ptoken);
  var payload;
  try {
    payload = JSON.parse(payloadJson);
  } catch (e) {
    throw new Error('portal_onboardStaff: invalid JSON payload.');
  }
  var result = StaffOnboarding.onboardStaff(email, payload);
  return JSON.stringify({ ok: true, personCode: result.personCode, isNew: result.isNew });
}

// ============================================================
// portal_generateContract — generates contractor agreement
// ============================================================

/**
 * Generates a Google Doc contractor agreement for a staff member.
 * @param {string} personCode
 * @param {string} optionsJson  JSON: { startDate, jurisdiction }
 * @returns {string}  JSON: { ok, contractId, docUrl, docTitle }
 */
function portal_generateContract(ptoken, personCode, optionsJson) {
  var email   = PortalAuth.resolveEmail(ptoken);
  var options = {};
  try {
    if (optionsJson) options = JSON.parse(optionsJson);
  } catch (e) { /* ignore */ }
  var result = StaffOnboarding.generateContract(email, personCode, options);
  return JSON.stringify({ ok: true, contractId: result.contractId,
                          docUrl: result.docUrl, docTitle: result.docTitle });
}

// ============================================================
// portal_getBankingDetails — CEO only: full banking record
// ============================================================

/**
 * Returns full OFX/banking details for a staff member.
 * CEO only.
 * @param {string} personCode
 * @returns {string}  JSON banking record or { ok: false }
 */
function portal_getBankingDetails(ptoken, personCode) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = StaffOnboarding.getBankingDetails(email, personCode);
  if (!result) return JSON.stringify({ ok: false, message: 'No banking details found.' });
  return JSON.stringify({ ok: true, banking: result });
}

// ============================================================
// portal_sendFeedbackRequests — CEO sends quarterly feedback emails
// ============================================================

/**
 * Creates the feedback form for the period (if needed) and sends
 * one email per active client with pre-filled links per designer.
 * CEO only.
 *
 * @param {string} periodId  e.g. '2026-06' (pass '' for current period)
 * @returns {string}  JSON: { period_id, quarter, emails_sent, designer_client_pairs }
 */
function portal_sendFeedbackRequests(ptoken, periodId, testEmail) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = ClientFeedback.sendFeedbackRequests(email, {
    periodId:  periodId  || '',
    testEmail: testEmail || null
  });
  return JSON.stringify(result);
}

// ============================================================
// portal_getFeedbackStatus — response counts for portal display
// ============================================================

/**
 * Returns how many feedback responses have been received for the period.
 * CEO/PM/TEAM_LEAD/ADMIN only (FEEDBACK_VIEW permission).
 *
 * @param {string} periodId  e.g. '2026-06' (pass '' for current period)
 * @returns {string}  JSON: { period_id, quarter, responses_received, per_designer[] }
 */
function portal_getFeedbackStatus(ptoken, periodId) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = ClientFeedback.getFeedbackStatus(
    email,
    periodId || Identifiers.generateCurrentPeriodId()
  );
  return JSON.stringify(result);
}

// ============================================================
// portal_getLeaderDashboard — team hours + payroll status
// ============================================================

/**
 * Returns team hours and payroll status for the current period.
 * Requires CEO / PM / TEAM_LEAD role.
 *
 * @returns {string}  JSON: { period_id, team_hours[], payroll_status[] }
 */
function portal_getLeaderDashboard(ptoken) {
  // Wave 0 perf instrumentation (2026-08-09) — see portal_getViewData's comment.
  HealthMonitor.startExecution('portal_getLeaderDashboard');
  try {
    var email = PortalAuth.resolveEmail(ptoken);
    return PortalData.getLeaderDashboard(email);
  } finally {
    HealthMonitor.endExecution();
  }
}

// ============================================================
// portal_getMyHours — personal work log summary for current period
// ============================================================

/**
 * Returns the caller's own work log entries for the current period.
 * Available to any role with WORK_LOG_SUBMIT permission.
 *
 * @returns {string}  JSON: { period_id, total_hours, entries[] }
 */
function portal_getMyHours(ptoken) {
  // Wave 0 perf instrumentation (2026-08-09) — see portal_getViewData's comment.
  HealthMonitor.startExecution('portal_getMyHours');
  try {
    var email = PortalAuth.resolveEmail(ptoken);
    return PortalData.getMyHours(email);
  } finally {
    HealthMonitor.endExecution();
  }
}

// ============================================================
// portal_getCEODashboard — CEO operational summary
// ============================================================

/**
 * Returns CEO-only operational dashboard data: job summary,
 * load balance, quality/error rates, QC backlog.
 * CEO only (PAYROLL_RUN + enforceFinancialAccess).
 *
 * @returns {string}  JSON: { period_id, job_summary, load_balance, quality_rates, qc_backlog }
 */
function portal_getCEODashboard(ptoken) {
  // Wave 0 perf instrumentation (2026-08-09) — see portal_getViewData's comment.
  HealthMonitor.startExecution('portal_getCEODashboard');
  try {
    var email = PortalAuth.resolveEmail(ptoken);
    return PortalData.getCEODashboard(email);
  } finally {
    HealthMonitor.endExecution();
  }
}

// ============================================================
// portal_sendCEOBriefing — CEO sends the daily briefing on demand
// ============================================================

/**
 * Triggers the CEO daily briefing email immediately.
 * CEO only (PAYROLL_RUN + enforceFinancialAccess).
 *
 * @returns {string}  JSON: { ok, sent_to, date }
 */
function portal_sendCEOBriefing(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
  RBAC.enforceFinancialAccess(actor);
  return JSON.stringify(CEODailyBriefing.run(false));
}

// ============================================================
// portal_generateTimesheetPdf — timesheet PDF for an arbitrary period
// ============================================================

/**
 * Generates a polished PDF timesheet for one client (or every active
 * client, if clientCode is blank) over an arbitrary date range.
 * CEO/HR_ACCOUNTING only (TIMESHEET_GENERATE + enforceFinancialAccess
 * — RBAC.gs's PERMISSION_MATRIX already grants TIMESHEET_GENERATE to
 * CEO/SYSTEM/HR_ACCOUNTING only, same as PAYROLL_PREVIEW/REPORT_GENERATE).
 *
 * @param {string} clientCode  Client code, or '' for every active client.
 * @param {string} startDate   'YYYY-MM-DD'
 * @param {string} endDate     'YYYY-MM-DD'
 * @returns {string}  JSON: { generated, truncated, remainingClients,
 *   results: Array<{driveUrl, entries, client, start_date, end_date, total_hours}> }
 */
function portal_generateTimesheetPdf(ptoken, clientCode, startDate, endDate) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
  RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);

  var cc = String(clientCode || '').trim();
  var outcome = cc
    ? { results: [generateTimesheetPdf(cc, startDate, endDate, email)].filter(Boolean), truncated: false, remainingClients: [] }
    : generateAllTimesheetPdfsForRange(startDate, endDate, email);

  return JSON.stringify({
    generated:        outcome.results.length,
    truncated:        outcome.truncated,
    remainingClients: outcome.remainingClients,
    results:          outcome.results
  });
}

// ============================================================
// portal_generateClientTimesheets — semi-monthly client timesheets, on demand
// ============================================================

/**
 * Generates the semi-monthly client timesheet (TIMESHEET_EXPORT tab) for
 * the given period, or the current half-month if blank. Runnable for any
 * past or current period, so a missed period can be caught up on demand.
 * CEO/HR_ACCOUNTING only (TIMESHEET_GENERATE + enforceFinancialAccess —
 * same scope as portal_generateTimesheetPdf; ClientTimesheetEngine.generate()
 * has no RBAC of its own, same situation as GenerateTimesheetPdf.gs).
 *
 * A client with an unresolved data-integrity issue (rate config gap,
 * client-code mismatch, etc.) is excluded from this run rather than
 * blocking every other client — see skipped_clients/skipped_reasons.
 *
 * @param {string} periodId  e.g. '2026-08A'. Blank = current half-month.
 * @returns {string}  JSON: { period_id, client_codes, skipped_clients, skipped_reasons }
 */
function portal_generateClientTimesheets(ptoken, periodId) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
  RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);

  var result = ClientTimesheetEngine.generate(periodId || '');

  return JSON.stringify({
    period_id:       result.period_id,
    client_codes:    Object.keys(result.clients).sort(),
    skipped_clients: result.skipped_clients,
    skipped_reasons: result.skipped_reasons
  });
}

// ============================================================
// portal_confirmPaystub — staff confirms their own paystub
// ============================================================

/**
 * Called by a logged-in staff member to confirm their paystub.
 *
 * @param {string} periodId  e.g. '2026-04' (pass '' for current period)
 * @returns {string}  JSON: { ok, message }
 */
function portal_confirmPaystub(ptoken, periodId) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PayrollEngine.confirmPaystub(email, periodId || '');
  return JSON.stringify(result);
}

// ============================================================
// portal_previewQuarterlyBonus — preview quarterly bonus (no write)
// ============================================================

/**
 * Returns a preview of the quarterly bonus calculation without writing anything.
 * CEO only.
 *
 * @param {string} quarter  'Q1'|'Q2'|'Q3'|'Q4'
 * @param {number} year     e.g. 2026
 * @returns {string}  JSON array of bonus rows
 */
function portal_previewQuarterlyBonus(ptoken, quarter, year) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var rows   = QuarterlyBonusEngine.previewQuarterlyBonus(email, quarter, parseInt(year, 10));
  return JSON.stringify(rows);
}

// ============================================================
// portal_runQuarterlyBonus — CEO triggers quarterly bonus run
// ============================================================

/**
 * Runs the quarterly bonus calculation and writes to FACT_QUARTERLY_BONUS.
 * CEO only.
 *
 * @param {string} quarter  'Q1'|'Q2'|'Q3'|'Q4'
 * @param {number} year     e.g. 2026
 * @returns {string}  JSON: { written, pending, skipped, quarterPeriodId }
 */
function portal_runQuarterlyBonus(ptoken, quarter, year) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = QuarterlyBonusEngine.runQuarterlyBonus(email, quarter, parseInt(year, 10));
  return JSON.stringify(result);
}

// ============================================================
// portal_runAnnualBonus — CEO triggers annual bonus run
// ============================================================

/**
 * Runs the annual bonus calculation and writes ANNUAL_BONUS rows to FACT_QUARTERLY_BONUS.
 * Sums Q1–Q4 CALCULATED quarterly bonuses for the given year per eligible staff member.
 * CEO only. Idempotent — re-running returns written=0, skipped=N.
 *
 * @param {number} year  e.g. 2026
 * @returns {string}  JSON: { written, skipped, year }
 */
function portal_runAnnualBonus(ptoken, year) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = QuarterlyBonusEngine.runAnnualBonus(email, parseInt(year, 10));
  return JSON.stringify(result);
}

// ============================================================
// portal_rebuildViews — CEO triggers full VW projection rebuild
// ============================================================

/**
 * Rebuilds VW_JOB_CURRENT_STATE and VW_DESIGNER_WORKLOAD by
 * replaying all FACT_JOB_EVENTS and FACT_WORK_LOGS partitions.
 * CEO only. Run only when view tables are suspected to be
 * corrupted or out of sync.
 *
 * NOTE: Portal button to be migrated to AdminConsole (T13) when built.
 *
 * @returns {string}  JSON: { vw_job, vw_workload, partial, elapsed_ms }
 */
function portal_rebuildViews(ptoken) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = EventReplayEngine.rebuildAllViews(email);
  return JSON.stringify(result);
}

// ============================================================
// portal_refreshDashboard — CEO triggers Looker Studio MART refresh
// ============================================================

/**
 * Rebuilds MART_DASHBOARD, MART_TEAM_SUMMARY, MART_DESIGNER_SUMMARY,
 * and MART_ACCOUNT_SUMMARY from current FACT and VW data.
 * CEO only. Run on demand or triggered nightly automatically.
 *
 * NOTE: Portal button to be migrated to AdminConsole (T13) when built.
 *
 * @returns {string}  JSON: { periods, mart_dashboard, mart_team, mart_designer, mart_account, partial, elapsed_ms }
 */
function portal_refreshDashboard(ptoken) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = ReportingEngine.refreshDashboard(email);
  return JSON.stringify(result);
}

// ============================================================
// portal_runBillingRun — CEO triggers billing run for the period
// ============================================================

/**
 * Runs the billing engine for the given period.
 * Reads FACT_WORK_LOGS + DIM_CLIENT_RATES, writes FACT_BILLING_LEDGER,
 * marks jobs INVOICED in VW_JOB_CURRENT_STATE.
 * CEO only (BILLING_RUN permission).
 *
 * @param {string} periodId  Semi-monthly ID e.g. '2026-06A' or '2026-06B'. Pass '' for current period.
 * @returns {string}  JSON: { processed, skipped, errors[], period_id, by_currency }
 */
function portal_runBillingRun(ptoken, periodId) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = BillingEngine.runBillingRun(email, { periodId: periodId || '' });
  return JSON.stringify(result);
}

// portal_runPayrollRun — CEO triggers base pay run
// ============================================================

/**
 * Triggers the base pay (design + QC) + approved supplemental run for the
 * given period. CEO + HR_ACCOUNTING (P2).
 *
 * @param {string} periodId  e.g. '2026-04' (pass '' for current period)
 * @param {boolean=} forceRun  P2: run even though some timesheets aren't
 *   confirmed — sent only after the user answers "Run anyway?" to a
 *   { blocked: true, unconfirmed } result. Logged by PayrollEngine.
 * @returns {string}  JSON run result
 */
function portal_runPayrollRun(ptoken, periodId, forceRun) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PayrollEngine.runPayrollRun(email, { periodId: periodId || '', forceRun: forceRun === true });
  return JSON.stringify(result);
}

// ============================================================
// portal_runBonusRun — CEO triggers supervisor bonus run
// ============================================================

/**
 * Triggers the supervisor bonus run for the given period.
 * CEO only.
 *
 * @param {string} periodId  e.g. '2026-04' (pass '' for current period)
 * @returns {string}  JSON run result
 */
function portal_runBonusRun(ptoken, periodId) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PayrollEngine.runBonusRun(email, { periodId: periodId || '' });
  return JSON.stringify(result);
}

// ============================================================
// portal_approveAllPayroll — CEO final approval
// ============================================================

/**
 * Marks all CONFIRMED payroll records as PROCESSED for the period.
 * CEO only.
 *
 * @param {string} periodId  e.g. '2026-04' (pass '' for current period)
 * @returns {string}  JSON: { processed, skipped, period_id }
 */
function portal_approveAllPayroll(ptoken, periodId) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PayrollEngine.approveAllPayroll(email, periodId || '');
  return JSON.stringify(result);
}

// ============================================================
// portal_previewPayoutStatement — CEO/HR_ACCOUNTING preview & send to HR
// ============================================================

/**
 * Computes base pay + supervisor bonus (+ optional quarterly bonus) for a
 * period and sends ONE combined review summary to the HR review
 * recipient. No FACT write, no per-consultant/per-supervisor email,
 * repeatable.
 *
 * @param {string} periodId          'YYYY-MM', blank = current period
 * @param {boolean} includeQuarterly Include a quarterly bonus preview section
 * @param {string} quarter           'Q1'|'Q2'|'Q3'|'Q4', only read when includeQuarterly
 * @param {string|number} year       e.g. 2026, only read when includeQuarterly
 * @param {boolean} [silent]         Skip the HR review email — used by the CEO's
 *                                   run-button confirm dialogs to fetch review
 *                                   numbers without also emailing HR
 * @returns {string}  JSON: { previewed, period_id, by_person, by_supervisor, quarterly }
 */
function portal_previewPayoutStatement(ptoken, periodId, includeQuarterly, quarter, year, silent) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PayrollEngine.previewPayoutStatement(email, periodId || '', {
    includeQuarterly: !!includeQuarterly,
    quarter:          quarter || '',
    year:             parseInt(year, 10) || null,
    silent:           !!silent
  });
  return JSON.stringify(result);
}

// ============================================================
// portal_sendAllTestPaystubEmails — CEO/HR_ACCOUNTING whole-team on-demand
// paystub email check (no FACT write, repeatable)
// ============================================================

/**
 * Fires a real paystub email for every person with hours in the period.
 *
 * @param {string} periodId    'YYYY-MM', blank = current period
 * @returns {string}  JSON: { sent, period_id, sent_count, skipped_count, people }
 */
function portal_sendAllTestPaystubEmails(ptoken, periodId) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PayrollEngine.sendAllTestPaystubEmails(email, periodId || '');
  return JSON.stringify(result);
}

// ============================================================
// portal_getMyRatees — returns staff the current user should rate
// ============================================================

/**
 * Returns ratees for the current user and quarter.
 * TEAM_LEAD -> their direct report designers
 * PM        -> their mapped designers
 * CEO       -> all TLs and PMs
 *
 * @param {string} quarterPeriodId  e.g. '2026-Q1'
 * @returns {string}  JSON array of { person_code, name, role }
 */
function portal_getMyRatees(quarterPeriodId, raterCode, raterToken) {
  // Rating portal dual-auth: Google Workspace users resolve via session email.
  // External Gmail raters (email = '') fall through to the HMAC raterToken
  // path inside PortalData.getMyRatees — requireValidRatingToken_() verifies
  // HMAC-SHA256(raterCode + periodId, RATING_LINK_SECRET) before any actor
  // resolution. A bare raterCode with no token is rejected with a hard throw.
  // Do not replace with PortalAuth.resolveEmail(ptoken): this page is accessed
  // directly from emailed rating links, not the main portal flow — raters have
  // no portal capability token (ptoken) to present.
  //
  // Security review B1 (2026-12-07) — NOT a vulnerability, by design:
  //   - Session.getActiveUser() is set by Google server-side, never by the
  //     client. In this execute-as-owner web app it is either the true
  //     signed-in owner/same-domain email or '' — it cannot be spoofed.
  //   - It is exactly step 1 of PortalAuth.resolveEmail(); the HMAC
  //     raterToken (scoped to raterCode + quarter) replaces ptoken as step 2.
  //   - '' with no valid token throws; nothing falls back to a typed email.
  //   Same reasoning covers portal_getMyRateesAs and portal_submitRating.
  //   Authorization (separate from identity) is enforced in
  //   PortalData.submitRating: the ratee must be on the rater's own ratee
  //   list, or be a CEO-as-PM designer when the rater is CEO (B1 guard).
  var email = Session.getActiveUser().getEmail() || '';
  return PortalData.getMyRatees(email, quarterPeriodId, raterCode || null, raterToken || null);
}

// ============================================================
// portal_getMyRateesAs — CEO preview: ratees for any TL/PM
// ============================================================

/**
 * Returns ratees for any staff member. CEO only.
 * Used by the rating portal when opened in CEO preview mode.
 *
 * @param {string} targetPersonCode  person_code of the TL/PM to preview as
 * @param {string} quarterPeriodId   e.g. '2026-Q1'
 * @returns {string}  JSON array of ratees
 */
function portal_getMyRateesAs(targetPersonCode, quarterPeriodId) {
  // CEO preview mode in the rating portal. CEO is always a Google Workspace
  // user — session email is reliable. No ptoken available: this function is
  // invoked from QuarterlyRating.html, not the main portal flow.
  var email = Session.getActiveUser().getEmail() || '';
  return PortalData.getMyRateesAs(email, targetPersonCode, quarterPeriodId);
}

// ============================================================
// portal_getViewDataAs — CEO preview: full portal as any staff
// ============================================================

/**
 * Returns portal view data as if the target person were logged in.
 * CEO only.
 *
 * @param {string} targetPersonCode  person_code of the staff member to preview as
 * @returns {string}  JSON view data with previewMode: true
 */
function portal_getViewDataAs(ptoken, targetPersonCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  return PortalData.getViewDataAs(email, targetPersonCode);
}

// ============================================================
// portal_submitRating — submits a performance rating
// ============================================================

/**
 * Submits a quarterly performance rating for one ratee.
 * payload: { ratee_code, score_quality, score_sop,
 *            score_communication, score_initiative, quarter_period_id }
 *
 * @param {string} payloadJson  JSON-encoded payload
 * @returns {string}  JSON: { ok: true }
 */
function portal_submitRating(payloadJson, raterCode, raterToken) {
  // Same dual-auth pattern as portal_getMyRatees. Session email for Workspace
  // users; HMAC raterToken for external Gmail raters following an emailed link.
  var email = Session.getActiveUser().getEmail() || '';
  return PortalData.submitRating(email, payloadJson, raterCode || null, raterToken || null);
}

// ============================================================
// portal_sendRatingRequests — CEO sends quarterly rating emails to TLs/PMs
// ============================================================

/**
 * Emails every active TL and PM a direct link to the quarterly ratings portal.
 * Requires PORTAL_BASE_URL Script Property to be set (run setPortalBaseUrl() once).
 * CEO only.
 *
 * @param {string} periodId  e.g. '2026-Q1' (pass '' for current quarter)
 * @returns {string}  JSON: { period_id, emails_sent, recipients }
 */
function portal_sendRatingRequests(ptoken, periodId, testEmail) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = PortalData.sendRatingRequests(email, periodId || '', testEmail || null);
  return JSON.stringify(result);
}

// portal_getRatingsGaps — returns raters with incomplete submissions (CEO only)
function portal_getRatingsGaps(ptoken, quarterPeriodId) {
  var email = PortalAuth.resolveEmail(ptoken);
  return PortalData.getRatingsGaps(email, quarterPeriodId);
}

// portal_sendRatingReminder — sends targeted reminder to one rater (CEO only)
function portal_sendRatingReminder(ptoken, quarterPeriodId, raterCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  return PortalData.sendRatingReminder(email, quarterPeriodId, raterCode, null);
}

// ============================================================
// portal_runQuarterlyReadinessCheck / portal_applyReworkCycleBackfill
// See QuarterlyReadinessEngine.gs — bundled ratings-completeness +
// rework-cycle-backfill-preview + period_id-integrity report for any
// quarter, plus the one separate write action. CEO/HR_ACCOUNTING can run
// the check (PAYROLL_VIEW); only CEO can apply the backfill.
// ============================================================

/**
 * @param {string} quarter  'Q1'..'Q4'
 * @param {number|string} year
 * @returns {string}  JSON — see QuarterlyReadinessEngine.runQuarterlyReadinessCheck
 */
function portal_runQuarterlyReadinessCheck(ptoken, quarter, year) {
  var email = PortalAuth.resolveEmail(ptoken);
  var result = QuarterlyReadinessEngine.runQuarterlyReadinessCheck(email, quarter, year);
  return JSON.stringify(result);
}

/**
 * @param {string} quarter  'Q1'..'Q4'
 * @param {number|string} year
 * @returns {string}  JSON: { dryRun, affected, updated, notFound }
 */
function portal_applyReworkCycleBackfill(ptoken, quarter, year) {
  var email = PortalAuth.resolveEmail(ptoken);
  var result = QuarterlyReadinessEngine.applyReworkCycleBackfill(email, quarter, year);
  return JSON.stringify(result);
}

/**
 * One-time setup: stores the web app /exec URL in Script Properties.
 * Run this manually from the Apps Script editor after deploying.
 * Example: setPortalBaseUrl('https://script.google.com/macros/s/ABC.../exec')
 *
 * @param {string} url  The deployed web app /exec URL
 */
function setPortalBaseUrl(url) {
  PropertiesService.getScriptProperties().setProperty('PORTAL_BASE_URL', url);
  return 'PORTAL_BASE_URL set to: ' + url;
}

/** One-time: update PORTAL_BASE_URL to the current PROD deployment. */
function runSetPortalBaseUrlProd() {
  var url = 'https://script.google.com/macros/s/AKfycbxAlO81jXcpRnuIuiSoEH6thjh1Ta_9wnrnhgJBT35w7fZrS7XDhT4_CKDDtZ2dohjW/exec';
  console.log(setPortalBaseUrl(url));
}

// ============================================================
// portal_editJob — updates mutable metadata on an existing job
// ============================================================

/**
 * Updates target_date, notes, and/or client_job_ref on an existing job.
 * Appends a JOB_UPDATED audit event and patches VW_JOB_CURRENT_STATE.
 * CEO / PM / TEAM_LEAD only. INVOICED jobs are locked.
 *
 * @param {string} payloadJson  JSON: { job_number, target_date?, notes?, client_job_ref? }
 * @returns {string}  JSON: { ok: true, job_number }
 */
function portal_editJob(ptoken, payloadJson) {
  var email = PortalAuth.resolveEmail(ptoken);
  var payload;
  try { payload = JSON.parse(payloadJson); }
  catch (e) { throw new Error('portal_editJob: invalid JSON payload.'); }

  if (!payload.job_number) throw new Error('portal_editJob: job_number is required.');

  var changes = {};
  if (payload.hasOwnProperty('target_date'))    changes.target_date    = payload.target_date    || '';
  if (payload.hasOwnProperty('notes'))          changes.notes          = payload.notes          || '';
  if (payload.hasOwnProperty('client_job_ref')) changes.client_job_ref = payload.client_job_ref || '';

  var result = PortalData.editJob(email, payload.job_number, changes);
  return JSON.stringify(result);
}

// ============================================================
// portal_processSbsIntake — bulk intake from STG_INTAKE_SBS
// ============================================================

/**
 * Processes all pending rows in STG_INTAKE_SBS.
 * PM workflow: paste SBS job rows into the sheet, then click
 * "Process SBS Jobs" in the portal. Each row is mapped using
 * DIM_CLIENT_INTAKE_CONFIG and submitted to STG_PROCESSING_QUEUE.
 * Status (_status, _queue_id, _error) is written back per row.
 *
 * Requires JOB_CREATE permission (PM, ADMIN, CEO).
 *
 * @returns {string}  JSON: { processed, queued, errors[] }
 */
function portal_processSbsIntake(ptoken) {
  var email  = PortalAuth.resolveEmail(ptoken);
  var result = SheetAdapter.processSbsIntake(email);
  try { QueueProcessor.processQueue(); } catch (e) { /* non-fatal */ }
  return JSON.stringify(result);
}

// ============================================================
// ONE-TIME SETUP: rating-link secret (B2 fix)
// Run once per script project, BEFORE the next sendRatingRequests.
// Rotating the secret invalidates all previously emailed links.
// ============================================================
function runGenerateRatingSecret() {
  var secret = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
      Utilities.getUuid() + Date.now() + Math.random())
  );
  PropertiesService.getScriptProperties().setProperty('RATING_LINK_SECRET', secret);
  console.log('RATING_LINK_SECRET generated. Re-send rating links to take effect.');
}

// ============================================================
// ONE-TIME SETUP: SOP manager-review link secret
// Run once per script project, BEFORE the first manager-review
// link is shared. Rotating the secret invalidates all
// previously shared review links.
// ============================================================
function runGenerateSopReviewSecret() {
  var secret = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
      Utilities.getUuid() + Date.now() + Math.random())
  );
  PropertiesService.getScriptProperties().setProperty('SOP_REVIEW_LINK_SECRET', secret);
  console.log('SOP_REVIEW_LINK_SECRET generated. Any previously-shared review links are now invalid.');
}

/**
 * Returns a draft SOP upload's details for manager review. Token-gated,
 * no portal login. Accessed directly from a shared review link, not the
 * main portal flow — mirrors portal_getMyRatees's rater-link model.
 *
 * @param {string} uploadId
 * @param {string} token
 * @returns {string} JSON
 */
function portal_getSopUploadForReview(uploadId, token) {
  return JSON.stringify(SopUploadEngine.getUploadForReview(uploadId, token));
}

/**
 * Submits a manager's review feedback on a draft SOP upload.
 * Token-gated, no portal login.
 *
 * @param {string} uploadId
 * @param {string} token
 * @param {string} reviewerName
 * @param {string} verdict       'LOOKS_CORRECT' | 'HAS_ISSUES'
 * @param {string} comment       optional
 * @returns {string} JSON: { ok: true }
 */
function portal_submitSopReviewFeedback(uploadId, token, reviewerName, verdict, comment) {
  return JSON.stringify(SopUploadEngine.submitReviewFeedback(uploadId, token, reviewerName, verdict, comment));
}

// ============================================================
// portal_requestPortalLink — self-service link recovery (B1)
// Unauthenticated by design; rate-limited; never discloses
// whether an email is on the roster.
// ============================================================
function portal_requestPortalLink(ptoken, email) {
  return JSON.stringify(PortalAuth.requestLink(email));
}

// ============================================================
// portal_sendPortalLinks — CEO bulk-send of personal links (B1)
// ============================================================
function portal_sendPortalLinks(ptoken, testEmail, dryRun) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN); // CEO gate
  return JSON.stringify(PortalAuth.sendAllLinks(testEmail || null, !!dryRun));
}

// ============================================================
// portal_getSopChecklist — T13 SOP Checklist (PR 4)
// Loads the active SOP template for a job and returns all
// items with their current checked state for the current user.
// Returns { hasSop: false } if no active template is configured
// for the job's client+job_type combination.
//
// @param {string} ptoken      Portal capability token
// @param {string} jobNumber   BLC-XXXXX job identifier
// @returns {string}  JSON — see shape below:
//   hasSop: false
//     OR
//   {
//     hasSop:             true,
//     sopTemplateId:      string,
//     sopTemplateVersion: string,
//     sopTemplateHash:    string,
//     items: [{
//       sop_item_id, item_seq, item_code, item_label,
//       item_description, is_required, requires_comment,
//       requires_attachment, checkedValue, comment
//     }],
//     completionStatus: { total, checked, required, requiredChecked }
//   }
// ============================================================
function portal_getSopChecklist(ptoken, jobNumber) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.SOP_SAVE);

  // Resolve job
  var jobRows;
  try {
    jobRows = DAL.readWhere(
      Config.TABLES.VW_JOB_CURRENT_STATE,
      { job_number: jobNumber },
      { callerModule: 'Portal' }
    );
  } catch (e) {
    Logger.error('PORTAL_SOP_JOB_READ_FAILED', { module: 'Portal', jobNumber: jobNumber, error: e.message });
    throw e;
  }
  if (!jobRows || jobRows.length === 0) {
    return JSON.stringify({ hasSop: false, reason: 'JOB_NOT_FOUND' });
  }
  var job = jobRows[0];

  // Find ACTIVE SOP template for this client + product_code (scope_code)
  var productCode = String(job.product_code || '').trim();
  if (!productCode) {
    return JSON.stringify({ hasSop: false, reason: 'NO_PRODUCT_CODE' });
  }
  var template;
  try {
    template = SopDAL.findActiveTemplateForJob(job.client_code, productCode);
  } catch (e) {
    Logger.error('PORTAL_SOP_TEMPLATE_READ_FAILED', { module: 'Portal', jobNumber: jobNumber, error: e.message });
    throw e;
  }
  if (!template) {
    return JSON.stringify({ hasSop: false, reason: 'NO_ACTIVE_TEMPLATE' });
  }

  // Load active items and compute hash
  var items        = SopDAL.getSopItems(template.sop_template_id);
  var templateHash = SopTemplateEngine.computeTemplateHash(items);

  // Load current check state for this job
  var statusRows = SopDAL.getCurrentStatus(job.job_number);
  var statusByItemId = {};
  statusRows.forEach(function (s) { statusByItemId[s.sop_item_id] = s; });

  // Merge items with current status
  var itemsWithStatus = items.map(function (item) {
    var s = statusByItemId[item.sop_item_id];
    return {
      sop_item_id:          item.sop_item_id,
      item_seq:             item.item_seq,
      item_code:            item.item_code,
      item_label:           item.item_label,
      item_description:     item.item_description  || '',
      is_required:          item.is_required,
      requires_comment:     item.requires_comment,
      requires_attachment:  item.requires_attachment,
      checkedValue: s ? (String(s.checked_value).toUpperCase() === 'TRUE') : false,
      comment:      s ? (s.comment || '') : ''
    };
  });

  // Completion summary
  var total           = itemsWithStatus.length;
  var checked         = 0;
  var required        = 0;
  var requiredChecked = 0;
  itemsWithStatus.forEach(function (i) {
    var req = String(i.is_required).toUpperCase() === 'TRUE';
    if (i.checkedValue) checked++;
    if (req) { required++; if (i.checkedValue) requiredChecked++; }
  });

  Logger.info('PORTAL_SOP_LOADED', {
    module:        'Portal',
    jobNumber:     jobNumber,
    sopTemplateId: template.sop_template_id,
    total:         total,
    checked:       checked
  });

  return JSON.stringify({
    hasSop:              true,
    sopTemplateId:       template.sop_template_id,
    sopTemplateVersion:  template.version,
    sopTemplateHash:     templateHash,
    items:               itemsWithStatus,
    completionStatus: {
      total:           total,
      checked:         checked,
      required:        required,
      requiredChecked: requiredChecked
    }
  });
}

/**
 * Returns active QC finding types applicable to the given product,
 * for the multi-select finding-code picker on #modal-qc-review.
 * Filtering here is client-advisory only — QCHandler.handleFlowB_
 * re-validates server-side against the same table before any write.
 *
 * @param {string} ptoken
 * @param {string} productCode
 * @returns {string} JSON: { findingTypes: [{ finding_code, finding_label, category }] }
 */
function portal_getQcFindingTypes(ptoken, productCode) {
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.QC_APPROVE);

  var rows;
  try {
    rows = DAL.readAll(Config.TABLES.DIM_QC_FINDING_TYPES, { callerModule: 'Portal' });
  } catch (e) {
    Logger.error('PORTAL_QC_FINDING_TYPES_READ_FAILED', { module: 'Portal', error: e.message });
    throw e;
  }

  var filtered = rows.filter(function (r) {
    return String(r.active_flag).toUpperCase() === 'TRUE' &&
      (String(r.product_applicability) === 'ALL' || String(r.product_applicability) === String(productCode));
  });

  filtered.sort(function (a, b) {
    return (Number(a.display_order) || 0) - (Number(b.display_order) || 0);
  });

  var findingTypes = filtered.map(function (r) {
    return {
      finding_code:  r.finding_code,
      finding_label: r.finding_label,
      category:      r.category
    };
  });

  return JSON.stringify({ findingTypes: findingTypes });
}

// ============================================================
// portal_getSopGateStatus — T13 SOP Gate Pre-check (PR 5)
// Called lazily from the portal when the designer clicks
// "Submit for QC" — NOT on job panel load (lazy pre-check).
// Returns the gate evaluation result so the UI can warn or
// block before sending the QC_SUBMIT to the queue.
// Server-side SopGate.checkForQcSubmit remains the real gate.
//
// @param {string} ptoken      Portal capability token
// @param {string} jobNumber   BLC-XXXXX job identifier
// @returns {string}  JSON:
//   {
//     gateActive:    boolean,
//     mode:          'WARN_ONLY' | 'BLOCK' | null,
//     complete:      boolean,
//     missing:       [{ sopItemId, sopItemCode, itemLabel }],
//     reason:        string
//   }
// ============================================================
function portal_getSopGateStatus(ptoken, jobNumber) {
  // R3 — RBAC unconditionally first
  var email = PortalAuth.resolveEmail(ptoken);
  var actor = RBAC.resolveActor(email);
  RBAC.enforcePermission(actor, RBAC.ACTIONS.SOP_SAVE);

  // Resolve job view
  var jobRows;
  try {
    jobRows = DAL.readWhere(
      Config.TABLES.VW_JOB_CURRENT_STATE,
      { job_number: jobNumber },
      { callerModule: 'Portal' }
    );
  } catch (e) {
    Logger.error('PORTAL_SOP_GATE_JOB_READ_FAILED', { module: 'Portal', jobNumber: jobNumber, error: e.message });
    return JSON.stringify({ gateActive: false, mode: null, complete: true, missing: [], reason: 'JOB_NOT_FOUND' });
  }
  if (!jobRows || jobRows.length === 0) {
    return JSON.stringify({ gateActive: false, mode: null, complete: true, missing: [], reason: 'JOB_NOT_FOUND' });
  }

  var result;
  try {
    result = SopGate.evaluate_(jobRows[0]);
  } catch (e) {
    Logger.error('PORTAL_SOP_GATE_EVAL_FAILED', { module: 'Portal', jobNumber: jobNumber, error: e.message });
    return JSON.stringify({ gateActive: false, mode: null, complete: true, missing: [], reason: 'EVAL_ERROR' });
  }

  Logger.info('PORTAL_SOP_GATE_STATUS', {
    module:     'Portal',
    jobNumber:  jobNumber,
    gateActive: result.gateActive,
    mode:       result.mode,
    complete:   result.complete,
    reason:     result.reason
  });

  return JSON.stringify({
    gateActive: result.gateActive,
    mode:       result.mode,
    complete:   result.complete,
    missing:    result.missing,
    reason:     result.reason
  });
}

/**
 * Uploads a source SOP document for structuring. CEO only.
 * payload: { clientCode, productCode, docType }
 * fileBlob comes separately as a Blob (not JSON-serializable).
 *
 * @param {string} ptoken
 * @param {string} payloadJson
 * @param {Blob}   fileBlob
 * @returns {string} JSON: { uploadId, driveFileUrl }
 */
function portal_uploadSopDocument(ptoken, payloadJson, fileBase64) {
  var email = PortalAuth.resolveEmail(ptoken);
  var payload = JSON.parse(payloadJson);
  // google.script.run cannot serialize a raw File object — the client
  // sends the file as a base64 string instead; reconstruct the blob here.
  var fileBlob = Utilities.newBlob(
    Utilities.base64Decode(fileBase64), payload.mimeType, payload.fileName
  );
  var result = SopUploadEngine.createUpload(email, {
    clientCode:  payload.clientCode,
    productCode: payload.productCode,
    docType:     payload.docType,
    fileBlob:    fileBlob,
    fileName:    payload.fileName
  });
  return JSON.stringify(result);
}

/**
 * Lists all non-published, non-rejected SOP uploads with their draft
 * status, review link, and any manager feedback so far. CEO only.
 *
 * @param {string} ptoken
 * @returns {string} JSON array
 */
function portal_getPendingSopUploads(ptoken) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(SopUploadEngine.listPendingUploads(email));
}

/**
 * Publishes a structured SOP upload's underlying template. CEO only.
 *
 * @param {string} ptoken
 * @param {string} uploadId
 * @returns {string} JSON: { uploadId, status }
 */
function portal_publishSopUpload(ptoken, uploadId) {
  var email = PortalAuth.resolveEmail(ptoken);
  return JSON.stringify(SopUploadEngine.publishUpload(email, uploadId));
}

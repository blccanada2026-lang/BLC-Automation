// ============================================================
// PortalData.gs — BLC Nexus T7 Portal
// src/07-portal/PortalData.gs
//
// LOAD ORDER: T7 — loads before Portal.gs (alphabetical: Data < Portal).
// DEPENDENCIES: Config (T0), Identifiers (T0), DAL (T1), RBAC (T2), Logger (T3)
//
// ╔══════════════════════════════════════════════════════════╗
// ║  Data layer for the BLC Job Portal.                     ║
// ║                                                         ║
// ║  getViewData(email) — resolves actor, loads jobs, stats ║
// ║  writeQueueItem(formType, payloadJson, email) — queues  ║
// ╚══════════════════════════════════════════════════════════╝
//
// SCOPE RULES:
//   DESIGNER / QC   → SELF: only jobs where allocated_to = email
//   TEAM_LEAD       → TEAM: all jobs (simplified — no team graph yet)
//   PM / CEO / ADMIN → ALL: all jobs in VW_JOB_CURRENT_STATE
//   CLIENT          → blocked at portal_getViewData() level
//
// NOTE: For DESIGNER scope, filtering is done in-process after a
//   full read of VW_JOB_CURRENT_STATE. When VW row counts grow,
//   DAL.readWhere with { allocated_to: email } is the right upgrade.
// ============================================================

var PortalData = (function () {

  // ============================================================
  // SECTION 1: getViewData
  // ============================================================

  /**
   * Resolves the current user's actor, loads their job list, computes
   * stats, and serialises the whole payload to a JSON string.
   *
   * Called by Portal.gs:portal_getViewData().
   *
   * @param {string} email  Active user email from Session.getActiveUser()
   * @returns {string}  JSON-encoded view data object
   */
  function getViewData(email) {
    // ── 1. Resolve actor ─────────────────────────────────────
    var actor;
    try {
      actor = RBAC.resolveActor(email);
    } catch (e) {
      // Unknown user — return a denied payload; the HTML renders an
      // "access denied" page. We never throw here so the page still loads.
      return JSON.stringify({
        actor:  { email: email || '', role: 'UNKNOWN', displayName: 'Unknown User', personCode: '' },
        jobs:   [],
        stats:  { total: 0, byState: {} },
        perms:  { canCreateJob: false, canViewAll: false, isQcReviewer: false, isDesigner: false }
      });
    }

    // ── 2. Load jobs (scope-filtered) ────────────────────────
    var jobs = loadJobs_(actor);

    // ── 3. Compute stats ─────────────────────────────────────
    var stats = buildStats_(jobs);

    // ── 4. Build permission flags for the UI ─────────────────
    var perms = buildPerms_(actor);

    // ── 5. Check paystub confirmation status ─────────────────
    var paystubPending = checkPaystubPending_(actor);

    // ── 6. Serialise and return ───────────────────────────────
    return JSON.stringify({
      actor: {
        email:       actor.email,
        personCode:  actor.personCode,
        role:        actor.role,
        displayName: actor.displayName,
        scope:       actor.scope
      },
      jobs:            jobs,
      stats:           stats,
      perms:           perms,
      staffNameMap:    scopedStaffNameMap_(actor, jobs),
      paystub_pending: paystubPending
    });
  }

  // ============================================================
  // SECTION 2: loadJobs_
  // ============================================================

  /**
   * Reads VW_JOB_CURRENT_STATE and applies scope filtering.
   *
   * @param {Object} actor  Resolved RBAC actor
   * @returns {Object[]}  Array of job view rows (plain objects)
   */
  /**
   * Returns a set of person_codes who share any account with the given TL
   * via REF_ACCOUNT_DESIGNER_MAP (Option B — account-scoped visibility).
   * Returns: { personCode: true, ... }
   */
  function buildTeamCodes_(tlPersonCode) {
    var set = {};

    // Path 1: shared-account visibility via REF_ACCOUNT_DESIGNER_MAP
    var mapRows;
    try {
      mapRows = DAL.readAll(Config.TABLES.REF_ACCOUNT_DESIGNER_MAP, { callerModule: 'PortalData' });
    } catch (e) {
      mapRows = [];
    }
    if (mapRows && mapRows.length > 0) {
      var tlAccounts = {};
      for (var i = 0; i < mapRows.length; i++) {
        var dc = String(mapRows[i].designer_code || '').trim();
        if (dc === tlPersonCode) {
          tlAccounts[String(mapRows[i].client_code || '').trim()] = true;
        }
      }
      for (var j = 0; j < mapRows.length; j++) {
        var cc   = String(mapRows[j].client_code   || '').trim();
        var code = String(mapRows[j].designer_code || '').trim();
        if (tlAccounts[cc] && code) set[code] = true;
      }
    }

    // Path 2: direct-report visibility via supervisor_code in DIM_STAFF_ROSTER
    var tlCode = (tlPersonCode || '').trim().toUpperCase();
    try {
      var rosterRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
      for (var k = 0; k < rosterRows.length; k++) {
        var row     = rosterRows[k];
        var supCode = String(row.supervisor_code || '').trim().toUpperCase();
        var pc      = String(row.person_code     || '').trim().toUpperCase();
        var active  = String(row.active          || '').trim().toUpperCase();
        if (supCode === tlCode && pc && active === 'TRUE') {
          set[pc] = true;
        }
      }
    } catch (e) { /* fail open — account-based set already populated */ }

    return set;
  }

  /**
   * Client accounts a person is mapped to in REF_ACCOUNT_DESIGNER_MAP.
   * @param {string} personCode
   * @returns {Object}  { client_code: true, ... }
   */
  function qcAccountCodes_(personCode) {
    var accounts = {};
    var mapRows;
    try {
      mapRows = DAL.readAll(Config.TABLES.REF_ACCOUNT_DESIGNER_MAP, { callerModule: 'PortalData' }) || [];
    } catch (e) {
      mapRows = [];   // fail closed — no account-based QC_REVIEW visibility
    }
    for (var i = 0; i < mapRows.length; i++) {
      if (String(mapRows[i].designer_code || '').trim() !== personCode) continue;
      var cc = String(mapRows[i].client_code || '').trim();
      if (cc) accounts[cc] = true;
    }
    return accounts;
  }

  // Finished/terminal job states — not shown to QC on teammates' jobs (B3).
  var QC_INACTIVE_STATES_ = { COMPLETED: true, COMPLETED_BILLABLE: true, INVOICED: true,
                              VOIDED: true, CANCELLED: true };

  function loadJobs_(actor) {
    var allRows;
    try {
      allRows = DAL.readAll(Config.TABLES.VW_JOB_CURRENT_STATE, { callerModule: 'PortalData' });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }

    if (!allRows || allRows.length === 0) return [];

    // Exclude VOIDED rows — migration cleanup marker for stale artefacts
    allRows = allRows.filter(function(row) {
      return String(row.current_state || '') !== 'VOIDED';
    });

    var staffNames = buildStaffNameMap_();
    for (var n = 0; n < allRows.length; n++) {
      var code = String(allRows[n].allocated_to || '').trim().toUpperCase();
      allRows[n].assigned_name = staffNames[code] || allRows[n].allocated_to || '';
    }

    // Scope filter
    var role = actor.role;
    if (role === 'DESIGNER') {
      // SELF scope — only jobs allocated to this designer
      var selfCode  = (actor.personCode || '').toLowerCase();
      var selfEmail = (actor.email      || '').toLowerCase();
      allRows = allRows.filter(function (row) {
        var at = String(row.allocated_to || '').toLowerCase();
        return at === selfCode || at === selfEmail;
      });
    } else if (role === 'QC' || role === 'QC_REVIEWER') {
      // Security B3 (2026-12-07). Was: every job allocated to anyone who
      // shares an account with this QC (buildTeamCodes_) — on any client,
      // in any state (RKU: 1,582 jobs across 5 clients). Now only:
      //   1. jobs allocated to this QC (they also design) — any state,
      //   2. jobs where this QC is the assigned qc_reviewer_code,
      //   3. ACTIVE jobs (not completed / invoiced / voided / cancelled) on
      //      a client account this QC is mapped to in REF_ACCOUNT_DESIGNER_MAP.
      //      Includes the QC_REVIEW queue AND teammates' in-progress jobs,
      //      because QC staff log work on those (PROD 2026-12-07: 29 of RKU's
      //      191 Sep–Dec work logs were on teammates' non-review SBS jobs).
      // Lost: other clients' jobs and finished history on their accounts.
      // PROD check: all 89 of RKU's Sep–Dec QC approvals were on SBS (their
      // only mapped account). qc_reviewer_code is set only by
      // QCReassignHandler and is empty on every PROD row today, so clause 2
      // is a dormant hook until reassign is used.
      var qcCode     = (actor.personCode || '').trim();
      var qcEmail    = (actor.email      || '').toLowerCase().trim();
      var qcAccounts = qcAccountCodes_(qcCode);
      allRows = allRows.filter(function (row) {
        var at       = String(row.allocated_to     || '').trim();
        var reviewer = String(row.qc_reviewer_code || '').trim();
        if (at === qcCode || (qcEmail && at.toLowerCase() === qcEmail)) return true;
        if (reviewer && reviewer === qcCode) return true;
        return QC_INACTIVE_STATES_[String(row.current_state || '').trim()] !== true &&
               qcAccounts[String(row.client_code || '').trim()] === true;
      });
    } else if (role === 'TEAM_LEAD') {
      // TEAM scope — jobs allocated to this TL themselves OR their direct reports.
      // TL's own person_code must be included — they also design.
      var teamCodes = buildTeamCodes_(actor.personCode);
      if (actor.personCode) teamCodes[actor.personCode.trim()] = true;
      if (actor.email)      teamCodes[actor.email.toLowerCase().trim()] = true;
      allRows = allRows.filter(function (row) {
        var at = String(row.allocated_to || '').trim();
        return teamCodes[at] === true || teamCodes[at.toLowerCase()] === true;
      });
    }
    // PM, CEO, ADMIN, SYSTEM → ALL scope, no filter

    // Sort: active jobs first (IN_PROGRESS, QC_REVIEW, ON_HOLD),
    // then terminal states (COMPLETED_BILLABLE, INVOICED)
    var activeOrder = {
      IN_PROGRESS:        0,
      QC_REVIEW:          1,
      ON_HOLD:            2,
      CLIENT_RETURN:      3,
      ALLOCATED:          4,
      INTAKE_RECEIVED:    5,
      COMPLETED_BILLABLE: 6,
      INVOICED:           7
    };
    allRows.sort(function (a, b) {
      var rankA = activeOrder.hasOwnProperty(a.current_state) ? activeOrder[a.current_state] : 99;
      var rankB = activeOrder.hasOwnProperty(b.current_state) ? activeOrder[b.current_state] : 99;
      if (rankA !== rankB) return rankA - rankB;
      // Secondary sort: most recently updated first
      return (b.updated_at || '') > (a.updated_at || '') ? 1 : -1;
    });

    return allRows;
  }

  // ============================================================
  // SECTION 3: buildStats_
  // ============================================================

  /**
   * Computes aggregate counts from the job list.
   *
   * @param {Object[]} jobs
   * @returns {{ total: number, byState: Object }}
   */
  function buildStats_(jobs) {
    var byState = {};
    for (var i = 0; i < jobs.length; i++) {
      var state = jobs[i].current_state || 'UNKNOWN';
      byState[state] = (byState[state] || 0) + 1;
    }
    return { total: jobs.length, byState: byState };
  }

  // ============================================================
  // SECTION 3b: buildStaffNameMap_
  // ============================================================

  /**
   * Security B4 (2026-12-07): the staffNameMap sent to the browser.
   * The full map (every active person's code AND email -> name) used to
   * go to every portal user. The only client consumer is the leader
   * workload panel (PortalView renderWorkloadPanel), which looks up the
   * allocated_to of jobs already in the user's scoped job list. So the
   * map is limited to the user themself plus the allocated_to keys of
   * their visible jobs — identical UI output, no staff directory leak.
   * Keys are copied exactly (no case folding) to keep the panel's
   * "skip if not in map" filter behaving as before.
   *
   * @param {Object}   actor
   * @param {Object[]} jobs   Scope-filtered jobs from loadJobs_
   * @returns {Object}
   */
  function scopedStaffNameMap_(actor, jobs) {
    var full = buildStaffNameMap_();
    var out  = {};
    function add(key) {
      key = String(key || '').trim();
      if (key && Object.prototype.hasOwnProperty.call(full, key)) out[key] = full[key];
    }
    add(actor.personCode);
    add(String(actor.email || '').toLowerCase());
    for (var i = 0; i < (jobs || []).length; i++) add(jobs[i].allocated_to);
    return out;
  }

  /** Returns { personCode: displayName, email: displayName } for all staff. Fails silently. */
  function buildStaffNameMap_() {
    var map = {};
    try {
      var rows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
      for (var i = 0; i < rows.length; i++) {
        var isActive = rows[i].active === true || String(rows[i].active || '').toUpperCase() === 'TRUE';
        if (!isActive) continue;
        var code  = String(rows[i].person_code || '').trim();
        var email = String(rows[i].email       || '').toLowerCase().trim();
        var name  = String(rows[i].name        || code);
        if (code)  map[code]  = name;
        if (email) map[email] = name;
      }
    } catch (e) { /* non-fatal — caller falls back to person_code */ }
    return map;
  }

  // ============================================================
  // SECTION 4: buildPerms_
  // ============================================================

  /**
   * Returns UI permission flags derived from the actor's role.
   * These drive which buttons/forms are rendered on the client.
   * They are advisory only — the server re-checks permissions
   * on every portal_submitAction() call via RBAC.enforcePermission().
   *
   * @param {Object} actor
   * @returns {{ canCreateJob, canViewAll, isQcReviewer, isDesigner }}
   */
  function buildPerms_(actor) {
    var role = actor.role || '';
    return {
      canCreateJob:      RBAC.hasPermission(actor, RBAC.ACTIONS.JOB_CREATE),
      canAssign:         RBAC.hasPermission(actor, RBAC.ACTIONS.JOB_ALLOCATE),
      canStart:          RBAC.hasPermission(actor, RBAC.ACTIONS.JOB_START),
      canLogWork:        RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_SUBMIT),
      canViewAll:        actor.scope === RBAC.SCOPES.ALL || actor.scope === RBAC.SCOPES.TEAM,
      canHold:           RBAC.hasPermission(actor, RBAC.ACTIONS.JOB_HOLD),
      canResume:         RBAC.hasPermission(actor, RBAC.ACTIONS.JOB_RESUME),
      isQcReviewer:      RBAC.hasPermission(actor, RBAC.ACTIONS.QC_APPROVE),
      isDesigner:        role === 'DESIGNER' || role === 'TEAM_LEAD' || role === 'QC' || role === 'QC_REVIEWER',
      canSubmitQC:       role === 'DESIGNER' || role === 'TEAM_LEAD' || role === 'QC' || role === 'QC_REVIEWER' || role === 'PM',
      isLeader:          role === 'CEO' || role === 'PM' || role === 'TEAM_LEAD',
      // Phase B1 fix: these three were hardcoded `role === 'CEO'` /
      // `role === 'CEO' || role === 'ADMIN'` checks — exactly the
      // anti-pattern RBAC.gs's own file header forbids ("DO NOT: Write
      // `if (actor.role === 'CEO')` in handlers — use hasPermission()").
      // Routed through RBAC.hasPermission() so a future role (or a
      // permission change to an existing one) doesn't need a matching
      // edit here — same pattern as every other flag in this object.
      canRunPayroll:     RBAC.hasPermission(actor, RBAC.ACTIONS.PAYROLL_RUN),
      canApprovePayroll: RBAC.hasPermission(actor, RBAC.ACTIONS.APPROVE_ALL_PAYROLL),   // P2: CEO + HR
      canRunBonus:       RBAC.hasPermission(actor, RBAC.ACTIONS.BONUS_COMMIT),          // P2: CEO only (decision 7)
      // P2: HR now has PAYROLL_RUN, but these buttons' server paths also call
      // enforceFinancialAccess(actor) with NO action (CEO/SYSTEM only):
      // daily briefing, quarterly/annual bonus, readiness, rebuild views,
      // refresh dashboard, ratings-status panel. Same rule here so HR never
      // sees a button that then fails.
      canRunCeoFinancial: RBAC.hasPermission(actor, RBAC.ACTIONS.PAYROLL_RUN) && RBAC.hasFinancialAccess(actor),
      canUnlockPayroll:  RBAC.hasPermission(actor, RBAC.ACTIONS.PAYROLL_PERIOD_UNLOCK), // P2: CEO only
      canManageStaff:    RBAC.hasPermission(actor, RBAC.ACTIONS.ADMIN_CONFIG),
      // RBAC audit finding, 2026-08-05: "Run Billing" was wired to
      // canRunPayroll — PM has BILLING_RUN:true but PAYROLL_RUN:false in
      // the real matrix, so PM could never see the button despite being
      // authorized. Own flag, own action.
      canRunBilling:     RBAC.hasPermission(actor, RBAC.ACTIONS.BILLING_RUN),
      // Timesheet-for-any-period feature, CEO/HR_ACCOUNTING only — RBAC
      // matrix already gates TIMESHEET_GENERATE to CEO/SYSTEM/HR_ACCOUNTING.
      canGenerateTimesheet: RBAC.hasPermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE),
      // Priority 1 (2026-12-09): "Confirm My Hours" panel. The CEO/HR
      // tracker uses canGenerateTimesheet (same gate as the server side).
      canConfirmTimesheet:  RBAC.hasPermission(actor, RBAC.ACTIONS.TIMESHEET_CONFIRM),
      canUnlockTimesheet:   RBAC.hasPermission(actor, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT),  // CEO only
      // Priority 2 (2026-12-10): supplemental hours
      canSubmitSupplemental:  RBAC.hasPermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT),   // TL/PM/CEO/HR
      canApproveSupplemental: RBAC.hasPermission(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_APPROVE),  // CEO/HR
      // Payout Statement preview, CEO/HR_ACCOUNTING only — RBAC matrix
      // already gates PAYROLL_PREVIEW to CEO/SYSTEM/HR_ACCOUNTING (no
      // matrix change needed, see design spec §6).
      canPreviewPayoutStatement: RBAC.hasPermission(actor, RBAC.ACTIONS.PAYROLL_PREVIEW),
      // Work log corrections. Raw role !== 'QC' excludes plain QC actors
      // even though RBAC.PERMISSION_MATRIX['QC'] must say true for
      // WORK_LOG_AMEND/VOID so the QC_REVIEWER alias (same canonical row)
      // passes — see WorkLogCorrectionHandler.gs's checkCorrectionScope_.
      // Either grant opens the button: the self-service action, or the
      // WORK_LOG_CORRECTION_ADMIN carve-out added 2026-09-04 for
      // HR_ACCOUNTING's admin-mediated corrections — mirrors
      // WorkLogCorrectionHandler.gs's enforceCorrectionPermission_.
      canAmendWork:      role !== 'QC' && (RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_AMEND) || RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_CORRECTION_ADMIN)),
      canVoidWork:       role !== 'QC' && (RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_VOID)  || RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_CORRECTION_ADMIN)),
      canReassignWork:   RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_REASSIGN),
      hasAllWorkScope:   actor.scope === RBAC.SCOPES.ALL
    };
  }

  // ============================================================
  // SECTION 4b: checkPaystubPending_
  // ============================================================

  /**
   * Returns true if the actor has a PENDING_CONFIRMATION payroll record
   * for the current period. Fails silently — a missing table returns false.
   *
   * @param {Object} actor
   * @returns {boolean}
   */
  function checkPaystubPending_(actor) {
    try {
      var periodId = Identifiers.generateCurrentPeriodId();
      var rows = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, {
        callerModule: 'PortalData',
        periodId:     periodId
      });
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var et = String(r.event_type || '').trim();
        if (String(r.person_code || '').trim()  === actor.personCode &&
            (et === 'PAYROLL_CALCULATED' || et === 'PAYROLL_SUPPLEMENTAL') &&   // P2: supplemental-only staff confirm too
            String(r.status      || '').trim()  === 'PENDING_CONFIRMATION' &&
            String(r.period_id   || '').trim()  === periodId) {
          return true;
        }
      }
    } catch (e) { /* FACT_PAYROLL_LEDGER may not exist yet */ }
    return false;
  }

  // ============================================================
  // SECTION 5: writeQueueItem
  // ============================================================

  /**
   * Builds and appends a queue item to STG_PROCESSING_QUEUE.
   * This is the portal's intake path — equivalent to a form submission.
   *
   * @param {string} formType    Config.FORM_TYPES value
   * @param {string} payloadJson JSON string of the action payload
   * @param {string} email       Submitter email (from Session)
   * @returns {string}  The new queue_id
   */
  function writeQueueItem(formType, payloadJson, email) {
    var queueId = Identifiers.generateId();

    var queueRow = {
      queue_id:        queueId,
      form_type:       formType,
      submitter_email: email,
      submitted_at:    new Date().toISOString(),
      status:          'PENDING',
      payload_json:    payloadJson,
      retry_count:     0,
      error_message:   ''
    };

    DAL.appendRow(
      Config.TABLES.STG_PROCESSING_QUEUE,
      queueRow,
      { callerModule: 'PortalData' }
    );

    Logger.info('PORTAL_QUEUE_ITEM_WRITTEN', {
      module:    'PortalData',
      message:   'Queue item written from portal',
      queue_id:  queueId,
      form_type: formType,
      actor:     email
    });

    return queueId;
  }

  // ============================================================
  // SECTION 6: getLeaderDashboard
  //
  // Returns team hours (from FACT_WORK_LOGS) and payroll status
  // (from MART_PAYROLL_SUMMARY) for the current period.
  // Requires CEO / PM / TEAM_LEAD role.
  // ============================================================

  function addDashHours_(hoursMap, code, row) {
    var hrs = parseFloat(row.hours) || 0;
    if (!hoursMap[code]) hoursMap[code] = { design: 0, qc: 0 };
    if (String(row.actor_role || '').toUpperCase() === 'QC') hoursMap[code].qc += hrs;
    else                                                     hoursMap[code].design += hrs;
  }

  /**
   * @param {string} email
   * @returns {string}  JSON: { period_id, team_hours[], payroll_status[] }
   */
  function getLeaderDashboard(email) {
    var actor = RBAC.resolveActor(email);
    var role  = actor.role || '';
    if (role !== 'CEO' && role !== 'PM' && role !== 'TEAM_LEAD' && role !== 'ADMIN') {
      throw new Error('Leader dashboard requires CEO, PM, or TEAM_LEAD role.');
    }

    var periodId = Identifiers.generateCurrentPeriodId();

    // ── 1. Load staff name map — ACTIVE staff only ───────────
    var staffNameMap  = {};
    // person_code → supervisor_code from the CURRENT roster row (SCD-2:
    // a supervisor change closes the old row with effective_to < today).
    // Used by the CEO/PM Team Hours view to group people by TL.
    var supervisorMap = {};
    var todayIso      = new Date().toISOString().substring(0, 10);
    try {
      var staffRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
      for (var s = 0; s < staffRows.length; s++) {
        var sr       = staffRows[s];
        var isActive = sr.active === true || String(sr.active || '').toUpperCase() === 'TRUE';
        if (!isActive) continue; // exclude inactive, departed, and test actors
        var code = String(sr.person_code || '').trim();
        if (!code) continue;
        staffNameMap[code] = String(sr.name || code);
        var srTo = pdToIsoDate_(sr.effective_to);
        if (!srTo || srTo >= todayIso) supervisorMap[code] = String(sr.supervisor_code || '').trim();
      }
    } catch (e) { /* table may not exist yet */ }

    // ── 2. Aggregate hours from FACT_WORK_LOGS ────────────────
    // Only track ACTIVE roster codes (staffNameMap, built in Section 1
    // above from DIM_STAFF_ROSTER active=true) — this is the single
    // source of truth for who appears here. No hardcoded per-code
    // exclusion list (removed 2026-07-09, R10 follow-up) — deactivate
    // a person_code in the roster to hide them, not by adding a name
    // to a list in this file.
    // BTD/SNA: legacy V2 codes still in roster with active jobs — MIGRATED events skipped.
    var SUPERSEDED_CODES  = { 'BTD': true, 'SNA': true };
    var hoursMap  = {};
    var keptLogs  = []; // rows that passed the filters above — reused for TL scoping
    try {
      var workLogs = DAL.readAll(Config.TABLES.FACT_WORK_LOGS, {
        callerModule: 'PortalData',
        periodId:     periodId
      });
      for (var w = 0; w < workLogs.length; w++) {
        var wrow  = workLogs[w];
        var wcode = String(wrow.actor_code || '').trim();
        if (!wcode || !staffNameMap[wcode]) continue; // not on active roster
        if (SUPERSEDED_CODES[wcode] && wrow.event_type === 'WORK_LOG_MIGRATED') continue;
        keptLogs.push(wrow);
        addDashHours_(hoursMap, wcode, wrow);
      }
    } catch (e) { /* no work logs yet */ }

    // ── Scope by role ─────────────────────────────────────────
    // TEAM_LEAD: per entry via TeamLeadScope — own + direct reports +
    // account-supervised entries (2026-10-20: AR001's SBS hours for SDA,
    // not his Nelson hours). Same set as My Hours and corrections.
    // CEO and PM: no filter — full list returned.
    if (role === 'ADMIN') {
      hoursMap = {};
    } else if (role === 'TEAM_LEAD') {
      var tlScope = TeamLeadScope.forPeriod(actor.personCode || '', periodId);
      hoursMap = {};
      for (var k = 0; k < keptLogs.length; k++) {
        var krow  = keptLogs[k];
        var kcode = String(krow.actor_code || '').trim();
        if (tlScope.inScope(kcode, krow.job_number)) addDashHours_(hoursMap, kcode, krow);
      }
    }

    var teamHours = [];
    var hoursCodes = Object.keys(hoursMap);
    for (var h = 0; h < hoursCodes.length; h++) {
      var hcode  = hoursCodes[h];
      var hentry = hoursMap[hcode];
      var design = Math.round(hentry.design * 100) / 100;
      var qc     = Math.round(hentry.qc     * 100) / 100;
      var total  = Math.round((design + qc) * 100) / 100;
      if (total <= 0) continue; // net-zero or reversed entries — hide from display
      var supCode = supervisorMap[hcode] || '';
      teamHours.push({
        person_code:     hcode,
        name:            staffNameMap[hcode],
        supervisor_code: supCode,
        supervisor_name: supCode ? (staffNameMap[supCode] || supCode) : '',
        design_hours: design,
        qc_hours:     qc,
        total_hours:  total
      });
    }
    teamHours.sort(function(a, b) { return b.total_hours - a.total_hours; });

    // ── 3. Payroll status ──────────────────────────────────────
    // RBAC audit finding, 2026-08-05: was hardcoded `role === 'CEO'` —
    // exactly the anti-pattern RBAC.gs's own file header forbids. Per
    // the real matrix, PM also has PAYROLL_VIEW:true and should see
    // this too (TEAM_LEAD/ADMIN correctly still don't — both lack
    // PAYROLL_VIEW).
    var payrollStatus = [];
    if (RBAC.hasPermission(actor, RBAC.ACTIONS.PAYROLL_VIEW)) {
      try {
        var martRows = DAL.readAll(Config.TABLES.MART_PAYROLL_SUMMARY, { callerModule: 'PortalData' });
        for (var m = 0; m < martRows.length; m++) {
          var mrow = martRows[m];
          if (String(mrow.period_id || '') !== periodId) continue;
          var mcode = String(mrow.person_code || '');
          payrollStatus.push({
            person_code:      mcode,
            name:             staffNameMap[mcode] || mcode,
            design_pay:       parseFloat(mrow.design_pay)       || 0,
            qc_pay:           parseFloat(mrow.qc_pay)           || 0,
            supervisor_bonus: parseFloat(mrow.supervisor_bonus) || 0,
            total_pay:        parseFloat(mrow.total_pay)        || 0,
            status:           String(mrow.status || 'NOT_RUN'),
            annual_bonus_inr: 0
          });
        }
      } catch (e) { /* MART may be empty */ }

      // ── 4. Annual bonus from FACT_QUARTERLY_BONUS ─────────────
      var annualBonusMap = {};
      try {
        var annualPid = 'ANNUAL-' + periodId.substring(0, 4);
        var bonusRows = DAL.readAll(Config.TABLES.FACT_QUARTERLY_BONUS, { callerModule: 'PortalData' });
        for (var b = 0; b < bonusRows.length; b++) {
          var br = bonusRows[b];
          if (String(br.event_type        || '') !== 'ANNUAL_BONUS') continue;
          if (String(br.quarter_period_id || '') !== annualPid)      continue;
          var bcode = String(br.person_code || '').trim();
          if (bcode) annualBonusMap[bcode] = parseFloat(br.bonus_inr) || 0;
        }
      } catch (e) { /* FACT_QUARTERLY_BONUS may be empty */ }

      for (var p = 0; p < payrollStatus.length; p++) {
        payrollStatus[p].annual_bonus_inr = annualBonusMap[payrollStatus[p].person_code] || 0;
      }
    }

    return JSON.stringify({
      period_id:      periodId,
      team_hours:     teamHours,
      payroll_status: payrollStatus
    });
  }

  // ============================================================
  // SECTION 7: getMyRatees
  //
  // Returns the list of staff this rater should rate this quarter.
  // TEAM_LEAD -> designers where supervisor_code = rater's person_code
  // PM        -> designers where pm_code = rater's person_code
  // CEO       -> all active TEAM_LEAD and PM staff
  // ============================================================

  /** A Sheets date cell (Date object or string) -> 'YYYY-MM-DD'. */
  function pdToIsoDate_(val) {
    if (!val) return '';
    if (val instanceof Date) {
      var y = val.getFullYear();
      var m = String(val.getMonth() + 1); if (m.length < 2) m = '0' + m;
      var d = String(val.getDate());      if (d.length < 2) d = '0' + d;
      return y + '-' + m + '-' + d;
    }
    return String(val).trim().substring(0, 10);
  }

  /**
   * 'YYYY-Qn' -> 'YYYY-MM-DD', the LAST day of that quarter. Pure
   * string/integer math — no Date object, no timezone concerns, and no
   * leap-year handling needed since every quarter-ending month (Mar/Jun/
   * Sep/Dec) has a fixed day count. Self-contained deliberately:
   * QuarterlyBonusEngine.quarterDateRange_ does similar math and is
   * public, but PortalData (T07) must not depend on QuarterlyBonusEngine
   * (T10) — Rule A1.
   */
  function quarterEndDate_(quarterPeriodId) {
    var parts = String(quarterPeriodId || '').split('-Q');
    var year  = parseInt(parts[0], 10);
    var q     = parseInt(parts[1], 10);
    var endMonthDay = { 1: [3, 31], 2: [6, 30], 3: [9, 30], 4: [12, 31] }[q];
    if (!year || !endMonthDay) throw new Error('PortalData: invalid quarterPeriodId "' + quarterPeriodId + '"');
    var mm = String(endMonthDay[0]); if (mm.length < 2) mm = '0' + mm;
    return year + '-' + mm + '-' + endMonthDay[1];
  }

  /**
   * The date used to resolve "who supervised this person for rating
   * purposes this quarter" — min(quarter's end date, today).
   *
   * Business rule, chosen deliberately over two rejected alternatives
   * after a real DEV run caught both:
   *   - Quarter START date: wrong — a mid-quarter change still falls
   *     inside the OLD supervisor's range at the quarter's first day, so
   *     the rating request went to whoever supervised on day one, not
   *     whoever actually supervised the person for the rest of the
   *     quarter.
   *   - Quarter END date alone: wrong two ways — (1) a change effective
   *     LATE in a quarter (e.g. 2 days before it ends) would route the
   *     ENTIRE quarter to the new supervisor, the mirror image of the
   *     start-date bug, just flipped to the other boundary; (2) for the
   *     CURRENT, in-progress quarter, the end date is a FUTURE date — a
   *     supervisor change scheduled to take effect later this quarter
   *     would show the future supervisor as already responsible today,
   *     before the change has actually happened.
   *
   * min(quarter_end, today) fixes (2) completely — this function never
   * resolves a date later than today, so a not-yet-effective future
   * change is correctly invisible until its effective date arrives.
   *
   * KNOWN, ACCEPTED LIMITATION (not fixed here — see PROJECT_MEMORY.md
   * §3.2 for the recorded decision): a change effective late in a
   * CLOSED quarter still attributes that whole quarter's rating request
   * to the new supervisor, even if they only supervised the person for
   * a few days of it. The more correct alternative — attribute to
   * whichever supervisor covered the MOST days of the quarter — was
   * considered and explicitly deferred as more complex than this
   * decision warranted right now. If this limitation becomes a real
   * problem in practice, that's the fix to build.
   *
   * @param {string} quarterPeriodId  'YYYY-Qn'
   * @returns {string} 'YYYY-MM-DD'
   */
  function ratingAsOfDate_(quarterPeriodId) {
    var qEnd  = quarterEndDate_(quarterPeriodId);
    var today = pdToIsoDate_(new Date());
    return qEnd < today ? qEnd : today;
  }

  /**
   * Resolves a DIM_STAFF_ROSTER row set (which may contain more than one
   * historical row per person_code, per Task 2's SCD-2-style
   * changeSupervisor()) down to one row per person_code — whichever row's
   * effective_from/effective_to range covers asOfDate, inclusive on both
   * ends. Also requires active='TRUE' on that row, same as the prior
   * behavior — the only change is WHICH row gets checked (as-of a date,
   * not implicitly "whatever's there").
   *
   * @param {Object[]} rows
   * @param {string}   asOfDate  'YYYY-MM-DD'
   * @returns {Object}  { person_code: row }
   */
  function resolveRosterAsOf_(rows, asOfDate) {
    var resolved = {};
    for (var i = 0; i < rows.length; i++) {
      var s = rows[i];
      var isActive = s.active === true || String(s.active).toUpperCase().trim() === 'TRUE';
      if (!isActive) continue;

      var code = String(s.person_code || '').trim();
      if (!code) continue;

      var effFrom = pdToIsoDate_(s.effective_from);
      var effTo   = pdToIsoDate_(s.effective_to);

      // Integrity check, unconditional — fires regardless of whether this
      // row would otherwise match asOfDate. An inverted window is data
      // corruption, not something to silently skip past. Added 2026-07-27
      // after a broken changeSupervisor() idempotency check produced
      // exactly this shape in DEV.
      if (effFrom && effTo && effTo < effFrom) {
        throw new Error('PortalData.resolveRosterAsOf_: person_code "' + code + '" has a DIM_STAFF_ROSTER row ' +
                         'with an inverted validity window (effective_from="' + effFrom + '" is AFTER ' +
                         'effective_to="' + effTo + '") — this is data corruption, not a query issue. ' +
                         'Clean up the row before re-running.');
      }

      if (effFrom && effFrom > asOfDate) continue;
      if (effTo   && effTo   < asOfDate) continue;

      if (resolved[code]) {
        throw new Error('PortalData.resolveRosterAsOf_: more than one DIM_STAFF_ROSTER row resolves as ' +
                         'valid for person_code "' + code + '" as of ' + asOfDate + ' — refusing to silently ' +
                         'pick one (would silently corrupt rating routing). Conflicting rows: ' +
                         'supervisor_code="' + resolved[code].supervisor_code + '" vs "' + String(s.supervisor_code || '').trim() +
                         '". Clean up DIM_STAFF_ROSTER for this person_code before re-running.');
      }
      resolved[code] = s;
    }
    return resolved;
  }

  /**
   * Returns the list of staff this rater should rate this quarter.
   * TEAM_LEAD -> designers where supervisor_code = rater's person_code
   * PM        -> all active DESIGNER / QC / QC_REVIEWER staff (any pm_code)
   * CEO       -> all active TEAM_LEAD and PM staff
   *
   * @param {string} raterEmail
   * @param {string} quarterPeriodId  e.g. '2026-Q1'
   * @returns {string}  JSON array of { person_code, name, role }
   */
  function getMyRatees(raterEmail, quarterPeriodId, raterCode, raterToken) {
    var actor;
    if (raterEmail) {
      actor = RBAC.resolveActor(raterEmail);
    } else {
      requireValidRatingToken_(raterCode, quarterPeriodId, raterToken);
      actor = resolveActorByCode_(raterCode);
    }
    RBAC.enforcePermission(actor, RBAC.ACTIONS.RATE_STAFF);

    var allStaff;
    try {
      allStaff = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return JSON.stringify([]);
      throw e;
    }

    return JSON.stringify(rateesFor_(actor, quarterPeriodId, allStaff).ratees);
  }

  /**
   * The ratee list for a rater — shared by getMyRatees (what the rating page
   * shows) and submitRating's authorization guard (B1), so the two can never
   * disagree.
   *
   * @param {Object}   actor            resolved rater { role, personCode }
   * @param {string}   quarterPeriodId  'YYYY-Qn'
   * @param {Object[]} allStaff         DIM_STAFF_ROSTER rows
   * @returns {{ ratees: Object[], resolved: Object }}  resolved = person_code → roster row as of the rating date
   */
  function rateesFor_(actor, quarterPeriodId, allStaff) {
    // Task 2 (effective-dating): resolve each person_code to the ONE
    // DIM_STAFF_ROSTER row valid as of min(quarter end, today) — see
    // ratingAsOfDate_()'s own comment for the full business-rule
    // reasoning and its one documented, accepted limitation.
    var asOfDate = ratingAsOfDate_(quarterPeriodId);
    var resolved = resolveRosterAsOf_(allStaff, asOfDate);

    var ratees = [];
    var seen   = {};
    var resolvedCodes = Object.keys(resolved);
    for (var i = 0; i < resolvedCodes.length; i++) {
      var s = resolved[resolvedCodes[i]];

      var role    = String(s.role || '').toUpperCase().trim();
      var include = false;

      if (actor.role === 'TEAM_LEAD' && String(s.supervisor_code || '').trim() === actor.personCode) {
        include = true; // any direct report regardless of role (TLs can supervise other TLs)
      } else if (actor.role === 'PM') {
        // PM rates every designer and QC, whatever their pm_code (2026-12-09,
        // Raj: Sarty must be able to rate DBG/AR001, whose pm_code is CEO).
        // Matches QuarterlyBonusEngine, which fills the PM slot for these
        // roles from any rater_role=PM rating. TLs and PMs are the CEO's.
        include = (role === 'DESIGNER' || role === 'QC' || role === 'QC_REVIEWER');
      } else if (actor.role === 'CEO') {
        include = (role === 'TEAM_LEAD' || role === 'PM');
      }

      if (include) {
        var pCode = String(s.person_code || '');
        if (pCode && !seen[pCode]) {
          seen[pCode] = true;
          ratees.push({ person_code: pCode, name: String(s.name || ''), role: role });
        }
      }
    }
    return { ratees: ratees, resolved: resolved };
  }

  // ============================================================
  // SECTION 8: submitRating
  //
  // Validates and writes a performance rating to FACT_PERFORMANCE_RATINGS.
  // Each score is 1-5. avg_score_normalized = (avg_raw - 1) / 4 -> 0.0-1.0.
  // Last write wins per rater/ratee/period (rater can revise their rating).
  // ============================================================

  /**
   * Validates and writes a performance rating to FACT_PERFORMANCE_RATINGS.
   * payload: { ratee_code, score_quality, score_sop, score_communication,
   *            score_initiative, quarter_period_id }
   * Each score is 1-5. avg_score_normalized = (avg_raw - 1) / 4 -> 0.0-1.0.
   * Last write wins per rater/ratee/period (rater can revise their rating).
   *
   * @param {string} raterEmail
   * @param {string} payloadJson
   * @returns {string}  JSON: { ok: true }
   */
  function submitRating(raterEmail, payloadJson, raterCode, raterToken) {
    var payload;
    try {
      payload = JSON.parse(payloadJson);
    } catch (e) {
      throw new Error('PortalData.submitRating: invalid JSON payload.');
    }

    // Identity: session email if present; otherwise the raterCode from
    // the emailed link, which MUST carry a valid HMAC token. A bare
    // raterCode is client-supplied and is never trusted on its own.
    var actor;
    if (raterEmail) {
      actor = RBAC.resolveActor(raterEmail);
    } else {
      requireValidRatingToken_(raterCode, String(payload.quarter_period_id || '').trim(), raterToken);
      actor = resolveActorByCode_(raterCode);
    }
    RBAC.enforcePermission(actor, RBAC.ACTIONS.RATE_STAFF);

    var rateeCode = String(payload.ratee_code          || '').trim();
    var qPid      = String(payload.quarter_period_id   || '').trim();
    var sq        = parseInt(payload.score_quality      || 0, 10);
    var ss        = parseInt(payload.score_sop          || 0, 10);
    var sc        = parseInt(payload.score_communication || 0, 10);
    var si        = parseInt(payload.score_initiative   || 0, 10);

    if (!rateeCode) throw new Error('PortalData.submitRating: ratee_code is required.');
    if (!qPid)      throw new Error('PortalData.submitRating: quarter_period_id is required.');

    // ── Security B1 (2026-12-07): ratee must belong to this rater ──
    // Allowed only if (a) rateeCode is on the rater's own ratee list (the
    // same list getMyRatees shows), or (b) the rater is CEO and the ratee's
    // pm_code is the CEO — the CEO acting as PM (e.g. DBG, AR001, DBS).
    // Without this, any TL could overwrite any designer's TL score.
    var rosterRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' }) || [];
    var rateeInfo  = rateesFor_(actor, qPid, rosterRows);
    var onList     = rateeInfo.ratees.some(function (r) { return r.person_code === rateeCode; });
    var rateeRow   = rateeInfo.resolved[rateeCode];
    // pm_code may name the CEO by the CEO's own actor code (e.g. RAJ) or by
    // the roster's CEO row code (PROD: DBG/AR001 have pm_code 'CEO' while
    // the CEO login resolves to personCode 'RAJ') — accept either.
    var pmCode     = rateeRow ? String(rateeRow.pm_code || '').trim() : '';
    var pmRow      = pmCode ? rateeInfo.resolved[pmCode] : null;
    var ceoAsPm    = actor.role === 'CEO' && !!pmCode &&
                     (pmCode === String(actor.personCode || '').trim() ||
                      (!!pmRow && String(pmRow.role || '').toUpperCase().trim() === 'CEO'));
    if (!onList && !ceoAsPm) {
      Logger.warn('QB_RATING_UNAUTHORIZED', { module: 'PortalData',
        rater: actor.personCode, rater_role: actor.role, ratee: rateeCode, period: qPid });
      throw new Error('PortalData.submitRating: ' + actor.personCode + ' is not authorized to rate ' +
                      rateeCode + ' for ' + qPid + ' — they are not on your rating list.');
    }

    var scores = [sq, ss, sc, si];
    for (var v = 0; v < scores.length; v++) {
      if (scores[v] < 1 || scores[v] > 5) {
        throw new Error('PortalData.submitRating: all scores must be 1-5.');
      }
    }

    var avgRaw        = (sq + ss + sc + si) / 4;
    var avgNormalized = Math.round(((avgRaw - 1) / 4) * 10000) / 10000;

    var idempotencyKey = 'PERF_RATING|' + actor.personCode + '|' + rateeCode + '|' + qPid + '|' + Identifiers.generateId();
    IdempotencyEngine.checkAndMark(idempotencyKey);

    DAL.appendRow(Config.TABLES.FACT_PERFORMANCE_RATINGS, {
      rating_id:            Identifiers.generateId(),
      period_id:            qPid,
      ratee_code:           rateeCode,
      rater_code:           actor.personCode,
      rater_role:           actor.role,
      score_quality:        sq,
      score_sop:            ss,
      score_communication:  sc,
      score_initiative:     si,
      avg_score_normalized: avgNormalized,
      submitted_at:         new Date().toISOString(),
      idempotency_key:      idempotencyKey
    }, { callerModule: 'PortalData', periodId: qPid });

    Logger.info('QB_RATING_SUBMITTED', { module: 'PortalData',
      message: 'Performance rating submitted',
      rater: actor.personCode, ratee: rateeCode, period: qPid, avg: avgNormalized });

    return JSON.stringify({ ok: true });
  }

  // ============================================================
  // HELPER: resolveActorByCode_
  // Used when Session.getActiveUser().getEmail() returns '' (e.g. TL/PM
  // following an emailed link without GAS OAuth session). Reads the
  // DIM_STAFF_ROSTER row for the person_code, extracts their email, and
  // delegates to RBAC.resolveActor() so all permission checks are normal.
  // ============================================================

  /**
   * Computes the HMAC-SHA256 rating-link token for a rater + period.
   * Secret lives in Script Properties (RATING_LINK_SECRET) — generate
   * once with runGenerateRatingSecret().
   *
   * @param {string} raterCode  person_code of the rater
   * @param {string} periodId   e.g. '2026-Q2'
   * @returns {string}  web-safe base64 token
   */
  function ratingToken_(raterCode, periodId) {
    var secret = PropertiesService.getScriptProperties().getProperty('RATING_LINK_SECRET');
    if (!secret) {
      throw new Error('RATING_LINK_SECRET not set. Run runGenerateRatingSecret() once from the Apps Script editor.');
    }
    var msg   = String(raterCode || '') + '|' + String(periodId || '');
    var bytes = Utilities.computeHmacSha256Signature(msg, secret);
    return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
  }

  /**
   * Verifies a rating-link token. Throws on mismatch — rater identity
   * via URL code alone is NOT trusted (it is client-supplied).
   *
   * @param {string} raterCode
   * @param {string} periodId
   * @param {string} token
   */
  function requireValidRatingToken_(raterCode, periodId, token) {
    if (!token) {
      throw new Error('PortalData: rating link token missing. Use the link from your rating request email.');
    }
    if (String(token) !== ratingToken_(raterCode, periodId)) {
      throw new Error('PortalData: invalid rating link token for rater ' + raterCode + '.');
    }
  }

  function resolveActorByCode_(personCode) {
    if (!personCode) throw new Error('PortalData: rater identity missing — no session email and no rater code.');
    var rows;
    try {
      rows = DAL.readWhere(Config.TABLES.DIM_STAFF_ROSTER, { person_code: personCode });
    } catch (e) {
      throw new Error('PortalData: cannot look up rater code ' + personCode + ': ' + e.message);
    }
    if (!rows || rows.length === 0) throw new Error('PortalData: unknown rater code: ' + personCode);
    var row = null;
    for (var i = 0; i < rows.length; i++) {
      var active = rows[i].active;
      if (active === true || String(active).toUpperCase() === 'TRUE') { row = rows[i]; break; }
    }
    if (!row) throw new Error('PortalData: rater ' + personCode + ' is inactive.');
    var email = String(row.email || '').trim();
    if (!email) throw new Error('PortalData: rater ' + personCode + ' has no email in roster.');
    return RBAC.resolveActor(email);
  }

  // ============================================================
  // HELPER: currentQuarterPeriodId_
  // ============================================================

  /** Returns the current quarter period ID, e.g. '2026-Q2'. */
  function currentQuarterPeriodId_() {
    var now   = new Date();
    var month = now.getMonth() + 1;  // 1-12
    var year  = now.getFullYear();
    var q     = month <= 3 ? 'Q1' : month <= 6 ? 'Q2' : month <= 9 ? 'Q3' : 'Q4';
    return year + '-' + q;
  }

  // ============================================================
  // SECTION 9: sendRatingRequests
  //
  // Emails every active TL and PM their personal link to the
  // quarterly ratings portal for the given period.
  // Portal base URL is read from Script Property PORTAL_BASE_URL.
  // CEO only.
  // ============================================================

  /**
   * Sends rating-request emails to all active TLs and PMs.
   * Each email contains a direct link: PORTAL_BASE_URL?page=rate-staff&period=periodId
   *
   * @param {string} actorEmail
   * @param {string} periodId    e.g. '2026-Q1' (pass '' for current quarter)
   * @param {string} [testEmail] If set, all emails are routed here instead of real addresses
   * @returns {{ period_id, emails_sent, recipients: string[] }}
   */
  function sendRatingRequests(actorEmail, periodId, testEmail, dryRun) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);

    periodId  = periodId  || currentQuarterPeriodId_();
    testEmail = testEmail || null;
    dryRun    = !!dryRun;

    var portalBaseUrl = PropertiesService.getScriptProperties().getProperty('PORTAL_BASE_URL') || '';
    if (!portalBaseUrl) {
      throw new Error('PORTAL_BASE_URL not set. Run setPortalBaseUrl(url) once from the Apps Script editor.');
    }

    var baseRatingUrl = portalBaseUrl + '?page=rate-staff&period=' + encodeURIComponent(periodId);
    var ceoRatingUrl  = baseRatingUrl; // CEO is session-authenticated; no rater param needed

    var allStaff;
    try {
      allStaff = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return { period_id: periodId, emails_sent: 0, recipients: [] };
      throw e;
    }

    var today = new Date().toISOString().substring(0, 10);

    // ── Build active staff index ──────────────────────────────
    var staffMap = {}; // person_code → { code, name, role, email, supervisorCode, pmCode }
    for (var i = 0; i < allStaff.length; i++) {
      var s = allStaff[i];
      var isActiveSr = s.active === true || String(s.active).toUpperCase().trim() === 'TRUE';
      if (!isActiveSr) continue;
      var et = s.effective_to;
      if (et instanceof Date) {
        var ey = et.getFullYear(), em = String(et.getMonth()+1), ed = String(et.getDate());
        if (em.length < 2) em = '0'+em; if (ed.length < 2) ed = '0'+ed;
        et = ey+'-'+em+'-'+ed;
      } else { et = String(et||'').trim().substring(0,10); }
      if (et && et < today) continue;

      var code = String(s.person_code || '').trim();
      if (!code) continue;
      staffMap[code] = {
        code:           code,
        name:           String(s.name || code),
        role:           String(s.role || '').toUpperCase().trim(),
        email:          String(s.email || '').trim(),
        supervisorCode: String(s.supervisor_code || '').trim(),
        pmCode:         String(s.pm_code || '').trim()
      };
    }

    // ── Build rater → ratee name list ────────────────────────
    // CEO ratees:        all TLs + PMs
    // Supervisor ratees: anyone where supervisor_code = this person.
    //   2026-07-16 fix: no longer gated on the supervisor's own role.
    //   Previously required staffMap[supervisorCode].role === 'TEAM_LEAD',
    //   which meant a PM-role supervisor's direct reports were invisible
    //   (e.g. SGO supervises DBS, but SGO.role='PM' so DBS never appeared
    //   anywhere). The roster assignment (supervisor_code) is authoritative
    //   regardless of the supervisor's role title.
    // PM ratees:          DESIGNERs where pm_code = PM
    var raterRatees = {}; // person_code → [name, ...]
    var ceoRateeNames = [];

    for (var code in staffMap) {
      var m = staffMap[code];

      // CEO list
      if (m.role === 'TEAM_LEAD' || m.role === 'PM') {
        ceoRateeNames.push(m.name);
      }

      // Supervisor ratees — role-ungated (see comment above).
      var addedViaSupervisor = false;
      if (m.supervisorCode && staffMap[m.supervisorCode]) {
        if (!raterRatees[m.supervisorCode]) raterRatees[m.supervisorCode] = [];
        raterRatees[m.supervisorCode].push(m.name);
        addedViaSupervisor = true;
      }

      // PM ratees (designers only). Skip if supervisor_code === pm_code
      // (same rater already got this ratee added above) — otherwise the
      // same person would be listed twice under one rater's email.
      if (m.pmCode && staffMap[m.pmCode] && staffMap[m.pmCode].role === 'PM' && m.role === 'DESIGNER') {
        if (!(addedViaSupervisor && m.pmCode === m.supervisorCode)) {
          if (!raterRatees[m.pmCode]) raterRatees[m.pmCode] = [];
          raterRatees[m.pmCode].push(m.name);
        }
      }
    }

    var emailsSent = 0;
    var recipients = [];

    // ── CEO email (1 email, sent to actorEmail) ───────────────
    if (ceoRateeNames.length > 0) {
      var ceoRecipient = testEmail || actorEmail;
      if (!dryRun) MailApp.sendEmail({
        to:      ceoRecipient,
        subject: 'BLC Nexus — Please submit your ' + periodId + ' performance ratings'
                 + (testEmail ? ' [TEST]' : ''),
        htmlBody: [
          '<p>Hi,</p>',
          '<p>Please submit your quarterly performance ratings for <strong>' + periodId + '</strong>.</p>',
          '<p>You are rating: <strong>' + ceoRateeNames.join(', ') + '</strong></p>',
          '<p><a href="' + ceoRatingUrl + '" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#fff;text-decoration:none;border-radius:4px;">Submit Ratings</a></p>',
          '<p>If the button above doesn\'t work: ' + ceoRatingUrl + '</p>',
          '<p>Thanks,<br>BLC Nexus</p>'
        ].join('\n')
      });
      recipients.push(ceoRecipient);
      emailsSent++;
    }

    // ── TL + PM emails (1 per rater, lists their ratees) ─────
    for (var raterCode in raterRatees) {
      var rater     = staffMap[raterCode];
      var rateeList = raterRatees[raterCode];
      if (!rater || !rater.email || rateeList.length === 0) continue;

      // Embed rater code so the page can identify the user without a GAS OAuth session
      var raterUrl  = baseRatingUrl + '&rater=' + encodeURIComponent(raterCode) +
                      '&rtoken=' + encodeURIComponent(ratingToken_(raterCode, periodId));
      var recipient = testEmail || rater.email;
      if (!dryRun) MailApp.sendEmail({
        to:      recipient,
        subject: 'BLC Nexus — Please submit your ' + periodId + ' performance ratings'
                 + (testEmail ? ' [TEST — for ' + rater.email + ']' : ''),
        htmlBody: [
          '<p>Hi ' + rater.name + ',</p>',
          '<p>Please submit your quarterly performance ratings for <strong>' + periodId + '</strong>.</p>',
          '<p>You are rating: <strong>' + rateeList.join(', ') + '</strong></p>',
          '<p><a href="' + raterUrl + '" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#fff;text-decoration:none;border-radius:4px;">Submit Ratings</a></p>',
          '<p>If the button above doesn\'t work: ' + raterUrl + '</p>',
          '<p>Please submit by end of month.</p>',
          '<p>Thanks,<br>BLC Nexus</p>'
        ].join('\n')
      });
      recipients.push(recipient);
      emailsSent++;
    }

    Logger.info('RATING_REQUESTS_SENT', {
      module: 'PortalData', message: dryRun ? 'Dry run — no emails sent' : 'Rating request emails sent',
      period_id: periodId, emails_sent: emailsSent, actor: actorEmail
    });

    var result = { period_id: periodId, emails_sent: dryRun ? 0 : emailsSent, recipients: recipients };
    if (dryRun) {
      result.dry_run = true;
      result.would_send = [];
      // 2026-07-15: url (and personCode for TL/PM) added — purely additive,
      // does not change any existing field or touch the !dryRun send path.
      // Computes the SAME real, valid ratingToken_() the live send would
      // use, so a preview built on this can show the actual clickable URL
      // rather than a placeholder.
      if (ceoRateeNames.length > 0) {
        result.would_send.push({ to: testEmail || actorEmail, label: 'CEO', rates: ceoRateeNames, url: ceoRatingUrl });
      }
      for (var rc in raterRatees) {
        if (staffMap[rc] && raterRatees[rc].length > 0) {
          var previewUrl = baseRatingUrl + '&rater=' + encodeURIComponent(rc) +
                            '&rtoken=' + encodeURIComponent(ratingToken_(rc, periodId));
          result.would_send.push({
            to: testEmail || staffMap[rc].email, label: staffMap[rc].name + ' (' + staffMap[rc].role + ')',
            rates: raterRatees[rc], url: previewUrl, personCode: rc,
            // realEmail added alongside url/personCode — the live send's subject
            // tag embeds rater.email (the rater's OWN real address), NOT the
            // redirected recipient, so HR can see who each email was really
            // meant for. would_send's "to" is already testEmail-substituted;
            // this is the one place that substitution needs to be bypassed for
            // an accurate preview.
            realEmail: staffMap[rc].email
          });
        }
      }
    }
    return result;
  }

  // ============================================================
  // SECTION 10: getRatingsGaps + sendRatingReminder
  // ============================================================

  /**
   * Returns the list of raters who have not yet completed their Q ratings.
   * CEO only. Used to populate the Ratings Status panel.
   *
   * @param {string} actorEmail
   * @param {string} quarterPeriodId  e.g. '2026-Q1'
   * @returns {string} JSON array of { rater_code, rater_name, rater_email, pending: [{code,name}] }
   */
  function getRatingsGaps(actorEmail, quarterPeriodId) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.RATE_STAFF);

    var allStaff;
    try {
      allStaff = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      return JSON.stringify([]);
    }

    var today = new Date().toISOString().substring(0, 10);
    var staffMap = {};
    for (var i = 0; i < allStaff.length; i++) {
      var s = allStaff[i];
      var isActiveGap = s.active === true || String(s.active).toUpperCase().trim() === 'TRUE';
      if (!isActiveGap) continue;
      var et = s.effective_to;
      if (et instanceof Date) {
        var ey = et.getFullYear(), em = String(et.getMonth()+1), ed = String(et.getDate());
        if (em.length < 2) em = '0'+em; if (ed.length < 2) ed = '0'+ed;
        et = ey+'-'+em+'-'+ed;
      } else { et = String(et||'').trim().substring(0,10); }
      if (et && et < today) continue;
      var code = String(s.person_code || '').trim();
      if (!code || staffMap[code]) continue; // deduplicate
      staffMap[code] = {
        code:           code,
        name:           String(s.name  || code),
        role:           String(s.role  || '').toUpperCase().trim(),
        email:          String(s.email || '').trim(),
        supervisorCode: String(s.supervisor_code || '').trim(),
        pmCode:         String(s.pm_code         || '').trim()
      };
    }

    // Build expected submissions: rater_code → [{ code, name }]
    var expected = {}; // rater_code → [{code, name}]
    for (var code in staffMap) {
      var m = staffMap[code];
      // TL rates their direct reports
      if (m.supervisorCode && staffMap[m.supervisorCode] && staffMap[m.supervisorCode].role === 'TEAM_LEAD') {
        var tl = m.supervisorCode;
        if (!expected[tl]) expected[tl] = [];
        expected[tl].push({ code: code, name: m.name });
      }
      // PM rates their designers
      if (m.pmCode && staffMap[m.pmCode] && staffMap[m.pmCode].role === 'PM' && m.role === 'DESIGNER') {
        var pm = m.pmCode;
        if (!expected[pm]) expected[pm] = [];
        expected[pm].push({ code: code, name: m.name });
      }
      // QC also rated by PM
      if (m.pmCode && staffMap[m.pmCode] && staffMap[m.pmCode].role === 'PM' && m.role === 'QC') {
        var pmq = m.pmCode;
        if (!expected[pmq]) expected[pmq] = [];
        if (!expected[pmq].some(function(x) { return x.code === code; }))
          expected[pmq].push({ code: code, name: m.name });
      }
    }

    // Load submitted ratings for this quarter
    var submitted = {}; // rater_code → { ratee_code: true }
    try {
      var ratingRows = DAL.readAll(Config.TABLES.FACT_PERFORMANCE_RATINGS, { callerModule: 'PortalData' });
      ratingRows.forEach(function(r) {
        if (String(r.period_id || '').trim() !== quarterPeriodId) return;
        var rc = String(r.rater_code || '').trim();
        var re = String(r.ratee_code || '').trim();
        if (!rc || !re) return;
        if (!submitted[rc]) submitted[rc] = {};
        submitted[rc][re] = true;
      });
    } catch (e) { /* proceed with empty submitted */ }

    // Find gaps
    var gaps = [];
    for (var raterCode in expected) {
      var rater   = staffMap[raterCode];
      if (!rater) continue;
      var pending = expected[raterCode].filter(function(ratee) {
        return !submitted[raterCode] || !submitted[raterCode][ratee.code];
      });
      if (pending.length === 0) continue;
      gaps.push({
        rater_code:  raterCode,
        rater_name:  rater.name,
        rater_role:  rater.role,
        rater_email: rater.email,
        pending:     pending
      });
    }
    gaps.sort(function(a, b) { return a.rater_name.localeCompare(b.rater_name); });
    return JSON.stringify(gaps);
  }

  /**
   * Sends a targeted reminder email to a single rater listing their pending ratees.
   * CEO only.
   *
   * @param {string} actorEmail
   * @param {string} quarterPeriodId  e.g. '2026-Q1'
   * @param {string} raterCode        person_code of the rater to remind
   * @param {string} [testEmail]      If set, routes email here instead of rater's real address
   * @returns {string} JSON { ok, sent_to }
   */
  function sendRatingReminder(actorEmail, quarterPeriodId, raterCode, testEmail) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.RATE_STAFF);

    var gapsJson = getRatingsGaps(actorEmail, quarterPeriodId);
    var gaps     = JSON.parse(gapsJson);
    var gap      = null;
    for (var i = 0; i < gaps.length; i++) {
      if (gaps[i].rater_code === raterCode) { gap = gaps[i]; break; }
    }
    if (!gap) return JSON.stringify({ ok: true, sent_to: null, message: 'No pending ratees for ' + raterCode });

    var portalBaseUrl = PropertiesService.getScriptProperties().getProperty('PORTAL_BASE_URL') || '';
    var raterUrl = portalBaseUrl + '?page=rate-staff&period=' + encodeURIComponent(quarterPeriodId)
                 + '&rater=' + encodeURIComponent(raterCode);
    var pendingNames = gap.pending.map(function(r) { return r.name; }).join(', ');
    var recipient    = testEmail || gap.rater_email;

    MailApp.sendEmail({
      to:       recipient,
      subject:  'Reminder: Please submit ' + quarterPeriodId + ' performance ratings — BLC Nexus',
      htmlBody: [
        '<p>Hi ' + gap.rater_name + ',</p>',
        '<p>This is a reminder to submit your quarterly performance ratings for <strong>' + quarterPeriodId + '</strong>.</p>',
        '<p>Still pending: <strong>' + pendingNames + '</strong></p>',
        '<p><a href="' + raterUrl + '" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#fff;text-decoration:none;border-radius:4px;">Submit Ratings Now</a></p>',
        '<p>If the button doesn\'t work: ' + raterUrl + '</p>',
        '<p>Thanks,<br>BLC Nexus</p>'
      ].join('\n')
    });

    Logger.info('RATING_REMINDER_SENT', { module: 'PortalData',
      rater: raterCode, period: quarterPeriodId, sent_to: recipient });
    return JSON.stringify({ ok: true, sent_to: recipient });
  }

  // ============================================================
  // SECTION 8: getCEODashboard
  //
  // CEO-only operational dashboard: job summary, load balance,
  // quality/error rates per designer, QC backlog.
  // ============================================================

  /**
   * @param {string} email
   * @returns {string}  JSON: { period_id, job_summary, load_balance, quality_rates, qc_backlog }
   */
  function getCEODashboard(email) {
    var actor = RBAC.resolveActor(email);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
    RBAC.enforceFinancialAccess(actor);

    var periodId = Identifiers.generateCurrentPeriodId();
    var today    = new Date();

    // ── 1. Staff name map (ACTIVE only) ──────────────────────
    var staffNameMap = {};
    try {
      var staffRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
      for (var s = 0; s < staffRows.length; s++) {
        var srow     = staffRows[s];
        var isActive = srow.active === true || String(srow.active || '').toUpperCase() === 'TRUE';
        if (!isActive) continue;
        var scode = String(srow.person_code || '').trim();
        if (scode) staffNameMap[scode] = String(srow.name || scode);
      }
    } catch (e) { /* table may not exist yet */ }

    // ── 2. All active jobs ─────────────────────────────────────
    var allJobs = [];
    try {
      allJobs = DAL.readAll(Config.TABLES.VW_JOB_CURRENT_STATE, { callerModule: 'PortalData' });
    } catch (e) { /* empty view */ }

    var ACTIVE_ST = {
      INTAKE_RECEIVED: true, ALLOCATED: true, IN_PROGRESS: true,
      QC_REVIEW: true, MINOR_FIX: true, ON_HOLD: true, CLIENT_RETURN: true
    };

    // ── 3. Job Summary ────────────────────────────────────────
    var byState    = {};
    var totalActive = 0;
    for (var i = 0; i < allJobs.length; i++) {
      var st = String(allJobs[i].current_state || '').trim();
      if (!ACTIVE_ST[st]) continue;
      byState[st] = (byState[st] || 0) + 1;
      totalActive++;
    }

    // ── 4. Active jobs per designer ────────────────────────────
    // No hardcoded per-code exclusion (removed 2026-07-09, R10
    // follow-up) — designerCodes below already gates every entry
    // through staffNameMap (active=true roster). Deactivate a
    // person_code in the roster to hide them, not by adding a name
    // to a list in this file.
    var activeJobsMap = {};
    for (var j = 0; j < allJobs.length; j++) {
      var jrow  = allJobs[j];
      var jst   = String(jrow.current_state || '').trim();
      if (!ACTIVE_ST[jst]) continue;
      var jcode = String(jrow.allocated_to || '').trim();
      if (!jcode) continue;
      activeJobsMap[jcode] = (activeJobsMap[jcode] || 0) + 1;
    }

    // ── 5. Hours this period ───────────────────────────────────
    var hoursMap = {};
    try {
      var workLogs = DAL.readAll(Config.TABLES.FACT_WORK_LOGS, {
        callerModule: 'PortalData',
        periodId:     periodId
      });
      for (var w = 0; w < workLogs.length; w++) {
        var wrow  = workLogs[w];
        var wcode = String(wrow.actor_code || '').trim();
        var whrs  = parseFloat(wrow.hours) || 0;
        if (!wcode || whrs <= 0) continue;
        if (!staffNameMap[wcode]) continue; // skip codes not in active roster
        hoursMap[wcode] = (hoursMap[wcode] || 0) + whrs;
      }
    } catch (e) { /* no work logs yet */ }

    // ── 6. Load balance ───────────────────────────────────────
    // Single rule: a person_code appears only if active=true in
    // DIM_STAFF_ROSTER (staffNameMap, Section 1 above). No separate
    // absolute-exclusion list.
    var designerCodes = {};
    Object.keys(activeJobsMap).forEach(function(c) { if (staffNameMap[c]) designerCodes[c] = true; });
    Object.keys(hoursMap).forEach(function(c)      { if (staffNameMap[c]) designerCodes[c] = true; });

    var loadBalance = [];
    Object.keys(designerCodes).forEach(function(code) {
      var jobs   = activeJobsMap[code] || 0;
      var hrs    = Math.round((hoursMap[code] || 0) * 10) / 10;
      var status = jobs === 0 ? 'idle' : jobs >= 9 ? 'busy' : 'ok';
      loadBalance.push({
        person_code:  code,
        name:         staffNameMap[code] || code,
        active_jobs:  jobs,
        hours_period: hrs,
        status:       status
      });
    });
    loadBalance.sort(function(a, b) { return b.active_jobs - a.active_jobs; });

    // ── 7. Quality rates ──────────────────────────────────────
    // Same single rule as Load Balance — only active=true roster
    // codes appear. Added 2026-07-09: this panel previously had no
    // roster gate at all (the widest contamination-exposure gap of
    // the three CEO panels — any allocated_to code with rework
    // counts appeared here regardless of roster status).
    var qMap = {};
    for (var q = 0; q < allJobs.length; q++) {
      var qrow  = allJobs[q];
      var qcode = String(qrow.allocated_to || '').trim();
      if (!qcode || !staffNameMap[qcode]) continue;
      if (!qMap[qcode]) qMap[qcode] = { total_jobs: 0, minor_reworks: 0, major_reworks: 0 };
      qMap[qcode].total_jobs++;
      qMap[qcode].minor_reworks += parseInt(qrow.minor_rework_count, 10) || 0;
      qMap[qcode].major_reworks += parseInt(qrow.major_rework_count, 10) || 0;
    }

    var qualityRates = [];
    Object.keys(qMap).forEach(function(code) {
      var entry      = qMap[code];
      var totalErrors = entry.minor_reworks + entry.major_reworks;
      var passRate   = entry.total_jobs > 0
                       ? Math.round((1 - totalErrors / entry.total_jobs) * 100)
                       : 100;
      qualityRates.push({
        person_code:   code,
        name:          staffNameMap[code] || code,
        total_jobs:    entry.total_jobs,
        minor_reworks: entry.minor_reworks,
        major_reworks: entry.major_reworks,
        pass_rate:     passRate
      });
    });
    qualityRates.sort(function(a, b) { return a.pass_rate - b.pass_rate; });

    // ── 8. QC Backlog ─────────────────────────────────────────
    var qcBacklog = [];
    for (var k = 0; k < allJobs.length; k++) {
      var krow = allJobs[k];
      if (String(krow.current_state || '').trim() !== Config.STATES.QC_REVIEW) continue;
      var updatedAt   = String(krow.updated_at || '').trim();
      var daysWaiting = 0;
      if (updatedAt) {
        var reviewDate = new Date(updatedAt);
        if (!isNaN(reviewDate.getTime())) {
          daysWaiting = Math.floor((today - reviewDate) / (1000 * 60 * 60 * 24));
        }
      }
      var reviewerCode = String(krow.qc_reviewer_code || '').trim();
      qcBacklog.push({
        job_number:    String(krow.job_number   || ''),
        client_code:   String(krow.client_code  || ''),
        designer_name: staffNameMap[String(krow.allocated_to   || '').trim()] || String(krow.allocated_to || '—'),
        reviewer_name: reviewerCode ? (staffNameMap[reviewerCode] || reviewerCode) : '—',
        days_waiting:  daysWaiting
      });
    }
    qcBacklog.sort(function(a, b) { return b.days_waiting - a.days_waiting; });

    return JSON.stringify({
      period_id:     periodId,
      job_summary:   { total_active: totalActive, by_state: byState },
      load_balance:  loadBalance,
      quality_rates: qualityRates,
      qc_backlog:    qcBacklog
    });
  }

  // ============================================================
  // PUBLIC API
  // ============================================================
  return {
    getViewData:              getViewData,
    writeQueueItem:           writeQueueItem,
    getLeaderDashboard:       getLeaderDashboard,
    getCEODashboard:          getCEODashboard,
    getMyRatees:              getMyRatees,
    submitRating:             submitRating,
    sendRatingRequests:       sendRatingRequests,
    getViewDataAs:            getViewDataAs,
    getMyRateesAs:            getMyRateesAs,
    getActiveDesigners:       getActiveDesigners,
    getClientList:            getClientList,
    getDesignersForClient:    getDesignersForClient,
    editJob:                  editJob,
    getRatingsGaps:           getRatingsGaps,
    sendRatingReminder:       sendRatingReminder,
    getMyHours:               getMyHours
  };

  // ============================================================
  // SECTION 9: getViewDataAs — CEO preview mode
  // ============================================================

  /**
   * Returns portal view data as if the target person were logged in.
   * CEO only — used to preview what any staff member sees in the portal.
   *
   * @param {string} ceoEmail          The CEO's actual email
   * @param {string} targetPersonCode  person_code of the staff member to preview as
   * @returns {string}  JSON view data with previewMode: true
   */
  function getViewDataAs(ceoEmail, targetPersonCode) {
    var ceoActor = RBAC.resolveActor(ceoEmail);
    RBAC.enforcePermission(ceoActor, RBAC.ACTIONS.PAYROLL_RUN);

    // Find target in DIM_STAFF_ROSTER
    var staffRows;
    try {
      staffRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      throw new Error('getViewDataAs: could not read staff roster.');
    }

    var targetRow = null;
    for (var i = 0; i < staffRows.length; i++) {
      if (String(staffRows[i].person_code || '').trim() === targetPersonCode) {
        targetRow = staffRows[i];
        break;
      }
    }
    if (!targetRow) throw new Error('Person not found: ' + targetPersonCode);

    var targetEmail = String(targetRow.email || '').trim();
    if (!targetEmail) throw new Error('No email for person: ' + targetPersonCode);

    var targetActor = RBAC.resolveActor(targetEmail);
    var jobs        = loadJobs_(targetActor);
    var stats       = buildStats_(jobs);
    var perms       = buildPerms_(targetActor);

    // Bundle target user's My Hours so Preview As renders it without an extra server call
    var myHours = null;
    if (RBAC.hasPermission(targetActor, RBAC.ACTIONS.WORK_LOG_SUBMIT)) {
      try { myHours = JSON.parse(getMyHours(targetEmail)); } catch(e) { /* fail silently */ }
    }

    return JSON.stringify({
      actor:             { email: targetActor.email, personCode: targetActor.personCode,
                           role: targetActor.role, displayName: targetActor.displayName,
                           scope: targetActor.scope },
      jobs:              jobs,
      stats:             stats,
      perms:             perms,
      staffNameMap:      scopedStaffNameMap_(targetActor, jobs),
      my_hours:          myHours,
      previewMode:       true,
      previewPersonCode: targetPersonCode
    });
  }

  // ============================================================
  // SECTION 10: getMyRateesAs — CEO preview rating portal
  // ============================================================

  /**
   * Returns the ratees list for any staff member.
   * CEO only — used to preview the rating portal as a specific TL/PM.
   *
   * @param {string} ceoEmail          The CEO's actual email
   * @param {string} targetPersonCode  person_code of the TL/PM to preview as
   * @param {string} quarterPeriodId   e.g. '2026-Q1'
   * @returns {string}  JSON array of ratees
   */
  function getMyRateesAs(ceoEmail, targetPersonCode, quarterPeriodId) {
    var ceoActor = RBAC.resolveActor(ceoEmail);
    RBAC.enforcePermission(ceoActor, RBAC.ACTIONS.PAYROLL_RUN);

    var staffRows;
    try {
      staffRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      throw new Error('getMyRateesAs: could not read staff roster.');
    }

    var targetEmail = null;
    for (var i = 0; i < staffRows.length; i++) {
      if (String(staffRows[i].person_code || '').trim() === targetPersonCode) {
        targetEmail = String(staffRows[i].email || '').trim();
        break;
      }
    }
    if (!targetEmail) throw new Error('Person not found: ' + targetPersonCode);

    return getMyRatees(targetEmail, quarterPeriodId);
  }

  // ============================================================
  // SECTION 10: getActiveDesigners
  // ============================================================

  /**
   * Returns active staff eligible to be assigned jobs (DESIGNER or TEAM_LEAD).
   * Requires JOB_ALLOCATE permission (CEO, PM, TEAM_LEAD).
   *
   * @param {string} email
   * @returns {Object[]}  Array of { personCode, name, role }
   */
  function getActiveDesigners(email) {
    var actor = RBAC.resolveActor(email);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.JOB_ALLOCATE);

    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }

    var result = [];
    for (var i = 0; i < rows.length; i++) {
      var row  = rows[i];
      var role = String(row.role || '').trim().toUpperCase();
      if (String(row.active || '').toUpperCase() !== 'TRUE') continue;
      if (role !== 'DESIGNER' && role !== 'TEAM_LEAD' && role !== 'QC' && role !== 'QC_REVIEWER') continue;
      result.push({
        personCode: String(row.person_code || '').trim(),
        name:       String(row.name || '').trim(),
        role:       role
      });
    }
    return result;
  }

  // ============================================================
  // SECTION 11: getClientList
  // ============================================================

  /**
   * Returns active client names and codes for job creation dropdowns.
   * Uses JOB_CREATE permission so PM and TL can also populate the dropdown.
   *
   * @param {string} email
   * @returns {Object[]}  Array of { client_code, client_name }
   */
  function getClientList(email) {
    var actor = RBAC.resolveActor(email);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.JOB_CREATE);

    var rows;
    try {
      rows = DAL.readAll(Config.TABLES.DIM_CLIENT_MASTER, { callerModule: 'PortalData' });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }

    var result = [];
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i].active || '').toUpperCase() !== 'TRUE') continue;
      result.push({
        client_code: String(rows[i].client_code || '').toUpperCase().trim(),
        client_name: String(rows[i].client_name || '').trim()
      });
    }
    return result;
  }

  // ============================================================
  // SECTION 12: getDesignersForClient
  // ============================================================

  /**
   * Returns designers assigned to a specific client via REF_ACCOUNT_DESIGNER_MAP.
   * Falls back to all active DESIGNERs if no mapping exists for the client.
   * Requires JOB_ALLOCATE permission (CEO, PM, TEAM_LEAD).
   *
   * @param {string} email
   * @param {string} clientCode
   * @returns {Object[]}  Array of { personCode, name, role }
   */
  // ============================================================
  // SECTION 9: editJob
  //
  // Delegates to JobUpdateHandler.handle() — all logic lives there.
  // ============================================================

  /**
   * Updates target_date, notes, and/or client_job_ref on an existing job.
   *
   * @param {string} email
   * @param {string} jobNumber   e.g. 'BLC-00042'
   * @param {Object} changes     { target_date?, notes?, client_job_ref? }
   * @returns {{ ok: boolean, job_number: string }}
   */
  function editJob(email, jobNumber, changes) {
    return JobUpdateHandler.handle(email, jobNumber, changes);
  }

  function getDesignersForClient(email, clientCode) {
    var actor = RBAC.resolveActor(email);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.JOB_ALLOCATE);

    var mapRows;
    try {
      mapRows = DAL.readAll(Config.TABLES.REF_ACCOUNT_DESIGNER_MAP, { callerModule: 'PortalData' });
    } catch (e) {
      mapRows = [];
    }

    var assignedCodes = {};
    for (var m = 0; m < mapRows.length; m++) {
      if (String(mapRows[m].client_code || '').trim().toUpperCase() === clientCode.toUpperCase()) {
        assignedCodes[String(mapRows[m].designer_code || '').trim().toUpperCase()] = true;
      }
    }

    var rosterRows;
    try {
      rosterRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'PortalData' });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }

    var hasMappings = Object.keys(assignedCodes).length > 0;
    var result = [];
    for (var i = 0; i < rosterRows.length; i++) {
      var row  = rosterRows[i];
      var role = String(row.role || '').trim().toUpperCase();
      if (String(row.active || '').toUpperCase() !== 'TRUE') continue;
      if (role !== 'DESIGNER' && role !== 'TEAM_LEAD' && role !== 'QC' && role !== 'QC_REVIEWER' && role !== 'PM') continue;
      var code = String(row.person_code || '').trim().toUpperCase();
      // PMs always appear for every account (overflow coverage) — mapping filter only applies to DESIGNER/TL/QC
      if (role !== 'PM' && hasMappings && !assignedCodes[code]) continue;
      result.push({
        personCode: String(row.person_code || '').trim(),
        name:       String(row.name || '').trim(),
        role:       role
      });
    }
    return result;
  }

  // ============================================================
  // SECTION 13: getMyHours
  // ============================================================

  /**
   * Returns work log entries for the current period, scoped by role —
   * mirrors the SELF / TEAM / ALL scoping already used in loadJobs_:
   *   DESIGNER, QC          — SELF: only the caller's own entries (unchanged
   *                           behavior — byte-identical to before this scope
   *                           expansion for these roles)
   *   TEAM_LEAD             — TEAM: caller's own + team members' entries
   *                           (buildTeamCodes_, same helper loadJobs_ uses)
   *   PM, CEO, ADMIN, SYSTEM — ALL: every entry in the period
   *
   * total_hours always reflects the CALLER's OWN hours only — "My Hours"
   * — even when entries[] now contains other people's rows for TEAM/ALL
   * scope. Each entry carries actor_code/actor_name and a period_locked
   * flag (Check 1: payroll already calculated for that actor+period:
   * Check 2: the job is INVOICED/VOIDED/CANCELLED) so the portal can grey
   * out correction buttons without a separate round-trip per row.
   *
   * @param {string} email
   * @returns {string}  JSON: { period_id, total_hours, scope, entries[] }
   *   entry: { event_id, job_number, hours, work_date, notes, event_type,
   *            actor_code, actor_name, period_locked, corrected_status }
   *   corrected_status (correctable-original rows only — see
   *   Constants.CORRECTABLE_WORK_LOG_EVENT_TYPES): 'AMENDED' | 'VOIDED'
   *   if a correction already exists against this row, else absent.
   *
   * VISIBLE_EVENT_TYPES_ — allow-list, not a blacklist. FACT_WORK_LOGS
   * carries internal maintenance/correction-tooling event types that were
   * never meant for user eyes (e.g. WORK_LOG_PERIOD_FIXED — the period_id
   * fixer's 0-hour rows; WORK_LOG_DUPLICATE_VOIDED — a one-off dedup
   * fixer's literal event_type string, never added to Constants.EVENT_TYPES).
   * An allow-list is used instead of enumerating every such type so any
   * future one-off fixer's event_type is hidden by default, not shown by
   * default.
   *
   * WORK_LOG_MIGRATION is included alongside WORK_LOG_MIGRATED — same
   * semantic type (V2->V3 migration import), just an inconsistent literal
   * string used by the SBS ReconFiller scripts (Feb/Mar/Apr 2026). Both
   * represent real historical hours, not internal maintenance noise.
   */
  function getMyHours(email) {
    var actor = RBAC.resolveActor(email);
    // Either the self-service action, or the WORK_LOG_CORRECTION_ADMIN
    // carve-out added 2026-09-04 — HR_ACCOUNTING has no WORK_LOG_SUBMIT
    // grant of its own but needs to browse entries to find the row to
    // correct via canAmendWork/canVoidWork below. Also closes a
    // pre-existing gap: ADMIN's WORK_LOG_SUBMIT was already false despite
    // ADMIN having full WORK_LOG_AMEND/VOID authority, so ADMIN could not
    // open "My Hours" either until this OR-check was added.
    if (!RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_SUBMIT) &&
        !RBAC.hasPermission(actor, RBAC.ACTIONS.WORK_LOG_CORRECTION_ADMIN)) {
      RBAC.enforcePermission(actor, RBAC.ACTIONS.WORK_LOG_SUBMIT);
    }

    // Built at call time, not module-load time — GAS load order does not
    // guarantee Constants.gs has executed before this file's top-level
    // code runs, so referencing Constants.EVENT_TYPES.* in a top-level
    // var (as this was until the 2026-07-09 hotfix) can evaluate against
    // an undefined Constants.EVENT_TYPES and crash every call.
    var MY_HOURS_VISIBLE_EVENT_TYPES_ = {};
    MY_HOURS_VISIBLE_EVENT_TYPES_[Constants.EVENT_TYPES.WORK_LOG_SUBMITTED] = true;
    MY_HOURS_VISIBLE_EVENT_TYPES_[Constants.EVENT_TYPES.WORK_LOG_MIGRATED]  = true;
    MY_HOURS_VISIBLE_EVENT_TYPES_[Constants.EVENT_TYPES.WORK_LOG_MIGRATION] = true;
    MY_HOURS_VISIBLE_EVENT_TYPES_[Constants.EVENT_TYPES.WORK_LOG_AMENDED]   = true;
    MY_HOURS_VISIBLE_EVENT_TYPES_[Constants.EVENT_TYPES.WORK_LOG_VOIDED]    = true;

    var periodId   = Identifiers.generateCurrentPeriodId();
    var personCode = String(actor.personCode || '').trim().toUpperCase();
    var scope      = RBAC.getScopeForRole(actor.role);
    var staffNames = buildStaffNameMap_();

    // ── Visibility set — null means "no filter" (ALL scope) ──────────
    // TEAM (TEAM_LEAD) is decided per entry by TeamLeadScope — own +
    // direct reports + account-supervised entries, the same set as Team
    // Hours and the same set WorkLogCorrectionHandler lets them correct
    // (2026-10-20; was shared-account membership via buildTeamCodes_).
    var visibleCodes = null;
    var tlScope      = null;
    if (scope === RBAC.SCOPES.SELF) {
      visibleCodes = {};
      visibleCodes[personCode] = true;
    } else if (scope === RBAC.SCOPES.TEAM) {
      tlScope = TeamLeadScope.forPeriod(personCode, periodId);
    }
    // scope === ALL (PM/CEO/ADMIN/SYSTEM) → no filter

    var entries    = [];
    var totalHours = 0;

    try {
      var rows = DAL.readAll(Config.TABLES.FACT_WORK_LOGS, {
        callerModule: 'PortalData',
        periodId:     periodId
      });
      for (var i = 0; i < rows.length; i++) {
        var row      = rows[i];
        var rowActor = String(row.actor_code || '').trim().toUpperCase();
        if (visibleCodes && !visibleCodes[rowActor]) continue;
        if (tlScope && !tlScope.inScope(rowActor, row.job_number)) continue;
        if (!MY_HOURS_VISIBLE_EVENT_TYPES_[String(row.event_type || '')]) continue;

        var hrs = parseFloat(row.hours) || 0;
        entries.push({
          event_id:     String(row.event_id    || ''),
          job_number:   String(row.job_number  || ''),
          hours:        hrs,
          work_date:    normWorkDate_(row.work_date),
          notes:        String(row.notes       || ''),
          event_type:   String(row.event_type  || ''),
          actor_code:   rowActor,
          actor_name:   staffNames[rowActor] || rowActor
        });
        if (rowActor === personCode) totalHours += hrs;
      }
    } catch (e) {
      if (e.code !== 'SHEET_NOT_FOUND') throw e;
    }

    // ── Period-locked flag — batched per unique job_number / actor_code,
    // not per row, to keep cost bounded for TEAM/ALL scope views ────────
    var uniqueJobs = {}, uniqueActors = {};
    for (var e = 0; e < entries.length; e++) {
      uniqueJobs[entries[e].job_number] = true;
      uniqueActors[entries[e].actor_code] = true;
    }

    var closedJobs = {}; // job_number -> true if INVOICED/VOIDED/CANCELLED
    var JOB_CLOSED_STATES_ = { INVOICED: true, VOIDED: true, CANCELLED: true };
    try {
      var vwRows = DAL.readAll(Config.TABLES.VW_JOB_CURRENT_STATE, { callerModule: 'PortalData' });
      for (var v = 0; v < vwRows.length; v++) {
        var jn = String(vwRows[v].job_number || '');
        if (uniqueJobs[jn] && JOB_CLOSED_STATES_[vwRows[v].current_state]) closedJobs[jn] = true;
      }
    } catch (e) { /* fail open — treated as not-closed */ }

    var payrollClosedActors = {}; // actor_code -> true if payroll already calculated this period
    try {
      var payrollRows = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, { callerModule: 'PortalData', periodId: periodId });
      for (var p = 0; p < payrollRows.length; p++) {
        if (String(payrollRows[p].event_type || '') !== 'PAYROLL_CALCULATED') continue;
        var pc = String(payrollRows[p].person_code || '').trim().toUpperCase();
        if (uniqueActors[pc]) payrollClosedActors[pc] = true;
      }
    } catch (e) { /* SHEET_NOT_FOUND — no payroll run yet this period, fail open */ }

    for (var f = 0; f < entries.length; f++) {
      entries[f].period_locked = !!(closedJobs[entries[f].job_number] || payrollClosedActors[entries[f].actor_code]);
    }

    // ── corrected_status — links a WORK_LOG_AMENDED/VOIDED row back to
    // the original WORK_LOG_SUBMITTED event_id it corrects, so the UI can
    // disable Edit/Void/Reassign on an already-corrected row (prevents
    // delta-stacking: findOriginalEntry_ matches the immutable original
    // row every time, so a second correction would silently double-apply
    // instead of being rejected). FACT_WORK_LOGS has no real amendment_of
    // column (dropped by DAL — not in the header), so the reference is
    // parsed from the notes text WorkLogCorrectionHandler writes:
    // "Amendment of event_id X. ..." / "Void of event_id X. ..." —
    // VOIDED takes priority over AMENDED if (unexpectedly) both exist. ──
    var CORRECTION_NOTE_RE = /^(Amendment|Void) of event_id (\S+)\./;
    var correctedOriginals = {}; // original event_id -> 'AMENDED' | 'VOIDED'
    for (var g = 0; g < entries.length; g++) {
      var et = entries[g].event_type;
      if (et !== Constants.EVENT_TYPES.WORK_LOG_AMENDED && et !== Constants.EVENT_TYPES.WORK_LOG_VOIDED) continue;
      var m = String(entries[g].notes || '').match(CORRECTION_NOTE_RE);
      if (!m) continue;
      var origId = m[2];
      var status = et === Constants.EVENT_TYPES.WORK_LOG_VOIDED ? 'VOIDED' : 'AMENDED';
      if (correctedOriginals[origId] !== 'VOIDED') correctedOriginals[origId] = status;
    }
    for (var h = 0; h < entries.length; h++) {
      // Correctable originals only (SUBMITTED + migrated variants) — must
      // match WorkLogCorrectionHandler's findOriginalEntry_ exactly, or a
      // migrated row that's already been corrected would keep showing
      // active buttons in the portal.
      if (Constants.CORRECTABLE_WORK_LOG_EVENT_TYPES[entries[h].event_type] && correctedOriginals[entries[h].event_id]) {
        entries[h].corrected_status = correctedOriginals[entries[h].event_id];
      }
    }

    // Sort by work_date descending — most recent first
    // Use Date parsing so migrated entries with inconsistent formats still sort correctly
    entries.sort(function(a, b) {
      var da = new Date(a.work_date);
      var db = new Date(b.work_date);
      if (!isNaN(da) && !isNaN(db)) return db - da;
      return a.work_date < b.work_date ? 1 : -1;
    });

    return JSON.stringify({
      period_id:   periodId,
      total_hours: Math.round(totalHours * 100) / 100,
      scope:       scope,
      entries:     entries
    });
  }

  // Normalises any work_date value (Date object or string) to 'YYYY-MM-DD'.
  // Google Sheets auto-converts date strings to Date serials on write; DAL
  // returns them as JS Date objects. Downstream code (portal widget, sorting)
  // needs a consistent YYYY-MM-DD string.
  function normWorkDate_(raw) {
    if (!raw) return '';
    if (raw instanceof Date) {
      if (isNaN(raw.getTime())) return '';
      var y = raw.getFullYear(), mo = raw.getMonth() + 1, d = raw.getDate();
      return y + '-' + (mo < 10 ? '0' : '') + mo + '-' + (d < 10 ? '0' : '') + d;
    }
    var s   = String(raw).trim();
    var iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return iso[1] + '-' + iso[2] + '-' + iso[3];
    var p = new Date(s);
    if (!isNaN(p.getTime())) {
      var py = p.getFullYear(), pm = p.getMonth() + 1, pd = p.getDate();
      return py + '-' + (pm < 10 ? '0' : '') + pm + '-' + (pd < 10 ? '0' : '') + pd;
    }
    return s;
  }

}());

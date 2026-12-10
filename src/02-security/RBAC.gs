// ============================================================
// RBAC.gs — BLC Nexus T2 Security
// src/02-security/RBAC.gs
//
// LOAD ORDER: First file in T2. Loads after all T0 and T1 files.
// DEPENDENCIES: Config (T0), Constants (T0), DAL (T1) — buildTeamCodes() reads
//   REF_ACCOUNT_DESIGNER_MAP and DIM_STAFF_ROSTER
//
// ╔══════════════════════════════════════════════════════════╗
// ║  RBAC.enforcePermission() MUST BE THE FIRST CALL IN     ║
// ║  EVERY HANDLER. No exceptions. See Rule S1.             ║
// ╚══════════════════════════════════════════════════════════╝
//
// Responsibilities:
//   1. Define all roles and their display names
//   2. Define all actions in the system
//   3. Maintain the permission matrix (role × action)
//   4. Resolve an email address to an actor object
//   5. Enforce permissions — throwing RBACError on violations
//   6. Gate financial operations with a second CEO-only check
//   7. Provide a data-scope level for each role (used by ScopeFilter)
//
// ACTOR OBJECT (produced by RBAC.resolveActor):
//   {
//     email:       {string}  submitter email address
//     personCode:  {string}  short code from DIM_STAFF_ROSTER (e.g. 'SGO')
//     role:        {string}  one of RBAC.ROLES values
//     displayName: {string}  full name for logging
//     scope:       {string}  one of RBAC.SCOPES values — used by ScopeFilter
//   }
//
// PHASE 1 (current): resolveActor() uses a mock email→role map.
// PHASE 2 (when DAL is live): replace resolveActor_() body with
//   DAL.readWhere(Config.TABLES.DIM_STAFF_ROSTER, { email: email })
//   The public API surface does not change between phases.
//
// USAGE IN HANDLERS (copy-paste pattern):
//
//   function handle(queueItem) {
//     var actor = RBAC.resolveActor(queueItem.submitter_email);
//     RBAC.enforcePermission(actor, RBAC.ACTIONS.JOB_CREATE); // ← FIRST
//     // ... rest of handler logic
//   }
//
//   // Financial operations need BOTH guards:
//   RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
//   RBAC.enforceFinancialAccess(actor);
//
// DO NOT:
//   - Write `if (actor.role === 'CEO')` in handlers — use hasPermission()
//   - Skip enforcePermission() for "internal" operations
//   - Add permission bypass flags ("isAdmin", "skipRbac", etc.)
//   - Use this module for sheet access control (that is WriteGuard's job)
// ============================================================

var RBAC = (function () {

  // ============================================================
  // SECTION 1: ROLES
  //
  // Canonical role identifiers. These mirror Constants.ROLES and
  // must stay in sync. They are redefined here so RBAC.gs is
  // self-contained and readable without cross-referencing another file.
  //
  // Role hierarchy (high → low privilege):
  //   CEO > PM > TEAM_LEAD > DESIGNER
  //                        > QC
  //   ADMIN  — system administration (no financial access)
  //   SYSTEM — internal automation (bypasses human permission checks)
  //   CLIENT — external read-only (scoped to own accounts)
  //
  // Note: PROJECT_MANAGER and ADMIN are user-facing aliases for PM
  // and CEO. They are exposed in this module but the canonical
  // stored value in DIM_STAFF_ROSTER.role is PM / CEO.
  // ============================================================

  var ROLES = {
    DESIGNER:         'DESIGNER',    // Production designer — logs own work
    TEAM_LEAD:        'TEAM_LEAD',   // Senior designer — creates jobs, leads team
    QC:               'QC',          // Quality control reviewer
    PM:               'PM',          // Project Manager — billing, queue, client ops
    CEO:              'CEO',         // Full access including payroll and admin config
    ADMIN:            'ADMIN',       // System admin — config only, no financial access
    SYSTEM:           'SYSTEM',      // Internal automation — bypasses human permission gates
    CLIENT:           'CLIENT',      // External client portal — read-only, scoped
    // HR_ACCOUNTING: payroll automation, PREPARE + REVIEW only (dry-run
    // previews, send paystub emails, generate reports) — never commit
    // authority. See enforceFinancialAccess()'s action-aware gate below.
    HR_ACCOUNTING:    'HR_ACCOUNTING',
    // ── Aliases (user-facing display names → canonical values) ──
    PROJECT_MANAGER:  'PM',          // Alias: same permission set as PM
    SUPER_ADMIN:      'CEO',         // Alias: same permission set as CEO
    QC_REVIEWER:      'QC'           // Alias: stored in DIM_STAFF_ROSTER — same permission set as QC
  };

  // Canonical role set (aliases excluded) — used for validation
  var CANONICAL_ROLES = {
    DESIGNER:      true,
    TEAM_LEAD:     true,
    QC:            true,
    PM:            true,
    CEO:           true,
    ADMIN:         true,
    SYSTEM:        true,
    CLIENT:        true,
    HR_ACCOUNTING: true
  };

  // ── ROLE HIERARCHY ─────────────────────────────────────────
  // Numeric privilege rank per canonical role. Higher = more privilege.
  //
  // Rules:
  //   - ADMIN, PM, and HR_ACCOUNTING share rank 4: different domains,
  //     none is a superset of the others (PM can run billing; ADMIN
  //     cannot; HR_ACCOUNTING can prepare/preview payroll but not
  //     commit or run billing)
  //   - SYSTEM outranks all human roles — internal automation
  //   - CLIENT is rank 0 — lowest, read-only external access
  //
  // Use roleRanksAbove() for comparisons — never compare these
  // numbers directly in handler code.
  var ROLE_HIERARCHY = {
    CLIENT:        0,
    DESIGNER:      1,
    QC:            2,
    TEAM_LEAD:     3,
    ADMIN:         4,  // config domain — not a superset of PM
    PM:            4,  // operational domain — not a superset of ADMIN
    HR_ACCOUNTING: 4,  // payroll prepare/review domain — not a superset of PM or ADMIN
    CEO:           5,
    SYSTEM:    6   // highest — internal automation
  };

  // ============================================================
  // SECTION 2: ACTIONS
  //
  // All operations that require a permission check.
  // Every handler that calls enforcePermission() must pass one
  // of these constants — never a raw string.
  //
  // Grouped by domain. Adding a new action requires:
  //   1. Add the constant here
  //   2. Add a row to the PERMISSION_MATRIX below
  //   3. Update docs/SYSTEM_ARCHITECTURE.md permission table
  //   4. Add a test in tests/rbac.test.js
  // ============================================================

  var ACTIONS = {
    // ── Job lifecycle ────────────────────────────────────────
    JOB_CREATE:         'JOB_CREATE',      // Create a new job record
    JOB_ALLOCATE:       'JOB_ALLOCATE',    // Assign a job to a designer
    JOB_START:          'JOB_START',       // Begin working on an allocated job
    JOB_HOLD:           'JOB_HOLD',        // Place a job on hold
    JOB_RESUME:         'JOB_RESUME',      // Resume a held job
    JOB_VIEW:           'JOB_VIEW',        // Read job data (all non-client roles)
    // ── Work logs ────────────────────────────────────────────
    WORK_LOG_SUBMIT:    'WORK_LOG_SUBMIT', // Submit design or QC hours
    WORK_LOG_AMEND:     'WORK_LOG_AMEND',  // Correct hours on an existing entry
    WORK_LOG_VOID:      'WORK_LOG_VOID',   // Zero out an existing entry
    WORK_LOG_REASSIGN:  'WORK_LOG_REASSIGN', // Void an entry and re-log it against a different job
    WORK_LOG_CORRECTION_ADMIN: 'WORK_LOG_CORRECTION_ADMIN', // Admin-mediated correction of ANY staff member's work-log hours (CEO/ADMIN/HR_ACCOUNTING only — SYSTEM stays excluded, matching WorkLogCorrectionHandler.gs's existing deliberate CTO-spec break from "SYSTEM: true for all") — an additional grant into handleAmend/handleVoid, distinct from the self-service WORK_LOG_AMEND/VOID actions
    // ── QC ───────────────────────────────────────────────────
    QC_SUBMIT:          'QC_SUBMIT',       // Submit a job for QC review
    QC_APPROVE:         'QC_APPROVE',      // Approve a QC review
    QC_REJECT:          'QC_REJECT',       // Reject/return a QC review
    // ── Financial ────────────────────────────────────────────
    BILLING_RUN:        'BILLING_RUN',     // Execute a billing calculation
    PAYROLL_RUN:        'PAYROLL_RUN',     // Execute payroll (CEO + SYSTEM only) — the existing, fused compute+write+email action; unchanged, still gates runPayrollRun()/runBonusRun()/approveAllPayroll() as of Phase B1
    PAYROLL_VIEW:       'PAYROLL_VIEW',    // View payroll figures
    // ── Payroll automation (Phase B1) — prepare/preview vs. commit split ──
    // for HR_ACCOUNTING's access level (PREPARE + REVIEW only, no commit
    // authority). Not yet wired into PayrollEngine.gs's existing functions
    // — those still gate on PAYROLL_RUN above; a future phase migrates them.
    PAYROLL_PREVIEW:     'PAYROLL_PREVIEW',     // Compute/preview payroll without committing to FACT_PAYROLL_LEDGER
    PAYROLL_COMMIT:      'PAYROLL_COMMIT',      // Write PAYROLL_CALCULATED rows — CEO/SYSTEM only
    BONUS_PREVIEW:       'BONUS_PREVIEW',       // Compute/preview supervisor bonus without committing
    BONUS_COMMIT:        'BONUS_COMMIT',        // Write PAYROLL_BONUS_SUPERVISOR rows — CEO/SYSTEM only
    APPROVE_ALL_PAYROLL: 'APPROVE_ALL_PAYROLL', // Final payroll sign-off (PAYROLL_PROCESSED) — CEO/SYSTEM only
    TIMESHEET_GENERATE:  'TIMESHEET_GENERATE',  // Generate client/payroll timesheets
    // Priority 1 (2026-12-09, CTO-approved): confirm/dispute work-log hours
    // per semi-monthly period + client before the client timesheet is sent.
    // Scope is per-action (ACTION_SCOPES below), NOT ROLE_SCOPES: own hours
    // only, except CEO/HR_ACCOUNTING who may act on behalf of anyone.
    TIMESHEET_CONFIRM:   'TIMESHEET_CONFIRM',
    // CTO 2026-12-10: undo a mistaken "Mark as Sent" (appends an UNLOCK_SENT
    // row to FACT_TIMESHEET_CONFIRMATIONS). CEO only — not ADMIN/HR/SYSTEM.
    TIMESHEET_UNLOCK_SENT: 'TIMESHEET_UNLOCK_SENT',
    // Priority 2 (CTO-approved 2026-12-10): supplemental hours (training,
    // admin, meetings, special, misc). SUBMIT: TEAM_LEAD for direct reports
    // (DIM_STAFF_ROSTER supervisor_code = TL), PM/CEO/HR_ACCOUNTING for
    // anyone — scope in ACTION_SCOPES. APPROVE: CEO + HR_ACCOUNTING only.
    // SYSTEM is deliberately NOT granted either.
    SUPPLEMENTAL_HOURS_SUBMIT:  'SUPPLEMENTAL_HOURS_SUBMIT',
    SUPPLEMENTAL_HOURS_APPROVE: 'SUPPLEMENTAL_HOURS_APPROVE',
    // P2: re-open a locked payroll month (appends PAYROLL_PERIOD_UNLOCKED).
    // CEO only — not HR, not SYSTEM.
    PAYROLL_PERIOD_UNLOCK: 'PAYROLL_PERIOD_UNLOCK',
    REPORT_GENERATE:     'REPORT_GENERATE',     // Generate payroll/operational reports
    // ── Queue ────────────────────────────────────────────────
    QUEUE_MODIFY:       'QUEUE_MODIFY',    // Update STG_PROCESSING_QUEUE entries
    // ── Admin ────────────────────────────────────────────────
    ADMIN_CONFIG:       'ADMIN_CONFIG',    // Modify system config and DIM tables
    CLIENT_VIEW:        'CLIENT_VIEW',     // View client account data
    DATA_EXPORT:        'DATA_EXPORT',     // Export data to external formats
    // ── Aliases (match user-supplied requirement names) ───────
    CREATE_JOB:         'JOB_CREATE',      // Alias: same as JOB_CREATE
    LOG_WORK:           'WORK_LOG_SUBMIT', // Alias: same as WORK_LOG_SUBMIT
    QC_REVIEW:          'QC_SUBMIT',       // Alias: same as QC_SUBMIT
    APPROVE_QC:         'QC_APPROVE',      // Alias: same as QC_APPROVE
    MODIFY_QUEUE:       'QUEUE_MODIFY',    // Alias: same as QUEUE_MODIFY
    ADMIN_OVERRIDE:     'ADMIN_CONFIG',     // Alias: same as ADMIN_CONFIG
    // ── Performance ratings ──────────────────────────────────
    RATE_STAFF:         'RATE_STAFF',      // Submit quarterly performance ratings (TL, PM, CEO)
    // ── SOP checklist ────────────────────────────────────────
    SOP_SAVE:           'SOP_SAVE',        // Save SOP checklist item state (designer, TL, PM, CEO)
    SOP_ADMIN:          'SOP_ADMIN',       // Manage SOP templates and items (PM, CEO, ADMIN)
    SOP_UPLOAD:          'SOP_UPLOAD',      // Upload a source SOP document for structuring (CEO only)
    // ── Client feedback ──────────────────────────────────────
    FEEDBACK_VIEW:       'FEEDBACK_VIEW',   // View client feedback response status (CEO/PM/TEAM_LEAD/ADMIN)
  };

  // ============================================================
  // SECTION 3: DATA SCOPES
  //
  // Scope determines which rows a role can see in query results.
  // ScopeFilter.gs (T2) applies these when filtering DAL reads.
  //
  //   SELF      — only the actor's own rows (person_code matches)
  //   TEAM      — actor's rows + direct reports' rows
  //   ACCOUNTS  — rows for client accounts assigned to this actor
  //   ALL       — no row-level restriction
  // ============================================================

  var SCOPES = {
    SELF:     'SELF',
    TEAM:     'TEAM',
    ACCOUNTS: 'ACCOUNTS',
    ALL:      'ALL'
  };

  // Which scope each canonical role gets
  // Per-action scope overrides — used where an action's scope must NOT
  // follow ROLE_SCOPES (e.g. PM is ALL and TEAM_LEAD is TEAM there, but may
  // only confirm their OWN timesheet). Roles absent from an action's map get
  // its `_default`. Read via getActionScope(actor, action).
  var ACTION_SCOPES = {
    TIMESHEET_CONFIRM: { _default: 'SELF', CEO: 'ALL', HR_ACCOUNTING: 'ALL' },
    SUPPLEMENTAL_HOURS_SUBMIT: { _default: 'SELF', TEAM_LEAD: 'TEAM', PM: 'ALL', CEO: 'ALL', HR_ACCOUNTING: 'ALL' }
  };

  var ROLE_SCOPES = {
    DESIGNER:      SCOPES.SELF,
    TEAM_LEAD:     SCOPES.TEAM,
    QC:            SCOPES.SELF,
    PM:            SCOPES.ALL,
    CEO:           SCOPES.ALL,
    ADMIN:         SCOPES.ALL,
    SYSTEM:        SCOPES.ALL,
    CLIENT:        SCOPES.ACCOUNTS,
    // Payroll/bonus/timesheet/report operations are inherently
    // company-wide — no per-team or per-account subset makes sense here.
    HR_ACCOUNTING: SCOPES.ALL
  };

  // ============================================================
  // SECTION 4: PERMISSION MATRIX
  //
  // PERMISSIONS[role][action] = true | false
  //
  // This is the single source of truth for all access decisions.
  // Rules:
  //   - Every canonical role must appear as a key
  //   - Every canonical action (non-alias) must appear in every role
  //   - SYSTEM: true for all — internal automation is never blocked
  //   - CLIENT: read-only CLIENT_VIEW only
  //   - Aliases are resolved before lookup — do not add alias rows
  //
  // Audit notes (why each non-obvious permission is set):
  //   TEAM_LEAD / JOB_CREATE: Team leads intake jobs on behalf of clients
  //   QC / QC_APPROVE: QC reviewers can approve/reject their own reviews
  //   BILLING_RUN: CEO/ADMIN/HR_ACCOUNTING only, as of 2026-08-05 — PM
  //     previously had this ("financial isolation" from payroll) but the
  //     business decision was corrected: billing is financial-team-only,
  //     same tier as payroll visibility, not a PM function.
  //   CEO / PAYROLL_RUN: CEO-only. Also requires enforceFinancialAccess().
  //   ADMIN / ADMIN_CONFIG: System admins configure DIM tables without financial access
  // ============================================================

  var PERMISSION_MATRIX = {

    // ── DESIGNER ──────────────────────────────────────────────
    // Can only log their own work hours. Cannot create jobs,
    // view client data, or modify any queue or financial record.
    DESIGNER: {
      JOB_CREATE:      false,
      JOB_ALLOCATE:    false,
      JOB_START:       true,   // designers start jobs allocated to them
      JOB_HOLD:        false,
      JOB_RESUME:      false,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: true,
      WORK_LOG_AMEND:  true,   // own entries only — scope enforced in handler, open periods only
      WORK_LOG_VOID:   true,   // own entries only — scope enforced in handler, open periods only
      WORK_LOG_REASSIGN: false, // designers cannot reassign hours to another job
      WORK_LOG_CORRECTION_ADMIN: false,
      QC_SUBMIT:       true,   // designers submit their completed work for QC review
      QC_APPROVE:      false,
      QC_REJECT:       false,
      BILLING_RUN:     false,
      PAYROLL_RUN:     false,
      PAYROLL_VIEW:    false,
      PAYROLL_PREVIEW:     false,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       false,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: false,
      TIMESHEET_GENERATE:  false,
      TIMESHEET_CONFIRM:   true,    // own hours only (ACTION_SCOPES default SELF)
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  false,
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     false,
      QUEUE_MODIFY:    false,
      ADMIN_CONFIG:    false,
      CLIENT_VIEW:     false,
      DATA_EXPORT:     false,
      RATE_STAFF:      false,
      SOP_SAVE:        true,   // designers fill in their own SOP checklist
      SOP_ADMIN:       false,
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   false
    },

    // ── TEAM_LEAD ─────────────────────────────────────────────
    // Can create and hold jobs, log work, submit for QC, and
    // approve/reject QC reviews. Team leads in this system
    // routinely perform QC on their teams' work.
    TEAM_LEAD: {
      JOB_CREATE:      true,
      JOB_ALLOCATE:    true,
      JOB_START:       true,
      JOB_HOLD:        true,
      JOB_RESUME:      true,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: true,
      WORK_LOG_AMEND:  true,   // own + team members' entries — scope enforced in handler, open periods only
      WORK_LOG_VOID:   true,   // own + team members' entries — scope enforced in handler, open periods only
      WORK_LOG_REASSIGN: true, // TL may reassign own or team members' hours to another job
      WORK_LOG_CORRECTION_ADMIN: false,
      QC_SUBMIT:       true,
      QC_APPROVE:      true,
      QC_REJECT:       true,
      BILLING_RUN:     false,
      PAYROLL_RUN:     false,
      PAYROLL_VIEW:    false,
      PAYROLL_PREVIEW:     false,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       false,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: false,
      TIMESHEET_GENERATE:  false,
      TIMESHEET_CONFIRM:   true,    // own hours only (ACTION_SCOPES default SELF)
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  true,   // P2: scope via ACTION_SCOPES
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     false,
      QUEUE_MODIFY:    false,
      ADMIN_CONFIG:    false,
      CLIENT_VIEW:     true,
      DATA_EXPORT:     false,
      RATE_STAFF:      true,
      SOP_SAVE:        true,   // TLs fill in SOP checklist on behalf of their team
      SOP_ADMIN:       false,
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   true
    },

    // ── QC ────────────────────────────────────────────────────
    // Quality control role. Can approve or reject QC submissions
    // and also perform design work — in this system QC staff
    // routinely do both.
    QC: {
      JOB_CREATE:      false,
      JOB_ALLOCATE:    false,
      JOB_START:       true,   // QC staff also perform design work
      JOB_HOLD:        false,
      JOB_RESUME:      false,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: true,   // logs QC hours against reviewed jobs
      // NOTE: 'QC_REVIEWER' is an alias that canonicalizes to this same
      // 'QC' row (see ROLES map above) — the matrix cannot give the two
      // different coarse eligibility. This row is deliberately permissive
      // (true) so a QC_REVIEWER actor passes RBAC.enforcePermission().
      // WorkLogCorrectionHandler then reads the RAW (pre-alias) actor.role
      // string: 'QC_REVIEWER' → own-entries-only (per spec, same as
      // DESIGNER); plain 'QC' → rejected with "no correction authority"
      // even though this matrix row says true.
      WORK_LOG_AMEND:  true,
      WORK_LOG_VOID:   true,
      WORK_LOG_REASSIGN: false, // neither QC nor QC_REVIEWER may reassign
      WORK_LOG_CORRECTION_ADMIN: false,
      QC_SUBMIT:       true,
      QC_APPROVE:      true,
      QC_REJECT:       true,
      BILLING_RUN:     false,
      PAYROLL_RUN:     false,
      PAYROLL_VIEW:    false,
      PAYROLL_PREVIEW:     false,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       false,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: false,
      TIMESHEET_GENERATE:  false,
      TIMESHEET_CONFIRM:   true,    // own hours only (ACTION_SCOPES default SELF)
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  false,
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     false,
      QUEUE_MODIFY:    false,
      ADMIN_CONFIG:    false,
      CLIENT_VIEW:     false,
      DATA_EXPORT:     false,
      RATE_STAFF:      false,
      SOP_SAVE:        true,   // QC staff also do design work and fill in checklists
      SOP_ADMIN:       false,
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   false
    },

    // ── PM (Project Manager) ──────────────────────────────────
    // Manages jobs end-to-end, runs billing, views payroll.
    // Cannot run payroll (CEO-only financial gate) or change
    // system config.
    PM: {
      JOB_CREATE:      true,
      JOB_ALLOCATE:    true,
      JOB_START:       true,
      JOB_HOLD:        true,
      JOB_RESUME:      true,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: true,
      WORK_LOG_AMEND:  true,   // any entry, any period — overrides period lock
      WORK_LOG_VOID:   true,   // any entry, any period — overrides period lock
      WORK_LOG_REASSIGN: true,
      WORK_LOG_CORRECTION_ADMIN: false, // PM already has full correction authority via WORK_LOG_AMEND/VOID above — this action is the HR_ACCOUNTING carve-out, not a second grant
      QC_SUBMIT:       true,
      QC_APPROVE:      true,
      QC_REJECT:       true,
      BILLING_RUN:     false,  // Billing is financial-team-only (CEO/ADMIN/HR_ACCOUNTING) — corrected 2026-08-05
      PAYROLL_RUN:     false,  // PM cannot run payroll — CEO only
      PAYROLL_VIEW:    true,
      PAYROLL_PREVIEW:     false,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       false,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: false,
      TIMESHEET_GENERATE:  false,
      TIMESHEET_CONFIRM:   true,    // own hours only (ACTION_SCOPES default SELF)
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  true,   // P2: scope via ACTION_SCOPES
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     false,
      QUEUE_MODIFY:    true,
      ADMIN_CONFIG:    false,  // PM cannot change system config
      CLIENT_VIEW:     true,
      DATA_EXPORT:     true,
      RATE_STAFF:      true,
      SOP_SAVE:        true,
      SOP_ADMIN:       true,    // PMs manage SOP templates for their accounts
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   true
    },

    // ── CEO ───────────────────────────────────────────────────
    // Full system access. PAYROLL_RUN additionally requires
    // enforceFinancialAccess() — a second gate that confirms
    // CEO identity before any payroll write.
    CEO: {
      JOB_CREATE:      true,
      JOB_ALLOCATE:    true,
      JOB_START:       true,
      JOB_HOLD:        true,
      JOB_RESUME:      true,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: true,
      WORK_LOG_AMEND:  true,   // any entry, any period — overrides period lock
      WORK_LOG_VOID:   true,   // any entry, any period — overrides period lock
      WORK_LOG_REASSIGN: true,
      WORK_LOG_CORRECTION_ADMIN: true,
      QC_SUBMIT:       true,
      QC_APPROVE:      true,
      QC_REJECT:       true,
      BILLING_RUN:     true,
      PAYROLL_RUN:     true,   // CEO only — enforceFinancialAccess() also required
      PAYROLL_VIEW:    true,
      PAYROLL_PREVIEW:     true,
      PAYROLL_COMMIT:      true,   // enforceFinancialAccess() also required
      BONUS_PREVIEW:       true,
      BONUS_COMMIT:        true,   // enforceFinancialAccess() also required
      APPROVE_ALL_PAYROLL: true,   // enforceFinancialAccess() also required
      TIMESHEET_GENERATE:  true,
      TIMESHEET_CONFIRM:   true,    // ALL scope — may confirm on behalf of anyone (ACTION_SCOPES)
      TIMESHEET_UNLOCK_SENT: true,  // CEO only (CTO 2026-12-10)
      SUPPLEMENTAL_HOURS_SUBMIT:  true,   // P2: scope via ACTION_SCOPES
      SUPPLEMENTAL_HOURS_APPROVE: true,   // P2: CEO + HR_ACCOUNTING only
      PAYROLL_PERIOD_UNLOCK: true,   // P2: CEO only
      REPORT_GENERATE:     true,
      QUEUE_MODIFY:    true,
      ADMIN_CONFIG:    true,
      CLIENT_VIEW:     true,
      DATA_EXPORT:     true,
      RATE_STAFF:      true,
      SOP_SAVE:        true,
      SOP_ADMIN:       true,
      SOP_UPLOAD:      true,
      FEEDBACK_VIEW:   true
    },

    // ── ADMIN ─────────────────────────────────────────────────
    // System administrator. Can modify DIM tables and config.
    // Deliberately excluded from PAYROLL_RUN and BILLING_RUN
    // — financial operations are CEO-only, not admin-accessible.
    ADMIN: {
      JOB_CREATE:      false,
      JOB_ALLOCATE:    false,
      JOB_START:       false,  // admin does not start jobs
      JOB_HOLD:        false,
      JOB_RESUME:      false,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: false,
      WORK_LOG_AMEND:  true,   // any entry, any period — overrides period lock (admin corrections domain)
      WORK_LOG_VOID:   true,   // any entry, any period — overrides period lock (admin corrections domain)
      WORK_LOG_REASSIGN: true,
      WORK_LOG_CORRECTION_ADMIN: true,
      QC_SUBMIT:       false,
      QC_APPROVE:      false,
      QC_REJECT:       false,
      BILLING_RUN:     true,   // Billing is financial-team-only (CEO/ADMIN/HR_ACCOUNTING) — corrected 2026-08-05
      PAYROLL_RUN:     false,  // financial isolation: admin ≠ CEO
      PAYROLL_VIEW:    false,
      PAYROLL_PREVIEW:     false,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       false,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: false,
      TIMESHEET_GENERATE:  true,   // matches BILLING_RUN's scope — corrected 2026-08-06, explicit business decision
      TIMESHEET_CONFIRM:   false,   // CTO 2026-12-09: not granted
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  false,
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     false,
      QUEUE_MODIFY:    true,
      ADMIN_CONFIG:    true,
      CLIENT_VIEW:     true,
      DATA_EXPORT:     true,
      RATE_STAFF:      false,
      SOP_SAVE:        false,  // admin manages templates, does not fill checklists
      SOP_ADMIN:       true,    // admin can manage SOP templates via admin console
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   true
    },

    // ── SYSTEM ────────────────────────────────────────────────
    // Internal automation identity (QueueProcessor, RetryManager,
    // HealthMonitor, etc.). Granted all permissions.
    // Physical access control is handled by WriteGuard (DAL) —
    // SYSTEM actors still go through DAL, never SpreadsheetApp.
    SYSTEM: {
      JOB_CREATE:      true,
      JOB_ALLOCATE:    true,
      JOB_START:       true,
      JOB_HOLD:        true,
      JOB_RESUME:      true,
      JOB_VIEW:        true,
      WORK_LOG_SUBMIT: true,
      // WORK_LOG_AMEND/VOID/REASSIGN: false per explicit CTO spec.
      // Deliberately breaks the "SYSTEM: true for all" invariant
      // documented above — flagged to CTO 2026-07-07. Any future
      // migration/replay script that needs to correct a work log
      // must do so under a human (PM/CEO/ADMIN) actor, not SYSTEM.
      WORK_LOG_AMEND:  false,
      WORK_LOG_VOID:   false,
      WORK_LOG_REASSIGN: false,
      WORK_LOG_CORRECTION_ADMIN: false, // same deliberate exclusion as above — a script must correct under a human actor, not SYSTEM
      QC_SUBMIT:       true,
      QC_APPROVE:      true,
      QC_REJECT:       true,
      BILLING_RUN:     true,
      PAYROLL_RUN:     true,
      PAYROLL_VIEW:    true,
      PAYROLL_PREVIEW:     true,
      PAYROLL_COMMIT:      true,
      BONUS_PREVIEW:       true,
      BONUS_COMMIT:        true,
      APPROVE_ALL_PAYROLL: true,
      TIMESHEET_GENERATE:  true,
      TIMESHEET_CONFIRM:   false,   // CTO 2026-12-09: no automation confirms hours — deliberate break from "SYSTEM: true for all"
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  false,
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     true,
      QUEUE_MODIFY:    true,
      ADMIN_CONFIG:    true,
      CLIENT_VIEW:     true,
      DATA_EXPORT:     true,
      RATE_STAFF:      true,
      SOP_SAVE:        true,
      SOP_ADMIN:       true,
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   true
    },

    // ── CLIENT ────────────────────────────────────────────────
    // External client portal access. Read-only, scoped to their
    // own account (ScopeFilter enforces ACCOUNTS scope).
    CLIENT: {
      JOB_CREATE:      false,
      JOB_ALLOCATE:    false,
      JOB_START:       false,
      JOB_HOLD:        false,
      JOB_RESUME:      false,
      JOB_VIEW:        false,  // read via CLIENT_VIEW, not JOB_VIEW
      WORK_LOG_SUBMIT: false,
      WORK_LOG_AMEND:  false,
      WORK_LOG_VOID:   false,
      WORK_LOG_REASSIGN: false,
      WORK_LOG_CORRECTION_ADMIN: false,
      QC_SUBMIT:       false,
      QC_APPROVE:      false,
      QC_REJECT:       false,
      BILLING_RUN:     false,
      PAYROLL_RUN:     false,
      PAYROLL_VIEW:    false,
      PAYROLL_PREVIEW:     false,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       false,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: false,
      TIMESHEET_GENERATE:  false,
      TIMESHEET_CONFIRM:   false,   // CTO 2026-12-09: not granted
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  false,
      SUPPLEMENTAL_HOURS_APPROVE: false,
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     false,
      QUEUE_MODIFY:    false,
      ADMIN_CONFIG:    false,
      CLIENT_VIEW:     true,   // scoped by ScopeFilter to own accounts
      DATA_EXPORT:     false,
      RATE_STAFF:      false,
      SOP_SAVE:        false,
      SOP_ADMIN:       false,
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   false
    },

    // ── HR_ACCOUNTING ─────────────────────────────────────────
    // PRIORITY 2 (CTO-approved 2026-12-10): HR may now RUN payroll and give
    // final APPROVAL (PAYROLL_RUN, APPROVE_ALL_PAYROLL — also added to
    // HR_ACCOUNTING_FINANCIAL_ACTIONS_), so payroll isn't blocked while the
    // CEO travels. Raj 2026-12-10: HR gets PAYROLL_RUN everywhere it is used
    // (incl. bank details, portal links, Preview-As, rating/feedback sends).
    // PAYROLL_COMMIT, BONUS_COMMIT and PAYROLL_PERIOD_UNLOCK stay CEO-only;
    // runBonusRun() checks BONUS_COMMIT, so HR cannot commit the bonus.
    // Original Phase B1 note follows.
    // Payroll automation role (Phase B1). PREPARE + REVIEW only —
    // dry-run previews, send paystub emails, generate reports. No
    // commit authority: PAYROLL_COMMIT/BONUS_COMMIT/APPROVE_ALL_PAYROLL
    // stay false here, and enforceFinancialAccess() (a second, separate
    // gate) independently rejects her on those actions even if a future
    // change to this row got it wrong — see PAYROLL_AUTOMATION_
    // ARCHITECTURE.md §2 for the recorded business decision.
    HR_ACCOUNTING: {
      JOB_CREATE:      false,
      JOB_ALLOCATE:    false,
      JOB_START:       false,
      JOB_HOLD:        false,
      JOB_RESUME:      false,
      JOB_VIEW:        false,
      WORK_LOG_SUBMIT: false,
      WORK_LOG_AMEND:  false,
      WORK_LOG_VOID:   false,
      WORK_LOG_REASSIGN: false,
      WORK_LOG_CORRECTION_ADMIN: true,  // 2026-09-04 carve-out — admin-mediated correction of ANY staff member's hours via WorkLogCorrectionHandler; does not grant the general WORK_LOG_SUBMIT/AMEND/VOID/REASSIGN actions above
      QC_SUBMIT:       false,
      QC_APPROVE:      false,
      QC_REJECT:       false,
      BILLING_RUN:     true,   // Billing is financial-team-only (CEO/ADMIN/HR_ACCOUNTING) — corrected 2026-08-05
      PAYROLL_RUN:     true,   // P2 (CTO 2026-12-10) — runPayrollRun; also passes enforceFinancialAccess(PAYROLL_RUN)
      PAYROLL_VIEW:    true,
      PAYROLL_PREVIEW:     true,
      PAYROLL_COMMIT:      false,
      BONUS_PREVIEW:       true,
      BONUS_COMMIT:        false,
      APPROVE_ALL_PAYROLL: true,    // P2 (CTO 2026-12-10) — approveAllPayroll + period lock
      TIMESHEET_GENERATE:  true,
      TIMESHEET_CONFIRM:   true,    // ALL scope — may confirm on behalf of anyone (ACTION_SCOPES)
      TIMESHEET_UNLOCK_SENT: false,
      SUPPLEMENTAL_HOURS_SUBMIT:  true,   // P2: scope via ACTION_SCOPES
      SUPPLEMENTAL_HOURS_APPROVE: true,   // P2: CEO + HR_ACCOUNTING only
      PAYROLL_PERIOD_UNLOCK: false,
      REPORT_GENERATE:     true,
      QUEUE_MODIFY:    false,
      ADMIN_CONFIG:    false,
      CLIENT_VIEW:     false,
      DATA_EXPORT:     true,   // report operations imply exporting
      RATE_STAFF:      false,
      SOP_SAVE:        false,
      SOP_ADMIN:       false,
      SOP_UPLOAD:      false,
      FEEDBACK_VIEW:   false
    }

  };

  // ============================================================
  // SECTION 5: FINANCIAL TABLES
  //
  // Tables that require enforceFinancialAccess() as a second gate
  // beyond the standard enforcePermission() check.
  // Only CEO and SYSTEM may read or write these.
  // ============================================================

  var FINANCIAL_TABLES = {
    'FACT_PAYROLL_LEDGER':   true,
    'FACT_BILLING_LEDGER':   true,
    'MART_PAYROLL_SUMMARY':  true,
    'MART_BILLING_SUMMARY':  true,
    'MART_DASHBOARD':        true
  };

  // ============================================================
  // SECTION 6: PRIVILEGED ACTORS + ROSTER LOOKUP (Phase 2)
  //
  // CEO and SYSTEM are not in DIM_STAFF_ROSTER — hardcoded here.
  // All other actors are resolved live from DIM_STAFF_ROSTER via DAL.
  // ============================================================

  var PRIVILEGED_ACTORS = {
    'system@blclotus.com':         { personCode: 'SYS', role: ROLES.SYSTEM, displayName: 'System Automation' },
    'raj.nair@bluelotuscanada.ca': { personCode: 'RAJ', role: ROLES.CEO,    displayName: 'Raj Nair' },
    'blccanada2026@gmail.com':     { personCode: 'RAJ', role: ROLES.CEO,    displayName: 'Raj Nair' }
  };

  /**
   * Returns DEV-only smoke test actors. Returns {} in PROD.
   * @returns {Object}  email → actor map, or {} in non-DEV environments
   */
  function getDevTestActors_() {
    if (!Config.isDev()) return {};
    return {
      'rajeshnair34@gmail.com':  { personCode: 'RPM', role: ROLES.PM,        displayName: 'Raj (PM)' },
      'rajnaircanada@gmail.com': { personCode: 'RND', role: ROLES.DESIGNER,  displayName: 'Raj (Designer)' },
      'nairscanada@gmail.com':   { personCode: 'NTL', role: ROLES.TEAM_LEAD, displayName: 'Raj (TL)' },
      // Synthetic V3 test-harness actors (TestHarness.gs TH_*_EMAIL / TestRunner.gs
      // TEST_ACTOR_EMAIL) — personCode kept identical to the pre-existing
      // DS1/QC1 values so assertions comparing actor_code against
      // TH_DESIGNER_CODE/TH_QC_CODE are unaffected by this email change.
      'test-ceo@test.blc.internal':      { personCode: 'TCEO', role: ROLES.CEO,      displayName: 'Test CEO' },
      'test-pm@test.blc.internal':       { personCode: 'TPM',  role: ROLES.PM,       displayName: 'Test PM' },
      'test-designer@test.blc.internal': { personCode: 'DS1',  role: ROLES.DESIGNER, displayName: 'Test Designer' },
      'test-qc@test.blc.internal':       { personCode: 'QC1',  role: ROLES.QC,       displayName: 'Test QC' },
      // Phase B1 (payroll automation) — lets the DEV gate-proof script
      // exercise a real, resolver-produced HR_ACCOUNTING actor before
      // Aarthi is actually onboarded (Item 2, a separate manual step
      // gated on this item's review).
      'test-hr@test.blc.internal':       { personCode: 'THR',  role: ROLES.HR_ACCOUNTING, displayName: 'Test HR/Accounting' }
    };
  }

  /**
   * Resolves an actor by email. Checks privileged actors first, then
   * DEV test actors, then live DIM_STAFF_ROSTER lookup via DAL.
   * Returns null if the email is not recognised or inactive.
   *
   * @param {string} email  Normalised email address
   * @returns {Object|null}  { personCode, role, displayName } or null
   */
  function lookupActor_(email) {
    if (!email) return null;

    if (PRIVILEGED_ACTORS[email]) return PRIVILEGED_ACTORS[email];

    var devActor = getDevTestActors_()[email];
    if (devActor) return devActor;

    try {
      // Fast path: exact match (works for correctly stored lowercase emails)
      var rows = DAL.readWhere(Config.TABLES.DIM_STAFF_ROSTER, { email: email });
      // Fallback: case-insensitive scan (handles mixed-case emails in the roster)
      if (!rows || rows.length === 0) {
        var allRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'RBAC' });
        rows = (allRows || []).filter(function(r) {
          return String(r.email || '').toLowerCase().trim() === email;
        });
      }
      if (!rows || rows.length === 0) return null;
      var row = null;
      for (var i = 0; i < rows.length; i++) {
        var active = rows[i].active;
        if (active === true || String(active).toUpperCase() === 'TRUE') {
          row = rows[i]; break;
        }
      }
      if (!row) return null;
      return {
        personCode:  String(row.person_code || ''),
        role:        String(row.role        || ROLES.DESIGNER),
        displayName: String(row.name        || email)
      };
    } catch (e) {
      Logger.warn('RBAC_ROSTER_LOOKUP_FAILED', { email: email, error: e.message });
      return null;
    }
  }

  // ============================================================
  // SECTION 7: PRIVATE HELPERS
  // ============================================================

  // ── DENIED ACTION LOG HOOK ─────────────────────────────────
  // No-op placeholder until Logger.gs (T3) registers a hook via
  // RBAC.setDeniedLogHook(). Logger calls this during its own
  // init — no manual wiring needed in handlers.
  var _deniedLogHook = null;

  /**
   * Emits a denied-action event through the registered hook.
   * Called immediately before every RBACError throw so that
   * all access denials are observable once Logger is live.
   * Falls back to GAS native Logger.log if no hook registered.
   *
   * @param {string} action     Canonical action that was denied
   * @param {Object} actor      Actor object (may be partial for bad-actor cases)
   * @param {string} errorCode  The RBACError code about to be thrown
   */
  function emitDenied_(action, actor, errorCode) {
    var entry = {
      action:     action                          || 'UNKNOWN',
      email:      (actor && actor.email)          || 'UNKNOWN',
      personCode: (actor && actor.personCode)     || 'UNKNOWN',
      role:       (actor && actor.role)           || 'UNKNOWN',
      errorCode:  errorCode                       || 'PERMISSION_DENIED',
      timestamp:  new Date().toISOString()
    };
    if (_deniedLogHook) {
      try { _deniedLogHook(entry); } catch (e) { /* hook must never throw */ }
      return;
    }
    // Fallback: GAS native execution log (visible in Apps Script IDE)
    Logger.log('[RBAC DENIED] ' + JSON.stringify(entry));
  }

  /**
   * Validates that an actor object was produced by resolveActor()
   * and has all required fields. Throws RBACError if malformed.
   *
   * All enforcement functions call this first — it centralises the
   * actor guard so each function does not duplicate the check.
   *
   * Structural requirements:
   *   - Non-null object
   *   - actor.role: non-empty string
   *   - actor.email: non-empty string
   *   - actor._rbacResolved === true (set only by resolveActor())
   *
   * The _rbacResolved flag prevents manually constructed objects
   * (e.g. { role: 'CEO' }) from passing enforcement gates —
   * the actor must have gone through the resolver.
   *
   * @param {Object} actor   Actor to validate
   * @param {string} caller  Calling function name (for error message)
   * @throws {RBACError_}  INVALID_ACTOR or ACTOR_NOT_RESOLVED
   */
  function assertActorExists_(actor, caller) {
    var label = caller || 'RBAC';

    if (!actor || typeof actor !== 'object') {
      emitDenied_('UNKNOWN', actor, 'INVALID_ACTOR');
      throw new RBACError_(
        'INVALID_ACTOR',
        label + '() requires an actor object. ' +
        'Call RBAC.resolveActor(email) first to obtain one.',
        { receivedType: typeof actor }
      );
    }

    if (!actor.role || typeof actor.role !== 'string' || actor.role.trim() === '') {
      emitDenied_('UNKNOWN', actor, 'INVALID_ACTOR');
      throw new RBACError_(
        'INVALID_ACTOR',
        label + '() — actor is missing a valid role field. ' +
        'Ensure the actor was returned by RBAC.resolveActor().',
        { actor: actor }
      );
    }

    if (!actor.email || typeof actor.email !== 'string') {
      emitDenied_('UNKNOWN', actor, 'INVALID_ACTOR');
      throw new RBACError_(
        'INVALID_ACTOR',
        label + '() — actor is missing an email address.',
        { actor: actor }
      );
    }

    if (actor._rbacResolved !== true) {
      emitDenied_('UNKNOWN', actor, 'ACTOR_NOT_RESOLVED');
      throw new RBACError_(
        'ACTOR_NOT_RESOLVED',
        label + '() — actor was not produced by RBAC.resolveActor(). ' +
        'Manually constructed actor objects are rejected by all enforcement ' +
        'functions. Always call RBAC.resolveActor(submitter_email) first.',
        { email: actor.email, role: actor.role }
      );
    }
  }

  /**
   * Resolves an alias role string to its canonical form.
   * e.g. 'PROJECT_MANAGER' → 'PM', 'SUPER_ADMIN' → 'CEO'
   * Canonical roles pass through unchanged.
   *
   * @param {string} role  Any ROLES value (canonical or alias)
   * @returns {string}  Canonical role string
   */
  function resolveRole_(role) {
    // If already canonical, return as-is
    if (CANONICAL_ROLES.hasOwnProperty(role)) return role;
    // Resolve through ROLES map (aliases map to canonical values)
    var resolved = ROLES[role];
    return resolved || role; // return original if not found — caller will handle unknown
  }

  /**
   * Resolves an alias action string to its canonical form.
   * e.g. 'CREATE_JOB' → 'JOB_CREATE', 'LOG_WORK' → 'WORK_LOG_SUBMIT'
   *
   * @param {string} action  Any ACTIONS value (canonical or alias)
   * @returns {string}  Canonical action string
   */
  function resolveAction_(action) {
    // ACTIONS values are already canonical strings for canonical keys,
    // and canonical strings for alias keys too (e.g. ACTIONS.CREATE_JOB = 'JOB_CREATE')
    return ACTIONS[action] || action;
  }

  /**
   * Retained as a thin alias for lookupActor_() so call sites need no change.
   * @param {string} email
   * @returns {Object|null}
   */
  function lookupMockActor_(email) {
    return lookupActor_(email ? email.toLowerCase().trim() : email);
  }

  // ============================================================
  // SECTION 8: RBAC ERROR TYPE
  //
  // Structured error for all RBAC failures.
  // Handlers catch err.code to decide recovery path.
  // ============================================================

  /**
   * @param {string} code        Machine-readable identifier
   * @param {string} message     Human-readable explanation
   * @param {Object} [context]   { action, role, email, ... }
   */
  function RBACError_(code, message, context) {
    this.name    = 'RBACError';
    this.code    = code;
    this.message = '[RBAC:' + code + '] ' + message;
    this.context = context || {};
    this.stack   = (new Error()).stack;
  }
  RBACError_.prototype = Object.create(Error.prototype);
  RBACError_.prototype.constructor = RBACError_;

  // ============================================================
  // SECTION 9: PUBLIC — ROLE RESOLUTION
  // ============================================================

  /**
   * Returns the role string for a given email address.
   * Phase 1: looks up the mock actor map.
   * Phase 2: will query DIM_STAFF_ROSTER via DAL.
   *
   * Returns ROLES.DESIGNER (most restrictive non-system role) if
   * the email is not found. This safe-default prevents unknown
   * actors from gaining elevated access.
   *
   * @param {string} email  Google account email address
   * @returns {string}  A canonical ROLES value
   */
  function getUserRole(email) {
    var mock = lookupMockActor_(email);
    if (mock) return mock.role;
    // Unknown email — default to most restrictive human role
    return ROLES.DESIGNER;
  }

  /**
   * Resolves a full actor object from an email address.
   * The actor object is the standard identity token passed to all
   * enforcePermission() calls throughout the system.
   *
   * If the email is not recognised, returns a restricted guest actor.
   * Handlers that require a fully identified actor should check
   * actor.personCode !== 'UNKNOWN' after calling this.
   *
   * @param {string} email  Google account email address
   * @returns {{ email, personCode, role, displayName, scope }}
   */
  function resolveActor(email) {
    if (!email || typeof email !== 'string') {
      throw new RBACError_(
        'INVALID_EMAIL',
        'resolveActor() requires a non-empty email string. Received: ' + typeof email,
        { email: email }
      );
    }

    var normalised = email.toLowerCase().trim();
    var mock       = lookupMockActor_(normalised);

    if (mock) {
      return {
        email:          normalised,
        personCode:     mock.personCode,
        role:           mock.role,
        displayName:    mock.displayName,
        scope:          getScopeForRole(mock.role),
        _rbacResolved:  true   // marks this actor as properly resolver-produced
      };
    }

    // Unknown actor: restricted DESIGNER-level guest.
    // Handlers can detect this via actor.personCode === 'UNKNOWN'.
    // Still sets _rbacResolved so the object passes assertActorExists_().
    return {
      email:          normalised,
      personCode:     'UNKNOWN',
      role:           ROLES.DESIGNER,
      displayName:    normalised,
      scope:          SCOPES.SELF,
      _rbacResolved:  true   // resolver-produced — unknown identity, minimum privilege
    };
  }

  /**
   * Returns the data scope string for a given role.
   * Used by ScopeFilter.gs (T2) to filter query results.
   *
   * @param {string} role  A canonical ROLES value
   * @returns {string}  A SCOPES value
   */
  function getScopeForRole(role) {
    var canonical = resolveRole_(role);
    return ROLE_SCOPES[canonical] || SCOPES.SELF; // safe default
  }

  /**
   * Returns the set of person_codes that share a "team" with the given
   * TEAM_LEAD/PM person_code, via the same two-path logic PortalData.gs
   * uses internally for portal job-list scoping:
   *   Path 1 — shared-account visibility via REF_ACCOUNT_DESIGNER_MAP
   *   Path 2 — direct-report visibility via supervisor_code in DIM_STAFF_ROSTER
   *
   * This is a T2-tier port of PortalData's private buildTeamCodes_().
   * It exists here (rather than being called directly from PortalData)
   * so T6 handlers can determine team membership without depending on
   * T7 Portal code — Rule A1 forbids a lower tier depending on a higher
   * one. PortalData's own copy is left untouched to avoid touching the
   * live portal's job-list scoping in this change; the duplication is
   * tracked as follow-up cleanup (unify behind this shared version).
   *
   * @param {string} tlPersonCode  person_code of the TEAM_LEAD/PM
   * @returns {Object}  { personCode: true, ... }
   */
  // NOTE: unused in production code as of 2026-12 — PortalData.buildTeamCodes_ is the active implementation
  function buildTeamCodes(tlPersonCode) {
    var set = {};

    // Path 1: shared-account visibility via REF_ACCOUNT_DESIGNER_MAP
    var mapRows;
    try {
      mapRows = DAL.readAll(Config.TABLES.REF_ACCOUNT_DESIGNER_MAP, { callerModule: 'RBAC' });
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
      var rosterRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'RBAC' });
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

  // ============================================================
  // SECTION 10: PUBLIC — PERMISSION CHECKS
  // ============================================================

  /**
   * Returns true if a role is allowed to perform an action.
   * Pure boolean — does not throw. Use for conditional logic.
   *
   * Prefer hasPermission(actor, action) when you already have
   * an actor object. Use this only when you have a role string.
   *
   * @param {string} role    A ROLES value (canonical or alias)
   * @param {string} action  An ACTIONS value (canonical or alias)
   * @returns {boolean}
   *
   * @example
   *   if (RBAC.canPerform(RBAC.ROLES.DESIGNER, RBAC.ACTIONS.JOB_CREATE)) { ... }
   */
  function canPerform(role, action) {
    var canonicalRole   = resolveRole_(role);
    var canonicalAction = resolveAction_(action);
    var rolePerms       = PERMISSION_MATRIX[canonicalRole];
    if (!rolePerms) return false;
    return rolePerms[canonicalAction] === true;
  }

  /**
   * Throws RBACError if a role is NOT allowed to perform an action.
   * Takes a role string. Use enforcePermission(actor, action) in
   * handlers — this variant is provided for utility/test contexts
   * where only the role string is available.
   *
   * @param {string} role    A ROLES value
   * @param {string} action  An ACTIONS value
   * @throws {RBACError_}  PERMISSION_DENIED if role cannot perform action
   * @throws {RBACError_}  UNKNOWN_ROLE if role is not in the matrix
   * @throws {RBACError_}  UNKNOWN_ACTION if action is not registered
   *
   * @example
   *   RBAC.assertPermission(RBAC.ROLES.PM, RBAC.ACTIONS.BILLING_RUN);
   */
  function assertPermission(role, action) {
    var canonicalRole   = resolveRole_(role);
    var canonicalAction = resolveAction_(action);

    if (!PERMISSION_MATRIX[canonicalRole]) {
      throw new RBACError_(
        'UNKNOWN_ROLE',
        '"' + role + '" is not a registered role. ' +
        'Valid roles: ' + Object.keys(CANONICAL_ROLES).join(', '),
        { role: role, action: action }
      );
    }

    var rolePerms = PERMISSION_MATRIX[canonicalRole];
    if (!rolePerms.hasOwnProperty(canonicalAction)) {
      throw new RBACError_(
        'UNKNOWN_ACTION',
        '"' + action + '" is not a registered action. ' +
        'Add it to ACTIONS and PERMISSION_MATRIX in RBAC.gs.',
        { role: role, action: action }
      );
    }

    if (rolePerms[canonicalAction] !== true) {
      emitDenied_(canonicalAction, { role: canonicalRole, email: 'role-check', personCode: 'N/A' }, 'PERMISSION_DENIED');
      throw new RBACError_(
        'PERMISSION_DENIED',
        'Role "' + canonicalRole + '" does not have permission to perform "' + canonicalAction + '".',
        { role: canonicalRole, action: canonicalAction }
      );
    }
  }

  /**
   * Returns true if an actor object is allowed to perform an action.
   * Boolean version for conditional logic in handlers.
   *
   * @param {{ role: string }} actor  Actor object from resolveActor()
   * @param {string} action           An ACTIONS value
   * @returns {boolean}
   *
   * @example
   *   if (!RBAC.hasPermission(actor, RBAC.ACTIONS.PAYROLL_VIEW)) {
   *     return [];  // return empty — actor cannot see payroll
   *   }
   */
  function hasPermission(actor, action) {
    if (!actor || !actor.role) return false;
    return canPerform(actor.role, action);
  }

  /**
   * Enforces permission for an actor object. Throws RBACError on failure.
   * THIS IS THE FUNCTION TO USE IN HANDLERS — always as the first call.
   *
   * @param {{ role: string, email: string, personCode: string }} actor
   * @param {string} action  An ACTIONS value
   * @throws {RBACError_}  PERMISSION_DENIED if actor cannot perform action
   * @throws {RBACError_}  INVALID_ACTOR if actor object is malformed
   *
   * @example — standard handler pattern:
   *   function handle(queueItem) {
   *     var actor = RBAC.resolveActor(queueItem.submitter_email);
   *     RBAC.enforcePermission(actor, RBAC.ACTIONS.JOB_CREATE); // ← FIRST
   *     // ... rest of handler
   *   }
   */
  /**
   * Scope for one action — ACTION_SCOPES override if the action has one,
   * else the role's general scope. Aliases resolved (QC_REVIEWER → QC).
   * @param {Object} actor   resolver-produced actor
   * @param {string} action  RBAC.ACTIONS value
   * @returns {string}  a SCOPES value
   */
  function getActionScope(actor, action) {
    var role = resolveRole_(actor && actor.role);
    var map  = ACTION_SCOPES[resolveAction_(action)];
    if (map) return map[role] || map._default;
    return ROLE_SCOPES[role] || SCOPES.SELF;
  }

  function enforcePermission(actor, action) {
    // Validate actor structure and _rbacResolved flag first.
    // assertActorExists_ emits a denied log and throws if invalid.
    assertActorExists_(actor, 'enforcePermission');

    var canonicalRole   = resolveRole_(actor.role);
    var canonicalAction = resolveAction_(action);

    if (!PERMISSION_MATRIX[canonicalRole]) {
      emitDenied_(canonicalAction, actor, 'UNKNOWN_ROLE');
      throw new RBACError_(
        'UNKNOWN_ROLE',
        'Actor role "' + actor.role + '" is not in the permission matrix.',
        { email: actor.email, role: actor.role, action: canonicalAction }
      );
    }

    var rolePerms = PERMISSION_MATRIX[canonicalRole];
    if (!rolePerms.hasOwnProperty(canonicalAction)) {
      emitDenied_(canonicalAction, actor, 'UNKNOWN_ACTION');
      throw new RBACError_(
        'UNKNOWN_ACTION',
        '"' + action + '" is not a registered action. ' +
        'Add it to ACTIONS and PERMISSION_MATRIX in RBAC.gs.',
        { email: actor.email, role: actor.role, action: canonicalAction }
      );
    }

    if (rolePerms[canonicalAction] !== true) {
      emitDenied_(canonicalAction, actor, 'PERMISSION_DENIED');
      throw new RBACError_(
        'PERMISSION_DENIED',
        '"' + (actor.displayName || actor.email) + '" (' + canonicalRole + ') ' +
        'does not have permission to perform "' + canonicalAction + '".',
        {
          email:      actor.email,
          personCode: actor.personCode,
          role:       canonicalRole,
          action:     canonicalAction
        }
      );
    }
  }

  // ============================================================
  // SECTION 11: PUBLIC — FINANCIAL ACCESS GATE
  //
  // A second permission layer for financial operations.
  // Must be called IN ADDITION TO enforcePermission(), not instead.
  //
  // Pattern (PayrollEngine):
  //   RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);
  //   RBAC.enforceFinancialAccess(actor);   ← second gate
  //   // Only reaches here if both pass
  //
  // Only CEO and SYSTEM pass this gate. PM has PAYROLL_VIEW
  // but still fails enforceFinancialAccess — they may read
  // summaries but cannot execute payroll writes.
  // ============================================================

  // Actions HR_ACCOUNTING may pass enforceFinancialAccess() for — the
  // PREPARE + REVIEW set from the recorded business decision
  // (PAYROLL_AUTOMATION_ARCHITECTURE.md §2), plus — Priority 2, CTO
  // 2026-12-10 — PAYROLL_RUN and APPROVE_ALL_PAYROLL. Deliberately does NOT
  // include PAYROLL_COMMIT, BONUS_COMMIT or PAYROLL_PERIOD_UNLOCK — those
  // stay CEO/SYSTEM-only. A call with NO action still rejects HR, so every
  // HR-reachable call site must name its action.
  var HR_ACCOUNTING_FINANCIAL_ACTIONS_ = {
    PAYROLL_PREVIEW:     true,
    BONUS_PREVIEW:       true,
    TIMESHEET_GENERATE:  true,
    REPORT_GENERATE:     true,
    PAYROLL_RUN:         true,   // P2
    APPROVE_ALL_PAYROLL: true    // P2
  };

  // Actions ADMIN may pass enforceFinancialAccess() for — deliberately
  // narrower than HR_ACCOUNTING's set. Added 2026-08-06: ADMIN already
  // has BILLING_RUN (matrix-only gate, no enforceFinancialAccess call
  // involved) and the explicit business decision was to give ADMIN
  // TIMESHEET_GENERATE too, matching billing's scope — not the rest of
  // HR_ACCOUNTING's PREPARE/REVIEW set (PAYROLL_PREVIEW, BONUS_PREVIEW,
  // REPORT_GENERATE stay CEO/HR_ACCOUNTING-only unless explicitly
  // extended later).
  var ADMIN_FINANCIAL_ACTIONS_ = {
    TIMESHEET_GENERATE: true
  };

  /**
   * Enforces financial access. CEO and SYSTEM pass for any action
   * (including when no action is given — preserves every pre-Phase-B1
   * call site's exact behavior unchanged). HR_ACCOUNTING passes only
   * for the specific PREPARE/REVIEW-class actions in
   * HR_ACCOUNTING_FINANCIAL_ACTIONS_; ADMIN passes only for the
   * (narrower) actions in ADMIN_FINANCIAL_ACTIONS_ — omitting the
   * action parameter is the safe default and rejects both, since
   * that's what every existing call site does today for the
   * still-fused commit-shaped functions (runPayrollRun/runBonusRun/
   * approveAllPayroll) that this doesn't touch.
   *
   * Must be called for all PAYROLL_RUN and direct FACT_PAYROLL_LEDGER
   * or FACT_BILLING_LEDGER write operations.
   *
   * @param {{ role: string, email: string }} actor
   * @param {string} [action]  An ACTIONS value — omit to preserve the
   *   pre-Phase-B1 CEO/SYSTEM-only behavior exactly.
   * @throws {RBACError_}  FINANCIAL_ACCESS_DENIED if actor is not CEO/SYSTEM,
   *   and (when HR_ACCOUNTING/ADMIN) the action is not in their allowed set
   */
  function enforceFinancialAccess(actor, action) {
    // Full actor validation including _rbacResolved flag.
    // A manually constructed { role: 'CEO' } object fails here —
    // financial access requires a resolver-produced identity.
    assertActorExists_(actor, 'enforceFinancialAccess');

    var canonical = resolveRole_(actor.role);
    if (canonical === ROLES.CEO || canonical === ROLES.SYSTEM) return; // granted, any action

    if (canonical === ROLES.HR_ACCOUNTING && action) {
      var canonicalAction = resolveAction_(action);
      if (HR_ACCOUNTING_FINANCIAL_ACTIONS_[canonicalAction]) return; // granted, prepare/review only
    }

    if (canonical === ROLES.ADMIN && action) {
      var canonicalAdminAction = resolveAction_(action);
      if (ADMIN_FINANCIAL_ACTIONS_[canonicalAdminAction]) return; // granted, matches billing's scope
    }

    emitDenied_('FINANCIAL_ACCESS', actor, 'FINANCIAL_ACCESS_DENIED');
    throw new RBACError_(
      'FINANCIAL_ACCESS_DENIED',
      '"' + (actor.displayName || actor.email) + '" (' + canonical + ') ' +
      'does not have financial access. ' +
      'Only CEO and SYSTEM may execute payroll or direct billing ledger writes ' +
      '(HR_ACCOUNTING may prepare/preview/generate specific actions only; ' +
      'ADMIN may generate timesheets only).',
      {
        email:      actor.email,
        personCode: actor.personCode,
        role:       canonical,
        action:     action || null
      }
    );
  }

  /**
   * Returns true if the actor has financial access. Boolean version of
   * enforceFinancialAccess() for conditional checks — same action-aware
   * semantics, never throws.
   *
   * @param {{ role: string }} actor
   * @param {string} [action]
   * @returns {boolean}
   */
  function hasFinancialAccess(actor, action) {
    if (!actor || !actor.role) return false;
    var canonical = resolveRole_(actor.role);
    if (canonical === ROLES.CEO || canonical === ROLES.SYSTEM) return true;
    if (canonical === ROLES.HR_ACCOUNTING && action) {
      return !!HR_ACCOUNTING_FINANCIAL_ACTIONS_[resolveAction_(action)];
    }
    if (canonical === ROLES.ADMIN && action) {
      return !!ADMIN_FINANCIAL_ACTIONS_[resolveAction_(action)];
    }
    return false;
  }

  // ============================================================
  // SECTION 12: PUBLIC — VALIDATION HELPERS
  // ============================================================

  /**
   * Returns true if the given string is a known canonical role.
   * Use before writing to DIM_STAFF_ROSTER to validate role values.
   *
   * @param {string} role
   * @returns {boolean}
   */
  function isValidRole(role) {
    return CANONICAL_ROLES.hasOwnProperty(resolveRole_(role));
  }

  /**
   * Returns true if the given string is a known action (canonical or alias).
   *
   * @param {string} action
   * @returns {boolean}
   */
  function isValidAction(action) {
    return ACTIONS.hasOwnProperty(action);
  }

  /**
   * Returns true if the given table name requires enforceFinancialAccess().
   *
   * @param {string} tableName  A Config.TABLES constant value
   * @returns {boolean}
   */
  function isFinancialTable(tableName) {
    return FINANCIAL_TABLES.hasOwnProperty(tableName);
  }

  // ── ROLE HIERARCHY HELPER ──────────────────────────────────
  /**
   * Returns true if roleA has strictly higher privilege rank than roleB.
   * Uses ROLE_HIERARCHY numeric rankings.
   *
   * Use for UI gating and reporting scope decisions — NOT as a
   * substitute for enforcePermission() in handlers.
   *
   * @param {string} roleA  ROLES value to test
   * @param {string} roleB  ROLES value to compare against
   * @returns {boolean}
   *
   * @example
   *   RBAC.roleRanksAbove(RBAC.ROLES.CEO, RBAC.ROLES.PM)    // → true
   *   RBAC.roleRanksAbove(RBAC.ROLES.PM, RBAC.ROLES.CEO)    // → false
   *   RBAC.roleRanksAbove(RBAC.ROLES.PM, RBAC.ROLES.ADMIN)  // → false (equal rank)
   */
  function roleRanksAbove(roleA, roleB) {
    var a = ROLE_HIERARCHY[resolveRole_(roleA)];
    var b = ROLE_HIERARCHY[resolveRole_(roleB)];
    if (a === undefined || b === undefined) return false;
    return a > b;
  }

  /**
   * Public wrapper for assertActorExists_().
   * Validates that an actor was produced by resolveActor() and has
   * all required fields. Use at the start of utility functions that
   * receive actor objects but don't call enforcePermission().
   *
   * @param {Object} actor  Actor object from resolveActor()
   * @throws {RBACError_}  INVALID_ACTOR or ACTOR_NOT_RESOLVED
   */
  function assertActorExists(actor) {
    assertActorExists_(actor, 'assertActorExists');
  }

  /**
   * Registers a hook function called on every denied action.
   * Called by Logger.gs (T3) during its own initialization.
   * Hook receives a single context object:
   *   { action, email, personCode, role, errorCode, timestamp }
   *
   * @param {Function} hookFn
   * @throws {RBACError_}  If hookFn is not a function
   */
  function setDeniedLogHook(hookFn) {
    if (typeof hookFn !== 'function') {
      throw new RBACError_(
        'INVALID_HOOK',
        'setDeniedLogHook() requires a function. Received: ' + typeof hookFn,
        {}
      );
    }
    _deniedLogHook = hookFn;
  }

  // ============================================================
  // PUBLIC API
  // ============================================================
  return {

    // ── Constants ─────────────────────────────────────────────
    ROLES:          ROLES,
    ACTIONS:        ACTIONS,
    SCOPES:         SCOPES,
    ROLE_HIERARCHY: ROLE_HIERARCHY,  // numeric rank map — read-only reference

    // ── Actor resolution ──────────────────────────────────────
    resolveActor:       resolveActor,       // email → full actor object
    getUserRole:        getUserRole,        // email → role string
    getScopeForRole:    getScopeForRole,
    getActionScope:     getActionScope,     // (actor, action) → scope; per-action override (TIMESHEET_CONFIRM)
    buildTeamCodes:     buildTeamCodes,     // TL/PM person_code → { personCode: true, ... }
    assertActorExists:  assertActorExists,  // validates actor was resolver-produced

    // ── Permission checks (boolean) ───────────────────────────
    canPerform:         canPerform,         // (role, action) → boolean
    hasPermission:      hasPermission,      // (actor, action) → boolean

    // ── Permission enforcement (throws) ───────────────────────
    assertPermission:   assertPermission,   // (role, action) — for utility contexts
    enforcePermission:  enforcePermission,  // (actor, action) — USE IN HANDLERS

    // ── Financial gate (second layer) ─────────────────────────
    enforceFinancialAccess: enforceFinancialAccess,
    hasFinancialAccess:     hasFinancialAccess,

    // ── Role hierarchy ────────────────────────────────────────
    roleRanksAbove:     roleRanksAbove,     // (roleA, roleB) → boolean

    // ── Validation helpers ────────────────────────────────────
    isValidRole:        isValidRole,
    isValidAction:      isValidAction,
    isFinancialTable:   isFinancialTable,

    // ── Logging bridge ────────────────────────────────────────
    setDeniedLogHook:   setDeniedLogHook    // called by Logger.gs during init

  };

})();

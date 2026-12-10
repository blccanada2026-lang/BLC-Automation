// ============================================================
// SetupScript.gs — BLC Nexus Setup
// src/setup/SetupScript.gs
//
// PURPOSE: One-time (and re-runnable) setup script that creates
// all required sheet tabs with correct headers and seeds
// essential reference data.
//
// HOW TO RUN:
//   1. Open BLC_Nexus_DEV_Core in Google Sheets
//   2. Extensions → Apps Script
//   3. Select function: runSetup
//   4. Click Run
//
// INDIVIDUAL FUNCTIONS (run from Apps Script editor):
//   runSetup()         — full setup (schemas + seed data + version)
//   runSetupSchemas()  — create / verify sheet tabs and headers only
//   runSetupSeedData() — insert seed rows only (safe to re-run)
//   runVerify()        — check all expected tabs exist, log results
//
// IDEMPOTENCY:
//   All operations check before acting:
//   - Tabs: created only if they don't exist
//   - Headers: written only to empty sheets (row count = 0)
//   - Seed rows: inserted only if not already present
//   Safe to run against a live sheet without data loss.
//
// NOTE ON SpreadsheetApp:
//   This file calls SpreadsheetApp directly — the only file
//   besides DAL.gs with this permission. SetupScript bootstraps
//   the infrastructure that DAL depends on. Once setup is
//   complete, all other modules use DAL exclusively.
//
// FIRST-RUN CHECKLIST (run in this order):
//   1. Set Config.gs SPREADSHEET_IDS.DEV to the real spreadsheet ID
//   2. Run runSetup() from the Apps Script editor
//   3. Verify with runVerify() — all tabs should show ✅
//   4. Add real staff to DIM_STAFF_ROSTER
//   5. Add real clients to DIM_CLIENT_MASTER
//   6. Add real product rates to DIM_PRODUCT_RATES
//   7. Set up triggers via Triggers.gs (next step)
// ============================================================

// ============================================================
// SCHEMA DEFINITIONS
//
// Maps every table name → its header row array.
// This is the single source of truth for column names.
// If you add a column, add it here and re-run runSetupSchemas().
//
// Column order matters — DAL maps by header name, not position,
// but keeping a consistent order aids manual sheet inspection.
// ============================================================

var SCHEMAS = {

  // ── System tables ─────────────────────────────────────────

  '_SYS_LOGS': [
    'log_id', 'timestamp', 'level', 'module',
    'actor_code', 'actor_role', 'action', 'target_id',
    'message', 'detail_json'
  ],

  '_SYS_EXCEPTIONS': [
    'exception_id', 'timestamp', 'severity', 'error_code',
    'module', 'actor_code', 'actor_role', 'message',
    'stack_trace', 'execution_id', 'context_json'
  ],

  '_SYS_IDEMPOTENCY': [
    'idempotency_key', 'processed_at', 'source_module', 'source_id'
  ],

  // Non-CRITICAL data integrity findings (HIGH/MEDIUM), written by
  // DataIntegrityMonitor.gs's daily 05:00 run, read back by the
  // 06:00 daily digest (severity HIGH, last 24h) and Sunday 06:00
  // weekly digest (severity MEDIUM, last 7 days). CRITICAL findings
  // skip this table entirely — they email immediately instead.
  '_SYS_INTEGRITY_DIGEST': [
    'entry_id', 'timestamp', 'severity', 'check_name',
    'category', 'message', 'recommended_action', 'data_json'
  ],

  '_SYS_VERSION': [
    'version', 'deployed_at', 'deployed_by', 'notes'
  ],

  // ── Dimension tables ──────────────────────────────────────

  'DIM_STAFF_ROSTER': [
    'person_code', 'name', 'email', 'role',
    'supervisor_code', 'pm_code', 'pay_currency',
    'pay_design', 'pay_qc', 'bonus_eligible',
    'active', 'effective_from', 'effective_to',
    'display_name'   // informal ops name (e.g. "Pabby"); blank until populated
  ],

  // FX rates for payroll currency conversion (all rates are X→INR).
  // Only the most recent active row per from_currency is used.
  // Example: CAD→INR rate = 62.5 means 1 CAD = 62.50 INR.
  'DIM_FX_RATES': [
    'from_currency', 'to_currency', 'rate',
    'effective_from', 'effective_to', 'notes'
  ],

  // Banking / OFX details for international wire transfers to staff.
  // Supports India (IFSC), international (SWIFT/BIC), and IBAN-based transfers.
  // account_holder_name MUST exactly match the bank account name for OFX compliance.
  'DIM_STAFF_BANKING': [
    'person_code', 'account_holder_name',
    'bank_name', 'bank_country', 'bank_branch', 'bank_address',
    'account_number', 'account_type',
    'ifsc_code',          // India — 11-character bank branch code
    'swift_bic',          // International — 8 or 11 characters
    'iban',               // Europe / Middle East
    'routing_number',     // USA (9-digit ABA)
    'institution_number', // Canada (3-digit)
    'transit_number',     // Canada (5-digit)
    'currency', 'purpose_of_payment',
    'ofx_recipient_id',   // OFX platform recipient ID (fill after adding to OFX)
    'active', 'created_at', 'notes'
  ],

  // Contractor agreement metadata — the actual document lives in Google Drive.
  // doc_url is the Google Docs URL generated by StaffOnboarding.generateContract().
  'DIM_STAFF_CONTRACTS': [
    'contract_id', 'person_code', 'contract_type', 'jurisdiction',
    'start_date', 'end_date',
    'rate', 'rate_currency', 'rate_period',
    'doc_title', 'doc_url', 'status',
    'generated_at', 'generated_by', 'notes'
  ],

  'DIM_CLIENT_MASTER': [
    'client_code', 'client_name', 'contact_name', 'contact_email',
    'currency', 'active', 'effective_from', 'effective_to', 'notes'
  ],

  // Per-client hourly rates.
  // product_code blank = flat rate for all products.
  // product_code set   = product-specific override (differential pricing).
  // BillingEngine lookup: client+product first, then client-only fallback.
  'DIM_CLIENT_RATES': [
    'client_code', 'product_code', 'hourly_rate', 'currency',
    'active', 'effective_from', 'effective_to', 'notes'
  ],

  'DIM_PRODUCT_RATES': [
    'product_code', 'product_name', 'job_type',
    'rate_per_unit', 'currency', 'active',
    'effective_from', 'effective_to'
  ],

  'DIM_SEQUENCE_COUNTERS': [
    'counter_name', 'current_value', 'updated_at'
  ],

  // Official account team assignments — source of truth for client feedback forms.
  // One row per designer per client. Dates are ISO YYYY-MM-DD strings.
  // assigned_to_date blank = currently active on this account.
  // ClientFeedback reads this to determine which designers appear on each client's form.
  // NEVER derive this from FACT_WORK_LOGS — transactional work ≠ account membership.
  'REF_ACCOUNT_DESIGNER_MAP': [
    'client_code', 'designer_code', 'role',
    'assigned_from_date', 'assigned_to_date', 'notes'
  ],

  // Which Team Lead/PM supervises which designer, on which client account —
  // the source of truth for INR 25/hr supervisor bonus attribution.
  // Effective-dated (D4): effective_to blank = the currently active
  // assignment for that (client_code, product_code, designer_code) triple. NEVER derive
  // this from DIM_STAFF_ROSTER.supervisor_code — that field cannot express
  // "this designer's hours on Account X go to Lead A, but on Account Y go
  // to Lead B" (see 2026-09-08 design spec, problem statement).
  'REF_ACCOUNT_SUPERVISION': [
    'client_code', 'product_code', 'designer_code', 'supervisor_code',
    'effective_from', 'effective_to', 'notes'
  ],

  // ── Staging tables ────────────────────────────────────────

  'STG_STAFF_IMPORT': [
    // ── Required profile fields ──────────────────────────────
    'person_code', 'name', 'email', 'role',
    'supervisor_code', 'pm_code',
    'pay_currency', 'pay_design', 'pay_qc',
    'bonus_eligible', 'effective_from',
    // ── Optional banking fields (OFX) ───────────────────────
    'bank_country', 'account_holder_name', 'bank_name',
    'account_number', 'account_type',
    'ifsc_code',          // India
    'institution_number', // Canada
    'transit_number',     // Canada
    'routing_number',     // USA
    'swift_bic',          // International
    'iban',               // International
    'bank_branch', 'bank_address',
    'purpose_of_payment', 'ofx_recipient_id',
    // ── Import control columns (written back by system) ──────
    'notes', 'import_status', 'import_notes'
  ],

  // Google Form response sheet — written automatically by FormApp when a client submits.
  // The onFeedbackFormSubmit trigger reads this and pushes to STG_PROCESSING_QUEUE.
  'STG_FEEDBACK_RESPONSES': [
    'Timestamp', 'Period ID', 'Client Code', 'Designer Code', 'Score', 'Comments'
  ],

  'STG_RAW_INTAKE': [
    'intake_id', 'timestamp', 'source', 'form_type',
    'submitter_email', 'raw_json', 'status', 'processed_at'
  ],

  'STG_PROCESSING_QUEUE': [
    'queue_id', 'form_type', 'submitter_email', 'status',
    'attempt_count', 'payload_json', 'error_message',
    'created_at', 'updated_at'
  ],

  'DEAD_LETTER_QUEUE': [
    'dead_letter_id', 'queue_id', 'form_type', 'submitter_email',
    'attempt_count', 'payload_json', 'error_message',
    'original_created_at', 'dead_lettered_at'
  ],

  // ── FACT tables (base headers — partitions inherit these) ─

  'FACT_JOB_EVENTS': [
    'event_id', 'job_number', 'period_id', 'event_type',
    'timestamp', 'actor_code', 'actor_role', 'client_code',
    'job_type', 'product_code', 'quantity',
    'client_job_ref', 'target_date',
    'notes', 'idempotency_key', 'payload_json'
  ],

  'FACT_WORK_LOGS': [
    'event_id', 'job_number', 'period_id', 'event_type',
    'timestamp', 'actor_code', 'actor_role',
    'hours', 'work_date', 'notes',
    'idempotency_key', 'payload_json'
  ],

  // qc_session_id: nullable FK to FACT_QC_REVIEW_SESSIONS (ADR-QMS-017).
  // Null on pre-QMS events; set by QcReviewHandler (QMS-3C+) when session drives outcome.
  // 13 columns. Written by QCHandler (QC_SUBMIT) and QcReviewHandler (QC_REVIEW_SUBMIT, QMS-3C+).
  'FACT_QC_EVENTS': [
    'event_id', 'job_number', 'period_id', 'event_type',
    'timestamp', 'actor_code', 'actor_role',
    'qc_result', 'rework_notes', 'notes',
    'idempotency_key', 'payload_json', 'qc_session_id'
  ],

  'FACT_BILLING_LEDGER': [
    'event_id', 'job_number', 'period_id', 'event_type',
    'timestamp', 'actor_code', 'actor_role',
    'client_code', 'amount', 'currency', 'invoice_id',
    'job_status', 'remarks', 'notes',
    'idempotency_key', 'payload_json'
  ],

  // All payroll amounts are in INR — no currency column needed.
  // event_type lifecycle:
  //   PAYROLL_CALCULATED        → base pay written by runPayrollRun()
  //   PAYROLL_BONUS_SUPERVISOR  → supervisor bonus written by runBonusRun()
  //   PAYROLL_CONFIRMED         → staff confirmation event
  //   PAYROLL_PROCESSED         → CEO final approval event
  'FACT_PAYROLL_LEDGER': [
    'event_id', 'period_id', 'event_type',
    'timestamp', 'actor_code', 'actor_role',
    'person_code', 'design_hours', 'qc_hours',
    'design_pay', 'qc_pay', 'bonus_amount',
    'total_pay', 'status', 'notes',
    'idempotency_key', 'payload_json'
  ],

  // Client feedback scores per designer per quarter.
  // raw_score: 1–5 (from the Google Form scale).
  // normalized_score: 0–100 converted by formula (raw-1)/4*100.
  // strengths_text … suggestions_text: qualitative open-text from upgraded form (Q5–Q10).
  // recommendation_flag: 'YES' | 'NO' | '' (parsed from Q_RECOMMEND response).
  'FACT_CLIENT_FEEDBACK': [
    'event_id', 'period_id', 'quarter',
    'client_code', 'designer_code',
    'submitted_at', 'raw_score', 'normalized_score',
    'comments', 'form_response_id',
    'idempotency_key', 'status',
    'strengths_text', 'improvement_text', 'error_feedback_text',
    'ease_of_working_text', 'recommendation_flag', 'recommendation_reason',
    'suggestions_text'
  ],

  // ── T13 SOP Module tables ─────────────────────────────────

  // DIM_SOP_TEMPLATES — one row per checklist template version per client/software/scope
  'DIM_SOP_TEMPLATES': [
    'sop_template_id', 'client_code', 'job_type', 'software',
    'scope_code', 'version', 'status',
    'effective_from', 'effective_to',
    'created_by', 'created_at', 'template_hash'
  ],

  // DIM_SOP_ITEMS — one row per checklist item per template
  'DIM_SOP_ITEMS': [
    'sop_item_id', 'sop_template_id', 'item_seq', 'item_code',
    'item_label', 'item_description', 'is_required',
    'requires_comment', 'requires_attachment', 'active_flag', 'created_at'
  ],

  // DIM_SOP_UPLOADS — tracks an uploaded SOP source document through
  // its lifecycle: PENDING (just uploaded) -> DRAFT_READY (Claude has
  // structured it into a DRAFT template) -> PUBLISHED, or REJECTED.
  // Not a FACT table — status is mutated in place via updateWhere,
  // same pattern as DIM_SOP_TEMPLATES.
  'DIM_SOP_UPLOADS': [
    'upload_id', 'client_code', 'product_code', 'doc_type',
    'drive_file_id', 'drive_file_url',
    'uploaded_by', 'uploaded_at', 'status',
    'resulting_template_id', 'notes'
  ],

  // FACT_SOP_REVIEW_FEEDBACK — one row per manager comment on a draft
  // SOP upload. Append-only, flat (not partitioned — low volume, same
  // class as FACT_CLIENT_FEEDBACK).
  'FACT_SOP_REVIEW_FEEDBACK': [
    'feedback_id', 'upload_id', 'reviewer_name',
    'verdict', 'comment', 'submitted_at'
  ],

  // FACT_SOP_AUDITS — append-only audit trail, one row per item-check event (partitioned)
  'FACT_SOP_AUDITS': [
    'audit_id', 'job_id', 'job_number', 'client_code',
    'designer_email', 'role_at_action',
    'sop_template_id', 'sop_template_version', 'sop_template_hash',
    'sop_item_id', 'sop_item_code',
    'checked_value', 'comment',
    'action_type', 'source_state', 'target_state',
    'idempotency_key', 'request_id',
    'checked_at', 'checked_by', 'row_status',
    'superseded_by_audit_id', 'created_at'
  ],

  // DIM_QC_FINDING_TYPES — QC finding taxonomy (Layer 3). Seeded by QcFindingTypes.seed().
  // 20 columns: finding_code is the controlled vocabulary key.
  // kpi_weight: 0.5–10.0 (used for compliance scoring in future dashboard).
  // is_structural_risk: TRUE for findings that could affect structural integrity.
  // display_order: unique integer for consistent UI ordering.
  // benchmark_code: optional reference to industry standard (e.g. ISO 9001 clause).
  'DIM_QC_FINDING_TYPES': [
    'finding_code', 'finding_label', 'finding_group', 'category',
    'severity_default', 'kpi_weight', 'is_structural_risk',
    'product_applicability', 'requires_comment', 'common_in_rework',
    'active_flag', 'description', 'display_order', 'notes',
    'created_by', 'created_at', 'last_updated_at', 'last_updated_by',
    'retired_at', 'benchmark_code'
  ],

  // DIM_QC_PROCESS_TEMPLATES — QC process template registry (Layer 2). One row per template version.
  // template_tier: GLOBAL / PRODUCT_SUPPLEMENT / CLIENT_OVERRIDE
  // product_code: only set for PRODUCT_SUPPLEMENT tier.
  // client_code: only set for CLIENT_OVERRIDE tier (requires adr_reference).
  // template_hash: SHA-256 of all items, set at publish time — empty in DRAFT.
  // 18 columns. Written by QcProcessAdminEngine only.
  'DIM_QC_PROCESS_TEMPLATES': [
    'qc_process_template_id', 'qc_process_code', 'template_tier', 'template_name',
    'product_code', 'client_code', 'adr_reference', 'version', 'status',
    'effective_from', 'effective_to', 'template_hash',
    'created_by', 'created_at', 'published_by', 'published_at',
    'retired_by', 'retired_at'
  ],

  // DIM_QC_PROCESS_ITEMS — checklist items per QC process template (Layer 2).
  // qc_process_code denormalized from parent for direct filtering.
  // severity: INFO / WARNING / BLOCKING.
  // 13 columns. Written by QcProcessAdminEngine only.
  'DIM_QC_PROCESS_ITEMS': [
    'qc_item_id', 'qc_process_template_id', 'qc_process_code', 'item_seq',
    'item_code', 'item_label', 'item_description',
    'is_required', 'severity', 'requires_comment',
    'active_flag', 'created_by', 'created_at'
  ],

  // FACT_QC_REVIEW_SESSIONS — QC review session events (Layer 2). Append-only, partitioned.
  // Uses event_type discriminator: QC_REVIEW_STARTED / QC_REVIEW_COMPLETED / QC_REVIEW_VOIDED
  // (ADR-QMS-016). One STARTED + one COMPLETED row per session pass. Multiple sessions per job
  // are valid. outcome is null on STARTED rows, set on COMPLETED rows.
  // Template columns: global_template_id (always set), product_template_id (null if no supplement),
  // client_template_id (null if no override). Replaces qc_template_ids_resolved (ADR-QMS-017).
  // qc_event_id: FK to FACT_QC_EVENTS row written by QcReviewHandler at session completion.
  // Null on STARTED rows; set on COMPLETED rows (ADR-QMS-017).
  // 18 columns. Written by QcReviewDAL only.
  'FACT_QC_REVIEW_SESSIONS': [
    'qc_session_id', 'event_type', 'period_id',
    'job_number', 'client_code', 'product_code',
    'reviewer_person_code',
    'global_template_id', 'product_template_id', 'client_template_id',
    'qc_event_id', 'outcome', 'notes',
    'session_started_at', 'session_completed_at',
    'request_id', 'created_by', 'created_at'
  ],

  // FACT_QC_REVIEW_CHECKLISTS — reviewer responses per checklist item per session (Layer 2).
  // Row-per-item model (ADR-QMS-006). Partitioned monthly.
  // checked_value: Y / N / NA.
  // client_code, product_code, reviewer_person_code denormalized for direct dashboard filtering.
  // Latest row per (qc_session_id, item_code) wins (autosave pattern).
  // 14 columns. Written by QcReviewDAL only.
  'FACT_QC_REVIEW_CHECKLISTS': [
    'qc_response_id', 'qc_session_id', 'period_id',
    'qc_item_id', 'item_code', 'qc_process_code',
    'job_number', 'client_code', 'product_code', 'reviewer_person_code',
    'checked_value', 'comment',
    'checked_at', 'request_id'
  ],

  // FACT_QC_FINDINGS — structured defect findings per review session (Layer 3). Append-only, partitioned.
  // event_type: FINDING_RECORDED / FINDING_CORRECTED.
  // amendment_of: FK to original qc_finding_id on FINDING_CORRECTED rows; empty on FINDING_RECORDED.
  // corrected_at, corrected_in_revision: set on FINDING_CORRECTED rows only.
  // comment required when finding_code=OTHER or severity=CRITICAL.
  // 16 columns. Written by QcReviewDAL only.
  'FACT_QC_FINDINGS': [
    'qc_finding_id', 'event_type', 'amendment_of', 'period_id',
    'qc_session_id', 'job_number', 'client_code', 'product_code',
    'reviewer_person_code', 'finding_code', 'severity', 'comment',
    'corrected_at', 'corrected_in_revision',
    'created_at', 'request_id'
  ],

  // FACT_SOP_CURRENT_STATUS — one row per job+item; latest check state only (flat, non-partitioned)
  'FACT_SOP_CURRENT_STATUS': [
    'job_id', 'job_number', 'client_code',
    'sop_template_id', 'sop_template_version', 'sop_template_hash',
    'sop_item_id', 'sop_item_code',
    'checked_value', 'comment',
    'last_audit_id', 'checked_by', 'checked_at', 'updated_at'
  ],

  // FACT_TIMESHEET_CONFIRMATIONS — Priority 1 (2026-12-09). Append-only,
  // partitioned by the month of the CONFIRMED period (period_id '2026-12B'
  // lives in tab '|2026-12' even when written in January). One row per
  // confirm/dispute action; latest row per (person_code, period_id,
  // client_code) wins. entries_hash fingerprints the exact (job, hours)
  // lines the person saw, so a confirmation stops counting if hours move
  // between jobs even when the total is unchanged. actor_role per Rule S4;
  // created_by is separate from person_code so CEO/HR can act on behalf of
  // a leaver who can no longer log in (confirmed_on_behalf = TRUE).
  // action: CONFIRMED | DISPUTED (per person), or SENT_TO_CLIENT (client-
  // level lock row: person_code blank, written by CEO/HR "Mark as Sent").
  'FACT_TIMESHEET_CONFIRMATIONS': [
    'event_id', 'period_id', 'person_code', 'client_code', 'action',
    'total_hours', 'entries_hash', 'dispute_notes',
    'created_at', 'created_by', 'actor_role', 'confirmed_on_behalf', 'idempotency_key'
  ],

  // FACT_SUPPLEMENTAL_HOURS — Priority 2 (2026-12-10). Append-only,
  // partitioned by period_id = month of work_date. A TL/PM/CEO/HR
  // submission writes one PENDING_APPROVAL row; CEO/HR then append an
  // APPROVED or REJECTED row whose ref_event_id = the submission's
  // event_id (other fields copied for readability). Latest decision row per
  // entry wins; only APPROVED hours enter payroll (hours × pay_design, INR).
  // billable + client_code are stored now, wired into billing later.
  'FACT_SUPPLEMENTAL_HOURS': [
    'event_id', 'period_id', 'person_code', 'category', 'hours', 'work_date',
    'client_code', 'billable', 'notes', 'status', 'submitted_by', 'approved_by',
    'approval_notes', 'created_at', 'actor_role', 'idempotency_key', 'ref_event_id'
  ],

  'FACT_PERFORMANCE_RATINGS': [
    'rating_id', 'period_id',
    'ratee_code', 'rater_code', 'rater_role',
    'score_quality', 'score_sop', 'score_communication', 'score_initiative',
    'avg_score_normalized',
    'submitted_at', 'idempotency_key'
  ],

  'FACT_QUARTERLY_BONUS': [
    'bonus_id', 'event_type', 'person_code', 'quarter_period_id',
    'design_hours', 'client_score', 'error_score', 'rating_score',
    'composite_score', 'bonus_inr',
    'status', 'pending_reason',
    'actor_email', 'timestamp', 'idempotency_key'
  ],

  // ── View tables ───────────────────────────────────────────

  'VW_JOB_CURRENT_STATE': [
    'job_number', 'client_code', 'job_type', 'product_code',
    'quantity', 'current_state', 'prev_state', 'allocated_to', 'period_id',
    'created_at', 'updated_at', 'rework_cycle', 'minor_rework_count',
    'major_rework_count', 'client_return_count', 'qc_reviewer_code',
    'client_job_ref', 'target_date'
  ],

  'VW_DESIGNER_WORKLOAD': [
    'person_code', 'period_id', 'job_count',
    'total_quantity', 'last_updated'
  ],

  // ── Client intake tables ──────────────────────────────────
  //
  // DIM_CLIENT_INTAKE_CONFIG: one row per field mapping per client.
  //   source_column  — column header in the client's intake sheet (blank = fixed injection)
  //   target_field   — standard payload field (e.g. client_job_ref, product_code, notes)
  //   transform      — TRIM | UPPERCASE | DATE_ISO | blank = pass-through
  //   required       — TRUE/FALSE
  //   sort_order     — integer; controls join order for multi-source fields (e.g. notes)
  //   fixed_value    — value to inject when source_column is blank (e.g. 'SBS', '1')
  //
  // STG_INTAKE_SBS: PM pastes SBS job rows here. System columns prefixed with _.
  //   Rows where _status is blank are processed by SheetAdapter.processSbsIntake().
  //   _status values: '' (pending) | 'QUEUED' | 'ERROR: <message>'

  'DIM_CLIENT_INTAKE_CONFIG': [
    'client_code', 'source_column', 'target_field',
    'transform', 'required', 'sort_order', 'fixed_value', 'notes'
  ],

  'STG_INTAKE_SBS': [
    'Job #', 'Customer', 'Due Date', 'Notes', 'Product',
    'Design/Estimator', 'Job Name', 'Model',
    '_status', '_queue_id', '_queued_at', '_error'
  ],

  // ── Mart tables ───────────────────────────────────────────

  // CEO only — full financial + operational summary per period
  'MART_DASHBOARD': [
    'period_id', 'total_revenue_cad', 'total_revenue_usd',
    'total_payroll_inr', 'design_hours', 'active_designers', 'updated_at'
  ],

  'MART_BILLING_SUMMARY': [
    'period_id', 'client_code', 'total_amount', 'currency', 'updated_at'
  ],

  // All amounts are INR. status = latest lifecycle event for this person.
  'MART_PAYROLL_SUMMARY': [
    'period_id', 'person_code',
    'design_pay', 'qc_pay', 'supervisor_bonus', 'total_pay',
    'status', 'updated_at'
  ],

  // PM + TL accessible — non-financial operational summary per period
  'MART_TEAM_SUMMARY': [
    'period_id', 'design_hours', 'active_designers', 'updated_at'
  ],

  // PM + TL accessible — hours per designer per period
  'MART_DESIGNER_SUMMARY': [
    'period_id', 'person_code', 'design_hours', 'updated_at'
  ],

  // PM + TL accessible — hours per client account per period
  'MART_ACCOUNT_SUMMARY': [
    'period_id', 'client_code', 'design_hours', 'updated_at'
  ],

  // ── Migration tables (T12) ────────────────────────────────

  'MIGRATION_RAW_IMPORT': [
    'import_id', 'import_key', 'migration_batch', 'source_tag',
    'source_tab', 'row_index', 'raw_json', 'imported_at', 'imported_by', 'status'
  ],

  'MIGRATION_NORMALIZED': [
    'norm_id', 'import_key', 'migration_batch', 'entity_type',
    'normalized_json', 'validation_status', 'validation_notes',
    'replay_status', 'replay_error', 'replayed_at', 'replayed_by',
    'normalized_at', 'normalized_by'
  ],

  'MIGRATION_AUDIT_LOG': [
    'audit_id', 'migration_batch', 'phase', 'event_type',
    'message', 'details_json', 'created_at', 'created_by'
  ],

  'MIGRATION_EXCEPTION_REPORT': [
    'exception_id', 'source_table', 'source_row_ref', 'entity_type',
    'failure_reason', 'raw_data_snapshot', 'suggested_fix',
    'owner', 'severity', 'retry_eligible', 'retry_status',
    'created_at', 'resolved_at', 'resolved_by', 'notes'
  ]

};

// ── FACT table names — need a current-period partition tab ────
var FACT_TABLE_NAMES = [
  'FACT_JOB_EVENTS',
  'FACT_WORK_LOGS',
  'FACT_QC_EVENTS',
  'FACT_BILLING_LEDGER',
  'FACT_PAYROLL_LEDGER',
  'FACT_SOP_AUDITS',
  // QMS Layer 2+3 (added QMS-3A)
  'FACT_QC_REVIEW_SESSIONS',
  'FACT_QC_REVIEW_CHECKLISTS',
  'FACT_QC_FINDINGS',
  // Priority 1 billing reconciliation (2026-12-09)
  'FACT_TIMESHEET_CONFIRMATIONS',
  // Priority 2 payroll automation (2026-12-10)
  'FACT_SUPPLEMENTAL_HOURS'
];

// ── Non-partitioned FACT tables — plain static tabs (no period suffix) ────
var FLAT_FACT_TABLE_NAMES = [
  'FACT_CLIENT_FEEDBACK',
  'FACT_PERFORMANCE_RATINGS',
  'FACT_QUARTERLY_BONUS',
  'FACT_SOP_CURRENT_STATUS',
  'FACT_SOP_REVIEW_FEEDBACK'
];

// ============================================================
// INTERNAL HELPERS
// ============================================================

/**
 * Returns the active spreadsheet.
 * SetupScript always operates on the active spreadsheet —
 * no Config dependency, so it works before IDs are configured.
 */
function getss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

/**
 * Returns current YYYY-MM period string.
 * Inline — does not depend on Identifiers.gs being loaded.
 */
function currentPeriod_() {
  var d   = new Date();
  var mm  = String(d.getMonth() + 1);
  if (mm.length < 2) mm = '0' + mm;
  return d.getFullYear() + '-' + mm;
}

/**
 * Logs a message to both the GAS execution log and the
 * script editor console. Prefixes with [Setup].
 */
function log_(message) {
  console.log('[Setup] ' + message);
}

/**
 * Returns the Sheet for tabName, or null if it doesn't exist.
 */
function getTab_(tabName) {
  return getss_().getSheetByName(tabName);
}

/**
 * Creates a sheet tab if it doesn't already exist.
 * Returns the Sheet object (existing or newly created).
 *
 * @param {string} tabName
 * @returns {Sheet}
 */
function ensureTab_(tabName) {
  var sheet = getTab_(tabName);
  if (sheet) {
    log_('  ✅ EXISTS   ' + tabName);
    return sheet;
  }
  sheet = getss_().insertSheet(tabName);
  log_('  ➕ CREATED  ' + tabName);
  return sheet;
}

/**
 * Writes the header row to a sheet if it has no rows yet.
 * Skips if row 1 already has content (preserves existing headers).
 *
 * @param {Sheet}    sheet
 * @param {string[]} headers
 */
function ensureHeaders_(sheet, headers) {
  if (sheet.getLastRow() > 0) return;  // already has content
  applyHeaders_(sheet, headers);
}

/**
 * Force-writes the header row to row 1 regardless of existing content.
 * Preserves all data rows (row 2+). Use runFixHeaders() to fix mismatched
 * headers on pre-existing sheets.
 *
 * @param {Sheet}    sheet
 * @param {string[]} headers
 */
function applyHeaders_(sheet, headers) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
  } else {
    // Expand columns if needed before writing
    if (sheet.getLastColumn() < headers.length) {
      sheet.insertColumnsAfter(sheet.getLastColumn(),
        headers.length - sheet.getLastColumn());
    }
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  sheet.setFrozenRows(1);
  var headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange.setFontWeight('bold');
  headerRange.setBackground('#f3f3f3');
}

// ============================================================
// PHASE 1: SCHEMA SETUP
// Creates all tabs and writes header rows.
// ============================================================

/**
 * Creates all required sheet tabs and writes their header rows.
 * Idempotent — existing tabs and headers are not touched.
 */
function setupSchemas_() {
  log_('─────────────────────────────────────────');
  log_('PHASE 1: Sheet schemas');
  log_('─────────────────────────────────────────');

  var period = currentPeriod_();

  // ── Non-FACT tables (static tab names) ──────────────────
  var tableNames = Object.keys(SCHEMAS);
  for (var i = 0; i < tableNames.length; i++) {
    var tableName = tableNames[i];
    // FACT tables handled separately (with partition suffix)
    if (tableName.indexOf('FACT_') === 0) continue;

    var sheet = ensureTab_(tableName);
    ensureHeaders_(sheet, SCHEMAS[tableName]);
  }

  // ── FACT table partitions (current period) ───────────────
  log_('─────────────────────────────────────────');
  log_('FACT partitions for period: ' + period);
  log_('─────────────────────────────────────────');

  for (var j = 0; j < FACT_TABLE_NAMES.length; j++) {
    var factTable  = FACT_TABLE_NAMES[j];
    var tabName    = factTable + '|' + period;
    var factSheet  = ensureTab_(tabName);
    ensureHeaders_(factSheet, SCHEMAS[factTable]);
  }

  // ── Flat FACT tables (no period suffix — not monthly partitioned) ──
  log_('─────────────────────────────────────────');
  log_('Flat FACT tables (non-partitioned)');
  log_('─────────────────────────────────────────');

  for (var k = 0; k < FLAT_FACT_TABLE_NAMES.length; k++) {
    var flatTable = FLAT_FACT_TABLE_NAMES[k];
    var flatSheet = ensureTab_(flatTable);
    ensureHeaders_(flatSheet, SCHEMAS[flatTable]);
  }

  log_('Schema setup complete.');
}

// ============================================================
// PHASE 2: SEED DATA
// Inserts required reference rows that must exist before
// the system can process its first job.
// ============================================================

/**
 * Seeds DIM_SEQUENCE_COUNTERS with the JOB_NUMBER counter
 * if it doesn't already exist.
 */
function seedSequenceCounters_() {
  log_('Seeding DIM_SEQUENCE_COUNTERS…');
  var sheet = getTab_('DIM_SEQUENCE_COUNTERS');
  if (!sheet) {
    log_('  ⚠️  DIM_SEQUENCE_COUNTERS tab not found — run schema setup first.');
    return;
  }

  // Check if JOB_NUMBER row already exists
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var existing = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < existing.length; i++) {
      if (existing[i][0] === 'JOB_NUMBER') {
        log_('  ✅ JOB_NUMBER counter already exists (current_value = ' +
             sheet.getRange(i + 2, 2).getValue() + ')');
        return;
      }
    }
  }

  // Insert seed row
  sheet.appendRow(['JOB_NUMBER', 0, new Date().toISOString()]);
  log_('  ➕ JOB_NUMBER counter seeded at 0');
}

/**
 * Seeds _SYS_VERSION with the current system version.
 */
function seedVersion_() {
  log_('Seeding _SYS_VERSION…');
  var sheet = getTab_('_SYS_VERSION');
  if (!sheet) {
    log_('  ⚠️  _SYS_VERSION tab not found — run schema setup first.');
    return;
  }

  var version = typeof Config !== 'undefined' ? Config.VERSION : '3.0.0';
  sheet.appendRow([
    version,
    new Date().toISOString(),
    Session.getActiveUser().getEmail(),
    'Initial setup via SetupScript.gs'
  ]);
  log_('  ➕ Version ' + version + ' recorded');
}

/**
 * Seeds DIM_CLIENT_INTAKE_CONFIG with the SBS column mapping.
 * Idempotent — skips rows where client_code + source_column + target_field
 * already exists. Safe to re-run after adding new clients.
 */
function seedClientIntakeConfig_() {
  log_('Seeding DIM_CLIENT_INTAKE_CONFIG (SBS)…');
  var sheet = getTab_('DIM_CLIENT_INTAKE_CONFIG');
  if (!sheet) {
    log_('  ⚠️  DIM_CLIENT_INTAKE_CONFIG tab not found — run schema setup first.');
    return;
  }

  // SBS mapping rows.
  // Columns: client_code, source_column, target_field, transform,
  //          required, sort_order, fixed_value, notes
  //
  // Rows with blank source_column are fixed injections — value comes from fixed_value.
  // Multiple rows with the same target_field (e.g. 'notes') are joined with ' | '
  // in sort_order sequence.
  var SBS_ROWS = [
    ['SBS', '',              'client_code',   '',          'TRUE',  0, 'SBS',  'Fixed — BLC client code for all SBS jobs'],
    ['SBS', '',              'quantity',      '',          'TRUE',  0, '1',   'Fixed — each SBS sheet row = 1 job'],
    ['SBS', 'Job #',         'client_job_ref','TRIM',      'TRUE',  1, '',    'SBS reference number stored for cross-referencing'],
    ['SBS', 'Due Date',      'target_date',   'DATE_ISO',  'FALSE', 2, '',    'MM/DD/YYYY → YYYY-MM-DD'],
    ['SBS', 'Notes',         'job_type',      'UPPERCASE', 'TRUE',  3, '',    'Submittal badge → SUBMITTAL'],
    ['SBS', 'Product',       'product_code',  'UPPERCASE', 'TRUE',  4, '',    'Roof → ROOF, Floor → FLOOR'],
    ['SBS', 'Design/Estimator', 'designer_name', 'TRIM',    'FALSE', 5, '',    'Designer display name — resolved to allocated_to via DIM_STAFF_ROSTER'],
    ['SBS', 'Job Name',      'notes',         'TRIM',      'FALSE', 6, '',    'Primary job description'],
    ['SBS', 'Customer',      'notes',         'TRIM',      'FALSE', 7, '',    'SBS customer/division — appended to notes'],
    ['SBS', 'Model',         'notes',         'TRIM',      'FALSE', 8, '',    'House model — appended to notes']
  ];

  // Build a set of existing (client_code|source_column|target_field) keys
  var existing = {};
  var lastRow  = sheet.getLastRow();
  if (lastRow > 1) {
    var data = sheet.getRange(2, 1, lastRow - 1, 3).getValues(); // cols: client_code, source_column, target_field
    for (var i = 0; i < data.length; i++) {
      var key = data[i][0] + '|' + data[i][1] + '|' + data[i][2];
      existing[key] = true;
    }
  }

  var inserted = 0;
  for (var j = 0; j < SBS_ROWS.length; j++) {
    var row = SBS_ROWS[j];
    var rowKey = row[0] + '|' + row[1] + '|' + row[2];
    if (existing[rowKey]) {
      log_('  ✅ EXISTS   ' + rowKey);
    } else {
      sheet.appendRow(row);
      log_('  ➕ SEEDED   ' + rowKey);
      inserted++;
    }
  }

  log_('  SBS config: ' + inserted + ' rows added (' + (SBS_ROWS.length - inserted) + ' already existed)');
}

/**
 * Seeds REF_ACCOUNT_DESIGNER_MAP with the official account team.
 * Derived from DIM_STAFF_ROSTER + Assigned_Clients column (Apr 2026 snapshot).
 * Safe to re-run — skips rows that already exist.
 *
 * Roles: DESIGNER = delivers work + receives client feedback
 *        SUPERVISOR = PM/leadership oversight (excluded from feedback forms)
 *        QC = QC reviewer (excluded from feedback forms)
 *
 * client_code must match DIM_CLIENT_MASTER exactly.
 * Verify ALBERTA-TRUSS matches your DIM_CLIENT_MASTER entry for Alberta Truss.
 */
function seedAccountDesignerMap_() {
  log_('Seeding REF_ACCOUNT_DESIGNER_MAP…');
  var sheet = getTab_('REF_ACCOUNT_DESIGNER_MAP');
  if (!sheet) {
    log_('  ⚠️  REF_ACCOUNT_DESIGNER_MAP tab not found — run runSetupSchemas() first.');
    return;
  }

  // Columns: client_code, designer_code, role, assigned_from_date, assigned_to_date, notes
  var DEFAULT_FROM = '2025-01-01';
  var ROWS = [
    // ── SBS ──────────────────────────────────────────────────────────────────
    ['SBS', 'SGO',   'DESIGNER',   DEFAULT_FROM, '', 'PM on SBS — visible in assignment dropdown'],
    ['SBS', 'BCH',   'DESIGNER',   DEFAULT_FROM, '', 'Team Lead'],
    ['SBS', 'SDA',   'DESIGNER',   DEFAULT_FROM, '', 'Team Lead'],
    ['SBS', 'SVN',   'DESIGNER',   DEFAULT_FROM, '', 'Team Lead'],
    ['SBS', 'PBG',   'DESIGNER',   DEFAULT_FROM, '', 'Team Lead'],
    ['SBS', 'JYS',   'DESIGNER',   DEFAULT_FROM, '', 'Senior Designer'],
    ['SBS', 'DBG',   'DESIGNER',   DEFAULT_FROM, '', 'Senior Designer'],
    ['SBS', 'BIT',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],
    ['SBS', 'ABB',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],
    ['SBS', 'SYR',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],
    ['SBS', 'BSG',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],
    ['SBS', 'RKU',   'QC',         DEFAULT_FROM, '', 'QC Reviewer'],

    // ── NORSPAN-MB ────────────────────────────────────────────────────────────
    ['NORSPAN-MB', 'SGO',   'SUPERVISOR', DEFAULT_FROM, '', 'PM'],
    ['NORSPAN-MB', 'BCH',   'DESIGNER',   DEFAULT_FROM, '', 'Team Lead'],
    ['NORSPAN-MB', 'VKV',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],
    ['NORSPAN-MB', 'RKG',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],

    // ── TITAN ─────────────────────────────────────────────────────────────────
    ['TITAN', 'SGO',   'SUPERVISOR', DEFAULT_FROM, '', 'PM'],
    ['TITAN', 'PBG',   'DESIGNER',   DEFAULT_FROM, '', 'Team Lead'],
    ['TITAN', 'PRS',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],
    ['TITAN', 'NMM',   'DESIGNER',   DEFAULT_FROM, '', 'Designer'],

    // ── MATIX-SK ──────────────────────────────────────────────────────────────
    ['MATIX-SK', 'SGO',   'SUPERVISOR', DEFAULT_FROM, '', 'PM'],
    ['MATIX-SK', 'DBG',   'DESIGNER',   DEFAULT_FROM, '', 'Senior Designer'],
    ['MATIX-SK', 'DBS',   'DESIGNER',   DEFAULT_FROM, '', 'Senior Designer'],

    // ── NELSON ────────────────────────────────────────────────────────────────
    ['NELSON', 'DBS',   'DESIGNER',   DEFAULT_FROM,  '', 'Senior Designer'],
    ['NELSON', 'AR001', 'DESIGNER',   '2026-03-12',  '', 'Onboarded 2026-03-12'],

    // ── ALBERTA TRUSS ────────────────────────────────────────────────────────
    ['ALBERTA TRUSS', 'PRS', 'DESIGNER', DEFAULT_FROM, '', 'Designer'],
    ['ALBERTA TRUSS', 'DBS', 'DESIGNER', DEFAULT_FROM, '', 'Senior Designer']
  ];

  // Build set of existing client_code|designer_code keys to skip duplicates
  var existing = {};
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var data = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    for (var i = 0; i < data.length; i++) {
      existing[data[i][0] + '|' + data[i][1]] = true;
    }
  }

  var inserted = 0;
  for (var j = 0; j < ROWS.length; j++) {
    var row = ROWS[j];
    var key = row[0] + '|' + row[1];
    if (existing[key]) {
      log_('  ✅ EXISTS   ' + key);
    } else {
      sheet.appendRow(row);
      log_('  ➕ SEEDED   ' + key);
      inserted++;
    }
  }

  log_('  Account-designer map: ' + inserted + ' rows added (' + (ROWS.length - inserted) + ' already existed)');
}

/**
 * Seeds DIM_STAFF_ROSTER with active staff (Apr 2026 snapshot).
 * Inactive staff (Active=No) are included with active='FALSE' and effective_to='2025-12-31'.
 * Safe to re-run — skips person_codes that already exist.
 *
 * Columns (14): person_code, name, email, role, supervisor_code, pm_code,
 *               pay_currency, pay_design, pay_qc, bonus_eligible,
 *               active, effective_from, effective_to, display_name
 */
function seedDimStaffRoster_() {
  log_('Seeding DIM_STAFF_ROSTER…');
  var sheet = getTab_('DIM_STAFF_ROSTER');
  if (!sheet) {
    log_('  ⚠️  DIM_STAFF_ROSTER tab not found — run runSetupSchemas() first.');
    return;
  }

  // Columns: person_code, name, email, role, supervisor_code, pm_code,
  //          pay_currency, pay_design, pay_qc, bonus_eligible, active, effective_from, effective_to, display_name
  // All rates in INR. Inactive staff: active='FALSE', effective_to='2025-12-31'.
  // pm_code=SGO for all (Sarty Gosh is PM on all accounts).
  // display_name: informal ops name — leave blank until populated via sheet directly.
  var STAFF = [
    // Active (14 values each — display_name blank at position 13)
    ['SGO',  'Sarty Gosh',        'sarthakaespl@gmail.com',           'PM',          '',    'SGO', 'INR', 500, 500, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['BCH',  'Bharath Charles',   'bharathchunarkar121@gmail.com',     'TEAM_LEAD',   'SGO', 'SGO', 'INR', 400, 400, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['SDA',  'Samar Kumar Das',   'samar.das1995@gmail.com',           'TEAM_LEAD',   'SGO', 'SGO', 'INR', 350, 350, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['SVN',  'Savvy Nath',        'subonath2018@gmail.com',            'TEAM_LEAD',   'SDA', 'SGO', 'INR', 300, 300, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['PBG',  'Pabitra Gosh',      'pabitra8846@gmail.com',             'TEAM_LEAD',   'SDA', 'SGO', 'INR', 300, 300, 'TRUE',  'TRUE',  '2025-01-01', '', 'Pabby'],
    ['JYS',  'Joy Sarkar',        'joysarkar21.1143@gmail.com',        'DESIGNER',    '',    'SGO', 'INR', 350, 350, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['DBG',  'Debby Gosh',        'debiaespl@gmail.com',               'DESIGNER',    'SGO', 'SGO', 'INR', 450, 450, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['DBS',  'Deb Sen',           'Debnathsen9831@gmail.com',          'DESIGNER',    'SGO', 'SGO', 'INR', 300, 300, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['RKU',  'Raj Kumar',         'rky9133@gmail.com',                 'QC_REVIEWER', 'BCH', 'SGO', 'INR', 350, 350, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['PRS',  'Priyanka S',        'priyanka.santra613@gmail.com',      'DESIGNER',    'PBG', 'SGO', 'INR', 250, 250, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['ABB',  'Abhijit Bera',      'abhijitshilpamandira@gmail.com',    'DESIGNER',    'SVN', 'SGO', 'INR', 300, 300, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['SYR',  'Sayan Roy',         'sr5062407@gmail.com',               'DESIGNER',    'BCH', 'SGO', 'INR', 250, 250, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['BSG',  'Banik Sagar',       'sagarbanik77@gmail.com',            'DESIGNER',    'SDA', 'SGO', 'INR', 300, 300, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['VKV',  'Vani KV',           'kolimivani@gmail.com',              'DESIGNER',    'BCH', 'SGO', 'INR', 250, 250, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['RKG',  'RaviKumar Gummadi', 'ravigummadi12@gmail.com',           'DESIGNER',    'BCH', 'SGO', 'INR', 250, 250, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['NMM',  'Nitesh Mishra',     'nitishrickybahl.nrb@gmail.com',     'DESIGNER',    'PBG', 'SGO', 'INR', 250, 250, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    ['AR001','Abhisek Rit',       'abhisek.architect@gmail.com',       'DESIGNER',    'SGO', 'SGO', 'INR', 350, 350, 'TRUE',  'TRUE',  '2026-03-12', '', ''],
    ['BIT',  'Bittu Dalui',       'bittudalui2002@gmail.com',          'DESIGNER',    'SVN', 'SGO', 'INR', 250, 250, 'TRUE',  'TRUE',  '2025-01-01', '', ''],
    // Inactive (active='FALSE', effective_to='2025-12-31')
    ['SKR',  'Sai Kris',          'sai.kris@bluelotuscanada.ca',       'DESIGNER',    '',    'SGO', 'INR', 250, 250, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', ''],
    ['SMB',  'Sammy Banerjee',    'sammy@bluelotuscanada.ca',          'DESIGNER',    '',    'SGO', 'INR', 450, 450, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', ''],
    ['SUB',  'Suman Bera',        's.bera@bluelotuscanada.ca',         'DESIGNER',    '',    'SGO', 'INR', 250, 250, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', ''],
    ['SUB2', 'Sunit Barui',       's.barui@bluelotuscanada.ca',        'DESIGNER',    '',    'SGO', 'INR', 250, 250, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', ''],
    ['RUD',  'Rupa Das',          'rupa.das@bluelotuscanada.ca',       'DESIGNER',    '',    'SGO', 'INR', 250, 250, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', ''],
    ['PRG',  'Pritam Gosh',       'pritam@bluelotuscanada.ca',         'DESIGNER',    '',    'SGO', 'INR', 250, 250, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', ''],
    ['AVM',  'Ashok Vemuri',      'ashok.allpoints@gmail.com',         'DESIGNER',    '',    'SGO', 'INR', 250, 250, 'FALSE', 'FALSE', '2025-01-01', '2025-12-31', '']
  ];

  var existing = {};
  var lastRow  = sheet.getLastRow();
  if (lastRow > 1) {
    var data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < data.length; i++) {
      existing[String(data[i][0])] = true;
    }
  }

  var inserted = 0;
  for (var j = 0; j < STAFF.length; j++) {
    var row = STAFF[j];
    if (existing[row[0]]) {
      log_('  ✅ EXISTS   ' + row[0] + ' (' + row[1] + ')');
    } else {
      sheet.appendRow(row);
      log_('  ➕ SEEDED   ' + row[0] + ' (' + row[1] + ')');
      inserted++;
    }
  }
  log_('  Staff roster: ' + inserted + ' rows added (' + (STAFF.length - inserted) + ' already existed)');
}

/**
 * Clears ALL data rows from DIM_STAFF_ROSTER and re-seeds with correct 14-column data.
 * Use this to fix column misalignment caused by earlier seeds that were missing the
 * `active` or `display_name` column. Safe — DIM_STAFF_ROSTER is a dimension table, not a FACT table.
 */
function resetAndReseedStaffRoster() {
  var sheet = getTab_('DIM_STAFF_ROSTER');
  if (!sheet) {
    log_('  ⚠️  DIM_STAFF_ROSTER not found — run runSetupSchemas() first.');
    return;
  }
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.deleteRows(2, lastRow - 1);
    log_('  Cleared ' + (lastRow - 1) + ' existing rows from DIM_STAFF_ROSTER');
  }
  seedDimStaffRoster_();
  log_('  resetAndReseedStaffRoster complete — run diagnoseStaffRoster() to verify.');
}

/**
 * Seeds DIM_CLIENT_MASTER with the 6 active clients (Apr 2026 snapshot).
 * Safe to re-run — skips client_codes that already exist.
 *
 * ⚠️  Missing contact emails: SBS, TITAN, MATIX-SK, NORSPAN-MB.
 *     Add these manually in the sheet before the first feedback run.
 * ⚠️  ALBERTA TRUSS email 'bobs@albertatruss' looks incomplete — verify domain.
 */
function seedClientMaster_() {
  log_('Seeding DIM_CLIENT_MASTER…');
  var sheet = getTab_('DIM_CLIENT_MASTER');
  if (!sheet) {
    log_('  ⚠️  DIM_CLIENT_MASTER tab not found — run runSetupSchemas() first.');
    return;
  }

  // Columns: client_code, client_name, contact_name, contact_email, currency, active, effective_from, effective_to, notes
  var CLIENTS = [
    ['SBS',          'SBS',               'Al',          'aguerra@structuralbuildingsolutions.com', 'USD', 'TRUE',  '2025-01-01', '', '350 Burbank Road, Oldsmar, FL 34677 | Alvaro Guerra | Net 15 | No GST'],
    ['TITAN',        'TITAN',             'Joel',        'joel@titanmanufacturing.ca',              'CAD', 'TRUE',  '2025-01-01', '', 'Alberton, ON | Net 15 | GST applicable'],
    ['MATIX-SK',     'MATIX',             'Miles',       'miles@norspantruss.com',                  'CAD', 'TRUE',  '2025-01-01', '', '5 Cory Place, Martensville, SK | Net 15 | GST applicable'],
    ['NORSPAN-MB',   'NORSPAN',           '',            '',                                        'CAD', 'TRUE',  '2025-01-01', '', '4987 Portage Avenue West, Headingley, MB R4H 1C7 | Net 15 | GST applicable'],
    ['NELSON',       'Nelson Lumber Ltd.','Jackson',     'jstelte@nlc.ca',                         'CAD', 'TRUE',  '2025-01-01', '', '12727 St. Albert Trail, Edmonton, AB T5L 4H5 | Jackson Stelte | Net 15 | GST applicable'],
    ['ALBERTA TRUSS','Alberta Truss',     'Bob',         'bobs@albertatruss.com',                  'CAD', 'TRUE',  '2026-03-16', '', '2140 Railway Street NW Edmonton, AB T6P 1X3 | Bob Schneider | 587-686-0975 | Net 15 | GST applicable']
  ];

  var existing = {};
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < data.length; i++) {
      existing[data[i][0]] = true;
    }
  }

  var inserted = 0;
  for (var j = 0; j < CLIENTS.length; j++) {
    var row = CLIENTS[j];
    if (existing[row[0]]) {
      log_('  ✅ EXISTS   ' + row[0]);
    } else {
      sheet.appendRow(row);
      log_('  ➕ SEEDED   ' + row[0] + ' (' + row[1] + ')');
      inserted++;
    }
  }
  log_('  Client master: ' + inserted + ' rows added (' + (CLIENTS.length - inserted) + ' already existed)');
}

/**
 * Patches DIM_CLIENT_MASTER: adds contact_name column header (if missing)
 * and updates contact details for known clients.
 * Safe to re-run.
 */
function patchClientMaster() {
  var sheet   = getTab_('DIM_CLIENT_MASTER');
  if (!sheet) { log_('DIM_CLIENT_MASTER not found'); return; }

  // ── Ensure contact_name column exists after client_name ──────
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var contactNameCol = headers.indexOf('contact_name') + 1; // 1-based, 0 = not found

  if (contactNameCol === 0) {
    // Insert after client_name (col 2)
    sheet.insertColumnAfter(2);
    sheet.getRange(1, 3).setValue('contact_name');
    headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    contactNameCol = 3;
    log_('Added contact_name column at position 3');
  }

  var clientCodeCol  = headers.indexOf('client_code')  + 1;
  var contactEmailCol= headers.indexOf('contact_email') + 1;

  // Patch data: [client_code, contact_name, contact_email]
  var patches = [
    ['SBS',          'Al',   'aguerra@structuralbuildingsolutions.com'],
    ['TITAN',        'Joel', 'joel@titanmanufacturing.ca'],
    ['MATIX-SK',     'Miles','miles@norspantruss.com'],
    ['NELSON',       'Jackson', 'jstelte@nlc.ca'],
    ['ALBERTA TRUSS','Bob',  'bobs@albertatruss.com']
  ];

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { log_('No data rows'); return; }

  var codes = sheet.getRange(2, clientCodeCol, lastRow - 1, 1).getValues();

  for (var p = 0; p < patches.length; p++) {
    var patch = patches[p];
    for (var r = 0; r < codes.length; r++) {
      if (String(codes[r][0]).trim() === patch[0]) {
        var dataRow = r + 2; // +2: 1-based + header
        sheet.getRange(dataRow, contactNameCol).setValue(patch[1]);
        if (contactEmailCol > 0 && patch[2]) {
          sheet.getRange(dataRow, contactEmailCol).setValue(patch[2]);
        }
        log_('Patched ' + patch[0] + ': name=' + patch[1] + ', email=' + patch[2]);
        break;
      }
    }
  }
  log_('patchClientMaster complete');
}

/**
 * Seeds DIM_CLIENT_RATES with flat hourly rates for all 6 clients.
 * product_code blank = flat rate for all products.
 * Safe to re-run — skips existing client_code rows.
 */
function seedClientRates_() {
  log_('Seeding DIM_CLIENT_RATES…');
  var sheet = getTab_('DIM_CLIENT_RATES');
  if (!sheet) {
    log_('  ⚠️  DIM_CLIENT_RATES tab not found — run runSetupSchemas() first.');
    return;
  }

  // Columns: client_code, product_code, hourly_rate, currency, active, effective_from, effective_to, notes
  var RATES = [
    ['SBS',          '', 22.5, 'USD', 'TRUE', '2025-01-01', '', 'Flat rate — all products'],
    ['TITAN',        '', 25,   'CAD', 'TRUE', '2025-01-01', '', 'Flat rate — all products'],
    ['MATIX-SK',     '', 25,   'CAD', 'TRUE', '2025-01-01', '', 'Flat rate — all products'],
    ['NORSPAN-MB',   '', 25,   'CAD', 'TRUE', '2025-01-01', '', 'Flat rate — all products'],
    ['NELSON',       '', 25,   'CAD', 'TRUE', '2025-01-01', '', 'Flat rate — all products'],
    ['ALBERTA TRUSS','', 25,   'CAD', 'TRUE', '2026-03-16', '', 'Flat rate — all products']
  ];

  var existing = {};
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < data.length; i++) {
      existing[data[i][0]] = true;
    }
  }

  var inserted = 0;
  for (var j = 0; j < RATES.length; j++) {
    var row = RATES[j];
    if (existing[row[0]]) {
      log_('  ✅ EXISTS   ' + row[0]);
    } else {
      sheet.appendRow(row);
      log_('  ➕ SEEDED   ' + row[0] + ' @ ' + row[2] + ' ' + row[3]);
      inserted++;
    }
  }
  log_('  Client rates: ' + inserted + ' rows added (' + (RATES.length - inserted) + ' already existed)');
}

/**
 * Seeds all required reference data.
 * Safe to re-run — checks before inserting.
 */
function seedData_() {
  log_('─────────────────────────────────────────');
  log_('PHASE 2: Seed data');
  log_('─────────────────────────────────────────');

  seedSequenceCounters_();
  seedVersion_();
  seedDimStaffRoster_();
  seedClientMaster_();
  seedClientRates_();
  seedClientIntakeConfig_();
  seedAccountDesignerMap_();

  log_('Seed data complete.');
  log_('');
  log_('Next steps:');
  log_('  1. Add staff rows to DIM_STAFF_ROSTER');
  log_('  2. Add client rows to DIM_CLIENT_MASTER');
  log_('  3. Add product rates to DIM_PRODUCT_RATES');
  log_('  4. Update Config.gs SPREADSHEET_IDS.DEV with this spreadsheet\'s ID');
  log_('  5. Run Triggers.gs to set up time-based trigger');
}

// ============================================================
// PHASE 3: VERIFY
// Checks all expected tabs exist and reports status.
// ============================================================

/**
 * Verifies all required tabs exist. Logs ✅ or ❌ for each.
 * Does not create or modify anything.
 */
function runVerify() {
  log_('═════════════════════════════════════════');
  log_('BLC Nexus — Setup Verification');
  log_('═════════════════════════════════════════');

  var period   = currentPeriod_();
  var allPass  = true;

  // Static tables
  var tableNames = Object.keys(SCHEMAS);
  for (var i = 0; i < tableNames.length; i++) {
    var name = tableNames[i];
    if (name.indexOf('FACT_') === 0) continue;
    if (getTab_(name)) {
      log_('✅  ' + name);
    } else {
      log_('❌  ' + name + '  ← MISSING');
      allPass = false;
    }
  }

  // FACT partitions
  for (var j = 0; j < FACT_TABLE_NAMES.length; j++) {
    var tabName = FACT_TABLE_NAMES[j] + '|' + period;
    if (getTab_(tabName)) {
      log_('✅  ' + tabName);
    } else {
      log_('❌  ' + tabName + '  ← MISSING');
      allPass = false;
    }
  }

  // Flat FACT tables (non-partitioned — FLAT_FACT_TABLE_NAMES)
  for (var k = 0; k < FLAT_FACT_TABLE_NAMES.length; k++) {
    var flatName = FLAT_FACT_TABLE_NAMES[k];
    if (getTab_(flatName)) {
      log_('✅  ' + flatName);
    } else {
      log_('❌  ' + flatName + '  ← MISSING (run createFlatFactSheets())');
      allPass = false;
    }
  }

  // Sequence counter
  var seqSheet = getTab_('DIM_SEQUENCE_COUNTERS');
  if (seqSheet && seqSheet.getLastRow() > 1) {
    log_('✅  JOB_NUMBER sequence counter seeded');
  } else {
    log_('❌  JOB_NUMBER sequence counter missing  ← run runSetupSeedData()');
    allPass = false;
  }

  log_('─────────────────────────────────────────');
  log_(allPass ? '✅ All checks passed — system ready.' : '❌ Issues found — run runSetup() to fix.');
  log_('═════════════════════════════════════════');
}

// ============================================================
// PUBLIC ENTRY POINTS
// These are the functions visible in the Apps Script editor.
// ============================================================

/**
 * FULL SETUP — run this on first deployment.
 * Creates all sheet tabs, writes headers, seeds reference data.
 * Safe to re-run at any time.
 */
function runSetup() {
  log_('═════════════════════════════════════════');
  log_('BLC Nexus V' +
       (typeof Config !== 'undefined' ? Config.VERSION : '3.0.0') +
       ' — Full Setup');
  log_('Spreadsheet: ' + SpreadsheetApp.getActiveSpreadsheet().getName());
  log_('Run by: ' + Session.getActiveUser().getEmail());
  log_('═════════════════════════════════════════');

  setupSchemas_();
  seedData_();

  log_('═════════════════════════════════════════');
  log_('Setup complete. Run runVerify() to confirm.');
  log_('═════════════════════════════════════════');
}

/**
 * SCHEMAS ONLY — creates tabs and headers without touching data.
 * Use after adding a new table to SCHEMAS.
 */
function runSetupSchemas() {
  log_('═════════════════════════════════════════');
  log_('BLC Nexus — Schema Setup Only');
  log_('═════════════════════════════════════════');
  setupSchemas_();
  log_('Done.');
}

/**
 * SEED DATA ONLY — inserts reference rows without touching tabs.
 * Use if schemas already exist but seed data is missing.
 */
function runSetupSeedData() {
  log_('═════════════════════════════════════════');
  log_('BLC Nexus — Seed Data Only');
  log_('═════════════════════════════════════════');
  seedData_();
  log_('Done.');
}

/**
 * FORCE-FIX HEADERS — rewrites row 1 on all tables to match the
 * current SCHEMAS definition. Use when a sheet existed before setup
 * ran and has wrong/old column headers.
 *
 * SAFE: only overwrites row 1. Data rows (row 2+) are untouched.
 * Run runVerify() afterwards to confirm.
 */
function runFixHeaders() {
  log_('═════════════════════════════════════════');
  log_('BLC Nexus — Force Fix Headers');
  log_('═════════════════════════════════════════');

  var period = currentPeriod_();

  // Fix all non-FACT tables
  var tableNames = Object.keys(SCHEMAS);
  for (var i = 0; i < tableNames.length; i++) {
    var tableName = tableNames[i];
    if (tableName.indexOf('FACT_') === 0) continue;

    var sheet = getTab_(tableName);
    if (!sheet) {
      log_('  ⚠️  MISSING: ' + tableName + ' — run runSetupSchemas() first');
      continue;
    }
    applyHeaders_(sheet, SCHEMAS[tableName]);
    log_('  ✅ FIXED: ' + tableName);
  }

  // Fix FACT partition tabs for current period
  for (var j = 0; j < FACT_TABLE_NAMES.length; j++) {
    var tabName   = FACT_TABLE_NAMES[j] + '|' + period;
    var factSheet = getTab_(tabName);
    if (!factSheet) {
      log_('  ⚠️  MISSING: ' + tabName + ' — run runSetupSchemas() first');
      continue;
    }
    applyHeaders_(factSheet, SCHEMAS[FACT_TABLE_NAMES[j]]);
    log_('  ✅ FIXED: ' + tabName);
  }

  // Fix flat FACT tabs
  for (var k = 0; k < FLAT_FACT_TABLE_NAMES.length; k++) {
    var flatSheet = getTab_(FLAT_FACT_TABLE_NAMES[k]);
    if (!flatSheet) {
      log_('  ⚠️  MISSING: ' + FLAT_FACT_TABLE_NAMES[k] + ' — run createFlatFactSheets() first');
      continue;
    }
    applyHeaders_(flatSheet, SCHEMAS[FLAT_FACT_TABLE_NAMES[k]]);
    log_('  ✅ FIXED: ' + FLAT_FACT_TABLE_NAMES[k]);
  }

  log_('Header fix complete. Run runVerify() to confirm.');
  log_('═════════════════════════════════════════');
}

/**
 * Creates FACT_CLIENT_FEEDBACK and FACT_PERFORMANCE_RATINGS as plain
 * (non-partitioned) sheet tabs. Safe to run on an existing spreadsheet.
 * Run this once if these tabs are missing.
 */
function createFlatFactSheets() {
  log_('═════════════════════════════════════════');
  log_('Creating flat FACT sheets');
  log_('═════════════════════════════════════════');
  for (var k = 0; k < FLAT_FACT_TABLE_NAMES.length; k++) {
    var name  = FLAT_FACT_TABLE_NAMES[k];
    var sheet = ensureTab_(name);
    ensureHeaders_(sheet, SCHEMAS[name]);
    log_('  ✅ ' + name);
  }
  log_('Done. Run runVerify() to confirm.');
}

// ============================================================
// TAB CLEANUP — run from Apps Script editor
// ============================================================

/**
 * Audits the spreadsheet for tabs that are safe to delete or
 * should be reviewed. Deletes only confirmed-junk tabs.
 * Does NOT delete FACT data or migration audit trail.
 *
 * Run this, review the output, then confirm before proceeding.
 */
function runTabCleanupAudit() {
  var ss     = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();

  // Confirmed junk — safe to delete without checking row count
  var JUNK_TABS = [
    'Sheet1',
    'FACT_WORK_LOGS|2001-06',   // typo from BATCH-004 bug (wrong year)
    'FACT_WORK_LOGS|2028-02',   // impossible future date — migration artifact
  ];
  // Also delete any 'Form Responses N' tabs (Google Forms legacy — R1: no Forms)
  var deleted = [], checked = [], kept = [];

  for (var i = 0; i < sheets.length; i++) {
    var name  = sheets[i].getName();
    var nRows = Math.max(0, sheets[i].getLastRow() - 1); // exclude header

    // Form Responses tabs — linked to Google Forms, cannot delete programmatically.
    // Manual step: open each Form → Responses tab → unlink spreadsheet, then re-run.
    if (/^Form Responses/.test(name)) {
      checked.push(name + ' ← MANUAL: unlink form in Google Forms UI first, then re-run');
      continue;
    }

    // Confirmed junk tabs
    if (JUNK_TABS.indexOf(name) >= 0) {
      try {
        ss.deleteSheet(sheets[i]);
        deleted.push(name + ' (' + nRows + ' rows)');
      } catch (e) {
        checked.push(name + ' ← DELETE FAILED: ' + e.message);
      }
      continue;
    }

    // Pre-2026 FACT_JOB_EVENTS — report row count for manual decision
    if (/^FACT_JOB_EVENTS\|20(24|25)-/.test(name)) {
      checked.push(name + ': ' + nRows + ' rows' + (nRows === 0 ? ' ← SAFE TO DELETE' : ' ← HAS DATA, review before deleting'));
      continue;
    }

    // Migration tables — flag for future archiving
    if (/^MIGRATION_/.test(name)) {
      checked.push(name + ': ' + nRows + ' rows ← migration complete; archive after 3 months');
      continue;
    }

    kept.push(name);
  }

  console.log('=== TAB CLEANUP AUDIT ===');
  console.log('\nDELETED (' + deleted.length + '):');
  deleted.forEach(function(t) { console.log('  ✗ ' + t); });

  console.log('\nREVIEW NEEDED (' + checked.length + '):');
  checked.forEach(function(t) { console.log('  ? ' + t); });

  console.log('\nKEPT (' + kept.length + '):');
  kept.forEach(function(t) { console.log('  ✓ ' + t); });

  console.log('\nTotal tabs remaining: ' + (kept.length + checked.length));
}

/**
 * Installs a nightly time-based trigger for ReportingEngine.
 * Run ONCE from Apps Script editor. CEO only.
 * Removes any existing refreshDashboardSystem trigger first to avoid duplicates.
 * Trigger fires between 2–3am daily.
 */
function installReportingTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'refreshDashboardSystem') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('refreshDashboardSystem')
    .timeBased()
    .everyDays(1)
    .atHour(2)
    .create();
  Logger.info('REPORTING_TRIGGER_INSTALLED', { module: 'SetupScript' });
}

// ============================================================
// TimesheetConfirmationTest.gs — BLC Nexus DEV test suite
// src/setup/TimesheetConfirmationTest.gs
//
// Priority 1 step 8 (2026-12-10). DEV ONLY (R10). Synthetic identities
// only: TH_DESIGNER_EMAIL (DS1), TH_HR_EMAIL (THR), TH_CEO_EMAIL (TCEO),
// TH_PM_EMAIL (TPM), TH_CLIENT_CODE (TEST-CLIENT).
//
// Runs through the real path: IntakeService → STG_PROCESSING_QUEUE →
// QueueProcessor → TimesheetConfirmationHandler → FACT_TIMESHEET_CONFIRMATIONS,
// and reads results back through TimesheetConfirmationEngine (T4).
//
// CLOSED-PERIOD TESTS NEED THE 16th OR LATER. Test hours are logged via the
// real WorkLogHandler, which writes to the CURRENT month's partition, so
// the only closed period the suite can create is this month's A half
// (work_date = the 2nd), which closes on the 16th. On the 1st–15th those
// tests are reported as NOT RUN and counted as a failure (Rule Y — never a
// silent skip). RBAC-denial and invalid-input tests run every day.
//
// RBAC denials are asserted directly (RBAC.hasPermission /
// TimesheetConfirmationHandler.resolveTarget), NOT by queueing a denied
// item — a denied queue item is retried and dead-lettered, leaving exactly
// the kind of test leftovers ProcessingQueueCleanup had to clear.
//
// Entry point: runTimesheetConfirmationTests()  (also V3 suite 14)
// ============================================================

var TSCT_MODULE = 'TimesheetConfirmationTest';

/** Current month's A half, e.g. '2026-12A' — the closed period the suite uses. */
function tsctPeriodId_() {
  return Identifiers.generateCurrentPeriodId() + 'A';
}

function tsctActor_(email) { return RBAC.resolveActor(email); }

// Shared write helper — guarded itself (R10.4), not just the runner.
function tsctSubmit_(formType, email, payload) {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  var r = IntakeService.processSubmission({ formType: formType, submitterEmail: email, payload: payload, source: 'TEST' });
  processQueueFresh_();
  return r;
}

function tsctRows_(periodId) {
  try {
    return DAL.readAll(Config.TABLES.FACT_TIMESHEET_CONFIRMATIONS,
                       { callerModule: TSCT_MODULE, periodId: TimesheetConfirmationEngine.partitionOf(periodId) })
              .filter(function (r) { return String(r.period_id) === periodId &&
                                            String(r.client_code).toUpperCase() === TH_CLIENT_CODE; });
  } catch (e) {
    if (e.code === 'SHEET_NOT_FOUND') return [];
    throw e;
  }
}

function tsctClient_(personCode, periodId) {
  var t = TimesheetConfirmationEngine.getDesignerTimesheet(personCode, periodId);
  return t.clients.filter(function (c) { return c.client_code === TH_CLIENT_CODE; })[0] || null;
}

// ── 1. RBAC denial (every day) ───────────────────────────────

function testTimesheetConfirm_rbacDenial() {
  var results = [], counters = { passed: 0, failed: 0 };
  try {
    var pm = tsctActor_(TH_PM_EMAIL), hr = tsctActor_(TH_HR_EMAIL), ceo = tsctActor_(TH_CEO_EMAIL),
        ds = tsctActor_(TH_DESIGNER_EMAIL);
    var threw = function (fn) { try { fn(); return false; } catch (e) { return true; } };

    assertH_(results, counters, 'DESIGNER has TIMESHEET_CONFIRM', RBAC.hasPermission(ds, RBAC.ACTIONS.TIMESHEET_CONFIRM));
    assertH_(results, counters, 'PM cannot act on behalf of DS1',
      threw(function () { TimesheetConfirmationHandler.resolveTarget(pm, TH_DESIGNER_CODE); }));
    assertH_(results, counters, 'DESIGNER cannot act on behalf of QC1',
      threw(function () { TimesheetConfirmationHandler.resolveTarget(ds, TH_QC_CODE); }));
    var hrT = TimesheetConfirmationHandler.resolveTarget(hr, TH_DESIGNER_CODE);
    assertH_(results, counters, 'HR may act on behalf (onBehalf=true)', hrT.onBehalf === true && hrT.personCode === TH_DESIGNER_CODE);
    assertH_(results, counters, 'DESIGNER/PM cannot Mark as Sent (TIMESHEET_GENERATE)',
      !RBAC.hasPermission(ds, RBAC.ACTIONS.TIMESHEET_GENERATE) && !RBAC.hasPermission(pm, RBAC.ACTIONS.TIMESHEET_GENERATE));
    assertH_(results, counters, 'Only CEO may unlock (HR/PM/DESIGNER denied)',
      RBAC.hasPermission(ceo, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT) &&
      !RBAC.hasPermission(hr, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT) &&
      !RBAC.hasPermission(pm, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT) &&
      !RBAC.hasPermission(ds, RBAC.ACTIONS.TIMESHEET_UNLOCK_SENT));
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testTimesheetConfirm_rbacDenial', results, counters);
  return counters;
}

// ── 2. Invalid input (every day) ─────────────────────────────

function testTimesheetConfirm_invalidPayload() {
  var results = [], counters = { passed: 0, failed: 0 };
  try {
    var openPeriod = Identifiers.generateCurrentPeriodId() + (new Date().getDate() <= 15 ? 'A' : 'B');
    var base = { person_code: TH_DESIGNER_CODE, client_code: TH_CLIENT_CODE, action: 'CONFIRMED', total_hours: 1, entries_hash: 'v1:00000000' };
    var v1 = TimesheetConfirmationEngine.validateSubmission(Object.assign({}, base, { period_id: openPeriod }));
    assertH_(results, counters, 'Open period rejected', !v1.valid && v1.errors.join().indexOf('not closed') !== -1, v1.errors.join(' | '));
    var v2 = TimesheetConfirmationEngine.validateSubmission(Object.assign({}, base, { period_id: '2026-13' }));
    assertH_(results, counters, 'Bad period format rejected', !v2.valid);
    var v3 = TimesheetConfirmationEngine.validateSubmission(Object.assign({}, base, { period_id: tsctPeriodId_(), action: 'DISPUTED' }));
    assertH_(results, counters, 'Dispute without notes rejected', v3.errors.join().indexOf('dispute_notes') !== -1, v3.errors.join(' | '));
    var v4 = TimesheetConfirmationEngine.validateSubmission(Object.assign({}, base, { period_id: tsctPeriodId_(), action: 'SENT_TO_CLIENT' }));
    assertH_(results, counters, 'SENT_TO_CLIENT is not a person action', v4.errors.join().indexOf('action must be') !== -1);
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testTimesheetConfirm_invalidPayload', results, counters);
  return counters;
}

// ── 3. Closed-period flow (16th or later) ────────────────────
// happy path, duplicate, stale hours, on-behalf dispute, reminder (DEV log
// only), Mark as Sent → LOCKED, CEO unlock.

function testTimesheetConfirm_closedPeriodFlow() {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  var results = [], counters = { passed: 0, failed: 0 };
  var pid = tsctPeriodId_();
  if (new Date().getDate() <= 15) {
    results.push('  NOT RUN: closed-period tests need the 16th or later (' + pid + ' is still open). Re-run on/after the 16th.');
    counters.failed++;
    printResultsH_('testTimesheetConfirm_closedPeriodFlow', results, counters);
    return counters;
  }
  try {
    // Self-heal: a crashed earlier run may have left TEST-CLIENT locked.
    if (TimesheetConfirmationEngine.getClientLock(TH_CLIENT_CODE, pid)) {
      tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CLIENT_UNLOCK, TH_CEO_EMAIL,
                  { period_id: pid, client_code: TH_CLIENT_CODE, reason: 'test self-heal' });
    }

    // Setup: fresh hours for DS1 on a TEST-CLIENT job, dated the 2nd (A half).
    var jn = thSetupInProgressJob_('tsc-flow');
    assertH_(results, counters, 'Setup: IN_PROGRESS job', !!jn);
    if (!jn) { printResultsH_('testTimesheetConfirm_closedPeriodFlow', results, counters); return counters; }
    var workDate = Identifiers.generateCurrentPeriodId() + '-02';
    tsctSubmit_(Config.FORM_TYPES.WORK_LOG, TH_DESIGNER_EMAIL,
                { job_number: jn, hours: 0.25, work_date: workDate, notes: 'TimesheetConfirmationTest' });

    var c = tsctClient_(TH_DESIGNER_CODE, pid);
    assertH_(results, counters, 'DS1 has TEST-CLIENT lines in ' + pid, !!c);
    if (!c) { printResultsH_('testTimesheetConfirm_closedPeriodFlow', results, counters); return counters; }
    assertH_(results, counters, 'New hours → PENDING', c.status === 'PENDING', c.status);

    // Reminder: DEV logs only — no email, no REMINDER_SENT row.
    var before = tsctRows_(pid).length;
    var rem = TimesheetConfirmationNotifier.sendManual(tsctActor_(TH_HR_EMAIL), pid, TH_DESIGNER_CODE);
    assertH_(results, counters, 'DEV reminder logged, not emailed',
      rem.sent.length === 0 && rem.dev_logged.indexOf(TH_DESIGNER_CODE) !== -1, JSON.stringify(rem));
    assertH_(results, counters, 'DEV reminder wrote no row', tsctRows_(pid).length === before);

    // Stale page: wrong total → rejected, nothing written.
    tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CONFIRM, TH_DESIGNER_EMAIL,
      { period_id: pid, client_code: TH_CLIENT_CODE, action: 'CONFIRMED', total_hours: c.total_hours + 1, entries_hash: c.entries_hash });
    assertH_(results, counters, 'Stale total rejected — no row', tsctRows_(pid).length === before);

    // Happy path: DS1 confirms own hours.
    tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CONFIRM, TH_DESIGNER_EMAIL,
      { period_id: pid, client_code: TH_CLIENT_CODE, action: 'CONFIRMED', total_hours: c.total_hours, entries_hash: c.entries_hash });
    var rows = tsctRows_(pid), last = rows[rows.length - 1];
    assertH_(results, counters, 'CONFIRMED row written', rows.length === before + 1 && last.action === 'CONFIRMED');
    assertH_(results, counters, 'Row: person=DS1, created_by=DS1, not on behalf',
      last.person_code === TH_DESIGNER_CODE && last.created_by === TH_DESIGNER_CODE &&
      String(last.confirmed_on_behalf).toUpperCase() === 'FALSE');
    assertH_(results, counters, 'Status CONFIRMED', tsctClient_(TH_DESIGNER_CODE, pid).status === 'CONFIRMED');

    // Duplicate: re-confirming unchanged lines writes nothing.
    tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CONFIRM, TH_DESIGNER_EMAIL,
      { period_id: pid, client_code: TH_CLIENT_CODE, action: 'CONFIRMED', total_hours: c.total_hours, entries_hash: c.entries_hash });
    assertH_(results, counters, 'Duplicate confirm → no new row', tsctRows_(pid).length === rows.length);

    // On behalf: HR disputes for DS1.
    tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CONFIRM, TH_HR_EMAIL,
      { period_id: pid, client_code: TH_CLIENT_CODE, person_code: TH_DESIGNER_CODE, action: 'DISPUTED',
        dispute_notes: 'TimesheetConfirmationTest on-behalf', total_hours: c.total_hours, entries_hash: c.entries_hash });
    rows = tsctRows_(pid); last = rows[rows.length - 1];
    assertH_(results, counters, 'On-behalf row: created_by=THR, confirmed_on_behalf=TRUE',
      last.action === 'DISPUTED' && last.person_code === TH_DESIGNER_CODE && last.created_by === 'THR' &&
      String(last.confirmed_on_behalf).toUpperCase() === 'TRUE');
    assertH_(results, counters, 'Status DISPUTED', tsctClient_(TH_DESIGNER_CODE, pid).status === 'DISPUTED');

    // Mark as Sent (HR) → LOCKED; CEO unlock → not locked.
    tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CLIENT_SENT, TH_HR_EMAIL, { period_id: pid, client_code: TH_CLIENT_CODE });
    var st = TimesheetConfirmationEngine.getConfirmationStatus(pid).clients
               .filter(function (x) { return x.client_code === TH_CLIENT_CODE; })[0];
    assertH_(results, counters, 'TEST-CLIENT LOCKED after Mark as Sent', st && st.state === 'LOCKED', st ? st.state : 'none');
    tsctSubmit_(Config.FORM_TYPES.TIMESHEET_CLIENT_UNLOCK, TH_CEO_EMAIL,
                { period_id: pid, client_code: TH_CLIENT_CODE, reason: 'TimesheetConfirmationTest' });
    assertH_(results, counters, 'CEO unlock → no longer LOCKED', !TimesheetConfirmationEngine.getClientLock(TH_CLIENT_CODE, pid));
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testTimesheetConfirm_closedPeriodFlow', results, counters);
  return counters;
}

/**
 * Runs the timesheet-confirmation DEV suite.
 * @returns {{ passed: number, failed: number }}
 */
function runTimesheetConfirmationTests() {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  console.log('');
  console.log('═══════════════════════════════════════════════════════');
  console.log('  TIMESHEET CONFIRMATION TEST SUITE');
  console.log('═══════════════════════════════════════════════════════');

  seedTestStaff();

  var suiteCounters = { passed: 0, failed: 0 };
  var tests = [
    testTimesheetConfirm_rbacDenial,
    testTimesheetConfirm_invalidPayload,
    testTimesheetConfirm_closedPeriodFlow
  ];
  for (var i = 0; i < tests.length; i++) {
    DAL._resetApiCallCount();
    var c = tests[i]();
    suiteCounters.passed += c.passed;
    suiteCounters.failed += c.failed;
  }
  console.log('');
  console.log('  TIMESHEET CONFIRMATION: ' + suiteCounters.passed + ' passed, ' + suiteCounters.failed + ' failed');

  thCleanupTestArtifacts_();
  return suiteCounters;
}

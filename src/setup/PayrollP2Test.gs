// ============================================================
// PayrollP2Test.gs — BLC Nexus DEV test suite
// src/setup/PayrollP2Test.gs
//
// Priority 2 step 12 (2026-12-10). DEV ONLY (R10). Synthetic identities
// only: TH_CEO_EMAIL (TCEO), TH_HR_EMAIL (THR), TH_PM_EMAIL (TPM),
// TH_DESIGNER_EMAIL (DS1).
//
// Covers (T1): RBAC denial, invalid input, duplicate submission, and the
// happy path IntakeService → queue → SupplementalHoursHandler /
// SupplementalHoursApprovalHandler → FACT_SUPPLEMENTAL_HOURS, then reads the
// result back through SupplementalHoursEngine and PayrollEngine's
// supplemental-pay calculation (read-only).
//
// DELIBERATELY NOT AUTOMATED: a real runPayrollRun / approveAllPayroll in
// DEV. They act on a whole month (every DEV person), send paystub emails and
// approval LOCKS the month — not something a repeatable test may do. Lock /
// unlock and the timesheet gate are exercised read-only here; the full
// run → confirm → approve → lock → unlock path is a manual DEV walkthrough.
//
// Leftovers: DS1 supplemental entries in the current month (approved ones
// would be paid if someone runs DEV payroll for this month — same class as
// the DS1 work-log hours other suites leave behind).
//
// Entry point: runPayrollP2Tests()  (also V3 suite 15)
// ============================================================

var P2T_MODULE = 'PayrollP2Test';

function p2tToday_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

// Shared write helper — guarded itself (R10.4), not just the runner.
function p2tSubmit_(formType, email, payload) {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  var r = IntakeService.processSubmission({ formType: formType, submitterEmail: email, payload: payload, source: 'TEST' });
  processQueueFresh_();
  return r;
}

/** Entries for DS1 in the current month whose notes carry this run's marker. */
function p2tEntries_(marker) {
  return SupplementalHoursEngine.getEntries(TH_PERIOD_ID).filter(function (e) {
    return e.person_code === TH_DESIGNER_CODE && e.notes.indexOf(marker) !== -1;
  });
}

// ── 1. RBAC denial ───────────────────────────────────────────

function testPayrollP2_rbac() {
  var results = [], counters = { passed: 0, failed: 0 };
  try {
    var ceo = RBAC.resolveActor(TH_CEO_EMAIL), hr = RBAC.resolveActor(TH_HR_EMAIL),
        pm = RBAC.resolveActor(TH_PM_EMAIL), ds = RBAC.resolveActor(TH_DESIGNER_EMAIL);
    var A = RBAC.ACTIONS, threw = function (fn) { try { fn(); return false; } catch (e) { return true; } };

    assertH_(results, counters, 'HR has PAYROLL_RUN + APPROVE_ALL_PAYROLL',
      RBAC.hasPermission(hr, A.PAYROLL_RUN) && RBAC.hasPermission(hr, A.APPROVE_ALL_PAYROLL));
    assertH_(results, counters, 'HR passes financial access for PAYROLL_RUN / APPROVE_ALL_PAYROLL',
      RBAC.hasFinancialAccess(hr, A.PAYROLL_RUN) && RBAC.hasFinancialAccess(hr, A.APPROVE_ALL_PAYROLL));
    assertH_(results, counters, 'HR still fails no-action financial access (CEO-only paths)', !RBAC.hasFinancialAccess(hr));
    assertH_(results, counters, 'HR lacks BONUS_COMMIT and PAYROLL_PERIOD_UNLOCK',
      !RBAC.hasPermission(hr, A.BONUS_COMMIT) && !RBAC.hasPermission(hr, A.PAYROLL_PERIOD_UNLOCK));
    assertH_(results, counters, 'CEO has PAYROLL_PERIOD_UNLOCK', RBAC.hasPermission(ceo, A.PAYROLL_PERIOD_UNLOCK));
    assertH_(results, counters, 'HR runBonusRun throws (BONUS_COMMIT)',
      threw(function () { PayrollEngine.runBonusRun(TH_HR_EMAIL, { periodId: TH_PERIOD_ID }); }));
    assertH_(results, counters, 'HR unlockPayrollPeriod throws',
      threw(function () { PayrollEngine.unlockPayrollPeriod(TH_HR_EMAIL, TH_PERIOD_ID, 'test'); }));
    assertH_(results, counters, 'PM cannot run or approve payroll',
      threw(function () { PayrollEngine.runPayrollRun(TH_PM_EMAIL, { periodId: TH_PERIOD_ID }); }) &&
      threw(function () { PayrollEngine.approveAllPayroll(TH_PM_EMAIL, TH_PERIOD_ID); }));
    assertH_(results, counters, 'Only CEO/HR approve supplemental hours; DESIGNER cannot submit',
      RBAC.hasPermission(ceo, A.SUPPLEMENTAL_HOURS_APPROVE) && RBAC.hasPermission(hr, A.SUPPLEMENTAL_HOURS_APPROVE) &&
      !RBAC.hasPermission(pm, A.SUPPLEMENTAL_HOURS_APPROVE) && !RBAC.hasPermission(ds, A.SUPPLEMENTAL_HOURS_SUBMIT));
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testPayrollP2_rbac', results, counters);
  return counters;
}

// ── 2. Invalid input ─────────────────────────────────────────

function testPayrollP2_invalidInput() {
  var results = [], counters = { passed: 0, failed: 0 };
  try {
    var base = { person_code: TH_DESIGNER_CODE, category: 'TRAINING', hours: 1, work_date: p2tToday_(), notes: 'x' };
    var bad = function (over) {
      return !SupplementalHoursEngine.validateSubmission(Object.assign({}, base, over), new Date(), {}).valid;
    };
    assertH_(results, counters, 'Baseline entry is valid',
      SupplementalHoursEngine.validateSubmission(base, new Date(), {}).valid);
    assertH_(results, counters, 'Unknown category rejected', bad({ category: 'OVERTIME' }));
    assertH_(results, counters, 'Zero hours rejected', bad({ hours: 0 }));
    assertH_(results, counters, 'Over 24 hours rejected', bad({ hours: 25 }));
    assertH_(results, counters, 'Future date rejected', bad({ work_date: '2099-01-02' }));
    assertH_(results, counters, 'Billable without client rejected', bad({ billable: true, client_code: '' }));
    assertH_(results, counters, 'Missing notes rejected', bad({ notes: '' }));
    var entry = { event_id: 'X', period_id: TH_PERIOD_ID, person_code: 'THR', status: 'PENDING_APPROVAL' };
    var v = SupplementalHoursEngine.validateDecision(entry, 'APPROVED', RBAC.resolveActor(TH_HR_EMAIL),
                                                     { lock: { locked: false }, calculated: {} });
    assertH_(results, counters, 'Approver cannot approve own hours', !v.valid, v.errors.join(' | '));
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testPayrollP2_invalidInput', results, counters);
  return counters;
}

// ── 3. Happy path + duplicate: submit → approve/reject → supplemental pay ──

function testPayrollP2_supplementalFlow() {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  var results = [], counters = { passed: 0, failed: 0 };
  try {
    if (PayrollPeriodState.getLock(TH_PERIOD_ID).locked) {
      results.push('  NOT RUN: DEV payroll for ' + TH_PERIOD_ID + ' is locked — CEO must unlock it first.');
      counters.failed++;
      printResultsH_('testPayrollP2_supplementalFlow', results, counters);
      return counters;
    }
    var marker = 'TEST-P2-' + new Date().getTime();
    var today = p2tToday_();

    // Submit two entries through the real queue (CEO may submit for anyone).
    p2tSubmit_(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_SUBMIT, TH_CEO_EMAIL, { entries: [
      { person_code: TH_DESIGNER_CODE, category: 'TRAINING', hours: 1.25, work_date: today, notes: marker + ' a' },
      { person_code: TH_DESIGNER_CODE, category: 'ADMIN',    hours: 0.5,  work_date: today, notes: marker + ' b' }
    ] });
    var entries = p2tEntries_(marker);
    assertH_(results, counters, 'Two PENDING_APPROVAL entries written',
      entries.length === 2 && entries.every(function (e) { return e.status === 'PENDING_APPROVAL'; }),
      'found ' + entries.length);

    // Duplicate: the same queue item handled twice writes once.
    var qi = { queue_id: 'TEST-P2-DUP-' + marker, payload_json: JSON.stringify({ entries: [
      { person_code: TH_DESIGNER_CODE, category: 'MISC', hours: 0.75, work_date: today, notes: marker + ' c' }] }) };
    var ceo = RBAC.resolveActor(TH_CEO_EMAIL);
    var r1 = SupplementalHoursHandler.handle(qi, ceo), r2 = SupplementalHoursHandler.handle(qi, ceo);
    entries = p2tEntries_(marker);
    assertH_(results, counters, 'Duplicate queue item → DUPLICATE, one row',
      r1.success && r2.status === 'DUPLICATE' && entries.length === 3, JSON.stringify(r2));

    // HR approves a + b, rejects c.
    var byNote = {};
    entries.forEach(function (e) { byNote[e.notes.slice(-1)] = e; });
    p2tSubmit_(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_DECISION, TH_HR_EMAIL, { decision: 'APPROVED', items: [
      { event_id: byNote.a.event_id, period_id: TH_PERIOD_ID }, { event_id: byNote.b.event_id, period_id: TH_PERIOD_ID }] });
    p2tSubmit_(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_DECISION, TH_HR_EMAIL, { decision: 'REJECTED', approval_notes: 'test',
      items: [{ event_id: byNote.c.event_id, period_id: TH_PERIOD_ID }] });
    var st = {};
    p2tEntries_(marker).forEach(function (e) { st[e.notes.slice(-1)] = e.status; });
    assertH_(results, counters, 'a, b APPROVED; c REJECTED',
      st.a === 'APPROVED' && st.b === 'APPROVED' && st.c === 'REJECTED', JSON.stringify(st));

    // PayrollEngine would pay a + b (not c) at DS1's design rate, INR.
    var ledger;
    try { ledger = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, { callerModule: P2T_MODULE, periodId: TH_PERIOD_ID }); }
    catch (e) { if (e.code !== 'SHEET_NOT_FOUND') throw e; ledger = []; }
    var ds1 = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: P2T_MODULE })
                 .filter(function (r) { return String(r.person_code).toUpperCase() === TH_DESIGNER_CODE; }).pop();
    var rate = parseFloat(ds1 && ds1.pay_design) || 0;
    var unpaid = PayrollEngine.unpaidSupplemental_(TH_PERIOD_ID, ledger, { DS1: { pay_design: rate } }).DS1 || { entry_ids: [] };
    var hasAB = unpaid.entry_ids.indexOf(byNote.a.event_id) !== -1 && unpaid.entry_ids.indexOf(byNote.b.event_id) !== -1;
    var noC   = unpaid.entry_ids.indexOf(byNote.c.event_id) === -1;
    assertH_(results, counters, 'Approved a + b are payable, rejected c is not', hasAB && noC);
    assertH_(results, counters, 'Pay = hours × pay_design (INR, no FX)',
      Math.abs(unpaid.pay - Math.round(unpaid.hours * rate * 100) / 100) < 0.005, unpaid.hours + 'h × ' + rate + ' = ' + unpaid.pay);
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testPayrollP2_supplementalFlow', results, counters);
  return counters;
}

// ── 4. Gate + lock, read-only ────────────────────────────────

function testPayrollP2_gateAndLock() {
  var results = [], counters = { passed: 0, failed: 0 };
  try {
    var g = PayrollEngine.checkTimesheetGate_(TH_PERIOD_ID, [TH_DESIGNER_CODE], { DS1: { name: 'Test Designer' } });
    assertH_(results, counters, 'Timesheet gate returns both halves and a verdict for DS1',
      g.halves.length === 2 && typeof g.ok === 'boolean' &&
      (g.ok || g.unconfirmed[0].person_code === TH_DESIGNER_CODE), JSON.stringify(g.unconfirmed));
    var far = '2099-12';
    assertH_(results, counters, 'A month with no ledger rows is not locked', !PayrollPeriodState.getLock(far).locked);
    var u = PayrollEngine.unlockPayrollPeriod(TH_CEO_EMAIL, far, 'test');
    assertH_(results, counters, 'CEO unlock of an unlocked month → ok:false, nothing written', u.ok === false, u.message);
    var bad = PayrollEngine.unlockPayrollPeriod(TH_CEO_EMAIL, '2099-13x', 'test');
    assertH_(results, counters, 'Malformed period rejected', bad.ok === false);
  } catch (e) { results.push('  FAIL: unexpected exception — ' + e.message); counters.failed++; }
  printResultsH_('testPayrollP2_gateAndLock', results, counters);
  return counters;
}

/**
 * Runs the Priority 2 payroll suite. DEV only.
 * @returns {{ passed: number, failed: number }}
 */
function runPayrollP2Tests() {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  seedTestStaff();
  var suiteCounters = { passed: 0, failed: 0 };
  [testPayrollP2_rbac, testPayrollP2_invalidInput, testPayrollP2_supplementalFlow, testPayrollP2_gateAndLock]
    .forEach(function (t) { var c = t(); suiteCounters.passed += c.passed; suiteCounters.failed += c.failed; });
  thCleanupTestArtifacts_();
  return suiteCounters;
}

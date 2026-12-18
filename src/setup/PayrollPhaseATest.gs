// ============================================================
// PayrollPhaseATest.gs — BLC Nexus DEV test suite
// src/setup/PayrollPhaseATest.gs
//
// P2 Phase A (2026-12-18). DEV ONLY (R10). Synthetic identities
// only: TH_CEO_EMAIL (TCEO), TH_HR_EMAIL (THR), TH_DESIGNER_EMAIL (DS1),
// TH_PM_EMAIL (TPM).
//
// Tests:
//   1. HR Approval Path — RBAC changes (Piece 3)
//      - HR_ACCOUNTING can pass enforcePermission for PAYROLL_RUN
//      - HR_ACCOUNTING can pass enforceFinancialAccess with PAYROLL_RUN action
//      - HR_ACCOUNTING can pass enforcePermission for APPROVE_ALL_PAYROLL
//      - DESIGNER/PM/TEAM_LEAD cannot pass PAYROLL_RUN
//      - PAYROLL_COMMIT stays CEO-only (HR denied)
//
//   2. Period Lock (Piece 4)
//      - isPeriodLocked returns false for unlocked period
//      - runPayrollRun rejects locked period with PERIOD_LOCKED error
//      - runBonusRun rejects locked period with PERIOD_LOCKED error
//      - unlockPayrollPeriod — CEO can unlock
//      - unlockPayrollPeriod — HR denied (RBAC)
//      - unlockPayrollPeriod — DESIGNER denied (RBAC)
//
// Entry point: runPayrollPhaseATests()  (also V3 suite 15)
// ============================================================

var PPA_MODULE = 'PayrollEngine';  // Use PayrollEngine as callerModule — DAL WRITE_PERMISSIONS requires it for FACT_PAYROLL_LEDGER

/** Synthetic period that won't collide with real data. */
var PPA_TEST_PERIOD = '2099-01';

function ppaActor_(email) { return RBAC.resolveActor(email); }

/** Returns true if fn() throws. */
function ppaThrows_(fn) {
  try { fn(); return false; } catch (e) { return true; }
}

/**
 * Write a fake PAYROLL_PERIOD_LOCKED row for testing.
 * @param {string} periodId
 * @param {string} actorEmail
 */
function ppaWriteLockRow_(periodId, actorEmail) {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  var actor = ppaActor_(actorEmail);
  DAL.ensurePartition(Config.TABLES.FACT_PAYROLL_LEDGER, periodId, PPA_MODULE);
  DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, {
    event_id:        Identifiers.generateId(),
    period_id:       periodId,
    event_type:      'PAYROLL_PERIOD_LOCKED',
    timestamp:       new Date().toISOString(),
    actor_code:      actor.personCode || '',
    actor_role:      actor.role       || '',
    person_code:     '',
    design_hours:    0,
    qc_hours:        0,
    design_pay:      0,
    qc_pay:          0,
    bonus_amount:    0,
    total_pay:       0,
    status:          'LOCKED',
    notes:           'Test lock row',
    idempotency_key: '',
    payload_json:    JSON.stringify({ test: true })
  }, { callerModule: PPA_MODULE, periodId: periodId });
}

/**
 * Clean up test lock/unlock rows from FACT_PAYROLL_LEDGER for the test period.
 */
function ppaCleanup_() {
  if (!Config.isDev()) return;
  try {
    var rows = DAL.readAll(Config.TABLES.FACT_PAYROLL_LEDGER, {
      callerModule: PPA_MODULE,
      periodId:     PPA_TEST_PERIOD
    });
    var testRows = rows.filter(function (r) {
      return String(r.period_id) === PPA_TEST_PERIOD;
    });
    if (testRows.length > 0) {
      // Void by writing an unlock so isPeriodLocked_ returns false for future runs
      DAL.appendRow(Config.TABLES.FACT_PAYROLL_LEDGER, {
        event_id:        Identifiers.generateId(),
        period_id:       PPA_TEST_PERIOD,
        event_type:      'PAYROLL_PERIOD_UNLOCKED',
        timestamp:       new Date().toISOString(),
        actor_code:      'TEST',
        actor_role:      'CEO',
        person_code:     '',
        design_hours:    0,
        qc_hours:        0,
        design_pay:      0,
        qc_pay:          0,
        bonus_amount:    0,
        total_pay:       0,
        status:          'UNLOCKED',
        notes:           'Test cleanup — unlock',
        idempotency_key: '',
        payload_json:    JSON.stringify({ cleanup: true })
      }, { callerModule: PPA_MODULE, periodId: PPA_TEST_PERIOD });
    }
  } catch (e) {
    if (e.code !== 'SHEET_NOT_FOUND') {
      console.log('PPA cleanup warning: ' + e.message);
    }
  }
}

// ── 1. HR Approval Path — RBAC tests ─────────────────────────

function testPayrollPhaseA_hrApprovalRbac() {
  var results = [], counters = { passed: 0, failed: 0 };

  try {
    var hr  = ppaActor_(TH_HR_EMAIL);
    var ceo = ppaActor_(TH_CEO_EMAIL);
    var ds  = ppaActor_(TH_DESIGNER_EMAIL);
    var pm  = ppaActor_(TH_PM_EMAIL);

    // ── HR_ACCOUNTING should have PAYROLL_RUN ──
    assertH_(results, counters,
      'HR has PAYROLL_RUN permission',
      RBAC.hasPermission(hr, RBAC.ACTIONS.PAYROLL_RUN));

    // ── HR_ACCOUNTING can pass enforceFinancialAccess with PAYROLL_RUN action ──
    assertH_(results, counters,
      'HR passes enforceFinancialAccess(PAYROLL_RUN)',
      !ppaThrows_(function () { RBAC.enforceFinancialAccess(hr, RBAC.ACTIONS.PAYROLL_RUN); }));

    // ── HR_ACCOUNTING should have APPROVE_ALL_PAYROLL ──
    assertH_(results, counters,
      'HR has APPROVE_ALL_PAYROLL permission',
      RBAC.hasPermission(hr, RBAC.ACTIONS.APPROVE_ALL_PAYROLL));

    // ── HR_ACCOUNTING can pass enforceFinancialAccess with APPROVE_ALL_PAYROLL action ──
    assertH_(results, counters,
      'HR passes enforceFinancialAccess(APPROVE_ALL_PAYROLL)',
      !ppaThrows_(function () { RBAC.enforceFinancialAccess(hr, RBAC.ACTIONS.APPROVE_ALL_PAYROLL); }));

    // ── HR_ACCOUNTING should NOT have PAYROLL_COMMIT ──
    assertH_(results, counters,
      'HR denied PAYROLL_COMMIT (CEO-only)',
      !RBAC.hasPermission(hr, RBAC.ACTIONS.PAYROLL_COMMIT));

    // ── HR_ACCOUNTING should NOT have BONUS_COMMIT ──
    assertH_(results, counters,
      'HR denied BONUS_COMMIT (CEO-only)',
      !RBAC.hasPermission(hr, RBAC.ACTIONS.BONUS_COMMIT));

    // ── HR_ACCOUNTING should NOT have PAYROLL_PERIOD_UNLOCK ──
    assertH_(results, counters,
      'HR denied PAYROLL_PERIOD_UNLOCK (CEO-only)',
      !RBAC.hasPermission(hr, RBAC.ACTIONS.PAYROLL_PERIOD_UNLOCK));

    // ── DESIGNER cannot PAYROLL_RUN ──
    assertH_(results, counters,
      'DESIGNER denied PAYROLL_RUN',
      !RBAC.hasPermission(ds, RBAC.ACTIONS.PAYROLL_RUN));

    // ── PM cannot PAYROLL_RUN ──
    assertH_(results, counters,
      'PM denied PAYROLL_RUN',
      !RBAC.hasPermission(pm, RBAC.ACTIONS.PAYROLL_RUN));

    // ── CEO has PAYROLL_RUN ──
    assertH_(results, counters,
      'CEO has PAYROLL_RUN',
      RBAC.hasPermission(ceo, RBAC.ACTIONS.PAYROLL_RUN));

    // ── CEO has PAYROLL_PERIOD_UNLOCK ──
    assertH_(results, counters,
      'CEO has PAYROLL_PERIOD_UNLOCK',
      RBAC.hasPermission(ceo, RBAC.ACTIONS.PAYROLL_PERIOD_UNLOCK));

    // ── HR_ACCOUNTING blocked by enforceFinancialAccess WITHOUT action (CEO-only gate) ──
    assertH_(results, counters,
      'HR blocked by enforceFinancialAccess() with no action (CEO-only)',
      ppaThrows_(function () { RBAC.enforceFinancialAccess(hr); }));

  } catch (e) {
    results.push('  FAIL: UNEXPECTED ERROR — ' + e.message);
    counters.failed++;
  }

  printResultsH_('testPayrollPhaseA_hrApprovalRbac', results, counters);
  return counters;
}

// ── 2. Period Lock — isPeriodLocked / lock gate tests ─────────

function testPayrollPhaseA_periodLock() {
  var results = [], counters = { passed: 0, failed: 0 };

  try {
    // ── Unlocked period returns false ──
    assertH_(results, counters,
      'isPeriodLocked returns false for unlocked period',
      PayrollEngine.isPeriodLocked(PPA_TEST_PERIOD) === false);

    // ── Write a lock row ──
    ppaWriteLockRow_(PPA_TEST_PERIOD, TH_CEO_EMAIL);

    // ── Locked period returns true ──
    assertH_(results, counters,
      'isPeriodLocked returns true after LOCKED row',
      PayrollEngine.isPeriodLocked(PPA_TEST_PERIOD) === true);

    // ── runPayrollRun rejects locked period ──
    var payrollResult = PayrollEngine.runPayrollRun(TH_CEO_EMAIL, { periodId: PPA_TEST_PERIOD });
    assertH_(results, counters,
      'runPayrollRun returns PERIOD_LOCKED error',
      payrollResult && payrollResult.error === 'PERIOD_LOCKED');

    // ── runBonusRun rejects locked period ──
    var bonusResult = PayrollEngine.runBonusRun(TH_CEO_EMAIL, { periodId: PPA_TEST_PERIOD });
    assertH_(results, counters,
      'runBonusRun returns PERIOD_LOCKED error',
      bonusResult && bonusResult.error === 'PERIOD_LOCKED');

    // ── CEO can unlock ──
    var unlockResult = PayrollEngine.unlockPayrollPeriod(TH_CEO_EMAIL, PPA_TEST_PERIOD);
    assertH_(results, counters,
      'CEO unlockPayrollPeriod succeeds',
      unlockResult && unlockResult.ok === true);

    // ── After unlock, isPeriodLocked returns false ──
    assertH_(results, counters,
      'isPeriodLocked returns false after unlock',
      PayrollEngine.isPeriodLocked(PPA_TEST_PERIOD) === false);

  } catch (e) {
    results.push('  FAIL: UNEXPECTED ERROR — ' + e.message);
    counters.failed++;
  }

  ppaCleanup_();
  printResultsH_('testPayrollPhaseA_periodLock', results, counters);
  return counters;
}

// ── 3. Period Lock — RBAC denial tests ───────────────────────

function testPayrollPhaseA_periodLockRbac() {
  var results = [], counters = { passed: 0, failed: 0 };

  try {
    // ── HR cannot unlock ──
    assertH_(results, counters,
      'HR denied unlockPayrollPeriod (throws)',
      ppaThrows_(function () { PayrollEngine.unlockPayrollPeriod(TH_HR_EMAIL, PPA_TEST_PERIOD); }));

    // ── DESIGNER cannot unlock ──
    assertH_(results, counters,
      'DESIGNER denied unlockPayrollPeriod (throws)',
      ppaThrows_(function () { PayrollEngine.unlockPayrollPeriod(TH_DESIGNER_EMAIL, PPA_TEST_PERIOD); }));

    // ── PM cannot unlock ──
    assertH_(results, counters,
      'PM denied unlockPayrollPeriod (throws)',
      ppaThrows_(function () { PayrollEngine.unlockPayrollPeriod(TH_PM_EMAIL, PPA_TEST_PERIOD); }));

  } catch (e) {
    results.push('  FAIL: UNEXPECTED ERROR — ' + e.message);
    counters.failed++;
  }

  printResultsH_('testPayrollPhaseA_periodLockRbac', results, counters);
  return counters;
}

// ── Runner ───────────────────────────────────────────────────

/**
 * @returns {{ passed: number, failed: number }}
 */
function runPayrollPhaseATests() {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }

  seedTestStaff();

  var suiteCounters = { passed: 0, failed: 0 };
  var tests = [
    testPayrollPhaseA_hrApprovalRbac,
    testPayrollPhaseA_periodLock,
    testPayrollPhaseA_periodLockRbac
  ];

  for (var i = 0; i < tests.length; i++) {
    var c = tests[i]();
    suiteCounters.passed += c.passed;
    suiteCounters.failed += c.failed;
  }

  thCleanupTestArtifacts_();
  return suiteCounters;
}

// ============================================================
// TestHarness.gs — BLC Nexus V3 Test Harness
// src/setup/TestHarness.gs
//
// LOAD ORDER: Setup tier — loads alongside TestRunner.gs.
//             All T0–T7 modules must be loaded first.
//
// PURPOSE: Shared constants, assertion helpers, and job-state
//          setup utilities used by all V3 per-handler test files.
//          Relies on helpers already in TestRunner.gs global scope:
//            clearStalePendingItems_()
//            processQueueFresh_()
//            getLatestJobNumber_()
//            seedTestStaff()
//
// HOW TO RUN:
//   runV3HandlerTests()  — all 10 handler suites, aggregate summary
// ============================================================

// ── Suite-wide constants ──────────────────────────────────────
//
// TH_*_EMAIL are synthetic — resolved only via getDevTestActors_()
// in RBAC.gs (gated on Config.isDev()), never a real DIM_STAFF_ROSTER
// row. This closes two problems found 2026-07-08: (1) these constants
// previously used sarthakaespl@gmail.com / designer@blclotus.com —
// real PROD identities not gated by Config.isDev() — so any test run
// against PROD created real jobs under Sarty's real PM identity; and
// (2) TH_CLIENT_CODE='NORSPAN' collided with the real NORSPAN-MB
// client, producing the 66-job client_code pollution (see
// NorspanClientCodeFixer.gs, NorspanClientDuplicateAudit.gs).
var TH_PERIOD_ID      = Identifiers.generateCurrentPeriodId();
var TH_CEO_EMAIL      = 'test-ceo@test.blc.internal';
var TH_PM_EMAIL       = 'test-pm@test.blc.internal';
var TH_DESIGNER_EMAIL = 'test-designer@test.blc.internal';
var TH_QC_EMAIL       = 'test-qc@test.blc.internal';
var TH_UNKNOWN_EMAIL  = 'nobody@notinrbac.com';
var TH_HR_EMAIL       = 'test-hr@test.blc.internal';  // HR_ACCOUNTING — no job actions (JOB_START etc. false)
var TH_DESIGNER_CODE  = 'DS1';  // unchanged — matches getDevTestActors_() mapping for TH_DESIGNER_EMAIL
var TH_QC_CODE        = 'QC1';  // unchanged — matches getDevTestActors_() mapping for TH_QC_EMAIL
var TH_CLIENT_CODE    = 'TEST-CLIENT';
var TH_PRODUCT_CODE   = 'Alpine-iCommand';

// ── Assertion helper ──────────────────────────────────────────

/**
 * Records one PASS or FAIL assertion.
 * All V3 handler test files use this instead of duplicating assert_.
 *
 * @param {string[]} results   Accumulator — one line per assertion
 * @param {{passed:number,failed:number}} counters
 * @param {string}  label      Short description shown in output
 * @param {boolean} condition  true = PASS
 * @param {string=} detail     Appended to failure line only
 */
function assertH_(results, counters, label, condition, detail) {
  if (condition) {
    results.push('  PASS: ' + label);
    counters.passed++;
  } else {
    results.push('  FAIL: ' + label + (detail ? ' — ' + detail : ''));
    counters.failed++;
  }
}

// ── Print helper ──────────────────────────────────────────────

/**
 * Prints all PASS/FAIL lines for one test function.
 *
 * @param {string}   testName
 * @param {string[]} results
 * @param {{passed:number,failed:number}} counters
 */
function printResultsH_(testName, results, counters) {
  console.log('');
  console.log('── ' + testName + ' ──');
  for (var i = 0; i < results.length; i++) { console.log(results[i]); }
  console.log('  result: ' + counters.passed + ' passed, ' + counters.failed + ' failed');
}

// ── Job-state setup helpers ───────────────────────────────────
//
// Each helper drives a job to a known starting state via
// IntakeService, verifies state via StateMachine.getJobView(),
// and returns job_number or null on failure.
//
// They chain — each calls the previous — so thSetupOnHoldJob_()
// exercises the full ALLOCATED→IN_PROGRESS→ON_HOLD path without
// duplicating logic.

/**
 * Creates an unallocated job → INTAKE_RECEIVED.
 * Starting state for JobCreateHandler and JobAssignHandler tests.
 *
 * @param {string=} tag  Short label appended to notes for traceability
 * @returns {string|null}
 */
function thSetupIntakeReceivedJob_(tag) {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  clearStalePendingItems_();
  var r = IntakeService.processSubmission({
    formType:       Config.FORM_TYPES.JOB_CREATE,
    submitterEmail: TH_PM_EMAIL,
    payload: {
      client_code:  TH_CLIENT_CODE,
      job_type:     'DESIGN',
      product_code: TH_PRODUCT_CODE,
      quantity:     1,
      notes:        'th-setup' + (tag ? ':' + tag : '')
    },
    source: 'TEST'
  });
  if (!r.ok) { console.log('  [th] JOB_CREATE failed'); return null; }
  processQueueFresh_();

  var jn = getLatestJobNumber_();
  if (!jn) { console.log('  [th] No job_number after JOB_CREATE'); return null; }

  var vw = StateMachine.getJobView(jn);
  if (!vw || vw.current_state !== Config.STATES.INTAKE_RECEIVED) {
    console.log('  [th] Expected INTAKE_RECEIVED, got: ' + (vw ? vw.current_state : 'null'));
    return null;
  }
  return jn;
}

/**
 * Creates a job pre-allocated to DS1 → ALLOCATED.
 * Uses JOB_CREATE with allocated_to in the payload (one queue item).
 * Starting state for JobStartHandler, JobHoldHandler, WorkLogHandler,
 * and QCHandler tests.
 *
 * @param {string=} tag
 * @returns {string|null}
 */
function thSetupAllocatedJob_(tag) {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  clearStalePendingItems_();
  var r = IntakeService.processSubmission({
    formType:       Config.FORM_TYPES.JOB_CREATE,
    submitterEmail: TH_PM_EMAIL,
    payload: {
      client_code:  TH_CLIENT_CODE,
      job_type:     'DESIGN',
      product_code: TH_PRODUCT_CODE,
      quantity:     1,
      allocated_to: TH_DESIGNER_EMAIL,
      notes:        'th-setup' + (tag ? ':' + tag : '')
    },
    source: 'TEST'
  });
  if (!r.ok) { console.log('  [th] JOB_CREATE (allocated) failed'); return null; }
  processQueueFresh_();

  var jn = getLatestJobNumber_();
  if (!jn) { console.log('  [th] No job_number after JOB_CREATE'); return null; }

  var vw = StateMachine.getJobView(jn);
  if (!vw || vw.current_state !== Config.STATES.ALLOCATED) {
    console.log('  [th] Expected ALLOCATED, got: ' + (vw ? vw.current_state : 'null'));
    return null;
  }
  return jn;
}

/**
 * Creates, allocates, and starts a job → IN_PROGRESS.
 * Starting state for JobHoldHandler, WorkLogHandler, and QCHandler tests.
 *
 * @param {string=} tag
 * @returns {string|null}
 */
function thSetupInProgressJob_(tag) {
  var jn = thSetupAllocatedJob_(tag);
  if (!jn) return null;

  var r = IntakeService.processSubmission({
    formType:       Config.FORM_TYPES.JOB_START,
    submitterEmail: TH_DESIGNER_EMAIL,
    payload:        { job_number: jn },
    source:         'TEST'
  });
  if (!r.ok) { console.log('  [th] JOB_START failed'); return null; }
  processQueueFresh_();

  var vw = StateMachine.getJobView(jn);
  if (!vw || vw.current_state !== Config.STATES.IN_PROGRESS) {
    console.log('  [th] Expected IN_PROGRESS, got: ' + (vw ? vw.current_state : 'null'));
    return null;
  }
  return jn;
}

/**
 * Creates, allocates, starts, and holds a job → ON_HOLD.
 * Starting state for JobResumeHandler tests.
 *
 * @param {string=} tag
 * @returns {string|null}
 */
function thSetupOnHoldJob_(tag) {
  var jn = thSetupInProgressJob_(tag);
  if (!jn) return null;

  var r = IntakeService.processSubmission({
    formType:       Config.FORM_TYPES.JOB_HOLD,
    submitterEmail: TH_PM_EMAIL,
    payload:        { job_number: jn, reason: 'th-setup hold' },
    source:         'TEST'
  });
  if (!r.ok) { console.log('  [th] JOB_HOLD failed'); return null; }
  processQueueFresh_();

  var vw = StateMachine.getJobView(jn);
  if (!vw || vw.current_state !== Config.STATES.ON_HOLD) {
    console.log('  [th] Expected ON_HOLD, got: ' + (vw ? vw.current_state : 'null'));
    return null;
  }
  return jn;
}

/**
 * Creates, allocates, starts, and submits a job for QC review → QC_REVIEW.
 * Chains on thSetupInProgressJob_() then drives Flow A.
 * Starting state for QCHandler Flow B tests and QCReassignHandler tests.
 *
 * @param {string=} tag
 * @returns {string|null}
 */
function thSetupQCReviewJob_(tag) {
  var jn = thSetupInProgressJob_(tag);
  if (!jn) return null;

  var r = IntakeService.processSubmission({
    formType:       Config.FORM_TYPES.QC_SUBMIT,
    submitterEmail: TH_DESIGNER_EMAIL,
    payload:        { job_number: jn, notes: 'th-setup qc-review' + (tag ? ':' + tag : '') },
    source:         'TEST'
  });
  if (!r.ok) { console.log('  [th] QC_SUBMIT (Flow A) failed'); return null; }
  processQueueFresh_();

  var vw = StateMachine.getJobView(jn);
  if (!vw || vw.current_state !== Config.STATES.QC_REVIEW) {
    console.log('  [th] Expected QC_REVIEW, got: ' + (vw ? vw.current_state : 'null'));
    return null;
  }
  return jn;
}

/**
 * Creates a job and drives it to MINOR_FIX state.
 * Chains on thSetupQCReviewJob_() then submits MINOR_REWORK from the QC actor.
 * Starting state for QCHandler Flow C (CLIENT_SENT) tests.
 *
 * @param {string=} tag
 * @returns {string|null}
 */
function thSetupMinorFixJob_(tag) {
  var jn = thSetupQCReviewJob_(tag);
  if (!jn) return null;

  var r = IntakeService.processSubmission({
    formType:       Config.FORM_TYPES.QC_SUBMIT,
    submitterEmail: TH_QC_EMAIL,
    payload: {
      job_number:    jn,
      qc_result:     'MINOR_REWORK',
      rework_notes:  'th-setup minor-fix' + (tag ? ':' + tag : ''),
      notes:         'setup helper — drive to MINOR_FIX',
      finding_codes: ['LOAD_ERROR']
    },
    source: 'TEST'
  });
  if (!r.ok) { console.log('  [th] QC_SUBMIT (MINOR_REWORK) failed'); return null; }
  processQueueFresh_();

  var vw = StateMachine.getJobView(jn);
  if (!vw || vw.current_state !== Config.STATES.MINOR_FIX) {
    console.log('  [th] Expected MINOR_FIX, got: ' + (vw ? vw.current_state : 'null'));
    return null;
  }
  return jn;
}

// ── Aggregate V3 runners ──────────────────────────────────────
//
// Execution plan for 6-minute Apps Script accounts (7 calls total):
//
//   runV3Tests_1to3()            — suites 1–3  (~4.5 min, confirmed)
//   runV3Tests_4to5()            — suites 4–5  (~4 min, estimated)
//   runWorkLogTests()            — suite  6    (~1 min)
//   runQCHandlerTests()          — suite  7    (~5.5 min, borderline — run solo)
//   runJobUpdateTests()          — suite  8    (~3 min)
//   runQCHandlerFlowTests()      — suite  9    (~2 min)
//   runQCReassignTests()         — suite  10   (~5.5 min, borderline — run solo)
//   runWorkLogCorrectionTests_batch1() — suite 11, tests 1–5  (run solo)
//   runWorkLogCorrectionTests_batch2() — suite 11, tests 6–10 (run solo)
//     (runWorkLogCorrectionTests() runs all 10 — exceeds 6 min on a slow DEV sheet)
//   runQCFindingsPickerTests()   — suite  12   (~2 min, estimated)
//
// runV3HandlerTests() runs all 14 — only reliable on 30-min Workspace accounts.
// Any single suite: runV3Suite<N>() (N = 1–10, 12, 13). Any range from code:
// runV3HandlerTests(startFrom, endAt).

/**
 * Suites 1–3: JobCreate, JobAssign, JobStart.
 * Confirmed ~4.5 min on a 6-minute account.
 */
function runV3Tests_1to3() {
  runV3HandlerTests(1, 3);
}

/**
 * Suites 4–5: JobHold, JobResume.
 * Estimated ~4 min on a 6-minute account.
 */
function runV3Tests_4to5() {
  runV3HandlerTests(4, 5);
}

/**
 * Shared runner used by both half-suite functions and runV3HandlerTests.
 * Seeds staff once, runs all suites in the list, prints a summary table.
 *
 * @param {string}  label   e.g. '1–5' or '6–10' — shown in the header
 * @param {Array}   suites  Array of { name, fn }
 */
function runSuiteGroup_(label, suites) {
  if (!Config.isDev()) {
    throw new Error('Test suite cannot run in PROD. Switch to DEV environment.');
  }
  console.log('');
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║  BLC NEXUS — V3 HANDLER TESTS (suites ' + label + ')' +
              Array(Math.max(0, 14 - label.length) + 1).join(' ') + '║');
  console.log('║  Period: ' + TH_PERIOD_ID + '                                       ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  seedTestStaff();

  var totalPassed = 0;
  var totalFailed = 0;
  var rows = [];

  for (var i = 0; i < suites.length; i++) {
    var s = suites[i];
    console.log('\nRunning: ' + s.name);
    var c = { passed: 0, failed: 0 };
    try {
      var result = s.fn();
      if (result && typeof result.passed === 'number') {
        c = result;
      } else {
        console.log('  WARN: suite returned no counters');
        c.failed++;
      }
    } catch (e) {
      console.log('  UNHANDLED EXCEPTION: ' + e.message);
      c.failed++;
    }
    totalPassed += c.passed;
    totalFailed += c.failed;
    rows.push({ name: s.name, passed: c.passed, failed: c.failed });
  }

  console.log('');
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║  SUMMARY (suites ' + label + ')' +
              Array(Math.max(0, 34 - label.length) + 1).join(' ') + '║');
  console.log('╠══════════════════════════════════════════════════════╣');
  for (var j = 0; j < rows.length; j++) {
    var row = rows[j];
    var status = row.failed === 0 ? 'PASS' : 'FAIL';
    console.log('  ' + status + '  ' + row.name +
                ' (' + row.passed + '/' + (row.passed + row.failed) + ')');
  }
  console.log('  ────────────────────────────────────────────────────');
  console.log('  TOTAL  ' + totalPassed + ' passed, ' + totalFailed + ' failed');
  if (totalFailed === 0) {
    console.log('  ✅  ALL TESTS PASSED');
  } else {
    console.log('  ❌  ' + totalFailed + ' failure(s) — fix before commit');
  }
  console.log('╚══════════════════════════════════════════════════════╝');

  thCleanupTestArtifacts_();
}

/** The V3 handler suites, in run order. Numbers are 1-based positions. */
function v3HandlerSuites_() {
  return [
    { name: '1 — JobCreateHandler',      fn: runJobCreateTests       },
    { name: '2 — JobAssignHandler',      fn: runJobAssignTests       },
    { name: '3 — JobStartHandler',       fn: runJobStartTests        },
    { name: '4 — JobHoldHandler',        fn: runJobHoldTests         },
    { name: '5 — JobResumeHandler',      fn: runJobResumeTests       },
    { name: '6 — WorkLogHandler',        fn: runWorkLogTests         },
    { name: '7 — QCHandler',             fn: runQCHandlerTests       },
    { name: '8 — JobUpdateHandler',      fn: runJobUpdateTests       },
    { name: '9 — QCHandler Flow B/C',    fn: runQCHandlerFlowTests   },
    { name: '10 — QCReassignHandler',    fn: runQCReassignTests      },
    { name: '11 — WorkLogCorrectionHandler', fn: runWorkLogCorrectionTests },
    { name: '12 — QC Findings Picker',   fn: runQCFindingsPickerTests },
    { name: '13 — SopUploadEngine',      fn: runSopUploadEngineTests },
    { name: '14 — TimesheetConfirmation', fn: runTimesheetConfirmationTests },  // closed-period block needs the 16th+
    { name: '15 — Payroll P2 (supplemental/gate/lock)', fn: runPayrollP2Tests }
  ];
}

/**
 * Runs V3 handler suites startFrom..endAt (1-based, inclusive). With no
 * arguments runs all 15 — that exceeds the 6-minute limit on this account,
 * so from the editor use the runV3Suite<N>() wrappers below instead.
 * @param {number=} startFrom  first suite number (default 1)
 * @param {number=} endAt      last suite number (default 14)
 */
function runV3HandlerTests(startFrom, endAt) {
  var all  = v3HandlerSuites_();
  var from = Math.max(1, Number(startFrom) || 1);
  var to   = Math.min(all.length, Number(endAt) || all.length);
  if (from > to) throw new Error('runV3HandlerTests: startFrom ' + from + ' > endAt ' + to);
  runSuiteGroup_(from === to ? String(from) : from + '–' + to, all.slice(from - 1, to));
}

// One editor-runnable wrapper per suite (the editor can't pass arguments).
// Each seeds test staff, runs one suite, prints a summary and cleans up.
// Suite 11 alone exceeds 6 min — use runWorkLogCorrectionTests_batch1/2().
function runV3Suite1()  { runV3HandlerTests(1, 1);   }
function runV3Suite2()  { runV3HandlerTests(2, 2);   }
function runV3Suite3()  { runV3HandlerTests(3, 3);   }
function runV3Suite4()  { runV3HandlerTests(4, 4);   }
function runV3Suite5()  { runV3HandlerTests(5, 5);   }
function runV3Suite6()  { runV3HandlerTests(6, 6);   }
function runV3Suite7()  { runV3HandlerTests(7, 7);   }
function runV3Suite8()  { runV3HandlerTests(8, 8);   }
function runV3Suite9()  { runV3HandlerTests(9, 9);   }
function runV3Suite10() { runV3HandlerTests(10, 10); }
function runV3Suite12() { runV3HandlerTests(12, 12); }
function runV3Suite13() { runV3HandlerTests(13, 13); }
function runV3Suite14() { runV3HandlerTests(14, 14); }
function runV3Suite15() { runV3HandlerTests(15, 15); }

// ── Test artifact cleanup ──────────────────────────────────────
//
// FACT_JOB_EVENTS/FACT_WORK_LOGS rows created during a test run are
// NOT deleted here — Rule A5 (append-only facts) hard-blocks
// DAL.updateWhere/deleteWhere on FACT tables, and appending void
// events would add MORE test-tagged rows, not fewer. Once every
// runner above is Config.isDev()-gated, residual FACT test rows are
// harmless DEV-only history — the same append-only trail every other
// FACT row carries. Ask before adding a DEV-only bulk-delete escape
// hatch if this history genuinely needs a hard purge.
//
// VW_JOB_CURRENT_STATE is a projection, not a FACT table (Rule A4),
// so voiding it here is safe. Self-healing: scans for TH_CLIENT_CODE
// rather than tracking job_numbers from this run, so it also cleans
// up leftovers from a crashed/interrupted prior run.

/**
 * Voids every VW_JOB_CURRENT_STATE row with client_code = TH_CLIENT_CODE
 * ('TEST-CLIENT') that isn't already VOIDED. DEV-only — no-ops in PROD
 * (belt-and-suspenders; every caller is itself isDev()-gated already).
 */
function thCleanupTestArtifacts_() {
  if (!Config.isDev()) return;

  var MODULE = 'TestHarness';
  var rows;
  try {
    rows = DAL.readAll(Config.TABLES.VW_JOB_CURRENT_STATE, { callerModule: MODULE });
  } catch (e) {
    console.log('  [th-cleanup] Could not read VW_JOB_CURRENT_STATE: ' + e.message);
    return;
  }

  var targets = (rows || []).filter(function(r) {
    return String(r.client_code || '').trim() === TH_CLIENT_CODE &&
           String(r.current_state || '') !== 'VOIDED';
  });

  if (targets.length === 0) return;

  var voided = 0, failed = 0;
  for (var i = 0; i < targets.length; i++) {
    var jobNumber = String(targets[i].job_number || '');
    if (!jobNumber) continue;
    try {
      DAL.updateWhere(
        Config.TABLES.VW_JOB_CURRENT_STATE,
        { job_number: jobNumber, client_code: TH_CLIENT_CODE },
        { current_state: 'VOIDED', updated_at: new Date().toISOString() },
        { callerModule: MODULE }
      );
      voided++;
    } catch (e) {
      failed++;
    }
  }
  console.log('  [th-cleanup] Voided ' + voided + ' test job(s)' +
              (failed ? ', ' + failed + ' failed' : '') + ' (client_code=' + TH_CLIENT_CODE + ')');
}

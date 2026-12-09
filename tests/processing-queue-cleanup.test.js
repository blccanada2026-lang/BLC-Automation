/**
 * processing-queue-cleanup.test.js
 *
 * ProcessingQueueCleanup (2026-12-07): cancels stale DEAD_LETTER test
 * entries in STG_PROCESSING_QUEUE. Fixture mirrors the PROD shapes
 * (synthetic emails/IDs only).
 */
const fs   = require('fs');
const path = require('path');
const { installV3Mocks } = require('./gas-v3-mocks');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')); }

let mocks;
const SUB = 'test-ceo@test.blc.internal';
function q(id, status, form, payload) {
  return { queue_id: id, form_type: form, submitter_email: SUB, status: status, attempt_count: 3,
           payload_json: typeof payload === 'string' ? payload : JSON.stringify(payload),
           error_message: 'old error', created_at: '2026-07-07', updated_at: '2026-07-07' };
}

beforeEach(() => {
  mocks = installV3Mocks();
  mocks.Config.TABLES.STG_PROCESSING_QUEUE = 'STG_PROCESSING_QUEUE';
  global.HealthMonitor = { isApproachingLimit: () => false };
  global.console = Object.assign({}, console, { log: () => {} });
  mocks.store.STG_PROCESSING_QUEUE = [
    q('Q1', 'DEAD_LETTER', 'WORK_LOG_VOID', { actor_code: 'DS1', job_number: 'BLC-00530', hours: 2 }),
    q('Q2', 'DEAD_LETTER', 'WORK_LOG_VOID', { actor_code: 'WLD', job_number: 'BLC-00531', hours: 5 }),
    q('Q3', 'DEAD_LETTER', 'WORK_LOG_VOID', { actor_code: 'TLM', job_number: 'BLC-00532', hours: 3 }),
    q('Q4', 'DEAD_LETTER', 'JOB_CREATE',    { client_code: 'NORSPAN', notes: 'th-setup:start-happy' }),
    q('Q5', 'DEAD_LETTER', 'WORK_LOG',      { job_number: 'BLC-99999', hours: 1 }),
    q('Q6', 'DEAD_LETTER', 'JOB_CREATE',    { client_code: 'TEST-CLIENT' }),
    // must NOT match:
    q('R1', 'DEAD_LETTER', 'WORK_LOG',      { job_number: 'BLC-01855', hours: 3 }),            // real staff entry
    q('R2', 'DEAD_LETTER', 'JOB_CREATE',    { client_code: 'NORSPAN-MB' }),                     // real client
    q('R3', 'DEAD_LETTER', 'JOB_ALLOCATE',  { client_code: 'SBS', allocated_to: 'DS1' }),        // test actor + real client → skip
    q('R4', 'FAILED',      'WORK_LOG_VOID', { actor_code: 'DS1', job_number: 'BLC-00533' }),     // not DEAD_LETTER
    q('R5', 'COMPLETED',   'WORK_LOG',      { job_number: 'BLC-99999' }),
    q('R6', 'DEAD_LETTER', 'JOB_HOLD',      'not json'),
    q('R7', 'DEAD_LETTER', 'WORK_LOG',      { actor_code: 'DS10', job_number: 'BLC-999990' })    // near-miss codes
  ];
  loadSrc('src/00-foundation/Constants.gs');
  loadSrc('src/12-migration/ProcessingQueueCleanup.gs');
});

const statusOf = (id) => mocks.store.STG_PROCESSING_QUEUE.find(r => r.queue_id === id).status;

test('classify: matches only DEAD_LETTER test entries', () => {
  const m = mocks.store.STG_PROCESSING_QUEUE.filter(r => ProcessingQueueCleanup.classify(r).match).map(r => r.queue_id);
  expect(m).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6']);
});

test('classify: test actor on a real client is skipped with a reason', () => {
  const r3 = mocks.store.STG_PROCESSING_QUEUE.find(r => r.queue_id === 'R3');
  expect(ProcessingQueueCleanup.classify(r3)).toMatchObject({ match: false, skip: 'payload has real client_code SBS' });
});

test('dry run (default) reports and writes nothing', () => {
  const before = JSON.stringify(mocks.store.STG_PROCESSING_QUEUE);
  expect(runProcessingQueueCleanup()).toMatchObject({ dryRun: true, matched: 6, skipped: 1, cancelled: 0 });
  expect(JSON.stringify(mocks.store.STG_PROCESSING_QUEUE)).toBe(before);
});

test('live cancels exactly the matches, keeps the previous error, leaves the rest', () => {
  expect(runProcessingQueueCleanup_LIVE()).toMatchObject({ dryRun: false, matched: 6, cancelled: 6, failed: 0 });
  ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6'].forEach(id => expect(statusOf(id)).toBe('CANCELLED'));
  expect(mocks.store.STG_PROCESSING_QUEUE.find(r => r.queue_id === 'Q1').error_message)
    .toMatch(/^Cancelled by ProcessingQueueCleanup at .* — stale test entry \(actor_code=DS1\)\. Previous error: old error$/);
  expect(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'].map(statusOf))
    .toEqual(['DEAD_LETTER', 'DEAD_LETTER', 'DEAD_LETTER', 'FAILED', 'COMPLETED', 'DEAD_LETTER', 'DEAD_LETTER']);
});

test('re-run is a no-op', () => {
  runProcessingQueueCleanup_LIVE();
  expect(runProcessingQueueCleanup_LIVE()).toMatchObject({ matched: 0, cancelled: 0 });
});

describe('FAILED target (2026-12-09: 141 June/July test-harness leftovers)', () => {
  const TC = '[test-cleanup] stale item cleared';
  function f(id, form, sub, payload, err) {
    return Object.assign(q(id, 'FAILED', form, payload), { submitter_email: sub, error_message: err === undefined ? TC : err });
  }
  beforeEach(() => {
    mocks.Config.TABLES.VW_JOB_CURRENT_STATE = 'VW_JOB_CURRENT_STATE';
    mocks.store.VW_JOB_CURRENT_STATE = [
      { job_number: '2606-7020-A', client_code: 'SBS', current_state: 'COMPLETED' },
      { job_number: 'BLC-00406', client_code: 'NORSPAN', current_state: 'VOIDED' }
    ];
    mocks.store.STG_PROCESSING_QUEUE = [
      f('F1', 'WORK_LOG',     'designer@blclotus.com', { job_number: 'BLC-00406', hours: 1 }),
      f('F2', 'JOB_START',    'qc@blclotus.com',       { job_number: 'BLC-00045' }),
      f('F3', 'JOB_HOLD',     'nobody@notinrbac.com',  { job_number: 'BLC-00050' }),
      f('F4', 'JOB_ALLOCATE', 'real-pm@test.blc.internal', { job_number: '2606-7020-A', designer_code: 'TEST-GHOST-99' }),
      f('F5', 'JOB_CREATE',   'real-pm@test.blc.internal', { job_type: 'DESIGN', product_code: 'Alpine-iCommand', quantity: 2 }),
      f('F6', 'JOB_CREATE',   'real-pm@test.blc.internal', { client_code: 'NORSPAN' }),
      // must NOT match:
      f('G1', 'WORK_LOG',     'real-staff@test.blc.internal', { job_number: 'BLC-01855', hours: 3 }),          // real staff, swept by cleanup
      f('G2', 'JOB_CREATE',   'real-pm@test.blc.internal', { job_type: 'DESIGN', product_code: 'Alpine-iCommand', quantity: 3 }),
      f('G3', 'WORK_LOG',     'designer@blclotus.com', { job_number: 'BLC-00406' }, 'some other failure'),     // not a test-cleanup failure
      f('G4', 'JOB_ALLOCATE', 'real-pm@test.blc.internal', { client_code: 'SBS', designer_code: 'DS1' }),        // real client → skip
      q('Q1', 'DEAD_LETTER', 'WORK_LOG_VOID', { actor_code: 'DS1' })                                             // other status
    ];
  });

  test('dry run matches only test-harness FAILED rows and flags the real-job one', () => {
    const r = runProcessingQueueCleanupFailed();
    expect(r).toMatchObject({ dryRun: true, target: 'FAILED', matched: 6, skipped: 1, onRealJobs: 1, cancelled: 0 });
    expect(statusOf('F1')).toBe('FAILED');
  });

  test('live cancels exactly F1–F6; DEAD_LETTER rules and rows untouched', () => {
    expect(runProcessingQueueCleanupFailed_LIVE()).toMatchObject({ cancelled: 6, failed: 0 });
    ['F1','F2','F3','F4','F5','F6'].forEach(id => expect(statusOf(id)).toBe('CANCELLED'));
    expect(['G1','G2','G3','G4','Q1'].map(statusOf)).toEqual(['FAILED','FAILED','FAILED','FAILED','DEAD_LETTER']);
    expect(runProcessingQueueCleanupFailed_LIVE()).toMatchObject({ matched: 0 });
  });

  test('DEAD_LETTER run is unchanged by the FAILED rules (submitter emails do not count there)', () => {
    mocks.store.STG_PROCESSING_QUEUE.push(q('D9', 'DEAD_LETTER', 'JOB_HOLD', { job_number: 'BLC-00035' }));
    mocks.store.STG_PROCESSING_QUEUE.find(r => r.queue_id === 'D9').submitter_email = 'designer@blclotus.com';
    expect(runProcessingQueueCleanup()).toMatchObject({ matched: 1 });   // only Q1
  });
});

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

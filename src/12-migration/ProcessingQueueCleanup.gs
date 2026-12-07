// ============================================================
// ProcessingQueueCleanup.gs — BLC Nexus T12 Migration
// src/12-migration/ProcessingQueueCleanup.gs
//
// One-off PROD cleanup (2026-12-07). Stale TEST entries are parked in
// STG_PROCESSING_QUEUE with status DEAD_LETTER, where the nightly
// runDeadLetterRecovery() (DataSelfHealing.gs) could reset them to
// PENDING and replay them. This marks them CANCELLED (the same status
// already used for 27 earlier items) with the reason in error_message.
//
// Matched ONLY when status is DEAD_LETTER and the payload names a test
// identifier:
//   - actor/person/allocated code DS1, WLD or TLM   (test actors)
//   - client_code exactly 'TEST-CLIENT' or 'NORSPAN' (bare NORSPAN is the
//     old test-harness code — the real client is NORSPAN-MB, never matched)
//   - job_number BLC-99999                          (test ghost job)
// Safety: an entry whose payload carries any OTHER client_code is skipped
// even if it also names a test actor. Unparseable payloads are skipped.
// The submitter email is printed but NOT used to match or exclude: the test
// harness ran under real accounts (CEO / PM logins), so every matching
// entry has a real submitter — what makes it test data is the payload.
//
// Writes ONLY to STG_PROCESSING_QUEUE (status, error_message, updated_at).
// Never touches DEAD_LETTER_QUEUE or any FACT table. Not gated on
// Config.isDev() — the rows are in PROD; the DRY RUN default is the
// safety mechanism.
//
// HOW TO RUN (Apps Script editor):
//   runProcessingQueueCleanup()        — DRY RUN (default). Lists matches. No writes.
//   runProcessingQueueCleanup_LIVE()   — writes CANCELLED. Run the dry run first.
//
// Idempotent: once CANCELLED an entry is no longer DEAD_LETTER, so a
// re-run (or a resumed partial run) skips it.
// ============================================================

var ProcessingQueueCleanup = (function () {

  var MODULE         = 'ProcessingQueueCleanup';
  var CANCELLED      = 'CANCELLED';   // not in Constants.QUEUE_STATUSES; same literal as the earlier 27
  var TEST_ACTORS    = { DS1: true, WLD: true, TLM: true };
  var TEST_CLIENTS   = { 'TEST-CLIENT': true, 'NORSPAN': true };
  var TEST_JOBS      = { 'BLC-99999': true };
  var CODE_FIELDS    = ['actor_code', 'person_code', 'designer_code', 'allocated_to', 'original_actor_code'];

  /**
   * Classifies one STG_PROCESSING_QUEUE row. Pure — no reads or writes.
   * @param {Object} row
   * @returns {{ match: boolean, reasons: string[], skip: string }}
   *   skip is '' when not skipped; otherwise why a candidate was refused.
   */
  function classify(row) {
    var out = { match: false, reasons: [], skip: '' };
    if (String(row.status || '').trim() !== Constants.QUEUE_STATUSES.DEAD_LETTER) return out;

    var p;
    try { p = JSON.parse(String(row.payload_json || '')); } catch (e) { p = null; }
    if (!p || typeof p !== 'object') return out;

    for (var i = 0; i < CODE_FIELDS.length; i++) {
      var code = String(p[CODE_FIELDS[i]] || '').trim();
      if (TEST_ACTORS[code]) out.reasons.push(CODE_FIELDS[i] + '=' + code);
    }
    var client = String(p.client_code || '').trim();
    if (TEST_CLIENTS[client]) out.reasons.push('client_code=' + client);
    var job = String(p.job_number || '').trim();
    if (TEST_JOBS[job]) out.reasons.push('job_number=' + job);

    if (out.reasons.length === 0) return out;
    if (client && !TEST_CLIENTS[client]) {
      out.skip = 'payload has real client_code ' + client;
      out.reasons = [];
      return out;
    }
    out.match = true;
    return out;
  }

  function run(dryRun) {
    var rows = DAL.readAll(Config.TABLES.STG_PROCESSING_QUEUE, { callerModule: MODULE }) || [];
    var matched = [], skipped = [];
    rows.forEach(function (r) {
      var c = classify(r);
      if (c.match) matched.push({ row: r, reasons: c.reasons });
      else if (c.skip) skipped.push({ row: r, skip: c.skip });
    });

    console.log('=== ProcessingQueueCleanup — ' + (dryRun ? 'DRY RUN (no writes)' : 'LIVE') + ' ===');
    console.log('Scanned ' + rows.length + ' queue rows. Matched ' + matched.length +
                ' DEAD_LETTER test entries. Skipped ' + skipped.length + ' candidate(s) for safety.');
    matched.forEach(function (m) {
      console.log('  MATCH queue_id=' + m.row.queue_id + ' form_type=' + m.row.form_type +
                  ' submitter=' + m.row.submitter_email + ' [' + m.reasons.join(', ') + '] payload=' +
                  String(m.row.payload_json || '').substring(0, 160));
    });
    skipped.forEach(function (s) {
      console.log('  SKIP  queue_id=' + s.row.queue_id + ' form_type=' + s.row.form_type + ' — ' + s.skip);
    });

    var result = { dryRun: dryRun, scanned: rows.length, matched: matched.length,
                   skipped: skipped.length, cancelled: 0, failed: 0, partial: false };
    if (dryRun) return result;

    var ts = new Date().toISOString();
    for (var i = 0; i < matched.length; i++) {
      if (i > 0 && i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
        Logger.warn('QUEUE_CLEANUP_QUOTA_CUTOFF', { module: MODULE, processed: i, total: matched.length });
        result.partial = true;
        break;
      }
      var m = matched[i];
      try {
        DAL.updateWhere(
          Config.TABLES.STG_PROCESSING_QUEUE,
          { queue_id: m.row.queue_id, status: Constants.QUEUE_STATUSES.DEAD_LETTER },
          {
            status:        CANCELLED,
            error_message: 'Cancelled by ProcessingQueueCleanup at ' + ts + ' — stale test entry (' +
                           m.reasons.join(', ') + '). Previous error: ' +
                           String(m.row.error_message || '').substring(0, 300),
            updated_at:    ts
          },
          { callerModule: MODULE }
        );
        result.cancelled++;
        Logger.info('QUEUE_TEST_ENTRY_CANCELLED', { module: MODULE, queue_id: m.row.queue_id,
          form_type: m.row.form_type, reasons: m.reasons.join(', ') });
      } catch (e) {
        result.failed++;
        Logger.error('QUEUE_CLEANUP_WRITE_FAILED', { module: MODULE, queue_id: m.row.queue_id, error: e.message });
      }
    }
    console.log('LIVE result: cancelled=' + result.cancelled + ' failed=' + result.failed +
                (result.partial ? ' (PARTIAL — quota cutoff; re-run to finish)' : ''));
    return result;
  }

  return { classify: classify, run: run };
})();

/** DRY RUN (default) — lists what would be cancelled. No writes. */
function runProcessingQueueCleanup() {
  return ProcessingQueueCleanup.run(true);
}

/** LIVE — marks matched DEAD_LETTER test entries CANCELLED. Run the dry run first. */
function runProcessingQueueCleanup_LIVE() {
  return ProcessingQueueCleanup.run(false);
}

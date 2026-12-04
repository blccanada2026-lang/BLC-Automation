// ============================================================
// IdempotencyPruneJob.gs — BLC Nexus T3 Infrastructure
// src/03-infrastructure/IdempotencyPruneJob.gs
//
// PQ-2 (2026-12-02). Nightly 02:00 prune of expired IdempotencyEngine
// keys, so the 512K Script Properties store stops filling up (it hit the
// limit 2026-07-22 and again 2026-11-11). See
// docs/superpowers/specs/2026-12-02-idempotency-store-ttl-design.md.
//
// Trigger pair is deliberately separate from
// runInstallDataIntegrityTriggers(): rolling this back never touches the
// 04:00/05:00/06:00/Sunday integrity triggers.
//
// ROLLBACK: runRemoveIdempotencyPruneTrigger() first, then revert code.
//
// LOAD ORDER: After IdempotencyEngine.gs
// DEPENDENCIES: IdempotencyEngine, Logger, ScriptApp
// ============================================================

var IDEM_PRUNE_HANDLER_   = 'runIdempotencyPrune';
var IDEM_STORE_ALERT_PCT_ = 80;

/**
 * Trigger-bound (daily 02:00). Deletes allow-listed idempotency keys
 * older than Config.LIMITS.idempotencyTtlDays (max 500 per night), then
 * logs ERROR if the store is still >= 80% full — ExecutionHealthMonitor
 * emails ERRORs within 15 minutes.
 * @returns {Object} pruneExpired() result plus store usage.
 */
function runIdempotencyPrune() {
  var MODULE = 'IdempotencyPruneJob';
  var result = IdempotencyEngine.pruneExpired({ dryRun: false });
  var usage  = IdempotencyEngine.getStoreUsage();
  result.storeChars = usage.chars;
  result.storePct   = usage.pct;

  Logger.info('IDEMPOTENCY_PRUNE_DONE', { module: MODULE, result: result });

  if (usage.pct >= IDEM_STORE_ALERT_PCT_) {
    Logger.error('IDEMPOTENCY_STORE_HIGH', {
      module:  MODULE,
      message: 'Script Properties store is ' + usage.pct + '% full after nightly prune (alert at ' +
               IDEM_STORE_ALERT_PCT_ + '%). Idempotency marks fail open when it reaches 100%.',
      usage:   usage,
      legacy_unstamped_keys: result.legacySkipped
    });
  }
  return result;
}

/** Read-only preview of what tonight's prune would delete. */
function previewIdempotencyPrune() {
  var r = IdempotencyEngine.pruneExpired({ dryRun: true });
  var u = IdempotencyEngine.getStoreUsage();
  console.log('Store: ' + u.chars + ' chars (' + u.pct + '%), ' + u.keys + ' properties, ' + u.idemKeys + ' IDEM_*');
  console.log('Allow-listed keys scanned: ' + r.scanned + ' | eligible (> ' + r.ttlDays + ' days): ' +
              r.eligible + ' | legacy unstamped: ' + r.legacySkipped);
  return r;
}

/** Installs the daily 02:00 trigger. Idempotent; touches only its own handler. */
function runInstallIdempotencyPruneTrigger() {
  runRemoveIdempotencyPruneTrigger();
  ScriptApp.newTrigger(IDEM_PRUNE_HANDLER_).timeBased().everyDays(1).atHour(2).create();
  console.log('Installed daily 02:00 trigger → ' + IDEM_PRUNE_HANDLER_ + '()');
}

/** Removes the 02:00 prune trigger. Leaves every other trigger alone. */
function runRemoveIdempotencyPruneTrigger() {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === IDEM_PRUNE_HANDLER_) {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  console.log('Removed ' + removed + ' ' + IDEM_PRUNE_HANDLER_ + ' trigger(s).');
}

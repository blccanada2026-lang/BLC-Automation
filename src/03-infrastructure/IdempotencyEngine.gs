// ============================================================
// IdempotencyEngine.gs — BLC Nexus T3 Infrastructure
// src/03-infrastructure/IdempotencyEngine.gs
//
// Prevents duplicate processing of form submissions and migration
// events. Uses ScriptProperties for persistence across executions
// with an in-memory cache for speed within a single run.
//
// Interface: checkAndMark(key) → true if first time, false if duplicate
//
// PQ-2 (2026-12-02): each mark stores its date (YYYY-MM-DD, script TZ)
// instead of '1', so allow-listed handler keys can be pruned after
// Config.LIMITS.idempotencyTtlDays by pruneExpired() (nightly, see
// IdempotencyPruneJob.gs). The read path ignores the value, so legacy
// '1' keys still count as duplicates. The store is Apps Script's 512K
// Script Properties quota — shared with secrets and config.
//
// LOAD ORDER: After Logger.gs
// DEPENDENCIES: Config (LIMITS), Logger — resolved at call time
// ============================================================

var IdempotencyEngine = (function () {

  var MODULE   = 'IdempotencyEngine';
  var PREFIX   = 'IDEM_';
  var cache_   = {};   // resets each execution — backed by ScriptProperties
  var storeFullLogged_ = false;   // one ERROR per execution, not one per key

  var STORE_LIMIT_CHARS = 512000;
  var STAMP_RE_         = /^\d{4}-\d{2}-\d{2}$/;
  var DAY_MS_           = 86400000;
  // Wall-clock budget for prune loops (Rule P1). HealthMonitor.isApproachingLimit()
  // is inert unless startExecution() ran, and its 20s warn threshold would stop a
  // nightly prune after a few dozen deletes — same 4.5-min guard as MigrationReplayEngine.
  var PRUNE_TIME_BUDGET_MS = 270000;

  // Keys (after PREFIX) that pruneExpired() may delete. Allow-list only:
  // each is backed by a FACT-level isDuplicate_() in its handler, or (for
  // PERF_RATING) contains a random id and can never match again. Every
  // other prefix — WL_AMEND_/WL_VOID_/WL_REASSIGN_ (their only guard),
  // MIGR-*, RECON-*, one-off fixer keys, unknown prefixes — is never pruned.
  var PRUNABLE_PREFIXES = ['WORK_LOG_', 'JOB_CREATE_', 'QC_SUBMIT_', 'PERF_RATING|'];

  /**
   * Checks whether `key` has been processed before.
   * If not, marks it as processed and returns true (caller should proceed).
   * If already processed, returns false (caller should skip).
   *
   * @param {string} key  Unique idempotency key (e.g. source_submission_id)
   * @returns {boolean}
   */
  function checkAndMark(key) {
    if (!key) return true; // no key = cannot deduplicate — allow through

    if (cache_[key]) return false;

    var props    = PropertiesService.getScriptProperties();
    var propKey  = PREFIX + key;

    if (props.getProperty(propKey) !== null) {
      cache_[key] = true;
      return false;
    }

    try {
      props.setProperty(propKey, today_());
    } catch (e) {
      // ScriptProperties full — allow through to avoid silent data loss
      // (the handler's FACT-level duplicate check still runs), but log at
      // ERROR so ExecutionHealthMonitor emails within 15 minutes.
      if (!storeFullLogged_) {
        storeFullLogged_ = true;
        Logger.error('IDEMPOTENCY_STORE_FULL', { module: MODULE, key: key, error: e.message });
      }
      return true;
    }

    cache_[key] = true;
    return true;
  }

  /**
   * Removes a key from both the in-memory cache and ScriptProperties.
   * Use when a handler fails partway through and the write must be retried.
   *
   * @param {string} key
   */
  function clear(key) {
    if (!key) return;
    delete cache_[key];
    try {
      PropertiesService.getScriptProperties().deleteProperty(PREFIX + key);
    } catch (e) {
      Logger.warn('IDEMPOTENCY_CLEAR_FAILED', { module: MODULE, key: key, error: e.message });
    }
  }

  /**
   * Resets the in-memory cache. Does NOT touch ScriptProperties.
   * Useful in test suites where you want a fresh in-memory state
   * without clearing the persistent store.
   */
  function resetCache() {
    cache_ = {};
  }

  /** Today as YYYY-MM-DD in the script's time zone. */
  function today_() {
    return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }

  /** Whole days from stamp to today; both YYYY-MM-DD. */
  function ageDays_(stamp, today) {
    return Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(stamp + 'T00:00:00Z')) / DAY_MS_);
  }

  /** True if the full property name is an allow-listed handler key. */
  function isPrunableKey(propKey) {
    if (propKey.indexOf(PREFIX) !== 0) return false;
    var rest = propKey.substring(PREFIX.length);
    for (var i = 0; i < PRUNABLE_PREFIXES.length; i++) {
      if (rest.indexOf(PRUNABLE_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  /**
   * Store size as Apps Script counts it (key + value chars).
   * @returns {{keys: number, idemKeys: number, chars: number, pct: number}}
   */
  function getStoreUsage() {
    var all = PropertiesService.getScriptProperties().getProperties();
    var keys = Object.keys(all), chars = 0, idem = 0;
    keys.forEach(function (k) {
      chars += k.length + String(all[k]).length;
      if (k.indexOf(PREFIX) === 0) idem++;
    });
    return { keys: keys.length, idemKeys: idem, chars: chars,
             pct: Math.round(1000 * chars / STORE_LIMIT_CHARS) / 10 };
  }

  /**
   * Deletes allow-listed keys whose stamp is more than
   * Config.LIMITS.idempotencyTtlDays old. Legacy '1' values (unknown age)
   * and malformed values are skipped. Per-key deleteProperty() only —
   * never deleteAllProperties() or setProperties(obj, true).
   *
   * @param {{dryRun?: boolean, maxDeletes?: number, timeBudgetMs?: number}} [opts]  dryRun defaults to true.
   * @returns {{dryRun: boolean, scanned: number, eligible: number, deleted: number,
   *            legacySkipped: number, partial: boolean, ttlDays: number}}
   */
  function pruneExpired(opts) {
    opts = opts || {};
    var dryRun     = opts.dryRun !== false;
    var maxDeletes = opts.maxDeletes || 500;
    var budgetMs   = opts.timeBudgetMs || PRUNE_TIME_BUDGET_MS;
    var started    = Date.now();
    var ttl        = Config.LIMITS.idempotencyTtlDays;
    var today      = today_();

    var store = PropertiesService.getScriptProperties();
    var all   = store.getProperties();
    var eligible = [], legacySkipped = 0, scanned = 0;

    Object.keys(all).forEach(function (k) {
      if (!isPrunableKey(k)) return;
      scanned++;
      var v = String(all[k]);
      if (!STAMP_RE_.test(v)) { legacySkipped++; return; }
      if (ageDays_(v, today) > ttl) eligible.push(k);
    });

    var deleted = 0, partial = false;
    if (!dryRun) {
      for (var i = 0; i < eligible.length; i++) {
        if (deleted >= maxDeletes) { partial = true; break; }
        if (i > 0 && i % 20 === 0 && Date.now() - started > budgetMs) {   // Rule P1
          partial = true;
          Logger.warn('IDEMPOTENCY_PRUNE_QUOTA_CUTOFF', { module: MODULE, deleted: deleted, eligible: eligible.length });
          break;
        }
        store.deleteProperty(eligible[i]);
        delete cache_[eligible[i].substring(PREFIX.length)];
        deleted++;
      }
    }

    return { dryRun: dryRun, scanned: scanned, eligible: eligible.length, deleted: deleted,
             legacySkipped: legacySkipped, partial: partial, ttlDays: ttl };
  }

  return {
    checkAndMark:  checkAndMark,
    clear:         clear,
    resetCache:    resetCache,
    pruneExpired:  pruneExpired,
    getStoreUsage: getStoreUsage,
    isPrunableKey: isPrunableKey,
    today:         today_
  };

}());

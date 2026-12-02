// ============================================================
// IdempotencyPropertiesMaintenance.gs — BLC Nexus T3 Infrastructure
// src/03-infrastructure/IdempotencyPropertiesMaintenance.gs
//
// One-off maintenance for IdempotencyEngine.gs's accumulated Script
// Properties. checkAndMark() writes a permanent IDEM_<key> property per
// processed event and never expires them; historical migration events
// (IDEM_MIGR-WL-*) will never replay, so their markers are pure cruft.
// Found 2026-09-01 via diagnosePropertiesQuota(): store was intermittently
// hitting Apps Script's 500KB PropertiesService limit since 2026-07-22
// (2,705 failed writes, 0 confirmed duplicate FACT rows resulting from
// them — see CTO_TASK_QUEUE.md TASK PQ-1 for full investigation).
//
// PQ-2 (2026-12-02): store full again since 2026-11-11. Purge generalized
// from IDEM_MIGR-WL-* to every migration-replay key class (IDEM_MIGR_CLASSES_
// below). BATCH-004's earlier exclusion is replaced by a per-(class, batch)
// gate: a key is deleted only when every VALID MIGRATION_NORMALIZED row for
// its entity_type + batch is REPLAYED (the replay engine's primary guard
// would skip all of them anyway), no trigger can reach a migration replay or
// import, and the key is present in the newest Drive export (the undo path).
// Recon-filler keys (RECON-*, per-filler prefixes) and one-off fixer keys
// are NOT migration-replay keys and are never touched here.
//
// LOAD ORDER: After IdempotencyEngine.gs
// DEPENDENCIES: IdempotencyEngine, DAL, Config, DriveApp, ScriptApp
// ============================================================

/**
 * Read-only. Reports how many Script Properties match the historical
 * migration idempotency-key prefix, bucketed by BATCH tag, plus a census
 * of what the non-matching residual properties actually are.
 */
function censusIdemMigrKeys() {
  var PREFIX = 'IDEM_MIGR-WL-';
  var props = PropertiesService.getScriptProperties().getProperties();
  var allKeys = Object.keys(props);

  var matched = allKeys.filter(function(k) { return k.indexOf(PREFIX) === 0; });
  var unmatched = allKeys.filter(function(k) { return k.indexOf(PREFIX) !== 0; });

  console.log('Total properties: ' + allKeys.length);
  console.log('Matching "' + PREFIX + '": ' + matched.length);
  console.log('NOT matching (residual): ' + unmatched.length);
  console.log('');

  console.log('=== Matched keys, bucketed by BATCH tag ===');
  var batchCounts = {};
  var noBatchSample = [];
  matched.forEach(function(k) {
    var m = k.match(/BATCH-\d+(-[A-Z-]+)?/);
    var tag = m ? m[0] : 'NO_BATCH_TAG';
    batchCounts[tag] = (batchCounts[tag] || 0) + 1;
    if (tag === 'NO_BATCH_TAG' && noBatchSample.length < 10) noBatchSample.push(k);
  });
  Object.keys(batchCounts).sort().forEach(function(tag) {
    console.log('  ' + tag + ': ' + batchCounts[tag]);
  });
  if (noBatchSample.length) {
    console.log('  Sample NO_BATCH_TAG keys:');
    noBatchSample.forEach(function(k) { console.log('    ' + k); });
  }

  console.log('');
  console.log('=== Top 20 prefixes among NON-matching (residual) keys ===');
  var prefixCounts = {};
  var prefixBytes = {};
  unmatched.forEach(function(k) {
    var value = props[k];
    var size = k.length + (value ? value.length : 0);
    var prefix = k.split('_').slice(0, 2).join('_');
    prefixCounts[prefix] = (prefixCounts[prefix] || 0) + 1;
    prefixBytes[prefix] = (prefixBytes[prefix] || 0) + size;
  });
  var prefixes = Object.keys(prefixCounts).sort(function(a, b) { return prefixBytes[b] - prefixBytes[a]; });
  prefixes.slice(0, 20).forEach(function(p) {
    console.log('  ' + p + ':  count=' + prefixCounts[p] + '  bytes=' + prefixBytes[p]);
  });
  if (prefixes.length > 20) {
    console.log('  ... (' + (prefixes.length - 20) + ' more prefixes not shown, ' + prefixes.length + ' total)');
  }
}


var IDEM_MIGR_CLASSES_ = {
  'IDEM_MIGR-WL-':     'WORK_LOG',
  'IDEM_MIGR-JOB-':    'JOB',
  'IDEM_MIGR-CLIENT-': 'CLIENT',
  'IDEM_MIGR-STAFF-':  'STAFF',
  'IDEM_MIGR-BILL-':   'BILLING',
  'IDEM_MIGR-PAY-':    'PAYROLL'
};
var IDEM_MIGR_EXPORT_PREFIX_ = 'idem_migr_export_';
var IDEM_MIGR_PURGE_LIMIT_   = 1000;
var IDEM_MIGR_TRIGGER_RE_    = /replay|import|normaliz|recon|fill/i;

/** Returns the IDEM_MIGR_CLASSES_ prefix a key belongs to, or null. */
function idemMigrClassOf_(key) {
  var prefixes = Object.keys(IDEM_MIGR_CLASSES_);
  for (var i = 0; i < prefixes.length; i++) {
    if (key.indexOf(prefixes[i]) === 0) return prefixes[i];
  }
  return null;
}

/** Migration batch a key was written for — every replay key ends in '-' + batch. */
function idemMigrBatchOf_(key) {
  var i = key.lastIndexOf('BATCH-');
  return i === -1 ? null : key.substring(i);
}

/**
 * Read-only. Exports ALL migration-replay keys (every IDEM_MIGR_CLASSES_
 * prefix) with their values to one Drive file — the undo path for
 * purgeIdemMigrKeysBatch(), which deletes only keys present in the newest
 * such file. Never exports any other property.
 * @returns {number} keys exported
 */
function exportIdemMigrKeysBeforePurge() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var matched = Object.keys(props).filter(function(k) { return idemMigrClassOf_(k) !== null; });

  var lines = ['IDEM_MIGR-* properties export (pre-purge backup) — ' + new Date().toISOString(),
               'Total keys: ' + matched.length, ''];
  matched.forEach(function(k) { lines.push(k + ' = ' + props[k]); });

  var filename = IDEM_MIGR_EXPORT_PREFIX_ + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
  var file = DriveApp.createFile(filename, lines.join('\n'), MimeType.PLAIN_TEXT);
  console.log('Exported ' + matched.length + ' keys to: ' + file.getUrl() + ' (file id ' + file.getId() + ')');
  return matched.length;
}

/**
 * Read-only. Reports how many Script Properties match the historical
 * migration idempotency-key prefix, with a sample of matched keys, so the
 * set can be eyeballed before purgeIdemMigrKeysBatch() deletes anything.
 */
function previewIdemMigrKeyPurge() {
  var PREFIX = 'IDEM_MIGR-WL-';
  var props = PropertiesService.getScriptProperties().getProperties();
  var allKeys = Object.keys(props);
  var targetKeys = allKeys.filter(function(k) { return k.indexOf(PREFIX) === 0; });

  console.log('Total properties in store: ' + allKeys.length);
  console.log('Keys matching prefix "' + PREFIX + '": ' + targetKeys.length);
  console.log('');
  console.log('=== First 10 matched keys ===');
  targetKeys.slice(0, 10).forEach(function(k, i) { console.log('  ' + (i + 1) + ': ' + k); });
  console.log('');
  console.log('=== Last 10 matched keys ===');
  targetKeys.slice(-10).forEach(function(k, i) {
    console.log('  ' + (targetKeys.length - 10 + i + 1) + ': ' + k);
  });
}


/**
 * Restores migration-replay keys from an export written by
 * exportIdemMigrKeysBeforePurge() (or selfTestRestoreRoundTrip()'s
 * disposable copy of the same format). The property's existence is the
 * marker, so restoration is a plain setProperty() replay of each exported
 * line. This is the actual undo path for the purge below.
 *
 * @param {string} fileId  Drive file ID of the export to restore from.
 * @returns {number}  Count of keys restored.
 */
function restoreIdemMigrKeysFromExport(fileId) {
  var file = DriveApp.getFileById(fileId);
  var content = file.getBlob().getDataAsString();
  var lines = content.split('\n');
  var props = PropertiesService.getScriptProperties();

  var restored = 0;
  lines.forEach(function(line) {
    var idx = line.indexOf(' = ');
    if (idx === -1) return; // header/blank lines, not a key=value row
    var key = line.substring(0, idx);
    var value = line.substring(idx + 3);
    if (idemMigrClassOf_(key) === null) return; // safety: only restore migration-replay keys
    props.setProperty(key, value);
    restored++;
  });

  console.log('Restored ' + restored + ' keys from export file ' + fileId);
  return restored;
}

/**
 * Self-contained round-trip test of the export → delete → restore path.
 * Samples 3 REAL, already-existing migration-replay keys (any
 * IDEM_MIGR_CLASSES_ prefix; PQ-1 purged the BATCH-002 keys this used to
 * sample) rather than creating new dummy keys: the store has been intermittently AT its 500KB
 * limit (confirmed 2026-09-01), so any setProperty() of a brand-new key can
 * fail. Deleting then restoring the SAME existing key is space-neutral —
 * needs no spare quota — and still proves the exact mechanism the purge
 * depends on. Ends net-zero on real data: the 3 sampled keys are deleted,
 * then immediately restored to their original values, so nothing is
 * actually lost even mid-test.
 */
function selfTestRestoreRoundTrip() {
  var SAMPLE_SIZE = 3;

  var props = PropertiesService.getScriptProperties();
  var allProps = props.getProperties();
  var candidates = Object.keys(allProps).filter(function(k) {
    return idemMigrClassOf_(k) !== null;
  });

  if (candidates.length < SAMPLE_SIZE) {
    console.log('Not enough migration-replay keys to sample (' + candidates.length + ' found). Aborting.');
    return;
  }

  var testKeys = candidates.slice(0, SAMPLE_SIZE);
  var originalValues = {};
  testKeys.forEach(function(k) { originalValues[k] = allProps[k]; });

  console.log('Sampling ' + testKeys.length + ' REAL existing migration-replay keys:');
  testKeys.forEach(function(k) { console.log('  ' + k + ' = ' + originalValues[k]); });

  var lines = ['SELF-TEST export (real keys, will be restored) — ' + new Date().toISOString(),
               'Total keys: ' + testKeys.length, ''];
  testKeys.forEach(function(k) { lines.push(k + ' = ' + originalValues[k]); });
  var filename = 'selftest_restore_' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
  var file = DriveApp.createFile(filename, lines.join('\n'), MimeType.PLAIN_TEXT);
  console.log('Exported to: ' + file.getUrl());

  testKeys.forEach(function(k) { props.deleteProperty(k); });
  var allGone = testKeys.every(function(k) { return props.getProperty(k) === null; });
  console.log('Deleted (simulating purge). All gone: ' + allGone);

  var restoredCount = restoreIdemMigrKeysFromExport(file.getId());
  var allRestored = testKeys.every(function(k) { return props.getProperty(k) === originalValues[k]; });
  console.log('Restore reported ' + restoredCount + ' keys. All correctly restored to original values: ' + allRestored);

  file.setTrashed(true);
  console.log('Cleanup: test export file trashed. Real keys left restored (not deleted again).');
  console.log('');
  console.log(allGone && allRestored && restoredCount === testKeys.length
    ? 'ROUND-TRIP TEST PASSED'
    : 'ROUND-TRIP TEST FAILED — do not trust the restore path until this is fixed.');
}


/**
 * Read-only. For every (key class, batch) group present in the store,
 * reports how many VALID MIGRATION_NORMALIZED rows for that entity_type +
 * batch are not REPLAYED. A group is clean only when that count is 0 and
 * the batch has rows at all. Also lists any installed trigger whose handler
 * could reach a migration replay/import — any such trigger blocks the purge.
 *
 * @returns {{groups: Object, triggersOk: boolean, blockingTriggers: string[]}}
 */
function verifyIdemMigrPurgeSafety() {
  var MODULE = 'IdempotencyPropertiesMaintenance';
  var keys = Object.keys(PropertiesService.getScriptProperties().getProperties());

  var totals = {}, open = {};
  DAL.readAll(Config.TABLES.MIGRATION_NORMALIZED, { callerModule: MODULE }).forEach(function(r) {
    if (String(r.validation_status || '') !== 'VALID') return;
    var g = r.entity_type + '|' + r.migration_batch;
    totals[g] = (totals[g] || 0) + 1;
    if (String(r.replay_status || '') !== 'REPLAYED') open[g] = (open[g] || 0) + 1;
  });

  var groups = {};
  keys.forEach(function(k) {
    var cls = idemMigrClassOf_(k);
    if (!cls) return;
    var batch = idemMigrBatchOf_(k);
    var id = cls + '|' + (batch || '(no batch)');
    if (!groups[id]) {
      var ng = IDEM_MIGR_CLASSES_[cls] + '|' + batch;
      var normRows = batch ? (totals[ng] || 0) : 0;
      var openRows = batch ? (open[ng] || 0) : 0;
      groups[id] = { prefix: cls, batch: batch, keys: 0, normRows: normRows, openRows: openRows,
                     clean: !!batch && normRows > 0 && openRows === 0 };
    }
    groups[id].keys++;
  });

  var blocking = ScriptApp.getProjectTriggers()
    .map(function(t) { return t.getHandlerFunction(); })
    .filter(function(h) { return IDEM_MIGR_TRIGGER_RE_.test(h); });

  console.log('=== Migration-replay key groups (class | batch: keys, VALID norm rows, not REPLAYED -> status) ===');
  Object.keys(groups).sort().forEach(function(id) {
    var g = groups[id];
    console.log('  ' + id + ': ' + g.keys + ' keys, ' + g.normRows + ' rows, ' + g.openRows + ' open -> ' +
                (g.clean ? 'CLEAN' : 'NOT CLEAN (will be skipped)'));
  });
  console.log(blocking.length ? 'BLOCKING TRIGGERS: ' + blocking.join(', ') : 'No migration triggers installed.');

  return { groups: groups, triggersOk: blocking.length === 0, blockingTriggers: blocking };
}

/** Newest non-trashed export file from exportIdemMigrKeysBeforePurge(), or null. */
function latestIdemMigrExport_() {
  var it = DriveApp.searchFiles('title contains "' + IDEM_MIGR_EXPORT_PREFIX_ + '" and trashed = false');
  var newest = null;
  while (it.hasNext()) {
    var f = it.next();
    if (f.getName().indexOf(IDEM_MIGR_EXPORT_PREFIX_) !== 0) continue;
    if (!newest || f.getDateCreated().getTime() > newest.getDateCreated().getTime()) newest = f;
  }
  return newest;
}

/**
 * Deletes migration-replay idempotency keys in batches of up to 1,000.
 * Deletes a key only if ALL of these hold (re-checked fresh on every run):
 *   1. no installed trigger can reach a migration replay/import;
 *   2. its (class, batch) group is CLEAN per verifyIdemMigrPurgeSafety();
 *   3. it is present in the newest exportIdemMigrKeysBeforePurge() file.
 * Uses deleteProperty() per key only — never deleteAllProperties() or
 * setProperties(obj, true). Re-run until it reports PURGE COMPLETE.
 *
 * @returns {{deleted: number, remaining?: number, complete?: boolean,
 *            notInExport?: number, refused?: string}}
 */
function purgeIdemMigrKeysBatch() {
  var check = verifyIdemMigrPurgeSafety();
  if (!check.triggersOk) {
    return idemMigrRefuse_('migration trigger(s) installed: ' + check.blockingTriggers.join(', '));
  }
  var file = latestIdemMigrExport_();
  if (!file) {
    return idemMigrRefuse_('no export file found — run exportIdemMigrKeysBeforePurge() first');
  }

  var exported = {};
  file.getBlob().getDataAsString().split('\n').forEach(function(line) {
    var idx = line.indexOf(' = ');
    if (idx !== -1) exported[line.substring(0, idx)] = true;
  });

  var props = PropertiesService.getScriptProperties();
  var eligible = [], notInExport = 0;
  Object.keys(props.getProperties()).forEach(function(k) {
    var cls = idemMigrClassOf_(k);
    if (!cls) return;
    var g = check.groups[cls + '|' + (idemMigrBatchOf_(k) || '(no batch)')];
    if (!g || !g.clean) return;
    if (!exported[k]) { notInExport++; return; }
    eligible.push(k);
  });

  if (eligible.length === 0) {
    console.log('PURGE COMPLETE — no eligible keys remain. ' +
                (notInExport ? notInExport + ' clean key(s) are not in the export; re-export to include them.' : ''));
    return { deleted: 0, remaining: 0, complete: true, notInExport: notInExport };
  }

  var batch = eligible.slice(0, IDEM_MIGR_PURGE_LIMIT_);
  batch.forEach(function(k) { props.deleteProperty(k); });
  var remaining = eligible.length - batch.length;
  console.log('Deleted ' + batch.length + ' keys (export ' + file.getName() + '). ' +
              remaining + ' eligible remain — re-run to continue.');
  return { deleted: batch.length, remaining: remaining, complete: false, notInExport: notInExport };
}

function idemMigrRefuse_(reason) {
  console.log('REFUSED — nothing deleted: ' + reason);
  return { deleted: 0, refused: reason };
}

// ── PQ-2 PR 2: one-time stamp migration for legacy '1' keys ────

var IDEM_LEGACY_DELETE_LIMIT_ = 1000;
var IDEM_LEGACY_STAMP_CHUNK_  = 500;
var IDEM_LEGACY_TIME_BUDGET_MS_ = 270000;   // 4.5 min wall clock (Rule P1)

/**
 * One-time migration of allow-listed handler keys still holding the legacy
 * value '1' (unknown age), so the nightly prune can age them out. Each
 * key's queue item is looked up in STG_PROCESSING_QUEUE (created_at, falling
 * back to updated_at — created_at has a known gap):
 *   - item COMPLETED and older than the TTL       → delete now
 *   - item COMPLETED within the TTL               → stamp with the item's date
 *   - item not COMPLETED, not found, or undated   → stamp with today (kept a full TTL)
 *   - PERF_RATING| keys (random id, can never match again) → delete now
 * Deletes ≤1,000 per run via deleteProperty(); stamps via
 * setProperties(chunk, false) — never deleteAllOthers=true. Dry run unless
 * dryRun === false. Re-run until it reports 0 legacy keys.
 *
 * @param {boolean} [dryRun]  Pass false to write. Default true.
 * @returns {{dryRun: boolean, legacy: number, toDelete: number, stampItemDate: number,
 *            stampToday: number, deleted: number, stamped: number}}
 */
function migrateLegacyIdemKeys(dryRun) {
  var MODULE = 'IdempotencyPropertiesMaintenance';
  dryRun = dryRun !== false;
  var started = Date.now();
  var ttl   = Config.LIMITS.idempotencyTtlDays;
  var tz    = Session.getScriptTimeZone();
  var today = IdempotencyEngine.today();
  var store = PropertiesService.getScriptProperties();
  var all   = store.getProperties();

  var legacy = Object.keys(all).filter(function(k) {
    return all[k] === '1' && IdempotencyEngine.isPrunableKey(k);
  });

  var queue = {};
  DAL.readAll(Config.TABLES.STG_PROCESSING_QUEUE, { callerModule: MODULE }).forEach(function(r) {
    var t = new Date(r.created_at).getTime();
    if (isNaN(t)) t = new Date(r.updated_at).getTime();
    queue[String(r.queue_id || '').toUpperCase()] = { status: String(r.status || ''), t: t };
  });

  var toDelete = [], stamps = {}, stampItemDate = 0, stampToday = 0;
  legacy.forEach(function(k) {
    var rest = k.substring('IDEM_'.length);
    if (rest.indexOf('PERF_RATING|') === 0) { toDelete.push(k); return; }
    var qid  = rest.replace(/^(WORK_LOG|JOB_CREATE|QC_SUBMIT)_/, '');
    var item = queue[qid];
    if (!item || isNaN(item.t) || item.status !== 'COMPLETED') {
      stamps[k] = today; stampToday++; return;
    }
    var itemDate = Utilities.formatDate(new Date(item.t), tz, 'yyyy-MM-dd');
    var age = Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(itemDate + 'T00:00:00Z')) / 86400000);
    if (age > ttl) { toDelete.push(k); return; }
    stamps[k] = itemDate; stampItemDate++;
  });

  var result = { dryRun: dryRun, legacy: legacy.length, toDelete: toDelete.length,
                 stampItemDate: stampItemDate, stampToday: stampToday, deleted: 0, stamped: 0 };

  if (!dryRun) {
    // Deletes first — they free the room the stamps (+9 chars each) need.
    var batch = toDelete.slice(0, IDEM_LEGACY_DELETE_LIMIT_);
    for (var i = 0; i < batch.length; i++) {
      if (i > 0 && i % 20 === 0 && Date.now() - started > IDEM_LEGACY_TIME_BUDGET_MS_) break;   // Rule P1
      store.deleteProperty(batch[i]);
      result.deleted++;
    }
    var stampKeys = Object.keys(stamps);
    for (var j = 0; j < stampKeys.length; j += IDEM_LEGACY_STAMP_CHUNK_) {
      var chunk = {};
      stampKeys.slice(j, j + IDEM_LEGACY_STAMP_CHUNK_).forEach(function(k) { chunk[k] = stamps[k]; });
      store.setProperties(chunk, false);
      result.stamped += Object.keys(chunk).length;
    }
  }

  Logger.info('IDEM_LEGACY_MIGRATION', { module: MODULE, result: result });
  console.log((dryRun ? 'DRY RUN — ' : '') + 'legacy keys: ' + result.legacy +
              ' | delete: ' + result.toDelete + ' | stamp item date: ' + stampItemDate +
              ' | stamp today: ' + stampToday + ' | deleted: ' + result.deleted +
              ' | stamped: ' + result.stamped +
              (toDelete.length > result.deleted && !dryRun ? ' — re-run to continue deleting.' : ''));
  return result;
}

/** Live run of migrateLegacyIdemKeys() — writes. Raj approval required in PROD. */
function migrateLegacyIdemKeysLive() { return migrateLegacyIdemKeys(false); }

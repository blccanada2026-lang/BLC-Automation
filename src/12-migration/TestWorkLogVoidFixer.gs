// ============================================================
// TestWorkLogVoidFixer.gs — BLC Nexus T12 Migration
// src/12-migration/TestWorkLogVoidFixer.gs
//
// PROD contamination cleanup (R10.8). Two targets, same mechanism:
//
//   DS1      — 2026-06 + 2026-07 (Fix 4, already run in PROD)
//   WLD/TLM  — 2026-07 (WorkLogCorrectionHandlerTest leftovers,
//              +18h WLD / +30h TLM net as of 2026-12-07)
//
// Net-zero void (same pattern as OrphanJobNumberFixer.gs): each
// target entry gets a matching WORK_LOG_VOIDED row with the SAME
// job_number/actor_code/actor_role/work_date but NEGATED hours. This
// is required, not cosmetic — payroll, billing and bonus aggregation
// sum FACT_WORK_LOGS hours by actor_code regardless of
// DIM_STAFF_ROSTER active status.
//
// Rows never targeted (both targets):
//   - rows this fixer wrote itself (idempotency_key TEST_WORKLOG_VOID_*).
//     Without this, a re-run would negate its own voids and undo them.
//   - zero-hour rows (e.g. WORK_LOG_PERIOD_FIXED) — nothing to cancel.
// WLD/TLM only (skipCancelled):
//   - WORK_LOG_VOIDED rows, and any row a WORK_LOG_VOIDED row already
//     cancels ("Void of event_id <id>" in its notes) — the test suite
//     already voided those pairs to net zero. DS1 keeps its original
//     negate-everything behaviour so its PROD run stays reproducible.
//
// HOW TO RUN (Apps Script editor):
//   runTestWorkLogVoid()             — DS1 dry run
//   runTestWorkLogVoid_LIVE()        — DS1 live
//   runTestWorkLogVoidWldTlm()       — WLD/TLM dry run. No writes.
//   runTestWorkLogVoidWldTlm_LIVE()  — WLD/TLM live. Run dry run first.
//
// Idempotent: each write is guarded per original event_id by the
// partition's existing idempotency_keys plus IdempotencyEngine, so a
// partial prior run (crashed mid-loop) can be safely re-run.
// ============================================================

var TWLV_MODULE_     = 'TestWorkLogVoidFixer';
var TWLV_KEY_PREFIX_ = 'TEST_WORKLOG_VOID_';

/**
 * Builds a dry-run/live pair for one target.
 * @param {{ label: string, codes: string[], periods: string[], notes: string,
 *           skipCancelled: boolean, liveRunner: string }} cfg
 */
function makeTestWorkLogVoider_(cfg) {

  function cancelledIds_(rows) {
    var ids = {};
    rows.forEach(function(r) {
      if (String(r.event_type || '') !== Constants.EVENT_TYPES.WORK_LOG_VOIDED) return;
      var m = /Void of event_id ([0-9a-f-]{36})/i.exec(String(r.notes || ''));
      if (m) ids[m[1].toLowerCase()] = true;
    });
    return ids;
  }

  /** Returns { matches: [{ periodId, row }], doneKeys: { periodId: { key: true } } } */
  function findMatches_() {
    var matches = [], doneKeys = {};
    cfg.periods.forEach(function(periodId) {
      var rows;
      try {
        rows = DAL.readAll(Config.TABLES.FACT_WORK_LOGS, { callerModule: TWLV_MODULE_, periodId: periodId }) || [];
      } catch (e) {
        console.log('  [' + periodId + '] ERROR reading partition: ' + e.message);
        return;
      }
      doneKeys[periodId] = {};
      rows.forEach(function(r) { if (r.idempotency_key) doneKeys[periodId][String(r.idempotency_key)] = true; });
      var cancelled = cfg.skipCancelled ? cancelledIds_(rows) : {};

      rows.forEach(function(r) {
        var code = String(r.actor_code || '').trim().toUpperCase();
        if (cfg.codes.indexOf(code) === -1) return;
        if (String(r.idempotency_key || '').indexOf(TWLV_KEY_PREFIX_) === 0) return;
        if ((parseFloat(r.hours) || 0) === 0) return;
        if (cfg.skipCancelled) {
          if (String(r.event_type || '') === Constants.EVENT_TYPES.WORK_LOG_VOIDED) return;
          if (cancelled[String(r.event_id || '').toLowerCase()]) return;
        }
        matches.push({ periodId: periodId, row: r });
      });
    });
    return { matches: matches, doneKeys: doneKeys };
  }

  function hoursByCode_(matches) {
    var by = {};
    matches.forEach(function(m) {
      var c = String(m.row.actor_code || '').trim().toUpperCase();
      by[c] = Math.round(((by[c] || 0) + (parseFloat(m.row.hours) || 0)) * 100) / 100;
    });
    return by;
  }

  function runDryRun(actorEmail) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    var matches = findMatches_().matches;
    var totalHours = 0;

    console.log('=== Test work log void — ' + cfg.label + ' — DRY RUN ===');
    console.log('Partitions scanned: ' + cfg.periods.join(', '));
    console.log('Matching entries: ' + matches.length);
    console.log('');

    matches.forEach(function(m, i) {
      var hours = parseFloat(m.row.hours) || 0;
      totalHours += hours;
      console.log('[' + (i + 1) + '] partition=' + m.periodId +
        ' | actor=' + String(m.row.actor_code || '') +
        ' | event_id=' + String(m.row.event_id || '') +
        ' | job_number=' + String(m.row.job_number || '') +
        ' | work_date=' + String(m.row.work_date || '') +
        ' | hours=' + hours +
        ' | event_type=' + String(m.row.event_type || ''));
    });

    var byCode = hoursByCode_(matches);
    totalHours = Math.round(totalHours * 100) / 100;
    console.log('');
    console.log('--- SUMMARY ---');
    console.log('Entries that WOULD be voided: ' + matches.length);
    console.log('Hours that WOULD be voided, by actor: ' + JSON.stringify(byCode));
    console.log('Total hours that WOULD be voided: ' + totalHours);
    console.log('No changes made — run ' + cfg.liveRunner + '() to apply.');

    Logger.info('TEST_WORKLOG_VOID_DRY_RUN', { module: TWLV_MODULE_, target: cfg.label, matchCount: matches.length, totalHours: totalHours });

    return { dryRun: true, matchCount: matches.length, totalHours: totalHours, hoursByCode: byCode };
  }

  function runLive(actorEmail) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    var found   = findMatches_();
    var matches = found.matches;

    console.log('=== Test work log void — ' + cfg.label + ' — LIVE ===');
    console.log('Partitions scanned: ' + cfg.periods.join(', '));
    console.log('Matching entries: ' + matches.length);
    console.log('');

    var voided = 0, alreadyDone = 0, failed = 0, totalHoursVoided = 0;

    matches.forEach(function(m, i) {
      if (i > 0 && i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
        throw new Error('Quota limit approaching after ' + i + ' entries — re-run to continue (idempotent).');
      }
      var periodId        = m.periodId;
      var row             = m.row;
      var originalEventId = String(row.event_id || '');
      if (!originalEventId) return;

      var idKey = TWLV_KEY_PREFIX_ + originalEventId;

      // ── Already voided? (partition scan — covers a crashed/partial prior run) ──
      if (found.doneKeys[periodId] && found.doneKeys[periodId][idKey]) {
        alreadyDone++;
        console.log('[ALREADY VOIDED] event_id=' + originalEventId);
        return;
      }

      // ── Idempotency (Rule D1) ────────────────────────────────
      if (!IdempotencyEngine.checkAndMark(idKey)) {
        alreadyDone++;
        console.log('[ALREADY VOIDED — idempotency key] event_id=' + originalEventId);
        return;
      }

      var hours = parseFloat(row.hours) || 0;

      try {
        DAL.appendRow(Config.TABLES.FACT_WORK_LOGS, {
          event_id:        Identifiers.generateId(),
          job_number:      row.job_number || '',
          period_id:       periodId,
          event_type:      Constants.EVENT_TYPES.WORK_LOG_VOIDED,
          timestamp:       new Date().toISOString(),
          actor_code:      row.actor_code || '',
          actor_role:      row.actor_role || '',
          hours:           -hours,
          work_date:       row.work_date || '',
          notes:           cfg.notes + ' (original event_id ' + originalEventId + ')',
          idempotency_key: idKey,
          payload_json:    row.payload_json || ''
        }, { callerModule: TWLV_MODULE_, periodId: periodId });

        console.log('[VOIDED] event_id=' + originalEventId + ' | actor=' + (row.actor_code || '') +
          ' | job_number=' + (row.job_number || '') + ' | hours=' + hours + ' | partition=' + periodId);
        voided++;
        totalHoursVoided += hours;
      } catch (e) {
        IdempotencyEngine.clear(idKey);
        Logger.error('TEST_WORKLOG_VOID_FAIL', { module: TWLV_MODULE_, event_id: originalEventId, error: e.message });
        console.log('[FAILED] event_id=' + originalEventId + ' — ' + e.message);
        failed++;
      }
    });

    totalHoursVoided = Math.round(totalHoursVoided * 100) / 100;
    console.log('');
    console.log('--- SUMMARY ---');
    console.log('Voided: ' + voided);
    console.log('Already voided (idempotent skip): ' + alreadyDone);
    console.log('Failed: ' + failed);
    console.log('Total hours voided: ' + totalHoursVoided);

    Logger.info('TEST_WORKLOG_VOID_DONE', {
      module: TWLV_MODULE_, target: cfg.label, voided: voided, alreadyDone: alreadyDone, failed: failed, totalHoursVoided: totalHoursVoided
    });

    return { voided: voided, alreadyDone: alreadyDone, failed: failed, totalHoursVoided: totalHoursVoided };
  }

  return { runDryRun: runDryRun, runLive: runLive };
}

var TestWorkLogVoidFixer = makeTestWorkLogVoider_({
  label:         'actor_code="DS1"',
  codes:         ['DS1'],
  periods:       ['2026-06', '2026-07'],
  notes:         'Voided — test artifact from PROD test suite contamination',
  skipCancelled: false,
  liveRunner:    'runTestWorkLogVoid_LIVE'
});

var TestWorkLogVoidFixerWldTlm = makeTestWorkLogVoider_({
  label:         'actor_code in WLD, TLM (R10.8)',
  codes:         ['WLD', 'TLM'],
  periods:       ['2026-07'],
  notes:         'Voided — R10.8 test artifact (WorkLogCorrectionHandlerTest) from PROD test suite contamination',
  skipCancelled: true,
  liveRunner:    'runTestWorkLogVoidWldTlm_LIVE'
});

// ── Top-level runners ─────────────────────────────────────────

/** Dry run — lists every FACT_WORK_LOGS entry with actor_code='DS1' in 2026-06/2026-07. No writes. */
function runTestWorkLogVoid() {
  var email = Session.getActiveUser().getEmail();
  return TestWorkLogVoidFixer.runDryRun(email);
}

/** Live — voids (net-zero) every matching DS1 entry. Run dry run first. */
function runTestWorkLogVoid_LIVE() {
  var email = Session.getActiveUser().getEmail();
  return TestWorkLogVoidFixer.runLive(email);
}

/** Dry run — lists the WLD/TLM 2026-07 entries that still carry hours. No writes. */
function runTestWorkLogVoidWldTlm() {
  var email = Session.getActiveUser().getEmail();
  return TestWorkLogVoidFixerWldTlm.runDryRun(email);
}

/** Live — voids (net-zero) every WLD/TLM 2026-07 entry the dry run lists. CTO approval required. */
function runTestWorkLogVoidWldTlm_LIVE() {
  var email = Session.getActiveUser().getEmail();
  return TestWorkLogVoidFixerWldTlm.runLive(email);
}

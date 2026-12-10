// ============================================================
// TimesheetConfirmationTriggers.gs — BLC Nexus T11 Reporting
// src/11-reporting/TimesheetConfirmationTriggers.gs
//
// Priority 1 step 9 (2026-12-10). One daily time trigger:
//   runTimesheetConfirmationNotifications()  (TimesheetConfirmationNotifier.gs)
// at ~01:00 script time. With the script time zone America/Regina that is
// ~12:30 IST — after the server-side period close (midnight Regina =
// 11:30 IST), so the "ready for review" email never points designers at a
// period the portal still shows as open. Day 1 / 3 / 5 are worked out on
// each run, so one daily trigger covers the 1st and 16th close and both
// reminders; no per-period triggers.
//
// Run from the Apps Script editor (DEV and PROD):
//   runInstallTimesheetConfirmationTrigger()  — idempotent; replaces only its own trigger
//   runRemoveTimesheetConfirmationTrigger()
//   runCheckTimesheetConfirmationTrigger()    — prints whether it is installed
// In DEV the job only logs (never emails staff) — safe to install there.
// ============================================================

var TSC_TRIGGER_HANDLER_ = 'runTimesheetConfirmationNotifications';
var TSC_TRIGGER_TZ_      = 'America/Regina';

function tscTriggers_() {
  return ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === TSC_TRIGGER_HANDLER_;
  });
}

/** Installs the daily ~01:00 trigger. Idempotent; touches only its own handler. */
function runInstallTimesheetConfirmationTrigger() {
  var tz = Session.getScriptTimeZone();
  if (tz !== TSC_TRIGGER_TZ_) {
    console.log('⚠️ Script time zone is ' + tz + ', expected ' + TSC_TRIGGER_TZ_ +
                ' — 01:00 here may fire before the portal treats the period as closed. Check Project Settings.');
  }
  runRemoveTimesheetConfirmationTrigger();
  ScriptApp.newTrigger(TSC_TRIGGER_HANDLER_).timeBased().everyDays(1).atHour(1).create();
  Logger.info('TS_CONFIRM_TRIGGER_INSTALLED', { module: 'TimesheetConfirmationTriggers', tz: tz });
  console.log('✅ Installed daily ~01:00 (' + tz + ') trigger → ' + TSC_TRIGGER_HANDLER_ + '()' +
              (Config.isDev() ? '  [DEV: logs only, no staff emails]' : ''));
}

/** Removes the trigger. Leaves every other trigger alone. */
function runRemoveTimesheetConfirmationTrigger() {
  var removed = 0;
  tscTriggers_().forEach(function (t) { ScriptApp.deleteTrigger(t); removed++; });
  console.log(removed ? 'Removed ' + removed + ' ' + TSC_TRIGGER_HANDLER_ + ' trigger(s).' : 'No ' + TSC_TRIGGER_HANDLER_ + ' trigger found.');
  return removed;
}

/** Prints and returns whether exactly one trigger is installed. */
function runCheckTimesheetConfirmationTrigger() {
  var n = tscTriggers_().length;
  console.log(n === 1 ? '✅ ' + TSC_TRIGGER_HANDLER_ + ' trigger installed.'
            : n === 0 ? '❌ Not installed — run runInstallTimesheetConfirmationTrigger().'
            : '⚠️ ' + n + ' triggers found — run runInstallTimesheetConfirmationTrigger() to reset to one.');
  return { installed: n === 1, count: n };
}

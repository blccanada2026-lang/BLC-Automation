/** timesheet-confirmation-triggers.test.js — Priority 1 step 9 (2026-12-10) */
const fs = require('fs'), path = require('path');
let triggers, created, tz;
beforeEach(() => {
  tz = 'America/Regina'; created = [];
  const mk = (fn) => ({ getHandlerFunction: () => fn });
  triggers = [mk('runQueueProcessor'), mk('runTimesheetConfirmationNotifications'), mk('runTimesheetConfirmationNotifications')];
  global.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t) => { triggers.splice(triggers.indexOf(t), 1); },
    newTrigger: (fn) => { const b = { cfg: { fn } };
      const chain = { timeBased: () => chain, everyDays: (n) => (b.cfg.days = n, chain), atHour: (h) => (b.cfg.hour = h, chain),
                      create: () => { created.push(b.cfg); triggers.push(mk(fn)); } };
      return chain; }
  };
  global.Session = { getScriptTimeZone: () => tz };
  global.Logger = { info() {} };
  global.Config = { isDev: () => false };
  global.console = Object.assign({}, console, { log: () => {} });
  (0, eval)(fs.readFileSync(path.join(__dirname, '../src/11-reporting/TimesheetConfirmationTriggers.gs'), 'utf8'));
});

test('install replaces duplicates with exactly one daily 01:00 trigger and leaves others alone', () => {
  runInstallTimesheetConfirmationTrigger();
  expect(created).toEqual([{ fn: 'runTimesheetConfirmationNotifications', days: 1, hour: 1 }]);
  expect(triggers.map(t => t.getHandlerFunction()).sort()).toEqual(['runQueueProcessor', 'runTimesheetConfirmationNotifications']);
  expect(runCheckTimesheetConfirmationTrigger()).toEqual({ installed: true, count: 1 });
  runInstallTimesheetConfirmationTrigger();
  expect(runCheckTimesheetConfirmationTrigger().count).toBe(1);
});

test('remove deletes only its own; check reports missing', () => {
  expect(runRemoveTimesheetConfirmationTrigger()).toBe(2);
  expect(triggers.map(t => t.getHandlerFunction())).toEqual(['runQueueProcessor']);
  expect(runCheckTimesheetConfirmationTrigger()).toEqual({ installed: false, count: 0 });
});

test('the trigger handler exists as a top-level function', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/11-reporting/TimesheetConfirmationNotifier.gs'), 'utf8');
  expect(src).toMatch(/^function runTimesheetConfirmationNotifications\(\)/m);
});

/**
 * nov-billing-runners.test.js
 * The November 2026 editor runners must hit the right period, and the
 * dry-run runners must pass dryRun: true (live ones must not).
 */
const fs   = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src/09-billing/BillingEngine.gs'), 'utf8');
const start = src.indexOf('// ── November 2026 runners');
const end   = src.indexOf('/**\n * Diagnostic: shows per-client, per-event-type hour breakdown for June 1-15.');

let calls;
beforeEach(() => {
  calls = [];
  global.Logger = { info: () => {} };
  global.console = Object.assign({}, console, { log: () => {} });
  global.BillingEngine = { runBillingRun: (actor, opts) => { calls.push(['run', opts]); return {}; } };
  global.runPreBillingReport = (pid) => calls.push(['report', pid]);
  (0, eval)(src.slice(start, end));
});

test.each([['11A', '2026-11A'], ['11B', '2026-11B']])('%s runners use %s', (sfx, pid) => {
  global['runPreBillingReport_' + sfx]();
  global['runBillingRunDryRun_' + sfx]();
  global['runBillingRunLive_' + sfx]();
  expect(calls).toEqual([
    ['report', pid],
    ['run', { periodId: pid, dryRun: true }],
    ['run', { periodId: pid }]
  ]);
});

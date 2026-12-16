/**
 * dal-timesheet-confirmations-registration.test.js
 *
 * Priority 1 step 1 (2026-12-09): FACT_TIMESHEET_CONFIRMATIONS is a
 * partitioned FACT table — append-only (A5 enforced by DAL), writable only by
 * TimesheetConfirmationHandler, and written to the partition named by the
 * caller (the CONFIRMED period's month), not the current month.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const T = 'FACT_TIMESHEET_CONFIRMATIONS';
let sheets, appended;

function sheet(header, rows) {
  const all = [header].concat(rows || []);
  return {
    getLastRow: () => all.length, getLastColumn: () => header.length,
    getRange: (r, c, nr, nc) => ({
      getValues: () => all.slice(r - 1, r - 1 + (nr || 1)).map(x => x.slice(0, nc || header.length)),
      setValues: () => {}
    }),
    appendRow: (v) => { appended.push(v); all.push(v); }
  };
}

beforeEach(() => {
  appended = [];
  sheets = {};
  global.SpreadsheetApp = { openById: () => ({ getSheetByName: (n) => sheets[n] || null, getSheets: () => [] }),
                            flush: () => {} };
  global.LockService = { getScriptLock: () => ({ waitLock: () => {}, tryLock: () => true, releaseLock: () => {} }) };
  global.Config = { getSpreadsheetId: () => 'MOCK', isDev: () => true, TABLES: {} };
  // January: the current month differs from the confirmed period's month
  global.Identifiers = { generateCurrentPeriodId: () => '2027-01', generatePartitionTabName: (t, p) => t + '|' + p };
  global.Logger = { log() {} };
  loadSrc('../src/setup/SetupScript.gs');
  loadSrc('../src/00-foundation/Config.gs');
  loadSrc('../src/01-dal/DAL.gs');
  global.DAL._resetForTesting();
  sheets[T + '|2026-12'] = sheet(SCHEMAS[T]);
});

const row = () => ({ event_id: 'E1', period_id: '2026-12B', person_code: 'DS1', client_code: 'TEST-CLIENT',
                     action: 'CONFIRMED', total_hours: 8, entries_hash: 'h', dispute_notes: '',
                     created_at: '2027-01-03T10:00:00Z', created_by: 'DS1', actor_role: 'DESIGNER',
                     idempotency_key: 'K1' });

test('Config + SCHEMAS + FACT_TABLE_NAMES carry the new table', () => {
  expect(Config.TABLES[T]).toBe(T);
  expect(SCHEMAS[T]).toEqual(['event_id', 'period_id', 'person_code', 'client_code', 'action',
    'total_hours', 'entries_hash', 'dispute_notes', 'created_at', 'created_by', 'actor_role', 'confirmed_on_behalf', 'idempotency_key']);
  expect(FACT_TABLE_NAMES).toContain(T);
});

test('a 2026-12B confirmation written on Jan 3 lands in |2026-12 when periodId is passed', () => {
  DAL.appendRow(T, row(), { callerModule: 'TimesheetConfirmationHandler', periodId: '2026-12' });
  expect(appended).toHaveLength(1);
  expect(DAL.readAll(T, { periodId: '2026-12' }).map(r => r.period_id)).toEqual(['2026-12B']);
});

test('only TimesheetConfirmationHandler may write', () => {
  expect(() => DAL.appendRow(T, row(), { callerModule: 'PortalData', periodId: '2026-12' })).toThrow();
  expect(appended).toHaveLength(0);
});

test('append-only: updateWhere is refused (A5)', () => {
  expect(() => DAL.updateWhere(T, { event_id: 'E1' }, { action: 'DISPUTED' },
    { callerModule: 'TimesheetConfirmationHandler', periodId: '2026-12' })).toThrow(/FACT_UPDATE_FORBIDDEN|append-only/i);
});

test('real DAL: reading a month with no partition throws code SHEET_NOT_FOUND (engine treats as "no confirmations")', () => {
  let err;
  try { DAL.readAll(T, { callerModule: 'TimesheetConfirmationEngine', periodId: '2027-01' }); } catch (e) { err = e; }
  expect(err && err.code).toBe('SHEET_NOT_FOUND');
});

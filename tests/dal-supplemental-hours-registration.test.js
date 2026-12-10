/**
 * dal-supplemental-hours-registration.test.js — Priority 2 step 1 (2026-12-10).
 * (Harness copied from dal-timesheet-confirmations-registration.test.js.)
 * ORIGINAL HEADER:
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

const T = 'FACT_SUPPLEMENTAL_HOURS';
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

const row = () => ({ event_id: 'E1', period_id: '2026-12', person_code: 'DS1', category: 'TRAINING', hours: 2,
                     work_date: '2026-12-08', client_code: '', billable: 'FALSE', notes: 'n', status: 'PENDING_APPROVAL',
                     submitted_by: 'TLM', approved_by: '', approval_notes: '', created_at: '2027-01-03T10:00:00Z',
                     actor_role: 'TEAM_LEAD', idempotency_key: 'K1', ref_event_id: '' });

test('Config + SCHEMAS + FACT_TABLE_NAMES + form types carry the new table', () => {
  expect(Config.TABLES[T]).toBe(T);
  expect(SCHEMAS[T]).toEqual(['event_id', 'period_id', 'person_code', 'category', 'hours', 'work_date', 'client_code',
    'billable', 'notes', 'status', 'submitted_by', 'approved_by', 'approval_notes', 'created_at', 'actor_role',
    'idempotency_key', 'ref_event_id']);
  expect(FACT_TABLE_NAMES).toContain(T);
  expect(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_SUBMIT).toBe('SUPPLEMENTAL_HOURS_SUBMIT');
  expect(Config.FORM_TYPES.SUPPLEMENTAL_HOURS_DECISION).toBe('SUPPLEMENTAL_HOURS_DECISION');
});

test('both handlers may write, into the partition passed (work month, not today)', () => {
  DAL.appendRow(T, row(), { callerModule: 'SupplementalHoursHandler', periodId: '2026-12' });
  DAL.appendRow(T, Object.assign(row(), { event_id: 'E2', status: 'APPROVED', ref_event_id: 'E1' }),
                { callerModule: 'SupplementalHoursApprovalHandler', periodId: '2026-12' });
  expect(DAL.readAll(T, { periodId: '2026-12' }).map(r => r.status)).toEqual(['PENDING_APPROVAL', 'APPROVED']);
});

test('no other module may write', () => {
  ['PortalData', 'PayrollEngine', 'SupplementalHoursEngine'].forEach(m =>
    expect(() => DAL.appendRow(T, row(), { callerModule: m, periodId: '2026-12' })).toThrow());
  expect(appended).toHaveLength(0);
});

test('append-only: updateWhere is refused (A5)', () => {
  expect(() => DAL.updateWhere(T, { event_id: 'E1' }, { status: 'APPROVED' },
    { callerModule: 'SupplementalHoursApprovalHandler', periodId: '2026-12' })).toThrow(/FACT_UPDATE_FORBIDDEN|append-only/i);
});

test('real DAL: a month with no partition throws SHEET_NOT_FOUND (engine treats as "no entries")', () => {
  let err;
  try { DAL.readAll(T, { callerModule: 'SupplementalHoursEngine', periodId: '2027-01' }); } catch (e) { err = e; }
  expect(err && err.code).toBe('SHEET_NOT_FOUND');
});

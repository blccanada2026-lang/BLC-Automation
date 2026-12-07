/**
 * dal-period-id-read-normalize.test.js
 *
 * 2026-12-07: Sheets stores a written 'YYYY-MM' period_id as a Date. The
 * DAL now returns any Date-valued period_id as a 'YYYY-MM' string on read
 * (readAll / readWhere), for old and new rows alike. Text values are never
 * rewritten — not even ones that disagree with the partition tab. Nothing is
 * ever written to the sheet by a read.
 */
const fs   = require('fs');
const path = require('path');
function loadSrc(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }

const HEADER = ['event_id', 'job_number', 'period_id', 'event_type', 'actor_code', 'hours'];
let sheets, writes;

function sheet(rows) {
  const all = [HEADER].concat(rows);
  return {
    getLastRow: () => all.length, getLastColumn: () => HEADER.length,
    getRange: (r, c, nr, nc) => ({
      getValues: () => all.slice(r - 1, r - 1 + (nr || 1)).map(x => x.slice(0, nc || HEADER.length)),
      setValues: (v) => writes.push(v)
    }),
    appendRow: (v) => writes.push(v)
  };
}

beforeEach(() => {
  writes = [];
  sheets = {};
  global.SpreadsheetApp = { openById: () => ({ getSheetByName: (n) => sheets[n] || null, getSheets: () => [] }) };
  global.Config = { getSpreadsheetId: () => 'MOCK', isDev: () => true,
                    TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS', MART_X: 'MART_X' } };
  global.Identifiers = { generateCurrentPeriodId: () => '2026-06', generatePartitionTabName: (t, p) => t + '|' + p };
  global.SCHEMAS = { FACT_WORK_LOGS: HEADER };
  global.Logger = { log() {} };
  loadSrc('../src/01-dal/DAL.gs');
  global.DAL._resetForTesting();
  sheets['FACT_WORK_LOGS|2026-06'] = sheet([
    ['E1', 'BLC-1', new Date(2026, 5, 1),  'WORK_LOG_SUBMITTED', 'DS1', 2],   // Sheets-converted Date
    ['E2', 'BLC-2', '2026-06',             'WORK_LOG_SUBMITTED', 'DS1', 3],   // proper string
    ['E3', 'BLC-3', '2026-05',             'WORK_LOG_SUBMITTED', 'DS1', 1],   // disagrees with tab — keep
    ['E4', 'BLC-4', new Date(2025, 11, 1), 'WORK_LOG_SUBMITTED', 'DS1', 1],   // December, 2-digit month
    ['E5', 'BLC-5', '',                    'WORK_LOG_SUBMITTED', 'DS1', 1]    // blank stays blank
  ]);
});

const read = () => DAL.readAll('FACT_WORK_LOGS', { periodId: '2026-06' });

test('Date period_id comes back as YYYY-MM; text values are untouched', () => {
  expect(read().map(r => r.period_id)).toEqual(['2026-06', '2026-06', '2026-05', '2025-12', '']);
});

test('readWhere can now match period_id as a cell value (old foot-gun)', () => {
  const hits = DAL.readWhere('FACT_WORK_LOGS', { period_id: '2026-06' }, { periodId: '2026-06' });
  expect(hits.map(r => r.event_id)).toEqual(['E1', 'E2']);
});

test('other Date columns are not touched', () => {
  sheets['FACT_WORK_LOGS|2026-06'] = sheet([['E9', 'BLC-9', '2026-06', 'X', 'DS1', new Date(2026, 5, 3)]]);
  expect(read()[0].hours instanceof Date).toBe(true);
});

test('a read never writes to the sheet', () => {
  read();
  expect(writes).toHaveLength(0);
});

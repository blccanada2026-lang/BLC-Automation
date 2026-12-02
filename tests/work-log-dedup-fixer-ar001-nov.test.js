/**
 * work-log-dedup-fixer-ar001-nov.test.js
 *
 * CTO directive 2026-12-02: void AR001's duplicate BLC-01616 / 2026-11-02 / 1h
 * entry 6c74acd5 (submitted 11 s after cc292648) with a WORK_LOG_VOIDED event.
 */

const fs   = require('fs');
const path = require('path');

const KEEP = 'cc292648-17f0-4b90-87b1-e5d89c4ccbeb';
const VOID = '6c74acd5-b250-4ca4-807f-9aabc05b7198';

let rows, appended;

function original(id, ts) {
  return { event_id: id, job_number: 'BLC-01616', period_id: '2026-11', event_type: 'WORK_LOG_SUBMITTED',
           timestamp: ts, actor_code: 'AR001', actor_role: 'DESIGNER', hours: 1, work_date: '2026-11-02' };
}

beforeEach(() => {
  rows = [original(KEEP, '2026-11-02T17:42:31.160Z'), original(VOID, '2026-11-02T17:42:42.541Z')];
  appended = [];
  global.Config = { TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS' } };
  global.Constants = { EVENT_TYPES: { WORK_LOG_SUBMITTED: 'WORK_LOG_SUBMITTED', WORK_LOG_VOIDED: 'WORK_LOG_VOIDED' } };
  global.DAL = {
    readAll: (t, o) => { expect(o.periodId).toBe('2026-11'); return rows.concat(appended); },
    appendRow: (t, row, o) => {
      expect(o).toMatchObject({ callerModule: 'WorkLogDedupFixer', periodId: '2026-11' });
      appended.push(row);
    }
  };
  global.Identifiers = { generateId: () => 'EVT-NEW' };
  global.Logger = { info: () => {}, warn: () => {}, error: () => {} };
  global.console = Object.assign({}, console, { log: () => {} });
  (0, eval)(fs.readFileSync(path.join(__dirname, '../src/12-migration/WorkLogDedupFixer.gs'), 'utf8'));
});

test('writes one WORK_LOG_VOIDED row cancelling 6c74acd5, linked by the correction-note format', () => {
  const r = runVoidAr001Nov02Duplicate();
  expect(r.written).toBe(1);
  expect(appended).toHaveLength(1);
  const v = appended[0];
  expect(v).toMatchObject({
    event_type: 'WORK_LOG_VOIDED', job_number: 'BLC-01616', period_id: '2026-11', actor_code: 'AR001',
    actor_role: 'DESIGNER', hours: -1, work_date: '2026-11-02'
  });
  expect(v.notes).toMatch(/^(Amendment|Void) of event_id (\S+)\./);
  expect(v.notes.match(/^Void of event_id (\S+)\./)[1]).toBe(VOID);
  expect(v.notes).toContain('Duplicate submission — 11-second double-click, voided by CTO directive 2026-12-02');
});

test('re-run is a no-op', () => {
  runVoidAr001Nov02Duplicate();
  expect(runVoidAr001Nov02Duplicate().written).toBe(0);
  expect(appended).toHaveLength(1);
});

test('refuses (writes nothing) if the target row does not match exactly', () => {
  rows[1].hours = 2;
  expect(() => runVoidAr001Nov02Duplicate()).toThrow(/target/i);
  expect(appended).toHaveLength(0);
});

test('refuses if the row being kept is missing', () => {
  rows.shift();
  expect(() => runVoidAr001Nov02Duplicate()).toThrow(/kept/i);
  expect(appended).toHaveLength(0);
});

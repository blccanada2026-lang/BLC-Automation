/**
 * idempotency-mark-ordering.test.js
 *
 * PQ-2 (2026-12-02). Every handler used to call IdempotencyEngine.checkAndMark()
 * BEFORE DAL.ensurePartition() (and, in WorkLogHandler, before the 16h daily-cap
 * check), but only clear()ed the mark in the catch around appendRow. If anything
 * in between threw (e.g. the 2026-12-01 Sheets timeout while a new partition was
 * being created), the key stayed set, the queue retry returned 'DUPLICATE', and
 * the submission was silently dropped.
 *
 * Fix: mark immediately before the guarded write. These tests pin that:
 *   1. Structural — in every handler, nothing between checkAndMark() and the
 *      next DAL.appendRow() may throw or call ensurePartition().
 *   2. Behavioral — a transient ensurePartition failure followed by a retry of
 *      the SAME queue item writes exactly one FACT row.
 */

const fs   = require('fs');
const path = require('path');

function src(relPath) {
  return fs.readFileSync(path.join(__dirname, relPath), 'utf8');
}
function loadSrc(relPath) {
  (0, eval)(src(relPath));
}

// ── 1. Structural ────────────────────────────────────────────────────────────

describe('checkAndMark sits immediately before the guarded FACT write', () => {
  const HANDLERS = [
    { file: '../src/06-handlers/WorkLogHandler.gs',           marks: 1 },
    { file: '../src/06-handlers/JobCreateHandler.gs',         marks: 1 },
    { file: '../src/06-handlers/QCHandler.gs',                marks: 3 },
    { file: '../src/06-handlers/WorkLogCorrectionHandler.gs', marks: 3 }
  ];

  HANDLERS.forEach(({ file, marks }) => {
    test(path.basename(file) + ': no throw / ensurePartition between mark and appendRow', () => {
      const text = src(file);
      const re = /IdempotencyEngine\.checkAndMark\(/g;
      let m, found = 0;
      while ((m = re.exec(text)) !== null) {
        found++;
        const writeAt = text.indexOf('DAL.appendRow(', m.index);
        expect(writeAt).toBeGreaterThan(m.index);
        const between = text.slice(m.index, writeAt);
        expect(between).not.toMatch(/ensurePartition\(/);
        expect(between).not.toMatch(/\bthrow\b/);
      }
      expect(found).toBe(marks);
    });
  });
});

// ── 2. Behavioral ────────────────────────────────────────────────────────────

function installCommonMocks(store, opts) {
  const marks = {};
  let partitionFailuresLeft = opts.partitionFailures || 0;

  global.DAL = {
    readWhere: function (t, cond) {
      return (store[t] || []).filter(r => Object.keys(cond).every(k => r[k] === cond[k]));
    },
    readAll: function (t) { return (store[t] || []).slice(); },
    appendRow: function (t, row) { (store[t] || (store[t] = [])).push(Object.assign({}, row)); },
    updateWhere: function (t, cond, upd) {
      let n = 0;
      (store[t] || []).forEach(r => {
        if (Object.keys(cond).every(k => r[k] === cond[k])) { Object.assign(r, upd); n++; }
      });
      return { updated: n };
    },
    ensurePartition: function () {
      if (partitionFailuresLeft > 0) {
        partitionFailuresLeft--;
        throw new Error('Service Spreadsheets timed out while accessing document');
      }
      return { created: false };
    }
  };
  global.IdempotencyEngine = {
    checkAndMark: function (k) { if (marks[k]) return false; marks[k] = true; return true; },
    clear: function (k) { delete marks[k]; }
  };
  global.Identifiers = {
    generateId: function () { return 'EVT-' + Math.random().toString(36).slice(2); },
    generateCurrentPeriodId: function () { return '2026-12'; },
    generateJobId: function (seq) { return 'BLC-' + String(seq).padStart(5, '0'); },
    buildIdempotencyKey: function () { return Array.prototype.slice.call(arguments).join('_').toUpperCase(); }
  };
  global.Logger = { info: function () {}, warn: function () {}, error: function () {} };
  global.ValidationEngine = { validate: function (schema, payload) { return Object.assign({}, payload); } };
  global.QueueProcessor = { registerHandler: function () {} };
  return marks;
}

describe('WorkLogHandler — transient ensurePartition failure is retried, not dropped', () => {
  let store;

  beforeEach(() => {
    store = { FACT_WORK_LOGS: [] };
    installCommonMocks(store, { partitionFailures: 1 });
    global.Config = {
      TABLES: { FACT_WORK_LOGS: 'FACT_WORK_LOGS' },
      FORM_TYPES: { WORK_LOG: 'WORK_LOG' }
    };
    global.Constants = { EVENT_TYPES: { WORK_LOG_SUBMITTED: 'WORK_LOG_SUBMITTED' } };
    global.RBAC = { ACTIONS: { WORK_LOG_SUBMIT: 'WORK_LOG_SUBMIT' }, enforcePermission: function () {} };
    global.StateMachine = {
      getJobView: function () { return { current_state: 'IN_PROGRESS', client_code: 'TEST-CLIENT' }; },
      isTerminal: function () { return false; }
    };
    loadSrc('../src/06-handlers/WorkLogHandler.gs');
  });

  test('first attempt throws, retry of the same queue item writes exactly one row', () => {
    const item = {
      queue_id: 'TEST-Q-WL-1',
      payload_json: JSON.stringify({ job_number: 'BLC-99999', hours: 2, work_date: '2026-12-01' })
    };
    const actor = { email: 'test-designer@test.blc.internal', personCode: 'DS1', role: 'DESIGNER' };

    expect(() => WorkLogHandler.handle(item, actor)).toThrow(/timed out/);
    expect(store.FACT_WORK_LOGS.length).toBe(0);

    const result = WorkLogHandler.handle(item, actor);
    expect(result).not.toBe('DUPLICATE');
    expect(store.FACT_WORK_LOGS.length).toBe(1);
  });
});

describe('JobCreateHandler — transient ensurePartition failure is retried, not dropped', () => {
  let store;

  beforeEach(() => {
    store = {
      FACT_JOB_EVENTS: [], VW_JOB_CURRENT_STATE: [],
      DIM_SEQUENCE_COUNTERS: [{ counter_name: 'JOB_NUMBER', current_value: 99000 }]
    };
    installCommonMocks(store, { partitionFailures: 1 });
    global.Config = {
      TABLES: {
        FACT_JOB_EVENTS: 'FACT_JOB_EVENTS', VW_JOB_CURRENT_STATE: 'VW_JOB_CURRENT_STATE',
        DIM_SEQUENCE_COUNTERS: 'DIM_SEQUENCE_COUNTERS'
      },
      STATES: { ALLOCATED: 'ALLOCATED', INTAKE_RECEIVED: 'INTAKE_RECEIVED' },
      FORM_TYPES: { JOB_CREATE: 'JOB_CREATE' }
    };
    global.Constants = { EVENT_TYPES: { JOB_CREATED: 'JOB_CREATED' } };
    global.RBAC = { ACTIONS: { JOB_CREATE: 'JOB_CREATE' }, enforcePermission: function () {} };
    loadSrc('../src/06-handlers/JobCreateHandler.gs');
  });

  test('first attempt throws, retry of the same queue item creates the job once', () => {
    const item = {
      queue_id: 'TEST-Q-JC-1',
      payload_json: JSON.stringify({
        client_code: 'TEST-CLIENT', job_type: 'DESIGN', product_code: 'ROOF_TRUSS',
        quantity: 1, client_job_ref: 'TEST ref 1'
      })
    };
    const actor = { email: 'test-pm@test.blc.internal', personCode: 'PM1', role: 'PM' };

    expect(() => JobCreateHandler.handle(item, actor)).toThrow(/timed out/);
    expect(store.FACT_JOB_EVENTS.filter(e => e.event_type === 'JOB_CREATED').length).toBe(0);

    const result = JobCreateHandler.handle(item, actor);
    expect(result).toMatch(/^BLC-/);
    expect(store.FACT_JOB_EVENTS.filter(e => e.event_type === 'JOB_CREATED').length).toBe(1);
  });
});

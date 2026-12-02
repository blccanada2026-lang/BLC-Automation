/**
 * idempotency-ttl.test.js
 *
 * PQ-2 PR 2 (2026-12-02) — permanent fix for the Script Properties store
 * filling up. Pins:
 *   - checkAndMark stamps YYYY-MM-DD (script TZ) instead of '1'; fail-open on a
 *     full store, but Logger.error once per execution (alertable).
 *   - pruneExpired: allow-list only, TTL 45 days (46+ deleted), legacy '1'
 *     skipped, dryRun by default, maxDeletes cap, quota guard, never touches
 *     non-IDEM properties.
 *   - runIdempotencyPrune: ERROR when the store is >= 80% after pruning.
 *   - Trigger pair touches only its own handler.
 *   - migrateLegacyIdemKeys: queue-resolved delete / stamp.
 *   - Check 11 thresholds.
 */

const fs   = require('fs');
const path = require('path');

function loadSrc(relPath) {
  (0, eval)(fs.readFileSync(path.join(__dirname, relPath), 'utf8'));
}

const LIMIT = 512000;
let props, logs, slowDeletes, triggers, queueRows, setPropertiesCalls;

function size() {
  return Object.keys(props).reduce((n, k) => n + k.length + props[k].length, 0);
}

function installMocks() {
  props = {}; logs = []; slowDeletes = false; triggers = []; queueRows = []; setPropertiesCalls = 0;
  const store = {
    getProperties: () => Object.assign({}, props),
    getProperty: k => (k in props ? props[k] : null),
    setProperty: (k, v) => {
      const add = k.length + String(v).length - (k in props ? k.length + props[k].length : 0);
      if (size() + add > LIMIT) throw new Error('You have exceeded the property storage quota.');
      props[k] = String(v);
    },
    setProperties: (obj, deleteAllOthers) => {
      if (deleteAllOthers) throw new Error('TEST: setProperties(obj, true) is forbidden');
      setPropertiesCalls++;
      Object.keys(obj).forEach(k => { props[k] = String(obj[k]); });
    },
    deleteProperty: k => { delete props[k]; if (slowDeletes) jest.setSystemTime(Date.now() + 10000); },
    deleteAllProperties: () => { throw new Error('TEST: deleteAllProperties is forbidden'); }
  };
  global.PropertiesService = { getScriptProperties: () => store };
  global.Session = { getScriptTimeZone: () => 'UTC' };
  global.Utilities = { formatDate: d => new Date(d).toISOString().slice(0, 10) };
  global.Config = {
    LIMITS: { idempotencyTtlDays: 45 },
    TABLES: { STG_PROCESSING_QUEUE: 'STG_PROCESSING_QUEUE', MIGRATION_NORMALIZED: 'MIGRATION_NORMALIZED' }
  };
  global.Logger = {
    info:  (c, d) => logs.push({ lvl: 'INFO', c, d }),
    warn:  (c, d) => logs.push({ lvl: 'WARN', c, d }),
    error: (c, d) => logs.push({ lvl: 'ERROR', c, d })
  };
  global.HealthMonitor = { isApproachingLimit: () => { throw new Error('TEST: must not depend on HealthMonitor'); } };
  global.DAL = { readAll: t => (t === 'STG_PROCESSING_QUEUE' ? queueRows.slice() : []) };
  global.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: t => { triggers = triggers.filter(x => x !== t); },
    newTrigger: h => {
      const b = { timeBased: () => b, everyDays: () => b, atHour: hr => { b.hr = hr; return b; },
                  create: () => { const t = { getHandlerFunction: () => h, hour: b.hr }; triggers.push(t); return t; } };
      return b;
    }
  };
  global.console = Object.assign({}, console, { log: () => {} });
}

function setToday(ymd) { jest.setSystemTime(new Date(ymd + 'T12:00:00Z')); }

function daysBefore(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

beforeAll(() => jest.useFakeTimers());
afterAll(() => jest.useRealTimers());

beforeEach(() => {
  installMocks();
  setToday('2026-12-02');
  loadSrc('../src/03-infrastructure/IdempotencyEngine.gs');
  loadSrc('../src/03-infrastructure/IdempotencyPruneJob.gs');
  loadSrc('../src/03-infrastructure/IdempotencyPropertiesMaintenance.gs');
});

// ── checkAndMark ───────────────────────────────────────────────────────────

describe('IdempotencyEngine.checkAndMark', () => {
  test('stamps the mark date instead of "1"', () => {
    expect(IdempotencyEngine.checkAndMark('WORK_LOG_Q1')).toBe(true);
    expect(props['IDEM_WORK_LOG_Q1']).toBe('2026-12-02');
    IdempotencyEngine.resetCache();
    expect(IdempotencyEngine.checkAndMark('WORK_LOG_Q1')).toBe(false);
  });

  test('legacy "1" value still counts as a duplicate', () => {
    props['IDEM_WORK_LOG_OLD'] = '1';
    expect(IdempotencyEngine.checkAndMark('WORK_LOG_OLD')).toBe(false);
  });

  test('full store: fail-open, Logger.error exactly once per execution', () => {
    props['FILLER'] = 'x'.repeat(LIMIT - 10);
    expect(IdempotencyEngine.checkAndMark('WORK_LOG_A')).toBe(true);
    expect(IdempotencyEngine.checkAndMark('WORK_LOG_B')).toBe(true);
    const errs = logs.filter(l => l.lvl === 'ERROR' && l.c === 'IDEMPOTENCY_STORE_FULL');
    expect(errs).toHaveLength(1);
  });
});

// ── getStoreUsage ──────────────────────────────────────────────────────────

describe('IdempotencyEngine.getStoreUsage', () => {
  test('sums key+value chars against the 512K limit', () => {
    props['IDEM_X'] = '1';           // 7
    props['SECRET'] = 'y'.repeat(5113); // 6 + 5113
    const u = IdempotencyEngine.getStoreUsage();
    expect(u).toEqual({ keys: 2, idemKeys: 1, chars: 5126, pct: 1 });
  });
});

// ── pruneExpired ───────────────────────────────────────────────────────────

describe('IdempotencyEngine.pruneExpired', () => {
  function seed() {
    props['IDEM_WORK_LOG_D44']  = daysBefore('2026-12-02', 44);
    props['IDEM_WORK_LOG_D45']  = daysBefore('2026-12-02', 45);
    props['IDEM_WORK_LOG_D46']  = daysBefore('2026-12-02', 46);
    props['IDEM_JOB_CREATE_D90'] = daysBefore('2026-12-02', 90);
    props['IDEM_QC_SUBMIT_D60']  = daysBefore('2026-12-02', 60);
    props['IDEM_PERF_RATING|SGO|DBG|2026-Q2|X'] = daysBefore('2026-12-02', 100);
    props['IDEM_WORK_LOG_LEGACY'] = '1';
    props['IDEM_WL_VOID_Q9']     = daysBefore('2026-12-02', 300);   // never prunable
    props['IDEM_MIGR-JOB-BLC-1-BATCH-001'] = daysBefore('2026-12-02', 300);
    props['IDEM_RECON-0001']     = daysBefore('2026-12-02', 300);
    props['PORTAL_LINK_SECRET']  = '2020-01-01';                    // non-IDEM
  }

  test('dry run by default — reports but deletes nothing', () => {
    seed();
    const before = Object.assign({}, props);
    const r = IdempotencyEngine.pruneExpired();
    expect(r.eligible).toBe(4);   // D46, D60, D90, PERF_RATING D100
    expect(r.deleted).toBe(0);
    expect(r.dryRun).toBe(true);
    expect(props).toEqual(before);
  });

  test('live: deletes only allow-listed keys older than 45 days', () => {
    seed();
    const r = IdempotencyEngine.pruneExpired({ dryRun: false });
    expect(r.deleted).toBe(4);
    expect(r.legacySkipped).toBe(1);
    expect(Object.keys(props).sort()).toEqual([
      'IDEM_MIGR-JOB-BLC-1-BATCH-001', 'IDEM_RECON-0001', 'IDEM_WL_VOID_Q9',
      'IDEM_WORK_LOG_D44', 'IDEM_WORK_LOG_D45', 'IDEM_WORK_LOG_LEGACY', 'PORTAL_LINK_SECRET'
    ]);
  });

  test('stops at maxDeletes and reports partial', () => {
    for (let i = 0; i < 30; i++) props['IDEM_WORK_LOG_' + i] = '2026-01-01';
    const r = IdempotencyEngine.pruneExpired({ dryRun: false, maxDeletes: 10 });
    expect(r.deleted).toBe(10);
    expect(r.partial).toBe(true);
  });

  test('4.5-minute wall-clock guard stops the loop (10s per delete)', () => {
    for (let i = 0; i < 50; i++) props['IDEM_WORK_LOG_' + i] = '2026-01-01';
    slowDeletes = true;
    const r = IdempotencyEngine.pruneExpired({ dryRun: false });
    expect(r.deleted).toBeLessThan(50);
    expect(r.partial).toBe(true);
  });

  test('malformed stamp is skipped, not deleted', () => {
    props['IDEM_WORK_LOG_BAD'] = 'yesterday';
    IdempotencyEngine.pruneExpired({ dryRun: false });
    expect(props['IDEM_WORK_LOG_BAD']).toBe('yesterday');
  });
});

// ── nightly job + trigger pair ─────────────────────────────────────────────

describe('runIdempotencyPrune / trigger pair', () => {
  test('prunes live and logs INFO', () => {
    props['IDEM_WORK_LOG_OLD'] = '2026-01-01';
    runIdempotencyPrune();
    expect(props['IDEM_WORK_LOG_OLD']).toBeUndefined();
    expect(logs.some(l => l.lvl === 'INFO' && l.c === 'IDEMPOTENCY_PRUNE_DONE')).toBe(true);
    expect(logs.some(l => l.lvl === 'ERROR')).toBe(false);
  });

  test('ERROR when the store is still >= 80% after pruning', () => {
    props['FILLER'] = 'x'.repeat(Math.ceil(LIMIT * 0.81));
    runIdempotencyPrune();
    expect(logs.some(l => l.lvl === 'ERROR' && l.c === 'IDEMPOTENCY_STORE_HIGH')).toBe(true);
  });

  test('install is idempotent, daily at 02:00, and leaves other triggers alone', () => {
    const other = { getHandlerFunction: () => 'runDataIntegrityMonitorJob' };
    triggers.push(other);
    runInstallIdempotencyPruneTrigger();
    runInstallIdempotencyPruneTrigger();
    const mine = triggers.filter(t => t.getHandlerFunction() === 'runIdempotencyPrune');
    expect(mine).toHaveLength(1);
    expect(mine[0].hour).toBe(2);
    expect(triggers).toContain(other);

    runRemoveIdempotencyPruneTrigger();
    expect(triggers.filter(t => t.getHandlerFunction() === 'runIdempotencyPrune')).toHaveLength(0);
    expect(triggers).toContain(other);
  });
});

// ── legacy migration ───────────────────────────────────────────────────────

describe('migrateLegacyIdemKeys', () => {
  function seed() {
    queueRows = [
      { queue_id: 'aaaaaaaa-0000-0000-0000-000000000001', status: 'COMPLETED',   created_at: '2026-09-10T10:00:00Z', updated_at: '' },
      { queue_id: 'aaaaaaaa-0000-0000-0000-000000000002', status: 'COMPLETED',   created_at: '2026-11-25T10:00:00Z', updated_at: '' },
      { queue_id: 'aaaaaaaa-0000-0000-0000-000000000003', status: 'DEAD_LETTER', created_at: '2026-09-10T10:00:00Z', updated_at: '' },
      { queue_id: 'aaaaaaaa-0000-0000-0000-000000000004', status: 'COMPLETED',   created_at: '', updated_at: '2026-09-01T10:00:00Z' }
    ];
    props['IDEM_WORK_LOG_AAAAAAAA-0000-0000-0000-000000000001']  = '1'; // completed, old -> delete
    props['IDEM_JOB_CREATE_AAAAAAAA-0000-0000-0000-000000000002'] = '1'; // completed, young -> item date
    props['IDEM_QC_SUBMIT_AAAAAAAA-0000-0000-0000-000000000003']  = '1'; // not completed -> today
    props['IDEM_WORK_LOG_AAAAAAAA-0000-0000-0000-000000000004']  = '1'; // updated_at fallback, old -> delete
    props['IDEM_WORK_LOG_AAAAAAAA-0000-0000-0000-00000000FFFF']  = '1'; // not in queue -> today
    props['IDEM_PERF_RATING|SGO|DBG|2026-Q2|R1']                 = '1'; // random id -> delete
    props['IDEM_WORK_LOG_STAMPED'] = '2026-11-30';                        // already stamped -> untouched
    props['IDEM_WL_VOID_Q9']       = '1';                                 // not allow-listed -> untouched
    props['IDEM_RECON-0001']       = '1';
    props['PORTAL_LINK_SECRET']    = '1';
  }

  test('dry run (default) classifies but writes nothing', () => {
    seed();
    const before = Object.assign({}, props);
    const r = migrateLegacyIdemKeys();
    expect(r).toMatchObject({ dryRun: true, legacy: 6, toDelete: 3, stampItemDate: 1, stampToday: 2, deleted: 0, stamped: 0 });
    expect(props).toEqual(before);
  });

  test('live: deletes old completed + PERF_RATING, stamps the rest, touches nothing else', () => {
    seed();
    const r = migrateLegacyIdemKeys(false);
    expect(r).toMatchObject({ deleted: 3, stamped: 3 });
    expect(props['IDEM_WORK_LOG_AAAAAAAA-0000-0000-0000-000000000001']).toBeUndefined();
    expect(props['IDEM_WORK_LOG_AAAAAAAA-0000-0000-0000-000000000004']).toBeUndefined();
    expect(props['IDEM_PERF_RATING|SGO|DBG|2026-Q2|R1']).toBeUndefined();
    expect(props['IDEM_JOB_CREATE_AAAAAAAA-0000-0000-0000-000000000002']).toBe('2026-11-25');
    expect(props['IDEM_QC_SUBMIT_AAAAAAAA-0000-0000-0000-000000000003']).toBe('2026-12-02');
    expect(props['IDEM_WORK_LOG_AAAAAAAA-0000-0000-0000-00000000FFFF']).toBe('2026-12-02');
    expect(props['IDEM_WORK_LOG_STAMPED']).toBe('2026-11-30');
    expect(props['IDEM_WL_VOID_Q9']).toBe('1');
    expect(props['IDEM_RECON-0001']).toBe('1');
    expect(props['PORTAL_LINK_SECRET']).toBe('1');
  });

  test('re-run after completion finds nothing left', () => {
    seed();
    migrateLegacyIdemKeys(false);
    expect(migrateLegacyIdemKeys(false)).toMatchObject({ legacy: 0, deleted: 0, stamped: 0 });
  });

  test('caps deletes per run at 1000', () => {
    for (let i = 0; i < 1200; i++) props['IDEM_PERF_RATING|X|' + i] = '1';
    expect(migrateLegacyIdemKeys(false).deleted).toBe(1000);
    expect(migrateLegacyIdemKeys(false).deleted).toBe(200);
  });
});

// ── Check 11 ───────────────────────────────────────────────────────────────

describe('checkIdempotencyStoreUsage_ (Check 11)', () => {
  beforeEach(() => {
    global.DIM_SEVERITY_ = { CRITICAL: 'CRITICAL', HIGH: 'HIGH', MEDIUM: 'MEDIUM', INFO: 'INFO' };
    global.dimCurrentMonthPartition_ = () => '2026-12';
    loadSrc('../src/09-notifications/DataIntegrityChecks_Entity.gs');
  });

  test('below 70% -> no finding', () => {
    props['F'] = 'x'.repeat(Math.floor(LIMIT * 0.5));
    expect(checkIdempotencyStoreUsage_()).toEqual([]);
  });
  test('70–80% -> MEDIUM', () => {
    props['F'] = 'x'.repeat(Math.floor(LIMIT * 0.75));
    expect(checkIdempotencyStoreUsage_()[0].severity).toBe('MEDIUM');
  });
  test('>= 80% -> HIGH', () => {
    props['F'] = 'x'.repeat(Math.ceil(LIMIT * 0.8));
    const f = checkIdempotencyStoreUsage_();
    expect(f[0].severity).toBe('HIGH');
    expect(f[0].check).toBe('CHECK_11_PROPERTIES_STORE_USAGE');
  });
});

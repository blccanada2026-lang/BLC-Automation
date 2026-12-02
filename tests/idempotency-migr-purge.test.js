/**
 * idempotency-migr-purge.test.js
 *
 * PQ-2 (2026-12-02). Generalizes PQ-1's IDEM_MIGR-WL-* purge to every
 * migration-replay key class (MIGR-WL / JOB / CLIENT / STAFF / BILL / PAY).
 * Safety gates pinned here:
 *   - a key is deleted only if its (entity_type, batch) is fully REPLAYED in
 *     MIGRATION_NORMALIZED (VALID rows) — the replay engine's primary guard
 *     would skip every such row anyway;
 *   - nothing is deleted while any trigger can reach a migration replay/import;
 *   - only keys present in the newest export file are deleted (undo path);
 *   - nothing outside IDEM_MIGR-<approved class>- is ever touched.
 */

const fs   = require('fs');
const path = require('path');

function loadSrc(relPath) {
  (0, eval)(fs.readFileSync(path.join(__dirname, relPath), 'utf8'));
}

let props, files, normRows, triggers, logs;

function installMocks() {
  props = {}; files = []; normRows = []; triggers = []; logs = [];
  const store = {
    getProperties: () => Object.assign({}, props),
    getProperty: k => (k in props ? props[k] : null),
    setProperty: (k, v) => { props[k] = String(v); },
    deleteProperty: k => { delete props[k]; }
  };
  global.PropertiesService = { getScriptProperties: () => store };

  let nextId = 1, clock = 0;
  function makeFile(name, content) {
    const f = {
      id: 'F' + (nextId++), name, content, trashed: false, created: new Date(1700000000000 + (clock++) * 1000),
      getId() { return this.id; }, getName() { return this.name; }, getUrl() { return 'https://drive/' + this.id; },
      getDateCreated() { return this.created; }, isTrashed() { return this.trashed; },
      setTrashed(t) { this.trashed = t; }, getBlob() { const c = this.content; return { getDataAsString: () => c }; }
    };
    files.push(f);
    return f;
  }
  global.DriveApp = {
    createFile: (name, content) => makeFile(name, content),
    getFileById: id => files.find(f => f.id === id),
    searchFiles: () => {
      const list = files.filter(f => !f.trashed && f.name.indexOf('idem_migr_export_') === 0);
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    }
  };
  global.MimeType = { PLAIN_TEXT: 'text/plain' };
  global.Config = { TABLES: { MIGRATION_NORMALIZED: 'MIGRATION_NORMALIZED' } };
  global.DAL = { readAll: t => (t === 'MIGRATION_NORMALIZED' ? normRows.slice() : []) };
  global.ScriptApp = {
    getProjectTriggers: () => triggers.map(h => ({ getHandlerFunction: () => h }))
  };
  global.console = Object.assign({}, console, { log: m => logs.push(String(m)) });
}

function norm(entity, batch, status, valid) {
  normRows.push({ entity_type: entity, migration_batch: batch,
                  validation_status: valid === false ? 'INVALID' : 'VALID',
                  replay_status: status });
}

beforeEach(() => {
  installMocks();
  loadSrc('../src/03-infrastructure/IdempotencyPropertiesMaintenance.gs');
});

describe('verifyIdemMigrPurgeSafety()', () => {
  test('a (class, batch) is clean only when every VALID row is REPLAYED', () => {
    props['IDEM_MIGR-JOB-BLC-00001-BATCH-001'] = '1';
    props['IDEM_MIGR-WL-BLC-00001-SGO-2026-06-01-BATCH-004'] = '1';
    norm('JOB', 'BATCH-001', 'REPLAYED');
    norm('JOB', 'BATCH-001', '', false);          // INVALID rows are ignored
    norm('WORK_LOG', 'BATCH-004', 'REPLAYED');
    norm('WORK_LOG', 'BATCH-004', 'FAILED');      // one open row → not clean

    const r = verifyIdemMigrPurgeSafety();
    expect(r.groups['IDEM_MIGR-JOB-|BATCH-001'].clean).toBe(true);
    expect(r.groups['IDEM_MIGR-WL-|BATCH-004'].clean).toBe(false);
    expect(r.groups['IDEM_MIGR-WL-|BATCH-004'].openRows).toBe(1);
  });

  test('a batch with no MIGRATION_NORMALIZED rows at all is NOT clean (unknown)', () => {
    props['IDEM_MIGR-STAFF-SGO-BATCH-009'] = '1';
    expect(verifyIdemMigrPurgeSafety().groups['IDEM_MIGR-STAFF-|BATCH-009'].clean).toBe(false);
  });

  test('a key with no batch tag is reported and never clean', () => {
    props['IDEM_MIGR-JOB-NOBATCH'] = '1';
    expect(verifyIdemMigrPurgeSafety().groups['IDEM_MIGR-JOB-|(no batch)'].clean).toBe(false);
  });

  test('any trigger that can reach a replay/import blocks everything', () => {
    props['IDEM_MIGR-JOB-BLC-00001-BATCH-001'] = '1';
    norm('JOB', 'BATCH-001', 'REPLAYED');
    triggers = ['processQueue', 'runReplayJuneTimesheets'];
    const r = verifyIdemMigrPurgeSafety();
    expect(r.triggersOk).toBe(false);
    expect(r.blockingTriggers).toEqual(['runReplayJuneTimesheets']);
  });
});

describe('exportIdemMigrKeysBeforePurge()', () => {
  test('exports every approved-class key with its value, and nothing else', () => {
    props['IDEM_MIGR-JOB-BLC-00001-BATCH-001'] = '1';
    props['IDEM_MIGR-PAY-SGO-2026-03-BATCH-001'] = '1';
    props['IDEM_WORK_LOG_Q1'] = '2026-12-01';
    props['PORTAL_LINK_SECRET'] = 'super-secret';
    props['IDEM_RECON-0001'] = '1';

    const n = exportIdemMigrKeysBeforePurge();
    expect(n).toBe(2);
    expect(files).toHaveLength(1);
    expect(files[0].name.indexOf('idem_migr_export_')).toBe(0);
    expect(files[0].content).toContain('IDEM_MIGR-JOB-BLC-00001-BATCH-001 = 1');
    expect(files[0].content).toContain('IDEM_MIGR-PAY-SGO-2026-03-BATCH-001 = 1');
    expect(files[0].content).not.toContain('super-secret');
    expect(files[0].content).not.toContain('IDEM_WORK_LOG_Q1');
    expect(files[0].content).not.toContain('IDEM_RECON');
  });
});

describe('purgeIdemMigrKeysBatch()', () => {
  function seedCleanJobBatch(count) {
    for (let i = 0; i < count; i++) props['IDEM_MIGR-JOB-BLC-' + String(i).padStart(5, '0') + '-BATCH-001'] = '1';
    norm('JOB', 'BATCH-001', 'REPLAYED');
  }

  test('refuses to delete anything without an export file', () => {
    seedCleanJobBatch(3);
    const r = purgeIdemMigrKeysBatch();
    expect(r.deleted).toBe(0);
    expect(r.refused).toMatch(/export/i);
    expect(Object.keys(props)).toHaveLength(3);
  });

  test('refuses while a migration trigger is installed', () => {
    seedCleanJobBatch(3);
    exportIdemMigrKeysBeforePurge();
    triggers = ['runReplayMayTimesheets'];
    const r = purgeIdemMigrKeysBatch();
    expect(r.deleted).toBe(0);
    expect(r.refused).toMatch(/trigger/i);
  });

  test('deletes clean-class keys that are in the export; never touches anything else', () => {
    seedCleanJobBatch(3);
    props['IDEM_MIGR-WL-X-BATCH-004'] = '1';       // dirty batch
    norm('WORK_LOG', 'BATCH-004', 'PENDING');
    props['IDEM_WORK_LOG_Q1'] = '2026-12-01';
    props['IDEM_WL_VOID_Q2'] = '1';
    props['IDEM_RECON-0001'] = '1';
    props['PORTAL_LINK_SECRET'] = 'super-secret';
    exportIdemMigrKeysBeforePurge();
    props['IDEM_MIGR-JOB-BLC-77777-BATCH-001'] = '1'; // appeared after export → not in undo file

    const r = purgeIdemMigrKeysBatch();
    expect(r.deleted).toBe(3);
    expect(Object.keys(props).sort()).toEqual([
      'IDEM_MIGR-JOB-BLC-77777-BATCH-001', 'IDEM_MIGR-WL-X-BATCH-004', 'IDEM_RECON-0001',
      'IDEM_WL_VOID_Q2', 'IDEM_WORK_LOG_Q1', 'PORTAL_LINK_SECRET'
    ]);
    expect(props['PORTAL_LINK_SECRET']).toBe('super-secret');
    expect(r.notInExport).toBe(1);
  });

  test('deletes at most 1000 per run and reports completion when nothing eligible remains', () => {
    seedCleanJobBatch(1500);
    exportIdemMigrKeysBeforePurge();
    expect(purgeIdemMigrKeysBatch().deleted).toBe(1000);
    expect(purgeIdemMigrKeysBatch().deleted).toBe(500);
    const last = purgeIdemMigrKeysBatch();
    expect(last.deleted).toBe(0);
    expect(last.complete).toBe(true);
  });

  test('uses the NEWEST export file', () => {
    seedCleanJobBatch(2);
    exportIdemMigrKeysBeforePurge();
    props['IDEM_MIGR-JOB-BLC-88888-BATCH-001'] = '1';
    exportIdemMigrKeysBeforePurge();               // newer file includes the new key
    expect(purgeIdemMigrKeysBatch().deleted).toBe(3);
  });
});

describe('restoreIdemMigrKeysFromExport(fileId)', () => {
  test('restores only IDEM_MIGR- lines from the file', () => {
    const f = DriveApp.createFile('idem_migr_export_x.txt',
      'header line\nTotal keys: 2\n\nIDEM_MIGR-JOB-A-BATCH-001 = 1\nPORTAL_LINK_SECRET = hacked\nIDEM_MIGR-WL-B-BATCH-002 = 1');
    expect(restoreIdemMigrKeysFromExport(f.getId())).toBe(2);
    expect(props['IDEM_MIGR-JOB-A-BATCH-001']).toBe('1');
    expect(props['IDEM_MIGR-WL-B-BATCH-002']).toBe('1');
    expect(props['PORTAL_LINK_SECRET']).toBeUndefined();
  });
});

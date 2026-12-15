/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Unit tests for storage modules.
 *
 * All tests operate on the in-memory SQLite database initialised in setup.mjs.
 */

import { strict as assert } from 'node:assert';
import {
  getAllMonitored,
  isMonitored,
  addMonitored,
  removeMonitored,
  getByPm2Name,
  reconcileOrphans,
} from '../lib/storage/monitoringStorage.js';
import {
  insertMetric,
  getMetrics,
  purgeOldMetrics,
  insertCustomMetrics,
  getCustomMetrics,
} from '../lib/storage/metricsStorage.js';
import Database from 'better-sqlite3';
import {
  insertLogEntry,
  insertLogEntries,
  getLogEntries,
  getLastLogEntry,
  getLogEntriesSince,
  purgeOldLogs,
} from '../lib/storage/logStorage.js';
import { compactDb, getDb } from '../lib/storage/db.js';
import { up as migrateLogEntries } from '../lib/storage/migrations/009.log-entries-plain-text.js';

// Helper to clean tables between tests.
async function cleanDb() {
  await getDb().run('DELETE FROM log_entries');
  await getDb().run('DELETE FROM metrics_history');
  await getDb().run('DELETE FROM custom_metrics_history');
  await getDb().run('DELETE FROM monitored_processes');
}

describe('monitoringStorage', () => {
  beforeEach(cleanDb);

  it('starts with no monitored processes', async () => {
    assert.deepEqual(await getAllMonitored(), []);
  });

  it('addMonitored creates a new record', async () => {
    const row = await addMonitored('my-app');
    assert.ok(row.id, 'should have an id');
    assert.equal(row.pm2_name, 'my-app');
    assert.equal(row.is_orphan, 0);
  });

  it('isMonitored returns true after adding', async () => {
    await addMonitored('my-app');
    assert.equal(await isMonitored('my-app'), true);
    assert.equal(await isMonitored('other-app'), false);
  });

  it('removeMonitored removes the record', async () => {
    await addMonitored('my-app');
    await removeMonitored('my-app');
    assert.equal(await isMonitored('my-app'), false);
  });

  it('getByPm2Name returns the record', async () => {
    await addMonitored('my-app');
    const row = await getByPm2Name('my-app');
    assert.ok(row);
    assert.equal(row.pm2_name, 'my-app');
  });

  it('getByPm2Name returns undefined for unknown name', async () => {
    assert.equal(await getByPm2Name('unknown'), undefined);
  });

  it('reconcileOrphans marks missing processes as orphans', async () => {
    await addMonitored('app-a');
    await addMonitored('app-b');
    await reconcileOrphans(['app-a']); // app-b is no longer active
    assert.equal((await getByPm2Name('app-a')).is_orphan, 0);
    assert.equal((await getByPm2Name('app-b')).is_orphan, 1);
  });

  it('reconcileOrphans un-orphans processes that return', async () => {
    await addMonitored('app-a');
    await reconcileOrphans([]);
    assert.equal((await getByPm2Name('app-a')).is_orphan, 1);
    await reconcileOrphans(['app-a']);
    assert.equal((await getByPm2Name('app-a')).is_orphan, 0);
  });
});

describe('metricsStorage', () => {
  beforeEach(cleanDb);

  it('insertMetric and getMetrics round-trip', async () => {
    const { id } = await addMonitored('metrics-app');
    await insertMetric(id, 12.5, 1024 * 1024);
    await insertMetric(id, 20.0, 2 * 1024 * 1024);

    const samples = await getMetrics(id);
    assert.equal(samples.length, 2);
    assert.equal(samples[0].cpu, 12.5);
    assert.equal(samples[1].cpu, 20.0);
    assert.ok(samples[0].sampled_at <= samples[1].sampled_at, 'oldest first');
  });

  it('getMetrics respects the limit parameter', async () => {
    const { id } = await addMonitored('metrics-app');
    for (let i = 0; i < 10; i++) await insertMetric(id, i, i * 1000);
    const samples = await getMetrics(id, 3);
    assert.equal(samples.length, 3);
  });

  it('purgeOldMetrics removes records older than the retention window', async () => {
    const { id } = await addMonitored('metrics-app');
    // Insert a sample with an old timestamp.
    await getDb().run(
      'INSERT INTO metrics_history (monitored_process_id, sampled_at, cpu, memory) VALUES (?, ?, ?, ?)',
      [id, Date.now() - 90_000_000, 5, 500],
    );
    await insertMetric(id, 10, 1000);

    await purgeOldMetrics(86_400_000); // 24 h
    const remaining = await getMetrics(id);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].cpu, 10);
  });
});

describe('metricsStorage custom metrics', () => {
  beforeEach(cleanDb);

  it('insertCustomMetrics and getCustomMetrics round-trip, grouped by name', async () => {
    const { id } = await addMonitored('custom-app');
    await insertCustomMetrics(id, [
      { name: 'queue size', value: 3, unit: null },
      { name: 'Heap Usage', value: 40, unit: '%' },
    ]);
    await insertCustomMetrics(id, [
      { name: 'queue size', value: 5, unit: null },
      { name: 'Heap Usage', value: 41.5, unit: '%' },
    ]);

    const series = await getCustomMetrics(id);
    assert.deepEqual(
      series.map((s) => [s.name, s.unit, s.samples.map((x) => x.value)]),
      [
        ['Heap Usage', '%', [40, 41.5]],
        ['queue size', null, [3, 5]],
      ],
    );
  });

  it('skips a metric whose value and unit did not change', async () => {
    const { id } = await addMonitored('custom-app');
    await insertCustomMetrics(id, [{ name: 'jobs', value: 1, unit: null }]);
    await insertCustomMetrics(id, [{ name: 'jobs', value: 1, unit: null }]);
    await insertCustomMetrics(id, [{ name: 'jobs', value: 1, unit: 'req' }]);

    const [jobs] = await getCustomMetrics(id);
    assert.equal(jobs.samples.length, 2);
    assert.equal(jobs.unit, 'req');
  });

  it('getCustomMetrics limits the samples per metric and keeps the newest', async () => {
    const { id } = await addMonitored('custom-app');
    for (let i = 0; i < 10; i++) {
      await insertCustomMetrics(id, [
        { name: 'a', value: i, unit: null },
        { name: 'b', value: i * 2, unit: null },
      ]);
    }
    const series = await getCustomMetrics(id, 3);
    assert.deepEqual(
      series.map((s) => s.samples.map((x) => x.value)),
      [
        [7, 8, 9],
        [14, 16, 18],
      ],
    );
  });

  it('purgeOldMetrics removes old custom samples too', async () => {
    const { id } = await addMonitored('custom-app');
    await getDb().run(
      'INSERT INTO custom_metrics_history (monitored_process_id, metric_name, unit, sampled_at, value) VALUES (?, ?, ?, ?, ?)',
      [id, 'old', null, Date.now() - 90_000_000, 1],
    );
    await insertCustomMetrics(id, [{ name: 'fresh', value: 2, unit: null }]);

    await purgeOldMetrics(86_400_000);
    assert.deepEqual(
      (await getCustomMetrics(id)).map((s) => s.name),
      ['fresh'],
    );
  });

  it('drops custom samples when the process stops being monitored', async () => {
    const { id } = await addMonitored('custom-app');
    await insertCustomMetrics(id, [{ name: 'jobs', value: 1, unit: null }]);
    await removeMonitored('custom-app');
    const count = (await getDb().get('SELECT COUNT(*) AS n FROM custom_metrics_history')).n;
    assert.equal(count, 0);
  });
});

describe('logStorage', () => {
  beforeEach(cleanDb);

  it('stores log lines in call order', async () => {
    const { id: procId } = await addMonitored('order-app');
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        insertLogEntry(procId, { loggedAt: 1000 + i, logLevel: 'info', log: `l${i}` }),
      ),
    );
    const rows = await getDb().all('SELECT log FROM log_entries WHERE monitored_process_id = ? ORDER BY id', [procId]);
    assert.deepEqual(
      rows.map((r) => r.log),
      Array.from({ length: 50 }, (_, i) => `l${i}`),
    );
  });

  it('getLastLogEntry and getLogEntriesSince read from the newest and an inclusive boundary', async () => {
    const { id } = await addMonitored('since-app');
    await insertLogEntries(id, [
      { loggedAt: 100, logLevel: 'info', log: 'a' },
      { loggedAt: 200, logLevel: 'info', log: 'b' },
      { loggedAt: 200, logLevel: 'error', log: 'c' },
    ]);
    assert.equal((await getLastLogEntry(id)).logged_at, 200);
    assert.deepEqual(
      (await getLogEntriesSince(id, 200)).map((e) => e.log),
      ['b', 'c'],
    );
    assert.equal((await getLogEntriesSince(id, 100)).length, 3);
  });

  it('insertLogEntries stores a batch in order, in one go', async () => {
    const { id } = await addMonitored('batch-app');
    await insertLogEntries(id, [
      { loggedAt: 1, logLevel: 'info', log: 'a' },
      { loggedAt: 2, logLevel: null, log: 'b' },
    ]);
    const rows = await getLogEntries(id);
    assert.deepEqual(
      rows.map((r) => r.log),
      ['b', 'a'],
    );
  });

  it('insertLogEntry and getLogEntries round-trip', async () => {
    const { id } = await addMonitored('log-app');
    const log = 'hello world';
    await insertLogEntry(id, { loggedAt: Date.now(), logLevel: 'info', log });

    const entries = await getLogEntries(id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].log_level, 'info');
    assert.equal(entries[0].log, log);
  });

  it('stores a log line without its NUL bytes', async () => {
    const { id } = await addMonitored('nul-app');
    await insertLogEntry(id, { loggedAt: 1, logLevel: 'info', log: 'one\u0000line' });
    await insertLogEntries(id, [{ loggedAt: 2, logLevel: 'info', log: 'two\u0000\u0000lines' }]);
    const logs = (await getLogEntries(id)).map((row) => row.log).sort();
    assert.deepEqual(logs, ['oneline', 'twolines']);
  });

  it('getLogEntries respects the limit parameter', async () => {
    const { id } = await addMonitored('log-app');
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      await insertLogEntry(id, {
        loggedAt: now + i,
        logLevel: 'info',
        log: `line ${i}`,
      });
    }
    const entries = await getLogEntries(id, { limit: 3 });
    assert.equal(entries.length, 3);
  });

  it('getLogEntries keeps only the requested levels', async () => {
    const { id } = await addMonitored('log-app');
    const now = Date.now();
    const levels = ['info', 'error', 'warn', 'error', null];
    for (let i = 0; i < levels.length; i++) {
      await insertLogEntry(id, { loggedAt: now + i, logLevel: levels[i], log: `line ${i}` });
    }
    const errors = await getLogEntries(id, { levels: ['error'] });
    assert.deepEqual(
      errors.map((e) => e.log),
      ['line 3', 'line 1'],
    );
    assert.equal((await getLogEntries(id, { levels: ['error', 'warn'] })).length, 3);
    assert.equal((await getLogEntries(id, { levels: [] })).length, 5);
  });

  it('getLogEntries respects the before parameter', async () => {
    const { id } = await addMonitored('log-app');
    const base = Date.now();
    for (let i = 0; i < 5; i++) {
      await insertLogEntry(id, {
        loggedAt: base + i * 1000,
        logLevel: 'info',
        log: `line ${i}`,
      });
    }
    const entries = await getLogEntries(id, { before: base + 3000 });
    // Should only return entries with logged_at < base + 3000
    assert.ok(entries.every((e) => e.logged_at < base + 3000));
  });

  it('paginates entries sharing a timestamp without skipping them', async () => {
    const { id } = await addMonitored('cursor-app');
    const timestamp = Date.now();
    for (let i = 0; i < 4; i++) {
      await insertLogEntry(id, {
        loggedAt: timestamp,
        logLevel: 'info',
        log: `line ${i}`,
      });
    }

    const first = await getLogEntries(id, { limit: 2 });
    const second = await getLogEntries(id, {
      limit: 2,
      before: first.at(-1).logged_at,
      beforeId: first.at(-1).id,
    });

    assert.deepEqual(
      [...first, ...second].map((entry) => entry.log),
      ['line 3', 'line 2', 'line 1', 'line 0'],
    );
  });

  it('purgeOldLogs removes records older than the retention window', async () => {
    const { id } = await addMonitored('log-app');
    await getDb().run('INSERT INTO log_entries (monitored_process_id, logged_at, log_level, log) VALUES (?, ?, ?, ?)', [
      id,
      Date.now() - 15 * 24 * 60 * 60 * 1000,
      'info',
      '{}',
    ]);
    await insertLogEntry(id, { loggedAt: Date.now(), logLevel: 'info', log: '{}' });

    await purgeOldLogs(14 * 24 * 60 * 60 * 1000);
    const remaining = await getLogEntries(id);
    assert.equal(remaining.length, 1);
  });
});

describe('log entry migration to plain text', () => {
  /**
   * A bare log_entries table holding the given `log` values.
   *
   * @param {string[]} logs
   * @returns {import('better-sqlite3').Database}
   */
  function tableWith(logs) {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE log_entries (id INTEGER PRIMARY KEY, log TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO log_entries (log) VALUES (?)');
    for (const log of logs) insert.run(log);
    return db;
  }

  it('keeps only the raw text of JSON entries', () => {
    const db = tableWith([
      JSON.stringify({ lines: ['Error: "boom"', '    at a.js:1:1'], raw: 'Error: "boom"\n    at a.js:1:1' }),
    ]);

    migrateLogEntries(db);

    assert.equal(db.prepare('SELECT log FROM log_entries').get().log, 'Error: "boom"\n    at a.js:1:1');
  });

  it('leaves plain text entries alone, also when they are JSON logged by the app', () => {
    const appJson = JSON.stringify({ level: 'info', msg: 'ready', raw: 'not ours' });
    const db = tableWith(['plain line', appJson]);

    migrateLogEntries(db);

    assert.deepEqual(
      db
        .prepare('SELECT log FROM log_entries ORDER BY id')
        .all()
        .map((row) => row.log),
      ['plain line', appJson],
    );
  });
});

describe('compactDb', () => {
  beforeEach(cleanDb);

  it('leaves the database usable', async () => {
    await compactDb();
    assert.equal((await getDb().get('SELECT 1 AS one')).one, 1);
  });

  it('runs the database with incremental auto-vacuum', async function () {
    if (getDb().dialect !== 'sqlite') this.skip(); // auto_vacuum is a SQLite mechanism
    assert.equal((await getDb().get('PRAGMA auto_vacuum')).auto_vacuum, 2);
  });

  it('gives the pages of purged rows back', async function () {
    if (getDb().dialect !== 'sqlite') this.skip(); // freelist pages and VACUUM are SQLite mechanisms
    const { id } = await addMonitored('log-app');
    const old = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const text = 'x'.repeat(2000);
    for (let i = 0; i < 200; i++) await insertLogEntry(id, { loggedAt: old, logLevel: 'info', log: text });

    await purgeOldLogs(14 * 24 * 60 * 60 * 1000);
    assert.ok((await getDb().get('PRAGMA freelist_count')).freelist_count > 0);

    await compactDb();
    assert.equal((await getDb().get('PRAGMA freelist_count')).freelist_count, 0);
  });
});

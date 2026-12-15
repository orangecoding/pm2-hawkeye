/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../lib/storage/db.js';
import { copyAllTables } from '../lib/storage/copyTables.js';
import { HAWKEYE_TABLES } from '../lib/storage/tables.js';
import { TEST_PG_URL, createTestDatabase } from './helpers/pg.js';
import { seedEveryTable } from './helpers/hawkeyeRows.js';

/**
 * Record, per transaction of `db`, which tables it inserted into.
 *
 * @param {import('../lib/storage/sqliteAdapter.js').DbAdapter} db
 * @returns {{ count: (table: string) => number }}
 */
function spyOnTransactions(db) {
  /** @type {string[]} */
  const tables = [];
  const original = db.transaction;
  db.transaction = (fn) =>
    original(async (tx) => {
      const seen = new Set();
      const spied = {
        ...tx,
        run: (sql, params) => {
          const match = /^INSERT INTO (\w+)/.exec(sql);
          if (match) seen.add(match[1]);
          return tx.run(sql, params);
        },
      };
      const value = await fn(spied);
      tables.push(...seen);
      return value;
    });
  return { count: (table) => tables.filter((name) => name === table).length };
}

/**
 * Insert `count` log lines for the seeded process `m1`, in one transaction.
 *
 * @param {import('../lib/storage/sqliteAdapter.js').DbAdapter} db
 * @param {number} count
 * @returns {Promise<void>}
 */
async function addLogRows(db, count) {
  await db.transaction(async (tx) => {
    for (let i = 0; i < count; i++) {
      await tx.run('INSERT INTO log_entries (monitored_process_id, logged_at, log_level, log) VALUES (?, ?, ?, ?)', [
        'm1',
        i,
        'info',
        `line ${i}`,
      ]);
    }
  });
}

describe('copy tables', function () {
  this.timeout(60_000);

  let dir;
  let source;
  let target;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-copy-'));
    source = await openDb({ client: 'sqlite', path: ':memory:' });
    await seedEveryTable(source);
    target = await openDb({ client: 'sqlite', path: path.join(dir, 'target.db') });
  });

  afterEach(async () => {
    await source.close();
    await target.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('copies every table with equal rows', async () => {
    const counts = await copyAllTables(source, target);
    for (const { name, key } of HAWKEYE_TABLES) {
      assert.deepEqual(
        await target.all(`SELECT * FROM ${name} ORDER BY ${key}`),
        await source.all(`SELECT * FROM ${name} ORDER BY ${key}`),
        name,
      );
    }
    assert.equal(counts.log_entries, 3);
    assert.equal(counts.alerting_settings, 4);
    const passkey = await target.get('SELECT public_key FROM passkeys');
    assert.ok(Buffer.isBuffer(passkey.public_key));
  });

  it('copies in batches by key', async () => {
    await addLogRows(source, 25_000 - 3);
    const spy = spyOnTransactions(target);
    const counts = await copyAllTables(source, target, { batchSize: 1000 });
    assert.equal(spy.count('log_entries'), 25);
    assert.equal(counts.log_entries, 25_000);
  });

  it('reads one page at a time, never a whole table', async () => {
    await addLogRows(source, 5_000);
    let largest = 0;
    const unbounded = [];
    const all = source.all;
    source.all = async (sql, params) => {
      const rows = await all(sql, params);
      largest = Math.max(largest, rows.length);
      if (!/\bLIMIT\s+\?/i.test(sql)) unbounded.push(sql);
      return rows;
    };
    source.get = async (sql) => {
      throw new Error(`unexpected single-row read: ${sql}`);
    };

    await copyAllTables(source, target, { batchSize: 700 });

    assert.equal(largest, 700, 'every page holds at most one batch');
    assert.deepEqual(unbounded, [], 'every read of the source is limited to a page');
  });

  it('reports progress per batch', async () => {
    await addLogRows(source, 2_500 - 3);
    const seen = [];
    await copyAllTables(source, target, {
      batchSize: 1000,
      onProgress: (table, copied) => {
        if (table === 'log_entries') seen.push(copied);
      },
    });
    assert.deepEqual(seen, [1000, 2000, 2500]);
  });

  it('stops when the signal aborts', async () => {
    await addLogRows(source, 3_000);
    const controller = new AbortController();
    await assert.rejects(
      copyAllTables(source, target, {
        batchSize: 1000,
        signal: controller.signal,
        onProgress: (table) => {
          if (table === 'log_entries') controller.abort();
        },
      }),
      (err) => err.name === 'AbortError',
    );
    const row = await target.get('SELECT count(*) AS n FROM log_entries');
    assert.equal(row.n, 1000);
  });

  it('continues AUTOINCREMENT ids at max + 1 on SQLite', async () => {
    // A gap and a deleted last row: SQLite's own counter on the source is
    // past max(id), the copy continues right after the highest id it holds.
    await source.run('DELETE FROM log_entries WHERE id = (SELECT max(id) FROM log_entries)');
    const max = (await source.get('SELECT max(id) AS max FROM log_entries')).max;
    await copyAllTables(source, target);

    const inserted = await target.run(
      'INSERT INTO log_entries (monitored_process_id, logged_at, log) VALUES (?, ?, ?) RETURNING id',
      ['m1', 1, 'after'],
    );
    assert.equal(inserted.rows[0].id, max + 1);
    const seq = await target.get("SELECT seq FROM sqlite_sequence WHERE name = 'log_entries'");
    assert.equal(seq.seq, max + 1);
  });

  it('copies a row whose text holds a NUL byte, without the byte', async () => {
    await source.run('INSERT INTO log_entries (monitored_process_id, logged_at, log_level, log) VALUES (?, ?, ?, ?)', [
      'm1',
      99,
      'info',
      'a\u0000b',
    ]);
    await copyAllTables(source, target);
    assert.equal((await target.get('SELECT log FROM log_entries WHERE logged_at = 99')).log, 'ab');
  });

  describe('into PostgreSQL', function () {
    let database;
    let pgTarget;

    beforeEach(async function () {
      if (!TEST_PG_URL) return this.skip();
      database = await createTestDatabase();
      pgTarget = await openDb({ client: 'postgres', pg: database.settings });
    });

    afterEach(async () => {
      await pgTarget?.close();
      await database?.drop();
      pgTarget = null;
      database = null;
    });

    it('arrives unchanged: Buffers, REAL values, large integers and NULLs', async () => {
      await copyAllTables(source, pgTarget, { batchSize: 2 });
      for (const { name, key } of HAWKEYE_TABLES) {
        const sorted = (rows) => [...rows].sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0));
        assert.deepEqual(
          sorted(await pgTarget.all(`SELECT * FROM ${name}`)),
          sorted(await source.all(`SELECT * FROM ${name}`)),
          name,
        );
      }
    });

    it('copies a row whose text holds a NUL byte', async () => {
      await source.run(
        'INSERT INTO log_entries (monitored_process_id, logged_at, log_level, log) VALUES (?, ?, ?, ?)',
        ['m1', 99, 'info', 'a\u0000b'],
      );
      await copyAllTables(source, pgTarget);
      assert.equal((await pgTarget.get('SELECT log FROM log_entries WHERE logged_at = 99')).log, 'ab');
    });

    it('continues ids after the copy on PostgreSQL', async () => {
      await source.run('DELETE FROM deployment_history');
      const max = (await source.get('SELECT max(id) AS max FROM log_entries')).max;
      await copyAllTables(source, pgTarget);

      const log = await pgTarget.run(
        'INSERT INTO log_entries (monitored_process_id, logged_at, log) VALUES (?, ?, ?) RETURNING id',
        ['m1', 1, 'after'],
      );
      assert.equal(log.rows[0].id, max + 1);
      // An empty table keeps its identity at the start.
      const history = await pgTarget.run(
        'INSERT INTO deployment_history (deployment_id, deployed_at) VALUES (?, ?) RETURNING id',
        ['d1', 1],
      );
      assert.equal(history.rows[0].id, 1);
    });
  });
});

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { HAWKEYE_TABLES } from '../../lib/storage/tables.js';

/** The public key of the seeded passkey: bytes that are no valid UTF-8. */
export const PASSKEY_KEY = Buffer.from([0, 1, 2, 254, 255]);

/** The largest timestamp the seed uses, an integer far beyond 32 bits. */
export const BIG = 2 ** 52;

/**
 * Put rows into every Hawkeye table of a migrated database: a passkey
 * Buffer, REAL values such as 0.1, integers up to 2 ** 52, NULLs, and text
 * keys whose order differs between binary and locale collation.
 *
 * @param {import('../../lib/storage/sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<void>}
 */
export async function seedEveryTable(db) {
  await db.transaction(async (tx) => {
    const insert = (table, columns, values) =>
      tx.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, values);

    const processColumns = ['id', 'pm2_name', 'is_orphan', 'created_at', 'alerts_enabled', 'alert_ignore_patterns'];
    await insert('monitored_processes', processColumns, ['m1', 'app', 0, BIG, 1, '["%timeout%"]']);
    await insert('monitored_processes', processColumns, ['M2', 'other', 1, 1, 0, '[]']);

    await insert(
      'deployments',
      ['id', 'pm2_name', 'repo_url', 'deploy_path', 'created_at', 'build_cmd', 'watch_last_commit', 'health_url'],
      ['d1', 'app', 'https://example.invalid/app.git', '/srv/app', BIG, null, 'abc123', null],
    );

    for (const [key, value, at] of [
      ['a.key', 'one', 1],
      ['B.key', 'two', 2],
      ['Z.key', 'three', 3],
      ['_x', 'four', BIG],
    ]) {
      await insert('alerting_settings', ['key', 'value', 'updated_at'], [key, value, at]);
    }

    const connectionColumns = [
      'id',
      'name',
      'type',
      'settings',
      'password',
      'remember_password',
      'read_only',
      'created_at',
      'updated_at',
    ];
    await insert('sql_connections', connectionColumns, [
      'c1',
      'Prod',
      'postgres',
      '{"host":"db"}',
      's3cret',
      'always',
      1,
      1,
      2,
    ]);
    await insert('sql_connections', connectionColumns, ['c2', 'File', 'sqlite', '{}', null, 'never', 0, 3, BIG]);

    await insert(
      'passkeys',
      ['id', 'public_key', 'counter', 'transports', 'rp_id', 'name', 'created_at', 'last_used_at'],
      ['pk1', PASSKEY_KEY, 7, '["usb"]', 'localhost', 'Laptop', BIG, null],
    );

    await insert(
      'deployment_history',
      ['deployment_id', 'deployed_at', 'commit_sha', 'version', 'triggered_by'],
      ['d1', BIG, 'abc123', null, 'manual'],
    );

    const logColumns = ['monitored_process_id', 'logged_at', 'log_level', 'log'];
    await insert('log_entries', logColumns, ['m1', 1, 'info', 'one']);
    await insert('log_entries', logColumns, ['m1', 2, null, 'two\n    at frame (file.js:1:1)']);
    await insert('log_entries', logColumns, ['M2', BIG, 'error', 'drei ü']);

    await insert('metrics_history', ['monitored_process_id', 'sampled_at', 'cpu', 'memory'], ['m1', BIG, 0.1, 2 ** 40]);

    const customColumns = ['monitored_process_id', 'metric_name', 'unit', 'sampled_at', 'value'];
    await insert('custom_metrics_history', customColumns, ['m1', 'heap', 'MiB', BIG, 0.1]);
    await insert('custom_metrics_history', customColumns, ['m1', 'loop', null, 1, 1e-300]);

    await insert('host_metrics_history', ['sampled_at', 'cpu', 'ram', 'disk'], [BIG, 0.1, 33.3, 99.99]);
  });
}

/**
 * Compare two primary key values the same way on every database: numbers by
 * value, text by code unit (never by locale).
 *
 * @param {number|string} a
 * @param {number|string} b
 * @returns {number}
 */
function compareKeys(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Every row of every Hawkeye table, sorted by primary key in JS so the order
 * does not depend on the database's collation.
 *
 * @param {import('../../lib/storage/sqliteAdapter.js').DbAdapter} db
 * @param {{ skipSettings?: string[] }} [options] - `alerting_settings` keys to leave out.
 * @returns {Promise<Record<string, object[]>>}
 */
export async function snapshotTables(db, { skipSettings = [] } = {}) {
  /** @type {Record<string, object[]>} */
  const snapshot = {};
  for (const { name, key } of HAWKEYE_TABLES) {
    const rows = await db.all(`SELECT * FROM ${name}`);
    snapshot[name] = rows
      .filter((row) => name !== 'alerting_settings' || !skipSettings.includes(row.key))
      .map((row) => ({ ...row }))
      .sort((a, b) => compareKeys(a[key], b[key]));
  }
  return snapshot;
}

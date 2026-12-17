/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import Database from 'better-sqlite3';
import { up } from '../lib/storage/migrations/008.alerta-endpoints.js';
import { up as up017 } from '../lib/storage/migrations/017.alerta-endpoint-key.js';
import { getDb } from '../lib/storage/db.js';

describe('migration 008: alerta endpoints', () => {
  it('drops the old alerta targets setting, so saving the settings works again', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE alerting_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    const insert = db.prepare('INSERT INTO alerting_settings (key, value, updated_at) VALUES (?, ?, 1)');
    insert.run('reporter.alerta.targets', 'chriz, katha');
    insert.run('reporter.alerta.url', 'https://alerta.example.com');

    up(db);

    const keys = db
      .prepare('SELECT key FROM alerting_settings ORDER BY key')
      .all()
      .map((row) => row.key);
    assert.deepEqual(keys, ['reporter.alerta.url']);
  });
});

describe('migration 017: alerta endpoint key', () => {
  const KEYS = ['reporter.alerta.url', 'reporter.alerta.apiKey', 'reporter.alerta.endpoints'];

  /** @returns {Promise<Record<string, string>>} the stored alerta rows of KEYS */
  async function stored() {
    const rows = await getDb().all(
      `SELECT key, value FROM alerting_settings WHERE key IN (${KEYS.map(() => '?').join(', ')}) ORDER BY key`,
      KEYS,
    );
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  /** Remove the alerta rows, so other test files neither leak into these tests nor see theirs. */
  async function clearKeys() {
    for (const key of KEYS) await getDb().run('DELETE FROM alerting_settings WHERE key = ?', [key]);
  }

  beforeEach(clearKeys);
  afterEach(clearKeys);

  it('drops the stored endpoint names and keeps the URL and the key', async () => {
    for (const [key, value] of [
      ['reporter.alerta.url', 'https://alerta.example.com'],
      ['reporter.alerta.apiKey', 'old-user-key'],
      ['reporter.alerta.endpoints', 'homeassistant_zu_hause, telegram_familie'],
    ]) {
      await getDb().run('INSERT INTO alerting_settings (key, value, updated_at) VALUES (?, ?, 1)', [key, value]);
    }

    await up017(getDb());

    assert.deepEqual(await stored(), {
      'reporter.alerta.apiKey': 'old-user-key',
      'reporter.alerta.url': 'https://alerta.example.com',
    });
  });

  it('does nothing on an install that never set up alerta', async () => {
    await up017(getDb());

    assert.deepEqual(await stored(), {});
  });
});

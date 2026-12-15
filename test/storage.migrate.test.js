/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, before, after, beforeEach, afterEach } from 'mocha';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations, MigrationError, LEGACY_LAST_MIGRATION } from '../lib/storage/migrate.js';
import { createSqliteAdapter } from '../lib/storage/sqliteAdapter.js';
import { createPostgresAdapter } from '../lib/storage/postgresAdapter.js';
import { HAWKEYE_TABLES, countRows, hasHawkeyeTables } from '../lib/storage/tables.js';
import { TEST_PG_URL, createTestDatabase } from './helpers/pg.js';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'storage', 'migrations');

/**
 * Apply migrations 001 to 015 the way the old synchronous runner did.
 *
 * @param {import('better-sqlite3').Database} handle
 * @returns {Promise<void>}
 */
async function applyLegacy(handle) {
  handle.exec(
    'CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)',
  );
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.js') && f <= LEGACY_LAST_MIGRATION)
    .sort();
  for (const file of files) {
    const { up } = await import(pathToFileURL(path.join(MIGRATIONS_DIR, file)).href);
    up(handle);
    handle
      .prepare('INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES (?, ?, ?)')
      .run(file, 'legacy', 1);
  }
}

describe('migrations on SQLite', () => {
  let handle;
  let adapter;

  beforeEach(() => {
    handle = new Database(':memory:');
    handle.pragma('foreign_keys = ON');
    adapter = createSqliteAdapter(handle);
  });

  afterEach(() => {
    handle.close();
  });

  it('marks an existing install as having chosen its database', async () => {
    await applyLegacy(handle);
    handle
      .prepare(
        "INSERT INTO deployments (id, pm2_name, repo_url, deploy_path, created_at) VALUES ('d1', 'app', 'url', '/x', 1)",
      )
      .run();
    await runMigrations(adapter, { sqliteHandle: handle });
    const row = await adapter.get("SELECT value FROM alerting_settings WHERE key = 'database.choiceMade'");
    assert.equal(row.value, '1');
  });

  it('marks an install that only monitors a process', async () => {
    await applyLegacy(handle);
    handle.prepare("INSERT INTO monitored_processes (id, pm2_name, created_at) VALUES ('m1', 'app', 1)").run();
    await runMigrations(adapter, { sqliteHandle: handle });
    const row = await adapter.get("SELECT value FROM alerting_settings WHERE key = 'database.choiceMade'");
    assert.equal(row.value, '1');
  });

  it('leaves a fresh install without a choice', async () => {
    await runMigrations(adapter, { sqliteHandle: handle });
    const row = await adapter.get("SELECT value FROM alerting_settings WHERE key = 'database.choiceMade'");
    assert.equal(row, undefined);
    assert.equal((await adapter.get('SELECT count(*) AS n FROM schema_migrations')).n, 16);
  });

  it('applies nothing twice', async () => {
    await runMigrations(adapter, { sqliteHandle: handle });
    await runMigrations(adapter, { sqliteHandle: handle });
    assert.equal((await adapter.get('SELECT count(*) AS n FROM schema_migrations')).n, 16);
  });

  it('throws a MigrationError that names the file', async () => {
    await applyLegacy(handle);
    handle.exec('DROP TABLE deployments');
    await assert.rejects(
      () => runMigrations(adapter, { sqliteHandle: handle }),
      (err) => err instanceof MigrationError && err.message.includes('016.database-choice.js'),
    );
  });

  it('counts rows and detects the tables', async () => {
    assert.equal(await hasHawkeyeTables(adapter), false);
    await runMigrations(adapter, { sqliteHandle: handle });
    assert.equal(await hasHawkeyeTables(adapter), true);
    const counts = await countRows(adapter);
    assert.deepEqual(
      Object.keys(counts),
      HAWKEYE_TABLES.map((t) => t.name),
    );
    assert.ok(Object.values(counts).every((n) => n === 0));
  });
});

describe('migrations on PostgreSQL', () => {
  let testDb;
  let pg;
  let handle;
  let sqlite;

  before(async function () {
    if (!TEST_PG_URL) this.skip();
    testDb = await createTestDatabase();
    pg = await createPostgresAdapter(testDb.settings);
    handle = new Database(':memory:');
    sqlite = createSqliteAdapter(handle);
  });

  after(async () => {
    if (pg) await pg.close();
    if (handle) handle.close();
    if (testDb) await testDb.drop();
  });

  it('builds the baseline and records 001 to 016 on PostgreSQL', async () => {
    assert.equal(await hasHawkeyeTables(pg), false);
    await runMigrations(pg);
    assert.equal((await pg.get('SELECT count(*) AS n FROM schema_migrations')).n, 16);
    assert.equal(
      (await pg.get("SELECT checksum FROM schema_migrations WHERE filename = '001.initial-schema.js'")).checksum,
      'pg-baseline',
    );
    assert.equal(await hasHawkeyeTables(pg), true);
  });

  it('runs again without changing anything', async () => {
    await runMigrations(pg);
    assert.equal((await pg.get('SELECT count(*) AS n FROM schema_migrations')).n, 16);
  });

  it('has the same columns and indexes on both databases', async () => {
    await runMigrations(sqlite, { sqliteHandle: handle });

    for (const { name } of HAWKEYE_TABLES) {
      const sqliteColumns = handle
        .prepare(`PRAGMA table_info(${name})`)
        .all()
        .map((c) => c.name);
      const pgColumns = (
        await pg.all(
          'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position',
          [name],
        )
      ).map((c) => c.column_name);
      assert.deepEqual(pgColumns, sqliteColumns, `columns of ${name}`);
    }

    const sqliteIndexes = handle
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name",
      )
      .all()
      .map((i) => i.name);
    // Primary key and UNIQUE indexes belong to constraints; SQLite hides them as autoindexes.
    const pgIndexes = (
      await pg.all(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE contype IN ('p', 'u'))
          ORDER BY indexname`,
      )
    ).map((i) => i.indexname);
    assert.deepEqual(pgIndexes, sqliteIndexes);
  });

  it('marks an existing PostgreSQL install through 016', async () => {
    const other = await createTestDatabase();
    const db = await createPostgresAdapter(other.settings);
    try {
      await runMigrations(db);
      assert.equal(await db.get("SELECT value FROM alerting_settings WHERE key = 'database.choiceMade'"), undefined);
      await db.run("INSERT INTO monitored_processes (id, pm2_name, created_at) VALUES ('m1', 'app', 1)");
      await db.run("DELETE FROM schema_migrations WHERE filename = '016.database-choice.js'");
      await runMigrations(db);
      assert.equal((await db.get("SELECT value FROM alerting_settings WHERE key = 'database.choiceMade'")).value, '1');
    } finally {
      await db.close();
      await other.drop();
    }
  });
});

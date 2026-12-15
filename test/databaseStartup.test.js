/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, before, beforeEach, afterEach } from 'mocha';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import Database from 'better-sqlite3';
import request from 'supertest';
import app from '../lib/transport/server.js';
import config from '../lib/config.js';
import logger from '../lib/service/logger.js';
import {
  MIGRATION_FILE,
  describeSourceRemoval,
  getActiveDbConfig,
  getStartupStatus,
  openDatabase,
  removeSource,
} from '../lib/service/databaseStartup.js';
import { readHawkeyeEnv } from '../lib/service/hawkeyeEnv.js';
import { pgEnvValues } from '../lib/service/databaseConfig.js';
import { closeDb, getDb, initDb, swapDb } from '../lib/storage/db.js';
import { MigrationError } from '../lib/storage/migrate.js';
import { countRows, hasHawkeyeTables } from '../lib/storage/tables.js';
import { getSetting } from '../lib/storage/alertingSettingsStorage.js';
import { createPostgresAdapter } from '../lib/storage/postgresAdapter.js';
import { createSqliteAdapter } from '../lib/storage/sqliteAdapter.js';
import { TEST_PG_URL, adminSettings, createTestDatabase } from './helpers/pg.js';
import { captureLogs, unavailableError } from './helpers/unavailableDb.js';

/** A password that must never reach a log line. */
const PASSWORD = 'pw-never-logged-7c1f';

/** PostgreSQL keys of a server nothing listens on. */
const DEAD_PG = {
  PG_HOST: '127.0.0.1',
  PG_PORT: '1',
  PG_DATABASE: 'hawkeye',
  PG_USER: 'hawkeye',
  PG_PASSWORD: PASSWORD,
  PG_SSLMODE: 'disable',
};

/**
 * Write Hawkeye's .env as KEY=VALUE lines.
 *
 * @param {Record<string, string>} values
 */
function writeEnv(values) {
  fs.writeFileSync(
    config.ENV_FILE_PATH,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    'utf8',
  );
}

/**
 * Open a SQLite file, put `rows` settings into it and close it again.
 *
 * @param {string} file
 * @param {number} rows
 * @returns {Promise<Record<string, number>>} The row counts of the file.
 */
async function seedSqlite(file, rows) {
  const db = await initDb({ client: 'sqlite', path: file });
  for (let i = 0; i < rows; i++) {
    await db.run('INSERT INTO alerting_settings (key, value, updated_at) VALUES (?, ?, ?)', [`seed.${i}`, 'x', 1]);
  }
  const counts = await countRows(db);
  await closeDb();
  return counts;
}

/**
 * Write the record a migration run leaves for the next start.
 *
 * @param {'sqlite'|'postgres'} from
 * @param {'sqlite'|'postgres'} to
 * @param {Record<string, number>} counts
 */
function writeRecord(from, to, counts) {
  fs.writeFileSync(MIGRATION_FILE, JSON.stringify({ from, to, startedAt: Date.now(), counts }), { mode: 0o600 });
}

/**
 * A `connect` that opens real SQLite files and uses a SQLite file as the
 * PostgreSQL database, so a pending migration can be finished without a
 * PostgreSQL server.
 *
 * @param {{ pgFile?: string, pgError?: () => Error }} options - `pgError`
 *   makes every PostgreSQL connection fail with that error.
 * @returns {Function & { calls: string[] }}
 */
function fakeConnect({ pgFile, pgError } = {}) {
  const calls = [];
  const connect = async (options) => {
    calls.push(options.client);
    if (options.client !== 'postgres') return initDb(options);
    if (pgError) throw pgError();
    return initDb({ client: 'sqlite', path: pgFile, beforeMigrations: options.beforeMigrations });
  };
  connect.calls = calls;
  return connect;
}

describe('database startup', () => {
  let dir;
  let envBefore;
  let suiteConfig;
  let restoreDb;
  let logs;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-startup-'));
    envBefore = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    suiteConfig = getActiveDbConfig();
    restoreDb = swapDb(null);
    logs = captureLogs(logger);
  });

  afterEach(async () => {
    await closeDb();
    restoreDb();
    // Back to the suite's database, through the same function the server uses.
    await openDatabase({ readConfig: () => suiteConfig, connect: async () => getDb() });
    logs.restore();
    fs.writeFileSync(config.ENV_FILE_PATH, envBefore, 'utf8');
    fs.rmSync(MIGRATION_FILE, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Assert that no captured log line holds the test password. */
  function assertNoPasswordLogged() {
    assert.ok(!logs.lines.some((line) => line.includes(PASSWORD)), 'a log line holds the password');
  }

  it('falls back to the source when the target stays away', async () => {
    const source = path.join(dir, 'source', 'pm2-hawkeye.db');
    const counts = await seedSqlite(source, 2);
    writeEnv({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', SQLITE_DB_PATH: source, ...DEAD_PG });
    writeRecord('sqlite', 'postgres', counts);
    const connect = fakeConnect({ pgError: unavailableError });

    const db = await openDatabase({ connect, fallbackMs: 30, retryMs: 10 });

    assert.equal(db.dialect, 'sqlite');
    assert.equal(getStartupStatus(), 'ready');
    assert.ok(connect.calls.filter((client) => client === 'postgres').length >= 2, 'the target was retried');
    assert.equal(readHawkeyeEnv().DB_CLIENT, 'sqlite');
    assert.equal(readHawkeyeEnv().DB_PREVIOUS_CLIENT, undefined);
    assert.equal(readHawkeyeEnv().PG_PASSWORD, undefined);
    assert.equal(readHawkeyeEnv().PG_HOST, undefined);
    assert.equal(readHawkeyeEnv().SQLITE_DB_PATH, source);
    assert.equal(fs.existsSync(MIGRATION_FILE), false);
    const last = JSON.parse(await getSetting('database.lastMigration'));
    assert.match(last.error, /./);
    assert.equal(last.from, 'sqlite');
    assert.equal(last.to, 'postgres');
    assert.deepEqual(last.removed, []);
    assert.equal(getActiveDbConfig().client, 'sqlite');
    assert.equal((await countRows(db)).alerting_settings, counts.alerting_settings + 1, 'only the record was added');
    assertNoPasswordLogged();
  });

  it('removes the SQLite files but not the folder after a good start', async () => {
    const sourceDir = path.join(dir, 'source');
    const source = path.join(sourceDir, 'pm2-hawkeye.db');
    const counts = await seedSqlite(source, 3);
    fs.writeFileSync(`${source}-wal`, '');
    fs.writeFileSync(`${source}-shm`, '');
    fs.mkdirSync(path.join(sourceDir, 'backups'));
    fs.writeFileSync(path.join(sourceDir, 'backups', 'keep.hawkeye-backup'), 'x');
    const target = path.join(dir, 'target.db');
    await seedSqlite(target, 3);
    writeEnv({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', SQLITE_DB_PATH: source, ...DEAD_PG });
    writeRecord('sqlite', 'postgres', counts);

    const db = await openDatabase({ connect: fakeConnect({ pgFile: target }) });

    assert.ok(db);
    assert.equal(getStartupStatus(), 'ready');
    assert.equal(getActiveDbConfig().client, 'postgres');
    for (const file of [source, `${source}-wal`, `${source}-shm`]) assert.equal(fs.existsSync(file), false, file);
    assert.ok(fs.existsSync(path.join(sourceDir, 'backups', 'keep.hawkeye-backup')));
    const env = readHawkeyeEnv();
    assert.equal(env.SQLITE_DB_PATH, undefined);
    assert.equal(env.DB_PREVIOUS_CLIENT, undefined);
    assert.equal(env.DB_CLIENT, 'postgres');
    assert.equal(env.PG_PASSWORD, PASSWORD);
    assert.equal(fs.existsSync(MIGRATION_FILE), false);
    const last = JSON.parse(await getSetting('database.lastMigration'));
    assert.equal(last.from, 'sqlite');
    assert.equal(last.to, 'postgres');
    assert.equal(last.rows, 3);
    assert.deepEqual(last.removed, [source, `${source}-wal`, `${source}-shm`]);
    assert.equal(last.error, undefined);
    assert.equal(last.cleanupFailed, undefined);
    assertNoPasswordLogged();
  });

  it('describes the SQLite files and keys that removing the source takes', async () => {
    const source = path.join(dir, 'source', 'pm2-hawkeye.db');
    await seedSqlite(source, 1);
    fs.writeFileSync(`${source}-wal`, '');
    fs.writeFileSync(`${source}-shm`, '');

    const described = await describeSourceRemoval(
      { dialect: 'sqlite' },
      { sqlitePath: source, env: { SQLITE_DB_PATH: source, PORT: '3030' } },
    );

    assert.deepEqual(described, {
      paths: [source, `${source}-wal`, `${source}-shm`],
      tables: [],
      envKeys: ['SQLITE_DB_PATH'],
    });
    const unset = await describeSourceRemoval({ dialect: 'sqlite' }, { sqlitePath: source, env: {} });
    assert.deepEqual(unset.envKeys, [], 'a key that is not in .env does not go');
    // The description is what the removal then takes.
    const removed = await removeSource({ client: 'postgres', previousClient: 'sqlite', sqlitePath: source, pg: null });
    assert.deepEqual(removed, described.paths);
  });

  it('falls back when a row count differs', async () => {
    const source = path.join(dir, 'source.db');
    const counts = await seedSqlite(source, 3);
    const target = path.join(dir, 'target.db');
    await seedSqlite(target, 2);
    writeEnv({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', SQLITE_DB_PATH: source, ...DEAD_PG });
    writeRecord('sqlite', 'postgres', counts);

    const db = await openDatabase({ connect: fakeConnect({ pgFile: target }) });

    assert.equal(getActiveDbConfig().client, 'sqlite');
    assert.equal(getActiveDbConfig().sqlitePath, source);
    assert.equal((await countRows(db)).alerting_settings, 4, 'the source with its rows and the record');
    assert.equal(readHawkeyeEnv().DB_CLIENT, 'sqlite');
    assert.equal(readHawkeyeEnv().PG_HOST, undefined);
    assert.ok(fs.existsSync(source));
    assert.ok(fs.existsSync(target), 'the target keeps its stale copy');
    assert.equal(fs.existsSync(MIGRATION_FILE), false);
    assert.match(JSON.parse(await getSetting('database.lastMigration')).error, /alerting_settings/);
  });

  it('does not go back to an old database that was removed already', async () => {
    // An earlier start removed the source and then could not update .env.
    const source = path.join(dir, 'source', 'pm2-hawkeye.db');
    writeEnv({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', SQLITE_DB_PATH: source, ...DEAD_PG });
    writeRecord('sqlite', 'postgres', { alerting_settings: 3 });
    const env = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');

    const db = await openDatabase({ connect: fakeConnect({ pgError: unavailableError }), fallbackMs: 30, retryMs: 10 });

    assert.equal(db, null);
    assert.equal(getStartupStatus(), 'failed');
    assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), env, '.env still names the new database');
    assert.ok(fs.existsSync(MIGRATION_FILE));
    assert.equal(fs.existsSync(source), false, 'no empty database was created in its place');
    assert.ok(logs.lines.some((line) => line.includes('holds no Hawkeye data any more')));
    assertNoPasswordLogged();
  });

  it('removes nothing while .env cannot be told the migration is done', async function () {
    if (process.getuid?.() === 0) this.skip(); // root writes into a read-only folder anyway
    const source = path.join(dir, 'source.db');
    const counts = await seedSqlite(source, 2);
    const target = path.join(dir, 'target.db');
    await seedSqlite(target, 2);
    writeEnv({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', SQLITE_DB_PATH: source, ...DEAD_PG });
    writeRecord('sqlite', 'postgres', counts);
    // .env is replaced through a temp file, so the folder is what must not be writable.
    const envFolder = path.dirname(config.ENV_FILE_PATH);
    fs.chmodSync(envFolder, 0o500);
    try {
      const db = await openDatabase({ connect: fakeConnect({ pgFile: target }) });

      assert.equal(db, null);
      assert.equal(getStartupStatus(), 'failed');
      assert.throws(() => getDb(), /not initialised/, 'no closed handle stays shared');
      assert.ok(fs.existsSync(source), 'the old database stays');
      assert.ok(fs.existsSync(MIGRATION_FILE));
      assert.equal(readHawkeyeEnv().DB_PREVIOUS_CLIENT, 'sqlite');
      assert.ok(logs.lines.some((line) => line.includes('Nothing was removed')));
    } finally {
      fs.chmodSync(envFolder, 0o700);
    }
  });

  it('keeps running on the target when the source cannot be removed', async () => {
    const target = path.join(dir, 'target.db');
    const counts = await seedSqlite(target, 1);
    writeEnv({ DB_CLIENT: 'sqlite', DB_PREVIOUS_CLIENT: 'postgres', SQLITE_DB_PATH: target, ...DEAD_PG });
    writeRecord('postgres', 'sqlite', counts);

    const db = await openDatabase();

    assert.equal(db.dialect, 'sqlite');
    assert.equal(getStartupStatus(), 'ready');
    assert.equal(getActiveDbConfig().sqlitePath, target);
    const last = JSON.parse(await getSetting('database.lastMigration'));
    assert.match(last.cleanupFailed, /./);
    assert.equal(last.error, undefined);
    assert.deepEqual(last.removed, []);
    const env = readHawkeyeEnv();
    assert.equal(env.DB_PREVIOUS_CLIENT, undefined);
    assert.equal(env.DB_CLIENT, 'sqlite');
    assert.equal(env.PG_HOST, '127.0.0.1', 'the source keys stay for another try');
    assert.equal(fs.existsSync(MIGRATION_FILE), false);
    assertNoPasswordLogged();
  });

  it('does not start empty next to an SQLite file with data', async () => {
    const sqliteFile = path.join(dir, 'pm2-hawkeye.db');
    await seedSqlite(sqliteFile, 1);
    const emptyPg = path.join(dir, 'empty-postgres.db');
    writeEnv({ DB_CLIENT: 'postgres', SQLITE_DB_PATH: sqliteFile, ...DEAD_PG });

    const db = await openDatabase({ connect: fakeConnect({ pgFile: emptyPg }) });

    assert.equal(db, null);
    assert.equal(getStartupStatus(), 'failed');
    assert.ok(logs.lines.some((line) => /Migrate to PostgreSQL/.test(line) && line.includes(sqliteFile)));
    // No migration ran on the empty database, so the assistant can still use it.
    const handle = new Database(emptyPg, { readonly: true });
    try {
      assert.equal(await hasHawkeyeTables(createSqliteAdapter(handle)), false);
    } finally {
      handle.close();
    }
    assertNoPasswordLogged();
  });

  it('starts on an empty PostgreSQL database when the SQLite file holds nothing', async () => {
    writeEnv({ DB_CLIENT: 'postgres', SQLITE_DB_PATH: path.join(dir, 'missing.db'), ...DEAD_PG });

    const db = await openDatabase({ connect: fakeConnect({ pgFile: path.join(dir, 'empty-postgres.db') }) });

    assert.ok(db);
    assert.equal(getStartupStatus(), 'ready');
    assert.equal(getActiveDbConfig().client, 'postgres');
  });

  it('keeps waiting while the database is away and nothing is pending', async () => {
    writeEnv({ DB_CLIENT: 'postgres', ...DEAD_PG });
    const controller = new AbortController();
    let sleeps = 0;
    const connect = fakeConnect({ pgError: unavailableError });

    const db = await openDatabase({
      connect,
      retryMs: 10_000,
      sleep: async (ms) => {
        assert.equal(ms, 10_000);
        sleeps += 1;
        if (sleeps === 3) controller.abort();
      },
      signal: controller.signal,
    });

    assert.equal(db, null);
    assert.equal(getStartupStatus(), 'waiting');
    assert.deepEqual(connect.calls, ['postgres', 'postgres', 'postgres']);
    const reasons = logs.lines.filter((line) => line.includes('ECONNREFUSED'));
    assert.equal(reasons.length, 3, 'the reason is logged on every try');
    assertNoPasswordLogged();
  });

  it('keeps waiting when a migration fails because the connection dropped', async () => {
    writeEnv({ DB_CLIENT: 'postgres', ...DEAD_PG });
    const controller = new AbortController();

    const db = await openDatabase({
      connect: async () => {
        throw new MigrationError('016.database-choice.js', unavailableError());
      },
      sleep: async () => controller.abort(),
      signal: controller.signal,
    });

    assert.equal(db, null);
    assert.equal(getStartupStatus(), 'waiting');
  });

  it('stays on the status page when a migration fails', async () => {
    writeEnv({ SQLITE_DB_PATH: path.join(dir, 'x.db') });
    const db = await openDatabase({
      connect: async () => {
        throw new MigrationError('099.broken.js', new Error('syntax error'));
      },
    });

    assert.equal(db, null);
    assert.equal(getStartupStatus(), 'failed');
    assert.ok(logs.lines.some((line) => line.includes('099.broken.js')));
  });

  it('describes the database it opened, not what .env says', async () => {
    const file = path.join(dir, 'open.db');
    writeEnv({ SQLITE_DB_PATH: file });
    await openDatabase();
    // A migration run switches .env before the restart.
    writeEnv({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', SQLITE_DB_PATH: file, ...DEAD_PG });

    const login = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.91')
      .send({ username: 'admin', password: 'admin' });
    assert.equal(login.status, 200);
    const session = await request(app).get('/api/auth/session').set('Cookie', login.headers['set-cookie']);

    assert.deepEqual(session.body.config.database, { client: 'sqlite', path: file });
  });

  describe('with PostgreSQL', function () {
    this.timeout(20_000);

    before(function () {
      if (!TEST_PG_URL) this.skip();
    });

    /**
     * Run one statement as the superuser of the test server.
     *
     * @param {string} sql
     * @returns {Promise<void>}
     */
    async function adminRun(sql) {
      const client = new pg.Client({ ...adminSettings(), ssl: false });
      await client.connect();
      try {
        await client.query(sql);
      } finally {
        await client.end();
      }
    }

    it('creates a missing database when the login may', async () => {
      const name = `hawkeye_test_${crypto.randomBytes(4).toString('hex')}`;
      writeEnv({
        DB_CLIENT: 'postgres',
        SQLITE_DB_PATH: path.join(dir, 'missing.db'),
        ...pgEnvValues({ ...adminSettings(), database: name }),
      });
      try {
        const db = await openDatabase();
        assert.equal(db.dialect, 'postgres');
        assert.equal(getStartupStatus(), 'ready');
        assert.equal(await hasHawkeyeTables(db), true);
      } finally {
        await closeDb();
        await adminRun(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      }
    });

    it('stays on the status page when the login may not create the database', async () => {
      const role = `hawkeye_test_${crypto.randomBytes(4).toString('hex')}`;
      const name = `hawkeye_test_${crypto.randomBytes(4).toString('hex')}`;
      await adminRun(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}' NOCREATEDB NOSUPERUSER`);
      writeEnv({
        DB_CLIENT: 'postgres',
        ...pgEnvValues({ ...adminSettings(), database: name, user: role, password: PASSWORD }),
      });
      try {
        const db = await openDatabase({ retryMs: 1 });
        assert.equal(db, null);
        assert.equal(getStartupStatus(), 'failed');
        const line = logs.lines.find((text) => text.includes('CREATEDB'));
        assert.ok(line, 'the missing right is logged');
        assert.ok(line.includes(name) && /restart/i.test(line), line);
        assertNoPasswordLogged();
      } finally {
        await adminRun(`DROP ROLE IF EXISTS ${role}`);
      }
    });

    it('does not go back to a PostgreSQL source whose tables were removed', async () => {
      const source = await createTestDatabase();
      try {
        const target = path.join(dir, 'target.db');
        await seedSqlite(target, 1);
        writeEnv({
          DB_CLIENT: 'sqlite',
          DB_PREVIOUS_CLIENT: 'postgres',
          SQLITE_DB_PATH: target,
          ...pgEnvValues(source.settings),
        });
        writeRecord('postgres', 'sqlite', { alerting_settings: 5 });
        const env = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');

        const db = await openDatabase();

        assert.equal(db, null);
        assert.equal(getStartupStatus(), 'failed');
        assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), env);
        const check = await createPostgresAdapter(source.settings, { max: 1 });
        try {
          assert.equal(await hasHawkeyeTables(check), false, 'no migration ran on the removed source');
        } finally {
          await check.close();
        }
      } finally {
        await source.drop();
      }
    });

    it('describes the PostgreSQL tables and keys that removing the source takes', async () => {
      const source = await createTestDatabase();
      try {
        await initDb({ client: 'postgres', pg: source.settings });
        await getDb().exec('CREATE TABLE not_hawkeye (id INT)');
        const env = pgEnvValues(source.settings);

        const described = await describeSourceRemoval(getDb(), { sqlitePath: path.join(dir, 'none.db'), env });
        await closeDb();

        assert.deepEqual(described.paths, []);
        assert.ok(described.tables.includes('log_entries'));
        assert.ok(described.tables.includes('schema_migrations'));
        assert.ok(!described.tables.includes('not_hawkeye'), 'only tables of Hawkeye');
        assert.deepEqual(described.envKeys, Object.keys(env));
        const removed = await removeSource({
          client: 'sqlite',
          previousClient: 'postgres',
          sqlitePath: path.join(dir, 'none.db'),
          pg: source.settings,
        });
        assert.deepEqual(removed, described.tables, 'the description is what the removal takes');
      } finally {
        await source.drop();
      }
    });

    it("removes Hawkeye's tables from a PostgreSQL source after a good start", async () => {
      const source = await createTestDatabase();
      try {
        await initDb({ client: 'postgres', pg: source.settings });
        await getDb().exec('CREATE TABLE not_hawkeye (id INT)');
        await closeDb();
        const target = path.join(dir, 'target.db');
        const counts = await seedSqlite(target, 0);
        writeEnv({
          DB_CLIENT: 'sqlite',
          DB_PREVIOUS_CLIENT: 'postgres',
          SQLITE_DB_PATH: target,
          ...pgEnvValues(source.settings),
        });
        writeRecord('postgres', 'sqlite', counts);

        const db = await openDatabase();

        assert.equal(db.dialect, 'sqlite');
        const last = JSON.parse(await getSetting('database.lastMigration'));
        assert.ok(last.removed.includes('schema_migrations'));
        assert.ok(last.removed.includes('log_entries'));
        assert.equal(readHawkeyeEnv().PG_HOST, undefined);
        assert.equal(readHawkeyeEnv().PG_PASSWORD, undefined);
        const check = await createPostgresAdapter(source.settings, { max: 1 });
        try {
          assert.equal(await hasHawkeyeTables(check), false);
          const left = await check.all(
            'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()',
          );
          assert.deepEqual(
            left.map((row) => row.name),
            ['not_hawkeye'],
          );
        } finally {
          await check.close();
        }
      } finally {
        await source.drop();
      }
    });
  });
});

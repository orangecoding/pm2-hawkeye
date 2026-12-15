/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import app from '../lib/transport/server.js';
import config from '../lib/config.js';
import logger from '../lib/service/logger.js';
import { closeDb, getDb, isMaintenance, openDb, setMaintenance, swapDb } from '../lib/storage/db.js';
import { countRows, hasHawkeyeTables } from '../lib/storage/tables.js';
import { createPostgresAdapter } from '../lib/storage/postgresAdapter.js';
import { getSetting, setSetting } from '../lib/storage/alertingSettingsStorage.js';
import { MIGRATION_FILE, getActiveDbConfig, getStartupStatus, openDatabase } from '../lib/service/databaseStartup.js';
import { readHawkeyeEnv } from '../lib/service/hawkeyeEnv.js';
import { pgEnvValues, readDbConfig, resolveSqlitePath } from '../lib/service/databaseConfig.js';
import { isBackupLocked, withBackupLock } from '../lib/service/backupService.js';
import { getBackupSettings } from '../lib/service/backupSettings.js';
import { sampleOnce } from '../lib/service/metricsScheduler.js';
import { storePacketLines } from '../lib/service/logBus.js';
import { runWatchCycle } from '../lib/service/branchWatcher.js';
import { getAuthenticatedSession } from '../lib/security/session.js';
import {
  ConflictError,
  cancelMigration,
  dropCreatedTables,
  dropProvisioned,
  getMigrationState,
  provisionPostgres,
  resetMigration,
  retryCleanup,
  startMigration,
} from '../lib/service/databaseMigration.js';
import { TEST_PG_URL, adminSettings, createTestDatabase } from './helpers/pg.js';
import { captureLogs } from './helpers/unavailableDb.js';
import { seedEveryTable, snapshotTables } from './helpers/hawkeyeRows.js';

/** The admin password of the migration requests, never to show up anywhere. */
const ADMIN_PASSWORD = 'admin-pw-never-shown-4b1d';

/** The password a fake provisioning generates for the dedicated role. */
const ROLE_PASSWORD = 'role-pw-never-shown-77aa';

/** A password .env can only hold quoted: `#`, both quotes and spaces. */
const AWKWARD_PASSWORD = `pa#ss 'w"rd x`;

/** PostgreSQL settings of a target no test ever connects to. */
const FAKE_PG = Object.freeze({
  host: 'db.invalid',
  port: 5433,
  database: 'hawkeye',
  user: 'admin',
  password: ADMIN_PASSWORD,
  sslMode: 'require',
  caFile: null,
});

/**
 * Sign in and return a cookie plus a function that gives a fresh CSRF token.
 *
 * @returns {Promise<{ cookie: string, csrf: () => Promise<string> }>}
 */
async function login() {
  const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
  const cookie = res.headers['set-cookie'][0];
  const csrf = async () => (await request(app).get('/api/auth/session').set('Cookie', cookie)).body.csrfToken;
  return { cookie, csrf };
}

/**
 * Post a JSON body with a fresh CSRF token.
 *
 * @param {{ cookie: string, csrf: () => Promise<string> }} session
 * @param {string} url
 * @param {object} body
 * @returns {Promise<import('supertest').Response>}
 */
async function post(session, url, body) {
  return request(app)
    .post(url)
    .set('Cookie', session.cookie)
    .set('X-CSRF-Token', await session.csrf())
    .send(body);
}

/**
 * Wait `ms`.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A promise and the function that resolves it.
 *
 * @returns {{ promise: Promise<any>, resolve: (value?: any) => void }}
 */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('database migration', function () {
  this.timeout(30_000);

  let dir;
  let envBefore;
  let source;
  let restoreDb;
  let suiteConfig;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-migration-'));
    envBefore = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    suiteConfig = getActiveDbConfig();
    // The run copies the shared database: a fresh SQLite one with a row in
    // every table, the same on both test clients.
    source = await openDb({ client: 'sqlite', path: ':memory:' });
    await seedEveryTable(source);
    restoreDb = swapDb(source);
  });

  afterEach(async () => {
    await resetMigration();
    restoreDb();
    await source.close();
    // Back to the suite's database, through the same function the server uses.
    await openDatabase({ readConfig: () => suiteConfig, connect: async () => getDb() });
    fs.writeFileSync(config.ENV_FILE_PATH, envBefore, 'utf8');
    fs.rmSync(MIGRATION_FILE, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Dependencies that stand in for PostgreSQL: the target is a SQLite file in
   * the temp folder, provisioning only records what it was asked.
   *
   * @param {object} [overrides]
   * @returns {{ deps: object, calls: { provision: object[], unprovision: object[], exit: number[], broadcasts: string[] }, targetFile: string }}
   */
  function fakeDeps(overrides = {}) {
    const calls = { provision: [], unprovision: [], exit: [], broadcasts: [] };
    const targetFile = path.join(dir, 'target.db');
    const deps = {
      provision: async (admin, names) => {
        calls.provision.push(names);
        return {
          settings: names.roleName ? { ...admin, user: names.roleName, password: ROLE_PASSWORD } : { ...admin },
          created: { database: true, role: Boolean(names.roleName) },
        };
      },
      unprovision: async (admin, names, created) => {
        calls.unprovision.push({ names, created });
      },
      openTarget: (target, options = {}) =>
        openDb({ client: 'sqlite', path: targetFile, beforeMigrations: options.beforeMigrations }),
      exit: (code) => calls.exit.push(code),
      underPm2: () => false,
      broadcast: (state) => calls.broadcasts.push(JSON.stringify(state)),
      ...overrides,
    };
    return { deps, calls, targetFile };
  }

  /**
   * A migration request to the fake PostgreSQL target.
   *
   * @param {object} [pgOverrides]
   * @param {{ name: string } | null} [createRole]
   * @returns {object}
   */
  const toPostgres = (pgOverrides = {}, createRole = null) => ({
    target: 'postgres',
    pg: { ...FAKE_PG, ...pgOverrides },
    createRole,
  });

  /**
   * An `openTarget` that opens the fake target and wraps its `transaction`.
   *
   * @param {string} file
   * @param {(n: number, run: Function) => Promise<any>} onTransaction - Gets the call number and the original call.
   * @returns {Function}
   */
  const hookedTarget =
    (file, onTransaction) =>
    async (target, options = {}) => {
      const db = await openDb({ client: 'sqlite', path: file, beforeMigrations: options.beforeMigrations });
      const original = db.transaction;
      let calls = 0;
      db.transaction = (fn) => onTransaction(++calls, () => original(fn));
      return db;
    };

  it('refuses a second start', async () => {
    const gate = deferred();
    const reached = deferred();
    const { deps } = fakeDeps();
    const open = deps.openTarget;
    deps.openTarget = async (...args) => {
      reached.resolve();
      await gate.promise;
      return open(...args);
    };
    const first = startMigration(toPostgres(), deps);
    await assert.rejects(startMigration(toPostgres(), deps), (e) => e instanceof ConflictError && e.status === 409);
    await reached.promise;
    await assert.rejects(startMigration(toPostgres(), deps), (e) => e.status === 409);
    gate.resolve();
    assert.equal((await first).phase, 'waiting-restart');
    await assert.rejects(startMigration(toPostgres(), deps), (e) => e.status === 409);
  });

  it('refuses to start while a deployment runs or the backup lock is held', async () => {
    const { deps } = fakeDeps();
    await source.run(
      "INSERT INTO deployments (id, pm2_name, repo_url, deploy_path, created_at, deploying) VALUES ('busy', 'busy', 'x', '/x', 1, 1)",
    );
    await assert.rejects(startMigration(toPostgres(), deps), (e) => e.status === 409 && /deploy/i.test(e.message));
    await source.run("DELETE FROM deployments WHERE id = 'busy'");

    const gate = deferred();
    const backup = withBackupLock(() => gate.promise);
    await assert.rejects(startMigration(toPostgres(), deps), (e) => e.status === 409 && /backup/i.test(e.message));
    gate.resolve();
    await backup;
    assert.equal(getMigrationState(), null);
    assert.equal(isMaintenance(), false);
  });

  it('refuses the database in use and keys set outside .env', async () => {
    const { deps } = fakeDeps();
    await assert.rejects(
      startMigration({ target: 'sqlite', path: path.join(dir, 'x.db') }, deps),
      (e) => e.status === 400,
    );
    process.env.DB_CLIENT = 'sqlite';
    try {
      await assert.rejects(startMigration(toPostgres(), deps), (e) => e.status === 400 && /DB_CLIENT/.test(e.message));
    } finally {
      delete process.env.DB_CLIENT;
    }
    assert.equal(getMigrationState(), null);
  });

  it('cleans up after a failed copy', async () => {
    const env = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    const before = await countRows(source);
    const { deps, calls, targetFile } = fakeDeps();
    deps.openTarget = hookedTarget(targetFile, (n, run) =>
      n === 3 ? Promise.reject(new Error('disk full on the target')) : run(),
    );

    const state = await startMigration(toPostgres({}, { name: 'hawkeye' }), deps);

    assert.equal(state.phase, 'failed');
    assert.match(state.error, /disk full on the target/);
    assert.deepEqual(getMigrationState(), state);
    assert.equal(calls.unprovision.length, 1);
    assert.deepEqual(calls.unprovision[0].created, { database: true, role: true });
    assert.deepEqual(calls.unprovision[0].names, { database: 'hawkeye', roleName: 'hawkeye' });
    assert.equal(isMaintenance(), false);
    assert.equal(isBackupLocked(), false);
    assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), env);
    assert.equal(fs.existsSync(MIGRATION_FILE), false);
    assert.deepEqual(await countRows(source), before);
    assert.equal(await getSetting('backup.folder'), null, 'the pinned folder is taken back');
    // Writes work again.
    await setSetting('after.failure', '1');
  });

  it('waits for a write that began before maintenance, so the copy has its row', async () => {
    const gate = deferred();
    // A write that is still running when the migration turns maintenance on.
    const slow = {
      ...source,
      run: async (sql, params) => {
        if (String(sql).includes('late.row')) await gate.promise;
        return source.run(sql, params);
      },
    };
    const restoreSlow = swapDb(slow);
    const { deps, targetFile } = fakeDeps();
    try {
      const late = getDb().run("INSERT INTO alerting_settings (key, value, updated_at) VALUES ('late.row', '1', 1)");
      const started = startMigration(toPostgres(), deps);
      for (let i = 0; i < 200 && !isMaintenance(); i++) await sleep(10);
      assert.equal(isMaintenance(), true);
      await sleep(100);
      assert.equal(getMigrationState().phase, 'preparing', 'the copy waits for the running write');
      gate.resolve();
      await late;
      const state = await started;
      assert.equal(state.phase, 'waiting-restart');
      const target = await openDb({ client: 'sqlite', path: targetFile });
      try {
        assert.equal((await target.get("SELECT value FROM alerting_settings WHERE key = 'late.row'"))?.value, '1');
      } finally {
        await target.close();
      }
    } finally {
      gate.resolve();
      restoreSlow();
    }
  });

  it('cancels and cleans up the same way', async () => {
    const env = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    const before = await countRows(source);
    const { deps, calls, targetFile } = fakeDeps();
    let cancelled;
    deps.openTarget = hookedTarget(targetFile, (n, run) => {
      if (n === 1) cancelled = cancelMigration();
      return run();
    });

    const state = await startMigration(toPostgres(), deps);

    assert.equal(cancelled, true);
    assert.equal(state.phase, 'cancelled');
    assert.equal(cancelMigration(), false);
    assert.equal(calls.unprovision.length, 1);
    assert.deepEqual(calls.unprovision[0].created, { database: true, role: false });
    assert.equal(isMaintenance(), false);
    assert.equal(isBackupLocked(), false);
    assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), env);
    assert.equal(fs.existsSync(MIGRATION_FILE), false);
    assert.deepEqual(await countRows(source), before);
  });

  it('removes the SQLite file it created, or empties the one it filled, when the copy fails', async () => {
    // The source stands in for PostgreSQL, so the run goes to SQLite.
    const restorePg = swapDb({ ...source, dialect: 'postgres' });
    try {
      const env = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
      const file = path.join(dir, 'target', 'pm2-hawkeye.db');
      fs.mkdirSync(path.dirname(file));
      const failing = (n, run) => (n === 2 ? Promise.reject(new Error('copy broke')) : run());
      const { deps } = fakeDeps({ openTarget: hookedTarget(file, failing) });

      const created = await startMigration({ target: 'sqlite', path: file }, deps);
      assert.equal(created.phase, 'failed');
      assert.equal(created.direction, 'to-sqlite');
      assert.deepEqual(fs.readdirSync(path.dirname(file)), [], 'the file and its -wal and -shm are gone');

      fs.writeFileSync(file, '');
      const filled = await startMigration({ target: 'sqlite', path: file }, deps);
      assert.equal(filled.phase, 'failed');
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['pm2-hawkeye.db']);
      assert.equal(fs.statSync(file).size, 0, 'the empty file is empty again');

      fs.writeFileSync(file, 'not a database');
      await assert.rejects(startMigration({ target: 'sqlite', path: file }, deps), (e) => e.status === 400);
      assert.equal(fs.readFileSync(file, 'utf8'), 'not a database');
      assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), env);
      assert.equal(fs.existsSync(MIGRATION_FILE), false);
      assert.equal(isMaintenance(), false);
    } finally {
      restorePg();
    }
  });

  it('switches .env and exits under PM2', async () => {
    fs.writeFileSync(config.ENV_FILE_PATH, `PORT=3030\nSQLITE_DB_PATH=${path.join(dir, 'source.db')}\n`, 'utf8');
    const exited = deferred();
    const { deps, calls } = fakeDeps({ underPm2: () => true, exit: exited.resolve });

    const state = await startMigration(toPostgres({ password: AWKWARD_PASSWORD }), deps);

    assert.equal(state.phase, 'restarting');
    assert.equal(state.copiedRows, state.totalRows);
    assert.ok(state.tables.every((table) => table.status === 'done' && table.copied === table.total));
    const env = readHawkeyeEnv();
    assert.equal(env.DB_CLIENT, 'postgres');
    assert.equal(env.DB_PREVIOUS_CLIENT, 'sqlite');
    assert.equal(env.SQLITE_DB_PATH, path.join(dir, 'source.db'), 'the source keys stay');
    assert.equal(env.PORT, '3030');
    const dbConfig = readDbConfig(env);
    assert.equal(dbConfig.client, 'postgres');
    assert.equal(dbConfig.previousClient, 'sqlite');
    assert.deepEqual(dbConfig.pg, { ...FAKE_PG, password: AWKWARD_PASSWORD });

    const record = JSON.parse(fs.readFileSync(MIGRATION_FILE, 'utf8'));
    assert.equal(record.from, 'sqlite');
    assert.equal(record.to, 'postgres');
    assert.equal(record.startedAt, state.startedAt);
    assert.deepEqual(record.counts, await countRows(source));
    assert.equal(fs.statSync(MIGRATION_FILE).mode & 0o777, 0o600);
    assert.equal(fs.statSync(config.ENV_FILE_PATH).mode & 0o777, 0o600);

    assert.equal(await exited.promise, 0);
    assert.equal(isMaintenance(), true, 'writes stay off until the process ends');
    assert.equal(JSON.parse(calls.broadcasts.at(-1)).phase, 'restarting');
  });

  it('waits for a restart without PM2', async () => {
    const { deps, calls } = fakeDeps();
    const state = await startMigration(toPostgres(), deps);
    assert.equal(state.phase, 'waiting-restart');
    await sleep(700);
    assert.deepEqual(calls.exit, []);
    assert.equal(isMaintenance(), true);
    assert.equal(isBackupLocked(), true);
    assert.equal(cancelMigration(), false);
    await assert.rejects(startMigration(toPostgres(), deps), (e) => e.status === 409);
    assert.equal(readHawkeyeEnv().DB_CLIENT, 'postgres');
    assert.equal(getMigrationState().phase, 'waiting-restart');
  });

  it('pins the backup folder before leaving SQLite', async () => {
    const folderBefore = (await getBackupSettings()).folder;
    assert.equal(await getSetting('backup.folder'), null);
    const { deps, targetFile } = fakeDeps();

    const state = await startMigration(toPostgres(), deps);

    assert.equal(state.phase, 'waiting-restart');
    const target = await openDb({ client: 'sqlite', path: targetFile });
    try {
      const row = await target.get("SELECT value FROM alerting_settings WHERE key = 'backup.folder'");
      assert.equal(row?.value, folderBefore);
      assert.deepEqual(await countRows(target), await countRows(source));
    } finally {
      await target.close();
    }
  });

  it('refuses a migration whose target already holds tables', async () => {
    const { deps, calls, targetFile } = fakeDeps();
    const other = await openDb({ client: 'sqlite', path: targetFile });
    await other.exec('CREATE TABLE not_hawkeye (id INTEGER)');
    await other.close();

    const state = await startMigration(toPostgres(), deps);

    assert.equal(state.phase, 'failed');
    assert.match(state.error, /not empty|tables/i);
    const check = await openDb({ client: 'sqlite', path: targetFile, beforeMigrations: async () => {} });
    try {
      // The tables found there stay.
      assert.ok(await check.get("SELECT name FROM sqlite_master WHERE name = 'not_hawkeye'"));
    } finally {
      await check.close();
    }
    assert.equal(calls.unprovision.length, 1);
  });

  it('answers 503 to a settings save during a migration', async () => {
    const session = await login();
    const gate = deferred();
    const reached = deferred();
    const { deps } = fakeDeps();
    const open = deps.openTarget;
    deps.openTarget = async (...args) => {
      reached.resolve();
      await gate.promise;
      return open(...args);
    };
    const run = startMigration(toPostgres(), deps);
    await reached.promise;

    const saved = await post(session, '/api/settings/general', { settings: { PORT: '3031' } });
    assert.equal(saved.status, 503);
    assert.deepEqual(saved.body, { error: 'Database migration in progress' });
    const alerting = await post(session, '/api/alerting/settings', { settings: { 'alert.mode': 'every' } });
    assert.equal(alerting.status, 503);
    // Express matches routes without regard to case, so must the guard.
    const upper = await post(session, '/API/alerting/settings', { settings: { 'alert.mode': 'every' } });
    assert.equal(upper.status, 503);
    assert.deepEqual(upper.body, { error: 'Database migration in progress' });
    // The sign-in routes pass the middleware; their database write answers the same.
    const signIn = await post(session, '/api/auth/password-login', { enabled: true });
    assert.equal(signIn.status, 503);
    assert.deepEqual(signIn.body, { error: 'Database migration in progress' });
    const unauthenticated = await request(app).post('/api/settings/general').send({ settings: {} });
    assert.ok([401, 429].includes(unauthenticated.status), String(unauthenticated.status));

    const page = await request(app).get('/api/settings/database').set('Cookie', session.cookie);
    assert.equal(page.status, 200);
    assert.equal(page.body.migration.phase, 'preparing');
    assert.equal(page.body.client, 'sqlite');

    const cancelled = await post(session, '/api/database/cancel', {});
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.cancelled, true);
    gate.resolve();
    assert.equal((await run).phase, 'cancelled');
    assert.equal(isMaintenance(), false);
  });

  it('shows on the Database page what the first good start on the target removes', async () => {
    const session = await login();
    fs.writeFileSync(config.ENV_FILE_PATH, 'SQLITE_DB_PATH=/var/lib/hawkeye/pm2-hawkeye.db\nPORT=3030\n', 'utf8');

    const page = await request(app).get('/api/settings/database').set('Cookie', session.cookie);

    assert.equal(page.status, 200);
    assert.equal(page.body.client, 'sqlite');
    const file = (getActiveDbConfig() ?? readDbConfig()).sqlitePath;
    assert.deepEqual(page.body.sourceRemoval, {
      paths: [file, `${file}-wal`, `${file}-shm`],
      tables: [],
      envKeys: ['SQLITE_DB_PATH'],
    });
    assert.equal(page.body.defaultSqlitePath, resolveSqlitePath(undefined));
  });

  it('reports a failed removal only while Hawkeye runs on the other client', async () => {
    const session = await login();
    const page = async () =>
      (await request(app).get('/api/settings/database').set('Cookie', session.cookie)).body.lastMigration;

    // The old data was PostgreSQL, Hawkeye runs on SQLite: Try again makes sense.
    await setSetting(
      'database.lastMigration',
      JSON.stringify({ from: 'postgres', to: 'sqlite', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' }),
    );
    assert.equal((await page()).cleanupFailed, 'busy');

    // .env was put back by hand: Hawkeye runs on the client the old data belonged to.
    await setSetting(
      'database.lastMigration',
      JSON.stringify({ from: 'sqlite', to: 'postgres', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' }),
    );
    const last = await page();
    assert.equal(last.cleanupFailed, undefined);
    assert.equal(last.rows, 5);
  });

  it('skips background samples during a migration', async () => {
    const hostRows = async () => Number((await source.get('SELECT count(*) AS n FROM host_metrics_history')).n);
    const logRows = async () => Number((await source.get('SELECT count(*) AS n FROM log_entries')).n);
    const hostBefore = await hostRows();
    const logBefore = await logRows();
    const logs = captureLogs(logger);
    try {
      setMaintenance(true);
      await sampleOnce({
        loadProcessList: async () => [{ pm_id: 0, name: 'app', monit: { cpu: 1, memory: 2 }, pm2_env: {} }],
        collectHost: async () => ({ cpu: 1, ram: 2, disk: 3 }),
      });
      await storePacketLines('app', ['one', 'two'], 'stdout', Date.now());
      await runWatchCycle();
      assert.deepEqual(logs.lines, [], 'nothing is logged per skipped write');
      setMaintenance(false);
    } finally {
      logs.restore();
    }
    assert.equal(await hostRows(), hostBefore);
    assert.equal(await logRows(), logBefore);
    assert.equal(logs.lines.length, 1, logs.lines.join('\n'));
    assert.match(logs.lines[0], /1 metric sample/);
    assert.match(logs.lines[0], /2 log lines/);
  });

  it('keeps collecting the host reading during a migration without storing it', async () => {
    const hostRows = async () => Number((await source.get('SELECT count(*) AS n FROM host_metrics_history')).n);
    const before = await hostRows();
    let collected = 0;
    try {
      setMaintenance(true);
      await sampleOnce({
        loadProcessList: async () => [],
        collectHost: async () => {
          collected++;
          return { cpu: 1, ram: 2, disk: 3 };
        },
      });
    } finally {
      setMaintenance(false);
    }
    assert.equal(collected, 1);
    assert.equal(await hostRows(), before);
  });

  it('needs a fresh confirmation to start', async () => {
    const session = await login();
    const [name, value] = session.cookie.split(';')[0].split('=');
    getAuthenticatedSession({ cookies: { [name]: value } }).confirmedAt = 0;
    const res = await post(session, '/api/database/migrate', {
      target: 'postgres',
      ...FAKE_PG,
      createRole: null,
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.needsConfirmation, true);
    assert.equal(getMigrationState(), null);
  });

  it('answers 400 for a malformed migration request', async () => {
    const session = await login();
    assert.equal((await post(session, '/api/database/migrate', { target: 'mysql' })).status, 400);
    const badRole = await post(session, '/api/database/migrate', {
      target: 'postgres',
      ...FAKE_PG,
      createRole: { name: 'Bad Name' },
    });
    assert.equal(badRole.status, 400);
    assert.equal(getMigrationState(), null);
  });

  it('never puts the password into the state', async () => {
    const logs = captureLogs(logger);
    let failed;
    try {
      const { deps, calls } = fakeDeps();
      const state = await startMigration(toPostgres({}, { name: 'hawkeye' }), deps);
      assert.equal(state.phase, 'waiting-restart');
      const record = fs.readFileSync(MIGRATION_FILE, 'utf8');
      for (const text of [JSON.stringify(getMigrationState()), record, ...calls.broadcasts, ...logs.lines]) {
        assert.ok(!text.includes(ADMIN_PASSWORD), text);
        assert.ok(!text.includes(ROLE_PASSWORD), text);
      }
      assert.equal(readHawkeyeEnv().PG_PASSWORD, ROLE_PASSWORD, 'only .env holds the stored password');
      assert.equal(readHawkeyeEnv().PG_USER, 'hawkeye');

      // A failure whose error names the connection string and both passwords.
      await resetMigration();
      fs.writeFileSync(config.ENV_FILE_PATH, envBefore, 'utf8');
      const failing = fakeDeps({
        openTarget: async () => {
          throw new Error(
            `connect to postgres://admin:${ADMIN_PASSWORD}@db.invalid:5433/hawkeye failed (${ROLE_PASSWORD})`,
          );
        },
      });
      failed = await startMigration(toPostgres({}, { name: 'hawkeye' }), failing.deps);
      for (const text of [failed.error, ...failing.calls.broadcasts, ...logs.lines]) {
        assert.ok(!text.includes(ADMIN_PASSWORD), text);
        assert.ok(!text.includes(ROLE_PASSWORD), text);
      }
    } finally {
      logs.restore();
    }
    assert.equal(failed.phase, 'failed');
    assert.ok(failed.error);
  });

  it('refuses invalid names before any SQL', async () => {
    const dead = { ...FAKE_PG, host: '127.0.0.1', port: 1 };
    await assert.rejects(provisionPostgres(dead, { database: 'Hawkeye', roleName: null }), /database name/i);
    await assert.rejects(provisionPostgres(dead, { database: 'hawkeye', roleName: 'x"; DROP' }), /user name/i);
  });

  /**
   * Make Hawkeye count as running on the fake PostgreSQL target, the way the
   * server records it at startup; the shared database stays the test's own.
   *
   * @returns {Promise<void>}
   */
  async function runOnFakePostgres() {
    const dbConfig = { client: 'postgres', previousClient: null, sqlitePath: path.join(dir, 'none.db'), pg: FAKE_PG };
    await openDatabase({ readConfig: () => dbConfig, connect: async () => getDb() });
  }

  it('retries the removal of the old data', async () => {
    await runOnFakePostgres();
    const oldFile = path.join(dir, 'old.db');
    fs.writeFileSync(oldFile, 'old data');
    fs.writeFileSync(
      config.ENV_FILE_PATH,
      `DB_CLIENT=postgres\n${Object.entries(pgEnvValues(FAKE_PG))
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')}\nSQLITE_DB_PATH=${oldFile}\n`,
      'utf8',
    );
    await assert.rejects(retryCleanup(), (e) => e.status === 409);

    const last = { from: 'sqlite', to: 'postgres', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' };
    await setSetting('database.lastMigration', JSON.stringify(last));
    const removed = await retryCleanup();

    assert.deepEqual(removed, [oldFile]);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(readHawkeyeEnv().SQLITE_DB_PATH, undefined);
    assert.equal(readHawkeyeEnv().PG_HOST, FAKE_PG.host);
    const stored = JSON.parse(await getSetting('database.lastMigration'));
    assert.deepEqual(stored.removed, [oldFile]);
    assert.equal(stored.cleanupFailed, undefined);
    assert.equal(stored.rows, 5);
  });

  it('refuses a new migration while the old data of the last one is left', async () => {
    await setSetting(
      'database.lastMigration',
      JSON.stringify({ from: 'postgres', to: 'sqlite', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' }),
    );
    const { deps } = fakeDeps();
    await assert.rejects(
      startMigration(toPostgres(), deps),
      (e) => e.status === 409 && e.message === 'Remove the old data first: Settings, Database, Try again.',
    );
    assert.equal(getMigrationState(), null);
    assert.equal(isMaintenance(), false);
    assert.equal(isBackupLocked(), false);
    // The stored outcome is untouched, so Try again still finds it.
    assert.equal(JSON.parse(await getSetting('database.lastMigration')).cleanupFailed, 'busy');
    // .env was put back by hand: Hawkeye runs on the client of the old data, nothing is left to remove.
    await setSetting(
      'database.lastMigration',
      JSON.stringify({ from: 'sqlite', to: 'postgres', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' }),
    );
    assert.equal((await startMigration(toPostgres(), deps)).phase, 'waiting-restart');
  });

  it('never removes the database Hawkeye runs on', async () => {
    const dbConfig = { client: 'sqlite', previousClient: null, sqlitePath: path.join(dir, 'running.db'), pg: null };
    await openDatabase({ readConfig: () => dbConfig, connect: async () => getDb() });
    fs.writeFileSync(dbConfig.sqlitePath, 'in use');
    fs.writeFileSync(config.ENV_FILE_PATH, `SQLITE_DB_PATH=${dbConfig.sqlitePath}\n`, 'utf8');
    const last = { from: 'sqlite', to: 'postgres', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' };
    await setSetting('database.lastMigration', JSON.stringify(last));

    await assert.rejects(retryCleanup(), (e) => e.status === 409 && /runs on SQLite/.test(e.message));
    assert.ok(fs.existsSync(dbConfig.sqlitePath));
  });

  it('keeps the failure when the removal fails again', async () => {
    await runOnFakePostgres();
    // A folder at the path of the old file cannot be unlinked.
    const oldFile = path.join(dir, 'old.db');
    fs.mkdirSync(oldFile);
    fs.writeFileSync(config.ENV_FILE_PATH, `DB_CLIENT=postgres\n${pgEnvLines()}\nSQLITE_DB_PATH=${oldFile}\n`, 'utf8');
    const last = { from: 'sqlite', to: 'postgres', at: 1, rows: 5, removed: [], cleanupFailed: 'busy' };
    await setSetting('database.lastMigration', JSON.stringify(last));

    await assert.rejects(retryCleanup(), /could not be removed/i);

    const stored = JSON.parse(await getSetting('database.lastMigration'));
    assert.ok(stored.cleanupFailed && stored.cleanupFailed !== 'busy', stored.cleanupFailed);
    assert.equal(readHawkeyeEnv().SQLITE_DB_PATH, oldFile);
  });

  /**
   * The PG_* lines of the fake target for a hand-written .env.
   *
   * @returns {string}
   */
  function pgEnvLines() {
    return Object.entries(pgEnvValues(FAKE_PG))
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
  }

  describe('with PostgreSQL', function () {
    this.timeout(60_000);

    /** Names of databases and roles a test made, dropped afterwards. */
    let leftovers;

    beforeEach(function () {
      if (!TEST_PG_URL) return this.skip();
      leftovers = { databases: [], roles: [] };
    });

    afterEach(async () => {
      if (!leftovers) return;
      for (const name of leftovers.databases) await adminRun(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      for (const name of leftovers.roles) await adminRun(`DROP ROLE IF EXISTS ${name}`);
      leftovers = null;
    });

    /**
     * Run one statement as the superuser of the test server.
     *
     * @param {string} sql
     * @param {any[]} [params]
     * @returns {Promise<object[]>}
     */
    async function adminRun(sql, params) {
      const client = new pg.Client({ ...adminSettings(), ssl: false });
      await client.connect();
      try {
        return (await client.query(sql, params)).rows;
      } finally {
        await client.end();
      }
    }

    /**
     * A fresh name for a database or role on the test server.
     *
     * @param {string} kind
     * @returns {string}
     */
    const freshName = (kind) => `hawkeye_test_${kind}_${crypto.randomBytes(4).toString('hex')}`;

    it('creates a dedicated role that owns the database', async () => {
      const database = freshName('db');
      const role = freshName('role');
      leftovers.databases.push(database);
      leftovers.roles.push(role);
      const admin = { ...adminSettings(), database };

      const { settings, created } = await provisionPostgres(admin, { database, roleName: role });

      assert.deepEqual(created, { database: true, role: true });
      assert.equal(settings.user, role);
      assert.equal(settings.database, database);
      assert.match(settings.password, /^[A-Za-z0-9_-]{43}$/);
      const db = await createPostgresAdapter(settings, { max: 1 });
      try {
        const rights = await db.get(
          'SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user',
        );
        assert.deepEqual(rights, { rolsuper: false, rolcreaterole: false, rolcreatedb: false });
        const owner = await db.get(
          'SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()',
        );
        assert.equal(owner.owner, role);
      } finally {
        await db.close();
      }

      await dropProvisioned(admin, { database, roleName: role }, created);
      assert.deepEqual(await adminRun('SELECT 1 FROM pg_database WHERE datname = $1', [database]), []);
      assert.deepEqual(await adminRun('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]), []);
    });

    it('creates the role and database with a login that is no superuser', async () => {
      const adminRole = freshName('admin');
      const adminPassword = crypto.randomBytes(12).toString('hex');
      const database = freshName('db');
      const role = freshName('role');
      leftovers.databases.push(database);
      leftovers.roles.push(role, adminRole);
      await adminRun(`CREATE ROLE ${adminRole} LOGIN CREATEROLE CREATEDB PASSWORD '${adminPassword}'`);
      const admin = { ...adminSettings(), database, user: adminRole, password: adminPassword };

      const { settings, created } = await provisionPostgres(admin, { database, roleName: role });

      const target = await openDb({ client: 'postgres', pg: settings });
      await target.close();
      const [usage] = await adminRun("SELECT pg_has_role($1, $2, 'USAGE') AS usage", [adminRole, role]);
      assert.equal(usage.usage, false, 'the admin login does not keep the rights of the new role');

      await dropProvisioned(admin, { database, roleName: role }, created);
      assert.deepEqual(await adminRun('SELECT 1 FROM pg_database WHERE datname = $1', [database]), []);
      assert.deepEqual(await adminRun('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]), []);
    });

    it('drops the database and role it created when the copy fails', async () => {
      const database = freshName('db');
      const role = freshName('role');
      leftovers.databases.push(database);
      leftovers.roles.push(role);
      const pgSettings = { ...adminSettings(), database };
      let n = 0;
      const { deps } = fakeDeps({
        provision: provisionPostgres,
        unprovision: dropProvisioned,
        openTarget: async (target, options) => {
          const db = await openDb({ ...target, ...options });
          const original = db.transaction;
          db.transaction = (fn) => (++n === 2 ? Promise.reject(new Error('copy broke')) : original(fn));
          return db;
        },
      });

      const state = await startMigration({ target: 'postgres', pg: pgSettings, createRole: { name: role } }, deps);

      assert.equal(state.phase, 'failed');
      assert.deepEqual(await adminRun('SELECT 1 FROM pg_database WHERE datname = $1', [database]), []);
      assert.deepEqual(await adminRun('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]), []);
    });

    it('drops only its own tables from an existing database on cancel', async () => {
      const existing = await createTestDatabase();
      try {
        let cancelled;
        const { deps } = fakeDeps({
          provision: provisionPostgres,
          unprovision: dropProvisioned,
          openTarget: async (target, options) => {
            const db = await openDb({ ...target, ...options });
            const original = db.transaction;
            db.transaction = (fn) => {
              cancelled ??= cancelMigration();
              return original(fn);
            };
            return db;
          },
        });

        const state = await startMigration({ target: 'postgres', pg: existing.settings, createRole: null }, deps);

        assert.equal(cancelled, true);
        assert.equal(state.phase, 'cancelled');
        const check = await createPostgresAdapter(existing.settings, { max: 1 });
        try {
          assert.equal(await hasHawkeyeTables(check), false);
          assert.equal(await check.get("SELECT to_regclass('schema_migrations') AS t").then((row) => row.t), null);
        } finally {
          await check.close();
        }
      } finally {
        await existing.drop();
      }
    });

    it('drops its tables only in the schema it checked', async () => {
      const existing = await createTestDatabase();
      let db;
      try {
        // The first schema of the search path is empty, a later one holds a table of the same name.
        const admin = await createPostgresAdapter(existing.settings, { max: 1 });
        await admin.exec(
          'CREATE SCHEMA mine; CREATE TABLE public.deployments (id INTEGER); INSERT INTO public.deployments VALUES (1)',
        );
        await admin.exec(`ALTER DATABASE ${existing.settings.database} SET search_path = mine, public`);
        await admin.close();
        db = await createPostgresAdapter(existing.settings, { max: 1 });
        assert.equal((await db.get('SELECT current_schema() AS s')).s, 'mine');

        await dropCreatedTables(db);

        assert.equal((await db.get('SELECT count(*) AS n FROM public.deployments')).n, 1);
      } finally {
        await db?.close();
        await existing.drop();
      }
    });

    it('starts a migration through the route', async () => {
      const existing = await createTestDatabase();
      const pmId = process.env.pm_id;
      delete process.env.pm_id;
      try {
        const session = await login();
        const res = await post(session, '/api/database/migrate', {
          target: 'postgres',
          ...existing.settings,
          createRole: null,
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.migration.phase, 'waiting-restart');
        // The test login's password is the word postgres, so look for the field instead.
        assert.ok(!/"password"/i.test(JSON.stringify(res.body)));
        assert.equal(readHawkeyeEnv().DB_CLIENT, 'postgres');
        assert.equal(readHawkeyeEnv().PG_DATABASE, existing.settings.database);
        const again = await post(session, '/api/database/migrate', {
          target: 'postgres',
          ...existing.settings,
          createRole: null,
        });
        assert.equal(again.status, 409);
      } finally {
        if (pmId !== undefined) process.env.pm_id = pmId;
        await resetMigration();
        await existing.drop();
      }
    });

    it('migrates SQLite to PostgreSQL and back with equal rows', async () => {
      const sourceFile = path.join(dir, 'source', 'pm2-hawkeye.db');
      const backFile = path.join(dir, 'back', 'pm2-hawkeye.db');
      fs.mkdirSync(path.dirname(backFile));
      const pgTarget = await createTestDatabase();
      const fileDb = await openDb({ client: 'sqlite', path: sourceFile });
      await seedEveryTable(fileDb);
      // With the folder set nothing is pinned, so every row compares 1:1.
      await fileDb.run("INSERT INTO alerting_settings (key, value, updated_at) VALUES ('backup.folder', ?, 1)", [
        path.join(dir, 'backups'),
      ]);
      const restoreSource = swapDb(fileDb);
      // The exit is cancelled by resetMigration, which plays the end of the process.
      const deps = { underPm2: () => true, exit: () => {}, batchSize: 2 };
      try {
        fs.writeFileSync(config.ENV_FILE_PATH, `PORT=3030\nSQLITE_DB_PATH=${sourceFile}\n`, 'utf8');
        const sqliteRows = await snapshotTables(fileDb);

        // SQLite to PostgreSQL, finished by the next start.
        const toPg = await startMigration({ target: 'postgres', pg: pgTarget.settings, createRole: null }, deps);
        assert.equal(toPg.phase, 'restarting', toPg.error);
        await resetMigration(); // the process ends
        await closeDb();
        const onPg = await openDatabase({ retryMs: 1 });
        assert.equal(onPg?.dialect, 'postgres');
        assert.equal(getStartupStatus(), 'ready');
        assert.equal(fs.existsSync(sourceFile), false, 'the SQLite source is removed');
        assert.ok(fs.existsSync(path.dirname(sourceFile)), 'its folder stays');
        const first = JSON.parse(await getSetting('database.lastMigration'));
        assert.equal(first.from, 'sqlite');
        assert.equal(first.to, 'postgres');
        assert.deepEqual(first.removed, [sourceFile]);
        assert.equal(readHawkeyeEnv().SQLITE_DB_PATH, undefined);
        assert.deepEqual(await snapshotTables(onPg, { skipSettings: ['database.lastMigration'] }), sqliteRows);
        const pgRows = await snapshotTables(onPg);

        // And back to SQLite.
        const toSqlite = await startMigration({ target: 'sqlite', path: backFile }, deps);
        assert.equal(toSqlite.phase, 'restarting', toSqlite.error);
        assert.equal(readHawkeyeEnv().SQLITE_DB_PATH, backFile);
        await resetMigration();
        await closeDb();
        const onSqlite = await openDatabase({ retryMs: 1 });
        assert.equal(onSqlite?.dialect, 'sqlite');
        assert.equal(getStartupStatus(), 'ready');
        const second = JSON.parse(await getSetting('database.lastMigration'));
        assert.equal(second.from, 'postgres');
        assert.ok(second.removed.includes('log_entries'));
        assert.equal(readHawkeyeEnv().PG_HOST, undefined);
        assert.deepEqual(
          await snapshotTables(onSqlite, { skipSettings: ['database.lastMigration'] }),
          await snapshotTablesWithout(pgRows, 'database.lastMigration'),
        );
        const check = await createPostgresAdapter(pgTarget.settings, { max: 1 });
        try {
          assert.equal(await hasHawkeyeTables(check), false, 'the PostgreSQL source is removed');
        } finally {
          await check.close();
        }
      } finally {
        await resetMigration();
        await closeDb();
        restoreSource();
        await pgTarget.drop();
      }
    });

    /**
     * A snapshot without one `alerting_settings` key.
     *
     * @param {Record<string, object[]>} snapshot
     * @param {string} key
     * @returns {Record<string, object[]>}
     */
    function snapshotTablesWithout(snapshot, key) {
      return { ...snapshot, alerting_settings: snapshot.alerting_settings.filter((row) => row.key !== key) };
    }
  });
});

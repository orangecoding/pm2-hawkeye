/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Opening Hawkeye's database at startup, and finishing a migration that a
 * migration run left pending for this start.
 *
 * The HTTP server listens before this runs. Until the database is ready,
 * `statusGate` answers every request with a status page that only says
 * whether Hawkeye waits or cannot start; the reasons go to the log.
 *
 * The order (spec, Startup): read the configuration; connect, retrying every
 * `retryMs` while the server cannot be reached; create a missing PostgreSQL
 * database when the login may; run the migrations; finish or roll back a
 * pending migration, before any other startup write; refuse to start empty
 * on PostgreSQL next to an SQLite file with data.
 *
 * A pending migration (`DB_PREVIOUS_CLIENT` set) is finished when the new
 * database answers within `fallbackMs`, its migrations run and every row
 * count equals `.db-migration.json`: the old data is removed and the result
 * recorded in `database.lastMigration` on the new database; .env stops
 * naming the old database before any of it is removed. Otherwise .env goes
 * back to the old database, which opens as before, and the error is recorded
 * there; an old database without Hawkeye's tables is never gone back to (the
 * start fails, .env stays). Passwords never reach the log.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import config from '../config.js';
import { closeDb, initDb, isSharedAdapter } from '../storage/db.js';
import { MigrationError } from '../storage/migrate.js';
import { HAWKEYE_TABLES, countRows, hasHawkeyeTables } from '../storage/tables.js';
import { setSetting } from '../storage/alertingSettingsStorage.js';
import { DatabaseUnavailableError, createPostgresAdapter, isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import { PG_ENV_KEYS, readDbConfig } from './databaseConfig.js';
import { writeHawkeyeEnv } from './hawkeyeEnv.js';
import logger from './logger.js';

/** @typedef {import('./databaseConfig.js').DbConfig} DbConfig */
/** @typedef {import('../storage/sqliteAdapter.js').DbAdapter} DbAdapter */
/** @typedef {import('../storage/postgresAdapter.js').PgSettings} PgSettings */
/** @typedef {'waiting'|'failed'|'ready'} StartupStatus */

/**
 * The record a migration run leaves for the next start:
 * `{ from, to, startedAt, counts: Record<string, number> }`, next to .env.
 */
export const MIGRATION_FILE = path.join(path.dirname(config.ENV_FILE_PATH), '.db-migration.json');

/**
 * Settings key of the last migration's outcome, kept on the database Hawkeye
 * runs on: `{ from, to, at, rows, removed: string[], error?, cleanupFailed? }`.
 */
export const LAST_MIGRATION_KEY = 'database.lastMigration';

/** The .env keys that belong to each client. */
export const CLIENT_KEYS = Object.freeze({ sqlite: ['SQLITE_DB_PATH'], postgres: [...PG_ENV_KEYS] });

/** How each client is named in the log. */
const CLIENT_NAMES = Object.freeze({ sqlite: 'SQLite', postgres: 'PostgreSQL' });

/** SQLSTATE of a database that does not exist. */
const MISSING_DATABASE = '3D000';

/** SQLSTATE of CREATE DATABASE for a name that exists (created in the meantime). */
const DUPLICATE_DATABASE = '42P04';

/** @type {StartupStatus} */
let status = 'waiting';

/** @type {DbConfig | null} */
let activeConfig = null;

/** A startup failure whose message is the log line that explains it. */
class StartupFailure extends Error {}

/** Thrown inside the retry loops when the caller aborted the start. */
class StartupAborted extends Error {}

/**
 * Where startup stands: `waiting` while the database is not open yet,
 * `failed` when it will not open without a fix and a restart, `ready` once it
 * is open and the startup writes are done.
 *
 * @returns {StartupStatus}
 */
export function getStartupStatus() {
  return status;
}

/**
 * The configuration of the database Hawkeye opened, which during the
 * restart window of a migration differs from what .env says.
 *
 * @returns {DbConfig | null} Null until a database was opened.
 */
export function getActiveDbConfig() {
  return activeConfig;
}

/**
 * Wait `ms`, or less when `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function wait(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * The message of an error for the log, the connection failure itself for a
 * `DatabaseUnavailableError`. An AggregateError (`localhost` tried on IPv6
 * and IPv4) gets the messages of its errors.
 *
 * @param {unknown} err
 * @returns {string}
 */
function reasonOf(err) {
  const inner = err instanceof DatabaseUnavailableError && err.cause ? err.cause : err;
  if (inner?.message) return inner.message;
  if (Array.isArray(inner?.errors) && inner.errors.length) return inner.errors.map((e) => e.message).join('; ');
  return inner?.code ? String(inner.code) : String(inner);
}

/**
 * How the log names a database: the SQLite file, or the PostgreSQL database
 * with its host. Never a password.
 *
 * @param {DbConfig} dbConfig - Its `client` names the database meant.
 * @returns {string}
 */
function describeDatabase(dbConfig) {
  if (dbConfig.client === 'sqlite') return `the SQLite database at ${dbConfig.sqlitePath}`;
  const { database, host, port } = dbConfig.pg;
  return `the PostgreSQL database "${database}" on ${host}:${port}`;
}

/**
 * Check that PostgreSQL settings name a host, a database and a login.
 * Without them `pg` would fall back to the libpq variables of the
 * environment and connect somewhere nobody configured.
 *
 * @param {PgSettings | null} pg
 * @throws {Error} Naming the missing .env keys.
 */
function checkPgSettings(pg) {
  const missing = [
    ['PG_HOST', pg?.host],
    ['PG_DATABASE', pg?.database],
    ['PG_USER', pg?.user],
  ]
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length) throw new Error(`PostgreSQL needs ${missing.join(', ')} in .env`);
}

/**
 * The `initDb` options of a configuration.
 *
 * @param {DbConfig} dbConfig
 * @param {(db: DbAdapter) => Promise<void>} [beforeMigrations]
 * @returns {object}
 */
function connectOptions(dbConfig, beforeMigrations) {
  const options =
    dbConfig.client === 'postgres'
      ? { client: 'postgres', pg: dbConfig.pg }
      : { client: 'sqlite', path: dbConfig.sqlitePath };
  return beforeMigrations ? { ...options, beforeMigrations } : options;
}

/**
 * Close an adapter `connect` opened, and forget it when it is the shared one.
 *
 * @param {DbAdapter} adapter
 * @returns {Promise<void>}
 */
async function closeOpened(adapter) {
  if (isSharedAdapter(adapter)) await closeDb();
  else await adapter.close();
}

/**
 * Whether an SQLite file holds Hawkeye data: a row in any Hawkeye table.
 * A file that exists but cannot be read counts as holding data, so Hawkeye
 * never starts empty next to data it could not look at.
 *
 * @param {string} file
 * @returns {boolean}
 */
function sqliteHoldsData(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  let handle;
  try {
    handle = new Database(file, { readonly: true, fileMustExist: true });
    const tables = new Set(handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all());
    return HAWKEYE_TABLES.some(
      ({ name }) => tables.has(name) && handle.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get() !== undefined,
    );
  } catch {
    return true;
  } finally {
    handle?.close();
  }
}

/**
 * The check that runs on a PostgreSQL database before its migrations: refuse
 * to start empty while the SQLite file still holds the data.
 *
 * @param {DbConfig} dbConfig
 * @returns {(db: DbAdapter) => Promise<void>}
 */
function emptyStartGuard(dbConfig) {
  return async (db) => {
    if (await hasHawkeyeTables(db)) return;
    if (!sqliteHoldsData(dbConfig.sqlitePath)) return;
    throw new StartupFailure(
      `[DB] DB_CLIENT=postgres points at ${describeDatabase(dbConfig)}, which holds no Hawkeye tables, ` +
        `while the SQLite database at ${dbConfig.sqlitePath} holds data. Hawkeye does not start empty next to it. ` +
        'To take the data along, set DB_CLIENT=sqlite in .env, restart Hawkeye and use Settings, Database, ' +
        'Migrate to PostgreSQL. To start empty on PostgreSQL instead, move the SQLite file away and restart Hawkeye.',
    );
  };
}

/**
 * Create a missing PostgreSQL database through a connection to the database
 * `postgres`, when the login has CREATEDB or is a superuser.
 *
 * @param {PgSettings} pg
 * @returns {Promise<void>}
 * @throws {StartupFailure} When the login may not create it, or the database `postgres` cannot be used.
 * @throws {DatabaseUnavailableError} When the server cannot be reached.
 */
async function createDatabase(pg) {
  const where = `The PostgreSQL database "${pg.database}" does not exist on ${pg.host}:${pg.port}`;
  let admin;
  try {
    admin = await createPostgresAdapter({ ...pg, database: 'postgres' }, { max: 1 });
  } catch (err) {
    if (isDatabaseUnavailable(err)) throw err;
    throw new StartupFailure(
      `[DB] ${where}, and Hawkeye could not create it through the database "postgres": ${reasonOf(err)}. ` +
        'Create the database, then restart Hawkeye.',
    );
  }
  try {
    const row = await admin.get('SELECT rolcreatedb OR rolsuper AS allowed FROM pg_roles WHERE rolname = current_user');
    if (!row?.allowed) {
      throw new StartupFailure(
        `[DB] ${where}, and the login "${pg.user}" may not create it: it lacks the CREATEDB right. ` +
          `Create the database, or grant CREATEDB to "${pg.user}", then restart Hawkeye.`,
      );
    }
    try {
      await admin.exec(`CREATE DATABASE "${pg.database.replaceAll('"', '""')}"`);
      logger.info(`[DB] Created the PostgreSQL database "${pg.database}" on ${pg.host}:${pg.port}.`);
    } catch (err) {
      if (err.code !== DUPLICATE_DATABASE) throw err;
    }
  } finally {
    await admin.close();
  }
}

/**
 * Whether a failed open says the server is away, so a later try may work: an
 * unreachable server, or a migration that failed because the connection
 * dropped (it ran in a transaction, nothing of it stays).
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isAway(err) {
  return isDatabaseUnavailable(err) || (err instanceof MigrationError && isDatabaseUnavailable(err.cause));
}

/**
 * Open a database: connect and migrate, retrying every `retryMs` while the
 * server cannot be reached and logging the reason each time. A missing
 * PostgreSQL database is created when the login may, unless `ifMissing`
 * says otherwise.
 *
 * @param {DbConfig} dbConfig - Its `client` is the database to open.
 * @param {{ connect: typeof initDb, retryMs: number, sleep: typeof wait, signal?: AbortSignal,
 *   beforeMigrations?: (db: DbAdapter) => Promise<void>, ifMissing?: () => Error }} options -
 *   `beforeMigrations` checks the database as found; `ifMissing` gives the
 *   error a missing PostgreSQL database ends in instead of being created.
 * @returns {Promise<DbAdapter>}
 * @throws {StartupFailure} For anything a retry cannot fix.
 * @throws {StartupAborted} When `signal` aborts.
 */
async function openWithRetry(dbConfig, { connect, retryMs, sleep, signal, beforeMigrations, ifMissing }) {
  if (dbConfig.client === 'postgres') {
    try {
      checkPgSettings(dbConfig.pg);
    } catch (err) {
      throw new StartupFailure(`[DB] ${err.message}.`);
    }
  }
  const where = describeDatabase(dbConfig);
  const options = connectOptions(dbConfig, beforeMigrations);
  let created = false;
  for (;;) {
    if (signal?.aborted) throw new StartupAborted();
    try {
      return await connect(options);
    } catch (err) {
      let failure = err;
      if (dbConfig.client === 'postgres' && err?.code === MISSING_DATABASE) {
        if (ifMissing) throw ifMissing();
        if (!created) {
          try {
            await createDatabase(dbConfig.pg);
            created = true;
            continue;
          } catch (createErr) {
            failure = createErr;
          }
        }
      }
      if (failure instanceof StartupFailure) throw failure;
      if (!isAway(failure)) {
        throw new StartupFailure(
          failure instanceof MigrationError
            ? `[DB] ${failure.message}. Fix the cause and restart Hawkeye.`
            : `[DB] Could not open ${where}: ${reasonOf(failure)}`,
        );
      }
      logger.warn(`[DB] Cannot reach ${where} (${reasonOf(failure)}), next try in ${retryMs / 1000} s.`);
      await sleep(retryMs, signal);
    }
  }
}

/**
 * Read the record of a pending migration and check that it describes this
 * one.
 *
 * @param {'sqlite'|'postgres'} from
 * @param {'sqlite'|'postgres'} to
 * @returns {{ from: string, to: string, startedAt: number, counts: Record<string, number> }}
 * @throws {Error} When it is missing, unreadable or about another migration.
 */
function readMigrationRecord(from, to) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(MIGRATION_FILE, 'utf8'));
  } catch (err) {
    throw new Error(
      err.code === 'ENOENT' ? `${MIGRATION_FILE} is missing` : `${MIGRATION_FILE} cannot be read: ${err.message}`,
      { cause: err },
    );
  }
  if (record?.from !== from || record?.to !== to || !record.counts || typeof record.counts !== 'object') {
    throw new Error(`${MIGRATION_FILE} does not describe a migration from ${from} to ${to}`);
  }
  return record;
}

/**
 * Delete the migration record; a failure only costs a warning, since a
 * record without `DB_PREVIOUS_CLIENT` is ignored and removed at the next start.
 */
function removeMigrationRecord() {
  try {
    fs.rmSync(MIGRATION_FILE, { force: true });
  } catch (err) {
    logger.warn(`[DB] Could not remove ${MIGRATION_FILE}: ${err.message}`);
  }
}

/**
 * Store the outcome of a migration on the database Hawkeye now runs on.
 * A failure only costs a warning: the start goes on.
 *
 * @param {{ from: string, to: string, at: number, rows: number, removed: string[], error?: string, cleanupFailed?: string }} outcome
 * @returns {Promise<void>}
 */
async function recordLastMigration(outcome) {
  try {
    await setSetting(LAST_MIGRATION_KEY, JSON.stringify(outcome));
  } catch (err) {
    logger.warn(`[DB] Could not record the outcome of the migration: ${reasonOf(err)}`);
  }
}

/**
 * The .env keys of a client mapped to null, ready for `writeHawkeyeEnv`.
 *
 * @param {'sqlite'|'postgres'} client
 * @returns {Record<string, null>}
 */
function keysRemoved(client) {
  return Object.fromEntries(CLIENT_KEYS[client].map((key) => [key, null]));
}

/**
 * The sum of a record's row counts.
 *
 * @param {Record<string, number> | undefined} counts
 * @returns {number}
 */
function totalRows(counts) {
  return Object.values(counts ?? {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

/**
 * The files of an SQLite database that the removal of the source takes: the
 * `.db` file with its `-wal` and `-shm`, never the folder.
 *
 * @param {string} sqlitePath
 * @returns {string[]}
 */
function sqliteSourceFiles(sqlitePath) {
  return [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`];
}

/**
 * Hawkeye's tables and `schema_migrations` that a PostgreSQL database holds,
 * in the order the removal of the source drops them. Other tables of the
 * database are never named.
 *
 * @param {DbAdapter} db - A connection to the PostgreSQL database.
 * @returns {Promise<string[]>}
 */
async function pgSourceTables(db) {
  const rows = await db.all(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
  );
  const present = new Set(rows.map((row) => row.name));
  return [...HAWKEYE_TABLES.map((table) => table.name), 'schema_migrations'].filter((name) => present.has(name));
}

/**
 * What the first good start on the other database will remove of the
 * database Hawkeye runs on now, for the Overview of the migration assistant:
 * the same files and tables `removeSource` takes, and the keys of this
 * client that .env holds (`CLIENT_KEYS`), which leave .env with them.
 *
 * @param {DbAdapter} db - The database in use; its dialect names the client.
 * @param {{ sqlitePath: string, env: Record<string, string | undefined> }} options -
 *   `sqlitePath` is the SQLite file in use, `env` the keys of .env.
 * @returns {Promise<{ paths: string[], tables: string[], envKeys: string[] }>}
 */
export async function describeSourceRemoval(db, { sqlitePath, env }) {
  const client = db.dialect === 'postgres' ? 'postgres' : 'sqlite';
  return {
    paths: client === 'sqlite' ? sqliteSourceFiles(sqlitePath) : [],
    tables: client === 'postgres' ? await pgSourceTables(db) : [],
    envKeys: CLIENT_KEYS[client].filter((key) => env[key] !== undefined),
  };
}

/**
 * Remove the old database of a migration once Hawkeye started on the new
 * one. SQLite: the `.db`, `-wal` and `-shm` files, never their folder (the
 * backups may live in it). PostgreSQL: Hawkeye's tables and
 * `schema_migrations` in the old database, by name; never the schema or the
 * database itself. `describeSourceRemoval` names the same beforehand.
 *
 * @param {DbConfig} dbConfig - `previousClient` names the old database, the
 *   other fields locate it (SQLITE_DB_PATH or the PG_* keys).
 * @returns {Promise<string[]>} The files or tables removed, for `database.lastMigration.removed`.
 * @throws {Error} When something could not be removed; what was removed until then stays removed.
 */
export async function removeSource(dbConfig) {
  const source = dbConfig.previousClient;
  if (!source || source === dbConfig.client) throw new Error('There is no old database to remove.');

  if (source === 'sqlite') {
    const removed = [];
    for (const file of sqliteSourceFiles(dbConfig.sqlitePath)) {
      try {
        fs.unlinkSync(file);
        removed.push(file);
      } catch (err) {
        if (err.code !== 'ENOENT') throw new Error(`Could not remove ${file}: ${err.message}`, { cause: err });
      }
    }
    return removed;
  }

  checkPgSettings(dbConfig.pg);
  const db = await createPostgresAdapter(dbConfig.pg, { max: 1 });
  try {
    const names = await pgSourceTables(db);
    // One statement: the tables go together, foreign keys between them included.
    if (names.length) await db.exec(`DROP TABLE ${names.join(', ')}`);
    return names;
  } finally {
    await db.close();
  }
}

/**
 * The refusal to go back to an old database that holds no Hawkeye tables any
 * more: it was removed after an earlier start finished the migration, and
 * going back would start empty while the data sits in the new database.
 *
 * @param {DbConfig} sourceConfig - The old database.
 * @returns {StartupFailure}
 */
function sourceGone(sourceConfig) {
  return new StartupFailure(
    `[DB] ${describeDatabase(sourceConfig)} holds no Hawkeye data any more, so Hawkeye does not go back to it: ` +
      'it would start empty while the data is in the new database. .env still names the new database: ' +
      'bring it back and restart Hawkeye.',
  );
}

/**
 * Go back to the old database of a migration that did not finish. The old
 * database is opened first and must still hold Hawkeye's tables (it may have
 * been removed already when a start finished the migration and .env could
 * not be updated); only then .env names it again without the new database's
 * keys, the record goes, and the error is recorded on it. While the old
 * database cannot be reached this waits like any start; when it is gone the
 * start fails with .env and the record untouched.
 *
 * @param {DbConfig} dbConfig - The pending configuration.
 * @param {{ counts?: Record<string, number> } | null} record
 * @param {string} reason
 * @param {{ connect: typeof initDb, retryMs: number, sleep: typeof wait, signal?: AbortSignal }} options
 * @returns {Promise<{ db: DbAdapter, config: DbConfig }>}
 * @throws {StartupFailure} When the old database is gone or .env cannot be written.
 */
async function fallBack(dbConfig, record, reason, options) {
  const from = dbConfig.previousClient;
  const to = dbConfig.client;
  logger.error(
    `[DB] The migration from ${CLIENT_NAMES[from]} to ${CLIENT_NAMES[to]} did not finish: ${reason}. ` +
      `Hawkeye goes back to ${CLIENT_NAMES[from]}; the new database keeps the copy of the migration run.`,
  );
  const sourceConfig = { ...dbConfig, client: from, previousClient: null };
  // Opening a missing SQLite file would create an empty one.
  if (from === 'sqlite' && !fs.existsSync(sourceConfig.sqlitePath)) throw sourceGone(sourceConfig);
  const db = await openWithRetry(sourceConfig, {
    ...options,
    beforeMigrations: async (source) => {
      if (!(await hasHawkeyeTables(source))) throw sourceGone(sourceConfig);
    },
    ifMissing: () => sourceGone(sourceConfig),
  });
  try {
    writeHawkeyeEnv({ DB_CLIENT: from, DB_PREVIOUS_CLIENT: null, ...keysRemoved(to) });
  } catch (err) {
    // Running on the old database while .env still names the new one would
    // let the next start take the stale copy.
    await closeOpened(db);
    throw new StartupFailure(
      `[DB] Could not write .env to go back to ${CLIENT_NAMES[from]}: ${err.message}. ` +
        `Set DB_CLIENT=${from} and remove DB_PREVIOUS_CLIENT by hand, then restart Hawkeye.`,
    );
  }
  removeMigrationRecord();
  await recordLastMigration({
    from,
    to,
    at: Date.now(),
    rows: totalRows(record?.counts),
    removed: [],
    error: reason,
  });
  return { db, config: sourceConfig };
}

/**
 * Finish the migration a migration run left for this start, or go back to
 * the old database (see the file comment).
 *
 * @param {DbConfig} dbConfig - `client` is the new database, `previousClient` the old one.
 * @param {{ connect: typeof initDb, retryMs: number, fallbackMs: number, sleep: typeof wait, signal?: AbortSignal }} options
 * @returns {Promise<{ db: DbAdapter, config: DbConfig }>}
 */
async function finishPendingMigration(dbConfig, { fallbackMs, ...options }) {
  const from = dbConfig.previousClient;
  const to = dbConfig.client;
  const { connect, retryMs, sleep, signal } = options;
  const label = `the migration from ${CLIENT_NAMES[from]} to ${CLIENT_NAMES[to]}`;
  logger.info(`[DB] Finishing ${label}.`);

  let record;
  try {
    record = readMigrationRecord(from, to);
  } catch (err) {
    return fallBack(dbConfig, null, err.message, options);
  }

  const targetConfig = { ...dbConfig, previousClient: null };
  const startedAt = Date.now();
  let target;
  for (;;) {
    if (signal?.aborted) throw new StartupAborted();
    try {
      if (to === 'postgres') checkPgSettings(targetConfig.pg);
      target = await connect(connectOptions(targetConfig));
      break;
    } catch (err) {
      const away = isAway(err);
      if (away && Date.now() - startedAt + retryMs <= fallbackMs) {
        logger.warn(`[DB] The new database is not reachable yet (${reasonOf(err)}), next try in ${retryMs / 1000} s.`);
        await sleep(retryMs, signal);
        continue;
      }
      const reason = away
        ? `the new database was not reachable within ${fallbackMs / 1000} s (${reasonOf(err)})`
        : reasonOf(err);
      return fallBack(dbConfig, record, reason, options);
    }
  }

  let differences;
  try {
    const counts = await countRows(target);
    differences = HAWKEYE_TABLES.filter(({ name }) => counts[name] !== record.counts[name]).map(
      ({ name }) => `${name} has ${counts[name]} rows, ${record.counts[name] ?? 'none'} expected`,
    );
  } catch (err) {
    differences = [`the rows could not be counted (${reasonOf(err)})`];
  }
  if (differences.length) {
    await closeOpened(target);
    return fallBack(dbConfig, record, `the row counts differ: ${differences.join('; ')}`, options);
  }

  // .env stops pointing back at the old database before any of it is
  // removed: a stop or a failed write later can then never lead a start back
  // to removed data. With DB_PREVIOUS_CLIENT still set the next start would
  // also compare the counts again after this one wrote rows. The old keys
  // stay until the old data is gone, for another try.
  try {
    writeHawkeyeEnv({ DB_PREVIOUS_CLIENT: null });
  } catch (err) {
    await closeOpened(target);
    throw new StartupFailure(
      `[DB] Could not write .env to finish ${label}: ${err.message}. ` +
        'Nothing was removed. Fix the file permissions and restart Hawkeye; the migration finishes then.',
    );
  }
  removeMigrationRecord();

  const outcome = { from, to, at: Date.now(), rows: totalRows(record.counts) };
  // Until the removal is through, the outcome says it is not, so a stop in
  // between leaves the old data marked for another try.
  await recordLastMigration({
    ...outcome,
    removed: [],
    cleanupFailed: 'Hawkeye stopped before the old data was removed.',
  });

  let removed = [];
  let cleanupFailed;
  try {
    removed = await removeSource(dbConfig);
  } catch (err) {
    cleanupFailed = reasonOf(err);
    logger.warn(
      `[DB] The old ${CLIENT_NAMES[from]} data could not be removed: ${cleanupFailed}. ` +
        `Hawkeye runs on ${CLIENT_NAMES[to]}; Settings, Database can try again.`,
    );
  }
  if (!cleanupFailed) {
    try {
      writeHawkeyeEnv(keysRemoved(from));
    } catch (err) {
      // Keys of a database Hawkeye no longer uses are only clutter.
      logger.warn(`[DB] Could not remove the keys of the old database from .env: ${err.message}`);
    }
  }

  await recordLastMigration({ ...outcome, removed, ...(cleanupFailed ? { cleanupFailed } : {}) });
  logger.info(
    `[DB] Finished ${label} with ${outcome.rows} rows${removed.length ? `, removed ${removed.join(', ')}` : ''}.`,
  );
  return { db: target, config: targetConfig };
}

/**
 * Open Hawkeye's database at startup, see the file comment. The startup
 * status is `waiting` while it runs, `failed` when it gives up, and `ready`
 * once the database is open and `prepare` is done.
 *
 * @param {{
 *   readConfig?: () => DbConfig,
 *   connect?: typeof initDb,
 *   retryMs?: number,
 *   fallbackMs?: number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   signal?: AbortSignal,
 *   prepare?: (db: DbAdapter) => Promise<void>,
 * }} [options] - `connect` opens and migrates (initDb by default); `retryMs`
 *   is the pause between tries while the server cannot be reached;
 *   `fallbackMs` how long the new database of a pending migration gets;
 *   `signal` stops the retries; `prepare` holds the startup writes, which run
 *   before the status turns `ready`.
 * @returns {Promise<DbAdapter | null>} Null when startup failed for good (see the log) or was aborted.
 */
export async function openDatabase({
  readConfig = readDbConfig,
  connect = initDb,
  retryMs = 10_000,
  fallbackMs = 60_000,
  sleep = wait,
  signal,
  prepare,
} = {}) {
  status = 'waiting';
  const options = { connect, retryMs, sleep, signal };
  try {
    let dbConfig;
    try {
      dbConfig = readConfig();
    } catch (err) {
      throw new StartupFailure(`[DB] The database settings in .env are not valid: ${err.message}`);
    }

    let opened;
    if (dbConfig.previousClient && dbConfig.previousClient !== dbConfig.client) {
      opened = await finishPendingMigration(dbConfig, { ...options, fallbackMs });
    } else {
      if (fs.existsSync(MIGRATION_FILE)) {
        logger.info(`[DB] Removing ${MIGRATION_FILE}, no migration is pending.`);
        removeMigrationRecord();
      }
      const db = await openWithRetry(dbConfig, {
        ...options,
        beforeMigrations: dbConfig.client === 'postgres' ? emptyStartGuard(dbConfig) : undefined,
      });
      opened = { db, config: dbConfig };
    }

    activeConfig = opened.config;
    if (prepare) await prepare(opened.db);
    status = 'ready';
    return opened.db;
  } catch (err) {
    if (err instanceof StartupAborted) return null;
    status = 'failed';
    logger.error(err instanceof StartupFailure ? err.message : `[DB] Hawkeye cannot start: ${reasonOf(err)}`);
    return null;
  }
}

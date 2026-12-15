/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Database singleton.
 *
 * Call `initDb(options)` once at startup to open the database and run
 * migrations. Modules obtain the async adapter via `getDb()`. The raw
 * better-sqlite3 handle never leaves this file.
 *
 * Retention purges only run DELETE, and SQLite keeps the space of deleted
 * rows inside the file. The database therefore runs with incremental
 * auto-vacuum and a size limit on the WAL file, and `compactDb()` hands the
 * freed space back to the file system after every purge.
 *
 * While a database migration copies the data (`setMaintenance(true)`), the
 * shared adapter refuses every write with `MaintenanceError` and reads go on.
 * Background writers skip what they cannot store and count it with
 * `noteSkippedWrite`; one log line names the counts when maintenance ends.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from './migrate.js';
import { createSqliteAdapter } from './sqliteAdapter.js';
import { createPostgresAdapter } from './postgresAdapter.js';
import logger from '../service/logger.js';

/** `PRAGMA auto_vacuum` value of incremental mode. */
const AUTO_VACUUM_INCREMENTAL = 2;

/**
 * Size the WAL file is cut back to once a checkpoint has copied it into the
 * database. Without a limit it keeps the size of the largest write it ever
 * held.
 */
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

/** @type {import('better-sqlite3').Database | null} */
let _sqlite = null;

/** @type {import('./sqliteAdapter.js').DbAdapter | null} */
let _adapter = null;

/** Whether a database migration keeps writes off the shared database. */
let _maintenance = false;

/** The counting (and, while maintenance is on, write-refusing) view of the shared adapter. */
let _guarded = null;

/** Write calls (`run`, `exec`, `transaction`) of the shared adapter that have not finished yet. */
let _inFlight = 0;

/** Callbacks of `drainWrites` waiting for `_inFlight` to reach zero. @type {Array<() => void>} */
let _drainWaiters = [];

/** What background writers skipped during maintenance, by kind. @type {Map<string, number>} */
const _skipped = new Map();

/**
 * Raised by a write to the shared database while a database migration runs.
 * Routes answer it with 503 `Database migration in progress`.
 */
export class MaintenanceError extends Error {
  /** The message is the one routes answer with. */
  constructor() {
    super('Database migration in progress');
    this.name = 'MaintenanceError';
    /** Stable code for callers that do not import the class. */
    this.code = 'DB_MAINTENANCE';
    /** HTTP status of a request that failed on it. */
    this.status = 503;
  }
}

/**
 * Whether an error is the refusal of a write during a database migration.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMaintenanceError(err) {
  return err instanceof MaintenanceError;
}

/**
 * Initialise the database and run pending migrations.
 *
 * SQLite: creates the parent directory if needed, opens the database in WAL
 * mode with foreign keys, an 8 MB page cache and incremental auto-vacuum, runs
 * pending migrations, and converts a database created without auto-vacuum.
 * PostgreSQL: opens a connection pool and runs pending migrations.
 *
 * `beforeMigrations` sees the database as it was found, before any migration
 * touched it; when it throws, the database is closed again and initDb
 * rejects with that error.
 *
 * @param {({ client: 'sqlite', path: string } | { client: 'postgres', pg: import('./postgresAdapter.js').PgSettings })
 *   & { beforeMigrations?: (db: import('./sqliteAdapter.js').DbAdapter) => Promise<void> }} options -
 *   For SQLite, `path` is the absolute or relative path to the file, or
 *   `':memory:'` for an in-memory database (useful in tests).
 * @returns {Promise<import('./sqliteAdapter.js').DbAdapter>}
 * @throws {import('./migrate.js').MigrationError} If a migration fails.
 * @throws {import('./postgresAdapter.js').DatabaseUnavailableError} If the PostgreSQL server cannot be reached.
 */
export async function initDb(options) {
  const opened = await open(options);
  _sqlite = opened.sqlite;
  _adapter = opened.adapter;
  return _adapter;
}

/**
 * Open and migrate a database like `initDb`, without making it the shared
 * one: the target of a database migration lives next to the database Hawkeye
 * runs on. The caller closes it.
 *
 * @param {Parameters<typeof initDb>[0]} options - As for `initDb`.
 * @returns {Promise<import('./sqliteAdapter.js').DbAdapter>}
 * @throws {import('./migrate.js').MigrationError} If a migration fails.
 * @throws {import('./postgresAdapter.js').DatabaseUnavailableError} If the PostgreSQL server cannot be reached.
 */
export async function openDb(options) {
  return (await open(options)).adapter;
}

/**
 * Open a database and run its migrations (see `initDb`).
 *
 * @param {Parameters<typeof initDb>[0]} options
 * @returns {Promise<{ adapter: import('./sqliteAdapter.js').DbAdapter, sqlite: import('better-sqlite3').Database | null }>}
 */
async function open(options) {
  if (options.client === 'postgres') {
    const adapter = await createPostgresAdapter(options.pg);
    try {
      if (options.beforeMigrations) await options.beforeMigrations(adapter);
      await runMigrations(adapter);
    } catch (err) {
      await adapter.close();
      throw err;
    }
    logger.info(`[DB] Connected to PostgreSQL database ${options.pg.database} on ${options.pg.host}`);
    return { adapter, sqlite: null };
  }

  const dbPath = options.path;
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new Database(dbPath);
  // Takes effect right away only on a database without tables, so it comes
  // first. An existing database needs the VACUUM in enableIncrementalVacuum.
  db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
  db.pragma('foreign_keys = ON');
  db.pragma('cache_size = -8192'); // 8 MB

  logger.info(`[DB] Opened database at ${dbPath}`);

  const adapter = createSqliteAdapter(db);
  try {
    if (options.beforeMigrations) await options.beforeMigrations(adapter);
    await runMigrations(adapter, { sqliteHandle: db });
  } catch (err) {
    db.close();
    throw err;
  }
  enableIncrementalVacuum(db);

  return { adapter, sqlite: db };
}

/**
 * Switch a database created without auto-vacuum to incremental mode.
 *
 * SQLite only changes the mode of a database that already has tables during
 * a VACUUM, which rewrites the whole file. That happens once per database and
 * can take minutes on a large one. It needs free disk space of about the
 * database size; if it fails, Hawkeye runs on and tries again at the next
 * start.
 *
 * @param {import('better-sqlite3').Database} db
 */
function enableIncrementalVacuum(db) {
  if (db.pragma('auto_vacuum', { simple: true }) === AUTO_VACUUM_INCREMENTAL) return;

  logger.info('[DB] Rebuilding the database once to release unused space. This can take a few minutes.');
  try {
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
    logger.info('[DB] Database rebuilt');
  } catch (err) {
    logger.warn(`[DB] Rebuilding the database failed, retrying at the next start: ${err.message}`);
  }
}

/**
 * Return the space of deleted rows to the file system and empty the WAL file.
 *
 * Meant to run right after the retention purges. Without it the database
 * file keeps the size of the largest amount of data it ever held. Only SQLite
 * needs it, on PostgreSQL this does nothing.
 *
 * @returns {Promise<void>}
 */
export async function compactDb() {
  if (_maintenance || getDb().dialect !== 'sqlite') return;
  const db = _sqlite;
  if (!db) return;
  db.exec('PRAGMA incremental_vacuum');
  db.pragma('wal_checkpoint(TRUNCATE)');
}

/**
 * Return the shared database adapter. While maintenance is on, a view of it
 * whose `run`, `exec` and `transaction` reject with `MaintenanceError`.
 *
 * @returns {import('./sqliteAdapter.js').DbAdapter}
 * @throws {Error} If `initDb()` has not been called yet.
 */
export function getDb() {
  if (!_adapter) {
    throw new Error('Database not initialised. Call initDb() first.');
  }
  if (_guarded?.raw !== _adapter || _guarded.refusing !== _maintenance) {
    _guarded = { raw: _adapter, refusing: _maintenance, adapter: trackWrites(_adapter, _maintenance) };
  }
  return _guarded.adapter;
}

/**
 * Whether an adapter is the shared one, or the view `getDb()` hands out of it.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} adapter
 * @returns {boolean}
 */
export function isSharedAdapter(adapter) {
  return Boolean(_adapter) && (adapter === _adapter || adapter === _guarded?.adapter);
}

/**
 * A view of an adapter that counts its write calls while they run, so
 * `drainWrites` can wait for them, and, with `refuse` set, rejects every new
 * write with `MaintenanceError`. Reads pass through untouched.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} adapter
 * @param {boolean} refuse - Reject writes instead of running them.
 * @returns {import('./sqliteAdapter.js').DbAdapter}
 */
function trackWrites(adapter, refuse) {
  /**
   * Wrap one write method of the adapter.
   *
   * @param {(...args: any[]) => Promise<any>} fn
   * @returns {(...args: any[]) => Promise<any>}
   */
  const wrap = (fn) => {
    if (refuse) {
      return async () => {
        throw new MaintenanceError();
      };
    }
    return (...args) => {
      _inFlight++;
      let result;
      try {
        result = Promise.resolve(fn.apply(adapter, args));
      } catch (err) {
        result = Promise.reject(err);
      }
      const done = () => {
        _inFlight--;
        if (_inFlight === 0) {
          const waiters = _drainWaiters;
          _drainWaiters = [];
          waiters.forEach((resolve) => resolve());
        }
      };
      result.then(done, done);
      return result;
    };
  };
  return { ...adapter, run: wrap(adapter.run), exec: wrap(adapter.exec), transaction: wrap(adapter.transaction) };
}

/**
 * Resolve once every write call that was already running on the shared
 * database has finished. Call it after `setMaintenance(true)`: new writes are
 * refused by then, so the count only goes down.
 *
 * @returns {Promise<void>}
 */
export function drainWrites() {
  if (_inFlight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    _drainWaiters.push(resolve);
  });
}

/**
 * Turn maintenance on or off. While it is on, the shared adapter refuses
 * writes (see `getDb`); turning it off logs what background writers skipped
 * meanwhile, in one line.
 *
 * @param {boolean} on
 * @returns {void}
 */
export function setMaintenance(on) {
  _maintenance = Boolean(on);
  _guarded = null;
  if (!_maintenance) reportSkippedWrites();
}

/**
 * Whether maintenance is on, i.e. a database migration keeps writes off.
 *
 * @returns {boolean}
 */
export function isMaintenance() {
  return _maintenance;
}

/**
 * Count something a background writer did not store because maintenance was
 * on. Nothing is logged per item; `reportSkippedWrites` sums them up.
 *
 * @param {string} kind - Singular noun, such as `log line`.
 * @param {number} [count] - Default 1.
 * @returns {void}
 */
export function noteSkippedWrite(kind, count = 1) {
  _skipped.set(kind, (_skipped.get(kind) ?? 0) + count);
}

/**
 * Log, in one line, what background writers skipped since the last report,
 * and start counting afresh. Logs nothing when nothing was skipped.
 *
 * @returns {void}
 */
export function reportSkippedWrites() {
  if (!_skipped.size) return;
  const parts = [..._skipped].map(([kind, count]) => `${count} ${kind}${count === 1 ? '' : 's'}`);
  _skipped.clear();
  logger.info(`[DB] Skipped while the database migration ran: ${parts.join(', ')}.`);
}

/**
 * Make another adapter the shared one and get back a function that puts the
 * previous one back. Nothing is opened or closed: the caller closes what it
 * opened. Tests use it to run code against a database of their own, or
 * against a stand-in whose server is away, next to the suite's database.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter | null} adapter - Null leaves no shared database, so `initDb` can open one.
 * @returns {() => void} Restores the shared database from before the swap.
 */
export function swapDb(adapter) {
  const previous = { adapter: _adapter, sqlite: _sqlite };
  _adapter = adapter;
  _sqlite = null;
  return () => {
    _adapter = previous.adapter;
    _sqlite = previous.sqlite;
  };
}

/**
 * Close the database and forget the handles.
 *
 * @returns {Promise<void>}
 */
export async function closeDb() {
  if (_adapter) await _adapter.close();
  _adapter = null;
  _sqlite = null;
}

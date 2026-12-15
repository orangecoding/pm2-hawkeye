/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The database migration run: copy Hawkeye's data from the database it runs
 * on to the other client, switch .env, and restart.
 *
 * The order (spec, "The move on the server"):
 *  1. 409 while a migration runs, a deployment runs or the backup lock is held.
 *  2. Hold the backup lock for the whole run. Before leaving SQLite without a
 *     `backup.folder`, store the folder in use, so backups stay where they
 *     are; then turn maintenance on: reads go on, writes are refused (see
 *     `setMaintenance` in db.js).
 *  3. On PostgreSQL create the database, and the dedicated role when asked
 *     for. The admin login lives only in the memory of this run.
 *  4. Open the target as the login that will be stored and run all its
 *     migrations; it must start empty and reach the same migrations.
 *  5. Copy table by table in keyset pages (copyTables.js).
 *  6. Compare the row counts of every table.
 *  7. Write `.db-migration.json`, then .env: the target keys, `DB_CLIENT` and
 *     `DB_PREVIOUS_CLIENT`. The source keys stay until the next start
 *     removed the old data (databaseStartup.js).
 *  8. Under PM2 answer and exit 500 ms later, PM2 starts Hawkeye again;
 *     otherwise wait in maintenance for a restart by hand.
 *
 * A failure or a cancel before the switch drops exactly what this run created
 * on the target, turns maintenance off, takes the pinned backup folder back
 * and releases the backup lock; .env and `.db-migration.json` stay untouched.
 * No password reaches the state, a WS message, the log or the record: error
 * texts are built from SQLSTATEs and wording of our own.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { drainWrites, getDb, openDb, reportSkippedWrites, setMaintenance } from '../storage/db.js';
import { copyAllTables } from '../storage/copyTables.js';
import { HAWKEYE_TABLES, countRows } from '../storage/tables.js';
import { MigrationError } from '../storage/migrate.js';
import { createPostgresAdapter, isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import { deleteSetting, getSetting, getSettingJson, setSetting } from '../storage/alertingSettingsStorage.js';
import { countDeploying } from '../storage/deploymentStorage.js';
import { pgEnvValues, readDbConfig } from './databaseConfig.js';
import { CLIENT_KEYS, LAST_MIGRATION_KEY, MIGRATION_FILE, getActiveDbConfig, removeSource } from './databaseStartup.js';
import { validatePgInput } from './databaseCheck.js';
import { formatEnvValue, readHawkeyeEnv, writeHawkeyeEnv } from './hawkeyeEnv.js';
import { isBackupLocked, withBackupLock } from './backupService.js';
import { getBackupSettings } from './backupSettings.js';
import { broadcastDbMigrationProgress } from '../transport/ws.js';
import logger from './logger.js';

/** @typedef {import('../storage/sqliteAdapter.js').DbAdapter} DbAdapter */
/** @typedef {import('../storage/postgresAdapter.js').PgSettings} PgSettings */

/**
 * @typedef {{ id: string, direction: 'to-postgres'|'to-sqlite', phase: 'preparing'|'copying'|'comparing'|'restarting'|'waiting-restart'|'failed'|'cancelled', tables: { name: string, total: number, copied: number, status: 'waiting'|'copying'|'done' }[], copiedRows: number, totalRows: number, startedAt: number, error?: string }} MigrationState
 */

/**
 * @typedef {{ target: 'postgres', pg: PgSettings, createRole: { name: string } | null } | { target: 'sqlite', path: string }} MigrationRequest
 */

/**
 * @typedef {object} MigrationDeps
 * @property {(target: { client: 'postgres', pg: PgSettings } | { client: 'sqlite', path: string },
 *   options: { beforeMigrations: (db: DbAdapter) => Promise<void> }) => Promise<DbAdapter>} [openTarget] -
 *   Opens and migrates the target; `openDb` by default.
 * @property {typeof provisionPostgres} [provision] - Creates the database and role.
 * @property {typeof dropProvisioned} [unprovision] - Drops what `provision` created.
 * @property {(code: number) => void} [exit]
 * @property {() => boolean} [underPm2]
 * @property {(state: MigrationState) => void} [broadcast] - Sends the progress, over the WS by default.
 * @property {number} [batchSize] - Rows per page of the copy, 1000 by default.
 */

/** Database and role names Hawkeye creates match this. */
const NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/** The database a login connects to for CREATE DATABASE and CREATE ROLE. */
const MAINTENANCE_DATABASE = 'postgres';

/** Shortest pause between two progress messages while the copy runs. */
const PROGRESS_INTERVAL_MS = 250;

/** Pause between the answer and the exit under PM2, so the answer and the last WS message leave. */
const EXIT_DELAY_MS = 500;

/** How the log and the messages name each client. */
const CLIENT_NAMES = Object.freeze({ sqlite: 'SQLite', postgres: 'PostgreSQL' });

/** What a PostgreSQL error means, by SQLSTATE, in our own words. */
const PG_REASONS = new Map([
  ['28P01', 'the server refused the login'],
  ['28000', 'the server refused the login'],
  ['3D000', 'the database does not exist'],
  ['42501', 'the login lacks a right this needs'],
  ['42P04', 'the database exists already'],
  ['42710', 'the user exists already'],
  ['53300', 'the server takes no more connections'],
  ['57014', 'the server cancelled a statement'],
]);

/** The message of a name that Hawkeye will not create. */
const NAME_RULE = 'may only hold lowercase letters, digits and underscores, and must not start with a digit';

/** Raised when a migration cannot start now: one runs, a deployment runs, or the backup lock is held. */
export class ConflictError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'ConflictError';
    /** HTTP status of the refusal. */
    this.status = 409;
  }
}

/** Raised for a migration request that cannot be right. */
class RequestError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'MigrationRequestError';
    /** HTTP status of the refusal. */
    this.status = 400;
  }
}

/** @type {MigrationState | null} */
let state = null;

/** True from the start of a run until it failed, was cancelled, or the process ends. */
let active = false;

/** @type {AbortController | null} */
let controller = null;

/** Releases the backup lock the run holds, resolving once it is free. @type {(() => Promise<void>) | null} */
let releaseLock = null;

/** @type {NodeJS.Timeout | null} */
let exitTimer = null;

/**
 * Whether Hawkeye runs under PM2, which starts it again after an exit.
 *
 * @returns {boolean}
 */
export function runsUnderPm2() {
  return process.env.pm_id !== undefined;
}

/**
 * The state of the running or last migration of this process, a copy.
 *
 * @returns {MigrationState | null}
 */
export function getMigrationState() {
  return state ? structuredClone(state) : null;
}

/**
 * Cancel the running migration. Works while it prepares or copies; from the
 * comparison of the counts on the run goes through.
 *
 * @returns {boolean} Whether a run was cancelled.
 */
export function cancelMigration() {
  if (!state || !controller || controller.signal.aborted) return false;
  if (state.phase !== 'preparing' && state.phase !== 'copying') return false;
  controller.abort();
  logger.info('[DB] Cancelling the database migration.');
  return true;
}

/**
 * Forget the last run and give back what a run waiting for its restart
 * holds: maintenance, the backup lock, the pending exit. For tests, which
 * play the end of the process.
 *
 * @returns {Promise<void>} Resolves once the backup lock is free.
 */
export async function resetMigration() {
  if (exitTimer) clearTimeout(exitTimer);
  exitTimer = null;
  const release = releaseLock;
  releaseLock = null;
  await release?.();
  setMaintenance(false);
  state = null;
  controller = null;
  active = false;
}

/**
 * Quote a database or role name that matched `NAME_PATTERN`.
 *
 * @param {string} name
 * @returns {string}
 */
function quoteName(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Check database and role names before any SQL.
 *
 * @param {string} database
 * @param {string | null} roleName
 * @throws {RequestError} When a name breaks the rule.
 */
function checkNames(database, roleName) {
  if (typeof database !== 'string' || !NAME_PATTERN.test(database)) {
    throw new RequestError(`The database name ${NAME_RULE}.`);
  }
  if (roleName !== null && (typeof roleName !== 'string' || !NAME_PATTERN.test(roleName))) {
    throw new RequestError(`The user name ${NAME_RULE}.`);
  }
}

/**
 * The SCRAM-SHA-256 verifier of a password, the form PostgreSQL stores. Sent
 * instead of the password itself, so the password never shows up in the
 * server's statement log.
 *
 * @param {string} password - ASCII, so SASLprep leaves it as it is.
 * @returns {string}
 */
function scramVerifier(password) {
  const iterations = 4096;
  const salt = crypto.randomBytes(16);
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = crypto.createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = crypto.createHash('sha256').update(clientKey).digest();
  const serverKey = crypto.createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * Whether the current login is a superuser.
 *
 * @param {DbAdapter} db
 * @returns {Promise<boolean>}
 */
async function isSuperuser(db) {
  const row = await db.get('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
  return Boolean(row?.rolsuper);
}

/**
 * Prepare a PostgreSQL target. Without `roleName` the login the user gave is
 * the one stored, and a missing database is created by it. With `roleName`
 * a new role is created with LOGIN and a generated password (no superuser,
 * CREATEROLE or CREATEDB) together with a new database it owns; a login that
 * is no superuser takes the role's membership just for the CREATE DATABASE.
 * Names are checked before any SQL. When a step fails, what this call
 * created is dropped again. The admin settings are used and forgotten.
 *
 * @param {PgSettings} admin - The login the user gave.
 * @param {{ database: string, roleName: string | null }} names
 * @returns {Promise<{ settings: PgSettings, created: { database: boolean, role: boolean } }>} `settings` is the login to store.
 * @throws {Error} A name that breaks the rule, an existing database or role
 *   when a role is asked for, or any error of the server.
 */
export async function provisionPostgres(admin, { database, roleName }) {
  checkNames(database, roleName);
  const created = { database: false, role: false };

  if (!roleName) {
    try {
      const probe = await createPostgresAdapter({ ...admin, database }, { max: 1 });
      await probe.close();
      return { settings: { ...admin, database }, created };
    } catch (err) {
      if (err?.code !== '3D000') throw err;
    }
  }

  const db = await createPostgresAdapter({ ...admin, database: MAINTENANCE_DATABASE }, { max: 1 });
  let settings;
  try {
    settings = await createDatabaseAndRole(db, admin, { database, roleName }, created);
  } catch (err) {
    await db.close().catch(() => {});
    if (created.database || created.role) {
      await dropProvisioned(admin, { database, roleName }, created).catch((dropErr) =>
        logger.warn(`[DB] Could not drop what the failed preparation created: ${describeError(dropErr)}.`),
      );
    }
    throw err;
  }
  await db.close();
  return { settings, created };
}

/**
 * The statements of `provisionPostgres` on the maintenance database. Marks
 * in `created` what exists because of them, also when a later one fails.
 *
 * @param {DbAdapter} db - Connected as the admin login to the maintenance database.
 * @param {PgSettings} admin
 * @param {{ database: string, roleName: string | null }} names - Checked already.
 * @param {{ database: boolean, role: boolean }} created
 * @returns {Promise<PgSettings>} The login to store.
 */
async function createDatabaseAndRole(db, admin, { database, roleName }, created) {
  if (!roleName) {
    await db.exec(`CREATE DATABASE ${quoteName(database)}`);
    created.database = true;
    return { ...admin, database };
  }

  if (await db.get('SELECT 1 AS found FROM pg_database WHERE datname = ?', [database])) {
    throw new Error(
      `The database “${database}” exists already. Hawkeye creates a dedicated user only together with a new ` +
        'database: pick another database name, or keep the login you entered.',
    );
  }
  if (await db.get('SELECT 1 AS found FROM pg_roles WHERE rolname = ?', [roleName])) {
    throw new Error(`A user “${roleName}” exists already on this server. Pick another name.`);
  }
  const superuser = await isSuperuser(db);
  const password = crypto.randomBytes(32).toString('base64url');
  await db.exec(
    `CREATE ROLE ${quoteName(roleName)} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD '${scramVerifier(password)}'`,
  );
  created.role = true;
  // Creating a database owned by another role needs the right to act as it.
  if (!superuser) await db.exec(`GRANT ${quoteName(roleName)} TO CURRENT_USER`);
  await db.exec(`CREATE DATABASE ${quoteName(database)} OWNER ${quoteName(roleName)}`);
  created.database = true;
  if (!superuser) {
    try {
      await db.exec(`REVOKE ${quoteName(roleName)} FROM CURRENT_USER`);
    } catch (err) {
      logger.warn(`[DB] The login keeps the membership in “${roleName}”: ${describeError(err)}.`);
    }
  }
  return { ...admin, database, user: roleName, password };
}

/**
 * Drop what `provisionPostgres` created, through the admin login: the
 * database first, then the role. Nothing it did not create.
 *
 * @param {PgSettings} admin
 * @param {{ database: string, roleName: string | null }} names
 * @param {{ database: boolean, role: boolean }} created
 * @returns {Promise<void>}
 */
export async function dropProvisioned(admin, { database, roleName }, created) {
  checkNames(database, roleName);
  if (!created.database && !(created.role && roleName)) return;
  const db = await createPostgresAdapter({ ...admin, database: MAINTENANCE_DATABASE }, { max: 1 });
  try {
    if (created.database) {
      // A login that is no superuser drops the role's database as a member of it.
      if (created.role && roleName && !(await isSuperuser(db))) {
        await db.exec(`GRANT ${quoteName(roleName)} TO CURRENT_USER`);
      }
      await db.exec(`DROP DATABASE IF EXISTS ${quoteName(database)} WITH (FORCE)`);
    }
    if (created.role && roleName) await db.exec(`DROP ROLE IF EXISTS ${quoteName(roleName)}`);
  } finally {
    await db.close();
  }
}

/**
 * Whether a database holds any table: base tables of the current schema on
 * PostgreSQL, any table but SQLite's own on SQLite.
 *
 * @param {DbAdapter} db
 * @returns {Promise<boolean>}
 */
async function holdsTables(db) {
  const rows =
    db.dialect === 'postgres'
      ? await db.all(
          "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
        )
      : await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'");
  return rows.length > 0;
}

/**
 * Drop the tables the migrations of this run created in a target that was
 * found empty: Hawkeye's tables (children first) and `schema_migrations`. On
 * PostgreSQL every name carries the schema the emptiness check looked at
 * (`current_schema()`), so a table of the same name in another schema of the
 * search path is never touched.
 *
 * @param {DbAdapter} db
 * @returns {Promise<void>}
 */
export async function dropCreatedTables(db) {
  const prefix =
    db.dialect === 'postgres'
      ? `"${(await db.get('SELECT current_schema() AS schema')).schema.replace(/"/g, '""')}".`
      : '';
  for (const { name } of [...HAWKEYE_TABLES].reverse()) await db.exec(`DROP TABLE IF EXISTS ${prefix}"${name}"`);
  await db.exec(`DROP TABLE IF EXISTS ${prefix}"schema_migrations"`);
}

/**
 * The applied migrations of a database, sorted.
 *
 * @param {DbAdapter} db
 * @returns {Promise<string[]>}
 */
async function appliedMigrations(db) {
  return (await db.all('SELECT filename FROM schema_migrations')).map((row) => row.filename).sort();
}

/**
 * The reason of an error in our own words: SQLSTATE and a sentence for
 * driver errors, whose texts can hold connection details; the message of
 * anything else.
 *
 * @param {any} err
 * @returns {string}
 */
function describeError(err) {
  if (isDatabaseUnavailable(err)) return 'the database server could not be reached';
  if (err instanceof MigrationError) return `the migration ${err.file} failed (${describeError(err.cause)})`;
  // Only errors of the server carry a severity; `EPERM` and the like are no SQLSTATE.
  const code =
    typeof err?.severity === 'string' && typeof err?.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)
      ? err.code
      : '';
  if (code) return `${PG_REASONS.get(code) ?? 'PostgreSQL refused a statement'} (SQLSTATE ${code})`;
  return err?.message ? String(err.message) : String(err);
}

/**
 * Remove connection strings and the given secrets from a text.
 *
 * @param {string} text
 * @param {(string | null | undefined)[]} secrets
 * @returns {string}
 */
function scrub(text, secrets) {
  let out = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<connection string>');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.replaceAll(secret, '***');
  }
  return out;
}

/**
 * How the log names a target. Never a password.
 *
 * @param {{ client: 'postgres', pg: PgSettings } | { client: 'sqlite', path: string }} target
 * @returns {string}
 */
function describeTarget(target) {
  return target.client === 'postgres'
    ? `the PostgreSQL database “${target.pg.database}” on ${target.pg.host}:${target.pg.port}`
    : `the SQLite database at ${target.path}`;
}

/**
 * Validate a request against the database in use and the environment.
 *
 * @param {MigrationRequest} request
 * @param {'sqlite'|'postgres'} from - The client Hawkeye runs on.
 * @returns {{ client: 'postgres', pg: PgSettings, createRole: { name: string } | null } | { client: 'sqlite', path: string }}
 * @throws {RequestError}
 */
function checkRequest(request, from) {
  const client = request?.target;
  if (client !== 'postgres' && client !== 'sqlite') throw new RequestError('The target must be postgres or sqlite.');
  if (client === from) throw new RequestError(`Hawkeye already runs on ${CLIENT_NAMES[from]}.`);

  // .env cannot switch a key the real environment sets: it would win at the restart.
  const overridden = ['DB_CLIENT', 'DB_PREVIOUS_CLIENT', ...CLIENT_KEYS[client]].filter(
    (key) => process.env[key] !== undefined,
  );
  if (overridden.length) {
    throw new RequestError(
      `${overridden.join(', ')} ${overridden.length === 1 ? 'is' : 'are'} set in Hawkeye's environment, ` +
        'not in .env. The migration switches .env only: remove them from the environment first.',
    );
  }

  if (client === 'postgres') {
    const pg = validatePgInput(request.pg);
    if (typeof pg === 'string') throw new RequestError(pg);
    let createRole = null;
    if (request.createRole !== null && request.createRole !== undefined) {
      const name = request.createRole?.name;
      if (typeof name !== 'string' || !NAME_PATTERN.test(name)) throw new RequestError(`The user name ${NAME_RULE}.`);
      createRole = { name };
    }
    for (const [key, value] of Object.entries(pgEnvValues(pg))) {
      try {
        if (/[\r\n]/.test(value)) throw new Error('line break');
        formatEnvValue(value, key);
      } catch {
        throw new RequestError(`The ${key === 'PG_PASSWORD' ? 'password' : key} cannot be stored in .env.`);
      }
    }
    return { client, pg, createRole };
  }

  const file = typeof request.path === 'string' ? request.path.trim() : '';
  if (!path.isAbsolute(file) || /[\r\n]/.test(file)) throw new RequestError('The file path must be absolute.');
  try {
    if (!fs.statSync(path.dirname(file)).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new RequestError(`The folder ${path.dirname(file)} does not exist.`);
  }
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 0) throw new RequestError(`${file} is not empty.`);
  } catch (err) {
    if (err instanceof RequestError) throw err;
    if (err.code !== 'ENOENT') throw new RequestError(`${file} could not be examined.`);
  }
  try {
    formatEnvValue(file, 'SQLITE_DB_PATH');
  } catch {
    throw new RequestError('The file path cannot be stored in .env.');
  }
  return { client, path: file };
}

/**
 * Take the backup lock and keep it until the returned function is called.
 * The lock must be free (checked by the caller in the same tick).
 *
 * @returns {() => Promise<void>} Releases the lock; resolves once it is free.
 */
function holdBackupLock() {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const done = withBackupLock(() => held).catch(() => {});
  return async () => {
    release();
    await done;
  };
}

/**
 * Store the backup folder in use when Hawkeye leaves SQLite without one set:
 * the default folder sits next to the SQLite file, and backups stay there.
 * Runs before maintenance, so the copy carries it.
 *
 * @param {'sqlite'|'postgres'} from
 * @returns {Promise<boolean>} Whether the folder was stored now.
 */
async function pinBackupFolder(from) {
  if (from !== 'sqlite' || (await getSetting('backup.folder'))) return false;
  await setSetting('backup.folder', (await getBackupSettings()).folder);
  return true;
}

/**
 * Start a migration and run it to its end: `restarting` (an exit follows
 * 500 ms later), `waiting-restart`, `failed` or `cancelled`. See the file
 * comment for the steps.
 *
 * @param {MigrationRequest} request - The admin login of a PostgreSQL target
 *   stays in the memory of this run.
 * @param {MigrationDeps} [deps] - Replacements for tests.
 * @returns {Promise<MigrationState>} The state at the end of the run.
 * @throws {ConflictError} While a migration runs, a deployment runs or the backup lock is held.
 * @throws {RequestError} For a request that cannot be right (status 400).
 */
export async function startMigration(request, deps = {}) {
  const {
    openTarget = (target, options) => openDb({ ...target, ...options }),
    provision = provisionPostgres,
    unprovision = dropProvisioned,
    exit = (code) => process.exit(code),
    underPm2 = runsUnderPm2,
    broadcast = broadcastDbMigrationProgress,
    batchSize = 1000,
  } = deps;

  const from = getDb().dialect;
  if (active) throw new ConflictError('A database migration is already running.');
  const target = checkRequest(request, from);
  if (isBackupLocked()) throw new ConflictError('A backup or restore is running. Try again when it is done.');

  // Claimed before the first await, so a second start in the meantime gets 409.
  active = true;
  const release = holdBackupLock();
  try {
    // The new run overwrites the keys `retryCleanup` needs for the old data.
    if (hasPendingCleanup(await getSettingJson(LAST_MIGRATION_KEY, null), from)) {
      throw new ConflictError('Remove the old data first: Settings, Database, Try again.');
    }
    if ((await countDeploying()) > 0) {
      throw new ConflictError('A deployment is running. Try again when it is done.');
    }
  } catch (err) {
    await release();
    active = false;
    throw err;
  }
  releaseLock = release;
  controller = new AbortController();
  state = {
    id: crypto.randomUUID(),
    direction: target.client === 'postgres' ? 'to-postgres' : 'to-sqlite',
    phase: 'preparing',
    tables: [],
    copiedRows: 0,
    totalRows: 0,
    startedAt: Date.now(),
  };
  return runMigration(target, from, { openTarget, provision, unprovision, exit, underPm2, broadcast, batchSize });
}

/**
 * The run behind `startMigration`. Never throws: the outcome is the state.
 *
 * @param {ReturnType<typeof checkRequest>} target
 * @param {'sqlite'|'postgres'} from
 * @param {Required<MigrationDeps>} deps
 * @returns {Promise<MigrationState>}
 */
async function runMigration(target, from, deps) {
  const run = state;
  const runController = controller;
  const { signal } = runController;
  const to = target.client;
  /** Passwords this run knows, kept out of every text it produces. */
  const secrets = [target.pg?.password];
  let lastSent = 0;

  /**
   * Send the state, at most every 250 ms unless `force`.
   *
   * @param {boolean} [force]
   */
  const publish = (force = false) => {
    const now = Date.now();
    if (!force && now - lastSent < PROGRESS_INTERVAL_MS) return;
    lastSent = now;
    try {
      deps.broadcast(structuredClone(run));
    } catch (err) {
      logger.warn(`[DB] Could not send the migration progress: ${err.message}`);
    }
  };

  /**
   * Move to a phase and tell the clients.
   *
   * @param {MigrationState['phase']} phase
   */
  const enter = (phase) => {
    run.phase = phase;
    publish(true);
  };

  /** Stop when the run was cancelled. */
  const checkCancelled = () => {
    if (!signal.aborted) return;
    const err = new Error('The migration was cancelled.');
    err.name = 'AbortError';
    throw err;
  };

  let step = 'Preparing the migration';
  let pinned = false;
  /** What the run opened and created on the target, for the cleanup. */
  const made = {
    /** @type {DbAdapter | null} */
    opened: null,
    /** @type {{ names: { database: string, roleName: string | null }, created: { database: boolean, role: boolean } } | null} */
    provisioned: null,
    /** @type {PgSettings | null} The login that would be stored. */
    stored: null,
    verifiedEmpty: false,
    targetExisted: false,
  };

  publish(true);
  logger.info(
    `[DB] Migrating from ${CLIENT_NAMES[from]} to ${describeTarget(target)}. Writes pause until Hawkeye restarts.`,
  );

  try {
    pinned = await pinBackupFolder(from);
    setMaintenance(true);
    // A write that began before maintenance may still be running; the copy and
    // the counts must see its rows.
    await drainWrites();
    // A deploy may have taken its flag while the folder was pinned.
    if ((await countDeploying()) > 0) throw new ConflictError('A deployment started. Try again when it is done.');

    if (to === 'postgres') {
      step = 'Preparing the PostgreSQL database';
      const names = { database: target.pg.database, roleName: target.createRole?.name ?? null };
      const result = await deps.provision(target.pg, names);
      made.provisioned = { names, created: result.created };
      made.stored = result.settings;
      secrets.push(made.stored.password);
    } else {
      made.targetExisted = fs.existsSync(target.path);
    }
    checkCancelled();

    step = `Opening ${to === 'postgres' ? 'the PostgreSQL database' : 'the SQLite file'}`;
    made.opened = await deps.openTarget(
      to === 'postgres' ? { client: 'postgres', pg: made.stored } : { client: 'sqlite', path: target.path },
      {
        beforeMigrations: async (db) => {
          if (await holdsTables(db)) {
            throw new Error('The target database is not empty: it holds tables already.');
          }
          made.verifiedEmpty = true;
        },
      },
    );
    checkCancelled();

    const source = getDb();
    const opened = made.opened;
    const sourceMigrations = await appliedMigrations(source);
    const targetMigrations = await appliedMigrations(opened);
    if (JSON.stringify(sourceMigrations) !== JSON.stringify(targetMigrations)) {
      const missing = sourceMigrations.filter((name) => !targetMigrations.includes(name));
      const extra = targetMigrations.filter((name) => !sourceMigrations.includes(name));
      throw new Error(
        'The target applied other migrations than the database in use' +
          `${missing.length ? `; missing there: ${missing.join(', ')}` : ''}` +
          `${extra.length ? `; only there: ${extra.join(', ')}` : ''}.`,
      );
    }

    step = 'Copying the data';
    const totals = await countRows(source);
    run.tables = HAWKEYE_TABLES.map(({ name }) => ({ name, total: totals[name], copied: 0, status: 'waiting' }));
    run.totalRows = run.tables.reduce((sum, table) => sum + table.total, 0);
    enter('copying');
    const copied = await copyAllTables(source, opened, {
      batchSize: deps.batchSize,
      signal,
      onProgress: (name, rows) => {
        const index = run.tables.findIndex((table) => table.name === name);
        run.tables.forEach((table, i) => {
          if (i < index) table.status = 'done';
        });
        run.tables[index].copied = rows;
        run.tables[index].status = 'copying';
        run.copiedRows = run.tables.reduce((sum, table) => sum + table.copied, 0);
        publish();
      },
    });
    for (const table of run.tables) {
      table.copied = copied[table.name];
      table.status = 'done';
    }
    run.copiedRows = run.tables.reduce((sum, table) => sum + table.copied, 0);
    checkCancelled();

    step = 'Comparing the row counts';
    enter('comparing');
    const sourceCounts = await countRows(source);
    const targetCounts = await countRows(opened);
    const differences = HAWKEYE_TABLES.filter(({ name }) => sourceCounts[name] !== targetCounts[name]).map(
      ({ name }) => `${name} has ${targetCounts[name]} rows on the target, ${sourceCounts[name]} here`,
    );
    if (differences.length) throw new Error(differences.join('; '));

    step = 'Switching .env';
    fs.writeFileSync(MIGRATION_FILE, JSON.stringify({ from, to, startedAt: run.startedAt, counts: targetCounts }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.chmodSync(MIGRATION_FILE, 0o600);
    try {
      writeHawkeyeEnv(
        to === 'postgres'
          ? { ...pgEnvValues(made.stored), DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: from }
          : { SQLITE_DB_PATH: target.path, DB_CLIENT: 'sqlite', DB_PREVIOUS_CLIENT: from },
      );
    } catch (err) {
      fs.rmSync(MIGRATION_FILE, { force: true });
      throw err;
    }
  } catch (err) {
    const cancelled = signal.aborted;
    // No cancel from here on: the run is ending either way.
    runController.abort();
    const reason = scrub(`${step} failed: ${describeError(err)}`, secrets);
    const problems = await cleanUpTarget(target, made, deps.unprovision);
    setMaintenance(false);
    if (pinned) {
      await deleteSetting('backup.folder').catch((unpinErr) =>
        logger.warn(`[DB] Could not take back the pinned backup folder: ${describeError(unpinErr)}`),
      );
    }
    const release = releaseLock;
    releaseLock = null;
    await release?.();
    active = false;
    const left = problems.length
      ? `Hawkeye could not remove what it created on the target: ${scrub(problems.join('; '), secrets)}.`
      : '';
    if (cancelled) {
      if (left) run.error = left;
      logger.info(
        `[DB] The migration to ${CLIENT_NAMES[to]} was cancelled, writes go on on ${CLIENT_NAMES[from]}.${left ? ` ${left}` : ''}`,
      );
      enter('cancelled');
    } else {
      run.error = left ? `${reason} ${left}` : reason;
      logger.error(
        `[DB] The migration to ${CLIENT_NAMES[to]} failed, writes go on on ${CLIENT_NAMES[from]}. ${run.error}`,
      );
      enter('failed');
    }
    return structuredClone(run);
  }

  // From here on the next start finishes the migration; nothing rolls back.
  await made.opened.close().catch((err) => logger.warn(`[DB] Could not close the target: ${describeError(err)}`));
  made.opened = null;
  logger.info(
    `[DB] Copied ${run.copiedRows} rows to ${CLIENT_NAMES[to]} and switched .env. ` +
      'The next start finishes the migration and removes the old data.',
  );
  if (deps.underPm2()) {
    enter('restarting');
    exitTimer = setTimeout(() => {
      exitTimer = null;
      reportSkippedWrites();
      logger.info('[DB] Restarting Hawkeye to finish the database migration.');
      deps.exit(0);
    }, EXIT_DELAY_MS);
  } else {
    enter('waiting-restart');
    logger.warn('[DB] Restart Hawkeye to finish the database migration. Until then writes stay paused.');
  }
  return structuredClone(run);
}

/**
 * Drop what a failed or cancelled run created on its target, and nothing
 * else. PostgreSQL: the database and role it created, through the admin
 * login; in a database that existed, the tables its migrations created there
 * once it was found empty. SQLite: the file it created, or an empty file it
 * filled is emptied again. Never throws.
 *
 * @param {ReturnType<typeof checkRequest>} target
 * @param {{ opened: DbAdapter | null, provisioned: { names: { database: string, roleName: string | null }, created: { database: boolean, role: boolean } } | null,
 *   stored: PgSettings | null, verifiedEmpty: boolean, targetExisted: boolean }} made
 * @param {typeof dropProvisioned} unprovision
 * @returns {Promise<string[]>} What could not be removed, for the error text.
 */
async function cleanUpTarget(target, made, unprovision) {
  const problems = [];
  if (made.opened) {
    await made.opened.close().catch(() => {});
    made.opened = null;
  }
  if (target.client === 'postgres') {
    const created = made.provisioned?.created;
    if (created && (created.database || created.role)) {
      try {
        await unprovision(target.pg, made.provisioned.names, created);
      } catch (err) {
        problems.push(`the database or user (${describeError(err)})`);
      }
    } else if (made.stored && made.verifiedEmpty) {
      try {
        const db = await createPostgresAdapter(made.stored, { max: 1 });
        try {
          await dropCreatedTables(db);
        } finally {
          await db.close();
        }
      } catch (err) {
        problems.push(`the tables (${describeError(err)})`);
      }
    }
    return problems;
  }
  // A file found with content is not this run's; it stays as it is.
  if (made.targetExisted && !made.verifiedEmpty) return problems;
  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.rmSync(`${target.path}${suffix}`, { force: true });
    } catch (err) {
      problems.push(`${target.path}${suffix} (${err.message})`);
    }
  }
  try {
    if (made.targetExisted) fs.truncateSync(target.path, 0);
    else fs.rmSync(target.path, { force: true });
  } catch (err) {
    problems.push(`${target.path} (${err.message})`);
  }
  return problems;
}

/**
 * Whether the last migration left old data that "Try again" can still remove:
 * its removal failed and Hawkeye does not run on the client that data belongs
 * to (when `.env` was switched back by hand, nothing is left to remove).
 *
 * @param {{ from?: string, cleanupFailed?: string } | null} last - `database.lastMigration`.
 * @param {string} running - Dialect of the database in use.
 * @returns {boolean}
 */
export function hasPendingCleanup(last, running) {
  return Boolean(last?.cleanupFailed) && last.from !== running;
}

/**
 * Try again to remove the old data of the last migration, after the start
 * that finished it could not (`database.lastMigration.cleanupFailed`). The
 * old database is found through the keys left in .env; on success they are
 * dropped and the outcome is recorded without `cleanupFailed`; a failure
 * keeps it with the new reason.
 *
 * @returns {Promise<string[]>} The files or tables removed.
 * @throws {ConflictError} While a migration runs, when there is nothing to
 *   remove, or when Hawkeye runs on the old database.
 * @throws {Error} When the removal fails again.
 */
export async function retryCleanup() {
  if (active) throw new ConflictError('A database migration is running.');
  const last = await getSettingJson(LAST_MIGRATION_KEY, null);
  if (!last?.cleanupFailed || (last.from !== 'sqlite' && last.from !== 'postgres')) {
    throw new ConflictError('There is no old data left to remove.');
  }
  const running = getActiveDbConfig()?.client ?? getDb().dialect;
  if (running === last.from) throw new ConflictError(`Hawkeye runs on ${CLIENT_NAMES[last.from]}, the old database.`);

  let sourceConfig = null;
  let removed;
  try {
    sourceConfig = readDbConfig({ ...readHawkeyeEnv(), ...process.env, DB_PREVIOUS_CLIENT: last.from });
    removed = await removeSource(sourceConfig);
  } catch (err) {
    const reason = scrub(describeError(err), [sourceConfig?.pg?.password]);
    await setSetting(LAST_MIGRATION_KEY, JSON.stringify({ ...last, cleanupFailed: reason }));
    logger.warn(`[DB] The old ${CLIENT_NAMES[last.from]} data could not be removed: ${reason}`);
    throw new Error(`The old data could not be removed: ${reason}`, { cause: err });
  }
  try {
    writeHawkeyeEnv(Object.fromEntries(CLIENT_KEYS[last.from].map((key) => [key, null])));
  } catch (err) {
    logger.warn(`[DB] Could not remove the keys of the old database from .env: ${err.message}`);
  }
  // eslint-disable-next-line no-unused-vars -- left out of the stored outcome.
  const { cleanupFailed, ...outcome } = last;
  await setSetting(LAST_MIGRATION_KEY, JSON.stringify({ ...outcome, removed }));
  logger.info(`[DB] Removed the old ${CLIENT_NAMES[last.from]} data: ${removed.join(', ') || 'nothing was left'}.`);
  return removed;
}

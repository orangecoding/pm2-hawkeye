/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * SQL Explorer: connections to PostgreSQL servers and SQLite files, their
 * schema, and queries against them. The HTTP routes in `router.js` call
 * these functions; validation lives here.
 *
 * Passwords: with `rememberPassword` `always` the password is stored in
 * plain text, like the MCP key; with `restart` it is kept in memory until
 * Hawkeye restarts; with `never` the browser sends it with each request and
 * nothing keeps it. Clients never receive a stored password, only whether
 * there is one.
 *
 * A database answer (rows, an SQL error, a question) is a result with a
 * `status`, not an HTTP error: `ok`, `error`, `confirm` (the statement
 * changes data and needs a yes) or `password` (the connection needs one).
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import config from '../config.js';
import {
  deleteSqlConnection,
  getSqlConnection,
  insertSqlConnection,
  listSqlConnections,
  updateSqlConnection,
} from '../storage/sqlConnectionStorage.js';
import { getDb } from '../storage/db.js';
import { getAllDeployments } from '../storage/deploymentStorage.js';
import { sharedDir } from './releases.js';
import { isSqliteFile } from './backupContent.js';
import { postgresSchema, queryPostgres, testPostgres, updateCellPostgres } from './sqlPostgres.js';
import { runSqliteTask } from './sqlSqlite.js';
import { errorMessage, jsonProblem } from './sqlValues.js';
import { sanitizeForLog } from '../security/security.js';
import logger from './logger.js';

/** A query, schema load or test that runs longer is stopped. */
export const QUERY_TIMEOUT_MS = 30_000;

/** Rows a query returns unless the client asks for another number. */
export const DEFAULT_ROW_LIMIT = 500;

/** Most rows one query may return. */
export const MAX_ROW_LIMIT = 10_000;

/** Longest statement accepted. */
const MAX_SQL_LENGTH = 1_000_000;

/** Longest database name PostgreSQL accepts, in bytes (NAMEDATALEN - 1). */
const MAX_DATABASE_NAME = 63;

/** Entries a directory listing returns at most. */
const MAX_DIR_ENTRIES = 1000;

/** How deep the shared paths of a deployment are searched for SQLite files. */
const SUGGESTION_DEPTH = 3;

const TYPES = ['postgres', 'sqlite'];
const SSL_MODES = ['disable', 'require', 'verify-full'];
const REMEMBER_MODES = ['always', 'restart', 'never'];

/** SQLSTATEs of a refused login: wrong password, or none sent where one is needed. */
const AUTH_FAILURES = new Set(['28P01', '28000']);

/** Passwords of `restart` connections, by connection id. */
const memoryPasswords = new Map();

/**
 * A connection as clients see it: the settings flat, no password.
 *
 * @param {import('../storage/sqlConnectionStorage.js').SqlConnection} connection
 * @returns {object}
 */
export function publicConnection(connection) {
  return {
    id: connection.id,
    name: connection.name,
    type: connection.type,
    readOnly: connection.readOnly,
    rememberPassword: connection.rememberPassword,
    hasPassword: connection.password != null || memoryPasswords.has(connection.id),
    ...connection.settings,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

/**
 * A failed check, for the routes.
 *
 * @param {number} status
 * @param {string} error
 * @returns {{ ok: false, status: number, error: string }}
 */
function fail(status, error) {
  return { ok: false, status, error };
}

/**
 * Check that a path names a SQLite file.
 *
 * @param {unknown} file
 * @returns {Promise<string|null>} The problem, or null when it is fine.
 */
async function checkSqlitePath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return 'Give the absolute path of the SQLite file.';
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch (error) {
    return error.code === 'EACCES' ? `Hawkeye may not read ${file}.` : `There is no file at ${file}.`;
  }
  if (!stat.isFile()) return `${file} is not a file.`;
  const sqlite = await isSqliteFile(file).catch(() => null);
  if (sqlite === null) return `Hawkeye may not read ${file}.`;
  return sqlite ? null : `${file} is not a SQLite database.`;
}

/**
 * Validate the fields of a connection from a request.
 *
 * @param {Record<string, unknown>} body
 * @param {{ requireName?: boolean }} [options]
 * @returns {Promise<{ ok: true, value: { name: string, type: string, settings: object, readOnly: boolean,
 *   rememberPassword: string } } | { ok: false, status: number, error: string }>}
 */
export async function validateConnection(body, { requireName = true } = {}) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (requireName && (name.length === 0 || name.length > 80))
    return fail(400, 'Give the connection a name of up to 80 characters.');
  if (!TYPES.includes(body.type)) return fail(400, 'Type must be postgres or sqlite.');
  if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean')
    return fail(400, 'readOnly must be true or false.');
  const readOnly = body.readOnly ?? true;

  if (body.type === 'sqlite') {
    const problem = await checkSqlitePath(body.path);
    if (problem) return fail(400, problem);
    return {
      ok: true,
      value: { name, type: 'sqlite', settings: { path: body.path }, readOnly, rememberPassword: 'always' },
    };
  }

  const host = typeof body.host === 'string' ? body.host.trim() : '';
  if (!host || host.length > 255 || /\s/.test(host)) return fail(400, 'Give the host name or address of the server.');
  const port = body.port === undefined || body.port === '' ? 5432 : Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(400, 'Port must be a number from 1 to 65535.');
  const user = typeof body.user === 'string' ? body.user.trim() : '';
  if (!user || user.length > 128) return fail(400, 'Give the user to connect as.');
  const database = typeof body.database === 'string' && body.database.trim() ? body.database.trim() : 'postgres';
  if (database.length > 128) return fail(400, 'The database name is too long.');
  const ssl = body.ssl ?? 'disable';
  if (!SSL_MODES.includes(ssl)) return fail(400, `SSL must be one of ${SSL_MODES.join(', ')}.`);
  const rememberPassword = body.rememberPassword ?? 'always';
  if (!REMEMBER_MODES.includes(rememberPassword)) {
    return fail(400, `rememberPassword must be one of ${REMEMBER_MODES.join(', ')}.`);
  }
  return {
    ok: true,
    value: { name, type: 'postgres', settings: { host, port, user, database, ssl }, readOnly, rememberPassword },
  };
}

/**
 * Check the `password` of a request: a string sets it, null clears it,
 * leaving it out keeps the stored one.
 *
 * @param {unknown} password
 * @returns {string|null|undefined|false} False when it is invalid.
 */
function readPassword(password) {
  if (password === undefined || password === null) return password;
  return typeof password === 'string' && password.length <= 1024 ? password : false;
}

/**
 * Decide where the password of a connection lives after a save.
 *
 * @param {string|null} id - Null for a new connection.
 * @param {{ type: string, rememberPassword: string }} value
 * @param {string|null|undefined} given - See readPassword.
 * @param {string|null} stored - Password stored so far.
 * @returns {string|null} Password for the table.
 */
function placePassword(id, value, given, stored) {
  const current = given !== undefined ? given : (stored ?? (id ? memoryPasswords.get(id) : null) ?? null);
  if (id) memoryPasswords.delete(id);
  if (value.type !== 'postgres' || value.rememberPassword === 'never') return null;
  if (value.rememberPassword === 'restart') {
    if (current != null && id) memoryPasswords.set(id, current);
    return null;
  }
  return current;
}

/** @returns {Promise<object[]>} Every connection as clients see it. */
export async function listConnections() {
  return (await listSqlConnections()).map(publicConnection);
}

/**
 * A connection by its id or its name (case ignored), as clients see it.
 * The MCP tools let an agent name a connection either way.
 *
 * @param {string} ref
 * @returns {Promise<{ ok: true, connection: object } | { ok: false, status: number, error: string }>}
 */
export async function findConnection(ref) {
  const all = await listSqlConnections();
  const byId = all.find((c) => c.id === ref);
  if (byId) return { ok: true, connection: publicConnection(byId) };
  const wanted = String(ref).toLowerCase();
  const named = all.filter((c) => c.name.toLowerCase() === wanted);
  if (named.length === 1) return { ok: true, connection: publicConnection(named[0]) };
  if (named.length > 1) return fail(409, `${named.length} connections are named ${ref}. Use the id.`);
  return fail(404, `Connection not found: ${ref}`);
}

/**
 * Create a connection.
 *
 * @param {Record<string, unknown>} body
 */
export async function createConnection(body) {
  const checked = await validateConnection(body);
  if (!checked.ok) return checked;
  const password = readPassword(body.password);
  if (password === false) return fail(400, 'The password is too long.');
  const remember = checked.value.rememberPassword;
  const created = await insertSqlConnection({
    ...checked.value,
    password: checked.value.type === 'postgres' && remember === 'always' ? (password ?? null) : null,
  });
  if (checked.value.type === 'postgres' && remember === 'restart' && password)
    memoryPasswords.set(created.id, password);
  return { ok: true, connection: publicConnection(created) };
}

/**
 * Change a connection. A password left out of the request stays.
 *
 * @param {string} id
 * @param {Record<string, unknown>} body
 */
export async function updateConnection(id, body) {
  const existing = await getSqlConnection(id);
  if (!existing) return fail(404, 'Connection not found.');
  const checked = await validateConnection(body);
  if (!checked.ok) return checked;
  const password = readPassword(body.password);
  if (password === false) return fail(400, 'The password is too long.');
  const updated = await updateSqlConnection(id, {
    ...checked.value,
    password: placePassword(id, checked.value, password, existing.password),
  });
  return { ok: true, connection: publicConnection(updated) };
}

/**
 * Delete a connection and forget its password.
 *
 * @param {string} id
 */
export async function removeConnection(id) {
  memoryPasswords.delete(id);
  return (await deleteSqlConnection(id)) ? { ok: true } : fail(404, 'Connection not found.');
}

/**
 * The password to connect with: the one sent with the request, else the
 * kept one.
 *
 * @param {import('../storage/sqlConnectionStorage.js').SqlConnection} connection
 * @param {unknown} given
 * @returns {string|null}
 */
function resolvePassword(connection, given) {
  if (typeof given === 'string' && given !== '') return given;
  if (connection.rememberPassword === 'always') return connection.password;
  if (connection.rememberPassword === 'restart') return memoryPasswords.get(connection.id) ?? null;
  return null;
}

/**
 * Turn a thrown database error into a result.
 *
 * @param {Error & { code?: string, detail?: string, hint?: string, position?: string }} error
 * @returns {{ status: 'error', error: string, detail?: string, hint?: string, position?: number }}
 */
function errorResult(error) {
  const result = { status: 'error', error: errorMessage(error) };
  if (error.detail) result.detail = error.detail;
  if (error.hint) result.hint = error.hint;
  if (error.position) result.position = Number(error.position);
  return result;
}

/**
 * Run a task against a connection, asking for its password when it has none
 * kept, and keeping one of a `restart` connection once it worked.
 *
 * @param {import('../storage/sqlConnectionStorage.js').SqlConnection} connection
 * @param {unknown} givenPassword
 * @param {(password: string|null) => Promise<object>} postgresTask
 * @param {object} sqliteTask - Task for runSqliteTask.
 * @returns {Promise<object>} The result.
 */
async function runOnConnection(connection, givenPassword, postgresTask, sqliteTask) {
  if (connection.type === 'sqlite') {
    return runSqliteTask(
      { path: connection.settings.path, readOnly: connection.readOnly, ...sqliteTask },
      QUERY_TIMEOUT_MS,
    );
  }
  const password = resolvePassword(connection, givenPassword);
  if (password === null && connection.rememberPassword !== 'always') return { status: 'password' };
  try {
    const result = await postgresTask(password);
    if (connection.rememberPassword === 'restart' && typeof givenPassword === 'string' && givenPassword) {
      memoryPasswords.set(connection.id, givenPassword);
    }
    return result;
  } catch (error) {
    if (AUTH_FAILURES.has(error.code) && connection.rememberPassword !== 'always') {
      return { status: 'password', error: 'The password was not accepted.' };
    }
    return errorResult(error);
  }
}

/**
 * Test the fields of a connection before they are saved. With `id`, a
 * password left out is taken from that stored connection.
 *
 * @param {Record<string, unknown>} body
 */
export async function testConnection(body) {
  const checked = await validateConnection(body, { requireName: false });
  if (!checked.ok) return checked;
  const password = readPassword(body.password);
  if (password === false) return fail(400, 'The password is too long.');
  const stored = typeof body.id === 'string' ? await getSqlConnection(body.id) : null;
  const connection = {
    id: stored?.id ?? null,
    ...checked.value,
    rememberPassword: 'always',
    password: password ?? (stored ? resolvePassword(stored, null) : null),
  };
  const result = await runOnConnection(
    connection,
    null,
    (pw) => testPostgres(connection.settings, pw, QUERY_TIMEOUT_MS),
    { op: 'test' },
  );
  return { ok: true, result };
}

/**
 * The settings to connect with: the stored ones, or for PostgreSQL those
 * with another database of the same server when the request names one. The
 * name only goes into the connection parameters, never into SQL.
 *
 * @param {import('../storage/sqlConnectionStorage.js').SqlConnection} connection
 * @param {unknown} database - Empty or missing for the connection's own database.
 * @returns {{ ok: true, value: object } | { ok: false, status: number, error: string }}
 */
function settingsFor(connection, database) {
  if (database === undefined || database === null || database === '') return { ok: true, value: connection.settings };
  if (connection.type !== 'postgres') return fail(400, 'Only a PostgreSQL connection has other databases.');
  if (typeof database !== 'string' || Buffer.byteLength(database) > MAX_DATABASE_NAME || database.includes('\0')) {
    return fail(400, 'Give a valid database name.');
  }
  return { ok: true, value: { ...connection.settings, database } };
}

/**
 * Schemas, tables, views and functions of a connection, for the tree; for
 * PostgreSQL also the names of the other databases on the server.
 *
 * @param {string} id
 * @param {unknown} password
 * @param {unknown} [database] - Another database of a PostgreSQL server.
 */
export async function loadSchema(id, password, database) {
  const connection = await getSqlConnection(id);
  if (!connection) return fail(404, 'Connection not found.');
  const settings = settingsFor(connection, database);
  if (!settings.ok) return settings;
  const result = await runOnConnection(
    connection,
    password,
    (pw) => postgresSchema(settings.value, pw, QUERY_TIMEOUT_MS),
    { op: 'schema' },
  );
  return { ok: true, result };
}

/**
 * Run one statement on a connection.
 *
 * @param {string} id
 * @param {{ sql?: unknown, limit?: unknown, confirmWrite?: unknown, password?: unknown, database?: unknown }} request
 *   `database` runs it on another database of a PostgreSQL server.
 * @param {{ name: string, identity: string }} actor - Who asked, for the log of confirmed writes.
 */
export async function runQuery(id, { sql, limit, confirmWrite, password, database }, actor) {
  const connection = await getSqlConnection(id);
  if (!connection) return fail(404, 'Connection not found.');
  const settings = settingsFor(connection, database);
  if (!settings.ok) return settings;
  if (typeof sql !== 'string' || !sql.trim()) return fail(400, 'There is no statement to run.');
  if (sql.length > MAX_SQL_LENGTH) return fail(400, 'The statement is too long.');
  const rowLimit = limit === undefined ? DEFAULT_ROW_LIMIT : Number(limit);
  if (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > MAX_ROW_LIMIT) {
    return fail(400, `The row limit must be a number from 1 to ${MAX_ROW_LIMIT}.`);
  }
  const options = { sql, limit: rowLimit, confirmWrite: confirmWrite === true, readOnly: connection.readOnly };

  let result = await runOnConnection(
    connection,
    password,
    (pw) => queryPostgres(settings.value, pw, { ...options, timeoutMs: QUERY_TIMEOUT_MS }),
    { op: 'query', ...options },
  );
  if (result.status === 'readonly') {
    result = {
      status: 'error',
      error:
        'This statement changes data, and the connection is read only. Turn off Read only in its settings to run it.',
    };
  }
  if (result.status === 'ok' && options.confirmWrite) {
    logger.info(
      `[SQL] ${actor.name} (${actor.identity}) ran ${result.command || 'a statement'} on "${sanitizeForLog(connection.name)}"` +
        (connection.type === 'postgres' ? `, database "${sanitizeForLog(settings.value.database)}"` : ''),
    );
  }
  return { ok: true, result };
}

/** Columns a primary key may have in a cell edit. */
const MAX_KEY_COLUMNS = 32;

/**
 * Whether a request names a schema, table or column.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
function isIdentifier(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 128 && !name.includes('\0');
}

/**
 * Whether a request carries a value as the result grid got it.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isCellValue(value) {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Change one cell of a query result, the Enter of an edit in the grid. The
 * result's `editable` names the table, the column and the primary key
 * columns of the row; the client sends their values and the value the cell
 * showed. The driver changes the cell only when that row holds exactly that
 * value still, and only when the new text fits the column's type; a cell
 * that held a JSON object or array takes valid JSON only.
 *
 * @param {string} id
 * @param {{ schema?: unknown, table?: unknown, column?: unknown, key?: unknown, shown?: unknown,
 *   value?: unknown, password?: unknown, database?: unknown }} request - `key` is
 *   `[{ column, value }]`; `database` names another database of a PostgreSQL server.
 * @param {{ name: string, identity: string }} actor - Who asked, for the log.
 * @returns {Promise<{ ok: true, result: object } | { ok: false, status: number, error: string }>} The result
 *   is `{ status: 'ok', value }` with the value the table holds now, `error` or `password`.
 */
export async function updateCell(id, { schema, table, column, key, shown, value, password, database }, actor) {
  const connection = await getSqlConnection(id);
  if (!connection) return fail(404, 'Connection not found.');
  const settings = settingsFor(connection, database);
  if (!settings.ok) return settings;
  if (![schema, table, column].every(isIdentifier)) return fail(400, 'Name the schema, table and column of the cell.');
  const validKey =
    Array.isArray(key) &&
    key.length > 0 &&
    key.length <= MAX_KEY_COLUMNS &&
    key.every((part) => isIdentifier(part?.column) && isCellValue(part.value));
  if (!validKey) return fail(400, 'Give the primary key of the row.');
  if (!isCellValue(shown)) return fail(400, 'Give the value the cell showed.');
  if (typeof value !== 'string' || value.length > MAX_SQL_LENGTH) return fail(400, 'Give the new value as text.');

  if (connection.readOnly) {
    return {
      ok: true,
      result: {
        status: 'error',
        error: 'The connection is read only. Turn off Read only in its settings to edit cells.',
      },
    };
  }
  const invalidJson = jsonProblem(shown, value);
  if (invalidJson) return { ok: true, result: { status: 'error', error: invalidJson } };

  const edit = {
    schema,
    table,
    column,
    key: key.map((part) => ({ column: part.column, value: part.value })),
    shown,
    value,
  };
  const result = await runOnConnection(
    connection,
    password,
    (pw) => updateCellPostgres(settings.value, pw, { ...edit, timeoutMs: QUERY_TIMEOUT_MS }),
    { op: 'update', ...edit },
  );
  if (result.status === 'ok') {
    logger.info(
      `[SQL] ${actor.name} (${actor.identity}) changed column "${sanitizeForLog(column)}" of ` +
        `"${sanitizeForLog(schema)}"."${sanitizeForLog(table)}" on "${sanitizeForLog(connection.name)}"` +
        (connection.type === 'postgres' ? `, database "${sanitizeForLog(settings.value.database)}"` : ''),
    );
  }
  return { ok: true, result };
}

/**
 * SQLite files Hawkeye knows about: those in the shared paths of every
 * deployment, and its own database while Hawkeye runs on SQLite.
 *
 * @returns {Promise<{ path: string, size: number, modifiedAt: number, source: string }[]>}
 */
export async function listSqliteSuggestions() {
  const found = new Map();

  /**
   * Add `target` when it is a SQLite file, or search it when it is a folder.
   *
   * @param {string} target
   * @param {string} source
   * @param {number} depth
   */
  const visit = async (target, source, depth) => {
    let stat;
    try {
      stat = await fsp.stat(target);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      if (depth >= SUGGESTION_DEPTH) return;
      const names = await fsp.readdir(target).catch(() => []);
      for (const name of names.slice(0, 200)) await visit(path.join(target, name), source, depth + 1);
      return;
    }
    if (stat.isFile() && !found.has(target) && (await isSqliteFile(target).catch(() => false))) {
      found.set(target, { path: target, size: stat.size, modifiedAt: Math.round(stat.mtimeMs), source });
    }
  };

  for (const deployment of await getAllDeployments()) {
    for (const shared of deployment.shared_paths ?? []) {
      await visit(path.join(sharedDir(deployment.deploy_path), shared), deployment.pm2_name, 0);
    }
  }
  if (getDb().dialect === 'sqlite' && config.SQLITE_DB_PATH !== ':memory:') {
    await visit(path.resolve(config.SQLITE_DB_PATH), 'Hawkeye', 0);
  }
  return [...found.values()];
}

/**
 * Folders and SQLite files of a folder on this machine, for the file picker
 * of a SQLite connection. Without `dir` it starts in the deploy folder, or
 * the home folder when there is none.
 *
 * @param {unknown} dir
 */
export async function browseDirectory(dir) {
  let target;
  if (dir === undefined || dir === '') {
    target = (await fsp.stat(config.DEPLOY_BASE_DIR).catch(() => null))?.isDirectory()
      ? config.DEPLOY_BASE_DIR
      : os.homedir();
  } else if (typeof dir === 'string' && path.isAbsolute(dir)) {
    target = path.resolve(dir);
  } else {
    return fail(400, 'Give an absolute folder path.');
  }

  let dirents;
  try {
    dirents = await fsp.readdir(target, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return fail(404, `There is no folder at ${target}.`);
    if (error.code === 'ENOTDIR') return fail(400, `${target} is not a folder.`);
    if (error.code === 'EACCES' || error.code === 'EPERM') return fail(403, `Hawkeye may not read ${target}.`);
    throw error;
  }

  const entries = await Promise.all(
    dirents.slice(0, MAX_DIR_ENTRIES).map(async (dirent) => {
      const full = path.join(target, dirent.name);
      // A link counts as what it points to.
      const stat = dirent.isSymbolicLink() ? await fsp.stat(full).catch(() => null) : dirent;
      if (!stat) return null;
      if (stat.isDirectory()) return { name: dirent.name, path: full, kind: 'dir' };
      if (stat.isFile() && (await isSqliteFile(full).catch(() => false))) {
        const { size } = await fsp.stat(full);
        return { name: dirent.name, path: full, kind: 'sqlite', size };
      }
      return null;
    }),
  );
  const listed = entries
    .filter(Boolean)
    .sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) : a.kind === 'dir' ? -1 : 1,
    );
  const parent = path.dirname(target);
  return {
    ok: true,
    dir: target,
    parent: parent === target ? null : parent,
    entries: listed,
    truncated: dirents.length > MAX_DIR_ENTRIES,
  };
}

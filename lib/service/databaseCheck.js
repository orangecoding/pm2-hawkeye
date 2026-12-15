/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Step 2 of the database migration assistant: look at a target and answer a
 * checklist. Nothing is created or changed on the target. Problems with the
 * target are items of the answer, never exceptions, and no item carries the
 * password or a raw driver message: details are built from the SQLSTATE and
 * from wording of our own.
 */

import fs from 'node:fs';
import path from 'node:path';
import { defaultSslMode, isLocalHost } from './databaseConfig.js';
import { createPostgresAdapter, isDatabaseUnavailable, pgSslConfig } from '../storage/postgresAdapter.js';

/** @typedef {import('../storage/postgresAdapter.js').PgSettings} PgSettings */
/** @typedef {{ id: 'reach'|'version'|'tls'|'database'|'role'|'file'|'space', status: 'ok'|'warning'|'error', title: string, detail: string }} CheckItem */
/** @typedef {{ items: CheckItem[], canContinue: boolean, plan: { createDatabase: boolean, offerRole: boolean } }} CheckResult */

/** Oldest PostgreSQL major version Hawkeye runs on, as `server_version_num`. */
const MIN_VERSION_NUM = 140000;

/** SQLSTATEs of a refused login. */
const LOGIN_REFUSED = new Set(['28P01', '28000']);

/** SQLSTATE of a database that does not exist. */
const MISSING_DATABASE = '3D000';

/** The TLS modes a target may use. */
const SSL_MODES = ['disable', 'require', 'verify-full'];

/** Database names and users Hawkeye creates match this. */
const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** How many table names the "database has tables" item lists. */
const NAMED_TABLES = 3;

/**
 * Validate the body of a PostgreSQL check and fill the defaults.
 *
 * @param {any} body - `{ host, port?, database?, user, password, sslMode?, caFile? }`.
 * @returns {PgSettings | string} The settings, or the 400 message.
 */
export function validatePgInput(body) {
  if (!body || typeof body !== 'object') return 'The request needs a PostgreSQL target.';
  const host = typeof body.host === 'string' ? body.host.trim() : '';
  if (!host) return 'The host is missing.';

  let port = 5432;
  if (body.port !== undefined && body.port !== null && body.port !== '') {
    port = typeof body.port === 'string' && /^\d+$/.test(body.port) ? Number(body.port) : body.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'The port must be a number from 1 to 65535.';
  }

  const database = body.database === undefined || body.database === '' ? 'hawkeye' : body.database;
  if (typeof database !== 'string' || !DATABASE_NAME.test(database)) {
    return 'The database name may only hold lowercase letters, digits and underscores, and must not start with a digit.';
  }

  const user = typeof body.user === 'string' ? body.user.trim() : '';
  if (!user) return 'The user is missing.';

  const password = body.password === undefined || body.password === null ? '' : body.password;
  if (typeof password !== 'string') return 'The password must be text.';

  const sslMode = body.sslMode === undefined || body.sslMode === '' ? defaultSslMode(host) : body.sslMode;
  if (!SSL_MODES.includes(sslMode)) return 'The TLS mode must be disable, require or verify-full.';

  const caFile = typeof body.caFile === 'string' && body.caFile.trim() ? body.caFile.trim() : null;
  if (sslMode === 'verify-full' && !caFile) return 'verify-full needs the path of the CA file.';

  return { host, port, database, user, password, sslMode, caFile };
}

/**
 * Whether no item is an error.
 *
 * @param {CheckItem[]} items
 * @returns {boolean}
 */
function noErrors(items) {
  return items.every((entry) => entry.status !== 'error');
}

/**
 * The SQLSTATE of a driver error, or an empty string.
 *
 * @param {any} err
 * @returns {string}
 */
function sqlState(err) {
  return typeof err?.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : '';
}

/**
 * Wording for a connection that failed, without any driver message (which can
 * hold the connection string).
 *
 * @param {PgSettings} settings
 * @param {any} err - A `DatabaseUnavailableError` or the error behind it.
 * @returns {CheckItem}
 */
function unreachable(settings, err) {
  const cause = err?.cause ?? err;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  const message = typeof cause?.message === 'string' ? cause.message : '';
  const where = `${settings.host}:${settings.port}`;
  let detail = `Nothing answered at ${where}. Check host and port, and that the server accepts connections from here.`;
  if (code === 'ECONNREFUSED')
    detail = `The server at ${where} refused the connection. Is PostgreSQL running on that port?`;
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    detail = `The host name ${settings.host} could not be resolved.`;
  else if (code === 'ETIMEDOUT' || /^timeout exceeded/.test(message)) {
    detail = `${where} did not answer within 10 seconds. A firewall may be in the way.`;
  }
  return { id: 'reach', status: 'error', title: 'Server not reachable', detail };
}

/**
 * Wording for a failure that is neither an unreachable server nor a missing
 * database: a refused login, a certificate that does not verify, anything else.
 *
 * @param {PgSettings} settings
 * @param {any} err
 * @returns {CheckItem}
 */
function connectFailure(settings, err) {
  const state = sqlState(err);
  if (/does not support SSL/i.test(String(err?.message ?? ''))) {
    return {
      id: 'tls',
      status: 'error',
      title: 'The server does not support TLS',
      detail: 'The server does not support TLS. Set the TLS mode to disable, or turn TLS on in the server.',
    };
  }
  if (LOGIN_REFUSED.has(state)) {
    return {
      id: 'reach',
      status: 'error',
      title: 'Login refused.',
      detail: `The server did not accept the user ${settings.user} with this password, or does not allow it from this host.`,
    };
  }
  const code = typeof err?.code === 'string' ? err.code : '';
  if (/CERT|SELF_SIGNED|ERR_TLS|HOSTNAME_MISMATCH/.test(code)) {
    return {
      id: 'tls',
      status: 'error',
      title: 'Certificate not accepted',
      detail:
        'The server certificate does not verify against the CA file and host name. Check the CA file and the host.',
    };
  }
  return {
    id: 'reach',
    status: 'error',
    title: 'Connection failed',
    detail: state ? `The server refused the connection (SQLSTATE ${state}).` : 'The connection could not be opened.',
  };
}

/**
 * The TLS item for a connection that was opened.
 *
 * @param {PgSettings} settings
 * @param {boolean} encrypted - What the server reports for this very session.
 * @returns {CheckItem}
 */
export function tlsItem(settings, encrypted) {
  if (settings.sslMode === 'verify-full') {
    return {
      id: 'tls',
      status: 'ok',
      title: 'Encrypted, certificate verified',
      detail: 'The certificate of the server was checked against the CA file and the host name.',
    };
  }
  if (settings.sslMode === 'require') {
    return {
      id: 'tls',
      status: 'warning',
      title: 'Encrypted, certificate not checked',
      detail:
        "require encrypts the connection but trusts any certificate. verify-full with the server's CA file rules out a man in the middle.",
    };
  }
  if (encrypted || isLocalHost(settings.host)) {
    return {
      id: 'tls',
      status: 'ok',
      title: encrypted ? 'Encrypted' : 'Not encrypted, local host',
      detail: encrypted ? 'The connection uses TLS.' : 'The server is on this machine, so nothing crosses a network.',
    };
  }
  return {
    id: 'tls',
    status: 'warning',
    title: 'Not encrypted',
    detail: 'The host is not local and TLS is off, so the password and all data cross the network in plain text.',
  };
}

/**
 * The version item.
 *
 * @param {number} num - `server_version_num`.
 * @param {string} text - `server_version`.
 * @returns {CheckItem}
 */
function versionItem(num, text) {
  const version = String(text).split(' ')[0];
  if (num < MIN_VERSION_NUM) {
    return {
      id: 'version',
      status: 'error',
      title: `PostgreSQL ${version}`,
      detail: `PostgreSQL 14 or newer is needed, this server runs ${version}.`,
    };
  }
  return { id: 'version', status: 'ok', title: `PostgreSQL ${version}`, detail: 'Hawkeye needs 14 or newer.' };
}

/**
 * The role item and whether the assistant offers a dedicated user.
 *
 * @param {string} user
 * @param {{ rolsuper: boolean, rolcreaterole: boolean } | undefined} rights
 * @returns {{ item: CheckItem, offerRole: boolean }}
 */
function roleItem(user, rights) {
  if (rights?.rolsuper) {
    return {
      offerRole: true,
      item: {
        id: 'role',
        status: 'warning',
        title: `“${user}” is a superuser`,
        detail: 'Hawkeye should not keep a login that may do everything on this server.',
      },
    };
  }
  if (rights?.rolcreaterole) {
    return {
      offerRole: true,
      item: {
        id: 'role',
        status: 'ok',
        title: `“${user}” may create users`,
        detail: 'Hawkeye can create a dedicated user for itself.',
      },
    };
  }
  return {
    offerRole: false,
    item: {
      id: 'role',
      status: 'ok',
      title: `“${user}” is a regular login`,
      detail: 'Hawkeye stores this login as it is.',
    },
  };
}

/**
 * Open a connection, always returning instead of throwing.
 *
 * @param {PgSettings} settings
 * @returns {Promise<{ db: import('../storage/sqliteAdapter.js').DbAdapter } | { err: any }>}
 */
async function tryConnect(settings) {
  try {
    return { db: await createPostgresAdapter(settings, { max: 1 }) };
  } catch (err) {
    return { err };
  }
}

/**
 * Read the rights of the current login.
 *
 * @param {import('../storage/sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<{ rolsuper: boolean, rolcreatedb: boolean, rolcreaterole: boolean } | undefined>}
 */
function readRights(db) {
  return db.get('SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user');
}

/**
 * The database item for a database that exists.
 *
 * @param {string} name
 * @param {string[]} tables - Base tables of the current schema.
 * @returns {CheckItem}
 */
function existingDatabaseItem(name, tables) {
  if (!tables.length) {
    return {
      id: 'database',
      status: 'ok',
      title: `Database “${name}” exists and is empty`,
      detail: 'Hawkeye will fill it.',
    };
  }
  const named = tables.slice(0, NAMED_TABLES).join(', ');
  const rest = tables.length > NAMED_TABLES ? ` and ${tables.length - NAMED_TABLES} more` : '';
  return {
    id: 'database',
    status: 'error',
    title: `Database “${name}” already has tables`,
    detail: `It holds ${named}${rest}. Hawkeye only migrates into an empty database.`,
  };
}

/**
 * Check a PostgreSQL target. Creates nothing. Every connection it opens is
 * closed again, also on an error.
 *
 * @param {PgSettings} settings
 * @returns {Promise<CheckResult>}
 */
export async function checkPostgresTarget(settings) {
  /** @type {CheckItem[]} */
  const items = [];
  const plan = { createDatabase: false, offerRole: false };
  const done = () => ({ items, canContinue: noErrors(items), plan });

  try {
    pgSslConfig(settings.sslMode, settings.caFile);
  } catch {
    items.push(
      { id: 'reach', status: 'error', title: 'Not tried', detail: 'The TLS settings need to be fixed first.' },
      {
        id: 'tls',
        status: 'error',
        title: 'TLS settings unusable',
        detail: 'The TLS mode is unknown, or the CA file could not be read. Check the path and its permissions.',
      },
    );
    return done();
  }

  const started = Date.now();
  const first = await tryConnect(settings);

  if ('db' in first) {
    const db = first.db;
    try {
      items.push({
        id: 'reach',
        status: 'ok',
        title: 'Reachable, login accepted',
        detail: `Connected in ${Date.now() - started} ms.`,
      });
      const version = await db.get(
        "SELECT current_setting('server_version_num')::int AS num, current_setting('server_version') AS text",
      );
      items.push(versionItem(version.num, version.text));
      const ssl = await db.get('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
      items.push(tlsItem(settings, Boolean(ssl?.ssl)));
      const tables = await db.all(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name",
      );
      items.push(
        existingDatabaseItem(
          settings.database,
          tables.map((row) => row.name),
        ),
      );
      const role = roleItem(settings.user, await readRights(db));
      items.push(role.item);
      plan.offerRole = role.offerRole;
    } catch {
      items.push({
        id: 'reach',
        status: 'error',
        title: 'Check interrupted',
        detail: 'The server dropped the connection or refused a query while it was checked.',
      });
    } finally {
      await db.close().catch(() => {});
    }
    return done();
  }

  if (isDatabaseUnavailable(first.err)) {
    items.push(unreachable(settings, first.err));
    return done();
  }
  if (sqlState(first.err) !== MISSING_DATABASE) {
    const failure = connectFailure(settings, first.err);
    items.push(failure);
    if (failure.id === 'tls') {
      items.unshift({ id: 'reach', status: 'ok', title: 'Server answered', detail: 'The TLS handshake failed.' });
    }
    return done();
  }

  // The database is missing: ask the maintenance database what this login may do.
  const second = await tryConnect({ ...settings, database: 'postgres' });
  if ('err' in second) {
    if (isDatabaseUnavailable(second.err)) {
      items.push(unreachable(settings, second.err));
      return done();
    }
    items.push(
      {
        id: 'reach',
        status: 'ok',
        title: 'Server answered',
        detail: `The database ${settings.database} does not exist, so the login could not be tried on it.`,
      },
      {
        id: 'database',
        status: 'error',
        title: `Database “${settings.database}” does not exist`,
        detail:
          'This login cannot open the maintenance database “postgres” either, so Hawkeye cannot tell whether it may create the database. Create it first, or use another login.',
      },
    );
    return done();
  }

  const db = second.db;
  try {
    items.push({
      id: 'reach',
      status: 'ok',
      title: 'Reachable, login accepted',
      detail: `Connected in ${Date.now() - started} ms.`,
    });
    const version = await db.get(
      "SELECT current_setting('server_version_num')::int AS num, current_setting('server_version') AS text",
    );
    items.push(versionItem(version.num, version.text));
    const ssl = await db.get('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    items.push(tlsItem(settings, Boolean(ssl?.ssl)));
    const rights = await readRights(db);
    if (rights?.rolsuper || rights?.rolcreatedb) {
      plan.createDatabase = true;
      items.push({
        id: 'database',
        status: 'ok',
        title: `Database “${settings.database}” does not exist yet`,
        detail: 'This login may create it, so Hawkeye will.',
      });
    } else {
      items.push({
        id: 'database',
        status: 'error',
        title: `Database “${settings.database}” does not exist`,
        detail: 'This login may not create databases. Create it first, or use a login with the CREATEDB right.',
      });
    }
    const role = roleItem(settings.user, rights);
    items.push(role.item);
    plan.offerRole = role.offerRole;
  } catch {
    items.push({
      id: 'reach',
      status: 'error',
      title: 'Check interrupted',
      detail: 'The server dropped the connection or refused a query while it was checked.',
    });
  } finally {
    await db.close().catch(() => {});
  }
  return done();
}

/**
 * Format a byte count for a sentence.
 *
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/**
 * Check a SQLite target: absolute path, writable folder, no file or an empty
 * one, and room for the data. Creates nothing.
 *
 * @param {string} file - Path of the database file.
 * @param {number} sourceBytes - Size of the database that will be copied.
 * @returns {Promise<CheckResult>}
 */
export async function checkSqliteTarget(file, sourceBytes) {
  /** @type {CheckItem[]} */
  const items = [];
  const plan = { createDatabase: false, offerRole: false };
  const done = () => ({ items, canContinue: noErrors(items), plan });
  /**
   * @param {string} title
   * @param {string} detail
   * @returns {CheckItem}
   */
  const fileError = (title, detail) => ({ id: 'file', status: 'error', title, detail });

  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    items.push(fileError('The path must be absolute', 'Use a full path such as /var/lib/hawkeye/pm2-hawkeye.db.'));
    return done();
  }
  const folder = path.dirname(file);
  try {
    if (!fs.statSync(folder).isDirectory()) throw new Error('not a folder');
    await fs.promises.access(folder, fs.constants.W_OK);
  } catch {
    items.push(
      fileError('The folder cannot be written', `Hawkeye cannot write to ${folder}. It must exist and be writable.`),
    );
    return done();
  }
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 0) {
      items.push(
        fileError(
          'The file already exists',
          `${file} is not empty. Pick a path where no file exists, or an empty one.`,
        ),
      );
      return done();
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      items.push(fileError('The file cannot be read', `${file} could not be examined.`));
      return done();
    }
  }
  items.push({
    id: 'file',
    status: 'ok',
    title: 'Folder writable, file free',
    detail: `Hawkeye will create ${file}.`,
  });

  try {
    const fsStat = await fs.promises.statfs(folder);
    const free = fsStat.bavail * fsStat.bsize;
    if (free < sourceBytes) {
      items.push({
        id: 'space',
        status: 'error',
        title: 'Not enough free disk space',
        detail: `The copy needs ${formatBytes(sourceBytes)}, the folder has ${formatBytes(free)} free.`,
      });
    } else {
      items.push({
        id: 'space',
        status: 'ok',
        title: 'Enough free disk space',
        detail: `The copy needs ${formatBytes(sourceBytes)}, the folder has ${formatBytes(free)} free.`,
      });
    }
  } catch {
    items.push({
      id: 'space',
      status: 'warning',
      title: 'Free disk space unknown',
      detail: `The copy needs ${formatBytes(sourceBytes)}. The free space of the folder could not be read.`,
    });
  }
  return done();
}

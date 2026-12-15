/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The database keys of Hawkeye's .env: which client stores the data and how to
 * reach it. Read at call time with the precedence of `config.js` (the real
 * environment wins over the file), so the migration assistant sees a change
 * it wrote without a restart.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHawkeyeEnv } from './hawkeyeEnv.js';

/** @typedef {import('../storage/postgresAdapter.js').PgSettings} PgSettings */
/** @typedef {{ client: 'sqlite'|'postgres', previousClient: 'sqlite'|'postgres'|null, sqlitePath: string, pg: PgSettings|null }} DbConfig */

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The six PostgreSQL keys of the .env file. */
export const PG_ENV_KEYS = Object.freeze(
  new Set(['PG_HOST', 'PG_PORT', 'PG_DATABASE', 'PG_USER', 'PG_PASSWORD', 'PG_SSLMODE', 'PG_SSL_CA']),
);

/** Every database key of the .env file. Backups and the General page leave them alone. */
export const DB_ENV_KEYS = Object.freeze(
  new Set(['DB_CLIENT', 'DB_PREVIOUS_CLIENT', 'SQLITE_DB_PATH', ...PG_ENV_KEYS]),
);

const SSL_MODES = ['disable', 'require', 'verify-full'];

/**
 * Resolve the SQLite file: a directory (no `.db` extension) gets
 * `pm2-hawkeye.db` appended, a relative path resolves against the project
 * root so the database does not move with the working directory.
 *
 * @param {string|undefined} raw - The value of SQLITE_DB_PATH.
 * @returns {string}
 */
export function resolveSqlitePath(raw) {
  const resolved = path.resolve(PROJECT_ROOT, raw || 'data');
  return resolved.endsWith('.db') ? resolved : path.join(resolved, 'pm2-hawkeye.db');
}

/**
 * Whether a PostgreSQL host is this machine: `localhost`, a loopback address
 * or a socket directory.
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isLocalHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || String(host).startsWith('/');
}

/**
 * The TLS mode used when PG_SSLMODE is not set: off on this machine, on
 * (without certificate check) for any other host.
 *
 * @param {string} host
 * @returns {'disable'|'require'}
 */
export function defaultSslMode(host) {
  return isLocalHost(host) ? 'disable' : 'require';
}

/**
 * The .env entries for a set of PostgreSQL settings, ready for `writeHawkeyeEnv`.
 * An unset CA file becomes an empty string.
 *
 * @param {PgSettings} settings
 * @returns {Record<string, string>}
 */
export function pgEnvValues(settings) {
  return {
    PG_HOST: settings.host,
    PG_PORT: String(settings.port),
    PG_DATABASE: settings.database,
    PG_USER: settings.user,
    PG_PASSWORD: settings.password ?? '',
    PG_SSLMODE: settings.sslMode,
    PG_SSL_CA: settings.caFile ?? '',
  };
}

/**
 * @param {string|undefined} value
 * @returns {'sqlite'|'postgres'|null}
 */
function previousClientOf(value) {
  return value === 'sqlite' || value === 'postgres' ? value : null;
}

/**
 * Read the database configuration. A value that cannot be right throws: a
 * typo in PG_SSLMODE must never turn TLS off quietly. The PG_* keys are read
 * and checked only while PostgreSQL is in use or the source of a pending
 * migration (DB_CLIENT or DB_PREVIOUS_CLIENT is postgres): keys left over on
 * an SQLite install never stop a start.
 *
 * @param {Record<string, string|undefined>} [env] - Defaults to the .env file overlaid by the real environment.
 * @returns {DbConfig} `pg` is null while neither client is PostgreSQL.
 * @throws {Error} For an unknown DB_CLIENT, or, while PostgreSQL is in use, an unknown PG_SSLMODE or a PG_PORT that is no port.
 */
export function readDbConfig(env = { ...readHawkeyeEnv(), ...process.env }) {
  const client = env.DB_CLIENT || 'sqlite';
  if (client !== 'sqlite' && client !== 'postgres') throw new Error('DB_CLIENT must be sqlite or postgres.');
  const previousClient = previousClientOf(env.DB_PREVIOUS_CLIENT);

  /** @type {PgSettings|null} */
  let pg = null;
  if (client === 'postgres' || previousClient === 'postgres') {
    const host = env.PG_HOST ?? '';
    const sslMode = env.PG_SSLMODE || defaultSslMode(host);
    if (!SSL_MODES.includes(sslMode)) throw new Error('PG_SSLMODE must be disable, require or verify-full.');
    let port = 5432;
    if (env.PG_PORT) {
      port = /^\d+$/.test(env.PG_PORT) ? Number(env.PG_PORT) : NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PG_PORT must be a port number.');
    }
    pg = {
      host,
      port,
      database: env.PG_DATABASE ?? '',
      user: env.PG_USER ?? '',
      password: env.PG_PASSWORD ?? '',
      sslMode,
      caFile: env.PG_SSL_CA || null,
    };
  }

  return {
    client,
    previousClient,
    sqlitePath: resolveSqlitePath(env.SQLITE_DB_PATH),
    pg,
  };
}

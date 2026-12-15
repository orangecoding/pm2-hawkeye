/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * PostgreSQL implementation of the `DbAdapter` interface (see sqliteAdapter.js).
 *
 * Storage code is written with `?` placeholders; they are turned into `$1..$n`
 * before a statement goes to the server. `pg` returns BIGINT as a string by
 * default, so the pool carries its own type parsers (int8 as Number, which is
 * safe for epoch milliseconds and row counts).
 *
 * A server that cannot be reached, or a connection that drops, surfaces as
 * `DatabaseUnavailableError` (HTTP status 503). The pool reconnects on its
 * own, so the next call after the server is back works again.
 *
 * @typedef {{ host: string, port: number, database: string, user: string, password: string, sslMode: 'disable'|'require'|'verify-full', caFile: string|null }} PgSettings
 */

import fs from 'node:fs';
import pg from 'pg';
import logger from '../service/logger.js';

const INT8_OID = 20;

/** Network error codes of a server that cannot be reached. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);

/** SQLSTATEs of a server that is shutting down or not accepting connections yet. */
const SHUTDOWN_STATES = new Set(['57P01', '57P02', '57P03']);

/**
 * Messages `pg` and `pg-pool` use, without a code, for a connection that
 * timed out or ended.
 */
const CONNECTION_MESSAGES = [
  /^Connection terminated/,
  /^timeout exceeded when trying to connect/,
  /^Client has encountered a connection error/,
];

/** Raised when the database server cannot be reached or the connection dropped. */
export class DatabaseUnavailableError extends Error {
  /**
   * @param {Error} [cause] - The connection failure, kept for the log.
   */
  constructor(cause) {
    super('Database not reachable', { cause });
    this.name = 'DatabaseUnavailableError';
    /** HTTP status of a request that failed on it. */
    this.status = 503;
  }
}

/**
 * Whether an error says the database server cannot be reached. Every
 * connection failure of `pg` leaves this adapter as `DatabaseUnavailableError`,
 * so that is all this checks: a raw `ECONNREFUSED` elsewhere (the PM2 daemon,
 * a webhook) must never pass for the database.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isDatabaseUnavailable(err) {
  return err instanceof DatabaseUnavailableError;
}

/**
 * Whether a raw error of `pg` is a connection failure: network errors,
 * SQLSTATE class 08 and 53 (too many connections, say), 57P01 to 57P03, an AggregateError of such, and the
 * code-less timeouts and disconnects of `pg`. A refused login or a missing
 * database is none. Only for errors that come out of `pg` in this file.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isConnectionFailure(err) {
  if (!err || typeof err !== 'object') return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (NETWORK_CODES.has(code) || SHUTDOWN_STATES.has(code)) return true;
  if (/^08[0-9A-Z]{3}$/.test(code)) return true;
  // Class 53, insufficient resources: too many connections (53300) is over when others close.
  if (/^53[0-9A-Z]{3}$/.test(code)) return true;
  if (Array.isArray(err.errors) && err.errors.some((inner) => isConnectionFailure(inner))) return true;
  return typeof err.message === 'string' && CONNECTION_MESSAGES.some((pattern) => pattern.test(err.message));
}

/**
 * Turn a connection failure of `pg` into `DatabaseUnavailableError` and
 * leave every other error as it is.
 *
 * @param {Error} err
 * @returns {Error}
 */
function asDbError(err) {
  return !(err instanceof DatabaseUnavailableError) && isConnectionFailure(err)
    ? new DatabaseUnavailableError(err)
    : err;
}

/**
 * Run a query or connection step and rethrow a connection failure as
 * `DatabaseUnavailableError`.
 *
 * @template T
 * @param {() => Promise<T>} step
 * @returns {Promise<T>}
 */
async function guarded(step) {
  try {
    return await step();
  } catch (err) {
    throw asDbError(err);
  }
}

/**
 * Per-pool type parsers: int8 as Number, everything else as `pg` does.
 * Not `pg.types.setTypeParser`, which would change the SQL Explorer too.
 */
const TYPES = {
  /**
   * @param {number} oid
   * @param {string} [format]
   * @returns {(value: any) => any}
   */
  getTypeParser(oid, format) {
    if (oid === INT8_OID) return Number;
    return pg.types.getTypeParser(oid, format);
  },
};

/**
 * Replace every `?` outside a single-quoted literal with `$1..$n`.
 * A doubled quote inside a literal (`''`) toggles twice and stays inside.
 *
 * @param {string} sql
 * @returns {string}
 */
export function toPgPlaceholders(sql) {
  let out = '';
  let n = 0;
  let inLiteral = false;
  for (const ch of sql) {
    if (ch === "'") inLiteral = !inLiteral;
    if (ch === '?' && !inLiteral) out += `$${++n}`;
    else out += ch;
  }
  return out;
}

/**
 * The `ssl` option of a pool for a `PG_SSLMODE`. An unknown mode throws: a
 * typo must never turn TLS off quietly.
 *
 * @param {'disable'|'require'|'verify-full'|string} mode
 * @param {string|null} caFile - Path of a CA certificate, only read for `verify-full`.
 * @returns {false | { rejectUnauthorized: boolean, ca?: string }}
 * @throws {Error} For any other mode.
 */
export function pgSslConfig(mode, caFile) {
  if (mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') {
    const config = { rejectUnauthorized: true };
    if (caFile) config.ca = fs.readFileSync(caFile, 'utf8');
    return config;
  }
  throw new Error('PG_SSLMODE must be disable, require or verify-full.');
}

/**
 * Build the query methods on top of anything with a `query(text, values)`.
 * A connection failure of any query becomes `DatabaseUnavailableError`.
 *
 * @param {{ query: (text: string, values?: any[]) => Promise<import('pg').QueryResult> }} target - Pool or client.
 * @param {(fn: Function) => Promise<*>} transaction - Implementation of `transaction`.
 * @param {() => Promise<void>} close
 * @returns {import('./sqliteAdapter.js').DbAdapter}
 */
function build(target, transaction, close) {
  /**
   * @param {string} text
   * @param {any[]} [values]
   * @returns {Promise<import('pg').QueryResult>}
   */
  const query = (text, values) => guarded(() => target.query(text, values));
  return {
    dialect: 'postgres',
    async get(sql, params = []) {
      const result = await query(toPgPlaceholders(sql), params);
      return result.rows[0];
    },
    async all(sql, params = []) {
      const result = await query(toPgPlaceholders(sql), params);
      return result.rows;
    },
    async run(sql, params = []) {
      const result = await query(toPgPlaceholders(sql), params);
      return { changes: result.rowCount ?? 0, rows: result.rows };
    },
    async exec(sql) {
      await query(sql);
    },
    transaction,
    close,
  };
}

/**
 * Open a pool, prove the login with one connection and wrap it in the
 * `DbAdapter` interface.
 *
 * Every connection carries an `error` listener while it is in use, as the
 * pool's own listener does while it is idle: a connection the server ends
 * would otherwise crash the process. Its next query fails with
 * `DatabaseUnavailableError`, and the pool replaces it.
 *
 * @param {PgSettings} settings
 * @param {{ max?: number }} [options] - Pool size, default 5.
 * @returns {Promise<import('./sqliteAdapter.js').DbAdapter>}
 * @throws {DatabaseUnavailableError} When the server cannot be reached.
 * @throws {Error} For anything else: an unknown TLS mode, a refused login (28P01), a missing database (3D000).
 */
export async function createPostgresAdapter(settings, { max = 5 } = {}) {
  const pool = new pg.Pool({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    password: settings.password,
    ssl: pgSslConfig(settings.sslMode, settings.caFile),
    application_name: 'pm2-hawkeye',
    connectionTimeoutMillis: 10_000,
    max,
    types: TYPES,
  });
  // An error on an idle client would crash the process without a listener.
  pool.on('error', (err) => {
    logger.error(`[DB] PostgreSQL pool error: ${err.message}`);
  });

  try {
    const probe = await guarded(() => pool.connect());
    probe.release();
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }

  /**
   * `transaction` of the adapter handed to a transaction callback: no nesting.
   *
   * @returns {Promise<never>}
   */
  const nested = async () => {
    throw new Error('Nested transactions are not supported');
  };

  return build(
    pool,
    async (fn) => {
      const client = await guarded(() => pool.connect());
      /** The error the connection reported while it was checked out, if any. */
      let lost = null;
      /** @param {Error} err */
      const onError = (err) => {
        lost = err;
        logger.warn(`[DB] PostgreSQL connection lost during a transaction: ${err.message}`);
      };
      client.on('error', onError);
      let broken = false;
      try {
        await guarded(() => client.query('BEGIN'));
        const value = await fn(build(client, nested, async () => {}));
        await guarded(() => client.query('COMMIT'));
        return value;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // The connection is unusable, drop it and keep the original error
          // (the one of fn, or of the COMMIT).
          broken = true;
        }
        throw err;
      } finally {
        client.removeListener('error', onError);
        client.release(broken || lost !== null);
      }
    },
    () => pool.end(),
  );
}

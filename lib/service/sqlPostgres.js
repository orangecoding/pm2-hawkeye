/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * PostgreSQL driver of the SQL Explorer.
 *
 * Every task opens its own connection and closes it again; there is no pool
 * to leak sessions into a database Hawkeye does not own. Values arrive as the
 * text PostgreSQL sends (what psql shows), so big numbers and timestamps
 * keep every digit and the server's own formatting.
 *
 * A query runs in a READ ONLY transaction first. When PostgreSQL refuses it
 * there because it would change data (SQLSTATE 25006), the user is asked;
 * once confirmed it runs again without that transaction. Rows are read
 * through a cursor, so a huge result never arrives in full.
 */

import { performance } from 'node:perf_hooks';
import pg from 'pg';
import Cursor from 'pg-cursor';
import { editTarget, firstKeyword, quoteIdent, staleCellProblem, toCell } from './sqlValues.js';

/** Hand every value over as PostgreSQL's text. */
const RAW_TEXT = { getTypeParser: () => (value) => value };

/** SQLSTATE of a write attempted in a read-only transaction. */
const READ_ONLY_TRANSACTION = '25006';

/** Commands whose row count is the number of rows they changed. */
const CHANGING_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'COPY']);

/** Schemas of PostgreSQL itself, left out of the tree. */
const SYSTEM_SCHEMA_FILTER = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'";

/**
 * The `ssl` option of node-postgres for an SSL mode of the dialog.
 *
 * @param {'disable'|'require'|'verify-full'} mode
 * @returns {false | { rejectUnauthorized: boolean }}
 */
export function sslOption(mode) {
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  return false;
}

/**
 * Open a connection, run `fn` on it and close it again.
 *
 * @template T
 * @param {{ host: string, port: number, user: string, database: string, ssl: string }} settings
 * @param {string|null} password
 * @param {number} timeoutMs - Statement timeout.
 * @param {(client: import('pg').Client) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withClient(settings, password, timeoutMs, fn) {
  const client = new pg.Client({
    host: settings.host,
    port: settings.port,
    user: settings.user,
    database: settings.database,
    password: password ?? undefined,
    ssl: sslOption(settings.ssl),
    connectionTimeoutMillis: 10_000,
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs + 5000,
    application_name: 'pm2-hawkeye',
    types: RAW_TEXT,
  });
  // An error on the socket between queries surfaces through the next query;
  // without a listener it would crash the process.
  client.on('error', () => {});
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Read up to `count` rows from a cursor, with the result that carries the
 * columns and, once the statement finished, its command and row count.
 *
 * @param {Cursor} cursor
 * @param {number} count
 * @returns {Promise<{ rows: unknown[][], result: { fields: { name: string, dataTypeID: number }[],
 *   command: string|null, rowCount: number|null } }>}
 */
function readCursor(cursor, count) {
  return new Promise((resolve, reject) => {
    cursor.read(count, (error, rows, result) => (error ? reject(error) : resolve({ rows, result })));
  });
}

/**
 * Names of the types of the result columns, such as `int8` or `timestamptz`.
 *
 * @param {import('pg').Client} client
 * @param {{ name: string, dataTypeID: number }[]} fields
 * @returns {Promise<{ name: string, type: string|null }[]>}
 */
async function describeColumns(client, fields) {
  if (fields.length === 0) return [];
  const oids = [...new Set(fields.map((f) => f.dataTypeID))];
  const names = new Map();
  try {
    const { rows } = await client.query(
      'SELECT oid::text AS oid, typname FROM pg_catalog.pg_type WHERE oid = ANY($1)',
      [oids],
    );
    for (const row of rows) names.set(Number(row.oid), row.typname);
  } catch {
    // Column types are a nicety; the result is complete without them.
  }
  return fields.map((f) => ({ name: f.name, type: names.get(f.dataTypeID) ?? null }));
}

/**
 * Columns of one table with whether each is part of its primary key. Views
 * and other relations return nothing: their rows cannot be edited.
 */
const SOURCE_QUERY = `SELECT n.nspname AS schema, c.relname AS relname, a.attnum::text AS num, a.attname AS name,
    COALESCE(a.attnum = ANY (i.indkey::int2[]), false) AS key
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN pg_catalog.pg_index i ON i.indrelid = c.oid AND i.indisprimary
  WHERE c.oid = $1 AND c.relkind IN ('r', 'p')
  ORDER BY a.attnum`;

/**
 * Where the cells of a result can be written back to (see editTarget). The
 * fields name the table and column each value comes from; only a result
 * whose table columns all come from one table is a candidate.
 *
 * @param {import('pg').Client} client
 * @param {{ tableID: number, columnID: number }[]} fields
 * @returns {Promise<{ schema: string, table: string, columns: (string|null)[], key: number[] } | null>}
 */
async function describeSource(client, fields) {
  const tables = new Set(fields.map((f) => f.tableID).filter(Boolean));
  if (tables.size !== 1) return null;
  const [oid] = tables;
  let rows;
  try {
    ({ rows } = await client.query(SOURCE_QUERY, [oid]));
  } catch {
    // Like the column types, editing is a nicety the result does without.
    return null;
  }
  if (rows.length === 0) return null;
  const { schema, relname } = rows[0];
  const names = new Map(rows.map((r) => [Number(r.num), r.name]));
  const origins = fields.map((f) =>
    f.tableID === oid && names.has(f.columnID) ? { schema, table: relname, column: names.get(f.columnID) } : null,
  );
  return editTarget(
    origins,
    rows.filter((r) => r.key === 't').map((r) => r.name),
  );
}

/**
 * Databases on the server the user may connect to, without templates.
 * Every database needs its own connection in PostgreSQL, so the tree lists
 * them and loads one when it is opened.
 */
const DATABASES_QUERY = `SELECT datname AS name FROM pg_catalog.pg_database
  WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')
  ORDER BY datname`;

/**
 * Connect and report the server version and how many databases it holds.
 *
 * @param {object} settings
 * @param {string|null} password
 * @param {number} timeoutMs
 * @returns {Promise<{ status: 'ok', version: string, detail: string }>}
 */
export async function testPostgres(settings, password, timeoutMs) {
  const started = performance.now();
  return withClient(settings, password, timeoutMs, async (client) => {
    const { rows } = await client.query(
      "SELECT current_setting('server_version') AS version, current_database() AS database",
    );
    const databases = await client.query(DATABASES_QUERY);
    const version = String(rows[0].version).split(' ')[0];
    const count = databases.rows.length;
    return {
      status: 'ok',
      version: `PostgreSQL ${version}`,
      detail: `database ${rows[0].database}, ${count} ${count === 1 ? 'database' : 'databases'} on the server, ${Math.round(performance.now() - started)} ms`,
    };
  });
}

/**
 * Schemas with their tables (and columns), views and functions of the
 * database in `settings`, without the schemas of PostgreSQL itself, and the
 * names of all databases on the server.
 *
 * @param {object} settings
 * @param {string|null} password
 * @param {number} timeoutMs
 */
export async function postgresSchema(settings, password, timeoutMs) {
  return withClient(settings, password, timeoutMs, async (client) => {
    const meta = await client.query(
      "SELECT current_setting('server_version') AS version, current_database() AS database",
    );
    const databaseRows = await client.query(DATABASES_QUERY);
    const schemaRows = await client.query(
      `SELECT n.nspname AS name FROM pg_catalog.pg_namespace n WHERE ${SYSTEM_SCHEMA_FILTER} ORDER BY 1`,
    );
    const columnRows = await client.query(
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
              a.attname AS col, format_type(a.atttypid, a.atttypmod) AS coltype
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${SYSTEM_SCHEMA_FILTER}
       ORDER BY n.nspname, c.relname, a.attnum
       LIMIT 50000`,
    );
    const functionRows = await client.query(
      `SELECT DISTINCT n.nspname AS schema, p.proname AS name
       FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE ${SYSTEM_SCHEMA_FILTER}
       ORDER BY 1, 2
       LIMIT 2000`,
    );

    const schemas = new Map(
      schemaRows.rows.map((r) => [r.name, { name: r.name, tables: [], views: [], functions: [] }]),
    );
    const relations = new Map();
    for (const row of columnRows.rows) {
      const key = `${row.schema}.${row.name}`;
      if (!relations.has(key)) {
        const relation = { name: row.name, columns: [] };
        relations.set(key, relation);
        const schema = schemas.get(row.schema);
        if (schema) (row.kind === 'v' || row.kind === 'm' ? schema.views : schema.tables).push(relation);
      }
      if (row.col != null) relations.get(key).columns.push({ name: row.col, type: row.coltype });
    }
    for (const row of functionRows.rows) schemas.get(row.schema)?.functions.push(row.name);

    return {
      status: 'ok',
      version: `PostgreSQL ${String(meta.rows[0].version).split(' ')[0]}`,
      database: meta.rows[0].database,
      databases: databaseRows.rows.map((r) => r.name),
      schemas: [...schemas.values()],
    };
  });
}

/**
 * Run one statement.
 *
 * @param {object} settings
 * @param {string|null} password
 * @param {{ sql: string, limit: number, confirmWrite: boolean, readOnly: boolean, timeoutMs: number }} options
 * @returns {Promise<object>} `{ status: 'ok', columns, rows, truncated, affected, command, durationMs,
 *   editable }` (see editTarget),
 *   `{ status: 'confirm', command }` for a write that needs a yes, or `{ status: 'readonly' }`.
 */
export async function queryPostgres(settings, password, { sql, limit, confirmWrite, readOnly, timeoutMs }) {
  return withClient(settings, password, timeoutMs, async (client) => {
    const write = confirmWrite && !readOnly;
    if (!write) await client.query('BEGIN READ ONLY');

    const started = performance.now();
    const cursor = client.query(new Cursor(sql, null, { rowMode: 'array', types: RAW_TEXT }));
    let read;
    try {
      read = await readCursor(cursor, limit + 1);
    } catch (error) {
      if (!write && error.code === READ_ONLY_TRANSACTION) {
        await client.query('ROLLBACK').catch(() => {});
        return readOnly ? { status: 'readonly' } : { status: 'confirm', command: firstKeyword(sql) };
      }
      throw error;
    }
    const durationMs = Math.round(performance.now() - started);
    await cursor.close().catch(() => {});

    const { rows, result } = read;
    const columns = await describeColumns(client, result.fields ?? []);
    const editable = await describeSource(client, result.fields ?? []);
    if (!write) await client.query('ROLLBACK').catch(() => {});

    const command = result.command ?? firstKeyword(sql);
    return {
      status: 'ok',
      columns,
      rows: rows.slice(0, limit).map((row) => row.map(toCell)),
      truncated: rows.length > limit,
      affected: CHANGING_COMMANDS.has(command) ? result.rowCount : null,
      command,
      durationMs,
      editable,
    };
  });
}

/**
 * Change one cell. In one transaction the row is read under a lock, the
 * cell checked against the value the grid showed, and the new value
 * written; PostgreSQL parses it as the column's type and refuses what does
 * not fit. Any problem rolls the transaction back.
 *
 * @param {object} settings
 * @param {string|null} password
 * @param {{ schema: string, table: string, column: string, key: { column: string, value: unknown }[],
 *   shown: unknown, value: string, timeoutMs: number }} edit - `key` holds the primary key of the row.
 * @returns {Promise<{ status: 'ok', value: unknown } | { status: 'error', error: string }>} `value` is
 *   what the table holds now, as the grid shows it.
 */
export async function updateCellPostgres(settings, password, { schema, table, column, key, shown, value, timeoutMs }) {
  return withClient(settings, password, timeoutMs, async (client) => {
    const target = `${quoteIdent(schema)}.${quoteIdent(table)}`;
    const where = key.map((k, i) => `${quoteIdent(k.column)} = $${i + 1}`).join(' AND ');
    const keyValues = key.map((k) => k.value);
    await client.query('BEGIN');
    try {
      const current = await client.query({
        text: `SELECT ${quoteIdent(column)} FROM ${target} WHERE ${where} FOR UPDATE`,
        values: keyValues,
        rowMode: 'array',
      });
      const problem = staleCellProblem(current.rows, shown);
      if (problem) {
        await client.query('ROLLBACK');
        return { status: 'error', error: problem };
      }
      const updated = await client.query({
        text: `UPDATE ${target} SET ${quoteIdent(column)} = $${key.length + 1} WHERE ${where} RETURNING ${quoteIdent(column)}`,
        values: [...keyValues, value],
        rowMode: 'array',
      });
      if (updated.rows.length !== 1) {
        // A trigger or a row security policy can skip the row.
        await client.query('ROLLBACK');
        return { status: 'error', error: `The update changed ${updated.rows.length} rows, so it was undone.` };
      }
      await client.query('COMMIT');
      return { status: 'ok', value: toCell(updated.rows[0][0]) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

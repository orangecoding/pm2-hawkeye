/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Worker thread of the SQL Explorer for one SQLite task.
 *
 * better-sqlite3 is synchronous, so a long query on the main thread would
 * stall every request and WebSocket of Hawkeye. Each task gets a worker of
 * its own that opens the file, does the one thing asked, posts the answer
 * and ends; `lib/service/sqlSqlite.js` terminates it when it runs too long.
 *
 * workerData: { op: 'test'|'schema'|'query'|'update', path, readOnly, sql?, limit?, confirmWrite?,
 *   schema?, table?, column?, key?, shown?, value? }
 */

import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { editTarget, firstKeyword, quoteIdent, sqliteValue, staleCellProblem, toCell } from './sqlValues.js';

/**
 * Version, number of tables and journal mode of the file.
 *
 * @param {import('better-sqlite3').Database} db
 */
function test(db) {
  const version = db.prepare('SELECT sqlite_version() AS v').get().v;
  const tables = db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .get().n;
  return {
    status: 'ok',
    version: `SQLite ${version}`,
    detail: `${tables} ${tables === 1 ? 'table' : 'tables'}, journal mode ${db.pragma('journal_mode', { simple: true })}`,
  };
}

/**
 * Tables and views with their columns, as the one schema `main`.
 *
 * @param {import('better-sqlite3').Database} db
 */
function schema(db) {
  const rows = db
    .prepare(
      `SELECT m.type AS kind, m.name AS name, p.name AS col, p.type AS coltype
       FROM sqlite_master m LEFT JOIN pragma_table_info(m.name) p
       WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%'
       ORDER BY m.name COLLATE NOCASE, p.cid`,
    )
    .all();
  const relations = new Map();
  for (const row of rows) {
    if (!relations.has(row.name)) relations.set(row.name, { name: row.name, kind: row.kind, columns: [] });
    if (row.col != null) relations.get(row.name).columns.push({ name: row.col, type: row.coltype || null });
  }
  const all = [...relations.values()];
  const strip = ({ name, columns }) => ({ name, columns });
  return {
    status: 'ok',
    version: `SQLite ${db.prepare('SELECT sqlite_version() AS v').get().v}`,
    database: null,
    schemas: [
      {
        name: 'main',
        tables: all.filter((r) => r.kind === 'table').map(strip),
        views: all.filter((r) => r.kind === 'view').map(strip),
        functions: [],
      },
    ],
  };
}

/**
 * Where the cells of a result can be written back to (see editTarget).
 * SQLite names the table and column each value comes from, through views
 * and subqueries too.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {{ column: string|null, table: string|null, database: string|null }[]} columns - From stmt.columns().
 * @returns {{ schema: string, table: string, columns: (string|null)[], key: number[] } | null}
 */
function sqliteEditTarget(db, columns) {
  const origins = columns.map((c) =>
    c.table && c.column ? { schema: c.database, table: c.table, column: c.column } : null,
  );
  const first = origins.find(Boolean);
  if (!first) return null;
  const primaryKey = db
    .prepare('SELECT name FROM pragma_table_info(?, ?) WHERE pk > 0 ORDER BY pk')
    .pluck()
    .all(first.table, first.schema);
  return editTarget(origins, primaryKey);
}

/**
 * Run one statement. A statement that changes the file runs only when the
 * connection allows writes and the user confirmed it.
 *
 * @param {import('better-sqlite3').Database} db
 */
function query(db) {
  const { sql, limit, confirmWrite, readOnly } = workerData;
  const stmt = db.prepare(sql);
  const command = firstKeyword(sql);
  if (!stmt.readonly) {
    if (readOnly) return { status: 'readonly' };
    if (!confirmWrite) return { status: 'confirm', command };
  }

  const started = performance.now();
  if (stmt.reader) {
    stmt.raw(true);
    stmt.safeIntegers(true);
    const described = stmt.columns();
    const columns = described.map((c) => ({ name: c.name, type: c.type || null }));
    const editable = sqliteEditTarget(db, described);
    const rows = [];
    let truncated = false;
    for (const row of stmt.iterate()) {
      if (rows.length === limit) {
        truncated = true;
        break;
      }
      rows.push(row.map(toCell));
    }
    return {
      status: 'ok',
      columns,
      rows,
      truncated,
      affected: null,
      command,
      durationMs: Math.round(performance.now() - started),
      editable,
    };
  }
  const info = stmt.run();
  return {
    status: 'ok',
    columns: [],
    rows: [],
    truncated: false,
    affected: info.changes,
    command,
    durationMs: Math.round(performance.now() - started),
    editable: null,
  };
}

/**
 * Change one cell, found by the primary key of its row. The text is checked
 * against the column's declared type first (sqliteValue), since SQLite would
 * store anything; then, in one write transaction, the cell is checked
 * against the value the grid showed and written.
 *
 * @param {import('better-sqlite3').Database} db
 * @returns {{ status: 'ok', value: unknown } | { status: 'error', error: string }}
 */
function update(db) {
  const { schema: schemaName, table, column, key, shown, value } = workerData;
  const declared = db
    .prepare('SELECT type FROM pragma_table_info(?, ?) WHERE name = ?')
    .pluck()
    .get(table, schemaName, column);
  if (declared === undefined) return { status: 'error', error: `There is no column ${column} in ${table}.` };
  const stored = sqliteValue(declared, value);
  if ('error' in stored) return { status: 'error', error: stored.error };

  const target = `${quoteIdent(schemaName)}.${quoteIdent(table)}`;
  const where = key.map((k) => `${quoteIdent(k.column)} = ?`).join(' AND ');
  // Whole numbers as integers: a JS number would be bound as a REAL.
  const keyValues = key.map((k) => (Number.isInteger(k.value) ? BigInt(k.value) : k.value));
  const change = db.transaction(() => {
    const current = db
      .prepare(`SELECT ${quoteIdent(column)} FROM ${target} WHERE ${where}`)
      .raw(true)
      .safeIntegers(true)
      .all(...keyValues);
    const problem = staleCellProblem(current, shown);
    if (problem) return { status: 'error', error: problem };
    const [row] = db
      .prepare(`UPDATE ${target} SET ${quoteIdent(column)} = ? WHERE ${where} RETURNING ${quoteIdent(column)}`)
      .raw(true)
      .safeIntegers(true)
      .all(stored.value, ...keyValues);
    // A trigger with RAISE(IGNORE) skips the row.
    if (!row) return { status: 'error', error: 'The update changed no row.' };
    return { status: 'ok', value: toCell(row[0]) };
  });
  return change.immediate();
}

/** Open the file, do the task, close the file. */
function runTask() {
  const db = new Database(workerData.path, { readonly: workerData.readOnly, fileMustExist: true, timeout: 5000 });
  try {
    if (workerData.op === 'test') return test(db);
    if (workerData.op === 'schema') return schema(db);
    if (workerData.op === 'update') return update(db);
    return query(db);
  } finally {
    db.close();
  }
}

let answer;
try {
  answer = runTask();
} catch (error) {
  answer = { status: 'error', error: error.message };
}
parentPort.postMessage(answer);

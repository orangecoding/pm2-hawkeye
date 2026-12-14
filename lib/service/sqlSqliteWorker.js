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
 * workerData: { op: 'test'|'schema'|'query', path, readOnly, sql?, limit?, confirmWrite? }
 */

import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { firstKeyword, toCell } from './sqlValues.js';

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
    const columns = stmt.columns().map((c) => ({ name: c.name, type: c.type || null }));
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
  };
}

/** Open the file, do the task, close the file. */
function runTask() {
  const db = new Database(workerData.path, { readonly: workerData.readOnly, fileMustExist: true, timeout: 5000 });
  try {
    if (workerData.op === 'test') return test(db);
    if (workerData.op === 'schema') return schema(db);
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

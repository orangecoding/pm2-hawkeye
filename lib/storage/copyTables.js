/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Copy Hawkeye's tables from one database to another, for the database
 * migration. Both are already migrated to the same schema.
 *
 * Every table is read in keyset pages (`WHERE key > ? ORDER BY key LIMIT ?`),
 * so memory holds one page at a time however large a table is, and each page
 * is written in one transaction of the target with its keys as they are.
 * Afterwards a generated id continues right after the highest copied one.
 */

import { HAWKEYE_TABLES } from './tables.js';
import { stripNul } from './sanitize.js';

/** @typedef {import('./sqliteAdapter.js').DbAdapter} DbAdapter */

/**
 * Bound parameters per INSERT. Below SQLite's limit of 32766 and
 * PostgreSQL's of 65535; a page with many columns is split into several
 * statements.
 */
const MAX_PARAMS = 30_000;

/**
 * Quote a column name for both dialects.
 *
 * @param {string} name
 * @returns {string}
 */
function quoteIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Throw when the copy was cancelled.
 *
 * @param {AbortSignal} [signal]
 * @throws {Error} Named `AbortError`.
 */
function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const err = new Error('The copy was cancelled.');
  err.name = 'AbortError';
  throw err;
}

/**
 * Insert one page of rows with their keys, in as few statements as the
 * parameter limit allows. U+0000 is dropped from text values, PostgreSQL
 * cannot store it.
 *
 * @param {DbAdapter} tx - The target, inside a transaction.
 * @param {string} table
 * @param {object[]} rows - Non-empty, all with the same columns.
 * @returns {Promise<void>}
 */
async function insertPage(tx, table, rows) {
  const columns = Object.keys(rows[0]);
  const columnList = columns.map(quoteIdentifier).join(', ');
  const tuple = `(${columns.map(() => '?').join(', ')})`;
  const perStatement = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    await tx.run(
      `INSERT INTO ${table} (${columnList}) VALUES ${chunk.map(() => tuple).join(', ')}`,
      chunk.flatMap((row) => columns.map((column) => stripNul(row[column]))),
    );
  }
}

/**
 * Copy one table page by page.
 *
 * @param {DbAdapter} source
 * @param {DbAdapter} target
 * @param {{ name: string, key: string }} table
 * @param {{ batchSize: number, onProgress: (table: string, copied: number) => void, signal?: AbortSignal }} options
 * @returns {Promise<number>} The rows copied.
 */
async function copyTable(source, target, { name, key }, { batchSize, onProgress, signal }) {
  let copied = 0;
  let last;
  for (;;) {
    throwIfAborted(signal);
    const rows =
      last === undefined
        ? await source.all(`SELECT * FROM ${name} ORDER BY ${key} LIMIT ?`, [batchSize])
        : await source.all(`SELECT * FROM ${name} WHERE ${key} > ? ORDER BY ${key} LIMIT ?`, [last, batchSize]);
    if (!rows.length) break;
    await target.transaction((tx) => insertPage(tx, name, rows));
    copied += rows.length;
    last = rows[rows.length - 1][key];
    onProgress(name, copied);
    if (rows.length < batchSize) break;
  }
  return copied;
}

/**
 * Let a generated id continue right after the highest copied one. On
 * PostgreSQL the identity sequence is set to `max(id)`; on SQLite the
 * AUTOINCREMENT counter in `sqlite_sequence`. An empty table keeps its
 * counter at the start.
 *
 * @param {DbAdapter} target
 * @param {string} table
 * @param {string} key
 * @returns {Promise<void>}
 */
async function continueIdentity(target, table, key) {
  const row = await target.get(`SELECT max(${key}) AS max FROM ${table}`);
  const max = row?.max === null || row?.max === undefined ? null : Number(row.max);
  if (max === null) return;
  if (target.dialect === 'postgres') {
    await target.run('SELECT setval(pg_get_serial_sequence(?, ?), ?)', [table, key, max]);
    return;
  }
  await target.transaction(async (tx) => {
    await tx.run('DELETE FROM sqlite_sequence WHERE name = ?', [table]);
    await tx.run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', [table, max]);
  });
}

/**
 * Copy every Hawkeye table, parents first, from `source` to `target`.
 * `onProgress` is called after every page with the table and the rows of it
 * copied so far. An aborted `signal` stops the copy before the next page;
 * the pages written until then stay in the target.
 *
 * @param {DbAdapter} source
 * @param {DbAdapter} target - Migrated, with empty tables.
 * @param {{ batchSize?: number, onProgress?: (table: string, copied: number) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<Record<string, number>>} The rows copied per table.
 * @throws {Error} Named `AbortError` when `signal` aborted; any error of a read or write.
 */
export async function copyAllTables(source, target, { batchSize = 1000, onProgress = () => {}, signal } = {}) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const table of HAWKEYE_TABLES) {
    counts[table.name] = await copyTable(source, target, table, { batchSize, onProgress, signal });
    if (table.identity) await continueIdentity(target, table.name, table.key);
  }
  return counts;
}

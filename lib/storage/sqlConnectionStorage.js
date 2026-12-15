/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Persistence of the SQL Explorer connections (table `sql_connections`).
 * Validation lives in `lib/service/sqlExplorer.js`; this module stores what
 * it is given.
 */

import crypto from 'node:crypto';
import { getDb } from './db.js';

/**
 * A stored connection.
 *
 * @typedef {{
 *   id: string,
 *   name: string,
 *   type: 'postgres'|'sqlite',
 *   settings: Record<string, unknown>,
 *   password: string|null,
 *   rememberPassword: 'always'|'restart'|'never',
 *   readOnly: boolean,
 *   createdAt: number,
 *   updatedAt: number,
 * }} SqlConnection
 */

/**
 * Turn a table row into a connection.
 *
 * @param {object} row
 * @returns {SqlConnection}
 */
function fromRow(row) {
  let settings = {};
  try {
    settings = JSON.parse(row.settings) ?? {};
  } catch {
    // A broken settings column leaves the fields empty; the user can fix them.
  }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    settings,
    password: row.password ?? null,
    rememberPassword: row.remember_password,
    readOnly: Number(row.read_only) !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Every connection, by name. The sort happens here, not in SQL, so SQLite and
 * PostgreSQL order names alike: case and accents are ignored.
 *
 * @returns {Promise<SqlConnection[]>}
 */
export async function listSqlConnections() {
  const rows = await getDb().all('SELECT * FROM sql_connections ORDER BY created_at');
  return rows.map(fromRow).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/**
 * One connection, or null.
 *
 * @param {string} id
 * @returns {Promise<SqlConnection|null>}
 */
export async function getSqlConnection(id) {
  const row = await getDb().get('SELECT * FROM sql_connections WHERE id = ?', [id]);
  return row ? fromRow(row) : null;
}

/**
 * Store a new connection.
 *
 * @param {Omit<SqlConnection, 'id'|'createdAt'|'updatedAt'>} connection
 * @returns {Promise<SqlConnection>}
 */
export async function insertSqlConnection(connection) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await getDb().run(
    `INSERT INTO sql_connections (id, name, type, settings, password, remember_password, read_only, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      connection.name,
      connection.type,
      JSON.stringify(connection.settings),
      connection.password,
      connection.rememberPassword,
      connection.readOnly ? 1 : 0,
      now,
      now,
    ],
  );
  return getSqlConnection(id);
}

/**
 * Replace the fields of a connection.
 *
 * @param {string} id
 * @param {Omit<SqlConnection, 'id'|'createdAt'|'updatedAt'>} connection
 * @returns {Promise<SqlConnection|null>} Null when there is no such connection.
 */
export async function updateSqlConnection(id, connection) {
  const result = await getDb().run(
    `UPDATE sql_connections
     SET name = ?, type = ?, settings = ?, password = ?, remember_password = ?, read_only = ?, updated_at = ?
     WHERE id = ?`,
    [
      connection.name,
      connection.type,
      JSON.stringify(connection.settings),
      connection.password,
      connection.rememberPassword,
      connection.readOnly ? 1 : 0,
      Date.now(),
      id,
    ],
  );
  return result.changes > 0 ? getSqlConnection(id) : null;
}

/**
 * Delete a connection.
 *
 * @param {string} id
 * @returns {Promise<boolean>} Whether there was one.
 */
export async function deleteSqlConnection(id) {
  return (await getDb().run('DELETE FROM sql_connections WHERE id = ?', [id])).changes > 0;
}

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The tables Hawkeye owns, in the order they are copied between databases
 * (parents before the tables that reference them).
 *
 * `key` is the primary key column, `identity` marks a generated number key.
 *
 * @type {{ name: string, key: string, identity: boolean }[]}
 */
export const HAWKEYE_TABLES = [
  { name: 'monitored_processes', key: 'id', identity: false },
  { name: 'deployments', key: 'id', identity: false },
  { name: 'alerting_settings', key: 'key', identity: false },
  { name: 'sql_connections', key: 'id', identity: false },
  { name: 'passkeys', key: 'id', identity: false },
  { name: 'deployment_history', key: 'id', identity: true },
  { name: 'log_entries', key: 'id', identity: true },
  { name: 'metrics_history', key: 'id', identity: true },
  { name: 'custom_metrics_history', key: 'id', identity: true },
  { name: 'host_metrics_history', key: 'id', identity: true },
];

/**
 * Count the rows of every Hawkeye table.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<Record<string, number>>} Row count by table name.
 */
export async function countRows(db) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const { name } of HAWKEYE_TABLES) {
    const row = await db.get(`SELECT count(*) AS n FROM ${name}`);
    counts[name] = Number(row.n);
  }
  return counts;
}

/**
 * Tell whether the database already holds any Hawkeye table.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<boolean>}
 */
export async function hasHawkeyeTables(db) {
  const rows =
    db.dialect === 'postgres'
      ? await db.all('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()')
      : await db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
  const present = new Set(rows.map((row) => row.name));
  return HAWKEYE_TABLES.some((table) => present.has(table.name));
}

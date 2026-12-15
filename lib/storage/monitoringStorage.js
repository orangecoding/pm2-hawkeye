/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Storage helpers for monitored process records.
 *
 * All functions run on the shared database adapter obtained from `getDb()`.
 */

import crypto from 'node:crypto';
import { getDb } from './db.js';

/**
 * Return all rows from `monitored_processes`.
 *
 * @returns {Promise<{ id: string, pm2_name: string, is_orphan: number, created_at: number }[]>}
 */
export async function getAllMonitored() {
  return getDb().all('SELECT * FROM monitored_processes');
}

/**
 * Return true if a process with the given PM2 name is being monitored.
 *
 * @param {string} pm2Name
 * @param {import('./sqliteAdapter.js').DbAdapter} [db] - Pass the `tx` of a running transaction.
 * @returns {Promise<boolean>}
 */
export async function isMonitored(pm2Name, db = getDb()) {
  const row = await db.get('SELECT id FROM monitored_processes WHERE pm2_name = ?', [pm2Name]);
  return !!row;
}

/**
 * Start monitoring a process by PM2 name.
 *
 * Generates a random UUID for the new row.
 *
 * @param {string} pm2Name
 * @returns {Promise<{ id: string, pm2_name: string, is_orphan: number, created_at: number }>}
 */
export async function addMonitored(pm2Name) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await getDb().run('INSERT INTO monitored_processes (id, pm2_name, is_orphan, created_at) VALUES (?, ?, 0, ?)', [
    id,
    pm2Name,
    now,
  ]);
  return { id, pm2_name: pm2Name, is_orphan: 0, created_at: now };
}

/**
 * Stop monitoring a process by PM2 name.
 *
 * @param {string} pm2Name
 * @returns {Promise<void>}
 */
export async function removeMonitored(pm2Name) {
  await getDb().run('DELETE FROM monitored_processes WHERE pm2_name = ?', [pm2Name]);
}

/**
 * Return the monitoring record for a given PM2 name, or `undefined` if not found.
 *
 * @param {string} pm2Name
 * @returns {Promise<{ id: string, pm2_name: string, is_orphan: number, created_at: number } | undefined>}
 */
export async function getByPm2Name(pm2Name) {
  return getDb().get('SELECT * FROM monitored_processes WHERE pm2_name = ?', [pm2Name]);
}

/**
 * Parse the stored `alert_ignore_patterns` column.
 *
 * @param {string | null | undefined} json
 * @returns {string[]} The patterns, or an empty list for a value that is not a JSON array of strings.
 */
function parseIgnorePatterns(json) {
  try {
    const parsed = JSON.parse(json ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Return the alert preferences of a process: whether alerts are on and the
 * patterns of log messages that never raise an alert. A process that is not
 * monitored has alerts on and no patterns.
 *
 * @param {string} pm2Name
 * @param {import('./sqliteAdapter.js').DbAdapter} [db] - Pass the `tx` of a running transaction.
 * @returns {Promise<{ alertsEnabled: boolean, ignorePatterns: string[] }>}
 */
export async function getAlertPrefs(pm2Name, db = getDb()) {
  const row = await db.get('SELECT alerts_enabled, alert_ignore_patterns FROM monitored_processes WHERE pm2_name = ?', [
    pm2Name,
  ]);
  return {
    alertsEnabled: row ? row.alerts_enabled !== 0 : true,
    ignorePatterns: parseIgnorePatterns(row?.alert_ignore_patterns),
  };
}

/**
 * Returns true if alerts are enabled for this monitored process.
 * Defaults to true if the process is not found.
 *
 * @param {string} pm2Name
 * @returns {Promise<boolean>}
 */
export async function getAlertsEnabled(pm2Name) {
  return (await getAlertPrefs(pm2Name)).alertsEnabled;
}

/**
 * Set the alerts_enabled flag for a monitored process.
 * No-op if the process is not in monitored_processes.
 *
 * @param {string} pm2Name
 * @param {boolean} enabled
 * @param {import('./sqliteAdapter.js').DbAdapter} [db] - Pass the `tx` of a running transaction.
 * @returns {Promise<void>}
 */
export async function setAlertsEnabled(pm2Name, enabled, db = getDb()) {
  await db.run('UPDATE monitored_processes SET alerts_enabled = ? WHERE pm2_name = ?', [enabled ? 1 : 0, pm2Name]);
}

/**
 * Replace the alert ignore patterns of a monitored process.
 * No-op if the process is not in monitored_processes.
 *
 * @param {string} pm2Name
 * @param {string[]} patterns - Already validated, see `applyIgnorePatternChange`.
 * @param {import('./sqliteAdapter.js').DbAdapter} [db] - Pass the `tx` of a running transaction.
 * @returns {Promise<void>}
 */
export async function setAlertIgnorePatterns(pm2Name, patterns, db = getDb()) {
  await db.run('UPDATE monitored_processes SET alert_ignore_patterns = ? WHERE pm2_name = ?', [
    JSON.stringify(patterns),
    pm2Name,
  ]);
}

/**
 * Return all monitored processes with their alerts_enabled flag and their
 * alert ignore patterns. Used by ws.js to annotate the process list.
 *
 * @returns {Promise<{ pm2_name: string, alerts_enabled: number, alert_ignore_patterns: string[] }[]>}
 */
export async function getAllAlertPrefs() {
  const rows = await getDb().all('SELECT pm2_name, alerts_enabled, alert_ignore_patterns FROM monitored_processes');
  return rows.map((row) => ({ ...row, alert_ignore_patterns: parseIgnorePatterns(row.alert_ignore_patterns) }));
}

/**
 * Reconcile the `is_orphan` flag based on the current active PM2 process names.
 *
 * Processes that are in the database but absent from `activeNames` are marked
 * as orphaned; processes that reappear are un-orphaned.
 *
 * @param {string[]} activeNames - PM2 process names currently visible.
 * @returns {Promise<void>}
 */
export async function reconcileOrphans(activeNames) {
  const activeSet = new Set(activeNames);
  await getDb().transaction(async (tx) => {
    const all = await tx.all('SELECT id, pm2_name FROM monitored_processes');
    for (const row of all) {
      const shouldBeOrphan = activeSet.has(row.pm2_name) ? 0 : 1;
      await tx.run('UPDATE monitored_processes SET is_orphan = ? WHERE id = ?', [shouldBeOrphan, row.id]);
    }
  });
}

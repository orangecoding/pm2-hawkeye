/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Storage helpers for persisted log entries.
 *
 * Each entry may span multiple lines (e.g. stack traces). The `log` field is
 * the plain text of the entry, its lines joined with `\n`.
 * Entries are retained for up to 14 days (configurable via `retentionMs`).
 */

import { getDb } from './db.js';
import { stripNul } from './sanitize.js';
import { createWriteQueue } from './writeQueue.js';
import config from '../config.js';

/** Log lines are written one after another, in call order. */
const queueWrite = createWriteQueue();

/**
 * @typedef {Object} LogEntryInput
 * @property {number} loggedAt - Unix timestamp (ms) of the entry.
 * @property {string | null} logLevel - 'error' | 'warn' | 'info' | 'debug' | null
 * @property {string} log      - Text of the entry, lines joined with `\n`.
 */

/**
 * Persist a log entry for a monitored process. U+0000 is dropped from the
 * text, PostgreSQL cannot store it.
 *
 * @param {string} monitoredProcessId - UUID from `monitored_processes.id`.
 * @param {LogEntryInput} entry
 * @returns {Promise<void>} Resolves once the row is stored.
 */
export function insertLogEntry(monitoredProcessId, { loggedAt, logLevel, log }) {
  return queueWrite(async () => {
    await getDb().run('INSERT INTO log_entries (monitored_process_id, logged_at, log_level, log) VALUES (?, ?, ?, ?)', [
      monitoredProcessId,
      loggedAt,
      logLevel,
      stripNul(log),
    ]);
  });
}

/**
 * Persist several log entries of one monitored process in one transaction,
 * in the given order. Used by the startup backfill, where one commit per row
 * would be slow. U+0000 is dropped from the text, as in `insertLogEntry`.
 *
 * @param {string} monitoredProcessId - UUID from `monitored_processes.id`.
 * @param {LogEntryInput[]} entries
 * @returns {Promise<void>} Resolves once every row is stored.
 */
export function insertLogEntries(monitoredProcessId, entries) {
  return queueWrite(() =>
    getDb().transaction(async (tx) => {
      for (const { loggedAt, logLevel, log } of entries) {
        await tx.run('INSERT INTO log_entries (monitored_process_id, logged_at, log_level, log) VALUES (?, ?, ?, ?)', [
          monitoredProcessId,
          loggedAt,
          logLevel,
          stripNul(log),
        ]);
      }
    }),
  );
}

/**
 * Retrieve stored log entries for a monitored process.
 *
 * Returns up to `limit` entries, optionally filtered to entries recorded
 * before the given `(before, beforeId)` cursor, ordered newest-first. A
 * timestamp-only `before` value remains supported for older callers.
 *
 * @param {string} monitoredProcessId
 * @param {{ limit?: number, before?: number, beforeId?: number, levels?: string[] }} [opts] -
 *   `levels` keeps only entries whose detected level is one of them.
 * @returns {Promise<{ id: number, logged_at: number, log_level: string, log: string }[]>}
 */
export async function getLogEntries(monitoredProcessId, { limit = 200, before, beforeId, levels } = {}) {
  const where = ['monitored_process_id = ?'];
  const params = [monitoredProcessId];

  if (before !== undefined && beforeId !== undefined) {
    where.push('(logged_at < ? OR (logged_at = ? AND id < ?))');
    params.push(before, before, beforeId);
  } else if (before !== undefined) {
    where.push('logged_at < ?');
    params.push(before);
  }

  if (levels?.length) {
    where.push(`log_level IN (${levels.map(() => '?').join(', ')})`);
    params.push(...levels);
  }

  return getDb().all(
    `SELECT id, logged_at, log_level, log
       FROM log_entries
      WHERE ${where.join(' AND ')}
      ORDER BY logged_at DESC, id DESC
      LIMIT ?`,
    [...params, limit],
  );
}

/**
 * Return the most recent log entry for a monitored process, or undefined if
 * none exist.
 *
 * @param {string} monitoredProcessId
 * @returns {Promise<{ logged_at: number } | undefined>}
 */
export async function getLastLogEntry(monitoredProcessId) {
  return getDb().get(
    `SELECT logged_at FROM log_entries
      WHERE monitored_process_id = ?
      ORDER BY logged_at DESC, id DESC
      LIMIT 1`,
    [monitoredProcessId],
  );
}

/**
 * Return stored log payloads from an inclusive timestamp boundary.
 *
 * This is used to reconcile the inclusive startup-backfill boundary without
 * dropping distinct entries that happen to share a timestamp.
 *
 * @param {string} monitoredProcessId
 * @param {number} since
 * @returns {Promise<{ logged_at: number, log: string }[]>}
 */
export async function getLogEntriesSince(monitoredProcessId, since) {
  return getDb().all(
    `SELECT logged_at, log FROM log_entries
      WHERE monitored_process_id = ? AND logged_at >= ?
      ORDER BY logged_at ASC, id ASC`,
    [monitoredProcessId, since],
  );
}

/**
 * Delete log entries older than `retentionMs` milliseconds.
 *
 * @param {number} [retentionMs] - Retention window. Defaults to `LOGS_RETENTION_MS` from config.
 * @returns {Promise<void>}
 */
export async function purgeOldLogs(retentionMs = config.LOGS_RETENTION_MS) {
  const cutoff = Date.now() - retentionMs;
  await getDb().run('DELETE FROM log_entries WHERE logged_at < ?', [cutoff]);
}

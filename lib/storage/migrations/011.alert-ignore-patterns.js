/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Per-process patterns of log messages that never raise an alert.
 *
 * `alert_ignore_patterns` holds a JSON array of strings. A pattern matches a
 * log entry that contains it, case ignored, and `%` stands for any text (see
 * `matchesIgnorePattern` in lib/service/alertingService.js). The column lives
 * next to `alerts_enabled`, so the patterns go with the monitoring record.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function up(db) {
  db.exec(`
    ALTER TABLE monitored_processes ADD COLUMN alert_ignore_patterns TEXT NOT NULL DEFAULT '[]';
  `);
}

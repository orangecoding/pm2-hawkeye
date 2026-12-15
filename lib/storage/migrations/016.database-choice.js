/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Mark an install that already has data as having chosen its database.
 *
 * A fresh install has no deployments and no monitored processes and is left
 * without the marker, so the setup can still ask which database to use.
 *
 * @param {import('../sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<void>}
 */
export async function up(db) {
  await db.run(
    `INSERT INTO alerting_settings (key, value, updated_at)
     SELECT 'database.choiceMade', '1', ?
     WHERE EXISTS (SELECT 1 FROM deployments) OR EXISTS (SELECT 1 FROM monitored_processes)
     ON CONFLICT (key) DO NOTHING`,
    [Date.now()],
  );
}

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * alerta 4 takes one endpoint key instead of a user key plus endpoint names.
 *
 * The key of an alerta endpoint decides where a push goes, so the list of
 * endpoint names in `reporter.alerta.endpoints` means nothing any more and is
 * dropped. `reporter.alerta.apiKey` keeps its value: it is replaced by hand
 * with the endpoint key once alerta 4 runs.
 *
 * @param {import('../sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<void>}
 */
export async function up(db) {
  await db.run('DELETE FROM alerting_settings WHERE key = ?', ['reporter.alerta.endpoints']);
}

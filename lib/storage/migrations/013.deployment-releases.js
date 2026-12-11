/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Settings for deploying into release folders.
 *
 * Every deploy builds into a folder of its own and the app path becomes a
 * symlink to the live one. `shared_paths` lists files and folders (relative
 * to the repository) that every release links to instead of getting its own
 * copy, such as a SQLite folder; a JSON array of strings. `health_url` is an
 * optional address that has to answer with 2xx after a deploy, or the deploy
 * is rolled back.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function up(db) {
  db.exec(`
    ALTER TABLE deployments ADD COLUMN shared_paths TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE deployments ADD COLUMN health_url TEXT;
  `);
}

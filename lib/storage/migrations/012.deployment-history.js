/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * History of successful deploys.
 *
 * One row per deploy that went through: when it finished, the commit and the
 * `version` of the app's package.json it put live, and who started it
 * (`manual` from the UI, `watcher` for the branch watcher, `mcp` for an MCP
 * client, NULL for a row recorded from disk for a deploy made before this
 * table existed). Rows go with their deployment and are purged with the
 * metrics retention, keeping the newest three of each deployment.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function up(db) {
  db.exec(`
    CREATE TABLE deployment_history (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      deployment_id TEXT    NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
      deployed_at   INTEGER NOT NULL,
      commit_sha    TEXT,
      version       TEXT,
      triggered_by  TEXT
    );
    CREATE INDEX deployment_history_deployment_time ON deployment_history(deployment_id, deployed_at DESC);
  `);
}

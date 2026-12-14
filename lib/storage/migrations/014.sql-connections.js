/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Connections of the SQL Explorer.
 *
 * `type` is `postgres` or `sqlite`. `settings` is a JSON object with the
 * fields of that type: host, port, user, database and ssl for PostgreSQL,
 * path for SQLite. `password` holds a PostgreSQL password in plain text,
 * like the MCP key, and only while `remember_password` is `always`; with
 * `restart` it lives in memory, with `never` the browser sends it with each
 * request. `read_only` makes every query run read-only.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function up(db) {
  db.exec(`
    CREATE TABLE sql_connections (
      id                TEXT    PRIMARY KEY,
      name              TEXT    NOT NULL,
      type              TEXT    NOT NULL,
      settings          TEXT    NOT NULL DEFAULT '{}',
      password          TEXT,
      remember_password TEXT    NOT NULL DEFAULT 'always',
      read_only         INTEGER NOT NULL DEFAULT 1,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
  `);
}

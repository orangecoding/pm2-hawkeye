/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Passkeys of the administrator.
 *
 * `id` is the WebAuthn credential ID (base64url), `public_key` the COSE key
 * the signature of every sign-in is checked against, `counter` the last
 * signature counter the authenticator reported. `rp_id` is the host name the
 * passkey was created on: browsers offer a passkey only on that host, so a
 * passkey from another address can never sign in here. Whether a password
 * still signs in is kept in `alerting_settings` (`auth.passwordLogin`).
 *
 * @param {import('better-sqlite3').Database} db
 */
export function up(db) {
  db.exec(`
    CREATE TABLE passkeys (
      id           TEXT    PRIMARY KEY,
      public_key   BLOB    NOT NULL,
      counter      INTEGER NOT NULL DEFAULT 0,
      transports   TEXT    NOT NULL DEFAULT '[]',
      rp_id        TEXT    NOT NULL,
      name         TEXT    NOT NULL,
      created_at   INTEGER NOT NULL,
      last_used_at INTEGER
    );
  `);
}

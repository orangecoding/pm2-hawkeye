/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Persistence of the administrator's passkeys (table `passkeys`).
 * The WebAuthn checks live in `lib/security/passkeys.js`; this module stores
 * what it is given.
 */

import { getDb } from './db.js';

/**
 * A stored passkey.
 *
 * @typedef {{
 *   id: string,
 *   publicKey: Uint8Array,
 *   counter: number,
 *   transports: string[],
 *   rpId: string,
 *   name: string,
 *   createdAt: number,
 *   lastUsedAt: number|null,
 * }} Passkey
 */

/**
 * Turn a table row into a passkey.
 *
 * @param {object} row
 * @returns {Passkey}
 */
function fromRow(row) {
  let transports = [];
  try {
    const parsed = JSON.parse(row.transports);
    if (Array.isArray(parsed)) transports = parsed.filter((value) => typeof value === 'string');
  } catch {
    // Transports are only a hint for the browser; without them it asks for any authenticator.
  }
  return {
    id: row.id,
    publicKey: new Uint8Array(row.public_key),
    counter: row.counter,
    transports,
    rpId: row.rp_id,
    name: row.name,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
  };
}

/**
 * Every passkey, oldest first.
 *
 * @returns {Passkey[]}
 */
export function listPasskeys() {
  return getDb().prepare('SELECT * FROM passkeys ORDER BY created_at, id').all().map(fromRow);
}

/**
 * One passkey by its credential ID, or null.
 *
 * @param {string} id
 * @returns {Passkey|null}
 */
export function getPasskey(id) {
  const row = getDb().prepare('SELECT * FROM passkeys WHERE id = ?').get(id);
  return row ? fromRow(row) : null;
}

/**
 * How many passkeys are stored.
 *
 * @returns {number}
 */
export function countPasskeys() {
  return getDb().prepare('SELECT COUNT(*) AS count FROM passkeys').get().count;
}

/**
 * Store a new passkey.
 *
 * @param {Omit<Passkey, 'lastUsedAt'>} passkey
 */
export function addPasskey(passkey) {
  getDb()
    .prepare(
      'INSERT INTO passkeys (id, public_key, counter, transports, rp_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      passkey.id,
      Buffer.from(passkey.publicKey),
      passkey.counter,
      JSON.stringify(passkey.transports),
      passkey.rpId,
      passkey.name,
      passkey.createdAt,
    );
}

/**
 * Record a sign-in with a passkey: the new signature counter and the time.
 *
 * @param {string} id
 * @param {number} counter
 * @param {number} usedAt
 */
export function markPasskeyUsed(id, counter, usedAt) {
  getDb().prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(counter, usedAt, id);
}

/**
 * Delete a passkey.
 *
 * @param {string} id
 * @returns {boolean} False when there was no such passkey.
 */
export function deletePasskey(id) {
  return getDb().prepare('DELETE FROM passkeys WHERE id = ?').run(id).changes > 0;
}

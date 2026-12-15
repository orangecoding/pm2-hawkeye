/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Text clean-up shared by the storage modules. PostgreSQL TEXT cannot hold
 * U+0000 and rejects the whole statement, SQLite stores it. Both clients drop
 * it, so the stored data is the same on either.
 */

/**
 * Remove every U+0000 from a string; anything else passes unchanged.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function stripNul(value) {
  return typeof value === 'string' && value.includes('\u0000')
    ? /** @type {T} */ (value.replaceAll('\u0000', ''))
    : value;
}

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * How the SQL Explorer turns database values into JSON for the result grid,
 * shared by the PostgreSQL driver and the SQLite worker.
 */

/** Longest text a result cell carries; longer values are cut. */
export const MAX_CELL_LENGTH = 20_000;

/** Bytes of a binary value shown as hex before it is cut. */
const MAX_BLOB_BYTES = 256;

/**
 * Turn one value into something JSON can carry without losing it: big
 * integers become strings, binary data becomes `\x` hex, long text is cut.
 *
 * @param {unknown} value
 * @returns {string|number|boolean|null}
 */
export function toCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    const hex = bytes.subarray(0, MAX_BLOB_BYTES).toString('hex');
    return `\\x${hex}${bytes.length > MAX_BLOB_BYTES ? `… (${bytes.length} bytes)` : ''}`;
  }
  if (typeof value === 'string') {
    return value.length > MAX_CELL_LENGTH ? `${value.slice(0, MAX_CELL_LENGTH)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return String(value);
}

/**
 * The first keyword of a statement in upper case, after leading comments,
 * e.g. `UPDATE` for `-- fix\nupdate users ...`. Used to name a statement in
 * the write confirmation.
 *
 * @param {string} sql
 * @returns {string}
 */
export function firstKeyword(sql) {
  const stripped = sql.replace(/^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/, '');
  return (/^[A-Za-z]+/.exec(stripped)?.[0] ?? '').toUpperCase();
}

/**
 * The text of a thrown error for the user. Node reports a failed connect to
 * a name with several addresses (`localhost` is `::1` and `127.0.0.1`) as an
 * AggregateError with an empty message; its inner errors say what happened.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (Array.isArray(error?.errors) && error.errors.length > 0) {
    return [...new Set(error.errors.map((inner) => errorMessage(inner)))].join('; ');
  }
  return String(error);
}

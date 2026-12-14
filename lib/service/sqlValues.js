/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * How the SQL Explorer turns database values into JSON for the result grid,
 * and how it checks an edited cell before writing it back, shared by the
 * PostgreSQL driver and the SQLite worker.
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
 * A name in double quotes, as SQL identifiers are quoted in PostgreSQL and
 * SQLite.
 *
 * @param {string} name
 * @returns {string}
 */
export function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * Where the cells of a result can be written back to: the one table all its
 * table columns come from, the source column of each result column (null
 * for a computed one) and the result columns that hold the table's primary
 * key. Null when the result mixes tables, shows a column twice or lacks part
 * of the primary key, since an edit could not name its row then.
 *
 * A self-join that shows the key of one alias and another column of the
 * other alias still passes. The check of the shown value before every edit
 * (staleCellProblem) refuses such an edit unless both rows hold the same
 * value.
 *
 * @param {({ schema: string, table: string, column: string } | null)[]} origins - Source of each result column.
 * @param {string[]} primaryKey - Primary key columns of the table the first source names.
 * @returns {{ schema: string, table: string, columns: (string|null)[], key: number[] } | null}
 */
export function editTarget(origins, primaryKey) {
  const sources = origins.filter(Boolean);
  if (sources.length === 0 || primaryKey.length === 0) return null;
  const { schema, table } = sources[0];
  if (sources.some((o) => o.schema !== schema || o.table !== table)) return null;
  if (new Set(sources.map((o) => o.column)).size !== sources.length) return null;
  const columns = origins.map((o) => o?.column ?? null);
  const key = primaryKey.map((name) => columns.indexOf(name));
  if (key.includes(-1)) return null;
  return { schema, table, columns, key };
}

/**
 * Why a cell cannot be changed, judged by what its key finds now; null when
 * it can. The value must still be the one the grid showed, or the edit
 * would overwrite a change made since, and it must have been shown whole.
 *
 * @param {unknown[][]} rows - The cell of every row the key matches, as the driver read it.
 * @param {unknown} shown - The value the grid showed, as toCell gave it.
 * @returns {string|null}
 */
export function staleCellProblem(rows, shown) {
  if (rows.length === 0) return 'The row is gone. Run the query again.';
  if (rows.length > 1) return `The key matches ${rows.length} rows, so the cell cannot be changed here.`;
  const [current] = rows[0];
  if (Buffer.isBuffer(current) || current instanceof Uint8Array) return 'Binary values cannot be edited here.';
  if (typeof current === 'string' && current.length > MAX_CELL_LENGTH) {
    return 'The value is too long to edit here; the grid shows only its start.';
  }
  if (toCell(current) !== shown) return 'The value changed since the query ran. Run the query again.';
  return null;
}

/**
 * Whether a value is a JSON object or array.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
function isJsonDocument(text) {
  if (typeof text !== 'string' || !/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why a new cell value is refused: a cell that held a JSON object or array
 * keeps holding valid JSON, whatever the column type. Settings tables keep
 * JSON in TEXT columns, where the database would take anything.
 *
 * @param {unknown} shown - The value the grid showed.
 * @param {string} value - The new value.
 * @returns {string|null}
 */
export function jsonProblem(shown, value) {
  if (!isJsonDocument(shown)) return null;
  try {
    JSON.parse(value);
    return null;
  } catch (error) {
    return `The cell holds JSON, and the new value is not valid JSON: ${error.message}`;
  }
}

/** A decimal number as SQLite reads one. */
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Words a SQLite BOOL column takes, and what it stores for them. */
const BOOLEANS = new Map([
  ['true', 1n],
  ['false', 0n],
  ['1', 1n],
  ['0', 0n],
]);

/** Limits of a SQLite INTEGER. */
const INT64 = { min: -(2n ** 63n), max: 2n ** 63n - 1n };

/**
 * The value to store for text typed into a SQLite cell, checked against the
 * column's declared type. SQLite itself would store `abc` in an INTEGER
 * column; this follows its affinity rules
 * (https://sqlite.org/datatype3.html#determination_of_column_affinity) and
 * refuses what does not fit, plus BOOL and JSON names that apps rely on.
 *
 * @param {string|null} declared - Declared type of the column, e.g. `INTEGER` or `VARCHAR(20)`.
 * @param {string} text - What the user typed.
 * @returns {{ value: string|number|bigint } | { error: string }}
 */
export function sqliteValue(declared, text) {
  const type = (declared ?? '').toUpperCase();
  const trimmed = text.trim();
  if (type.includes('INT')) {
    if (!/^[+-]?\d+$/.test(trimmed)) return { error: `The column is ${declared}: enter a whole number.` };
    const value = BigInt(trimmed);
    if (value < INT64.min || value > INT64.max) return { error: `${trimmed} is too large for ${declared}.` };
    return { value };
  }
  if (/CHAR|CLOB|TEXT/.test(type) || type.includes('BLOB') || type === '') return { value: text };
  if (/REAL|FLOA|DOUB/.test(type)) {
    const value = NUMBER.test(trimmed) ? Number(trimmed) : NaN;
    return Number.isFinite(value) ? { value } : { error: `The column is ${declared}: enter a number.` };
  }
  // NUMERIC affinity: every other name.
  if (type.includes('BOOL')) {
    const flag = BOOLEANS.get(trimmed.toLowerCase());
    return flag === undefined ? { error: `The column is ${declared}: enter true, false, 1 or 0.` } : { value: flag };
  }
  if (type.includes('JSON')) {
    try {
      JSON.parse(text);
      return { value: text };
    } catch (error) {
      return { error: `The column is ${declared}, and the value is not valid JSON: ${error.message}` };
    }
  }
  if (/NUMERIC|DECIMAL/.test(type)) {
    // SQLite turns the text into an INTEGER or REAL itself, without losing digits.
    return NUMBER.test(trimmed) ? { value: trimmed } : { error: `The column is ${declared}: enter a number.` };
  }
  return { value: text };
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

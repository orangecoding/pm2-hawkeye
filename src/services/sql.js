/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Helpers of the SQL Explorer that need no DOM: finding the statement under
 * the cursor, PostgreSQL URLs, tab titles, CSV and the stored query tabs.
 */

/** Most query tabs kept. */
export const MAX_TABS = 30;

/** Row limits the toolbar offers; the server accepts up to 10 000. */
export const ROW_LIMITS = [100, 500, 1000, 5000];

/** Longest tab title taken from a comment. */
const MAX_TITLE_LENGTH = 40;

/**
 * Whether a piece of SQL holds anything but whitespace, comments and
 * semicolons, so a stray `;` is no statement of its own.
 *
 * @param {string} text
 * @returns {boolean}
 */
function hasCode(text) {
  return /[^\s;]/.test(text.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, ''));
}

/**
 * Split a script into statements at the semicolons that end them, skipping
 * semicolons in strings, quoted names, comments and PostgreSQL dollar
 * quotes (`$$ ... $$`, `$body$ ... $body$`).
 *
 * @param {string} text
 * @returns {{ start: number, end: number, text: string }[]} Statements that
 *   hold code, with their offsets; `end` is after the semicolon.
 */
export function splitStatements(text) {
  const ranges = [];
  const n = text.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      // A doubled quote is an escaped one and does not end the string.
      let j = i + 1;
      while (j < n && !(text[j] === ch && text[j + 1] !== ch)) j += text[j] === ch ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64))?.[0];
      if (tag) {
        const end = text.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        continue;
      }
    }
    if (ch === ';') {
      ranges.push({ start, end: i + 1 });
      start = i + 1;
    }
    i += 1;
  }
  if (start < n) ranges.push({ start, end: n });
  return ranges.map((r) => ({ ...r, text: text.slice(r.start, r.end) })).filter((r) => hasCode(r.text));
}

/**
 * The statement to run for a cursor position: the one the cursor is in, or
 * the one before when the cursor sits in the blank space after it.
 *
 * @param {string} text
 * @param {number} position - Cursor offset.
 * @returns {{ start: number, end: number, text: string } | null}
 */
export function statementAt(text, position) {
  const statements = splitStatements(text);
  if (statements.length === 0) return null;
  let chosen = statements[0];
  for (const statement of statements) {
    const codeStart = statement.start + statement.text.search(/\S/);
    if (position >= codeStart) chosen = statement;
  }
  return chosen;
}

/**
 * Tidy a statement for sending: trimmed, without its final semicolon.
 *
 * @param {string} text
 * @returns {string}
 */
export function cleanStatement(text) {
  return text.trim().replace(/;\s*$/, '').trimEnd();
}

/**
 * Read a PostgreSQL connection URL into the fields of the dialog.
 *
 * @param {string} input - e.g. `postgresql://user:secret@db.example:5432/app?sslmode=require`.
 * @returns {{ host: string, port: number, user: string, password: string, database: string,
 *   ssl: 'disable'|'require'|'verify-full' } | null} Null when it is no such URL, also when a
 *   `%` in it starts no escape (a literal `%` is written `%25`).
 */
export function parsePostgresUrl(input) {
  let url;
  try {
    url = new URL(String(input).trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return null;
  if (!url.hostname) return null;
  const mode = url.searchParams.get('sslmode');
  let ssl = 'disable';
  if (mode === 'verify-full' || mode === 'verify-ca') ssl = 'verify-full';
  else if (mode === 'require' || mode === 'prefer' || mode === 'allow') ssl = 'require';
  try {
    return {
      host: decodeURIComponent(url.hostname.replace(/^\[|\]$/g, '')),
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres',
      ssl,
    };
  } catch (err) {
    if (err instanceof URIError) return null;
    throw err;
  }
}

/**
 * The URL of a PostgreSQL connection, without its password.
 *
 * @param {{ host: string, port: number|string, user: string, database: string, ssl: string }} fields
 * @returns {string}
 */
export function buildPostgresUrl({ host, port, user, database, ssl }) {
  const shownHost = String(host || 'localhost').includes(':') ? `[${host}]` : host || 'localhost';
  const userPart = user ? `${encodeURIComponent(user)}@` : '';
  const query = ssl && ssl !== 'disable' ? `?sslmode=${ssl}` : '';
  return `postgresql://${userPart}${shownHost}:${port || 5432}/${encodeURIComponent(database || 'postgres')}${query}`;
}

/**
 * Title of a query tab: the text of a `--` comment before the first
 * statement, else the tab's own name.
 *
 * @param {string} sql
 * @param {string} fallback
 * @returns {string}
 */
export function tabTitle(sql, fallback) {
  for (const line of String(sql).split('\n')) {
    const comment = /^\s*--\s*(.*\S)\s*$/.exec(line);
    if (comment) {
      const text = comment[1];
      return text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH - 1)}…` : text;
    }
    if (line.trim()) break;
  }
  return fallback;
}

/**
 * The next free "Query N" name.
 *
 * @param {{ name: string }[]} tabs
 * @returns {string}
 */
export function nextQueryName(tabs) {
  const used = tabs.map((t) => Number(/^Query (\d+)$/.exec(t.name)?.[1] ?? 0));
  return `Query ${Math.max(0, ...used) + 1}`;
}

/**
 * A name in double quotes, as SQL identifiers are quoted in PostgreSQL and SQLite.
 *
 * @param {string} name
 * @returns {string}
 */
export function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * The query a click on a table opens.
 *
 * @param {string|null} schema - Null for SQLite.
 * @param {string} table
 * @returns {string}
 */
export function tableQuery(schema, table) {
  const target = schema ? `${quoteIdent(schema)}.${quoteIdent(table)}` : quoteIdent(table);
  return `SELECT * FROM ${target}\nLIMIT 100;`;
}

/**
 * A result as CSV (RFC 4180): fields with a comma, quote or line break are
 * quoted, NULL is an empty field.
 *
 * @param {{ name: string }[]} columns
 * @param {unknown[][]} rows
 * @returns {string}
 */
export function toCsv(columns, rows) {
  const field = (value) => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.map((c) => field(c.name)), ...rows.map((row) => row.map(field))].map((r) => r.join(',')).join('\r\n');
}

/**
 * A result as tab-separated text for the clipboard, which spreadsheets paste
 * into cells. Tabs and line breaks inside values become spaces.
 *
 * @param {{ name: string }[]} columns
 * @param {unknown[][]} rows
 * @returns {string}
 */
export function toTsv(columns, rows) {
  const field = (value) => (value === null || value === undefined ? '' : String(value).replace(/[\t\r\n]+/g, ' '));
  return [columns.map((c) => field(c.name)), ...rows.map((row) => row.map(field))].map((r) => r.join('\t')).join('\n');
}

/**
 * Whether a column holds numbers, so the grid aligns it to the right.
 *
 * @param {string|null} type - Column type as the server names it.
 * @returns {boolean}
 */
export function isNumericType(type) {
  return /^(int[248]?|integer|smallint|bigint|tinyint|mediumint|real|float[48]?|double|numeric|decimal|oid|money)\b/i.test(
    type ?? '',
  );
}

/**
 * Why a cell of a result cannot be edited, or null when it can. The server
 * marks a result `editable` when its columns come from one table and hold
 * that table's primary key.
 *
 * @param {{ editable?: { table: string, columns: (string|null)[] } | null } | null} result
 * @param {number} column - Index of the result column.
 * @param {boolean} readOnly - Whether the connection is read only.
 * @returns {string|null}
 */
export function cellEditProblem(result, column, readOnly) {
  const editable = result?.editable;
  if (!editable) return 'Cells can be edited when the result comes from one table and holds its primary key.';
  if (editable.columns[column] == null) return `This column is computed, not a column of ${editable.table}.`;
  if (readOnly) return 'The connection is read only. Turn off Read only in its settings to edit cells.';
  return null;
}

/**
 * The body of a cell edit for `POST /api/sql/connections/:id/cell`: the
 * table and column, the primary key of the row and the value it showed.
 *
 * @param {{ editable: { schema: string, table: string, columns: (string|null)[], key: number[] },
 *   rows: unknown[][] }} result
 * @param {number} row - Index of the row.
 * @param {number} column - Index of the column.
 * @param {string} value - The new value.
 * @returns {object}
 */
export function cellEditRequest(result, row, column, value) {
  const { schema, table, columns, key } = result.editable;
  const cells = result.rows[row];
  return {
    schema,
    table,
    column: columns[column],
    key: key.map((index) => ({ column: columns[index], value: cells[index] })),
    shown: cells[column],
    value,
  };
}

/**
 * A result with one cell replaced, the rows of the result unchanged.
 *
 * @param {{ rows: unknown[][] }} result
 * @param {number} row
 * @param {number} column
 * @param {unknown} value
 * @returns {object}
 */
export function withCell(result, row, column, value) {
  const rows = result.rows.slice();
  rows[row] = rows[row].slice();
  rows[row][column] = value;
  return { ...result, rows };
}

/**
 * Tables and their columns for the editor's completion: `{ schema: { table: [columns] } }`.
 *
 * @param {{ schemas: { name: string, tables: object[], views: object[] }[] } | null} schema
 * @returns {Record<string, Record<string, string[]>>}
 */
export function completionSchema(schema) {
  const namespace = {};
  for (const s of schema?.schemas ?? []) {
    namespace[s.name] = {};
    for (const relation of [...s.tables, ...s.views]) {
      namespace[s.name][relation.name] = relation.columns.map((c) => c.name);
    }
  }
  return namespace;
}

/**
 * The database a tab or tree node points at when it is another one than the
 * connection's own. A PostgreSQL server holds several databases and each
 * needs its own connection; SQLite has only the file.
 *
 * @param {{ type: string, database?: string } | null | undefined} connection
 * @param {string|null|undefined} database
 * @returns {string|null} Null for the connection's own database and for SQLite.
 */
export function otherDatabase(connection, database) {
  if (!connection || connection.type !== 'postgres' || !database) return null;
  return database === connection.database ? null : database;
}

/**
 * Key of a loaded schema in the page state: the connection, and the
 * database when it is not the connection's own.
 *
 * @param {string} connectionId
 * @param {string|null} database - What otherDatabase returned.
 * @returns {string}
 */
export function schemaKey(connectionId, database) {
  return database ? `${connectionId}/d:${database}` : connectionId;
}

/**
 * Read the query tabs kept in this browser, dropping anything malformed.
 *
 * @param {unknown} stored - What readPreference returned.
 * @returns {{ tabs: { id: string, name: string, connectionId: string|null, database: string|null, sql: string }[],
 *   activeId: string|null }}
 */
export function restoreTabs(stored) {
  const list = Array.isArray(stored?.tabs) ? stored.tabs : [];
  const tabs = list
    .filter((t) => t && typeof t.id === 'string' && typeof t.sql === 'string')
    .slice(0, MAX_TABS)
    .map((t) => ({
      id: t.id,
      name: typeof t.name === 'string' && t.name ? t.name : 'Query',
      connectionId: typeof t.connectionId === 'string' ? t.connectionId : null,
      database: typeof t.database === 'string' && t.database ? t.database : null,
      sql: t.sql,
    }));
  const activeId = tabs.some((t) => t.id === stored?.activeId) ? stored.activeId : (tabs[0]?.id ?? null);
  return { tabs, activeId };
}

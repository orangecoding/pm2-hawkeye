/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Helpers of the Database page and its migration assistant that need no DOM:
 * labels, the TLS default, the request body, progress and time wording, the
 * merge of migration states that arrive over the WebSocket and HTTP, and the
 * note that carries a migration across the sign-in after the restart.
 */

import { parsePostgresUrl } from './sql.js';
import { formatDateTime } from './format.js';

/** @typedef {{ id: string, status: 'ok'|'warning'|'error', title: string, detail: string }} CheckItem */
/**
 * @typedef {{ id: string, direction: 'to-postgres'|'to-sqlite', phase: 'preparing'|'copying'|'comparing'|'restarting'|'waiting-restart'|'failed'|'cancelled', tables: { name: string, total: number, copied: number, status: 'waiting'|'copying'|'done' }[], copiedRows: number, totalRows: number, startedAt: number, error?: string }} MigrationState
 */
/** @typedef {{ host: string, port: string|number, database: string, user: string, password: string, sslMode: 'disable'|'require'|'verify-full', caFile: string }} PgFields */
/** @typedef {{ id: string, to: 'sqlite'|'postgres', startedAt: number, endedAt?: number, rows?: number, role?: string|null, envKeys?: string[] }} MigrationNote */

/** The steps of the assistant, in order. */
export const ASSISTANT_STEPS = ['Target', 'Check', 'Overview', 'Copy', 'Done'];

/** How the page names each client. */
export const CLIENT_NAMES = Object.freeze({ sqlite: 'SQLite', postgres: 'PostgreSQL' });

/** What each of Hawkeye's tables holds, for the Overview step. */
export const TABLE_HOLDS = Object.freeze({
  monitored_processes: 'Monitored apps, alert rules',
  deployments: 'Deployments',
  alerting_settings: 'Alerting, MCP, backup, sign-in',
  sql_connections: 'SQL Explorer connections',
  passkeys: 'Passkeys',
  deployment_history: 'Deploy history',
  log_entries: 'Log history',
  metrics_history: 'CPU and memory',
  custom_metrics_history: 'Application metrics',
  host_metrics_history: 'Host CPU, RAM, disk',
});

/** Names of the database and the dedicated user Hawkeye creates, as the server checks them. */
const NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/** Phases in which a run still goes on, the restart included. */
const ACTIVE_PHASES = new Set(['preparing', 'copying', 'comparing', 'restarting', 'waiting-restart']);

/** How far a phase is along; the four ends share the last rank. */
const PHASE_RANK = { preparing: 0, copying: 1, comparing: 2 };

/**
 * Rows a migration copies per second, roughly, for the estimate of the
 * Overview step. A local run copied about 115,000 rows a second; a server
 * across a network is slower, so the estimate stays on the safe side.
 */
const ROWS_PER_SECOND = 40_000;

/** Key of the note in sessionStorage. */
const NOTE_KEY = 'hawkeye.databaseMigration';

/** sessionStorage key of the id of an ended run whose view was closed. */
const DISMISSED_KEY = 'hawkeye.databaseMigrationDismissed';

/**
 * The other client of a migration.
 *
 * @param {'sqlite'|'postgres'} client - The client in use.
 * @returns {'sqlite'|'postgres'}
 */
export function otherClient(client) {
  return client === 'postgres' ? 'sqlite' : 'postgres';
}

/**
 * The label of the button that starts the assistant.
 *
 * @param {'sqlite'|'postgres'} client - The client in use.
 * @returns {string}
 */
export function migrateLabel(client) {
  return `Migrate to ${CLIENT_NAMES[otherClient(client)]}`;
}

/**
 * Whether a PostgreSQL host is this machine: `localhost`, a loopback address
 * or a socket directory. The same rule as the server's.
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isLocalHost(host) {
  const value = String(host ?? '').trim();
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value.startsWith('/');
}

/**
 * The TLS mode the form starts with: off on this machine, on (without a
 * certificate check) for any other host. The same rule as the server's.
 *
 * @param {string} host
 * @returns {'disable'|'require'}
 */
export function defaultSslMode(host) {
  return isLocalHost(host) ? 'disable' : 'require';
}

/**
 * What a TLS mode leaves open, for the database card.
 *
 * @param {string} sslMode
 * @param {string} host
 * @returns {{ text: string, warn: boolean } | null} Null when nothing is open.
 */
export function tlsNote(sslMode, host) {
  if (sslMode === 'require') return { text: 'certificate not checked', warn: true };
  if (sslMode === 'disable' && !isLocalHost(host)) return { text: 'not encrypted', warn: true };
  return null;
}

/**
 * The version number of a PostgreSQL server, without the build note some
 * packages add to `server_version` (`16.4 (Debian 16.4-1.pgdg120+2)`).
 *
 * @param {string | null | undefined} version
 * @returns {string} e.g. `16.4`; empty when there is none.
 */
export function serverVersionLabel(version) {
  const text = String(version ?? '').trim();
  return /^\d+(?:\.\d+)*/.exec(text)?.[0] ?? text;
}

/**
 * Whether the checklist lets the assistant go on: no item is an error.
 *
 * @param {CheckItem[]} items
 * @returns {boolean}
 */
export function canContinue(items) {
  return items.every((item) => item.status !== 'error');
}

/**
 * The share of rows copied, as a whole percentage. It reads 100 only once
 * every row is copied.
 *
 * @param {Pick<MigrationState, 'copiedRows'|'totalRows'> | null} state
 * @returns {number} 0 to 100.
 */
export function progressPercent(state) {
  const total = state?.totalRows ?? 0;
  const copied = state?.copiedRows ?? 0;
  if (total <= 0) return 0;
  if (copied >= total) return 100;
  return Math.max(0, Math.min(99, Math.round((copied / total) * 100)));
}

/**
 * Read a pasted connection URL into the fields of the Target step. Only what
 * the URL names is returned: a URL without a database, a user, a password
 * or an `sslmode` leaves those fields as they are.
 *
 * @param {string} text - e.g. `postgres://user:secret@db.internal:5432/hawkeye?sslmode=require`.
 * @returns {Partial<PgFields> | null} Null when it is no PostgreSQL URL, also when a `%` in
 *   it starts no escape (`parsePostgresUrl`).
 */
export function fieldsFromUrl(text) {
  const parsed = parsePostgresUrl(text);
  if (!parsed) return null;
  const url = new URL(String(text).trim());
  /** @type {Partial<PgFields>} */
  const fields = { host: parsed.host, port: parsed.port };
  if (parsed.user) fields.user = parsed.user;
  if (parsed.password) fields.password = parsed.password;
  if (url.pathname.replace(/^\//, '')) fields.database = parsed.database;
  if (url.searchParams.has('sslmode')) fields.sslMode = parsed.ssl;
  return fields;
}

/**
 * Why a name for the dedicated user does not work, or null when it does.
 *
 * @param {string} name
 * @returns {string | null}
 */
export function roleNameProblem(name) {
  return NAME_PATTERN.test(name)
    ? null
    : 'Use lowercase letters, digits and underscores, at most 63, not starting with a digit.';
}

/**
 * The body of POST /api/database/check and /api/database/migrate for a
 * target. The CA file goes along only with `verify-full`.
 *
 * @param {'sqlite'|'postgres'} target
 * @param {PgFields} fields - The PostgreSQL fields of the form.
 * @param {string} sqlitePath - The file of an SQLite target.
 * @returns {object}
 */
export function targetRequest(target, fields, sqlitePath) {
  if (target === 'sqlite') return { target: 'sqlite', path: String(sqlitePath ?? '').trim() };
  return {
    target: 'postgres',
    host: String(fields.host ?? '').trim(),
    port: String(fields.port ?? '').trim(),
    database: String(fields.database ?? '').trim(),
    user: String(fields.user ?? '').trim(),
    password: fields.password ?? '',
    sslMode: fields.sslMode,
    caFile: fields.sslMode === 'verify-full' ? String(fields.caFile ?? '').trim() || null : null,
  };
}

/**
 * A PostgreSQL target in the shape of a connection string, without its
 * password: `user@host:port/database`.
 *
 * @param {{ user: string, host: string, port: string|number, database: string }} fields
 * @returns {string}
 */
export function targetLabel({ user, host, port, database }) {
  return `${user}@${host}:${port || 5432}/${database || 'hawkeye'}`;
}

/**
 * Whether a migration still runs, its restart included.
 *
 * @param {Pick<MigrationState, 'phase'> | null | undefined} state
 * @returns {boolean}
 */
export function migrationActive(state) {
  return Boolean(state) && ACTIVE_PHASES.has(state.phase);
}

/**
 * Merge a state that arrived (over the WebSocket, as the answer of a GET or
 * of the migrate request) into the one the page shows. Answers of one run can
 * arrive out of order, so the one further along wins; another run replaces
 * the old one, and a process without a run (`null`, after a restart) has none.
 *
 * @param {MigrationState | null} current
 * @param {MigrationState | null} incoming
 * @returns {MigrationState | null}
 */
export function mergeMigrationState(current, incoming) {
  if (!incoming) return null;
  if (!current || current.id !== incoming.id) return incoming;
  const rank = (state) => PHASE_RANK[state.phase] ?? 3;
  if (rank(incoming) !== rank(current)) return rank(incoming) > rank(current) ? incoming : current;
  return incoming.copiedRows >= current.copiedRows ? incoming : current;
}

/**
 * The tables of the Copy step: those of the run, or, before the copy starts,
 * those of the database in use, all waiting.
 *
 * @param {Pick<MigrationState, 'tables'> | null} state
 * @param {Record<string, number> | null} rows - Rows per table of the database in use.
 * @returns {MigrationState['tables']}
 */
export function tablesOf(state, rows) {
  if (state?.tables?.length) return state.tables;
  return Object.entries(rows ?? {}).map(([name, total]) => ({ name, total, copied: 0, status: 'waiting' }));
}

/**
 * A count with thousands separators, e.g. `1,413,252`.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatCount(value) {
  return Number(value ?? 0).toLocaleString('en-US');
}

/**
 * A duration in minutes and seconds, e.g. `50 s`, `1 min 52 s` or `2 min`.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function describeSeconds(seconds) {
  const total = Math.max(1, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes === 0) return `${rest} s`;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/**
 * A rough estimate of how long the copy of `totalRows` takes, in words.
 *
 * @param {number} totalRows
 * @returns {string} e.g. `under a minute` or `about 2 minutes`.
 */
export function copyEstimate(totalRows) {
  const seconds = totalRows / ROWS_PER_SECOND;
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/**
 * The seconds left of a copy at the rate seen since the first sample, which
 * the page took with its own clock (the server's clock may differ).
 *
 * @param {{ at: number, copied: number } | null} first - The first sample the page saw.
 * @param {Pick<MigrationState, 'copiedRows'|'totalRows'>} current
 * @param {number} now
 * @returns {number | null} Null while there is no rate yet.
 */
export function remainingSeconds(first, current, now) {
  if (!first) return null;
  const rows = current.copiedRows - first.copied;
  const elapsed = now - first.at;
  if (rows <= 0 || elapsed <= 0) return null;
  return Math.round(((current.totalRows - current.copiedRows) * elapsed) / rows / 1000);
}

/**
 * When a migration ran: `Today 14:30`, `Yesterday 09:05`, or the date.
 *
 * @param {number} at - Unix ms.
 * @param {number} [now]
 * @returns {string}
 */
export function formatWhen(at, now = Date.now()) {
  const day = (time) => new Date(time).toDateString();
  const time = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (day(at) === day(now)) return `Today ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day(at) === yesterday.toDateString()) return `Yesterday ${time}`;
  return formatDateTime(at);
}

/**
 * Note a migration that is about to restart Hawkeye. The restart ends every
 * session, so the page that watched the run is gone when Hawkeye is back;
 * the note lets the page after the next sign-in show the outcome. It holds
 * no password.
 *
 * @param {MigrationNote} note
 * @param {Storage} [storage]
 */
export function rememberMigration(note, storage = globalThis.sessionStorage) {
  try {
    storage?.setItem(NOTE_KEY, JSON.stringify(note));
  } catch {
    // Without storage the outcome shows under Last migration only.
  }
}

/**
 * The note of `rememberMigration`, or null.
 *
 * @param {Storage} [storage]
 * @returns {MigrationNote | null}
 */
export function recallMigration(storage = globalThis.sessionStorage) {
  try {
    const note = JSON.parse(storage?.getItem(NOTE_KEY) ?? 'null');
    return note && typeof note.id === 'string' && typeof note.startedAt === 'number' ? note : null;
  } catch {
    return null;
  }
}

/**
 * Drop the note of `rememberMigration`.
 *
 * @param {Storage} [storage]
 */
export function forgetMigration(storage = globalThis.sessionStorage) {
  try {
    storage?.removeItem(NOTE_KEY);
  } catch {
    // Nothing to drop.
  }
}

/**
 * Remember that the view of an ended run was closed, so it stays closed on
 * the next visit of the Database page.
 *
 * @param {string | null} id - Run id, null to forget.
 * @param {Storage} [storage]
 * @returns {void}
 */
export function rememberDismissedRun(id, storage = globalThis.sessionStorage) {
  try {
    if (id) storage?.setItem(DISMISSED_KEY, id);
    else storage?.removeItem(DISMISSED_KEY);
  } catch {
    // Without storage the view comes back on the next visit.
  }
}

/**
 * The id stored by `rememberDismissedRun`, or null.
 *
 * @param {Storage} [storage]
 * @returns {string | null}
 */
export function recallDismissedRun(storage = globalThis.sessionStorage) {
  try {
    return storage?.getItem(DISMISSED_KEY) ?? null;
  } catch {
    return null;
  }
}

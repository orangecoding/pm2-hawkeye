/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { DatabaseUnavailableError } from '../../lib/storage/postgresAdapter.js';

/**
 * The error a PostgreSQL connection that is refused turns into.
 *
 * @returns {DatabaseUnavailableError}
 */
export function unavailableError() {
  return new DatabaseUnavailableError(
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
  );
}

/**
 * A stand-in for the shared database while the server is away: every call
 * rejects with `DatabaseUnavailableError`. Install it with `swapDb`.
 *
 * @param {{ dialect?: 'sqlite'|'postgres' }} [options]
 * @returns {import('../../lib/storage/sqliteAdapter.js').DbAdapter}
 */
export function unavailableDb({ dialect = 'postgres' } = {}) {
  const fail = async () => {
    throw unavailableError();
  };
  return { dialect, get: fail, all: fail, run: fail, exec: fail, transaction: fail, close: async () => {} };
}

/**
 * Replace the logger's methods so a test can read what was logged, and keep
 * the output quiet.
 *
 * @param {object} logger - The default export of lib/service/logger.js.
 * @returns {{ lines: string[], restore: () => void }}
 */
export function captureLogs(logger) {
  const lines = [];
  const original = { info: logger.info, warn: logger.warn, error: logger.error, debug: logger.debug };
  for (const level of Object.keys(original)) {
    logger[level] = (...args) => lines.push(`${level.toUpperCase()} ${args.join(' ')}`);
  }
  return {
    lines,
    restore: () => Object.assign(logger, original),
  };
}

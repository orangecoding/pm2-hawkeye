/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Read and write Hawkeye's own .env file (config.ENV_FILE_PATH), the store of
 * the General settings. Shared by the General settings routes and by backup
 * and restore, so the merge rules live in one place.
 */

import fs from 'node:fs';
import config from '../config.js';

const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
const ENV_LINE = /^([A-Z_][A-Z0-9_]*)=(.*)$/;

/**
 * The content of Hawkeye's .env file, or an empty string when it is missing.
 *
 * @returns {string}
 */
function readContent() {
  try {
    return fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Every KEY=VALUE pair of Hawkeye's .env file, sensitive keys included.
 * Comments and blank lines are skipped. Callers that answer a browser filter
 * the sensitive keys themselves.
 *
 * @returns {Record<string, string>} Empty when the file does not exist.
 */
export function readHawkeyeEnv() {
  /** @type {Record<string, string>} */
  const result = {};
  for (const line of readContent().split('\n')) {
    const match = line.match(ENV_LINE);
    if (match) result[match[1]] = match[2];
  }
  return result;
}

/**
 * Merge values into Hawkeye's .env file: a key already in the file gets its
 * line replaced, a new key is appended. Comments and unrelated lines stay.
 * Values are written verbatim, so a line break would inject further entries
 * and is refused.
 *
 * @param {Record<string, string>} values - Raw env key names to values.
 * @returns {void}
 * @throws {Error} When a key is not an env key or a value holds a line break.
 */
export function writeHawkeyeEnv(values) {
  const updates = new Map();
  for (const [key, value] of Object.entries(values)) {
    if (!ENV_KEY.test(key)) throw new Error(`"${key}" is not an env key.`);
    const text = String(value);
    if (/[\r\n]/.test(text)) throw new Error(`The value of ${key} must not contain a line break.`);
    updates.set(key, text);
  }

  const found = new Set();
  const lines = readContent()
    .split('\n')
    .map((line) => {
      const match = line.match(ENV_LINE);
      if (match && updates.has(match[1])) {
        found.add(match[1]);
        return `${match[1]}=${updates.get(match[1])}`;
      }
      return line;
    });
  for (const [key, value] of updates) {
    if (!found.has(key)) lines.push(`${key}=${value}`);
  }
  fs.writeFileSync(config.ENV_FILE_PATH, lines.join('\n'), 'utf8');
}

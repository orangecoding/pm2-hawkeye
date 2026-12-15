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
import dotenv from 'dotenv';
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
 * Every KEY=VALUE pair of Hawkeye's .env file, sensitive keys included, parsed
 * the way dotenv does (quotes removed, `#` comments cut). Callers that answer
 * a browser filter the sensitive keys themselves.
 *
 * @returns {Record<string, string>} Empty when the file does not exist.
 */
export function readHawkeyeEnv() {
  return dotenv.parse(readContent());
}

/**
 * The right-hand side of `KEY=` for a value, so that dotenv reads it back
 * unchanged: bare when it holds no space, `#`, quote or backslash, else in
 * single quotes, else in double quotes (no `"` or backslash inside), else in
 * backticks.
 *
 * @param {string} value
 * @param {string} [key] - Only used in the error message.
 * @returns {string}
 * @throws {Error} When no quoting can hold the value.
 */
export function formatEnvValue(value, key = 'a value') {
  if (/^[^\s#'"`\\]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"') && !value.includes('\\')) return `"${value}"`;
  if (!value.includes('`')) return `\`${value}\``;
  throw new Error(`The value of ${key} cannot be stored in .env.`);
}

/**
 * Merge values into Hawkeye's .env file: a key already in the file gets its
 * line replaced, a new key is appended, a key set to null is removed.
 * Comments and unrelated lines stay. Values are quoted by `formatEnvValue`.
 * A line break would inject further entries and is refused. The file is
 * written with mode 0600 through a temp file and a rename (see
 * `writeFileAtomic`), since it holds the password hash and the database
 * password.
 *
 * @param {Record<string, string|null>} values - Raw env key names to values.
 * @returns {void}
 * @throws {Error} When a key is not an env key, or a value holds a line break or cannot be quoted.
 */
export function writeHawkeyeEnv(values) {
  /** @type {Map<string, string|null>} */
  const updates = new Map();
  for (const [key, value] of Object.entries(values)) {
    if (!ENV_KEY.test(key)) throw new Error(`"${key}" is not an env key.`);
    if (value === null) {
      updates.set(key, null);
      continue;
    }
    const text = String(value);
    if (/[\r\n]/.test(text)) throw new Error(`The value of ${key} must not contain a line break.`);
    updates.set(key, `${key}=${formatEnvValue(text, key)}`);
  }

  const found = new Set();
  /** @type {string[]} */
  const lines = [];
  for (const line of readContent().split('\n')) {
    const match = line.match(ENV_LINE);
    if (match && updates.has(match[1])) {
      found.add(match[1]);
      const replacement = updates.get(match[1]);
      if (replacement !== null) lines.push(replacement);
    } else {
      lines.push(line);
    }
  }
  for (const [key, line] of updates) {
    if (!found.has(key) && line !== null) lines.push(line);
  }
  writeFileAtomic(config.ENV_FILE_PATH, lines.join('\n'));
}

/**
 * Replace a file with new content so that a crash or a full disk never leaves
 * it half written: the content goes to a temp file in the same folder (mode
 * 0600), is flushed to disk and renamed over the file. A failure removes the
 * temp file and leaves the old file as it was. A symlink is followed, the
 * file it points to is the one replaced.
 *
 * @param {string} file
 * @param {string} content
 * @returns {void}
 */
function writeFileAtomic(file, content) {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    // The file does not exist yet.
  }
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    // The mode of the temp file went through the umask.
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } catch (err) {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

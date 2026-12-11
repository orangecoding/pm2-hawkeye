/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The env file of a deployment, as the deploy form edits it.
 *
 * Only an absolute path outside the app folder can be edited: a relative one
 * is a file from the repository, and anything inside the app folder lives in
 * a release and would be gone after the next deploy. Hawkeye's own .env is
 * off limits, it holds the login. Files are written for their owner only
 * (mode 600, folders 700), through a temp file and a rename, so the app never
 * reads half a file.
 *
 * Agents (the update_env_file MCP tool) change single variables through
 * {@link updateEnvContent} instead, since they never get to read a value.
 *
 * Everything here is synchronous: env files are small, and the deployment
 * operations that write them are synchronous too.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import config from '../config.js';
import { releasesDir } from './releases.js';

/** Longest path accepted. */
const MAX_PATH_LENGTH = 500;

/** Largest content accepted, in bytes. */
export const MAX_ENV_FILE_BYTES = 64 * 1024;

/** Largest single value {@link updateEnvContent} writes, in bytes. */
const MAX_ENV_VALUE_BYTES = 8 * 1024;

/** A variable name as shells and PM2 take it. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Values dotenv reads unquoted exactly as written. */
const PLAIN_VALUE = /^[A-Za-z0-9_\-.:/@+,=%~]*$/;

/** A variable line: optional `export`, the name, `=`, the raw value. */
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*)$/;

/** `.env`, `.env.production`, `app.env`. */
const ENV_FILE_NAME = /^(\.env(\..+)?|.+\.env)$/;

/**
 * The path with every symlink in its existing part resolved, so two names of
 * the same file compare equal. The part that does not exist yet is appended
 * as it is.
 *
 * @param {string} target - Absolute path.
 * @returns {string}
 */
function realPath(target) {
  let existing = target;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return target;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** True when `target` is `folder` or inside it. */
function isInside(target, folder) {
  return target === folder || target.startsWith(`${folder}${path.sep}`);
}

/**
 * Check that a path may be edited as a deployment's env file.
 *
 * @param {unknown} value
 * @param {{ deployPath?: string }} [opts] - The deployment's app path; files
 *   in it or in its releases are refused.
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
export function checkEnvFilePath(value, { deployPath } = {}) {
  if (typeof value !== 'string' || !path.posix.isAbsolute(value)) {
    return { ok: false, error: 'Only an absolute env file path can be edited here.' };
  }
  if (value.length > MAX_PATH_LENGTH || value.includes('\0') || path.posix.normalize(value) !== value) {
    return { ok: false, error: 'The env file path is not a plain absolute path.' };
  }
  if (!ENV_FILE_NAME.test(path.posix.basename(value))) {
    return { ok: false, error: 'The file name has to be .env, .env.<name> or <name>.env.' };
  }

  const real = realPath(value);
  if (real === realPath(config.ENV_FILE_PATH)) {
    return { ok: false, error: "That is Hawkeye's own .env file." };
  }
  if (deployPath) {
    const inApp = [deployPath, releasesDir(deployPath)].some(
      (folder) => isInside(value, folder) || isInside(real, realPath(folder)),
    );
    if (inApp) {
      return {
        ok: false,
        error:
          'That path is inside the app folder, which every deploy replaces. Put the file elsewhere, or add it to Shared paths.',
      };
    }
  }
  return { ok: true, path: value };
}

/**
 * Normalize the content typed into the editor: LF line endings and a final
 * newline.
 *
 * @param {unknown} value
 * @returns {{ ok: true, content: string } | { ok: false, error: string }}
 */
export function normalizeEnvContent(value) {
  if (typeof value !== 'string' || value.includes('\0')) {
    return { ok: false, error: 'The env file content has to be text.' };
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_ENV_FILE_BYTES) {
    return { ok: false, error: `The env file content is larger than ${MAX_ENV_FILE_BYTES / 1024} KB.` };
  }
  const content = value.replace(/\r\n?/g, '\n');
  return { ok: true, content: content && !content.endsWith('\n') ? `${content}\n` : content };
}

/**
 * lstat that answers null for a missing path.
 *
 * @param {string} target
 * @returns {fs.Stats | null}
 */
function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * @param {string} target
 * @returns {Error}
 */
function notAFile(target) {
  return new Error(`${target} is not a regular file.`);
}

/**
 * Read an env file.
 *
 * @param {string} target - A path {@link checkEnvFilePath} accepted.
 * @returns {{ exists: boolean, content: string }}
 * @throws {Error} When something other than a regular file is at the path.
 */
export function readEnvFile(target) {
  const stat = lstatOrNull(target);
  if (!stat) return { exists: false, content: '' };
  if (!stat.isFile()) throw notAFile(target);
  return { exists: true, content: fs.readFileSync(target, 'utf8') };
}

/**
 * Write an env file, creating its folder when it is missing.
 *
 * @param {string} target - A path {@link checkEnvFilePath} accepted.
 * @param {string} content - From {@link normalizeEnvContent}.
 * @returns {void}
 * @throws {Error} When something other than a regular file is at the path.
 */
export function writeEnvFile(target, content) {
  const stat = lstatOrNull(target);
  if (stat && !stat.isFile()) throw notAFile(target);

  const folder = path.dirname(target);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, `.${path.basename(target)}.tmp-${crypto.randomUUID().slice(0, 8)}`);
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * Write a value so that dotenv reads it back unchanged: plain when it can,
 * else in the first quote style that can hold it. dotenv has no escapes
 * except `\\n` and `\\r` in double quotes, so a value with every quote
 * character and a line break cannot be written at all.
 *
 * @param {string} value
 * @returns {string | null} The right-hand side of `KEY=`, or null.
 */
export function formatEnvValue(value) {
  if (PLAIN_VALUE.test(value)) return value;
  if (!value.includes("'") && !/[\r\n]/.test(value)) return `'${value}'`;
  if (!value.includes('`')) return `\`${value}\``;
  if (!value.includes('"') && !value.includes('\\')) {
    return `"${value.replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
  }
  return null;
}

/**
 * Index of the line a quoted value that starts on line `start` ends on. An
 * unquoted value, or one that closes on its own line, ends where it starts.
 *
 * @param {string[]} lines
 * @param {number} start
 * @param {string} value - Raw value of the start line.
 * @returns {number}
 */
function valueEnd(lines, start, value) {
  const quote = value[0];
  if (!["'", '"', '`'].includes(quote) || value.indexOf(quote, 1) !== -1) return start;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].includes(quote)) return i;
  }
  return lines.length - 1;
}

/**
 * Check the variables to set and remove.
 *
 * @param {Record<string, unknown>} set
 * @param {unknown[]} unset
 * @returns {string | null} The problem, naming the variable but never its value.
 */
function checkEnvChanges(set, unset) {
  const names = [...Object.keys(set), ...unset];
  if (names.length === 0) return 'Name at least one variable to set or remove.';
  const bad = names.find((name) => typeof name !== 'string' || !ENV_NAME.test(name));
  if (bad !== undefined) {
    return `${String(bad).slice(0, 64)} is not a valid variable name: letters, digits and _, not starting with a digit.`;
  }
  const both = unset.find((name) => Object.hasOwn(set, name));
  if (both) return `${both} is both set and removed.`;
  for (const [name, value] of Object.entries(set)) {
    if (typeof value !== 'string' || value.includes('\0')) return `The value of ${name} has to be text.`;
    if (Buffer.byteLength(value, 'utf8') > MAX_ENV_VALUE_BYTES) {
      return `The value of ${name} is larger than ${MAX_ENV_VALUE_BYTES / 1024} KB.`;
    }
    if (formatEnvValue(value) === null) {
      return `The value of ${name} has single quotes, backticks, double quotes and a line break or backslash at once, which no .env syntax can hold.`;
    }
  }
  return null;
}

/**
 * Set and remove single variables in the text of an env file. Comments,
 * blank lines and the other variables stay as they are. A variable that is
 * set replaces its first line (and drops repeats of it); a new one is added
 * at the end.
 *
 * @param {string} content - Current file content.
 * @param {{ set?: Record<string, string>, unset?: string[] }} changes
 * @returns {{ ok: true, content: string, changed: string[], added: string[], removed: string[], missing: string[] }
 *   | { ok: false, error: string }} `missing` are names to remove that were not there.
 */
export function updateEnvContent(content, { set = {}, unset = [] }) {
  const problem = checkEnvChanges(set, unset);
  if (problem) return { ok: false, error: problem };

  const text = content.replace(/\r\n?/g, '\n');
  const lines = text === '' ? [] : text.split('\n');
  const trailingNewline = lines.length > 0 && lines.at(-1) === '';
  if (trailingNewline) lines.pop();

  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(ENV_LINE);
    if (!match) {
      out.push(lines[i]);
      continue;
    }
    const [, name, value] = match;
    const end = valueEnd(lines, i, value);
    const block = lines.slice(i, end + 1);
    i = end;
    if (Object.hasOwn(set, name)) {
      if (!seen.has(name)) out.push(`${name}=${formatEnvValue(set[name])}`);
    } else if (!unset.includes(name)) {
      out.push(...block);
    }
    seen.add(name);
  }

  const added = Object.keys(set).filter((name) => !seen.has(name));
  for (const name of added) out.push(`${name}=${formatEnvValue(set[name])}`);
  if (trailingNewline) out.push('');

  return {
    ok: true,
    content: out.join('\n'),
    changed: Object.keys(set).filter((name) => seen.has(name)),
    added,
    removed: unset.filter((name) => seen.has(name)),
    missing: unset.filter((name) => !seen.has(name)),
  };
}

/**
 * Names of the variables in env file content, as dotenv reads them.
 *
 * @param {string} content
 * @returns {string[]}
 */
export function envFileNames(content) {
  return Object.keys(dotenv.parse(content));
}

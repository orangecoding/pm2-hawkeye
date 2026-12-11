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
 * Everything here is synchronous: env files are small, and the deployment
 * operations that write them are synchronous too.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';
import { releasesDir } from './releases.js';

/** Longest path accepted. */
const MAX_PATH_LENGTH = 500;

/** Largest content accepted, in bytes. */
export const MAX_ENV_FILE_BYTES = 64 * 1024;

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

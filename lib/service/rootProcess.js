/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Running a deployed process as root.
 *
 * PM2 runs as a normal user, so a deployment with "Run process as root" is
 * started through `bin/hawkeye-root-node`. That script runs node through
 * `sudo -n` and keeps a stop channel open to it (see the comments there and
 * in `rootGuard.cjs`). This module knows both paths, builds the PM2 options
 * for such a process, and checks before every start that sudo really gives
 * root without asking for a password, so a start fails with a clear message
 * instead of hanging or quietly running as the normal user.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The interpreter PM2 runs for a root process. */
export const ROOT_WRAPPER_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hawkeye-root-node');

/** Preloaded into the root process; stops it when the wrapper says so. */
export const ROOT_GUARD_PATH = path.resolve(__dirname, 'rootGuard.cjs');

/** How long the sudo check may take before it counts as failed. */
const ROOT_CHECK_TIMEOUT_MS = 15_000;

/** Exit code of the check script when sudo ran it, but not as root. */
const NOT_ROOT_EXIT_CODE = 3;

/** Most stderr bytes kept from the check, enough for sudo's one-line errors. */
const MAX_CHECK_STDERR = 4096;

/**
 * Whether a PM2 interpreter is Hawkeye's root wrapper, i.e. whether the
 * process runs as root.
 *
 * @param {string | undefined | null} interpreter - `pm2_env.exec_interpreter`.
 * @returns {boolean}
 */
export function isRootInterpreter(interpreter) {
  return interpreter === ROOT_WRAPPER_PATH;
}

/**
 * Whether a deployment's interpreter setting means node: empty (PM2's
 * default), `node`, or a path whose file name is `node`. Only node can run as
 * root, because the stop guard is a node preload.
 *
 * @param {unknown} interpreter
 * @returns {boolean}
 */
export function isNodeInterpreter(interpreter) {
  if (interpreter == null || interpreter === '') return true;
  return typeof interpreter === 'string' && path.basename(interpreter.trim()) === 'node';
}

/**
 * Whether a path is an executable regular file.
 *
 * @param {string} file
 * @returns {boolean}
 */
function isExecutableFile(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Find an executable the way a shell would: an absolute path as it is, a
 * bare name in the directories of PATH. The path is not resolved further, so
 * a symlink such as Homebrew's /opt/homebrew/bin/node stays valid across
 * upgrades, and it is the path the sudo rule has to name.
 *
 * @param {string} name
 * @param {string} [searchPath] - Defaults to PATH of this process, which PM2
 *   also gives the processes it starts.
 * @returns {string | null}
 */
export function resolveExecutable(name, searchPath = process.env.PATH ?? '') {
  if (path.isAbsolute(name)) {
    return isExecutableFile(name) ? name : null;
  }
  if (name.includes('/')) return null;
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * PM2 options that run a node process as root through the wrapper. The real
 * node comes first in `interpreter_args`, followed by the guard preload and
 * the deployment's own interpreter arguments. treekill is off: PM2 could not
 * signal the root processes anyway, it only signals the wrapper.
 *
 * @param {{ interpreter?: string, interpreterArgs?: string[] }} opts -
 *   The deployment's interpreter setting and its arguments.
 * @returns {{ interpreter: string, interpreter_args: string[], treekill: false }}
 * @throws {Error} When the node interpreter cannot be found.
 */
export function rootStartOptions({ interpreter, interpreterArgs = [] }) {
  const name = interpreter?.trim() || 'node';
  const nodePath = resolveExecutable(name);
  if (!nodePath) {
    throw new Error(`Run as root: node interpreter "${name}" not found on PATH.`);
  }
  return {
    interpreter: ROOT_WRAPPER_PATH,
    interpreter_args: [nodePath, '--require', ROOT_GUARD_PATH, ...interpreterArgs],
    treekill: false,
  };
}

/**
 * Turn a failed sudo check into a message that says what to fix.
 *
 * @param {{ stderr: string, code: number | null, timedOut?: boolean }} result
 * @param {string} nodePath - The node binary the sudo rule must name.
 * @returns {string}
 */
export function explainRootFailure({ stderr, code, timedOut = false }, nodePath) {
  const text = String(stderr ?? '');
  let reason;
  if (timedOut) {
    reason = `the sudo check did not finish within ${ROOT_CHECK_TIMEOUT_MS / 1000} s`;
  } else if (/password is required/i.test(text)) {
    reason = `sudo asks for a password to run ${nodePath} as root. Add the NOPASSWD rule for ${nodePath}`;
  } else if (/not allowed to preserve the environment/i.test(text)) {
    reason = `the sudo rule for ${nodePath} needs the SETENV tag, which keeps the app's environment`;
  } else if (/-C option/i.test(text)) {
    reason = `sudo does not let PM2's connection through. Add "Defaults!${nodePath} closefrom_override"`;
  } else if (/not allowed to execute|not in the sudoers file/i.test(text)) {
    reason = `no sudo rule lets this user run ${nodePath} as root`;
  } else if (code === NOT_ROOT_EXIT_CODE) {
    reason = `${nodePath} ran through sudo, but not as root`;
  } else {
    const detail = text.trim().split('\n')[0] || `exit code ${code}`;
    reason = `the sudo check failed (${detail})`;
  }
  return `Cannot run the process as root: ${reason}. See the README section "Run a process as root".`;
}

/**
 * Run a command with stdin and stdout ignored and collect its stderr. Kills
 * it with SIGKILL after `timeoutMs`; a stop signal would only make the
 * wrapper wait for sudo.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<{ code: number | null, stderr: string, timedOut: boolean }>}
 */
function runCheck(command, args, timeoutMs) {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const finish = (code, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stderr.destroy();
      finish(null, true);
    }, timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_CHECK_STDERR) stderr += chunk;
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

/**
 * Check that the wrapper can run `nodePath` as root right now: sudo without a
 * password, with the environment kept and PM2's connection let through. Runs
 * the same wrapper and sudo flags a real start uses.
 *
 * @param {string} nodePath - Absolute path of the node binary.
 * @param {{ run?: typeof runCheck }} [deps] - Injectable for tests.
 * @returns {Promise<void>}
 * @throws {Error} With a message from {@link explainRootFailure}.
 */
export async function checkRootAccess(nodePath, { run = runCheck } = {}) {
  const script = `process.exit(process.getuid() === 0 ? 0 : ${NOT_ROOT_EXIT_CODE})`;
  const result = await run(ROOT_WRAPPER_PATH, [nodePath, '-e', script], ROOT_CHECK_TIMEOUT_MS);
  if (result.code !== 0) {
    throw new Error(explainRootFailure(result, nodePath));
  }
}

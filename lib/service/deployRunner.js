/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Deployment runner.
 *
 * Orchestrates the full lifecycle of a deployment:
 *   pre_setup -> clone into a new release -> install -> build -> post_setup
 *   -> switch -> pm2 start/restart -> health check (rollback on failure)
 *
 * All shell commands are spawned with argument arrays (never interpolated into
 * shell strings) to prevent injection.  Progress is streamed in real-time via
 * the WebSocket broadcast helper.
 */

import { spawn } from 'node:child_process';
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import config from '../config.js';
import {
  getDeploymentsWithoutHistory,
  recordDeploy,
  setDeploying,
  updateLastDeployed,
  updateWatchState,
} from '../storage/deploymentStorage.js';
import { isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import * as pm2 from './pm2Service.js';
import {
  activeRelease,
  isUnderSharedPath,
  linkSharedPaths,
  listReleases,
  nameRelease,
  newBuildDir,
  parseStatusEntries,
  pruneReleases,
  putLive,
  releaseName,
  releasesDir,
  switchRelease,
} from './releases.js';
import { checkHealth, healthBaseline, HEALTH_POLL_MS, HEALTH_WINDOW_MS } from './healthCheck.js';
import { broadcastDeployProgress } from '../transport/ws.js';
import logger from './logger.js';

// Validation ───────────────────────────────────────────────────────────────

/**
 * Validate a PM2 app name: alphanumeric, dashes and underscores only.
 *
 * Names PM2 would read as something else are rejected: `all` addresses every
 * process, and an all-digit name collides with the numeric pm_id that PM2
 * commands accept, so restarting "pm_id 3" could hit the app named `3`.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function validateAppName(name) {
  return (
    typeof name === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) &&
    !/^\d+$/.test(name) &&
    name.toLowerCase() !== 'all'
  );
}

/**
 * Validate a git branch name.
 *
 * A subset of what `git check-ref-format --branch` accepts, chosen so the
 * value is always read as a branch by git: it must start with a letter or
 * digit (a leading `-` would turn `git fetch origin <branch>` into an option),
 * and it may not contain `..`, `//`, `@{`, whitespace or control characters,
 * or end in `/`, `.` or `.lock`.
 *
 * @param {unknown} branch
 * @returns {boolean}
 */
export function validateBranch(branch) {
  return (
    typeof branch === 'string' &&
    branch.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9._/+@-]*$/.test(branch) &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.includes('@{') &&
    !/(?:\/|\.|\.lock)$/.test(branch)
  );
}

/**
 * Validate a repository URL.
 *
 * Accepted forms:
 *   - HTTPS: github.com or gitlab.com only (e.g. https://github.com/user/repo.git)
 *   - SSH URL: ssh://[user@]host/path (e.g. ssh://git@github.com/user/repo.git)
 *   - SCP-style SSH: user@host:path (e.g. git@github.com:user/repo.git)
 *
 * SSH addresses are accepted without host restriction because `git clone` will
 * reject invalid hosts on its own, and the server SSH key / known_hosts
 * configuration controls which remote hosts are trusted.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function validateRepoUrl(url) {
  if (typeof url !== 'string' || !url) return false;

  // Parseable URL schemes.
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') {
      return parsed.hostname === 'github.com' || parsed.hostname === 'gitlab.com';
    }
    if (parsed.protocol === 'ssh:') {
      return parsed.hostname.length > 0 && parsed.pathname.length > 1;
    }
    return false;
  } catch {
    // Not a standard URL - fall through to SCP-style check.
  }

  // SCP-style SSH: user@host:path (e.g. git@github.com:user/repo.git)
  return /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:[a-zA-Z0-9._\-/]+$/.test(url);
}

/**
 * Resolve the absolute deploy path for an app and verify that it stays
 * within the configured DEPLOY_BASE_DIR (prevents directory traversal).
 *
 * @param {string} appName - Validated PM2 app name.
 * @returns {string} Absolute deploy path.
 * @throws {Error} If the resolved path would escape the base directory.
 */
export function resolveDeployPath(appName) {
  const base = config.DEPLOY_BASE_DIR;
  const resolved = path.resolve(base, appName);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error(`Deploy path escapes base directory: ${resolved}`);
  }
  return resolved;
}

// .env file parser ─────────────────────────────────────────────────────────

/**
 * Parse a .env file and return key-value pairs, with dotenv's rules: quotes
 * around values are removed, `export KEY=value` is accepted, and comments and
 * blank lines are skipped.
 *
 * The path can be absolute (used as-is) or relative (resolved against
 * deployPath). Absolute paths are useful when the .env file lives outside
 * the cloned repo, e.g. in a secrets directory on the server.
 *
 * @param {string} deployPath - Absolute path to the cloned repo.
 * @param {string} envFilePath - Absolute path or path relative to deployPath.
 * @returns {object} Key-value map of env vars, or {} on error.
 */
export function parseEnvFile(deployPath, envFilePath) {
  if (!envFilePath) return {};
  const resolved = path.isAbsolute(envFilePath) ? envFilePath : path.join(deployPath, envFilePath);
  let content;
  try {
    // Synchronous read is fine here - this file is always small.
    content = fs.readFileSync(resolved, 'utf8');
  } catch {
    return {};
  }
  return dotenv.parse(content);
}

// Spawn helpers ────────────────────────────────────────────────────────────

/** Characters of a deploy step's output kept for its error message. */
const OUTPUT_TAIL_CHARS = 4096;

/**
 * Error message for a command that exited with a non-zero code.
 *
 * An exit code alone tells the user nothing when the failure surfaces in the
 * UI or an alert, so a short excerpt of the output is appended. For git that
 * is the lines up to its last `fatal:` line: ssh's own complaint ("Permission
 * denied (publickey)") sits right above it, while the access-rights hint git
 * prints after it is the same for every cause. Other commands get their last
 * three lines.
 *
 * @param {string} cmd - Executable name.
 * @param {number} code - Exit code.
 * @param {string} output - Combined stdout and stderr, or its tail.
 * @returns {string}
 */
export function exitMessage(cmd, code, output) {
  const lines = String(output || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const fatal = lines.findLastIndex((line) => line.startsWith('fatal:'));
  const excerpt = fatal >= 0 ? lines.slice(Math.max(0, fatal - 2), fatal + 1) : lines.slice(-3);
  const detail = excerpt.join(' ').slice(0, 200);
  return detail ? `${cmd} exited with code ${code}: ${detail}` : `${cmd} exited with code ${code}`;
}

/**
 * Run a command and capture its combined stdout+stderr output to a string.
 * Rejects if the process exits with a non-zero code or if the timeout expires.
 *
 * @param {string} cmd - Executable name or absolute path.
 * @param {string[]} args - Argument array.
 * @param {string} cwd - Working directory.
 * @param {{ timeoutMs?: number, env?: NodeJS.ProcessEnv }} [opts] - Optional
 *   kill timeout in milliseconds (0 disables it) and environment overrides.
 * @returns {Promise<string>}
 */
export function captureCommand(cmd, args, cwd, { timeoutMs = 0, env } = {}) {
  return new Promise((resolve, reject) => {
    // stdin is closed: nothing here is interactive, and an open pipe would let
    // a prompt (git credentials, ssh host keys) wait forever.
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env });
    const chunks = [];
    let settled = false;

    // A background poll must never hang forever (e.g. git waiting on the
    // network), so an optional timeout kills the child outright and settles
    // at once. Waiting for 'close' instead would also wait for grandchildren
    // (ssh, git-remote-https) that inherited the output pipes and keep them
    // open long after git itself is dead.
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            settled = true;
            child.kill('SIGKILL');
            child.stdout.destroy();
            child.stderr.destroy();
            reject(new Error(`${cmd} timed out after ${timeoutMs} ms`));
          }, timeoutMs)
        : null;

    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      const output = Buffer.concat(chunks).toString();
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(exitMessage(cmd, code, output)));
      }
    });
  });
}

// Deployed revision ────────────────────────────────────────────────────────

/** Upper bound for the local git calls that read a working copy. */
const LOCAL_GIT_TIMEOUT_MS = 20_000;

/** Longest package.json version kept; anything longer is not a version. */
const MAX_VERSION_LENGTH = 64;

/**
 * Read the head commit of the working copy on disk.
 *
 * @param {string} deployPath - Absolute path of the cloned repository.
 * @returns {Promise<string | null>} SHA, or null when the path is not a repo.
 */
export async function readHeadCommit(deployPath) {
  try {
    const output = await captureCommand('git', ['-C', deployPath, 'rev-parse', 'HEAD'], undefined, {
      timeoutMs: LOCAL_GIT_TIMEOUT_MS,
    });
    const sha = output.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
  } catch {
    // A missing or broken working copy is not an error here - the deploy runner
    // falls back to a fresh clone on its own.
    return null;
  }
}

/**
 * Read the `version` field of the package.json in a deploy directory.
 *
 * @param {string} deployPath - Absolute path of the cloned repository.
 * @returns {Promise<string | null>} The version, or null without a usable one.
 */
async function readPackageVersion(deployPath) {
  try {
    const { version } = JSON.parse(await fsp.readFile(path.join(deployPath, 'package.json'), 'utf8'));
    if (typeof version !== 'string') return null;
    const trimmed = version.trim();
    return trimmed && trimmed.length <= MAX_VERSION_LENGTH ? trimmed : null;
  } catch {
    // No package.json (not a Node app) or one that does not parse.
    return null;
  }
}

/**
 * Read what a deploy directory holds: its head commit and package.json
 * version. Either is null when it cannot be read; reading never throws.
 *
 * @param {string} deployPath - Absolute path of the cloned repository.
 * @returns {Promise<{ commit: string | null, version: string | null }>}
 */
export async function readDeployedRevision(deployPath) {
  const [commit, version] = await Promise.all([readHeadCommit(deployPath), readPackageVersion(deployPath)]);
  return { commit, version };
}

/**
 * Record the live revision of every deployment that was deployed before the
 * deploy history existed, so the version it runs is known without waiting for
 * its next deploy. The row is dated at `last_deployed_at` and has no trigger,
 * since nobody knows who started that deploy. Runs once at startup.
 *
 * @returns {Promise<number>} Number of deployments recorded.
 */
export async function backfillDeployHistory() {
  let recorded = 0;
  for (const deployment of await getDeploymentsWithoutHistory()) {
    const { commit, version } = await readDeployedRevision(deployment.deploy_path);
    if (!commit && !version) continue;
    await recordDeploy(deployment.id, { deployedAt: deployment.last_deployed_at, commit, version, triggeredBy: null });
    recorded += 1;
  }
  return recorded;
}

// Run log ──────────────────────────────────────────────────────────────────

/** Characters of output kept per run; older output is dropped from the front. */
const RUN_OUTPUT_LIMIT = 16 * 1024;

/**
 * @typedef {Object} DeployRun
 * @property {'deploy'|'rollback'|'restart'} kind
 * @property {'running'|'confirm'|'success'|'error'} status
 * @property {string} stage - Last stage reported (clone, install, build, ..., done, error).
 * @property {number} startedAt - Epoch ms.
 * @property {number|null} finishedAt - Epoch ms, null while running.
 * @property {string|null} error - Failure message of a failed run.
 * @property {string|null} pendingChanges - Files a confirmation asks about: tracked local changes, or files the
 *   new release would not have.
 * @property {string} output - Tail of the combined output, at most RUN_OUTPUT_LIMIT characters.
 */

/**
 * Latest run per deployment id, kept in memory so callers without a
 * WebSocket (the MCP server) can follow a deploy. Empty after a restart, like
 * the `deploying` flags that startup resets.
 *
 * @type {Map<string, DeployRun>}
 */
const _runs = new Map();

/**
 * Record a progress event in the run log and broadcast it to the WebSocket
 * clients. Every progress event of a deploy goes through here.
 *
 * @param {string} deploymentId
 * @param {string} stage
 * @param {string} line - Output text, may be empty for status-only events.
 * @param {'running'|'confirm'|'success'|'error'} status
 */
function report(deploymentId, stage, line, status) {
  const run = _runs.get(deploymentId);
  if (run) {
    run.stage = stage;
    run.status = status;
    if (status === 'confirm') {
      run.pendingChanges = line;
    } else {
      run.pendingChanges = null;
      if (line) {
        run.output = (run.output + line).slice(-RUN_OUTPUT_LIMIT);
      }
    }
    if (status === 'success' || status === 'error') {
      run.finishedAt = Date.now();
      run.error = status === 'error' ? line : null;
    }
  }
  broadcastDeployProgress(deploymentId, stage, line, status);
}

/**
 * Return the latest run of a deployment since Hawkeye started.
 *
 * @param {string} deploymentId
 * @returns {DeployRun | null} A copy, or null when it has not run since the start.
 */
export function getDeployRun(deploymentId) {
  const run = _runs.get(deploymentId);
  return run ? { ...run } : null;
}

/**
 * Run a command and stream its output via the WebSocket broadcast helper.
 * Rejects if the process exits with a non-zero code.
 *
 * @param {string} cmd - Executable name or absolute path.
 * @param {string[]} args - Argument array (never interpolated into shell strings).
 * @param {string} cwd - Working directory.
 * @param {string} deploymentId - Deployment UUID for broadcast routing.
 * @param {string} stage - Stage label sent with each progress message.
 * @param {NodeJS.ProcessEnv} [env] - Environment for the child; hawkeye's own by default.
 * @returns {Promise<void>}
 */
function spawnStep(cmd, args, cwd, deploymentId, stage, env = process.env) {
  return new Promise((resolve, reject) => {
    // stdin is closed so a script that prompts (apt-get without -y, read)
    // gets EOF and fails instead of waiting forever with the deploy stuck.
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    // The end of the output goes into the error message, see exitMessage.
    let tail = '';
    const onOutput = (chunk) => {
      const text = chunk.toString();
      report(deploymentId, stage, text, 'running');
      tail = (tail + text).slice(-OUTPUT_TAIL_CHARS);
    };

    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(exitMessage(cmd, code, tail)));
      }
    });
  });
}

/**
 * Environment for the install step: hawkeye's own, minus NODE_ENV.
 *
 * The install runs in hawkeye's environment, not the app's. With hawkeye itself on
 * NODE_ENV=production, npm, yarn and pnpm would silently skip devDependencies, and a build step
 * that needs them (vite, esbuild, tsc) then fails with "not found". A production-only install
 * stays possible with the package manager's own flag (--production, --omit=dev).
 *
 * @param {NodeJS.ProcessEnv} [env] - Environment to start from.
 * @returns {NodeJS.ProcessEnv}
 */
export function installEnvironment(env = process.env) {
  const result = { ...env };
  delete result.NODE_ENV;
  return result;
}

/**
 * Write a shell script body to a temporary file, execute it, then delete it.
 * The script runs with `sh` in `cwd`.
 *
 * @param {string} scriptBody - Shell script contents.
 * @param {string} cwd - Working directory.
 * @param {string} deploymentId - Deployment UUID for broadcast routing.
 * @param {string} stage - Stage label sent with each progress message.
 * @returns {Promise<void>}
 */
async function runScript(scriptBody, cwd, deploymentId, stage) {
  const tmpFile = path.join(os.tmpdir(), `hawkeye-${crypto.randomUUID()}.sh`);
  try {
    await fsp.writeFile(tmpFile, scriptBody, { encoding: 'utf8', mode: 0o700 });
    await spawnStep('sh', [tmpFile], cwd, deploymentId, stage);
  } finally {
    await fsp.unlink(tmpFile).catch(() => {});
  }
}

// Pending confirmations ────────────────────────────────────────────────────

/**
 * @type {Map<string, { resolve: (confirmed: boolean) => void, timeout: ReturnType<typeof setTimeout> }>}
 */
const _pendingConfirmations = new Map();

/**
 * Broadcast a confirmation request and wait up to 60 seconds for the user to respond.
 * Resolves with true if the user confirms, false if they cancel.
 * Rejects if the 60-second timeout expires with no response.
 *
 * Two questions use it: tracked local changes in the running release (stage
 * `clone`) and files of the running release the new one would not have
 * (stage `start`). The stage tells the UI which one it is.
 *
 * @param {string} deploymentId - UUID of the deployment record.
 * @param {string} changesText - The files in question, one per line.
 * @param {'clone' | 'start'} [stage]
 * @returns {Promise<boolean>}
 */
function waitForConfirmation(deploymentId, changesText, stage = 'clone') {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      _pendingConfirmations.delete(deploymentId);
      reject(new Error('Confirmation timed out after 60 seconds'));
    }, 60_000);
    _pendingConfirmations.set(deploymentId, { resolve, timeout });
    report(deploymentId, stage, changesText, 'confirm');
  });
}

/**
 * Resolve a pending deployment confirmation.
 * Called by the HTTP confirm endpoint when the user clicks Discard or Cancel.
 *
 * @param {string} deploymentId - UUID of the deployment record.
 * @param {boolean} confirmed - True to discard changes and continue; false to cancel.
 * @returns {boolean} False when no confirmation was pending (it already timed
 *   out, or the deployment never asked), so the caller can report that.
 */
export function resolveConfirmation(deploymentId, confirmed) {
  const pending = _pendingConfirmations.get(deploymentId);
  if (!pending) return false;
  clearTimeout(pending.timeout);
  _pendingConfirmations.delete(deploymentId);
  pending.resolve(confirmed);
  return true;
}

// PM2 options builder ──────────────────────────────────────────────────────

/**
 * Split a PM2 array option given as a string exactly the way PM2 does, so the
 * value hawkeye sends is the value PM2 stores and verification can compare
 * them. Mirrors the split in PM2's `tools/Config.js`, which keeps quoted
 * segments together and drops the surrounding quotes.
 *
 * @param {string|string[]|null|undefined} value
 * @returns {string[]|null|undefined} The split array; non-strings unchanged.
 */
function toPm2Array(value) {
  if (typeof value !== 'string') return value;
  return value.split(/([\w-]+="[^"]*")|([\w-]+='[^']*')|"([^"]*)"|'([^']*)'|\s/).filter((part) => part && part.trim());
}

/**
 * Build the pm2.start options object from a deployment record.
 *
 * Default values mirror PM2 ecosystem.config.js defaults where applicable.
 * `time: true` is always forced on so that pm2-hawkeye can sort logs
 * chronologically.
 *
 * @param {object} deployment - Deployment record from deploymentStorage.
 * @returns {object} Options object for pm2.startProcess().
 */
function buildPm2Options(deployment) {
  const opts = deployment.pm2_options || {};
  const envFileVars = parseEnvFile(deployment.deploy_path, opts.env_file || '');
  const env = { ...envFileVars, ...(deployment.env_vars || {}) };
  const ignoreWatch = toPm2Array(opts.ignore_watch);

  const result = {
    name: deployment.pm2_name,
    script: deployment.start_script,
    cwd: deployment.deploy_path,
    time: true,
    interpreter: opts.interpreter || 'node',
    interpreter_args: toPm2Array(opts.interpreter_args) || [],
    args: toPm2Array(opts.args) || [],
    exec_mode: opts.exec_mode || 'fork',
    instances: opts.instances ?? 1,
    watch: opts.watch ?? false,
    ignore_watch: ignoreWatch?.length ? ignoreWatch : null,
    max_memory_restart: opts.max_memory_restart || null,
    autorestart: opts.autorestart ?? true,
    max_restarts: opts.max_restarts ?? 10,
    restart_delay: opts.restart_delay ?? 0,
    min_uptime: opts.min_uptime ?? null,
    kill_timeout: opts.kill_timeout ?? null,
    listen_timeout: opts.listen_timeout ?? null,
    wait_ready: opts.wait_ready ?? false,
    shutdown_with_message: opts.shutdown_with_message ?? false,
    cron_restart: opts.cron_restart || null,
    merge_logs: opts.combine_logs ?? false,
    out_file: opts.out_file || null,
    error_file: opts.error_file || null,
    source_map_support: opts.source_map_support ?? true,
    env,
  };

  return result;
}

/** Return true when a PM2 option has no retained values. */
function isEmptyPm2Option(value) {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

/** Compare scalar, string, and array PM2 option representations. */
function pm2OptionEquals(actual, requested) {
  if (Array.isArray(actual) || Array.isArray(requested)) {
    return JSON.stringify(actual ?? []) === JSON.stringify(requested ?? []);
  }
  return actual === requested;
}

/** Convert PM2 byte-size strings to their daemon-side numeric representation. */
function normalizeMemoryLimit(value) {
  if (typeof value !== 'string') return value;
  const match = value.match(/^(\d+)([KMG])?$/i);
  if (!match) return value;
  const factors = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
  return Number(match[1]) * (factors[match[2]?.toUpperCase()] ?? 1);
}

/** Convert PM2 duration strings to their daemon-side millisecond value. */
function normalizeDuration(value) {
  if (typeof value !== 'string') return value;
  const match = value.match(/^(\d+)([smh])?$/i);
  if (!match) return value;
  const factors = { S: 1000, M: 60_000, H: 3_600_000 };
  return Number(match[1]) * (factors[match[2]?.toUpperCase()] ?? 1);
}

/** Return true when a PM2 path has the generated default log filename. */
function isDefaultLogPath(filePath, name, stream) {
  if (!filePath) return false;
  const safeName = name.replace(/[^a-zA-Z0-9.-]/g, '-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffix = stream === 'out' ? 'out' : 'error';
  return new RegExp(`^${safeName}-${suffix}(?:-\\d+)?\\.log$`).test(path.basename(filePath));
}

/**
 * Return true when PM2's combined-log flag has any effect for the requested
 * process. The flag only decides whether several instances share one log file,
 * so a single fork instance behaves the same either way. PM2 enables it on its
 * own for processes started without an instance count and never receives
 * `merge_logs: false` (its alias handling replaces falsy values), so comparing
 * it for a single fork instance would block every redeploy of such a process.
 *
 * @param {object} options - Options built by buildPm2Options.
 * @returns {boolean}
 */
function combinedLogsMatter(options) {
  return execMode(options.exec_mode) === 'cluster' || Number(options.instances) !== 1;
}

/**
 * The execution mode without PM2's `_mode` suffix: `fork_mode` and `fork`
 * are both `fork`. Unset means fork, as in buildPm2Options.
 *
 * @param {string | null | undefined} value - `exec_mode` of options or of a pm2_env.
 * @returns {string}
 */
function execMode(value) {
  return String(value || 'fork').replace(/_mode$/, '');
}

/**
 * How many processes PM2 should run for the options. 0 and negative counts
 * are relative to the CPU count ("-1 = one per core minus one"); PM2 stores
 * the resolved number.
 *
 * @param {object} options - Options built by buildPm2Options.
 * @returns {number}
 */
function expectedInstanceCount(options) {
  const requested = Number(options.instances);
  return requested > 0 ? requested : Math.max(os.cpus().length + requested, 1);
}

/**
 * True when the running app has to be deleted and started again to get the
 * requested execution mode. PM2 keeps the mode of a running app on restart
 * and reload (it drops `exec_mode` from the new configuration), so a switch
 * between fork and cluster mode is only possible with a new process.
 *
 * @param {object[]} processes - PM2 processes with the app's name.
 * @param {object} options - Options built by buildPm2Options.
 * @returns {boolean}
 */
function replacesProcess(processes, options) {
  const requested = execMode(options.exec_mode);
  return processes.some((p) => p.pm2_env?.exec_mode && execMode(p.pm2_env.exec_mode) !== requested);
}

/**
 * What the run log says PM2 does with the running app: cluster instances are
 * reloaded one by one without downtime, a fork process restarts.
 *
 * @param {object} deployment
 * @returns {string} Lower case, e.g. `restarting PM2 process my-app`.
 */
function restartPhrase(deployment) {
  return execMode(deployment.pm2_options?.exec_mode) === 'cluster'
    ? `reloading the instances of PM2 process ${deployment.pm2_name} one by one`
    : `restarting PM2 process ${deployment.pm2_name}`;
}

/** The text with its first letter in upper case. */
function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Reject configuration removals which PM2's merge-based restart cannot apply.
 * The check runs before startProcess so the current process remains untouched.
 * Nothing is merged when the execution mode changes, since the app is then
 * deleted and started from scratch (see replacesProcess).
 *
 * @param {object[]} processes
 * @param {object} options
 */
function rejectUnsupportedPm2Transitions(processes, options) {
  if (replacesProcess(processes, options)) return;
  for (const process of processes) {
    const env = process.pm2_env ?? {};
    const removals = [
      ['ignored watch paths', env.ignore_watch, options.ignore_watch, null],
      ['memory restart limit', env.max_memory_restart, options.max_memory_restart, null],
      ['minimum uptime', normalizeDuration(env.min_uptime), options.min_uptime, 1000],
      ['kill timeout', normalizeDuration(env.kill_timeout), options.kill_timeout, 1600],
      ['listen timeout', normalizeDuration(env.listen_timeout), options.listen_timeout, 3000],
      ['cron restart', env.cron_restart, options.cron_restart, null],
    ];

    for (const [label, current, requested, defaultValue] of removals) {
      if (isEmptyPm2Option(requested) && !isEmptyPm2Option(current) && current !== defaultValue) {
        throw new Error(
          `PM2 cannot safely remove ${label} for "${options.name}" without replacing the process. ` +
            'Clear it in PM2 first, then redeploy.',
        );
      }
    }

    if (combinedLogsMatter(options) && env.merge_logs === true && options.merge_logs === false) {
      throw new Error(
        `PM2 cannot safely disable combined logs for "${options.name}" without replacing the process. ` +
          'Disable it in PM2 first, then redeploy.',
      );
    }
    if (!options.out_file && env.pm_out_log_path && !isDefaultLogPath(env.pm_out_log_path, options.name, 'out')) {
      throw new Error(
        `PM2 cannot safely remove the stdout log path for "${options.name}" without replacing the process. ` +
          'Reset it in PM2 first, then redeploy.',
      );
    }
    if (!options.error_file && env.pm_err_log_path && !isDefaultLogPath(env.pm_err_log_path, options.name, 'error')) {
      throw new Error(
        `PM2 cannot safely remove the stderr log path for "${options.name}" without replacing the process. ` +
          'Reset it in PM2 first, then redeploy.',
      );
    }
  }
}

/**
 * Return prior application environment keys that the deployment removed.
 * PM2 writes some keys into every process environment by itself and restores
 * them on each restart (the app's own name holding its module config,
 * `unique_id`, and `updateEnv` after an object-based restart), so those never
 * count as removed.
 *
 * @param {object} processEnv - pm2_env of the process before the deploy.
 * @param {object} options - Options built by buildPm2Options.
 * @returns {string[]}
 */
function getRemovedEnvironmentKeys(processEnv, options) {
  const requested = new Set(Object.keys(options.env));
  const pm2Managed = ['NODE_APP_INSTANCE', 'pm_id', 'name', 'namespace', 'unique_id', 'updateEnv', options.name];
  return Object.keys(processEnv.env ?? {}).filter(
    (key) => !requested.has(key) && !(key in process.env) && !/^PM2_/.test(key) && !pm2Managed.includes(key),
  );
}

/**
 * Verify settings which PM2 otherwise merges with the old descriptor.
 *
 * @param {object} processEnv
 * @param {object} options
 * @param {string} name
 * @param {string[]} [removedEnvironmentKeys]
 */
function verifyAppliedPm2Options(processEnv, options, name, removedEnvironmentKeys = []) {
  const clearable = [
    ['args', processEnv.args, options.args, null],
    ['interpreter arguments', processEnv.node_args, options.interpreter_args, null],
    ['ignored watch paths', processEnv.ignore_watch, options.ignore_watch, null],
    ['memory restart limit', processEnv.max_memory_restart, normalizeMemoryLimit(options.max_memory_restart), null],
    ['minimum uptime', normalizeDuration(processEnv.min_uptime), normalizeDuration(options.min_uptime), 1000],
    ['kill timeout', normalizeDuration(processEnv.kill_timeout), normalizeDuration(options.kill_timeout), 1600],
    ['listen timeout', normalizeDuration(processEnv.listen_timeout), normalizeDuration(options.listen_timeout), 3000],
    ['cron restart', processEnv.cron_restart, options.cron_restart, null],
  ];
  for (const [label, actual, requested, defaultValue] of clearable) {
    if (isEmptyPm2Option(requested) && !isEmptyPm2Option(actual) && actual !== defaultValue) {
      throw new Error(`PM2 did not clear ${label} for "${name}".`);
    }
    if (!isEmptyPm2Option(requested) && !pm2OptionEquals(actual, requested)) {
      throw new Error(`PM2 did not apply ${label} for "${name}".`);
    }
  }

  if (processEnv.exec_mode && execMode(processEnv.exec_mode) !== execMode(options.exec_mode)) {
    throw new Error(`PM2 did not apply execution mode for "${name}".`);
  }
  if (processEnv.instances != null && Number(processEnv.instances) !== expectedInstanceCount(options)) {
    throw new Error(`PM2 did not apply instance count for "${name}".`);
  }
  if (Boolean(processEnv.watch) !== Boolean(options.watch)) {
    throw new Error(`PM2 did not apply watch mode for "${name}".`);
  }
  if (processEnv.autorestart != null && processEnv.autorestart !== options.autorestart) {
    throw new Error(`PM2 did not apply autorestart for "${name}".`);
  }
  if (processEnv.wait_ready != null && processEnv.wait_ready !== options.wait_ready) {
    throw new Error(`PM2 did not apply ready-wait mode for "${name}".`);
  }
  if (processEnv.shutdown_with_message != null && processEnv.shutdown_with_message !== options.shutdown_with_message) {
    throw new Error(`PM2 did not apply shutdown mode for "${name}".`);
  }
  if (processEnv.max_restarts != null && processEnv.max_restarts !== options.max_restarts) {
    throw new Error(`PM2 did not apply maximum restarts for "${name}".`);
  }
  if (processEnv.restart_delay != null && processEnv.restart_delay !== options.restart_delay) {
    throw new Error(`PM2 did not apply restart delay for "${name}".`);
  }
  if (combinedLogsMatter(options) && Boolean(processEnv.merge_logs) !== Boolean(options.merge_logs)) {
    throw new Error(`PM2 did not apply combined logs for "${name}".`);
  }
  if (processEnv.source_map_support != null && processEnv.source_map_support !== options.source_map_support) {
    throw new Error(`PM2 did not apply source-map support for "${name}".`);
  }

  if (options.out_file && path.resolve(options.cwd, options.out_file) !== processEnv.pm_out_log_path) {
    throw new Error(`PM2 did not apply stdout log path for "${name}".`);
  }
  if (options.error_file && path.resolve(options.cwd, options.error_file) !== processEnv.pm_err_log_path) {
    throw new Error(`PM2 did not apply stderr log path for "${name}".`);
  }

  for (const [key, value] of Object.entries(options.env)) {
    if (String(processEnv.env?.[key]) !== String(value)) {
      throw new Error(`PM2 did not apply environment variable "${key}" for "${name}".`);
    }
  }
  for (const key of removedEnvironmentKeys) {
    if (Object.hasOwn(processEnv.env ?? {}, key)) {
      throw new Error(`PM2 did not remove environment variable "${key}" for "${name}".`);
    }
  }
}

/**
 * Validate and activate a deployment through PM2. Starting with a complete
 * options object updates a matching PM2 application without deleting it
 * first and reloads it: in cluster mode one instance after another, without
 * downtime (see startProcess in pm2Service.js).
 *
 * Two changes a reload cannot apply are handled here. A switch between fork
 * and cluster mode deletes the app and starts it again, so it is down for a
 * moment. A different number of instances is applied by scaling the
 * reloaded app afterwards.
 *
 * @param {object} deployment
 * @param {{
 *   stat?: typeof fsp.stat,
 *   startProcess?: typeof pm2.startProcess,
 *   loadProcessList?: typeof pm2.loadProcessList,
 *   deleteProcess?: typeof pm2.deleteProcess,
 *   scaleProcess?: typeof pm2.scaleProcess,
 * }} [operations]
 * @param {(line: string) => void} [log] - Receives a line for the run log when
 *   the app is replaced or scaled.
 * @returns {Promise<void>}
 */
export async function activateDeployment(
  deployment,
  {
    stat = fsp.stat,
    startProcess = pm2.startProcess,
    loadProcessList = pm2.loadProcessList,
    deleteProcess = pm2.deleteProcess,
    scaleProcess = pm2.scaleProcess,
  } = {},
  log = () => {},
) {
  const pm2Options = buildPm2Options(deployment);
  const requestedOptions = structuredClone(pm2Options);
  const scriptPath = path.resolve(requestedOptions.cwd, requestedOptions.script);

  let scriptStat;
  try {
    scriptStat = await stat(scriptPath);
  } catch {
    throw new Error(`Start script not found: ${scriptPath}`);
  }
  if (typeof scriptStat.isFile === 'function' && !scriptStat.isFile()) {
    throw new Error(`Start script not found: ${scriptPath}`);
  }

  const { name } = requestedOptions;
  let beforeProcesses = (await loadProcessList()).filter((process) => process.name === name);
  if (replacesProcess(beforeProcesses, requestedOptions)) {
    log(
      `PM2 cannot switch a running app between fork and cluster mode. ` +
        `Deleting ${name} and starting it in ${execMode(requestedOptions.exec_mode)} mode, it is down until then.`,
    );
    await deleteProcess(name);
    beforeProcesses = [];
  } else {
    rejectUnsupportedPm2Transitions(beforeProcesses, requestedOptions);
  }

  await startProcess(pm2Options);

  // A reload keeps the number of instances the app ran with.
  const wanted = expectedInstanceCount(requestedOptions);
  const listActive = async () => (await loadProcessList()).filter((process) => process.name === name);
  let active = await listActive();
  if (active.length > 0 && active.length !== wanted) {
    log(`Scaling ${name} from ${active.length} to ${wanted} instance${wanted === 1 ? '' : 's'}.`);
    await scaleProcess(name, wanted);
    active = await listActive();
  }

  // PM2's object-based restart path can report success even when the daemon
  // failed to restart an existing application. Verify the daemon state before
  // the deployment record is marked successful.
  if (active.length === 0) {
    throw new Error(`PM2 did not create process "${name}".`);
  }
  if (active.length !== wanted) {
    throw new Error(`PM2 runs ${active.length} instances of "${name}" instead of ${wanted}.`);
  }

  for (const process of active) {
    const processEnv = process.pm2_env ?? {};
    if (!['online', 'launching'].includes(processEnv.status)) {
      throw new Error(`PM2 process "${requestedOptions.name}" status is "${processEnv.status ?? 'unknown'}".`);
    }
    if (path.resolve(processEnv.pm_exec_path ?? '') !== scriptPath) {
      throw new Error(`PM2 did not apply the requested start script for "${requestedOptions.name}".`);
    }
    if (path.resolve(processEnv.pm_cwd ?? '') !== path.resolve(requestedOptions.cwd)) {
      throw new Error(`PM2 did not apply the requested working directory for "${requestedOptions.name}".`);
    }
    const before = beforeProcesses.find((candidate) => candidate.pm_id === process.pm_id);
    const removedEnvironmentKeys = before ? getRemovedEnvironmentKeys(before.pm2_env ?? {}, requestedOptions) : [];
    verifyAppliedPm2Options(processEnv, requestedOptions, requestedOptions.name, removedEnvironmentKeys);

    if (
      before &&
      before.pid === process.pid &&
      before.pm2_env?.pm_uptime === processEnv.pm_uptime &&
      before.pm2_env?.restart_time === processEnv.restart_time
    ) {
      throw new Error(`PM2 did not restart process "${requestedOptions.name}".`);
    }
  }
}

// Main deploy function ─────────────────────────────────────────────────────

/**
 * @typedef {Object} DeployOps
 * Replaceable side effects, for tests. Everything defaults to the real thing.
 * @property {typeof pm2.startProcess} [startProcess]
 * @property {typeof pm2.loadProcessList} [loadProcessList]
 * @property {typeof pm2.deleteProcess} [deleteProcess]
 * @property {typeof pm2.scaleProcess} [scaleProcess]
 * @property {typeof pm2.saveProcessList} [saveProcessList]
 * @property {typeof fsp.stat} [stat]
 * @property {typeof fetch} [fetch] - Used for the health URL.
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number} [now]
 * @property {number} [healthWindowMs]
 * @property {number} [healthPollMs]
 */

/** Files the operating system leaves in folders, never worth keeping. */
const OS_LEFTOVERS = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * An error a retry would not fix: the branch watcher does not try the same
 * commit again after it.
 *
 * @param {string} message
 * @returns {Error & { permanent: true }}
 */
function permanentError(message) {
  return Object.assign(new Error(message), { permanent: true });
}

/**
 * A non-empty message for whatever a step threw. PM2 sometimes rejects with a
 * plain string or object rather than an Error.
 *
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return (
    (err instanceof Error ? err.message : null) ||
    (typeof err === 'string' ? err : null) ||
    err?.msg ||
    JSON.stringify(err) ||
    'Unknown error'
  );
}

/** True when something exists at the path (a dangling link counts). */
async function pathExists(target) {
  return fsp.lstat(target).then(
    () => true,
    () => false,
  );
}

/** True for a real directory, not a link to one. */
async function isRealDirectory(target) {
  return fsp.lstat(target).then(
    (stat) => stat.isDirectory(),
    () => false,
  );
}

/**
 * The PM2 functions a deploy uses, with test replacements applied.
 *
 * @param {DeployOps} ops
 */
function pm2Operations(ops) {
  return {
    startProcess: ops.startProcess ?? pm2.startProcess,
    loadProcessList: ops.loadProcessList ?? pm2.loadProcessList,
    deleteProcess: ops.deleteProcess ?? pm2.deleteProcess,
    scaleProcess: ops.scaleProcess ?? pm2.scaleProcess,
    saveProcessList: ops.saveProcessList ?? pm2.saveProcessList,
    stat: ops.stat ?? fsp.stat,
  };
}

/**
 * Start a fresh entry in the run log.
 *
 * @param {string} id
 * @param {'deploy' | 'rollback' | 'restart'} kind
 */
function startRun(id, kind) {
  _runs.set(id, {
    kind,
    status: 'running',
    stage: 'start',
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    pendingChanges: null,
    output: '',
  });
}

/**
 * Tracked changes in the running release, as `XY path` lines. Shared paths
 * are left out: a tracked file at a shared path shows up as deleted once the
 * path is a link.
 *
 * @param {string} dir
 * @param {string[]} sharedPaths
 * @returns {Promise<string>} Empty when there are none.
 */
async function readTrackedChanges(dir, sharedPaths) {
  const output = await captureCommand('git', ['-C', dir, 'status', '--porcelain', '-z'], config.DEPLOY_BASE_DIR, {
    timeoutMs: LOCAL_GIT_TIMEOUT_MS,
  });
  return parseStatusEntries(output)
    .filter((e) => e.status !== '??' && e.status !== '!!' && !isUnderSharedPath(e.path, sharedPaths))
    .map((e) => `${e.status} ${e.path}`)
    .join('\n');
}

/**
 * Files of the running release that the new one does not have and that are
 * not shared: untracked or ignored files that the app or a person put there,
 * such as a SQLite file or a hand-made .env. They would be gone after the
 * switch. Every release installs its own node_modules, so that is left out,
 * and so are build outputs, which the new release has made again by now.
 *
 * @param {string} currentDir - The running release.
 * @param {string} releaseDir - The new release, built.
 * @param {string[]} sharedPaths
 * @returns {Promise<string[]>} Paths relative to the repository.
 */
async function findLeftovers(currentDir, releaseDir, sharedPaths) {
  let output;
  try {
    output = await captureCommand(
      'git',
      ['-C', currentDir, 'status', '--porcelain', '-z', '--ignored'],
      config.DEPLOY_BASE_DIR,
      { timeoutMs: LOCAL_GIT_TIMEOUT_MS },
    );
  } catch {
    // Not readable as a repository: nothing to compare against.
    return [];
  }
  const leftovers = [];
  for (const { status, path: entry } of parseStatusEntries(output)) {
    if (status !== '??' && status !== '!!') continue;
    const segments = entry.split('/').filter(Boolean);
    if (segments.includes('node_modules') || OS_LEFTOVERS.has(segments.at(-1))) continue;
    if (isUnderSharedPath(entry, sharedPaths)) continue;
    if (!(await pathExists(path.join(releaseDir, entry)))) leftovers.push(entry.replace(/\/$/, ''));
  }
  return leftovers;
}

/**
 * Release name for a plain app folder from before releases existed. It is
 * dated at its last deploy, and always before the release replacing it, so
 * the order of the release names stays the order they went live in.
 *
 * @param {object} deployment
 * @param {string} dir
 * @param {number} before - Build time of the new release.
 * @returns {Promise<string>}
 */
async function legacyReleaseName(deployment, dir, before) {
  const commit = await readHeadCommit(dir);
  const at = deployment.last_deployed_at ?? before;
  return releaseName(new Date(Math.min(at, before - 1000)), commit);
}

/**
 * Checks that can fail before the switch: once the app path points at the
 * new release, every failure costs a rollback.
 *
 * @param {object} deployment
 * @param {string} releaseDir
 * @param {ReturnType<typeof pm2Operations>} pm2Ops
 * @returns {Promise<void>}
 */
async function preflightActivation(deployment, releaseDir, { stat, loadProcessList }) {
  const scriptPath = path.resolve(releaseDir, deployment.start_script);
  let scriptStat;
  try {
    scriptStat = await stat(scriptPath);
  } catch {
    throw new Error(`Start script not found: ${deployment.start_script}`);
  }
  if (typeof scriptStat.isFile === 'function' && !scriptStat.isFile()) {
    throw new Error(`Start script not found: ${deployment.start_script}`);
  }
  const options = buildPm2Options(deployment);
  rejectUnsupportedPm2Transitions(
    (await loadProcessList()).filter((p) => p.name === options.name),
    options,
  );
}

/**
 * Watch the freshly started app, see healthCheck.js.
 *
 * @param {object} deployment
 * @param {ReturnType<typeof pm2Operations>} pm2Ops
 * @param {DeployOps} ops
 * @param {(stage: string, line: string) => void} broadcast
 * @returns {Promise<void>} Rejects with a permanent error when the app is not healthy.
 */
async function verifyHealth(deployment, pm2Ops, ops, broadcast) {
  const { pm2_name: name, health_url: healthUrl } = deployment;
  const windowMs = ops.healthWindowMs ?? HEALTH_WINDOW_MS;
  const baseline = healthBaseline(await pm2Ops.loadProcessList(), name);
  broadcast(
    'health',
    healthUrl
      ? `Checking ${name} and ${healthUrl} for ${Math.round(windowMs / 1000)} s...\n`
      : `Watching ${name} for ${Math.round(windowMs / 1000)} s...\n`,
  );
  const result = await checkHealth({
    name,
    healthUrl,
    baseline,
    loadProcessList: pm2Ops.loadProcessList,
    fetchImpl: ops.fetch,
    sleep: ops.sleep,
    windowMs,
    pollMs: ops.healthPollMs ?? HEALTH_POLL_MS,
    now: ops.now,
  });
  if (!result.ok) {
    throw permanentError(`Health check failed: ${result.reason}.`);
  }
  broadcast('health', `${name} is healthy.\n`);
}

/**
 * Save the PM2 process list once an app runs healthy, so PM2 brings it back
 * with this environment after a restart of the server or of PM2. The app is up
 * by then, so a failed save is reported but does not fail the run.
 *
 * @param {object} deployment
 * @param {ReturnType<typeof pm2Operations>} pm2Ops
 * @param {(stage: string, line: string) => void} broadcast
 * @returns {Promise<void>}
 */
async function rememberProcessList({ pm2_name }, { saveProcessList }, broadcast) {
  try {
    await saveProcessList();
  } catch (err) {
    const message = errorMessage(err);
    logger.warn(`[DEPLOY] Could not save the PM2 process list after "${pm2_name}": ${message}`);
    broadcast(
      'health',
      `Could not save the PM2 process list: ${message.replace(/\.$/, '')}. Run "pm2 save" on the server, or ${pm2_name} comes back with its old environment after a restart of PM2.\n`,
    );
  }
}

/**
 * Put the release that was live before back after the new one failed.
 *
 * @param {object} deployment
 * @param {{ previous: string | null, failed: string }} state
 * @param {ReturnType<typeof pm2Operations>} pm2Ops
 * @param {(stage: string, line: string) => void} broadcast
 * @returns {Promise<string>} Sentence to append to the error message.
 */
async function restorePrevious(deployment, { previous, failed }, pm2Ops, broadcast) {
  const { deploy_path, pm2_name } = deployment;
  if (!previous) {
    return ' There is no earlier release to roll back to.';
  }
  const name = path.basename(previous);
  broadcast('revert', `Rolling back ${pm2_name} to release ${name}...\n`);
  try {
    await switchRelease(deploy_path, previous);
    await activateDeployment(deployment, pm2Ops);
  } catch (err) {
    logger.error(`[DEPLOY] Rolling back "${pm2_name}" to ${name} failed: ${errorMessage(err)}`);
    return ` Rolling back to release ${name} failed as well: ${errorMessage(err)}`;
  }
  if (failed && failed !== previous) {
    await fsp.rm(failed, { recursive: true, force: true }).catch(() => {});
  }
  return ` Rolled back to release ${name}.`;
}

/**
 * Run a full deployment (first-time) or re-deployment (update) for a record.
 *
 * Every deploy builds a release folder of its own (see releases.js), so the
 * running app is not touched until the switch:
 *   1. pre_setup_script  (if set) - runs in DEPLOY_BASE_DIR
 *   2. git clone into a new release folder, shared paths linked in, and
 *      node_modules copied over from the running release
 *   3. install command
 *   4. build command     (if set)
 *   5. post_setup_script (if set) - runs in the new release
 *   6. the app path switches to the new release, pm2 start / restart
 *   7. health check; when it fails, the previous release goes live again
 *   8. the PM2 process list is saved (see rememberProcessList)
 *
 * Before the switch, tracked local changes and files that only the running
 * release has (and that are not shared) are reported: a person is asked, an
 * unattended deploy (`autoConfirm`) leaves tracked changes behind but stops
 * at such files, since they may be the app's data.
 *
 * Progress is recorded in the run log (see `getDeployRun`) and broadcast to
 * all connected WebSocket clients. The function never throws; errors are
 * broadcast, the deploying flag is cleared, and the failure is reported in
 * the return value. `permanent` marks a failure the same commit would fail
 * again with (a failed health check, files that would be lost).
 *
 * @param {object} deployment - Full deployment record from deploymentStorage.
 *   A truthy `discard_local_changes` leaves tracked local changes behind
 *   without asking, on every redeploy of that deployment.
 * @param {{
 *   isRedeploy: boolean,
 *   autoConfirm?: boolean,
 *   trigger?: 'manual' | 'watcher' | 'mcp' | 'restore',
 *   ops?: DeployOps,
 *   beforeActivate?: (() => Promise<() => Promise<void>>) | null,
 * }} opts -
 *   `autoConfirm` leaves local tracked changes behind without asking, for
 *   unattended deploys triggered by the branch watcher. `trigger` says who
 *   started the deploy and goes into the deploy history once it succeeded.
 *   `beforeActivate` runs once, after every check, right before the app path
 *   is switched to the new release (a restore stops the app and swaps its
 *   data there). It returns an undo that runs on any later failure, before
 *   the previous release starts again. When the deploy fails after the hook
 *   was called but before the switch, the running release is started again,
 *   since the hook may have stopped it.
 * @returns {Promise<{ ok: boolean, error?: string, permanent?: boolean }>}
 */
export async function runDeploy(
  deployment,
  { isRedeploy, autoConfirm = false, trigger = 'manual', ops = {}, beforeActivate = null },
) {
  const { id, pm2_name, repo_url, branch, deploy_path, install_cmd, build_cmd, pre_setup_script, post_setup_script } =
    deployment;
  const sharedPaths = deployment.shared_paths ?? [];
  const pm2Ops = pm2Operations(ops);
  const now = ops.now ?? Date.now;

  const broadcast = (stage, line, status = 'running') => report(id, stage, line, status);

  startRun(id, 'deploy');
  // The release being built. It is deleted when the deploy fails before it
  // went live.
  let releaseDir = null;
  // Set once the app path points at the new release: from then on a failure
  // puts the previous release back.
  let live = null;
  // What beforeActivate returned: run on any failure after it, before the
  // previous release starts again.
  let undoBeforeActivate = null;
  // Set once beforeActivate was called: it may have stopped the app.
  let activating = false;

  try {
    await setDeploying(id, true);

    // The pre-setup script runs in DEPLOY_BASE_DIR, so it has to exist first.
    await fsp.mkdir(config.DEPLOY_BASE_DIR, { recursive: true });

    // 1. Pre-setup script
    if (pre_setup_script) {
      broadcast('pre_setup', 'Running pre-setup script...\n');
      await runScript(pre_setup_script, config.DEPLOY_BASE_DIR, id, 'pre_setup');
    }

    // 2. Clone into a new release folder.
    const current = await activeRelease(deploy_path);
    const currentDir = current && (await pathExists(path.join(current.dir, '.git'))) ? current.dir : null;

    if (currentDir) {
      // The new release starts from a clean clone, so tracked edits made in
      // the running release do not come along.
      const trackedChanges = await readTrackedChanges(currentDir, sharedPaths);
      if (trackedChanges) {
        if (autoConfirm) {
          // Nobody is watching an auto-deploy, so asking would only stall it
          // until the confirmation timeout expires.
          broadcast('clone', 'Local changes detected. Discarding them automatically...\n');
        } else if (deployment.discard_local_changes) {
          broadcast(
            'clone',
            'Local changes detected. Discarding them without asking, as this deployment is configured to...\n',
          );
        } else {
          broadcast('clone', 'Local changes detected. Waiting for confirmation to discard them...\n');
          const confirmed = await waitForConfirmation(id, trackedChanges);
          if (!confirmed) throw new Error('Deployment cancelled: local changes were not discarded.');
          broadcast('clone', 'Local changes discarded. The new release starts from a clean clone.\n');
        }
      }
    }

    broadcast('clone', `Cloning ${repo_url} (branch: ${branch}) into a new release...\n`);
    const buildDir = await newBuildDir(deploy_path);
    releaseDir = buildDir;
    await spawnStep(
      'git',
      ['clone', '--branch', branch, '--depth', '1', repo_url, buildDir],
      config.DEPLOY_BASE_DIR,
      id,
      'clone',
    );
    const builtAt = now();
    releaseDir = await nameRelease(deploy_path, buildDir, await readHeadCommit(buildDir), new Date(builtAt));
    const release = path.basename(releaseDir);

    if (sharedPaths.length > 0) {
      broadcast('clone', `Linking shared paths: ${sharedPaths.join(', ')}...\n`);
      await linkSharedPaths({
        deployPath: deploy_path,
        releaseDir,
        currentDir: current?.dir ?? null,
        sharedPaths,
        log: (line) => broadcast('clone', line),
      });
    }

    // A copy of the running release's node_modules lets the install below
    // only add what changed, instead of downloading and compiling everything
    // on every deploy.
    const runningModules = current ? path.join(current.dir, 'node_modules') : null;
    if (
      runningModules &&
      (await isRealDirectory(runningModules)) &&
      !(await pathExists(path.join(releaseDir, 'node_modules')))
    ) {
      broadcast('clone', 'Copying node_modules from the running release...\n');
      await spawnStep('cp', ['-a', runningModules, path.join(releaseDir, 'node_modules')], releaseDir, id, 'clone');
    }

    // 3. Install
    if (install_cmd && install_cmd !== 'skip') {
      broadcast('install', `Running ${install_cmd}...\n`);
      // Split on runs of whitespace so extra/leading spaces never produce empty
      // argv entries (which a process like npm would reject).
      const [cmd, ...args] = install_cmd.trim().split(/\s+/);
      await spawnStep(cmd, args, releaseDir, id, 'install', installEnvironment());
    }

    // 4. Build
    if (build_cmd) {
      broadcast('build', `Running ${build_cmd}...\n`);
      const [cmd, ...args] = build_cmd.trim().split(/\s+/);
      await spawnStep(cmd, args, releaseDir, id, 'build');
    }

    // 5. Post-setup script
    if (post_setup_script) {
      broadcast('post_setup', 'Running post-setup script...\n');
      await runScript(post_setup_script, releaseDir, id, 'post_setup');
    }

    // 6. Switch and start
    if (currentDir) {
      const leftovers = await findLeftovers(currentDir, releaseDir, sharedPaths);
      if (leftovers.length > 0) {
        const hint = 'Add them to Shared paths to keep them across deploys.';
        if (autoConfirm) {
          const shown = leftovers.slice(0, 5).join(', ') + (leftovers.length > 5 ? ', ...' : '');
          throw permanentError(
            `Files of the running release would be lost: ${shown}. ${hint} A deploy started by hand can leave them behind.`,
          );
        }
        broadcast(
          'start',
          'Files of the running release are missing in the new one. Waiting for confirmation to leave them behind...\n',
        );
        const confirmed = await waitForConfirmation(id, leftovers.join('\n'), 'start');
        if (!confirmed) {
          throw new Error(`Deployment cancelled: ${pm2_name} keeps running the previous release. ${hint}`);
        }
        broadcast('start', 'Leaving them behind. They stay in the previous release folder until it is cleaned up.\n');
      }
    }

    await preflightActivation(deployment, releaseDir, pm2Ops);
    broadcast(
      'start',
      isRedeploy && current
        ? `Switching to release ${release} and ${restartPhrase(deployment)}...\n`
        : `Starting PM2 process ${pm2_name} from release ${release}...\n`,
    );
    activating = true;
    if (beforeActivate) undoBeforeActivate = await beforeActivate();
    const legacyName = current?.legacy ? await legacyReleaseName(deployment, current.dir, builtAt) : null;
    live = { previous: await putLive(deploy_path, releaseDir, legacyName), failed: releaseDir };
    await activateDeployment(deployment, pm2Ops, (line) => broadcast('start', `${line}\n`));

    // 7. Health check
    await verifyHealth(deployment, pm2Ops, ops, broadcast);
    live = null;
    await rememberProcessList(deployment, pm2Ops, broadcast);

    // Recorded before 'done' goes out, so a client that reloads the
    // deployments on 'done' already sees the new version.
    const { commit, version } = await readDeployedRevision(deploy_path);
    await recordDeploy(id, { commit, version, triggeredBy: trigger });
    await updateLastDeployed(id);
    await pruneReleases(deploy_path).catch((err) => {
      logger.warn(`[DEPLOY] Could not clean up old releases of "${pm2_name}": ${err.message}`);
    });
    await setDeploying(id, false);
    broadcast('done', '', 'success');
    return { ok: true };
  } catch (err) {
    let message = errorMessage(err);
    let permanent = err?.permanent === true;
    if (undoBeforeActivate) {
      try {
        await undoBeforeActivate();
      } catch (undoErr) {
        message += ` Undoing the step before the switch failed: ${errorMessage(undoErr)}`;
      }
    }
    if (beforeActivate && activating && !live) {
      // The hook may have stopped the app, and the switch never happened:
      // the running release starts again as it was.
      try {
        await activateDeployment(deployment, pm2Ops);
        message += ' Started the running release again.';
      } catch (startErr) {
        message += ` Starting the running release again failed: ${errorMessage(startErr)}`;
      }
    }
    if (live) {
      message += await restorePrevious(deployment, live, pm2Ops, broadcast);
      // The commit broke the app once it ran; trying it again would only
      // take the app down again.
      permanent = true;
    } else if (releaseDir) {
      await fsp.rm(releaseDir, { recursive: true, force: true }).catch(() => {});
    }
    logger.error(`[DEPLOY] Deployment failed for "${pm2_name}": ${message}`);
    broadcast('error', message, 'error');
    await releaseDeploying(id, ops);
    return { ok: false, error: message, permanent };
  }
}

/**
 * Restart a deployed app with its saved configuration: the env file is read
 * again and the PM2 options applied, without clone and build. The health
 * check of a deploy follows. Nothing is rolled back when it fails: the code
 * did not change, the configuration did. Its first stage is `restart`, which
 * tells the client what kind of run it watches.
 *
 * @param {object} deployment - Full deployment record from deploymentStorage.
 * @param {{ ops?: DeployOps }} [opts]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function runRestart(deployment, { ops = {} } = {}) {
  const { id, pm2_name } = deployment;
  const pm2Ops = pm2Operations(ops);
  const broadcast = (stage, line, status = 'running') => report(id, stage, line, status);

  startRun(id, 'restart');
  try {
    await setDeploying(id, true);
    broadcast('restart', `${capitalize(restartPhrase(deployment))} with the saved configuration...\n`);
    await activateDeployment(deployment, pm2Ops, (line) => broadcast('restart', `${line}\n`));
    await verifyHealth(deployment, pm2Ops, ops, broadcast);
    await rememberProcessList(deployment, pm2Ops, broadcast);
    await setDeploying(id, false);
    logger.info(`[DEPLOY] Restarted "${pm2_name}" with the saved configuration`);
    broadcast('done', '', 'success');
    return { ok: true };
  } catch (err) {
    const message = errorMessage(err);
    logger.error(`[DEPLOY] Restart failed for "${pm2_name}": ${message}`);
    broadcast('error', message, 'error');
    await releaseDeploying(id, ops);
    return { ok: false, error: message };
  }
}

/**
 * Clear the `deploying` flag at the end of a failed run, without ever
 * throwing: the error has been broadcast by then and the caller still has to
 * answer. A database that is away (`DatabaseUnavailableError`) is tried again
 * a few times with growing pauses; any other failure, or the last one, is
 * logged. A flag that stays set is cleared by the reset at the next start.
 *
 * @param {string} id - Deployment id.
 * @param {DeployOps} [ops] - `sleep` replaces the real pause in tests.
 * @param {number} [attempts] - Tries in all.
 * @returns {Promise<boolean>} Whether the flag was cleared.
 */
export async function releaseDeploying(id, ops = {}, attempts = 5) {
  const sleep = ops.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await setDeploying(id, false);
      return true;
    } catch (err) {
      if (!isDatabaseUnavailable(err) || attempt >= attempts) {
        logger.error(`[DEPLOY] Could not clear the deploying flag of ${id}: ${errorMessage(err)}`);
        return false;
      }
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
}

/**
 * Put an earlier release live again: switch the app path to it, restart the
 * app and run the health check. When that release is not healthy either, the
 * one that was live before goes back.
 *
 * Afterwards the branch watcher counts the commit that was left as handled,
 * so it does not deploy it again right away; the next commit on the branch
 * is deployed as usual.
 *
 * @param {object} deployment - Full deployment record from deploymentStorage.
 * @param {{ release?: string | null, ops?: DeployOps }} [opts] - `release`
 *   names the release to go back to; by default the newest one before the
 *   live one.
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function runRollback(deployment, { release = null, ops = {} } = {}) {
  const { id, pm2_name, deploy_path } = deployment;
  const pm2Ops = pm2Operations(ops);
  const broadcast = (stage, line, status = 'running') => report(id, stage, line, status);

  startRun(id, 'rollback');
  let live = null;

  try {
    await setDeploying(id, true);
    const current = await activeRelease(deploy_path);
    const releases = await listReleases(deploy_path);
    const liveIndex = releases.findIndex((r) => r.active);
    if (!current || current.legacy || liveIndex === -1) {
      throw new Error(`${pm2_name} does not run from a release folder yet. Deploy it once first.`);
    }
    const target = release ? releases.find((r) => r.name === release) : releases[liveIndex + 1];
    if (!target) {
      throw new Error(release ? `Release ${release} not found.` : 'There is no earlier release to roll back to.');
    }
    if (target.active) {
      throw new Error(`Release ${target.name} is already live.`);
    }

    broadcast('rollback', `Switching ${pm2_name} to release ${target.name}...\n`);
    await switchRelease(deploy_path, path.join(releasesDir(deploy_path), target.name));
    live = { previous: current.dir, failed: null };

    broadcast('start', `${capitalize(restartPhrase(deployment))}...\n`);
    await activateDeployment(deployment, pm2Ops, (line) => broadcast('start', `${line}\n`));
    await verifyHealth(deployment, pm2Ops, ops, broadcast);
    live = null;
    await rememberProcessList(deployment, pm2Ops, broadcast);

    const left = await readHeadCommit(current.dir);
    const { commit, version } = await readDeployedRevision(deploy_path);
    await recordDeploy(id, { commit, version, triggeredBy: 'rollback' });
    if (left) {
      await updateWatchState(id, {
        lastCheckedAt: deployment.watch_last_checked_at ?? null,
        lastCommit: left,
        lastError: deployment.watch_last_error ?? null,
      });
    }
    await setDeploying(id, false);
    logger.info(`[DEPLOY] Rolled back "${pm2_name}" to release ${target.name}`);
    broadcast('done', '', 'success');
    return { ok: true };
  } catch (err) {
    let message = errorMessage(err);
    if (live) {
      const back = path.basename(live.previous);
      broadcast('revert', `Switching ${pm2_name} back to release ${back}...\n`);
      try {
        await switchRelease(deploy_path, live.previous);
        await activateDeployment(deployment, pm2Ops);
        message += ` Switched back to release ${back}.`;
      } catch (backErr) {
        message += ` Switching back to release ${back} failed as well: ${errorMessage(backErr)}`;
      }
    }
    logger.error(`[DEPLOY] Rollback failed for "${pm2_name}": ${message}`);
    broadcast('error', message, 'error');
    await releaseDeploying(id, ops);
    return { ok: false, error: message };
  }
}

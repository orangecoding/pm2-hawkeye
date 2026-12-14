/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Every process of the machine, like htop, and signals to end one.
 *
 * Linux reads `/proc`, so CPU usage is the share of one core a process used
 * since the previous sample, the way htop shows it. Other Unix systems
 * (macOS) run `ps`, whose CPU column is the kernel's own recent average.
 * Windows is not supported.
 *
 * Nothing here is stored: the feed samples every two seconds while at least
 * one client watches, and stops when the last one leaves.
 */

import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir } from 'node:fs/promises';
import * as pm2 from './pm2Service.js';
import { sanitizeForLog } from '../security/security.js';
import logger from './logger.js';

const execFileAsync = promisify(execFile);

/** Signals a user may send. SIGTERM asks a process to end, SIGKILL ends it at once. */
export const SIGNALS = Object.freeze(['SIGTERM', 'SIGKILL']);

/** Interval of the live feed. */
export const FEED_INTERVAL_MS = 2000;

/** Clock ticks per second in `/proc/<pid>/stat` (USER_HZ, fixed by the Linux ABI). */
const CLOCK_TICKS = 100;

/** Longest command line sent to clients; longer ones are cut. */
const MAX_COMMAND_LENGTH = 512;

/** How long the parsed `/etc/passwd` is reused. */
const PASSWD_TTL_MS = 60_000;

/** Command line of the PM2 daemon, e.g. `PM2 v7.0.2: God Daemon (/home/deploy/.pm2)`. */
const PM2_DAEMON_PATTERN = /^PM2 v[\d.]+: God Daemon/;

/** Environment for `ps`, so dates and decimals do not follow the locale. */
const PS_ENV = { ...process.env, LC_ALL: 'C' };

/**
 * One process as clients receive it.
 *
 * @typedef {{
 *   pid: number,
 *   ppid: number,
 *   uid: number,
 *   user: string,
 *   cpu: number,
 *   mem: number,
 *   rss: number,
 *   state: string,
 *   cpuTime: number,
 *   startedAt: number,
 *   command: string,
 * }} SystemProcess
 * `cpu` is in percent of one core, `mem` in percent of the RAM, `rss` in
 * bytes, `cpuTime` the CPU seconds used so far and `startedAt` the start in
 * ms since the epoch. `state` is the one-letter state of ps (R running,
 * S sleeping, D waiting for I/O, Z zombie, T stopped, I idle).
 */

// Parsing ─────────────────────────────────────────────────────────────────

/**
 * Parse `/proc/<pid>/stat`.
 *
 * The command name sits in parentheses and may itself hold spaces and
 * parentheses, so the fields are counted from the last `)`.
 *
 * @param {string} text
 * @returns {{ comm: string, state: string, ppid: number, ticks: number, startTicks: number } | null}
 *   `ticks` is user plus system time in clock ticks, `startTicks` the start
 *   in clock ticks after boot.
 */
export function parseProcStat(text) {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  // Field 3 (state) is index 0 here, so field n is index n - 3.
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  if (fields.length < 20) return null;
  return {
    comm: text.slice(open + 1, close),
    state: fields[0],
    ppid: Number(fields[1]),
    ticks: Number(fields[11]) + Number(fields[12]),
    startTicks: Number(fields[19]),
  };
}

/**
 * Read the real user id and the resident memory from `/proc/<pid>/status`.
 *
 * @param {string} text
 * @returns {{ uid: number, rssKb: number }} `rssKb` is 0 for kernel threads.
 */
export function parseProcStatus(text) {
  const uid = /^Uid:\s+(\d+)/m.exec(text);
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);
  return { uid: uid ? Number(uid[1]) : -1, rssKb: rss ? Number(rss[1]) : 0 };
}

/**
 * Map user ids to names from the text of `/etc/passwd`.
 *
 * @param {string} text
 * @returns {Map<number, string>}
 */
export function parsePasswd(text) {
  const users = new Map();
  for (const line of text.split('\n')) {
    const [name, , uid] = line.split(':');
    if (name && uid && /^\d+$/.test(uid) && !users.has(Number(uid))) users.set(Number(uid), name);
  }
  return users;
}

/**
 * Turn the TIME column of ps into seconds: `[[dd-]hh:]mm:ss[.cc]`.
 *
 * @param {string} text
 * @returns {number}
 */
export function parseCpuTime(text) {
  const [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
  const parts = clock.split(':').map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return Number(days) * 86_400 + (Number.isFinite(seconds) ? seconds : 0);
}

const PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;

/**
 * Parse one line of `ps -o pid=,ppid=,uid=,user=,%cpu=,%mem=,rss=,state=,time=,lstart=,command=`.
 *
 * @param {string} line
 * @returns {SystemProcess | null}
 */
export function parsePsLine(line) {
  const match = PS_LINE.exec(line);
  if (!match) return null;
  const [, pid, ppid, uid, user, cpu, mem, rss, state, time, lstart, command] = match;
  return {
    pid: Number(pid),
    ppid: Number(ppid),
    uid: Number(uid),
    user,
    cpu: round1(Number(cpu)),
    mem: round1(Number(mem)),
    rss: Number(rss) * 1024,
    state: state[0],
    cpuTime: parseCpuTime(time),
    startedAt: Date.parse(lstart) || 0,
    command: cutCommand(command),
  };
}

/**
 * Share of one core a process used between two samples, in percent.
 *
 * @param {number} ticksBefore - CPU ticks at the earlier sample.
 * @param {number} ticksNow - CPU ticks now.
 * @param {number} elapsedMs - Wall time between the samples.
 * @returns {number}
 */
export function cpuPercent(ticksBefore, ticksNow, elapsedMs) {
  if (elapsedMs <= 0 || ticksNow < ticksBefore) return 0;
  return round1((((ticksNow - ticksBefore) / CLOCK_TICKS) * 1000 * 100) / elapsedMs);
}

/** Round to one decimal place. */
function round1(value) {
  return Math.round(value * 10) / 10;
}

/** Cut an overlong command line. */
function cutCommand(command) {
  return command.length > MAX_COMMAND_LENGTH ? `${command.slice(0, MAX_COMMAND_LENGTH)}…` : command;
}

// Linux ───────────────────────────────────────────────────────────────────

let passwdCache = { at: 0, users: new Map() };

/** User names by id, read from `/etc/passwd` at most once a minute. */
async function readUsers() {
  if (Date.now() - passwdCache.at < PASSWD_TTL_MS) return passwdCache.users;
  const users = await readFile('/etc/passwd', 'utf8')
    .then(parsePasswd)
    .catch(() => new Map());
  passwdCache = { at: Date.now(), users };
  return users;
}

/** Boot time in ms since the epoch, from the `btime` line of `/proc/stat`. */
async function readBootTime() {
  const text = await readFile('/proc/stat', 'utf8');
  return Number(/^btime\s+(\d+)/m.exec(text)?.[1] ?? 0) * 1000;
}

/**
 * Previous CPU ticks per process, keyed by pid and start, so a reused pid
 * does not inherit the ticks of the process that had it before.
 *
 * @type {{ at: number, ticks: Map<string, number> } | null}
 */
let previousSample = null;

/**
 * Read one process from `/proc`, or null when it ended meanwhile.
 *
 * @param {number} pid
 */
async function readLinuxProcess(pid) {
  try {
    const [statText, statusText, cmdline] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8'),
      readFile(`/proc/${pid}/status`, 'utf8'),
      readFile(`/proc/${pid}/cmdline`),
    ]);
    const stat = parseProcStat(statText);
    if (!stat) return null;
    const { uid, rssKb } = parseProcStatus(statusText);
    // Kernel threads have no command line; ps shows their name in brackets.
    const args = cmdline.toString('utf8').replace(/\0+$/, '').split('\0').join(' ').trim();
    return { pid, stat, uid, rssKb, command: args || `[${stat.comm}]` };
  } catch {
    return null;
  }
}

/** Collect every process from `/proc`. */
async function collectLinux() {
  const [entries, bootTime, meminfo, users] = await Promise.all([
    readdir('/proc'),
    readBootTime(),
    readFile('/proc/meminfo', 'utf8'),
    readUsers(),
  ]);
  const memTotalKb = Number(/^MemTotal:\s+(\d+)/m.exec(meminfo)?.[1] ?? 0);
  const now = Date.now();
  const raw = await Promise.all(
    entries.filter((name) => /^\d+$/.test(name)).map((name) => readLinuxProcess(Number(name))),
  );

  const ticks = new Map();
  const processes = [];
  for (const entry of raw) {
    if (!entry) continue;
    const { pid, stat, uid, rssKb, command } = entry;
    const key = `${pid}:${stat.startTicks}`;
    const startedAt = bootTime + (stat.startTicks * 1000) / CLOCK_TICKS;
    ticks.set(key, stat.ticks);
    const before = previousSample?.ticks.get(key);
    // Without an earlier sample, fall back to the average since the start.
    const cpu =
      before !== undefined
        ? cpuPercent(before, stat.ticks, now - previousSample.at)
        : cpuPercent(0, stat.ticks, Math.max(now - startedAt, 1));
    processes.push({
      pid,
      ppid: stat.ppid,
      uid,
      user: users.get(uid) ?? String(uid),
      cpu,
      mem: memTotalKb > 0 ? round1((rssKb / memTotalKb) * 100) : 0,
      rss: rssKb * 1024,
      state: stat.state,
      cpuTime: Math.round(stat.ticks / CLOCK_TICKS),
      startedAt: Math.round(startedAt),
      command: cutCommand(command),
    });
  }
  previousSample = { at: now, ticks };
  return processes;
}

// Other Unix (macOS) ──────────────────────────────────────────────────────

const PS_COLUMNS = 'pid=,ppid=,uid=,user=,%cpu=,%mem=,rss=,state=,time=,lstart=,command=';

/** Collect every process through `ps`. */
async function collectPs() {
  const { stdout } = await execFileAsync('ps', ['-axww', '-o', PS_COLUMNS], {
    env: PS_ENV,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout
    .split('\n')
    .map(parsePsLine)
    .filter((row) => row !== null);
}

// Public API ──────────────────────────────────────────────────────────────

/**
 * Whether this platform can list processes.
 *
 * @returns {boolean}
 */
export function isSupported() {
  return process.platform !== 'win32';
}

/**
 * List every process of the machine with a summary like the head of htop.
 *
 * @returns {Promise<{
 *   supported: boolean,
 *   processes: SystemProcess[],
 *   summary: { tasks: number, running: number, load: number[], uptime: number, cores: number,
 *     hostname: string, user: string, uid: number|null } | null,
 *   sampledAt: number,
 * }>} `uptime` is in seconds; `user` and `uid` belong to the user Hawkeye runs as.
 */
export async function listSystemProcesses() {
  if (!isSupported()) return { supported: false, processes: [], summary: null, sampledAt: Date.now() };
  const processes = process.platform === 'linux' ? await collectLinux() : await collectPs();
  return {
    supported: true,
    processes,
    summary: {
      tasks: processes.length,
      running: processes.filter((p) => p.state === 'R').length,
      load: os.loadavg().map(round2),
      uptime: Math.round(os.uptime()),
      cores: os.cpus().length,
      hostname: os.hostname(),
      user: os.userInfo().username,
      uid: process.getuid?.() ?? null,
    },
    sampledAt: Date.now(),
  };
}

/** Round a load average to two decimal places. */
function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Mark the processes Hawkeye knows: itself, the PM2 daemon and the apps PM2
 * runs, and say which ones Hawkeye may signal.
 *
 * @param {SystemProcess[]} processes
 * @param {{ pid?: number, pm_id: number, name: string }[]} pm2Processes - PM2's process list.
 * @param {{ selfPid?: number, uid?: number|null }} [options]
 * @returns {(SystemProcess & { kind: 'self'|'pm2'|'pm2-daemon'|null, pm2: { id: number, name: string }|null,
 *   canSignal: boolean })[]}
 */
export function annotateSystemProcesses(
  processes,
  pm2Processes,
  { selfPid = process.pid, uid = process.getuid?.() } = {},
) {
  const byPid = new Map(pm2Processes.filter((p) => p.pid).map((p) => [p.pid, { id: p.pm_id, name: p.name }]));
  return processes.map((proc) => {
    const app = byPid.get(proc.pid) ?? null;
    let kind = null;
    if (proc.pid === selfPid) kind = 'self';
    else if (app) kind = 'pm2';
    else if (PM2_DAEMON_PATTERN.test(proc.command)) kind = 'pm2-daemon';
    return { ...proc, kind, pm2: app, canSignal: uid === 0 || proc.uid === uid };
  });
}

/**
 * Start and command line of a running process, or null when there is none.
 *
 * @param {number} pid
 * @returns {Promise<{ startedAt: number, command: string } | null>}
 */
async function readProcessIdentity(pid) {
  if (process.platform === 'linux') {
    const entry = await readLinuxProcess(pid);
    if (!entry) return null;
    const bootTime = await readBootTime();
    return {
      startedAt: Math.round(bootTime + (entry.stat.startTicks * 1000) / CLOCK_TICKS),
      command: entry.command,
    };
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-ww', '-o', 'lstart=,command=', '-p', String(pid)], { env: PS_ENV });
    const match = /^\s*(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(stdout.trim());
    return match ? { startedAt: Date.parse(match[1]) || 0, command: match[2] } : null;
  } catch {
    // ps exits with 1 when the pid does not exist.
    return null;
  }
}

/**
 * Send a signal to a process.
 *
 * `startedAt` is the start the client saw in the list. When the process
 * with that pid started at another time, the pid now belongs to another
 * process and nothing is sent.
 *
 * @param {{ pid: number, signal: string, startedAt?: number|null }} request
 * @param {{ name: string, identity: string }} actor - Who asked, for the log.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>}
 */
export async function signalProcess({ pid, signal, startedAt = null }, actor) {
  if (!isSupported()) return { ok: false, status: 501, error: 'Process signals are not supported on Windows.' };
  if (!Number.isSafeInteger(pid) || pid < 2) return { ok: false, status: 400, error: 'Invalid PID.' };
  if (!SIGNALS.includes(signal)) {
    return { ok: false, status: 400, error: `Signal must be one of ${SIGNALS.join(', ')}.` };
  }
  if (startedAt !== null && !Number.isFinite(startedAt)) {
    return { ok: false, status: 400, error: 'startedAt must be a number.' };
  }

  const identity = await readProcessIdentity(pid);
  if (!identity) return { ok: false, status: 404, error: `PID ${pid} has already ended.` };
  if (startedAt !== null && Math.abs(identity.startedAt - startedAt) > 1000) {
    return { ok: false, status: 409, error: `PID ${pid} now belongs to another process. Nothing was sent.` };
  }

  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code === 'EPERM') {
      return {
        ok: false,
        status: 403,
        error: `Hawkeye runs as ${os.userInfo().username} and may not signal PID ${pid}.`,
      };
    }
    if (error.code === 'ESRCH') return { ok: false, status: 404, error: `PID ${pid} has already ended.` };
    throw error;
  }
  logger.info(
    `[SYSTEM] ${actor.name} (${actor.identity}) sent ${signal} to PID ${pid}: ${sanitizeForLog(identity.command.slice(0, 200))}`,
  );
  return { ok: true };
}

// Live feed ───────────────────────────────────────────────────────────────

/** @type {Set<(snapshot: object) => void>} */
const listeners = new Set();
let feedTimer = null;
let feedBusy = false;
let latestSnapshot = null;

/**
 * Take one snapshot: the process list, annotated with what PM2 runs. A PM2
 * error only costs the annotation.
 */
async function takeSnapshot() {
  const result = await listSystemProcesses();
  if (!result.supported) return result;
  let pm2Processes = [];
  try {
    pm2Processes = await pm2.loadProcessList();
  } catch {
    // Annotation only; the list is still worth sending.
  }
  return { ...result, processes: annotateSystemProcesses(result.processes, pm2Processes) };
}

/** Sample once and hand the snapshot to every listener. */
async function feedTick() {
  if (feedBusy) return;
  feedBusy = true;
  try {
    latestSnapshot = await takeSnapshot();
    for (const listener of listeners) listener(latestSnapshot);
  } catch (error) {
    logger.warn(`[SYSTEM] Listing processes failed: ${error.message}`);
  } finally {
    feedBusy = false;
  }
}

/**
 * Receive a snapshot of every process every two seconds. The first
 * subscriber starts the sampling, the last one to leave stops it.
 *
 * @param {(snapshot: object) => void} listener
 * @returns {() => void} Unsubscribe.
 */
export function subscribeSystemProcesses(listener) {
  listeners.add(listener);
  if (latestSnapshot) listener(latestSnapshot);
  if (!feedTimer) {
    feedTick();
    feedTimer = setInterval(feedTick, FEED_INTERVAL_MS);
    feedTimer.unref?.();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && feedTimer) {
      clearInterval(feedTimer);
      feedTimer = null;
      latestSnapshot = null;
      previousSample = null;
    }
  };
}

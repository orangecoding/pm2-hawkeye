/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Helpers for the System processes table on the Host page: sorting,
 * filtering, the kill question and the htop-style number formats.
 */

/** Rows drawn at once until the user asks for all of them. */
export const ROW_LIMIT = 250;

/** Columns that sort, with the direction a first click sorts in. */
export const SORT_KEYS = {
  pid: 1,
  user: 1,
  cpu: -1,
  mem: -1,
  rss: -1,
  cpuTime: -1,
  command: 1,
};

/**
 * Key of a process that stays the same while it runs and differs from any
 * later process that gets the same pid.
 *
 * @param {{ pid: number, startedAt: number }} proc
 * @returns {string}
 */
export function processRowKey(proc) {
  return `${proc.pid}:${proc.startedAt}`;
}

/**
 * Filter and sort the process list.
 *
 * The filter matches pid, user, command and PM2 name, ignoring case. Ties
 * are broken by pid so rows with equal values keep their order between
 * updates instead of swapping places every two seconds.
 *
 * @param {object[]} processes
 * @param {{ query?: string, onlyUser?: string|null, sort?: string, dir?: 1|-1 }} options
 * @returns {object[]}
 */
export function filterAndSortProcesses(processes, { query = '', onlyUser = null, sort = 'cpu', dir = -1 } = {}) {
  const needle = query.trim().toLowerCase();
  const rows = processes.filter((p) => {
    if (onlyUser && p.user !== onlyUser) return false;
    if (!needle) return true;
    return `${p.pid} ${p.user} ${p.command} ${p.pm2?.name ?? ''}`.toLowerCase().includes(needle);
  });
  return rows.sort((a, b) => {
    const x = a[sort];
    const y = b[sort];
    const order = typeof x === 'string' ? x.localeCompare(y) : (x ?? 0) - (y ?? 0);
    return order * dir || a.pid - b.pid;
  });
}

/**
 * The next sort after a click on a column header: the same column flips its
 * direction, another one starts in its natural direction.
 *
 * @param {{ sort: string, dir: 1|-1 }} current
 * @param {string} key
 * @returns {{ sort: string, dir: 1|-1 }}
 */
export function nextSort(current, key) {
  if (current.sort === key) return { sort: key, dir: current.dir === 1 ? -1 : 1 };
  return { sort: key, dir: SORT_KEYS[key] ?? 1 };
}

/**
 * The question the Kill button asks, naming what ending the process means.
 *
 * @param {{ pid: number, kind: string|null, pm2: { name: string }|null }} proc
 * @returns {string}
 */
export function killQuestion(proc) {
  if (proc.kind === 'self') return 'End Hawkeye itself?';
  if (proc.kind === 'pm2-daemon') return 'End PM2 and all its apps?';
  if (proc.kind === 'pm2' && proc.pm2) return `End ${proc.pm2.name}? PM2 restarts it.`;
  return `End PID ${proc.pid}?`;
}

/**
 * CPU time the way htop's TIME+ column shows it: `m:ss.cc` below an hour,
 * `h:mm:ss` from one hour on.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function formatCpuTime(seconds) {
  const total = Math.max(0, seconds || 0);
  if (total >= 3600) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = Math.floor(total % 60);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  const m = Math.floor(total / 60);
  const s = (total % 60).toFixed(2).padStart(5, '0');
  return `${m}:${s}`;
}

/**
 * Machine uptime as `41 d 03:12`, or `03:12` below a day.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const days = Math.floor(total / 86_400);
  const hours = String(Math.floor((total % 86_400) / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  return days > 0 ? `${days} d ${hours}:${minutes}` : `${hours}:${minutes}`;
}

/**
 * Pressure level of a CPU value: from 50 % of one core a process stands
 * out, from 80 % it is critical.
 *
 * @param {number} cpu
 * @returns {'normal'|'warn'|'critical'}
 */
export function cpuLevel(cpu) {
  if (cpu >= 80) return 'critical';
  if (cpu >= 50) return 'warn';
  return 'normal';
}

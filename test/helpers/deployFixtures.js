/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Helpers for tests that run real deploys against a local git repository and
 * a fake PM2.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Run git in `cwd` with a throwaway identity.
 *
 * @param {string} cwd
 * @param {...string} args
 * @returns {string} Trimmed stdout.
 */
export function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * A stand-in for PM2 with one process per name. A start bumps the pid; a
 * process whose start script contains CRASH restarts on every look, the way
 * PM2 restarts an app that keeps dying.
 */
export function fakePm2() {
  const processes = new Map();
  const crashing = new Set();
  let pid = 100;
  let nextId = 0;
  return {
    processes,
    /** The options of every start, oldest first. */
    starts: [],
    /** What each save of the process list would bring back, oldest first: app name -> env. */
    saves: [],
    startProcess: async function (options) {
      this.starts.push(structuredClone(options));
      const script = path.resolve(options.cwd, options.script);
      if (fs.readFileSync(script, 'utf8').includes('CRASH')) crashing.add(options.name);
      else crashing.delete(options.name);
      const before = processes.get(options.name);
      pid += 1;
      processes.set(options.name, {
        name: options.name,
        pid,
        pm_id: before ? before.pm_id : nextId++,
        pm2_env: {
          status: 'online',
          pm_exec_path: script,
          pm_cwd: options.cwd,
          pm_uptime: pid,
          restart_time: before ? before.pm2_env.restart_time : 0,
          args: [],
          node_args: [],
          env: { ...options.env },
        },
      });
    },
    stopProcess: async (processId) => {
      for (const proc of processes.values()) {
        if (String(proc.pm_id) === String(processId) || proc.name === processId) proc.pm2_env.status = 'stopped';
      }
    },
    deleteProcess: async (nameOrId) => {
      for (const [name, proc] of processes) {
        if (String(proc.pm_id) === String(nameOrId) || name === nameOrId) processes.delete(name);
      }
    },
    saveProcessList: async function () {
      this.saves.push(Object.fromEntries([...processes.values()].map((p) => [p.name, { ...p.pm2_env.env }])));
    },
    loadProcessList: async () => {
      for (const name of crashing) processes.get(name).pm2_env.restart_time += 1;
      return structuredClone([...processes.values()]);
    },
  };
}

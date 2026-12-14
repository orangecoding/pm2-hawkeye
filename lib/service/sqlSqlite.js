/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * SQLite driver of the SQL Explorer. Every task runs in a worker thread of
 * its own (`sqlSqliteWorker.js`), which is terminated when it runs longer
 * than the query timeout, so neither a slow query nor a locked file can
 * stall Hawkeye.
 */

import { Worker } from 'node:worker_threads';

/**
 * Run one task in a fresh worker.
 *
 * @param {{ op: 'test'|'schema'|'query'|'update', path: string, readOnly: boolean, sql?: string,
 *   limit?: number, confirmWrite?: boolean }} task - `update` takes the fields of a cell edit, see
 *   updateCell in sqlExplorer.js.
 * @param {number} timeoutMs
 * @returns {Promise<object>} The worker's answer, `{ status: 'error', error }` when it failed or timed out.
 */
export function runSqliteTask(task, timeoutMs) {
  return new Promise((resolve) => {
    // No inherited flags: `--inspect` or `--input-type` of the main process
    // would break the worker.
    const worker = new Worker(new URL('./sqlSqliteWorker.js', import.meta.url), { workerData: task, execArgv: [] });
    let settled = false;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      finish({ status: 'error', error: `Stopped after ${Math.round(timeoutMs / 1000)} s.` });
      worker.terminate();
    }, timeoutMs);
    worker.once('message', finish);
    worker.once('error', (error) => finish({ status: 'error', error: error.message }));
    worker.once('exit', (code) => finish({ status: 'error', error: `The SQLite worker ended with code ${code}.` }));
  });
}

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

'use strict';

/**
 * Stop guard for a process that Hawkeye runs as root.
 *
 * `bin/hawkeye-root-node` preloads this file (`node --require`) into the root
 * process. PM2 cannot signal a root process, so the wrapper passes fd 4: the
 * read end of a FIFO that only the wrapper writes to. When PM2 stops the
 * wrapper, it writes the signal name and closes the FIFO. When PM2 kills the
 * wrapper outright, the FIFO closes too. Either way the guard sees the end of
 * the FIFO, sends the signal to its own process (SIGINT unless told
 * otherwise), and after the process's kill_timeout sends SIGKILL, just as PM2
 * would for a process it can signal.
 *
 * Without a FIFO on fd 4 (the process was not started by the wrapper) the
 * guard does nothing.
 *
 * CommonJS, because `--require` runs before the app and must not depend on
 * how the app loads its modules.
 */

const fs = require('node:fs');
const net = require('node:net');

/** The fd the wrapper passes the FIFO on. */
const STOP_FD = 4;

/** Signals the wrapper may forward. Anything else falls back to SIGINT. */
const STOP_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGHUP']);

/** PM2's default kill_timeout, used when the process has none set. */
const DEFAULT_KILL_TIMEOUT_MS = 1600;

/**
 * Send the stop signal to this process, then SIGKILL once kill_timeout has
 * passed. The timer is unref'd, so a process that exits in time is not held.
 *
 * @param {string} requested - Signal name read from the FIFO, may be empty.
 */
function stopProcess(requested) {
  const signal = STOP_SIGNALS.has(requested) ? requested : 'SIGINT';
  const timeout = Number(process.env.kill_timeout) || DEFAULT_KILL_TIMEOUT_MS;
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), timeout).unref();
  process.kill(process.pid, signal);
}

/**
 * Watch fd 4 for the end of the wrapper's FIFO. The socket is unref'd, so it
 * never keeps the app alive on its own.
 */
function watchStopFifo() {
  let isFifo = false;
  try {
    isFifo = fs.fstatSync(STOP_FD).isFIFO();
  } catch {
    // fd 4 is not open: not started by the wrapper.
  }
  if (!isFifo) return;

  const fifo = new net.Socket({ fd: STOP_FD, readable: true, writable: false });
  let received = '';
  fifo.setEncoding('utf8');
  fifo.on('data', (chunk) => {
    received += chunk;
  });
  fifo.on('error', () => {
    // Nothing to stop on: only the end of the FIFO means the wrapper is gone.
  });
  fifo.once('end', () => stopProcess(received.trim()));
  fifo.unref();
}

watchStopFifo();

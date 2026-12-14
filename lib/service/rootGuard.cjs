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
const { isMainThread } = require('node:worker_threads');

/** The fd the wrapper passes the FIFO on. */
const STOP_FD = 4;

/** Signals the wrapper may forward. Anything else falls back to SIGINT. */
const STOP_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGHUP']);

/** PM2's default kill_timeout, used when the process has none set. */
const DEFAULT_KILL_TIMEOUT_MS = 1600;

/** How often the guard reads the FIFO itself to find its end, see watchStopFifo. */
const POLL_INTERVAL_MS = 100;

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
 * Watch fd 4 for the end of the wrapper's FIFO and stop the process once.
 *
 * Two readers share the fd. The socket reads it whenever the kernel reports
 * it readable, which on Linux includes the end of the FIFO. macOS never
 * reports that end, neither through kqueue (which libuv uses) nor through
 * poll(): the socket gets the signal name but never its 'end'. A read()
 * does see the end there, so a timer reads the fd directly as well: EAGAIN
 * while the wrapper still holds the writer, 0 once it is gone. That read
 * cannot block, because opening the socket (libuv's uv_pipe_open) switched
 * the fd to non-blocking mode. A blocking read in the thread pool or in a
 * worker would see the end too, but holds the process open: the app could no
 * longer exit on its own, and process.exit() would hang until the wrapper
 * ends.
 *
 * The socket and the timer are unref'd, so they never keep the app alive on
 * their own. The timer stops when the socket closes, because the socket
 * closes fd 4 and the app may get that number for a file of its own.
 *
 * `--require` loads this file into every worker thread as well. Only the main
 * thread watches: one stop signal per process, and no thread reads fd 4
 * after another one's socket closed it.
 */
function watchStopFifo() {
  if (!isMainThread) return;
  let isFifo = false;
  try {
    isFifo = fs.fstatSync(STOP_FD).isFIFO();
  } catch {
    // fd 4 is not open: not started by the wrapper.
  }
  if (!isFifo) return;

  let received = '';
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    clearInterval(poll);
    stopProcess(received.trim());
  };

  const fifo = new net.Socket({ fd: STOP_FD, readable: true, writable: false });
  fifo.setEncoding('utf8');
  fifo.on('data', (chunk) => {
    received += chunk;
  });
  fifo.on('error', () => {
    // Nothing to stop on: only the end of the FIFO means the wrapper is gone.
  });
  fifo.once('end', finish);
  fifo.once('close', () => clearInterval(poll));
  fifo.unref();

  const buffer = Buffer.alloc(64);
  const poll = setInterval(() => {
    let bytes;
    try {
      bytes = fs.readSync(STOP_FD, buffer);
    } catch (err) {
      // EAGAIN: the wrapper still holds the writer. Anything else: stop reading.
      if (err.code !== 'EAGAIN') clearInterval(poll);
      return;
    }
    if (bytes === 0) finish();
    else received += buffer.toString('utf8', 0, bytes);
  }, POLL_INTERVAL_MS);
  poll.unref();
}

watchStopFifo();

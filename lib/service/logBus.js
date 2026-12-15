/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * PM2 log bus service.
 *
 * Opens a single PM2 pub/sub bus connection that receives all process log
 * events in real time.  Each event is:
 *   1. Persisted to the database when the originating process is monitored.
 *   2. Forwarded to any active WebSocket subscribers for that process.
 *
 * The bus is started once at server startup via `startLogBus`.
 */

import EventEmitter from 'node:events';
import pm2 from 'pm2';
import { connect as connectPm2 } from './pm2Service.js';
import { groupLogLines } from './logBackfill.js';
import { handleAck, ACK_EVENT } from './logLevelService.js';
import { getByPm2Name } from '../storage/monitoringStorage.js';
import { insertLogEntry } from '../storage/logStorage.js';
import { ALERTING_LOG_TAG, evaluateAndDispatch } from './alertingService.js';
import { isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import { isMaintenanceError, noteSkippedWrite } from '../storage/db.js';
import logger from './logger.js';

/**
 * Launch the PM2 event bus, resolving with both the event emitter and the
 * underlying axon socket.
 *
 * `promisify` cannot be used here: it discards the second callback argument
 * (the socket), which carries the connection lifecycle events the reconnect
 * logging below relies on.
 *
 * @returns {Promise<{ bus: import('node:events').EventEmitter, busSocket: import('node:events').EventEmitter }>}
 */
function launchBus() {
  return new Promise((resolve, reject) => {
    pm2.launchBus((err, bus, busSocket) => {
      if (err) reject(err);
      else resolve({ bus, busSocket });
    });
  });
}

/** Internal event emitter -- one 'log' event per line for all processes. */
const emitter = new EventEmitter();
emitter.setMaxListeners(100);

let started = false;

/** Packets waiting for storage at most; further packets are emitted live but not stored. */
export const MAX_PENDING_PACKETS = 1000;

/**
 * Count what the log bus could not store and warn about it at most once per
 * `warnEveryMs`, naming how much was dropped since the last warning. The first
 * drop warns at once.
 *
 * @param {(count: number) => string} message - The warning for a count, without the `[LOG_BUS]` tag.
 * @param {{ warnEveryMs?: number, now?: () => number }} [options]
 * @returns {(count?: number) => void} Counts `count` dropped items, default 1.
 */
export function createDropWarning(message, { warnEveryMs = 60_000, now = Date.now } = {}) {
  let dropped = 0;
  let lastWarnAt = -Infinity;
  return (count = 1) => {
    dropped += count;
    const at = now();
    if (at - lastWarnAt < warnEveryMs) return;
    logger.warn(`[LOG_BUS] ${message(dropped)}`);
    dropped = 0;
    lastWarnAt = at;
  };
}

/**
 * Create a queue that runs storage jobs one after another, in call order, and
 * holds at most `limit` of them. A job offered beyond that is dropped, and a
 * warning names how many were dropped since the last warning, at most one per
 * `warnEveryMs`. A failing job never stops the ones behind it.
 *
 * @param {{ limit?: number, warnEveryMs?: number, now?: () => number }} [options]
 * @returns {(job: () => Promise<void>) => boolean} Queues a job; false when it was dropped.
 */
export function createBoundedQueue({ limit = MAX_PENDING_PACKETS, warnEveryMs = 60_000, now = Date.now } = {}) {
  let chain = Promise.resolve();
  let pending = 0;
  const warnDropped = createDropWarning(
    (count) => `Storage is behind, dropped ${count} log packets since the last warning`,
    { warnEveryMs, now },
  );
  return (job) => {
    if (pending >= limit) {
      warnDropped();
      return false;
    }
    pending += 1;
    chain = chain
      .then(job)
      .catch(() => {})
      .finally(() => {
        pending -= 1;
      });
    return true;
  };
}

/** Stores the packets of the live bus, see `createBoundedQueue`. */
const queuePacket = createBoundedQueue();

/** Counts the lines lost while the database is away, see `createDropWarning`. */
const warnDatabaseAway = createDropWarning(
  (count) => `Database not reachable, dropped ${count} log lines since the last warning`,
);

/**
 * Store the lines of one bus packet when their process is monitored, as
 * timestamped primary lines with any stack-trace continuations attached
 * (the grouping of the historical backfill), and check each entry for
 * alerts. Never throws: the lines of a database that is away are dropped and
 * counted by `onDatabaseAway`, those arriving during a database migration are
 * counted for its summary line, any other storage error is ignored, so the
 * live stream never suffers from the database.
 *
 * @param {string} appName - PM2 name of the process.
 * @param {string[]} lines - The non-empty lines of the packet.
 * @param {'stdout' | 'stderr'} source - The stream the packet came from.
 * @param {number} at - Time of the packet, ms.
 * @param {{ onDatabaseAway?: (count: number) => void }} [options] - Replaces the per-minute warning, for tests.
 * @returns {Promise<void>}
 */
export async function storePacketLines(appName, lines, source, at, { onDatabaseAway = warnDatabaseAway } = {}) {
  try {
    const row = await getByPm2Name(appName);
    if (!row) return;
    for (const group of groupLogLines(
      lines.map((text) => ({ text, source })),
      at,
    )) {
      await insertLogEntry(row.id, group);
      evaluateAndDispatch(appName, group.logLevel, group.log).catch((err) =>
        logger.warn(`${ALERTING_LOG_TAG} Dispatch error for ${appName}: ${err.message}`),
      );
    }
  } catch (err) {
    if (isDatabaseUnavailable(err)) onDatabaseAway(lines.length);
    else if (isMaintenanceError(err)) noteSkippedWrite('log line', lines.length);
    // Any other storage error must not affect the live stream either.
  }
}

/**
 * Start the PM2 log bus listener.  Safe to call multiple times (idempotent).
 *
 * Must be called after the DB is initialised and PM2 is reachable.
 *
 * @returns {Promise<void>}
 */
export async function startLogBus() {
  if (started) return;
  started = true;

  try {
    // Share pm2Service's connection: each pm2.connect() call opens a new RPC
    // socket, and startup retries this function until the daemon is reachable.
    await connectPm2();
    const { bus, busSocket } = await launchBus();

    /**
     * Handle a raw PM2 bus packet.
     *
     * @param {object} packet
     * @param {'stdout' | 'stderr'} source - The stream the packet came from.
     */
    function handlePacket(packet, source) {
      const appName = packet.process?.name;
      if (!appName) return;

      const rawData = String(packet.data ?? '');
      const at = typeof packet.at === 'number' && packet.at > 0 ? packet.at : Date.now();

      // PM2 may buffer several lines in one packet; split defensively.
      const lines = rawData.split(/\r?\n/).filter((l) => l.length > 0);

      // The storage is asynchronous, so packets go through one chain: they
      // are stored and checked for alerts in the order they arrived, and the
      // live stream below never waits for the database. Beyond
      // MAX_PENDING_PACKETS waiting packets a new one is not stored, only
      // emitted; while the database is away, its lines are dropped.
      queuePacket(() => storePacketLines(appName, lines, source, at));

      for (const text of lines) {
        // --- Notify WebSocket subscribers ---
        emitter.emit('log', { appName, text });
      }
    }

    bus.on('log:out', (packet) => handlePacket(packet, 'stdout'));
    bus.on('log:err', (packet) => handlePacket(packet, 'stderr'));

    // PM2 names the bus event after the packet's type, so this event carries
    // log-level acknowledgements and nothing else: an application's own
    // `process:msg` traffic never reaches here. Reusing the one bus connection
    // above is deliberate, launching a second bus would open a second axon
    // socket and duplicate every log line.
    bus.on(ACK_EVENT, handleAck);

    bus.on('error', (err) => {
      logger.warn(`[LOG_BUS] Bus error: ${err?.message ?? err}`);
    });

    // The bus runs over an auto-reconnecting axon socket (retry with backoff,
    // indefinitely). The emitter is reused across reconnects, so the listeners
    // above keep working without re-subscribing -- re-launching the bus would
    // open a second socket and duplicate every log line. We only surface the
    // socket lifecycle so a daemon restart and its recovery are visible in logs.
    if (busSocket && typeof busSocket.on === 'function') {
      busSocket.on('reconnect attempt', () => {
        logger.warn('[LOG_BUS] PM2 connection lost - reconnecting...');
      });
      busSocket.on('connect', () => {
        logger.info('[LOG_BUS] Reconnected to the PM2 bus.');
      });
    }

    logger.info('[LOG_BUS] Started');
  } catch (err) {
    logger.warn(`[LOG_BUS] Failed to start: ${err.message}`);
    started = false; // allow a retry on next call
    throw err;
  }
}

/**
 * Subscribe to live log events for a specific PM2 process.
 *
 * @param {string} appName - PM2 process name.
 * @param {(event: {appName: string, text: string}) => void} handler
 * @returns {() => void} Unsubscribe function.
 */
export function subscribeToLogs(appName, handler) {
  /** @param {{ appName: string, text: string }} event */
  const filter = (event) => {
    if (event.appName === appName) handler(event);
  };
  emitter.on('log', filter);
  return () => emitter.off('log', filter);
}

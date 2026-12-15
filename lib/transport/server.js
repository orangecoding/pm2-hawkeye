/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Application entry point.
 */

// Must stay the first import: aborts startup on unsupported runtimes (for
// example Bun, where the native SQLite addon segfaults) before any native
// module is loaded.
import '../runtimeGuard.js';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import config from '../config.js';
import router from './router.js';
import mcpRouter from './mcp.js';
import { attachWebSocketServer } from './ws.js';
import { startRuntime } from './startup.js';
import { statusGate } from './statusGate.js';
import { sanitizeForLog, securityMiddleware } from '../security/security.js';
import { purgeExpiredSessions } from '../security/session.js';
import { purgeExpiredEntries } from '../security/auth.js';
import { startUpdateChecker } from '../service/updateChecker.js';
import { startMetricsScheduler } from '../service/metricsScheduler.js';
import { startBranchWatcher } from '../service/branchWatcher.js';
import { cleanupBackupLeftovers, startBackupScheduler } from '../service/backupService.js';
import { backfillDeployHistory } from '../service/deployRunner.js';
import { startLogBus } from '../service/logBus.js';
import { startupBackfillAllMonitored } from '../service/logBackfill.js';
import { checkPm2Requirement } from '../service/pm2Requirement.js';
import { openDatabase } from '../service/databaseStartup.js';
import { isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import { isMaintenanceError } from '../storage/db.js';
import { resetAllDeployingFlags } from '../storage/deploymentStorage.js';
import logger from '../service/logger.js';

// Abort unless PM2 >= 7 is installed and running. Skipped in test mode: there
// is no PM2 daemon. The database opens after the server listens, see start().
if (process.env.NODE_ENV !== 'test') {
  const pm2Problem = await checkPm2Requirement();
  if (pm2Problem) {
    logger.error(`[PM2] ${pm2Problem}`);
    process.exit(1);
  }
}

const app = express();

// Housekeeping
setInterval(() => {
  purgeExpiredSessions();
  purgeExpiredEntries();
}, 60 * 1000).unref();

// Express configuration
if (config.TRUST_PROXY) {
  app.set('trust proxy', 1);
}

// Hide Express fingerprint
app.disable('x-powered-by');

// Middleware
app.use(securityMiddleware);
// Until the database is ready every request gets the status page, see statusGate.js.
app.use(statusGate);
app.use(cookieParser());
app.use(express.json({ limit: '16kb' }));
// Express 5 leaves req.body undefined when a request has no JSON body;
// handlers destructure it, so give them an empty object instead.
app.use((req, res, next) => {
  req.body ??= {};
  next();
});

// Routes
app.use(mcpRouter);
app.use(router);

// Static assets (public ones)
app.use(
  express.static(config.PUBLIC_DIR, {
    index: false,
    setHeaders: (res, path) => {
      if (path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store');
      }
    },
  }),
);

// Final error handler. Without it Express answers body-parser failures (bad
// JSON, oversized body) and any thrown error with an HTML stack trace that
// includes absolute server paths, even to unauthenticated callers. A database
// that went away answers 503 "Database not reachable", a write refused during
// a database migration 503 "Database migration in progress".
// eslint-disable-next-line no-unused-vars -- Express detects error handlers by arity.
app.use((err, req, res, next) => {
  if (isDatabaseUnavailable(err)) {
    logger.warn(`[HTTP] ${req.method} ${sanitizeForLog(req.path)} failed: database not reachable`);
    return res.status(503).json({ error: 'Database not reachable' });
  }
  if (isMaintenanceError(err)) return res.status(503).json({ error: err.message });
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) {
    logger.error(`[HTTP] ${req.method} ${req.path} failed: ${err.stack || err.message}`);
  }
  // body-parser marks its own messages ("request entity too large") as safe to show.
  const message = status >= 500 ? 'Internal server error' : err.expose ? err.message : 'Bad request';
  res.status(status).json({ error: message });
});

/**
 * How long one request may take. Node's default of five minutes cuts off the
 * upload of a large backup on an ordinary line; headersTimeout (60 s) still
 * limits how long the headers may take.
 */
export const REQUEST_TIMEOUT_MS = 4 * 60 * 60_000;

// Create HTTP server and attach WebSocket server
export const server = http.createServer(app);
server.requestTimeout = REQUEST_TIMEOUT_MS;
attachWebSocketServer(server);

/**
 * The startup writes, run on the open database before the status gate lets
 * the first request through: deployments left `deploying` by the last
 * process are reset, and deployments older than the deploy history get their
 * live version read from disk. Awaited, so no deploy (the branch watcher
 * starts later, requests wait for the gate) can change a directory while it
 * is being read. Never throws: a failure is a warning.
 *
 * @returns {Promise<void>}
 */
async function runStartupWrites() {
  try {
    const stuck = await resetAllDeployingFlags();
    if (stuck > 0) {
      logger.warn(`[DEPLOY] Reset ${stuck} deployment(s) that were stuck in progress after a restart.`);
    }
  } catch (error) {
    logger.warn(`[DEPLOY] Could not reset deployments stuck in progress: ${error.message}`);
  }
  try {
    const recorded = await backfillDeployHistory();
    if (recorded > 0) logger.info(`[DEPLOY] Recorded the live version of ${recorded} earlier deployment(s).`);
  } catch (error) {
    logger.warn(`[DEPLOY] Could not record earlier deployments: ${error.message}`);
  }
}

/**
 * Start Hawkeye: listen first, so the status page answers while the database
 * is not ready; then open the database (which finishes a pending migration
 * before anything else writes) and run the startup writes; then, only on a
 * database that opened, start the runtime (PM2 log bus, schedulers, log
 * backfill). When the database fails for good the status page stays and the
 * log says why.
 *
 * @returns {Promise<void>}
 */
async function start() {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.PORT, config.HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  logger.info(`PM2-Hawkeye listening on http://${config.HOST}:${config.PORT}`);

  const db = await openDatabase({ prepare: runStartupWrites });
  if (!db) return;

  await startRuntime({
    startLogBus,
    startServices: () => {
      startUpdateChecker();
      startMetricsScheduler();
      startBranchWatcher();
      // A stop in the middle of a backup or restore leaves temp files behind.
      cleanupBackupLeftovers()
        .catch((err) => logger.warn(`[BACKUP] Could not clean up the backup folder: ${err.message}`))
        .finally(() =>
          startBackupScheduler().catch((err) =>
            logger.warn(`[BACKUP] Could not start the backup scheduler: ${err.message}`),
          ),
        );
    },
    // The server listens already, the status gate held requests back until now.
    listen: (onListening) => onListening(),
    backfill: startupBackfillAllMonitored,
    onBackfillError: (error) => {
      logger.warn(`[BACKFILL] Startup backfill failed: ${error.message}`);
    },
    onLogBusError: (error) => {
      logger.warn(`[LOG_BUS] Could not connect to the PM2 log bus, retrying in 5 s: ${error.message}`);
    },
  });
}

// Start server (skipped when imported by the test suite)
if (process.env.NODE_ENV !== 'test') {
  start().catch((error) => {
    logger.error(`[STARTUP] ${error.message}`);
    process.exit(1);
  });
}

export default app; // For testing

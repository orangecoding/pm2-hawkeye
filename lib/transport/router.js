/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Express Router for PM2-Hawkeye.
 */

import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import config from '../config.js';
import {
  setSessionCookie,
  clearSessionCookie,
  getClientIdentity,
  getRateLimitIdentity,
  sanitizeForLog,
} from '../security/security.js';
import { createSession, getAuthenticatedSession, destroySession, consumeCsrfToken } from '../security/session.js';
import {
  verifyCredentials,
  checkLoginWindow,
  getPenalty,
  registerFailedAttempt,
  clearFailedAttempts,
  ensureMinimumResponseTime,
  checkUnauthWindow,
  delay,
} from '../security/auth.js';
import * as pm2 from '../service/pm2Service.js';
import * as logLevel from '../service/logLevelService.js';
import {
  startDeployment,
  editDeployment,
  startRedeploy,
  startRollback,
  startRestart,
  readDeploymentEnvFile,
  confirmDeployment,
  removeDeployment,
} from '../service/deploymentOperations.js';
import {
  resolvePm2Name,
  removeProcess,
  setMonitoring,
  changeAlertPrefs,
  getMetricsHistory,
  getStoredLogPage,
  MAX_LOG_PAGE_SIZE,
} from '../service/processOperations.js';
import { getAllDeployments } from '../storage/deploymentStorage.js';
import {
  backupFilePath,
  checkUploadLength,
  createBackup,
  deleteBackup,
  isBackupLocked,
  listBackups,
  saveUpload,
} from '../service/backupService.js';
import {
  getBackupPassword,
  getBackupSettings,
  saveBackupSettings,
  setBackupPassword,
} from '../service/backupSettings.js';
import { applyRestore, cancelRestore, getRestoreState, prepareRestore } from '../service/restoreService.js';
import { listReleases } from '../service/releases.js';
import { getUpdateInfo } from '../service/updateChecker.js';
import { readHawkeyeEnv, writeHawkeyeEnv } from '../service/hawkeyeEnv.js';
import { getByPm2Name } from '../storage/monitoringStorage.js';
import { getHostMetricsWindow } from '../storage/hostMetricsStorage.js';
import { getLastHostReading } from '../service/hostMetricsCollector.js';
import { signalProcess } from '../service/systemProcesses.js';
import {
  browseDirectory,
  createConnection,
  listConnections,
  listSqliteSuggestions,
  loadSchema,
  removeConnection,
  runQuery,
  testConnection,
  updateConnection,
} from '../service/sqlExplorer.js';
import { getAllSettings, setSettings, KNOWN_ALERTING_KEYS } from '../storage/alertingSettingsStorage.js';
import { getMcpSettings, setMcpEnabled, setToolOverrides, rotateMcpKey } from '../storage/mcpSettingsStorage.js';
import { listToolStates, applyToolChanges } from './mcpTools.js';
import { testWebhook } from '../service/reporters/webhook.js';
import { testNtfy } from '../service/reporters/ntfy.js';
import { testAlerta } from '../service/reporters/alerta.js';
import logger from '../service/logger.js';
import { buildProcessList } from './ws.js';

const router = express.Router();

// Auth Middleware ─────────────────────────────────────────────────────────

/**
 * Require an authenticated session. Tracks unauthenticated access attempts
 * per client identity and rate-limits abusive clients with a delay + 429.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
async function requireAuth(req, res, next) {
  const session = getAuthenticatedSession(req);
  if (!session) {
    const identity = getClientIdentity(req);
    const rateLimitIdentity = getRateLimitIdentity(req);
    const { limited, tripped, retryAfterMs } = checkUnauthWindow(rateLimitIdentity, Date.now());

    if (limited) {
      // Log only the moment a client crosses the rate limit, not every blocked
      // request - otherwise a single scanner floods the logs.
      if (tripped) {
        logger.warn(`[AUTH_BLOCKED] Rate-limited unauthenticated client (too many requests): ${identity}`);
      }
      await delay(config.UNAUTH_PENALTY_MS);
      const retryAfterSeconds = Math.max(Math.ceil(retryAfterMs / 1000), 1);
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).send('Too Many Requests');
    }

    if (req.xhr || req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    return res.redirect('/login');
  }
  req.session = session;
  next();
}

/**
 * Require a valid CSRF token on a state-changing request. Runs after
 * `requireAuth`, so `req.session` is set. The token is single use: a match
 * rotates it (see `consumeCsrfToken`).
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function requireCsrf(req, res, next) {
  if (!consumeCsrfToken(req, req.session)) {
    logger.warn(
      `[SECURITY] CSRF token mismatch for user: ${req.session.username} on ${req.method} ${sanitizeForLog(req.path)} from identity: ${getClientIdentity(req)}`,
    );
    return res.status(403).json({ error: 'CSRF token mismatch' });
  }
  next();
}

// Public Routes ───────────────────────────────────────────────────────────

router.get('/login', (req, res) => {
  if (getAuthenticatedSession(req)) {
    return res.redirect('/');
  }
  res.sendFile('login.html', { root: config.PUBLIC_DIR, headers: { 'Cache-Control': 'no-store' } });
});

router.post('/api/auth/login', async (req, res) => {
  const startedAt = Date.now();
  const identity = getClientIdentity(req);
  const rateLimitIdentity = getRateLimitIdentity(req);
  const now = Date.now();
  const windowCheck = checkLoginWindow(rateLimitIdentity, now);

  let statusCode;
  let payload;
  let retryAfterSeconds = null;
  let sessionToken = null;

  if (!windowCheck.allowed) {
    // Already rate-limited / locked out. Respond with 429 but stay silent: the
    // event that caused the block was logged once when it was applied, so we do
    // not log every subsequent blocked attempt.
    statusCode = 429;
    retryAfterSeconds = Math.max(Math.ceil(windowCheck.retryAfterMs / 1000), 1);
    payload = { error: 'Too many login attempts. Try again later.', retryAfterSeconds };
  } else {
    const penaltyMs = getPenalty(rateLimitIdentity, now);

    if (penaltyMs > 0) {
      // Locked out from a previous burst of failures - silent 429 (see above).
      statusCode = 429;
      retryAfterSeconds = Math.max(Math.ceil(penaltyMs / 1000), 1);
      payload = { error: 'Too many login attempts. Try again later.', retryAfterSeconds };
    } else {
      const { username, password } = req.body;
      if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
        statusCode = 400;
        payload = { error: 'Username and password are required.' };
      } else if (!verifyCredentials(username, password)) {
        const lockoutMs = registerFailedAttempt(rateLimitIdentity, Date.now());
        statusCode = 401;
        payload = { error: 'Invalid credentials.' };
        if (lockoutMs > 0) {
          // Third strike: log the lockout once, then go silent for its duration.
          payload.retryAfterSeconds = Math.max(Math.ceil(lockoutMs / 1000), 1);
          logger.warn(
            `[AUTH_LOCKED] Too many failed logins - locked out for ${payload.retryAfterSeconds}s: ${identity}`,
          );
        } else {
          logger.warn(
            `[AUTH_FAILURE] Invalid credentials for user: ${sanitizeForLog(username, 100)} from identity: ${identity}`,
          );
        }
      } else {
        clearFailedAttempts(rateLimitIdentity);
        destroySession(req);
        const newSession = createSession(config.AUTH_USERNAME);
        sessionToken = newSession.token;
        statusCode = 200;
        logger.info(
          `[AUTH_SUCCESS] Login successful for user: ${sanitizeForLog(username, 100)} from identity: ${identity}`,
        );
        payload = { ok: true };
      }
    }
  }

  await ensureMinimumResponseTime(startedAt, config.AUTH_MIN_RESPONSE_MS);

  res.setHeader('Cache-Control', 'no-store');
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
  }
  if (sessionToken) {
    setSessionCookie(res, req, sessionToken);
  }

  res.status(statusCode).json(payload);
});

// Input validation ────────────────────────────────────────────────────────

/**
 * Validate that a process ID param is a pm_id or a plausible PM2 name.
 * Names may contain spaces, dots, `@`, `:` and `+` (PM2 accepts them, and an
 * orphaned process is addressed by its name); the frontend URL-encodes them.
 */
function validateProcessId(req, res, next) {
  const id = req.params.id;
  if (!/^[\w .@:+-]{1,128}$/.test(id)) {
    return res.status(400).json({ error: 'Invalid process identifier.' });
  }
  next();
}

/**
 * Describe the signed-in user of a request for the audit log of a shared
 * operation (see `lib/service/processOperations.js`).
 *
 * @param {import('express').Request} req - Request after `requireAuth`.
 * @returns {{ name: string, identity: string }}
 */
function sessionActor(req) {
  return { name: `User: ${req.session.username}`, identity: getClientIdentity(req) };
}

/**
 * Send the failure of a shared operation as a JSON error with its status.
 *
 * @param {import('express').Response} res
 * @param {{ status: number, error: string }} result
 */
function sendOperationError(res, result) {
  res.status(result.status).json({ error: result.error });
}

// Authenticated Routes ────────────────────────────────────────────────────

router.get('/', requireAuth, (req, res) => {
  res.sendFile('index.html', { root: config.PUBLIC_DIR, headers: { 'Cache-Control': 'no-store' } });
});

router.get('/api/auth/session', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    authenticated: true,
    username: req.session.username,
    csrfToken: req.session.csrfToken,
    expiresAt: req.session.expiresAt,
    version: config.APP_VERSION,
    config: {
      host: config.HOST,
      port: config.PORT,
      authUsername: config.AUTH_USERNAME,
      sessionTtlMs: config.SESSION_TTL_MS,
      cookieSecure: config.COOKIE_SECURE_MODE,
      trustProxy: config.TRUST_PROXY,
      maxLogBytesPerFile: config.MAX_LOG_BYTES_PER_FILE,
      metricsRetentionMs: config.METRICS_RETENTION_MS,
      logsRetentionMs: config.LOGS_RETENTION_MS,
      sqliteDbPath: config.SQLITE_DB_PATH,
      // Absolute path; the deploy form previews the clone target under it.
      deployBaseDir: config.DEPLOY_BASE_DIR,
    },
  });
});

router.get('/api/update', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ update: getUpdateInfo() });
});

router.post('/api/auth/logout', requireAuth, requireCsrf, (req, res) => {
  logger.info(
    `[AUTH_SUCCESS] Logout successful for user: ${req.session.username} from identity: ${getClientIdentity(req)}`,
  );
  destroySession(req);
  clearSessionCookie(res);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true });
});

/**
 * GET /api/processes
 * The same annotated list the WebSocket pushes every 3 seconds (monitoring
 * state, alert preference, orphans), so the first render matches the stream.
 */
router.get('/api/processes', requireAuth, async (req, res) => {
  try {
    res.json(await buildProcessList());
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

router.get('/api/processes/:id', requireAuth, validateProcessId, async (req, res) => {
  try {
    const proc = await pm2.findProcess(req.params.id);
    const details = proc ? await pm2.loadProcessDetails(proc.pm_id) : null;
    if (!details) {
      return res.status(404).json({ error: 'Process not found' });
    }
    res.json(details);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/api/processes/:id/actions', requireAuth, validateProcessId, async (req, res) => {
  try {
    const proc = await pm2.findProcess(req.params.id);
    const actions = proc ? await pm2.getProcessActions(proc.pm_id) : [];
    res.json({ processId: req.params.id, actions });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/api/processes/:id/actions/trigger', requireAuth, validateProcessId, requireCsrf, async (req, res) => {
  try {
    const { actionName, params } = req.body;
    if (!actionName || typeof actionName !== 'string') {
      return res.status(400).json({ error: 'actionName is required' });
    }
    const proc = await pm2.findProcess(req.params.id);
    if (!proc) {
      return res.status(404).json({ error: 'Process not found' });
    }
    logger.info(
      `[ACTION] User: ${req.session.username} is triggering action: ${sanitizeForLog(actionName)} on process: ${proc.name} from identity: ${getClientIdentity(req)}`,
    );
    const output = await pm2.triggerProcessAction(proc.pm_id, actionName, params);
    res.json({ ok: true, processId: req.params.id, actionName, output });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/api/processes/:id/log-level', requireAuth, validateProcessId, async (req, res) => {
  try {
    const target = await pm2.findOnlineProcess(req.params.id);
    if (!target.ok) {
      return res.status(target.status).json({ error: target.error });
    }
    const answer = await logLevel.queryLevel(target.pmId);
    res.json({
      supported: answer.ok === true,
      level: answer.ok ? answer.level : null,
      ackAt: answer.ok ? answer.ackAt : null,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/api/processes/:id/log-level', requireAuth, validateProcessId, requireCsrf, async (req, res) => {
  try {
    const level = logLevel.normalizeLevel(req.body?.level);
    if (!level) {
      return res.status(400).json({ error: `level must be one of: ${logLevel.LOG_LEVELS.join(', ')}` });
    }

    const target = await pm2.findOnlineProcess(req.params.id);
    if (!target.ok) {
      return res.status(target.status).json({ error: target.error });
    }

    logger.info(
      `[LOG_LEVEL] User: ${req.session.username} is setting log level ${level} on process: ${target.name} from identity: ${getClientIdentity(req)}`,
    );

    const answer = await logLevel.setLevel(target.pmId, level);
    res.json({
      supported: answer.ok === true,
      level: answer.ok ? answer.level : null,
      requested: level,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Build a route handler that runs a PM2 lifecycle command on the process
 * `:id` refers to and answers with its fresh details, or 404 when no such
 * process is running.
 *
 * @param {string} verb - Present participle for the audit log, e.g. 'restarting'.
 * @param {(pmId: number) => Promise<void>} command - pm2Service function to run.
 * @returns {import('express').RequestHandler}
 */
function processCommand(verb, command) {
  return async (req, res) => {
    try {
      const proc = await pm2.findProcess(req.params.id);
      if (!proc) {
        return res.status(404).json({ error: 'Process not found' });
      }
      logger.info(
        `[ACTION] User: ${req.session.username} is ${verb} process: ${proc.name} (pm_id ${proc.pm_id}) from identity: ${getClientIdentity(req)}`,
      );
      await command(proc.pm_id);
      const details = await pm2.loadProcessDetails(proc.pm_id);
      res.json({ ok: true, processId: req.params.id, details });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };
}

router.post(
  '/api/processes/:id/restart',
  requireAuth,
  validateProcessId,
  requireCsrf,
  processCommand('restarting', pm2.restartProcess),
);
router.post(
  '/api/processes/:id/stop',
  requireAuth,
  validateProcessId,
  requireCsrf,
  processCommand('stopping', pm2.stopProcess),
);
router.post(
  '/api/processes/:id/start',
  requireAuth,
  validateProcessId,
  requireCsrf,
  processCommand('starting', pm2.startStoppedProcess),
);

/**
 * Delete a process from PM2 and optionally purge its deployment data.
 *
 * Query params:
 *   deleteDeploy=true  Also delete the deployment DB record and its directory
 *                      on disk (the cloned repo under DEPLOY_BASE_DIR). Every
 *                      instance with the same name is deleted then, since the
 *                      other cluster workers would run from a removed directory.
 *
 * The monitoring record (keyed by name) is removed only once no instance with
 * that name is left, so deleting one cluster worker keeps the app monitored.
 *
 * @route DELETE /api/processes/:id
 */
router.delete('/api/processes/:id', requireAuth, validateProcessId, requireCsrf, async (req, res) => {
  try {
    const result = await removeProcess(req.params.id, {
      deleteDeploy: req.query.deleteDeploy === 'true',
      actor: sessionActor(req),
    });
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.json({ ok: true, processId: req.params.id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Monitoring routes ────────────────────────────────────────────────────────

router.get('/api/processes/:id/monitoring', requireAuth, validateProcessId, async (req, res) => {
  try {
    const pm2Name = await resolvePm2Name(req.params.id);
    const row = getByPm2Name(pm2Name);
    res.json({
      pm2Name,
      isMonitored: !!row,
      isOrphan: row ? !!row.is_orphan : false,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Toggle monitoring for a process.
 * Accepts pm2Name in the request body to support process names containing
 * characters that are not safe in URL path segments (spaces, dots, etc.).
 *
 * @route POST /api/monitoring
 * @body {{ pm2Name: string, monitored: boolean }}
 */
router.post('/api/monitoring', requireAuth, requireCsrf, async (req, res) => {
  try {
    const { pm2Name, monitored } = req.body;
    if (!pm2Name || typeof pm2Name !== 'string') {
      return res.status(400).json({ error: '"pm2Name" must be a non-empty string.' });
    }
    if (typeof monitored !== 'boolean') {
      return res.status(400).json({ error: '"monitored" must be a boolean.' });
    }
    setMonitoring(pm2Name, monitored);
    logger.info(`[MONITORING] User: ${req.session.username} set monitoring=${monitored} for process: ${pm2Name}`);
    res.json({ ok: true, pm2Name, isMonitored: monitored });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/processes/:id/metrics
 * Return the stored history of a monitored process: CPU/memory `samples` and,
 * under `custom`, one series per application metric reported through tx2 or
 * @pm2/io. Both are empty when the process is not monitored.
 */
router.get('/api/processes/:id/metrics', requireAuth, validateProcessId, async (req, res) => {
  try {
    res.json(await getMetricsHistory(req.params.id));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/host-metrics
 * Return the full retention window of host-level CPU, RAM, and disk samples,
 * averaged into fixed-width buckets and ordered oldest-first, plus the latest
 * full reading (`current`) which carries absolute used/total bytes for RAM and
 * disk (not stored in the percentage-only history table).
 */
router.get('/api/host-metrics', requireAuth, (req, res) => {
  try {
    const samples = getHostMetricsWindow();
    const current = getLastHostReading();
    res.json({ samples, current });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/system/processes/:pid/signal
 * Send SIGTERM or SIGKILL to a process of the machine (the list itself comes
 * over the WebSocket). Body: { signal: 'SIGTERM'|'SIGKILL', startedAt: number },
 * where `startedAt` is the start the list showed: when the pid now belongs to
 * another process the answer is 409 and nothing is sent.
 */
router.post('/api/system/processes/:pid/signal', requireAuth, requireCsrf, async (req, res) => {
  if (!/^\d{1,10}$/.test(req.params.pid)) {
    return res.status(400).json({ error: 'Invalid PID.' });
  }
  try {
    const result = await signalProcess(
      { pid: Number(req.params.pid), signal: req.body?.signal, startedAt: req.body?.startedAt ?? null },
      sessionActor(req),
    );
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Validate and normalize stored-log pagination parameters.
 *
 * @param {Record<string, unknown>} query
 * @returns {{ ok: true, limit: number, before?: number, beforeId?: number } | { ok: false, error: string }}
 */
export function parseStoredLogQuery(query) {
  const parsePositiveInteger = (value) => {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  };

  const limit = query.limit === undefined ? 200 : parsePositiveInteger(query.limit);
  if (limit === null || limit > MAX_LOG_PAGE_SIZE) {
    return { ok: false, error: `limit must be a whole number between 1 and ${MAX_LOG_PAGE_SIZE}` };
  }

  const before = query.before === undefined ? undefined : parsePositiveInteger(query.before);
  if (query.before !== undefined && before === null) {
    return { ok: false, error: 'before must be a positive integer timestamp' };
  }

  const beforeId = query.beforeId === undefined ? undefined : parsePositiveInteger(query.beforeId);
  if (query.beforeId !== undefined && beforeId === null) {
    return { ok: false, error: 'beforeId must be a positive integer' };
  }
  if (beforeId !== undefined && before === undefined) {
    return { ok: false, error: 'beforeId requires before' };
  }

  return { ok: true, limit, before, beforeId };
}

router.get('/api/processes/:id/logs/stored', requireAuth, validateProcessId, async (req, res) => {
  try {
    const page = parseStoredLogQuery(req.query);
    if (!page.ok) {
      return res.status(400).json({ error: page.error });
    }
    const { pm2Name, entries, nextCursor } = await getStoredLogPage(req.params.id, page);
    res.json({ pm2Name, entries, nextCursor });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Alerting routes ─────────────────────────────────────────────────────────

/**
 * Keys that existed once. A browser tab or a UI bundle from before a rename still sends them, so a
 * save drops them instead of failing. reporter.alerta.targets became reporter.alerta.endpoints
 * with alerta 2; the old value held phone names, which are no endpoint names, so it is not carried
 * over.
 */
const RETIRED_ALERTING_KEYS = new Set(['reporter.alerta.targets']);

/**
 * GET /api/alerting/settings
 * Returns the stored alerting settings as a flat key-value record. Only known keys: the UI posts
 * the whole record back, and a stale row would make that save fail.
 */
router.get('/api/alerting/settings', requireAuth, (req, res) => {
  try {
    const settings = Object.fromEntries(
      Object.entries(getAllSettings()).filter(([key]) => KNOWN_ALERTING_KEYS.has(key)),
    );
    res.json({ settings });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/alerting/settings
 * Validates and bulk-saves alerting settings.
 * Drops retired keys, rejects unknown keys with 400.
 *
 * @body {{ settings: Record<string, string> }}
 */
router.post('/api/alerting/settings', requireAuth, requireCsrf, (req, res) => {
  const { settings } = req.body;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ error: '"settings" must be a plain object.' });
  }
  const current = Object.fromEntries(Object.entries(settings).filter(([k]) => !RETIRED_ALERTING_KEYS.has(k)));
  const unknownKeys = Object.keys(current).filter((k) => !KNOWN_ALERTING_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return res.status(400).json({ error: `Unknown settings keys: ${unknownKeys.join(', ')}` });
  }
  try {
    setSettings(current);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/alerting/test/webhook
 * Sends a test payload to a webhook URL (uses current form values, not saved config).
 *
 * @body {{ url: string, headers: {key: string, value: string}[], body: {key: string, value: string}[] }}
 */
router.post('/api/alerting/test/webhook', requireAuth, requireCsrf, async (req, res) => {
  const { url, headers, body } = req.body;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ ok: false, error: 'url is required' });
  }
  const result = await testWebhook({ url, headers: headers ?? [], body: body ?? [] });
  res.json(result);
});

/**
 * POST /api/alerting/test/ntfy
 * Sends a test notification to a ntfy server (uses current form values, not saved config).
 *
 * @body {{ serverUrl: string, topic: string, priority: string, token?: string }}
 */
router.post('/api/alerting/test/ntfy', requireAuth, requireCsrf, async (req, res) => {
  const { serverUrl, topic, priority, token } = req.body;
  if (!topic || typeof topic !== 'string') {
    return res.status(400).json({ ok: false, error: 'topic is required' });
  }
  const result = await testNtfy({
    serverUrl: serverUrl || 'https://ntfy.sh',
    topic,
    priority: priority || 'default',
    token: token || '',
  });
  res.json(result);
});

/**
 * POST /api/alerting/test/alerta
 * Sends a test push through alerta (uses current form values, not saved config).
 *
 * @body {{ url: string, apiKey: string, endpoints: string, priority?: string }}
 */
router.post('/api/alerting/test/alerta', requireAuth, requireCsrf, async (req, res) => {
  const { url, apiKey, endpoints, priority } = req.body;
  for (const [name, value] of Object.entries({ url, apiKey, endpoints })) {
    if (!value || typeof value !== 'string') {
      return res.status(400).json({ ok: false, error: `${name} is required` });
    }
  }
  const result = await testAlerta({ url, apiKey, endpoints, priority: priority || 'active' });
  res.json(result);
});

/**
 * POST /api/notification-prefs
 * Change the alert preferences of a process: the alerts switch, one pattern
 * of log messages that never raise an alert to add or to remove, or several
 * of these at once (see `changeAlertPrefs`). A field left out keeps its value.
 *
 * After a pattern change the answer carries the stored list.
 *
 * @body {{ pm2Name: string, alertsEnabled?: boolean, addAlertIgnorePattern?: string, removeAlertIgnorePattern?: string }}
 */
router.post('/api/notification-prefs', requireAuth, requireCsrf, (req, res) => {
  const { pm2Name, alertsEnabled, addAlertIgnorePattern, removeAlertIgnorePattern } = req.body;
  if (!pm2Name || typeof pm2Name !== 'string') {
    return res.status(400).json({ error: '"pm2Name" must be a non-empty string.' });
  }
  try {
    const result = changeAlertPrefs(pm2Name, { alertsEnabled, addAlertIgnorePattern, removeAlertIgnorePattern });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// General settings routes ──────────────────────────────────────────────────

/**
 * Keys whose values must never be exposed to the client.
 * AUTH_PASSWORD_SALT and AUTH_PASSWORD_HASH are security-sensitive and are
 * changed only via the `authPassword` field on the POST endpoint.
 */
const HIDDEN_ENV_KEYS = new Set(['AUTH_PASSWORD_SALT', 'AUTH_PASSWORD_HASH']);

/**
 * GET /api/settings/general
 * Reads the .env file from disk and returns all non-sensitive KEY=VALUE pairs.
 * Returns an empty object when the file does not exist.
 */
router.get('/api/settings/general', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const settings = Object.fromEntries(Object.entries(readHawkeyeEnv()).filter(([key]) => !HIDDEN_ENV_KEYS.has(key)));
    res.json({ settings });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/settings/general
 * Writes updated general settings back to the .env file on disk.
 *
 * Accepts raw env key names (HOST, PORT, ...) directly.
 * Preserves comments and unrelated lines.
 *
 * Special case: if `authPassword` key is present and non-empty, derives a new
 * salt+hash via scryptSync and writes AUTH_PASSWORD_SALT + AUTH_PASSWORD_HASH
 * instead of storing the plaintext password.
 *
 * @body {{ settings: Record<string, string> }}
 */
router.post('/api/settings/general', requireAuth, requireCsrf, (req, res) => {
  const { settings } = req.body;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ error: '"settings" must be a plain object.' });
  }

  // Values are written verbatim as KEY=VALUE lines. A line break in a value
  // would inject arbitrary additional env entries (e.g. overwriting
  // AUTH_PASSWORD_HASH), so reject any value containing CR or LF.
  const lineBreakKeys = Object.entries(settings)
    .filter(([key]) => key !== 'authPassword')
    .filter(([, value]) => value != null && /[\r\n]/.test(String(value)))
    .map(([key]) => key);
  if (lineBreakKeys.length > 0) {
    return res.status(400).json({ error: `Values must not contain line breaks: ${lineBreakKeys.join(', ')}` });
  }

  try {
    /** @type {Map<string, string>} envKey -> new value */
    const updates = new Map();

    // Handle password change: derive new salt+hash, never store plaintext.
    // The password is hashed exactly as typed: the login form does not trim
    // either, so trimming here would lock out a password with outer spaces.
    // A blank or whitespace-only value means "keep the current password".
    if (typeof settings.authPassword === 'string' && settings.authPassword.trim()) {
      const newSalt = crypto.randomBytes(16);
      const newHash = crypto.scryptSync(settings.authPassword, newSalt, 64);
      updates.set('AUTH_PASSWORD_SALT', newSalt.toString('hex'));
      updates.set('AUTH_PASSWORD_HASH', newHash.toString('hex'));
    }

    // All other keys are written directly as-is (raw env key names).
    for (const [key, value] of Object.entries(settings)) {
      if (key === 'authPassword') continue;
      if (value === undefined || value === null) continue;
      // Only accept valid env key format and skip hidden keys.
      if (/^[A-Z_][A-Z0-9_]*$/.test(key) && !HIDDEN_ENV_KEYS.has(key)) {
        updates.set(key, String(value));
      }
    }

    writeHawkeyeEnv(Object.fromEntries(updates));
    logger.info(`[SETTINGS] General settings updated by user: ${req.session.username}`);
    res.json({ ok: true, restartRequired: true });
  } catch (error) {
    logger.warn(`[SETTINGS] Failed to write .env: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

// MCP server routes ──────────────────────────────────────────────────────

/**
 * What the MCP settings page shows: the server switch, the access key and
 * every tool with its current state.
 *
 * @returns {{ enabled: boolean, key: string | null, tools: object[] }}
 */
function mcpSettingsPayload() {
  const settings = getMcpSettings();
  return { enabled: settings.enabled, key: settings.key, tools: listToolStates(settings.toolOverrides) };
}

/**
 * GET /api/mcp/settings
 * The MCP server settings, including the access key in plain text.
 */
router.get('/api/mcp/settings', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(mcpSettingsPayload());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/mcp/settings
 * Turn the MCP server on or off and change single tools. Both fields are
 * optional; turning the server on the first time creates the access key.
 * Answers with the full settings, like the GET.
 *
 * @body {{ enabled?: boolean, tools?: Record<string, boolean> }}
 */
router.post('/api/mcp/settings', requireAuth, requireCsrf, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { enabled, tools } = req.body;
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return res.status(400).json({ error: '"enabled" must be a boolean.' });
  }
  if (tools !== undefined && (tools === null || typeof tools !== 'object' || Array.isArray(tools))) {
    return res.status(400).json({ error: '"tools" must be a plain object.' });
  }
  try {
    if (tools !== undefined) {
      const result = applyToolChanges(getMcpSettings().toolOverrides, tools);
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      setToolOverrides(result.overrides);
    }
    if (enabled !== undefined) {
      setMcpEnabled(enabled);
    }
    const changes = [
      enabled !== undefined ? `server ${enabled ? 'on' : 'off'}` : null,
      tools !== undefined
        ? Object.entries(tools)
            .map(([name, on]) => `${name} ${on ? 'on' : 'off'}`)
            .join(', ')
        : null,
    ].filter(Boolean);
    logger.info(`[MCP] User: ${req.session.username} changed MCP settings: ${changes.join('; ') || 'nothing'}`);
    res.json(mcpSettingsPayload());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/mcp/key/rotate
 * Replace the access key. Clients with the old key are refused from the next
 * request on. Answers with the full settings, including the new key.
 */
router.post('/api/mcp/key/rotate', requireAuth, requireCsrf, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    rotateMcpKey();
    logger.info(
      `[MCP] User: ${req.session.username} rotated the MCP access key from identity: ${getClientIdentity(req)}`,
    );
    res.json(mcpSettingsPayload());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Deployment routes ───────────────────────────────────────────────────────

/** Validate that a deployment ID is a UUID-shaped string. */
function validateDeploymentId(req, res, next) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(req.params.deploymentId)) {
    return res.status(400).json({ error: 'Invalid deployment ID.' });
  }
  next();
}

/**
 * GET /api/deployments
 * Return all deployment records, each with `releases`: the release folders on
 * disk, newest first, the live one marked `active`.
 */
router.get('/api/deployments', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const deployments = await Promise.all(
      getAllDeployments().map(async (deployment) => ({
        ...deployment,
        releases: await listReleases(deployment.deploy_path),
      })),
    );
    res.json({ deployments });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/deployments
 * Create a new deployment record and kick off the async deploy sequence.
 * Returns 202 immediately; progress is streamed via WebSocket.
 */
router.post('/api/deployments', requireAuth, requireCsrf, (req, res) => {
  try {
    const result = startDeployment(req.body);
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.status(202).json({ ok: true, deploymentId: result.deploymentId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PUT /api/deployments/:deploymentId
 * Update an existing deployment record.
 * Does not trigger a redeploy; changes take effect on the next redeploy, which
 * also follows a changed repository URL or branch.
 */
router.put('/api/deployments/:deploymentId', requireAuth, validateDeploymentId, requireCsrf, (req, res) => {
  try {
    const result = editDeployment(req.params.deploymentId, req.body);
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.json({ ok: true, deployment: result.deployment });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/deployments/:deploymentId/redeploy
 * Pull latest changes and restart an existing deployment.
 * Returns 202 immediately; progress is streamed via WebSocket.
 */
router.post('/api/deployments/:deploymentId/redeploy', requireAuth, validateDeploymentId, requireCsrf, (req, res) => {
  const result = startRedeploy(req.params.deploymentId);
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.status(202).json({ ok: true, deploymentId: result.deploymentId });
});

/**
 * GET /api/deployments/env-file?path=...&deploymentId=...|appName=...
 * The env file at `path` for the deploy form: `{ path, editable, exists,
 * content }`, or `{ path, editable: false, reason }` for a path the form
 * cannot edit. Secrets, so never cached.
 */
router.get('/api/deployments/env-file', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const result = readDeploymentEnvFile({
    path: req.query.path,
    deploymentId: req.query.deploymentId,
    appName: req.query.appName,
  });
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.json(result.file);
});

/**
 * POST /api/deployments/:deploymentId/restart
 * Restart a deployed app with its saved configuration (env file, variables,
 * PM2 options), without clone and build, followed by the health check.
 * Returns 202 immediately; progress is streamed via WebSocket.
 */
router.post('/api/deployments/:deploymentId/restart', requireAuth, validateDeploymentId, requireCsrf, (req, res) => {
  const result = startRestart(req.params.deploymentId);
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.status(202).json({ ok: true, deploymentId: result.deploymentId });
});

/**
 * POST /api/deployments/:deploymentId/rollback
 * Put an earlier release live again. Body: { release?: string }, the release
 * folder name; the one before the live release when left out.
 * Returns 202 immediately; progress is streamed via WebSocket.
 */
router.post('/api/deployments/:deploymentId/rollback', requireAuth, validateDeploymentId, requireCsrf, (req, res) => {
  const result = startRollback(req.params.deploymentId, { release: req.body?.release });
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.status(202).json({ ok: true, deploymentId: result.deploymentId });
});

/**
 * POST /api/deployments/:deploymentId/confirm
 * Resolve a pending deployment confirmation.
 * Body: { confirmed: boolean }: true to leave the files in question behind
 * (tracked local changes, or files the new release would not have) and
 * continue, false to cancel.
 * Answers 409 when nothing is waiting (the 60 s window already closed).
 */
router.post('/api/deployments/:deploymentId/confirm', requireAuth, validateDeploymentId, requireCsrf, (req, res) => {
  const { confirmed } = req.body;
  if (typeof confirmed !== 'boolean') {
    return res.status(400).json({ error: 'confirmed (boolean) is required' });
  }
  const result = confirmDeployment(req.params.deploymentId, confirmed);
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.json({ ok: true });
});

/**
 * DELETE /api/deployments/:deploymentId
 * Remove the deployment record from the database.
 * Does not stop the running PM2 process.
 */
router.delete('/api/deployments/:deploymentId', requireAuth, validateDeploymentId, requireCsrf, (req, res) => {
  try {
    const result = removeDeployment(req.params.deploymentId);
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Backups ─────────────────────────────────────────────────────────────────

/**
 * GET /api/backups
 * The Backup page: its settings (whether a password is set, never the
 * password), the backups in the backup folder newest first, whether a
 * backup or restore holds the lock, and the state of the running or last
 * restore.
 */
router.get('/api/backups', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json({
      settings: getBackupSettings(),
      backups: await listBackups(),
      locked: isBackupLocked(),
      restore: getRestoreState(),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/backups
 * Make a backup now. Body: { deployments: string[], settings: boolean }.
 * Answers when the backup is written, with `{ backup }`.
 */
router.post('/api/backups', requireAuth, requireCsrf, async (req, res) => {
  try {
    const result = await createBackup({
      deployments: Array.isArray(req.body?.deployments) ? req.body.deployments : [],
      settings: req.body?.settings === true,
      trigger: 'manual',
    });
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.json({ backup: result.backup });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/backups/settings
 * Save the backup folder, how many backups to keep and the schedule. Fields
 * left out stay as they are. Answers with the saved `{ settings }`.
 */
router.post('/api/backups/settings', requireAuth, requireCsrf, (req, res) => {
  const result = saveBackupSettings(req.body ?? {});
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.json({ settings: result.settings });
});

/**
 * GET /api/backups/password
 * The backup password, for the reveal button of the Backup page only.
 */
router.get('/api/backups/password', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ password: getBackupPassword() });
});

/**
 * POST /api/backups/password
 * Set or change the backup password. Body: { password: string }.
 */
router.post('/api/backups/password', requireAuth, requireCsrf, (req, res) => {
  const result = setBackupPassword(req.body?.password);
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.json({ ok: true });
});

/**
 * POST /api/backups/upload
 * A backup file from the browser, sent as the raw request body
 * (application/octet-stream), stored in the staging folder for a restore.
 * Answers `{ upload }`, the name to pass to POST /api/restores. A declared
 * length above the limit is refused before a byte is read.
 */
router.post('/api/backups/upload', requireAuth, requireCsrf, async (req, res) => {
  if (!req.is('application/octet-stream')) {
    return res.status(415).json({ error: 'Send the backup as application/octet-stream.' });
  }
  const tooLarge = checkUploadLength(req.headers['content-length']);
  if (tooLarge) {
    // Close the connection instead of waiting for a body nobody will read.
    res.setHeader('Connection', 'close');
    return sendOperationError(res, tooLarge);
  }
  try {
    const result = await saveUpload(req);
    if (!result.ok) {
      res.setHeader('Connection', 'close');
      return sendOperationError(res, result);
    }
    res.json({ upload: result.upload });
  } catch (error) {
    // The browser broke the upload off; saveUpload removed the partial file.
    if (!res.headersSent && !req.destroyed) res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/backups/:file
 * Download a backup of the backup folder.
 */
router.get('/api/backups/:file', requireAuth, (req, res) => {
  const target = backupFilePath(req.params.file);
  if (!target || !fs.existsSync(target)) {
    return res.status(404).json({ error: 'Backup not found.' });
  }
  // dotfiles: the backup folder may sit below a dot folder such as
  // DEPLOY_BASE_DIR/.backups.
  res.download(target, req.params.file, {
    dotfiles: 'allow',
    headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
  });
});

/**
 * DELETE /api/backups/:file
 * Delete a backup of the backup folder.
 */
router.delete('/api/backups/:file', requireAuth, requireCsrf, async (req, res) => {
  try {
    const result = await deleteBackup(req.params.file);
    if (!result.ok) {
      return sendOperationError(res, result);
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/restores
 * Unpack a backup and plan its restore. Body: { file } (a backup of the
 * backup folder) or { upload } (from POST /api/backups/upload), and
 * `password` when the stored one does not fit. Answers
 * `{ restoreId, plan }`, or 422 `{ needsPassword: true, error }`.
 */
router.post('/api/restores', requireAuth, requireCsrf, async (req, res) => {
  const { file, upload, password } = req.body ?? {};
  try {
    const result = await prepareRestore({
      file: typeof file === 'string' ? file : undefined,
      upload: typeof upload === 'string' ? upload : undefined,
      password: typeof password === 'string' && password !== '' ? password : undefined,
    });
    if (!result.ok) {
      return res
        .status(result.status)
        .json({ error: result.error, ...(result.needsPassword && { needsPassword: true }) });
    }
    res.json({ restoreId: result.restoreId, plan: result.plan });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/restores/:restoreId/apply
 * Start a prepared restore. Body: { deployments: string[], settings: boolean }.
 * Returns at once; progress goes out as `restore_progress` over the
 * WebSocket.
 */
router.post('/api/restores/:restoreId/apply', requireAuth, requireCsrf, (req, res) => {
  const result = applyRestore(req.params.restoreId, {
    deployments: req.body?.deployments ?? [],
    settings: req.body?.settings === true,
  });
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.json({ ok: true });
});

/**
 * DELETE /api/restores/:restoreId
 * Throw a prepared restore away.
 */
router.delete('/api/restores/:restoreId', requireAuth, requireCsrf, (req, res) => {
  const result = cancelRestore(req.params.restoreId);
  if (!result.ok) {
    return sendOperationError(res, result);
  }
  res.json({ ok: true });
});

// SQL Explorer routes ─────────────────────────────────────────────────────
//
// A database answer (rows, an SQL error, a write that needs a yes, a missing
// password) comes back as `{ result: { status, ... } }` with 200; HTTP errors
// are kept for bad requests and unknown connections. See sqlExplorer.js.

/** Validate that a SQL connection ID is a UUID-shaped string. */
function validateConnectionId(req, res, next) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(req.params.connectionId)) {
    return res.status(400).json({ error: 'Invalid connection ID.' });
  }
  next();
}

/**
 * GET /api/sql/connections
 * Every connection, without passwords (`hasPassword` says whether one is kept).
 */
router.get('/api/sql/connections', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ connections: listConnections() });
});

/**
 * POST /api/sql/connections
 * Create a connection. Body: { name, type: 'postgres'|'sqlite', readOnly,
 * host, port, user, database, ssl, password, rememberPassword } for
 * PostgreSQL, { name, type, readOnly, path } for SQLite.
 */
router.post('/api/sql/connections', requireAuth, requireCsrf, async (req, res) => {
  try {
    const result = await createConnection(req.body ?? {});
    if (!result.ok) return sendOperationError(res, result);
    res.json({ connection: result.connection });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PUT /api/sql/connections/:connectionId
 * Change a connection; same body as POST. A `password` left out keeps the
 * stored one, `null` removes it.
 */
router.put('/api/sql/connections/:connectionId', requireAuth, validateConnectionId, requireCsrf, async (req, res) => {
  try {
    const result = await updateConnection(req.params.connectionId, req.body ?? {});
    if (!result.ok) return sendOperationError(res, result);
    res.json({ connection: result.connection });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/** DELETE /api/sql/connections/:connectionId */
router.delete('/api/sql/connections/:connectionId', requireAuth, validateConnectionId, requireCsrf, (req, res) => {
  const result = removeConnection(req.params.connectionId);
  if (!result.ok) return sendOperationError(res, result);
  res.json({ ok: true });
});

/**
 * POST /api/sql/test
 * Try the fields of a connection before saving them. Same body as
 * POST /api/sql/connections; with `id`, a password left out is the stored one.
 * Answers `{ result: { status: 'ok', version, detail } | { status: 'error', error } }`.
 */
router.post('/api/sql/test', requireAuth, requireCsrf, async (req, res) => {
  try {
    const result = await testConnection(req.body ?? {});
    if (!result.ok) return sendOperationError(res, result);
    res.json({ result: result.result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/sql/connections/:connectionId/schema?database=
 * Schemas with tables, views and functions, and for PostgreSQL the names of
 * the server's databases. `database` loads another database of the same
 * server. A connection that keeps no password takes it from the
 * `X-Db-Password` header.
 */
router.get('/api/sql/connections/:connectionId/schema', requireAuth, validateConnectionId, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await loadSchema(req.params.connectionId, req.get('X-Db-Password'), req.query.database);
    if (!result.ok) return sendOperationError(res, result);
    res.json({ result: result.result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/sql/connections/:connectionId/query
 * Run one statement. Body: { sql, limit?, confirmWrite?, password?, database? };
 * `database` runs it on another database of a PostgreSQL server.
 * Answers `{ result }` with status `ok` (columns, rows, truncated, affected,
 * command, durationMs), `error`, `confirm` (send it again with
 * `confirmWrite: true` to change data) or `password`.
 */
router.post(
  '/api/sql/connections/:connectionId/query',
  requireAuth,
  validateConnectionId,
  requireCsrf,
  async (req, res) => {
    try {
      const result = await runQuery(req.params.connectionId, req.body ?? {}, sessionActor(req));
      if (!result.ok) return sendOperationError(res, result);
      res.json({ result: result.result });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  },
);

/**
 * GET /api/sql/sqlite-files
 * SQLite files in the shared paths of the deployments, and Hawkeye's own.
 */
router.get('/api/sql/sqlite-files', requireAuth, async (req, res) => {
  try {
    res.json({ files: await listSqliteSuggestions() });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/sql/browse?dir=/abs/path
 * Folders and SQLite files of a folder on this machine, for picking a file.
 */
router.get('/api/sql/browse', requireAuth, async (req, res) => {
  try {
    const result = await browseDirectory(req.query.dir);
    if (!result.ok) return sendOperationError(res, result);
    res.json({ dir: result.dir, parent: result.parent, entries: result.entries, truncated: result.truncated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;

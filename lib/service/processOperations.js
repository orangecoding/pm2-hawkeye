/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Process operations shared by the HTTP API and the MCP server.
 *
 * Each function resolves its target itself and answers with a plain result
 * object instead of throwing for expected failures, so both transports map
 * the same outcome onto their own error format (HTTP status, MCP error text).
 */

import { deleteDeployFiles } from './releases.js';
import * as pm2 from './pm2Service.js';
import { backfillLogs } from './logBackfill.js';
import logger from './logger.js';
import { sanitizeForLog } from '../security/security.js';
import { getDeploymentByName, deleteDeployment } from '../storage/deploymentStorage.js';
import { applyIgnorePatternChange, normalizeIgnorePattern } from './alertingService.js';
import {
  isMonitored,
  addMonitored,
  removeMonitored,
  getByPm2Name,
  getAlertPrefs,
  setAlertsEnabled,
  setAlertIgnorePatterns,
} from '../storage/monitoringStorage.js';
import { getDb } from '../storage/db.js';
import { getMetrics, getCustomMetrics } from '../storage/metricsStorage.js';
import { getLogEntries } from '../storage/logStorage.js';

/** Maximum number of stored log entries returned by one page. */
export const MAX_LOG_PAGE_SIZE = 500;

/**
 * @typedef {Object} Actor
 * @property {string} name - Who acts, as it appears in the audit log, e.g. `User: admin` or `MCP`.
 * @property {string} identity - Client identity of the request (see `getClientIdentity`).
 */

/**
 * Resolve a process id or name to its PM2 name.
 *
 * Falls back to the given value when PM2 does not run such a process (an
 * orphan is addressed by its name) or PM2 cannot be reached, so the stored
 * history of a process stays readable after it is gone.
 *
 * @param {string|number} id - pm_id or name.
 * @returns {Promise<string>}
 */
export async function resolvePm2Name(id) {
  const proc = await pm2.findProcess(id).catch(() => null);
  return proc?.name ?? String(id);
}

/**
 * The PM2 lifecycle commands a client can run, with the word the audit log
 * uses and the instances each one acts on: Start only the ones that do not
 * run, since PM2 restarts an instance that is started again.
 *
 * @type {Record<'restart'|'stop'|'start', { verb: string, run: (pmId: number) => Promise<void>, acts: (status: string) => boolean }>}
 */
const LIFECYCLE = {
  restart: { verb: 'restarting', run: (pmId) => pm2.restartProcess(pmId), acts: () => true },
  stop: { verb: 'stopping', run: (pmId) => pm2.stopProcess(pmId), acts: () => true },
  start: { verb: 'starting', run: (pmId) => pm2.startStoppedProcess(pmId), acts: (status) => status !== 'online' },
};

/**
 * Pick the instances a lifecycle command acts on, see {@link LIFECYCLE}.
 *
 * @param {object[]} instances - Raw PM2 descriptors, see `pm2.matchInstances`.
 * @param {'restart'|'stop'|'start'} command
 * @returns {number[]} Their pm_ids, in pm_id order.
 */
export function planLifecycle(instances, command) {
  return instances.filter((proc) => LIFECYCLE[command].acts(proc.pm2_env?.status)).map((proc) => proc.pm_id);
}

/**
 * Restart, stop or start a process: a pm_id is that one instance, a name
 * every instance of the app. The instances go one after another, so a
 * cluster app restarts worker by worker and keeps answering while it does.
 *
 * @param {string|number} id - pm_id or name.
 * @param {'restart'|'stop'|'start'} command
 * @param {{ actor: Actor }} opts
 * @returns {Promise<{ ok: true, pm2Name: string, pmIds: number[], details: object | null } | { ok: false, status: number, error: string }>}
 *   `details` are the fresh details of what `id` refers to.
 */
export async function runLifecycle(id, command, { actor }) {
  const instances = await pm2.findInstances(id);
  if (instances.length === 0) {
    return { ok: false, status: 404, error: 'Process not found' };
  }
  const pm2Name = instances[0].name;
  const pmIds = planLifecycle(instances, command);
  logger.info(
    `[ACTION] ${actor.name} is ${LIFECYCLE[command].verb} process: ${pm2Name} (pm_id ${pmIds.join(', ') || 'none'}) from identity: ${actor.identity}`,
  );
  for (const pmId of pmIds) {
    await LIFECYCLE[command].run(pmId);
  }
  return { ok: true, pm2Name, pmIds, details: await pm2.loadProcessDetails(id) };
}

/**
 * Run a custom action on every running instance an id refers to (a name
 * reaches each instance of the app, as `pm2 trigger <name>` does), and
 * collect the replies of all of them.
 *
 * @param {string|number} id - pm_id or name.
 * @param {string} actionName
 * @param {*} params - Passed to the action when set.
 * @param {{ actor: Actor }} opts
 * @returns {Promise<{ ok: true, pm2Name: string, output: object[] } | { ok: false, status: number, error: string }>}
 */
export async function triggerAction(id, actionName, params, { actor }) {
  const target = await pm2.findOnlineProcess(id);
  if (!target.ok) return target;
  logger.info(
    `[ACTION] ${actor.name} is triggering action: ${sanitizeForLog(actionName)} on process: ${target.name} (pm_id ${target.pmIds.join(', ')}) from identity: ${actor.identity}`,
  );
  const replies = [];
  for (const pmId of target.pmIds) {
    const output = await pm2.triggerProcessAction(pmId, actionName, params);
    replies.push(...(Array.isArray(output) ? output : [output]));
  }
  return { ok: true, pm2Name: target.name, output: replies };
}

/**
 * Delete a process from PM2 and optionally purge its deployment.
 *
 * A name deletes every instance of the app, a pm_id that one instance. With
 * `deleteDeploy` every instance with the same name is deleted either way,
 * since the other cluster workers would run from a removed directory, and the
 * deployment record plus its directory on disk (releases and shared paths
 * included) go too. The monitoring record
 * (keyed by name) is removed only once no instance with that name is left, so
 * deleting one cluster worker keeps the app monitored.
 *
 * @param {string|number} id - pm_id or name.
 * @param {{ deleteDeploy?: boolean, actor: Actor }} opts
 * @returns {Promise<{ ok: true, pm2Name: string } | { ok: false, status: number, error: string }>}
 */
export async function removeProcess(id, { deleteDeploy = false, actor }) {
  const instances = await pm2.findInstances(id);
  if (instances.length === 0) {
    return { ok: false, status: 404, error: 'Process not found' };
  }
  const pm2Name = instances[0].name;
  const deployment = deleteDeploy ? await getDeploymentByName(pm2Name) : null;
  if (deployment?.deploying) {
    return { ok: false, status: 409, error: 'Cannot delete a deployment that is currently in progress.' };
  }

  const targets = (deleteDeploy ? await pm2.findInstances(pm2Name) : instances).map((p) => p.pm_id);

  logger.info(
    `[ACTION] ${actor.name} is deleting process: ${pm2Name} (pm_id ${targets.join(', ')}) from identity: ${actor.identity}`,
  );
  for (const pmId of targets) {
    await pm2.deleteProcess(pmId);
  }

  const stillRunning = (await pm2.loadProcessList()).some((p) => p.name === pm2Name);
  if (!stillRunning) {
    await removeMonitored(pm2Name);
  }

  if (deployment) {
    try {
      await deleteDeployFiles(deployment.deploy_path);
      logger.info(`[ACTION] Deleted deploy directory, releases and shared paths of: ${deployment.deploy_path}`);
    } catch (rmErr) {
      logger.warn(`[ACTION] Could not delete deploy directory ${deployment.deploy_path}: ${rmErr.message}`);
    }
    await deleteDeployment(deployment.id);
    logger.info(`[ACTION] Deleted deployment record for: ${pm2Name}`);
  }

  return { ok: true, pm2Name };
}

/**
 * Turn monitoring (stored logs and metrics) on or off for a process name.
 *
 * Turning it on backfills the existing log files in the background.
 *
 * @param {string} pm2Name
 * @param {boolean} monitored
 * @returns {Promise<{ pm2Name: string, isMonitored: boolean }>}
 */
export async function setMonitoring(pm2Name, monitored) {
  if (monitored) {
    if (!(await isMonitored(pm2Name))) {
      const newRow = await addMonitored(pm2Name);
      // Fire-and-forget: the backfill can take a while for large log files.
      backfillLogs(pm2Name, newRow.id);
    }
  } else {
    await removeMonitored(pm2Name);
  }
  return { pm2Name, isMonitored: monitored };
}

/**
 * Change the alert preferences of a process: the alerts switch, one ignore
 * pattern to add, one to remove, or several of these in one request.
 *
 * Patterns change one at a time on the stored list, never as a whole list a
 * client sends, so two clients editing at once cannot drop each other's
 * patterns. All writes of one call share a transaction: either every change
 * is stored or none is.
 *
 * The alerts switch of a process that is not monitored is a no-op, as it has
 * always been. A pattern change for such a process answers 404, since there
 * is no stored list to change.
 *
 * @param {string} pm2Name
 * @param {{ alertsEnabled?: unknown, addAlertIgnorePattern?: unknown, removeAlertIgnorePattern?: unknown }} change
 * @returns {Promise<{ ok: true, pm2Name: string, alertsEnabled?: boolean, alertIgnorePatterns?: string[] }
 *   | { ok: false, status: number, error: string }>} `alertIgnorePatterns` is the stored list after a pattern change.
 */
export async function changeAlertPrefs(pm2Name, { alertsEnabled, addAlertIgnorePattern, removeAlertIgnorePattern }) {
  if (alertsEnabled === undefined && addAlertIgnorePattern === undefined && removeAlertIgnorePattern === undefined) {
    return {
      ok: false,
      status: 400,
      error: 'Send "alertsEnabled", "addAlertIgnorePattern" or "removeAlertIgnorePattern".',
    };
  }
  if (alertsEnabled !== undefined && typeof alertsEnabled !== 'boolean') {
    return { ok: false, status: 400, error: '"alertsEnabled" must be a boolean.' };
  }
  if (removeAlertIgnorePattern !== undefined && typeof removeAlertIgnorePattern !== 'string') {
    return { ok: false, status: 400, error: '"removeAlertIgnorePattern" must be a string.' };
  }
  let add;
  if (addAlertIgnorePattern !== undefined) {
    const result = normalizeIgnorePattern(addAlertIgnorePattern);
    if ('error' in result) return { ok: false, status: 400, error: result.error };
    add = result.pattern;
  }
  const changesPatterns = add !== undefined || removeAlertIgnorePattern !== undefined;

  return getDb().transaction(async (tx) => {
    if (!(await isMonitored(pm2Name, tx))) {
      if (changesPatterns) return { ok: false, status: 404, error: `"${pm2Name}" is not monitored.` };
      return { ok: true, pm2Name, alertsEnabled };
    }
    let patterns;
    if (changesPatterns) {
      const result = applyIgnorePatternChange((await getAlertPrefs(pm2Name, tx)).ignorePatterns, {
        add,
        remove: removeAlertIgnorePattern,
      });
      if ('error' in result) return { ok: false, status: 400, error: result.error };
      patterns = result.patterns;
      await setAlertIgnorePatterns(pm2Name, patterns, tx);
    }
    if (alertsEnabled !== undefined) await setAlertsEnabled(pm2Name, alertsEnabled, tx);
    return {
      ok: true,
      pm2Name,
      ...(alertsEnabled !== undefined && { alertsEnabled }),
      ...(patterns && { alertIgnorePatterns: patterns }),
    };
  });
}

/**
 * Read the stored metric history of a monitored process: CPU/memory
 * `samples` and, under `custom`, one series per application metric. Both are
 * empty when the process is not monitored.
 *
 * @param {string|number} id - pm_id or name.
 * @returns {Promise<{ pm2Name: string, samples: object[], custom: object[] }>}
 */
export async function getMetricsHistory(id) {
  const pm2Name = await resolvePm2Name(id);
  const row = await getByPm2Name(pm2Name);
  if (!row) {
    return { pm2Name, samples: [], custom: [] };
  }
  return { pm2Name, samples: await getMetrics(row.id), custom: await getCustomMetrics(row.id) };
}

/**
 * Read one page of stored log entries of a monitored process, newest first.
 *
 * @param {string|number} id - pm_id or name.
 * @param {{ limit: number, before?: number, beforeId?: number, levels?: string[] }} page - Already validated.
 * @returns {Promise<{ pm2Name: string, isMonitored: boolean, entries: object[], nextCursor: { before: number, beforeId: number } | null }>}
 */
export async function getStoredLogPage(id, page) {
  const pm2Name = await resolvePm2Name(id);
  const row = await getByPm2Name(pm2Name);
  if (!row) {
    return { pm2Name, isMonitored: false, entries: [], nextCursor: null };
  }
  // One extra row tells whether another page exists.
  const fetched = await getLogEntries(row.id, { ...page, limit: page.limit + 1 });
  const hasMore = fetched.length > page.limit;
  const entries = hasMore ? fetched.slice(0, page.limit) : fetched;
  const last = entries.at(-1);
  const nextCursor = hasMore && last ? { before: last.logged_at, beforeId: last.id } : null;
  return { pm2Name, isMonitored: true, entries, nextCursor };
}

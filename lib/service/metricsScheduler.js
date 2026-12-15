/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Background scheduler that samples CPU/memory and application metrics
 * (tx2 / @pm2/io) for every monitored process every 20 seconds and runs
 * hourly retention purges.
 */

import { Cron } from 'croner';
import * as pm2 from './pm2Service.js';
import { getAllMonitored, reconcileOrphans } from '../storage/monitoringStorage.js';
import { insertMetric, insertCustomMetrics, purgeOldMetrics } from '../storage/metricsStorage.js';
import { purgeOldLogs } from '../storage/logStorage.js';
import { insertHostMetric, purgeOldHostMetrics } from '../storage/hostMetricsStorage.js';
import { compactDb, isMaintenance, isMaintenanceError, noteSkippedWrite } from '../storage/db.js';
import { purgeOldDeployHistory } from '../storage/deploymentStorage.js';
import { isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import { collectHostMetrics } from './hostMetricsCollector.js';
import logger from './logger.js';

/**
 * Delete metric samples, host samples, log entries and deploy history past
 * their retention window, then give the freed space back to the file system.
 * Never throws: a failure, a database that is away included, is one warning
 * and the next run tries again. During a database migration the purge is
 * skipped and counted, without a warning.
 *
 * @param {string} context - Prefix of the warning logged on failure.
 * @returns {Promise<void>}
 */
export async function purgeExpired(context) {
  if (isMaintenance()) {
    noteSkippedWrite('retention purge');
    return;
  }
  try {
    await purgeOldMetrics();
    await purgeOldLogs();
    await purgeOldHostMetrics();
    await purgeOldDeployHistory();
    await compactDb();
  } catch (err) {
    if (isMaintenanceError(err)) {
      noteSkippedWrite('retention purge');
      return;
    }
    logger.warn(
      isDatabaseUnavailable(err)
        ? `[METRICS_SCHEDULER] ${context} skipped: database not reachable.`
        : `[METRICS_SCHEDULER] ${context} error: ${err.message}`,
    );
  }
}

/**
 * One sampling tick: mark orphans, store a host sample, and store CPU,
 * memory and application metrics of every monitored app. Never throws. A
 * database that is away skips the rest of the tick with one warning. During
 * a database migration the host reading is still collected, nothing is stored,
 * and the tick is counted without a warning.
 *
 * @param {{ loadProcessList?: () => Promise<object[]>, collectHost?: typeof collectHostMetrics }} [deps] - Replacements for tests.
 * @returns {Promise<void>}
 */
export async function sampleOnce({ loadProcessList = pm2.loadProcessList, collectHost = collectHostMetrics } = {}) {
  if (isMaintenance()) {
    // The host readout in the top bar keeps moving, only the stores are skipped.
    try {
      await collectHost();
    } catch (hostErr) {
      logger.warn(`[METRICS_SCHEDULER] Host metrics sampling error: ${hostErr.message}`);
    }
    noteSkippedWrite('metric sample');
    return;
  }
  try {
    const processes = await loadProcessList();
    const activeNames = processes.map((p) => p.name);
    await reconcileOrphans(activeNames);

    // Sample host-level CPU, RAM, and disk unconditionally - host metrics
    // must be collected regardless of whether any process is monitored.
    try {
      const { cpu, ram, disk } = await collectHost();
      await insertHostMetric(cpu, ram, disk);
    } catch (hostErr) {
      if (isDatabaseUnavailable(hostErr) || isMaintenanceError(hostErr)) throw hostErr;
      logger.warn(`[METRICS_SCHEDULER] Host metrics sampling error: ${hostErr.message}`);
    }

    const monitored = await getAllMonitored();
    if (!monitored.length) return;

    for (const sample of sampleMonitoredApps(processes, monitored)) {
      await insertMetric(sample.monitoredId, sample.cpu, sample.memory);

      // Application metrics come from the process itself, so a failure here
      // must not cost the other processes their CPU/memory sample.
      try {
        await insertCustomMetrics(sample.monitoredId, sample.custom);
      } catch (customErr) {
        if (isDatabaseUnavailable(customErr) || isMaintenanceError(customErr)) throw customErr;
        logger.warn(`[METRICS_SCHEDULER] Custom metrics error for ${sample.pm2Name}: ${customErr.message}`);
      }
    }
  } catch (err) {
    if (isMaintenanceError(err)) {
      noteSkippedWrite('metric sample');
      return;
    }
    logger.warn(
      isDatabaseUnavailable(err)
        ? '[METRICS_SCHEDULER] Sample skipped: database not reachable.'
        : `[METRICS_SCHEDULER] Sampling error: ${err.message}`,
    );
  }
}

/**
 * Work out one sample per monitored app that PM2 runs: CPU and memory summed
 * over every instance of the app (a cluster app runs one process per worker
 * under one name), and its application metrics combined over them as each
 * metric's aggregation says (see `pm2.extractAppMetrics`). Orphans and
 * monitored names PM2 does not run get none.
 *
 * @param {object[]} processes - Raw PM2 descriptors.
 * @param {{ id: number, pm2_name: string, is_orphan?: number }[]} monitored - Monitoring rows.
 * @returns {{ monitoredId: number, pm2Name: string, cpu: number, memory: number,
 *   custom: { name: string, value: number, unit: string | null }[] }[]}
 */
export function sampleMonitoredApps(processes, monitored) {
  const apps = pm2.groupByApp(processes);
  const samples = [];
  for (const row of monitored) {
    if (row.is_orphan) continue; // no live data available
    const instances = apps.get(row.pm2_name);
    if (!instances) continue;
    const metric = (field) =>
      instances.reduce((total, proc) => total + (typeof proc.monit?.[field] === 'number' ? proc.monit[field] : 0), 0);
    samples.push({
      monitoredId: row.id,
      pm2Name: row.pm2_name,
      cpu: Math.round(metric('cpu') * 10) / 10,
      memory: metric('memory'),
      custom: pm2.extractAppMetrics(instances),
    });
  }
  return samples;
}

/**
 * Start the metrics sampling cron (every 20 s) and the hourly purge cron.
 *
 * Both crons unreference their timers (`unref`) so they do not prevent the
 * process from exiting if nothing else keeps the event loop alive.
 */
export function startMetricsScheduler() {
  // Sample CPU/memory for every monitored process every 20 seconds.
  new Cron('*/20 * * * * *', { protect: true, unref: true }, () => sampleOnce());

  // Purge stale records once an hour.
  new Cron('0 * * * *', { protect: true, unref: true }, () => purgeExpired('Purge'));

  // Run purges once on startup as well.
  purgeExpired('Startup purge');

  logger.info('[METRICS_SCHEDULER] Started (sample: 20 s, purge: 1 h)');
}

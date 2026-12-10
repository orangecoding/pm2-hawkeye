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
import { compactDb } from '../storage/db.js';
import { purgeOldDeployHistory } from '../storage/deploymentStorage.js';
import { collectHostMetrics } from './hostMetricsCollector.js';
import logger from './logger.js';

/**
 * Delete metric samples, host samples, log entries and deploy history past
 * their retention window, then give the freed space back to the file system.
 *
 * @param {string} context - Prefix of the warning logged on failure.
 */
function purgeExpired(context) {
  try {
    purgeOldMetrics();
    purgeOldLogs();
    purgeOldHostMetrics();
    purgeOldDeployHistory();
    compactDb();
  } catch (err) {
    logger.warn(`[METRICS_SCHEDULER] ${context} error: ${err.message}`);
  }
}

/**
 * Start the metrics sampling cron (every 20 s) and the hourly purge cron.
 *
 * Both crons unreference their timers (`unref`) so they do not prevent the
 * process from exiting if nothing else keeps the event loop alive.
 */
export function startMetricsScheduler() {
  // Sample CPU/memory for every monitored process every 20 seconds.
  new Cron('*/20 * * * * *', { protect: true, unref: true }, async () => {
    try {
      const processes = await pm2.loadProcessList();
      const activeNames = processes.map((p) => p.name);
      reconcileOrphans(activeNames);

      // Sample host-level CPU, RAM, and disk unconditionally - host metrics
      // must be collected regardless of whether any process is monitored.
      try {
        const { cpu, ram, disk } = await collectHostMetrics();
        insertHostMetric(cpu, ram, disk);
      } catch (hostErr) {
        logger.warn(`[METRICS_SCHEDULER] Host metrics sampling error: ${hostErr.message}`);
      }

      const monitored = getAllMonitored();
      if (!monitored.length) return;

      const pm2Map = new Map(processes.map((p) => [p.name, p]));

      for (const row of monitored) {
        if (row.is_orphan) continue; // no live data available
        const proc = pm2Map.get(row.pm2_name);
        if (!proc) continue;

        const cpu = typeof proc.monit?.cpu === 'number' ? proc.monit.cpu : 0;
        const memory = typeof proc.monit?.memory === 'number' ? proc.monit.memory : 0;
        insertMetric(row.id, cpu, memory);

        // Application metrics come from the process itself, so a failure here
        // must not cost the other processes their CPU/memory sample.
        try {
          insertCustomMetrics(row.id, pm2.extractCustomMetrics(proc));
        } catch (customErr) {
          logger.warn(`[METRICS_SCHEDULER] Custom metrics error for ${row.pm2_name}: ${customErr.message}`);
        }
      }
    } catch (err) {
      logger.warn(`[METRICS_SCHEDULER] Sampling error: ${err.message}`);
    }
  });

  // Purge stale records once an hour.
  new Cron('0 * * * *', { protect: true, unref: true }, () => purgeExpired('Purge'));

  // Run purges once on startup as well.
  purgeExpired('Startup purge');

  logger.info('[METRICS_SCHEDULER] Started (sample: 20 s, purge: 1 h)');
}

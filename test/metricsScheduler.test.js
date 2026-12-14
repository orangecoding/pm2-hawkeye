/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import { sampleMonitoredApps } from '../lib/service/metricsScheduler.js';

describe('Metrics scheduler (metricsScheduler.js)', () => {
  describe('sampleMonitoredApps', () => {
    const proc = (pmId, name, cpu, memory, jobs) => ({
      pm_id: pmId,
      name,
      monit: { cpu, memory },
      pm2_env: { status: 'online', axm_monitor: { Jobs: { value: jobs, agg_type: 'sum' } } },
    });

    it('samples a cluster app as the sum of its instances, not one of them', () => {
      const samples = sampleMonitoredApps(
        [proc(0, 'api', 10, 100, 1), proc(1, 'api', 20, 200, 2), proc(2, 'api', 30, 300, 3), proc(3, 'cron', 1, 5, 0)],
        [{ id: 7, pm2_name: 'api' }],
      );
      expect(samples).to.deep.equal([
        { monitoredId: 7, pm2Name: 'api', cpu: 60, memory: 600, custom: [{ name: 'Jobs', value: 6, unit: null }] },
      ]);
    });

    it('skips orphans and monitored names PM2 does not run', () => {
      const samples = sampleMonitoredApps(
        [proc(0, 'api', 10, 100, 1)],
        [
          { id: 1, pm2_name: 'api', is_orphan: 1 },
          { id: 2, pm2_name: 'gone' },
        ],
      );
      expect(samples).to.deep.equal([]);
    });

    it('counts a missing CPU or memory reading as zero', () => {
      const samples = sampleMonitoredApps([{ pm_id: 0, name: 'api', pm2_env: {} }], [{ id: 1, pm2_name: 'api' }]);
      expect(samples[0]).to.include({ cpu: 0, memory: 0 });
    });
  });
});

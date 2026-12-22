/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import { strict as assert } from 'node:assert';
import * as pm2 from '../lib/service/pm2Service.js';
import pm2Client from 'pm2';

describe('PM2 Service Logic (pm2Service.js)', () => {
  // startProcess reloads through PM2's private `_startJson` (what the CLI's
  // startOrReload calls), so a PM2 update that drops it must fail here.
  it('finds the PM2 calls that deploys reload and scale with', () => {
    expect(pm2Client._startJson).to.be.a('function');
    expect(pm2Client.scale).to.be.a('function');
    expect(pm2Client.dump).to.be.a('function');
  });

  describe('dumpProcessList', () => {
    it('resolves once PM2 confirms the save', async () => {
      await pm2.dumpProcessList((callback) => callback(null, { success: true }), 1000);
    });

    it('rejects with the error PM2 reports', async () => {
      await assert.rejects(
        pm2.dumpProcessList((callback) => callback(new Error('Process list empty')), 1000),
        /Process list empty/,
      );
    });

    // PM2 never calls back when it cannot write its dump file.
    it('gives up when PM2 never answers', async () => {
      await assert.rejects(
        pm2.dumpProcessList(() => {}, 10),
        /did not confirm/,
      );
    });
  });

  describe('createConnectionGate', () => {
    it('retries after the initial connection attempt fails', async () => {
      let attempts = 0;
      const gate = pm2.createConnectionGate(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('daemon unavailable');
      });

      await assert.rejects(gate.ensureConnected(), /daemon unavailable/);
      await gate.ensureConnected();

      expect(attempts).to.equal(2);
    });
  });

  // ── extractCustomMetrics ───────────────────────────────────────────────────

  describe('extractCustomMetrics', () => {
    it('returns an empty list when the process reports no metrics', () => {
      expect(pm2.extractCustomMetrics({ pm2_env: {} })).to.deep.equal([]);
      expect(pm2.extractCustomMetrics({})).to.deep.equal([]);
    });

    it('reads numbers and numeric strings with their unit, sorted by name', () => {
      const proc = {
        pm2_env: {
          axm_monitor: {
            'Heap Usage': { value: '55.32', unit: '%' },
            'queue size': { value: 12 },
            'Event Loop Latency': { value: 0.41, unit: 'ms', agg_type: 'avg' },
          },
        },
      };
      expect(pm2.extractCustomMetrics(proc)).to.deep.equal([
        { name: 'Event Loop Latency', value: 0.41, unit: 'ms' },
        { name: 'Heap Usage', value: 55.32, unit: '%' },
        { name: 'queue size', value: 12, unit: null },
      ]);
    });

    it('strips the unit a tx2 meter appends to its value', () => {
      const proc = { pm2_env: { axm_monitor: { 'req/sec': { value: '12.5req/sec', unit: 'req/sec' } } } };
      expect(pm2.extractCustomMetrics(proc)).to.deep.equal([{ name: 'req/sec', value: 12.5, unit: 'req/sec' }]);
    });

    it('skips values that are not finite numbers', () => {
      const proc = {
        pm2_env: {
          axm_monitor: {
            text: { value: 'N/A' },
            empty: { value: '' },
            nan: { value: Number.NaN },
            flag: { value: true },
            nested: { value: { a: 1 } },
            missing: {},
            broken: null,
            ok: { value: '7' },
          },
        },
      };
      expect(pm2.extractCustomMetrics(proc)).to.deep.equal([{ name: 'ok', value: 7, unit: null }]);
    });

    it('caps the metric count and the name length', () => {
      const axm_monitor = {};
      for (let i = 0; i < pm2.MAX_CUSTOM_METRICS + 10; i++) {
        axm_monitor[`metric ${String(i).padStart(3, '0')}`] = { value: i };
      }
      axm_monitor['x'.repeat(500)] = { value: 1 };

      const metrics = pm2.extractCustomMetrics({ pm2_env: { axm_monitor } });
      expect(metrics).to.have.length(pm2.MAX_CUSTOM_METRICS);
      expect(metrics.every((m) => m.name.length <= pm2.MAX_METRIC_NAME_LENGTH)).to.equal(true);
    });
  });

  // ── extractTimestamp ───────────────────────────────────────────────────────

  describe('extractTimestamp', () => {
    it('should extract ISO 8601 timestamp from pm2 --time prefix', () => {
      const line = '0|fredy_tr | 2026-03-14T16:25:41: Received tracking metrics';
      expect(pm2.extractTimestamp(line)).to.equal('2026-03-14T16:25:41');
    });

    it('should extract space-separated timestamp', () => {
      expect(pm2.extractTimestamp('2026-03-14 16:25:41 some message')).to.equal('2026-03-14 16:25:41');
    });

    it('preserves fractional seconds and timezone offsets', () => {
      expect(pm2.extractTimestamp('2026-03-14T16:25:41.123+02:00 message')).to.equal('2026-03-14T16:25:41.123+02:00');
    });

    it('should find a timestamp that appears mid-line', () => {
      expect(pm2.extractTimestamp('0|yolo | 2026-03-14T17:44:13: Server running')).to.equal('2026-03-14T17:44:13');
    });

    it('should find a timestamp inside brackets', () => {
      expect(pm2.extractTimestamp('[2026-01-01T00:00:00] boot')).to.equal('2026-01-01T00:00:00');
    });

    it('should return empty string when no timestamp is present', () => {
      expect(pm2.extractTimestamp('no timestamp here')).to.equal('');
    });

    it('should return empty string for an empty line', () => {
      expect(pm2.extractTimestamp('')).to.equal('');
    });
  });

  // ── normalizeProcessSummary ────────────────────────────────────────────────

  describe('normalizeProcessSummary', () => {
    it('should correctly map raw PM2 data to summary', () => {
      const raw = {
        pm_id: 1,
        name: 'test-app',
        pid: 1234,
        pm2_env: {
          status: 'online',
          version: '1.0.0',
          restart_time: 5,
          pm_uptime: 1000000,
        },
        monit: { cpu: 10, memory: 204800 },
      };

      const summary = pm2.normalizeProcessSummary(raw);
      expect(summary.id).to.equal(1);
      expect(summary.name).to.equal('test-app');
      expect(summary.status).to.equal('online');
      expect(summary.restarts).to.equal(5);
      expect(summary.cpu).to.equal(10);
      expect(summary.memory).to.equal(204800);
    });

    it('should provide defaults for missing fields', () => {
      const summary = pm2.normalizeProcessSummary({ pm_id: 0 });
      expect(summary.name).to.equal('pm2-0');
      expect(summary.status).to.equal('unknown');
      expect(summary.cpu).to.equal(0);
      expect(summary.memory).to.equal(0);
      expect(summary.restarts).to.equal(0);
      expect(summary.watch).to.equal(false);
      expect(summary.pid).to.equal(null);
    });

    it('should fall back to 0 for non-finite monit values', () => {
      const summary = pm2.normalizeProcessSummary({
        pm_id: 2,
        monit: { cpu: NaN, memory: Infinity },
      });
      expect(summary.cpu).to.equal(0);
      expect(summary.memory).to.equal(0);
    });

    it('should set watch to true when env.watch is truthy', () => {
      const summary = pm2.normalizeProcessSummary({
        pm_id: 3,
        pm2_env: { watch: true },
      });
      expect(summary.watch).to.equal(true);
    });

    it('should map exec_mode, namespace and instances from pm2_env', () => {
      const summary = pm2.normalizeProcessSummary({
        pm_id: 4,
        pm2_env: {
          exec_mode: 'cluster',
          namespace: 'prod',
          instances: 4,
        },
      });
      expect(summary.execMode).to.equal('cluster');
      expect(summary.namespace).to.equal('prod');
      expect(summary.instances).to.equal(4);
    });

    it('should use pm_exec_path as scriptPath when available', () => {
      const summary = pm2.normalizeProcessSummary({
        pm_id: 5,
        pm2_env: { pm_exec_path: '/app/index.js', pm_cwd: '/app' },
      });
      expect(summary.scriptPath).to.equal('/app/index.js');
      expect(summary.cwd).to.equal('/app');
    });
  });

  // ── apps with several instances ──────────────────────────────────────────

  /**
   * A raw PM2 descriptor of one instance, as `pm2.list()` returns it.
   *
   * @param {number} pmId
   * @param {string} name
   * @param {{ status?: string, cpu?: number, memory?: number, restarts?: number, uptime?: number, pid?: number, monitor?: object }} [opts]
   */
  const instance = (pmId, name, opts = {}) => ({
    pm_id: pmId,
    name,
    pid: opts.pid ?? 1000 + pmId,
    monit: { cpu: opts.cpu ?? 0, memory: opts.memory ?? 0 },
    pm2_env: {
      status: opts.status ?? 'online',
      exec_mode: 'cluster_mode',
      restart_time: opts.restarts ?? 0,
      pm_uptime: opts.uptime ?? 1000,
      node_version: '24.1.0',
      axm_monitor: opts.monitor,
    },
  });

  describe('matchInstances', () => {
    const list = [instance(4, 'api'), instance(2, 'api'), instance(3, 'worker'), instance(7, '2')];

    it('reads a pm_id as that one instance', () => {
      expect(pm2.matchInstances(list, 3).map((p) => p.pm_id)).to.deep.equal([3]);
      expect(pm2.matchInstances(list, '4').map((p) => p.pm_id)).to.deep.equal([4]);
    });

    it('reads a name as every instance of the app, in pm_id order', () => {
      expect(pm2.matchInstances(list, 'api').map((p) => p.pm_id)).to.deep.equal([2, 4]);
    });

    it('lets a pm_id win over a name that looks the same, as PM2 does', () => {
      expect(pm2.matchInstances(list, '2').map((p) => p.pm_id)).to.deep.equal([2]);
    });

    it('finds nothing for an unknown id or name', () => {
      expect(pm2.matchInstances(list, 'all')).to.deep.equal([]);
      expect(pm2.matchInstances(list, 99)).to.deep.equal([]);
    });
  });

  describe('groupByApp', () => {
    it('groups instances by name in pm_id order', () => {
      const apps = pm2.groupByApp([instance(5, 'worker'), instance(3, 'api'), instance(1, 'api')]);
      expect([...apps.keys()]).to.deep.equal(['api', 'worker']);
      expect(apps.get('api').map((p) => p.pm_id)).to.deep.equal([1, 3]);
    });
  });

  describe('summarizeApp', () => {
    it('sums CPU, memory and restarts and lists every instance', () => {
      const app = pm2.summarizeApp([
        instance(2, 'api', { cpu: 5, memory: 100, restarts: 1, uptime: 3000 }),
        instance(1, 'api', { cpu: 7, memory: 200, restarts: 2, uptime: 2000 }),
      ]);
      expect(app).to.include({ id: 1, name: 'api', status: 'online', cpu: 12, memory: 300, restarts: 3, pid: null });
      expect(app.uptime).to.equal(3000);
      expect(app.instances).to.deep.equal([
        { id: 1, pid: 1001, status: 'online', cpu: 7, memory: 200, restarts: 2, uptime: 2000 },
        { id: 2, pid: 1002, status: 'online', cpu: 5, memory: 100, restarts: 1, uptime: 3000 },
      ]);
    });

    it('rounds the summed CPU to one decimal, as PM2 reports it', () => {
      const app = pm2.summarizeApp([instance(1, 'api', { cpu: 0.1 }), instance(2, 'api', { cpu: 0.2 })]);
      expect(app.cpu).to.equal(0.3);
    });

    it('keeps one process as it was, with a one-entry instance list', () => {
      const proc = instance(3, 'worker', { cpu: 4, memory: 50 });
      const app = pm2.summarizeApp([proc]);
      expect(app).to.deep.include({ ...pm2.normalizeProcessSummary(proc), instances: app.instances });
      expect(app.instances).to.have.lengthOf(1);
    });

    it('counts the app as online while one instance runs, and takes the newest running start', () => {
      const app = pm2.summarizeApp([
        instance(1, 'api', { status: 'errored', uptime: 9000 }),
        instance(2, 'api', { status: 'online', uptime: 4000 }),
      ]);
      expect(app.status).to.equal('online');
      expect(app.uptime).to.equal(4000);
    });

    it('reports errored before stopped when nothing runs', () => {
      const app = pm2.summarizeApp([
        instance(1, 'api', { status: 'stopped' }),
        instance(2, 'api', { status: 'errored' }),
      ]);
      expect(app.status).to.equal('errored');
    });
  });

  describe('extractAppMetrics', () => {
    it('combines each metric over the instances by its agg_type, the average by default', () => {
      const monitor = (requests, heap, latency, queue) => ({
        Requests: { value: requests, agg_type: 'sum', unit: 'req/min' },
        'Heap Size': { value: heap, unit: 'MiB' },
        Latency: { value: latency, agg_type: 'max', unit: 'ms' },
        Queue: { value: queue, agg_type: 'min' },
      });
      const metrics = pm2.extractAppMetrics([
        instance(1, 'api', { monitor: monitor(10, 40, 3, 5) }),
        instance(2, 'api', { monitor: monitor(20, 60, 9, 2) }),
      ]);
      expect(metrics).to.deep.equal([
        { name: 'Heap Size', value: 50, unit: 'MiB' },
        { name: 'Latency', value: 9, unit: 'ms' },
        { name: 'Queue', value: 2, unit: null },
        { name: 'Requests', value: 30, unit: 'req/min' },
      ]);
    });

    it('combines a metric only some instances report over those', () => {
      const metrics = pm2.extractAppMetrics([
        instance(1, 'api', { monitor: { Jobs: { value: 4, agg_type: 'sum' } } }),
        instance(2, 'api', { monitor: {} }),
      ]);
      expect(metrics).to.deep.equal([{ name: 'Jobs', value: 4, unit: null }]);
    });

    it('reads one instance as extractCustomMetrics does', () => {
      const proc = instance(1, 'api', { monitor: { Jobs: { value: '7', agg_type: 'sum' } } });
      expect(pm2.extractAppMetrics([proc])).to.deep.equal(pm2.extractCustomMetrics(proc));
    });
  });

  describe('buildProcessDetails', () => {
    it('summarises the app and takes the runtime fields from the first instance', () => {
      const details = pm2.buildProcessDetails([
        instance(1, 'api', { cpu: 1, monitor: { Jobs: { value: 1, agg_type: 'sum' } } }),
        instance(2, 'api', { cpu: 2, monitor: { Jobs: { value: 2, agg_type: 'sum' } } }),
      ]);
      expect(details.process).to.include({ name: 'api', cpu: 3, nodeVersion: '24.1.0' });
      expect(details.process.instances).to.have.lengthOf(2);
      expect(details.customMetrics).to.deep.equal([{ name: 'Jobs', value: 3, unit: null }]);
    });
  });
});

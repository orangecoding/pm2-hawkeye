/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React from 'react';
import TimeSeriesChart from './TimeSeriesChart.jsx';
import { Info } from './Icon.jsx';
import { byteAxisUnit, findPeak, formatClock, niceCeil } from '../services/chart.js';
import { deployTrigger, versionLabel } from '../services/deployment.js';
import {
  formatAgo,
  formatBytes,
  formatDate,
  formatDateTime,
  formatMetricValue,
  formatRelativeTime,
  formatShortDuration,
  parseMemorySize,
} from '../services/format.js';

/** How many deploys the timeline tile shows. */
const TIMELINE_DEPLOYS = 3;

/**
 * Extend a stored series with the live value at `now`.
 *
 * The scheduler skips samples whose value did not change, so a steady metric
 * can sit on a single stored sample for hours and never reach the two points
 * a chart needs. Appending the live reading lets the step line run up to the
 * present. Without history, or without a live value, the series is unchanged.
 *
 * @param {{ t: number, v: number }[]} samples - Stored samples, oldest first.
 * @param {number | null | undefined} liveValue
 * @param {number} now - Current time in ms.
 * @returns {{ t: number, v: number }[]}
 */
function withLivePoint(samples, liveValue, now) {
  const lastT = samples.at(-1)?.t;
  if (lastT == null || liveValue == null || now <= lastT) return samples;
  return [...samples, { t: now, v: liveValue }];
}

/**
 * Cut a comparison series down to the window of the series it is compared
 * with. The sample in force at the window start is kept, moved to the start,
 * so the step line begins at the left edge.
 *
 * @param {{ t: number, v: number }[]} samples
 * @param {number | undefined} from - Window start, Unix ms.
 * @returns {{ t: number, v: number }[]}
 */
function clipToWindow(samples, from) {
  if (from == null) return samples;
  const before = samples.filter((s) => s.t <= from).at(-1);
  const inside = samples.filter((s) => s.t > from);
  return before ? [{ t: from, v: before.v }, ...inside] : inside;
}

/**
 * Combine the live application metrics from the details push with their
 * stored history into one list, sorted by name.
 *
 * A metric can be live without history (monitoring off, or just registered)
 * or have history without a live value (the process restarted and has not
 * reported it again yet), so the names of both sides are merged. The live
 * value wins; otherwise the newest stored sample stands in.
 *
 * @param {{ name: string, value: number, unit: string | null }[]} live
 * @param {{ name: string, unit: string | null, samples: { sampled_at: number, value: number }[] }[]} history
 * @param {number} now - Current time in ms.
 * @returns {{ name: string, unit: string | null, current: number | null, samples: { t: number, v: number }[] }[]}
 */
function mergeAppMetrics(live, history, now) {
  const byName = new Map();
  for (const series of history) {
    byName.set(series.name, {
      name: series.name,
      unit: series.unit,
      current: series.samples.at(-1)?.value ?? null,
      samples: series.samples.map((s) => ({ t: s.sampled_at, v: s.value })),
    });
  }
  for (const metric of live) {
    const entry = byName.get(metric.name) ?? { name: metric.name, samples: [] };
    byName.set(metric.name, {
      ...entry,
      unit: metric.unit,
      current: metric.value,
      samples: withLivePoint(entry.samples, metric.value, now),
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One process chart: label and peak, the current value, a legend when it
 * compares series, then the chart. The `id` is the scroll target of the
 * matching readout in the process header.
 *
 * @param {{
 *   id: string,
 *   label: string,
 *   value: string,
 *   peak: string | null,
 *   series: { name: string, color: string, dashed?: boolean }[],
 *   children: React.ReactNode,
 * }} props - `peak` is the formatted "24 h peak" line, or null without history.
 */
function ProcessChartCard({ id, label, value, peak, series, children }) {
  return (
    <div className="chart-card" id={id}>
      <div className="chart-card-head">
        <span className="chart-card-label">{label}</span>
        {peak && <span className="chart-card-peak">{peak}</span>}
      </div>
      <span className="chart-card-value">{value}</span>
      {series.length > 1 && (
        <div className="chart-card-legend">
          {series.map((s) => (
            <span key={s.name}>
              <span
                className="chart-card-legend-key"
                style={{ borderTopColor: s.color, borderTopStyle: s.dashed ? 'dashed' : 'solid' }}
              />
              {s.name}
            </span>
          ))}
        </div>
      )}
      <div className="chart-card-plot">{children}</div>
    </div>
  );
}

/**
 * The instances of a cluster app with their live numbers, one row each, so
 * the app's summed CPU and memory can be told apart and an errored or
 * restarting instance stands out. The header's `instances` readout scrolls
 * here.
 *
 * @param {{ instances: { id: number, pid: number|null, status: string, cpu: number, memory: number,
 *   restarts: number, uptime: number|null }[] }} props - From the live details, in pm_id order.
 */
function InstancesTable({ instances }) {
  return (
    <div className="chart-card instances-card" id="metric-instances">
      <div className="chart-card-head">
        <span className="chart-card-label">Instances</span>
        <span className="hint">Live, every 3 s</span>
      </div>
      <table className="instances-table">
        <thead>
          <tr>
            <th scope="col">Instance</th>
            <th scope="col">Status</th>
            <th scope="col" className="instances-num">
              PID
            </th>
            <th scope="col" className="instances-num">
              CPU
            </th>
            <th scope="col" className="instances-num">
              Memory
            </th>
            <th scope="col" className="instances-num">
              Restarts
            </th>
            <th scope="col" className="instances-num">
              Uptime
            </th>
          </tr>
        </thead>
        <tbody>
          {instances.map((instance) => {
            const status = String(instance.status ?? '').toLowerCase();
            const online = status === 'online';
            return (
              <tr key={instance.id}>
                <td className="num">#{instance.id}</td>
                <td>
                  <span className="instances-status">
                    <span className="status-dot" data-status={status} />
                    <span className="status-text" data-status={status}>
                      {status}
                    </span>
                  </span>
                </td>
                <td className="num instances-num">{online && instance.pid != null ? instance.pid : '---'}</td>
                <td className="num instances-num">{online ? `${instance.cpu}%` : '---'}</td>
                <td className="num instances-num">{online ? formatBytes(instance.memory) : '---'}</td>
                <td className="num instances-num">{instance.restarts}</td>
                <td
                  className="num instances-num"
                  title={online && instance.uptime ? `Started ${formatDate(instance.uptime)}` : undefined}
                >
                  {online && instance.uptime ? formatRelativeTime(instance.uptime) : '---'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The last deploys of a process on a horizontal line, oldest left, the live
 * one right: version and commit, when, and whether the branch watcher or a
 * person started it.
 *
 * @param {{
 *   deploys: { deployed_at: number, commit_sha: string|null, version: string|null, triggered_by: string|null }[],
 *   now: number,
 * }} props - `deploys` newest first, as the deployment record carries them.
 */
function DeployTimeline({ deploys, now }) {
  const shown = deploys.slice(0, TIMELINE_DEPLOYS).reverse();
  return (
    <div className="chart-card deploy-timeline-card">
      <div className="chart-card-head">
        <span className="chart-card-label">Deploys</span>
        {shown.length > 0 && (
          <span className="chart-card-peak">
            {shown.length === 1 ? 'Live version' : `Last ${shown.length} versions, the live one on the right`}
          </span>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="hint deploy-timeline-empty">No deploy recorded yet. The next one shows up here.</p>
      ) : (
        <ol className="deploy-timeline" style={{ gridTemplateColumns: `repeat(${shown.length}, minmax(0, 1fr))` }}>
          {shown.map((deploy, i) => {
            const isLive = i === shown.length - 1;
            const trigger = deployTrigger(deploy.triggered_by);
            const version = versionLabel(deploy) ?? 'Unknown version';
            return (
              <li
                key={`${deploy.deployed_at}-${deploy.commit_sha}`}
                className="deploy-timeline-item"
                data-live={isLive}
              >
                <span className="deploy-timeline-dot" aria-hidden="true" />
                <span className="deploy-timeline-version">
                  <span className="num">{version}</span>
                  {deploy.version && deploy.commit_sha && (
                    <span className="deploy-timeline-sha num">{deploy.commit_sha.slice(0, 7)}</span>
                  )}
                  {isLive && <span className="deploy-timeline-live">Live</span>}
                </span>
                <time className="deploy-timeline-time" dateTime={new Date(deploy.deployed_at).toISOString()}>
                  {formatDateTime(deploy.deployed_at)}
                </time>
                <span className="deploy-timeline-meta">
                  <span
                    className={`tag${deploy.triggered_by === 'watcher' ? ' tag--accent' : ''}`}
                    title={trigger.title}
                  >
                    {trigger.label}
                  </span>
                  {formatAgo(deploy.deployed_at, now)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

/**
 * Metrics tab: the process's CPU and memory, its last deploys when Hawkeye
 * deployed it, then one small chart per application metric it reports
 * through tx2 or @pm2/io. For an app with several instances (cluster mode)
 * the charts show the app as a whole (sums, application metrics combined as
 * each one declares) and a table above them lists every instance live.
 *
 * Deploys are marked on the CPU chart as vertical lines with their version.
 *
 * Host CPU is drawn into the CPU chart for comparison; host RAM and disk live
 * on the Overview, since they do not belong to any one process.
 *
 * @param {{
 *   processName: string,
 *   details: object | null,
 *   metricsHistory: object[],
 *   customMetricsHistory?: { name: string, unit: string | null, samples: { sampled_at: number, value: number }[] }[],
 *   hostSamples: { sampled_at: number, cpu: number }[],
 *   isMonitored: boolean,
 *   metricsRetentionMs?: number,
 *   memoryLimit?: string | number | null,
 *   deploys?: { deployed_at: number, commit_sha: string|null, version: string|null, triggered_by: string|null }[] | null,
 *   onEnableMonitoring: () => void,
 *   onShowHost: () => void,
 * }} props - `memoryLimit` is the deployment's `max_memory_restart`, drawn
 *   as a threshold on the memory chart (a limit per instance, so the caller
 *   leaves it out for an app with several). `deploys` is the deploy history of
 *   the process's deployment, newest first, or null when Hawkeye did not
 *   deploy it (then there is no deploy tile).
 */
export default function MetricsPanel({
  processName,
  details,
  metricsHistory = [],
  customMetricsHistory = [],
  hostSamples = [],
  isMonitored,
  metricsRetentionMs = 24 * 60 * 60 * 1000,
  memoryLimit = null,
  deploys = null,
  onEnableMonitoring,
  onShowHost,
}) {
  const pct = (v) => `${Math.round(v * 10) / 10}%`;
  const instances = details?.process?.instances ?? [];
  const several = instances.length > 1;
  const windowLabel = formatShortDuration(metricsRetentionMs);
  const now = Date.now();
  const appMetrics = mergeAppMetrics(details?.customMetrics ?? [], customMetricsHistory, now);
  const cpuSamples = withLivePoint(
    metricsHistory.map((s) => ({ t: s.sampled_at, v: s.cpu })),
    details?.process.cpu,
    now,
  );
  const memorySamples = withLivePoint(
    metricsHistory.map((s) => ({ t: s.sampled_at, v: s.memory })),
    details?.process.memory,
    now,
  );
  const hostCpuSamples = clipToWindow(
    hostSamples.filter((s) => s.cpu != null).map((s) => ({ t: s.sampled_at, v: s.cpu })),
    cpuSamples[0]?.t,
  );

  const cpuSeries = [
    { name: processName, color: 'var(--accent)', samples: cpuSamples },
    { name: 'Host CPU', color: 'var(--muted)', samples: hostCpuSamples, dashed: true },
  ];
  const memorySeries = [{ name: processName, color: 'var(--success)', samples: memorySamples }];
  const deployMarkers = (deploys ?? []).map((d) => ({ t: d.deployed_at, label: versionLabel(d) ?? 'Deploy' }));

  // Memory is labelled in one binary unit picked from the larger of the data
  // and the restart limit, so the ticks read 0 / 200 / 400 MB, not raw bytes.
  const limitBytes = parseMemorySize(memoryLimit);
  const memoryTop = Math.max(0, ...memorySamples.map((s) => s.v), limitBytes ?? 0);
  const memoryUnit = byteAxisUnit(memoryTop);
  const memoryMax = niceCeil(memoryTop / memoryUnit.unit) * memoryUnit.unit;

  /**
   * The "24 h peak" line of a series, or null without samples.
   *
   * @param {{ t: number, v: number }[]} samples
   * @param {(v: number) => string} format
   */
  const peakLine = (samples, format) => {
    const peak = findPeak(samples);
    return peak ? (
      <>
        {windowLabel} peak <span className="num">{format(peak.v)}</span> at {formatClock(peak.t)}
      </>
    ) : null;
  };

  return (
    <div className="metrics-panel fade-in">
      <section className="metrics-section" aria-labelledby="metrics-process">
        <div className="section-head">
          <h2 id="metrics-process" className="card-title">
            {several ? 'This app' : 'This process'}
          </h2>
          <span className="hint">
            {several && `CPU and memory are the sums over its ${instances.length} instances. `}
            {isMonitored ? `Sampled every 20 s, kept for ${windowLabel}.` : 'Live values only.'} Hover a chart for exact
            values.
          </span>
        </div>

        {!isMonitored && (
          <div className="metrics-notice">
            <p className="hint">History is not stored for this process, so these charts stay empty.</p>
            <button type="button" className="btn btn--sm" onClick={onEnableMonitoring}>
              Turn on monitoring
            </button>
          </div>
        )}

        <div className="metrics-grid">
          {several && <InstancesTable instances={instances} />}
          <ProcessChartCard
            id="metric-cpu"
            label="CPU"
            value={details ? `${details.process.cpu}%` : '--'}
            peak={peakLine(cpuSamples, pct)}
            series={cpuSeries}
          >
            <TimeSeriesChart
              series={cpuSeries}
              height={160}
              axisWidth={44}
              formatValue={pct}
              formatTick={(v) => `${v}%`}
              markers={deployMarkers}
              label={`CPU of ${processName} and of the host over the last ${windowLabel}`}
            />
          </ProcessChartCard>
          <ProcessChartCard
            id="metric-mem"
            label="Memory"
            value={details ? formatBytes(details.process.memory) : '--'}
            peak={peakLine(memorySamples, formatBytes)}
            series={memorySeries}
          >
            <TimeSeriesChart
              series={memorySeries}
              height={160}
              axisWidth={44}
              max={memoryMax}
              ticks={[0, memoryMax / 2, memoryMax]}
              formatValue={formatBytes}
              formatTick={(v) => `${v / memoryUnit.unit} ${memoryUnit.label}`}
              threshold={
                limitBytes ? { value: limitBytes, label: `PM2 restarts it above ${formatBytes(limitBytes)}` } : null
              }
              label={`Memory of ${processName} over the last ${windowLabel}${
                limitBytes ? `. PM2 restarts it above ${formatBytes(limitBytes)}` : ''
              }`}
            />
          </ProcessChartCard>
          {deploys && <DeployTimeline deploys={deploys} now={now} />}
        </div>
      </section>

      <section className="metrics-section" aria-labelledby="metrics-app">
        <div className="section-head">
          <h2 id="metrics-app" className="card-title">
            Application metrics
          </h2>
          <span className="hint">Reported by the process through tx2 or @pm2/io</span>
        </div>

        {appMetrics.length > 0 ? (
          <div className="metrics-grid metrics-grid--small">
            {appMetrics.map((metric) => {
              const format = (v) => formatMetricValue(v, metric.unit);
              const value = metric.current != null ? format(metric.current) : '--';
              return (
                <div className="chart-card chart-card--small" key={metric.name}>
                  <div className="chart-card-head">
                    <span className="chart-card-label">{metric.name}</span>
                    <span className="chart-card-value chart-card-value--small">{value}</span>
                  </div>
                  <TimeSeriesChart
                    series={[{ name: metric.name, color: 'var(--info)', samples: metric.samples }]}
                    height={56}
                    compact
                    formatValue={format}
                    label={`${metric.name} over the last ${windowLabel}`}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <p className="hint">
            {details
              ? 'This process reports no metrics. Register some with tx2.metric() or @pm2/io to chart them here.'
              : 'Waiting for the first reading.'}
          </p>
        )}
      </section>

      <p className="metrics-host-note">
        <Info size={14} />
        Host RAM and disk live on the Overview.
        <a
          href="#host"
          onClick={(e) => {
            e.preventDefault();
            onShowHost();
          }}
        >
          Open host metrics
        </a>
      </p>
    </div>
  );
}

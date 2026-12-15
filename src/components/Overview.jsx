/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React from 'react';
import TimeSeriesChart from './TimeSeriesChart.jsx';
import SystemProcesses from './SystemProcesses.jsx';
import { pressure } from './HostMetrics.jsx';
import { CheckCircle, Database, Warning, WarningCircle } from './Icon.jsx';
import { findPeak, formatClock } from '../services/chart.js';
import { formatBytesOf, formatShortDuration } from '../services/format.js';
import { formatUptime } from '../services/systemProcesses.js';

/**
 * Format a host percentage, rounded like the top bar readout.
 *
 * @param {number} v
 * @returns {string}
 */
const pct = (v) => `${Math.round(v)}%`;

/**
 * One host chart card: label and pressure tag, the current value with what it
 * means in absolute terms, the peak of the stored window, then the chart.
 *
 * The value itself is never coloured; the tag carries the pressure, using the
 * same thresholds as the top bar.
 *
 * @param {{
 *   label: string,
 *   color: string,
 *   samples: { t: number, v: number }[],
 *   current: number | null,
 *   sub: string,
 *   windowLabel: string,
 * }} props
 */
function HostCard({ label, color, samples, current, sub, windowLabel }) {
  const level = pressure(current);
  const peak = findPeak(samples);
  return (
    <div className="chart-card">
      <div className="chart-card-head">
        <span className="chart-card-label">{label}</span>
        {level !== 'normal' && (
          <span className={`tag ${level === 'critical' ? 'tag--critical' : 'tag--warning'}`}>
            <WarningCircle size={11} weight="fill" />
            {level === 'critical' ? 'Critical' : 'High'}
          </span>
        )}
      </div>
      <div className="chart-card-reading">
        <span className="chart-card-value">{current != null ? pct(current) : '--'}</span>
        <span className="hint">{sub}</span>
      </div>
      {peak && (
        <p className="chart-card-peak">
          {windowLabel} peak <span className="num">{pct(peak.v)}</span> at {formatClock(peak.t)}
        </p>
      )}
      <div className="chart-card-plot">
        <TimeSeriesChart
          series={[{ name: `Host ${label}`, color, samples }]}
          height={120}
          max={100}
          ticks={[0, 50, 100]}
          formatValue={pct}
          label={`Host ${label} over the last ${windowLabel}`}
        />
      </div>
    </div>
  );
}

/**
 * The home screen, labelled Host and shown while nothing is selected: what
 * needs attention, the host charts, then every process of the machine (not
 * only PM2's) like htop. PM2 processes are still listed only in the sidebar;
 * the table here links to them.
 *
 * @param {{
 *   processes: { status: string }[],
 *   offlineCount: number,
 *   attentionItems: ReturnType<typeof import('../services/attention.js').buildAttentionItems>,
 *   hostSamples: { sampled_at: number, cpu: number, ram: number, disk: number }[],
 *   hostCurrent: { cpu: number|null, ram: number|null, disk: number|null,
 *     ramUsed?: number|null, ramTotal?: number|null, diskUsed?: number|null, diskTotal?: number|null } | null,
 *   metricsRetentionMs?: number,
 *   onOpenLogs: (processKey: string) => void,
 *   onOpenDeployment: (deploymentId: string) => void,
 *   onShowHost: () => void,
 *   systemSnapshot: object|null,
 *   systemPaused: boolean,
 *   onToggleSystemPause: () => void,
 *   onSignalProcess: (proc: object, signal: 'SIGTERM'|'SIGKILL') => Promise<void>,
 *   firstRun: { path: string | null } | null,
 *   onKeepSqlite: () => void,
 *   onUsePostgres: () => void,
 * }} props - `firstRun` is set while the first-run card shows (SQLite, no
 *   choice made yet), with the file Hawkeye uses.
 *   `offlineCount` is the number of deployments without a PM2 process,
 *   counted as not running. `systemSnapshot` is the latest
 *   `system_processes` message, see SystemProcesses.
 */
export default function Overview({
  processes,
  offlineCount,
  attentionItems,
  hostSamples,
  hostCurrent,
  metricsRetentionMs = 24 * 60 * 60 * 1000,
  onOpenLogs,
  onOpenDeployment,
  onShowHost,
  systemSnapshot,
  systemPaused,
  onToggleSystemPause,
  onSignalProcess,
  firstRun = null,
  onKeepSqlite,
  onUsePostgres,
}) {
  const total = processes.length + offlineCount;
  const running = processes.filter((p) => String(p.status ?? '').toLowerCase() === 'online').length;
  const windowLabel = formatShortDuration(metricsRetentionMs);
  const machine = systemSnapshot?.summary ?? null;
  const latest = hostSamples.at(-1) ?? null;
  const series = (key) => hostSamples.map((s) => ({ t: s.sampled_at, v: s[key] })).filter((s) => s.v != null);
  const used = (usedKey, totalKey) =>
    hostCurrent?.[usedKey] != null && hostCurrent?.[totalKey] != null
      ? `${formatBytesOf(hostCurrent[usedKey], hostCurrent[totalKey])} used`
      : '';

  /**
   * Run the action of an attention row.
   *
   * @param {{ kind: string, processKey?: string, deploymentId?: string }} action
   */
  const act = (action) => {
    if (action.kind === 'logs') onOpenLogs(action.processKey);
    else if (action.kind === 'deployment') onOpenDeployment(action.deploymentId);
    else onShowHost();
  };

  return (
    <div className="overview fade-in">
      <div>
        <h1 className="overview-title">Host</h1>
        <p className="overview-sub">
          {machine && `${machine.hostname}, ${machine.cores} cores, up ${formatUptime(machine.uptime)}. `}
          {total} PM2 {total === 1 ? 'process' : 'processes'}, {running} running, {total - running} not running.
        </p>
      </div>

      {firstRun && (
        <section className="callout callout--row" aria-labelledby="first-run-title">
          <Database className="callout-icon" size={20} aria-hidden="true" />
          <div className="callout-body">
            <h2 id="first-run-title" className="callout-title">
              Where should Hawkeye keep its data?
            </h2>
            <p className="callout-text">
              Right now it uses SQLite{firstRun.path ? ' at ' : ''}
              {firstRun.path && <span className="num">{firstRun.path}</span>}. Nothing to run, fine for one server. If
              your other services already live in PostgreSQL, Hawkeye can migrate there. You can switch later in
              Settings, Database, both ways.
            </p>
            <div className="callout-actions">
              <button type="button" className="btn btn--primary btn--sm" onClick={onUsePostgres}>
                Use PostgreSQL
              </button>
              <button type="button" className="btn btn--sm" onClick={onKeepSqlite}>
                Keep SQLite
              </button>
            </div>
          </div>
        </section>
      )}

      <section className="card" aria-labelledby="attention-title">
        <div className="attention-head">
          <h2 id="attention-title" className="card-title">
            Needs attention
          </h2>
          {attentionItems.length > 0 && <span className="tag tag--critical num">{attentionItems.length}</span>}
        </div>
        <ul className="attention-list">
          {attentionItems.length === 0 ? (
            <li className="attention-row">
              <CheckCircle size={16} weight="fill" className="attention-icon" data-level="ok" aria-hidden="true" />
              <div className="attention-text">
                <p className="attention-title">Nothing needs attention</p>
                <p className="attention-detail">Stopped processes are not counted.</p>
              </div>
            </li>
          ) : (
            attentionItems.map((item) => (
              <li className="attention-row" key={item.key}>
                {item.level === 'critical' ? (
                  <WarningCircle
                    size={16}
                    weight="fill"
                    className="attention-icon"
                    data-level="critical"
                    aria-label="Critical"
                  />
                ) : (
                  <Warning
                    size={16}
                    weight="fill"
                    className="attention-icon"
                    data-level="warning"
                    aria-label="Warning"
                  />
                )}
                <div className="attention-text">
                  <p className="attention-title">{item.title}</p>
                  <p className="attention-detail">{item.detail}</p>
                </div>
                <button type="button" className="btn btn--sm btn--sunken" onClick={() => act(item.action)}>
                  {item.action.label}
                </button>
              </li>
            ))
          )}
        </ul>
      </section>

      <section id="host" className="overview-host" aria-labelledby="host-title">
        <div className="section-head">
          <h2 id="host-title" className="card-title">
            Usage
          </h2>
          <span className="hint">Sampled every 20 s, kept for {windowLabel}. Hover a chart for exact values.</span>
        </div>
        <div className="host-grid">
          <HostCard
            label="CPU"
            color="var(--accent)"
            samples={series('cpu')}
            current={hostCurrent?.cpu ?? latest?.cpu ?? null}
            sub="average across all cores"
            windowLabel={windowLabel}
          />
          <HostCard
            label="RAM"
            color="var(--success)"
            samples={series('ram')}
            current={hostCurrent?.ram ?? latest?.ram ?? null}
            sub={used('ramUsed', 'ramTotal')}
            windowLabel={windowLabel}
          />
          <HostCard
            label="Disk"
            color="var(--info)"
            samples={series('disk')}
            current={hostCurrent?.disk ?? latest?.disk ?? null}
            sub={used('diskUsed', 'diskTotal')}
            windowLabel={windowLabel}
          />
        </div>
      </section>

      <section className="overview-host" aria-labelledby="sysproc-title">
        <div className="section-head">
          <h2 id="sysproc-title" className="card-title">
            System processes
          </h2>
          <span className="hint">
            Every process on this machine, like htop. Refreshed every 2 s, nothing is stored.
          </span>
        </div>
        <SystemProcesses
          snapshot={systemSnapshot}
          paused={systemPaused}
          onTogglePause={onToggleSystemPause}
          onSignal={onSignalProcess}
          onOpenProcess={(pm2Name) => onOpenLogs(pm2Name)}
        />
      </section>
    </div>
  );
}

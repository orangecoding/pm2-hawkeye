/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useMemo, useState } from 'react';
import { formatBytes } from '../services/format.js';
import { deploymentKey, offlineStatus, versionLabel } from '../services/deployment.js';
import { SQL_EXPLORER_KEY } from '../services/views.js';
import { countInstances, instancesBadge } from '../services/instances.js';
import { Cpu, Database, GitBranch, List, MagnifyingGlass, Record } from './Icon.jsx';

/** Tag shown on a not-running process, by PM2 status. */
const STATUS_TAGS = {
  errored: { label: 'Errored', tone: 'critical' },
  error: { label: 'Errored', tone: 'critical' },
  stopped: { label: 'Stopped', tone: '' },
  stopping: { label: 'Stopping', tone: 'warning' },
  launching: { label: 'Starting', tone: 'warning' },
  'one-launch-status': { label: 'Starting', tone: 'warning' },
};

/** Tag and dot colour of a deployment without a PM2 process, by offline status. */
const OFFLINE_ROWS = {
  deploying: { label: 'Deploying', tone: 'accent', dot: 'deploying' },
  broken: { label: 'Deploy failed', tone: 'critical', dot: 'errored' },
  offline: { label: 'Not in PM2', tone: '', dot: 'stopped' },
};

/**
 * Sidebar row: state dot, name, for an app with several instances their
 * number (how many run, when not all do), for a deployed app its live
 * version, and on the right either the live CPU and memory (running, summed
 * over the instances) or a status tag (not running). One button with nothing
 * nested in it, so the whole row is one target.
 *
 * @param {{
 *   rowKey: number|string,
 *   name: string,
 *   dot: string,
 *   isRunning: boolean,
 *   isSelected: boolean,
 *   isDeployed: boolean,
 *   version?: string|null,
 *   instances?: { text: string, title: string, degraded: boolean } | null,
 *   meta?: { cpu: number|null, memory: number|null, isMonitored: boolean },
 *   tag?: { label: string, tone: string },
 *   onSelect: (key: number|string) => void,
 * }} props - `version` is the label of the deployed version, see versionLabel;
 *   `instances` the badge of instancesBadge.
 */
function Row({ rowKey, name, dot, isRunning, isSelected, isDeployed, version, instances, meta, tag, onSelect }) {
  return (
    <button
      type="button"
      className={`process-item${isSelected ? ' active' : ''}`}
      data-running={isRunning}
      aria-current={isSelected ? 'page' : undefined}
      onClick={() => onSelect(rowKey)}
    >
      <span className="status-dot" data-status={dot} />
      <span className="process-item-name">
        <span className="process-item-label">{name}</span>
        {instances && (
          <span
            className="process-item-instances"
            data-degraded={instances.degraded}
            title={instances.title}
            aria-label={instances.title}
          >
            {instances.text}
          </span>
        )}
        {isDeployed && (
          <span
            className="process-item-deployed"
            title={version ? `Deployed by Hawkeye, ${version}` : 'Deployed by Hawkeye'}
          >
            <GitBranch size={10} weight="bold" aria-label="Deployed by Hawkeye" />
            {version && <span className="process-item-version">{version}</span>}
          </span>
        )}
      </span>
      {meta && (
        <span className="process-item-meta">
          {meta.cpu != null && <span>{meta.cpu.toFixed(0)}%</span>}
          {meta.memory != null && <span>{formatBytes(meta.memory)}</span>}
          {meta.isMonitored && (
            <span className="process-item-rec" title="Monitored - logs and metrics are being stored">
              <Record size={9} weight="fill" />
            </span>
          )}
        </span>
      )}
      {tag && <span className={`tag${tag.tone ? ` tag--${tag.tone}` : ''}`}>{tag.label}</span>}
    </button>
  );
}

/**
 * Sidebar: the Host and SQL Explorer entries, then every process grouped into
 * Running and Not running. It is the only PM2 process list in the app.
 *
 * Collapsed (desktop only, see `.app-shell[data-sidebar='collapsed']`) it is
 * a rail of icons: the two entries and a button with the number of processes
 * that unfolds the sidebar again. The mobile drawer always shows it whole.
 *
 * Deployments that have no PM2 process (a first deploy that failed or is still
 * running, or a deployed app removed from PM2 by hand) are ordinary rows in
 * Not running. Selecting one opens its deployment page; the actions that used
 * to sit on these rows live there now, so picking a row never acts on it.
 *
 * A filter box appears once there are enough entries for scanning to be
 * slower than typing.
 *
 * @param {{
 *   processes: object[],
 *   selection: number|string|null,
 *   onSelect: (key: number|string|null) => void,
 *   deployedVersions?: Map<string, string|null>,
 *   offlineDeployments: object[],
 *   attentionCount: number,
 *   drawerOpen?: boolean,
 *   collapsed?: boolean,
 *   onExpand?: () => void,
 * }} props - `processes` has one item per app (all instances of a cluster
 *   app in one row). `selection` is null while the Host page shows, the PM2
 *   name of an app (or orphan), a `deployment:<id>` key for an offline
 *   deployment, or SQL_EXPLORER_KEY.
 *   `deployedVersions` maps the PM2 name of every app Hawkeye deployed to
 *   the label of its live version, null while it is unknown.
 */
export default function ProcessList({
  processes,
  selection,
  onSelect,
  deployedVersions = new Map(),
  offlineDeployments = [],
  attentionCount,
  drawerOpen = false,
  collapsed = false,
  onExpand,
}) {
  const [filter, setFilter] = useState('');
  const selectedStr = String(selection);
  const query = filter.trim().toLowerCase();
  const total = processes.length + offlineDeployments.length;

  const { running, notRunning } = useMemo(() => {
    const matches = (name) => !query || String(name).toLowerCase().includes(query);
    const rows = [
      ...processes.map((p) => {
        const status = String(p.status ?? '').toLowerCase();
        return {
          key: p.name,
          name: p.name,
          dot: status,
          isRunning: status === 'online',
          isDeployed: deployedVersions.has(p.name),
          version: deployedVersions.get(p.name) ?? null,
          instances: instancesBadge(countInstances(p)),
          meta: { cpu: p.cpu, memory: p.memory, isMonitored: p.isMonitored },
          tag: STATUS_TAGS[status] ?? {
            label: status ? status[0].toUpperCase() + status.slice(1) : 'Unknown',
            tone: '',
          },
        };
      }),
      ...offlineDeployments.map((d) => {
        const look = OFFLINE_ROWS[offlineStatus(d)];
        return {
          key: deploymentKey(d.id),
          name: d.pm2_name,
          dot: look.dot,
          isRunning: false,
          isDeployed: true,
          version: versionLabel(d.deploys?.[0]),
          tag: { label: look.label, tone: look.tone },
        };
      }),
    ].filter((row) => matches(row.name));
    return { running: rows.filter((r) => r.isRunning), notRunning: rows.filter((r) => !r.isRunning) };
  }, [processes, offlineDeployments, deployedVersions, query]);

  const runningCount = processes.filter((p) => String(p.status ?? '').toLowerCase() === 'online').length;
  const hasBroken =
    processes.some(
      (p) => STATUS_TAGS[String(p.status ?? '').toLowerCase()]?.tone === 'critical' || countInstances(p).errored > 0,
    ) || offlineDeployments.some((d) => offlineStatus(d) === 'broken');

  /**
   * Render one titled group of rows.
   *
   * @param {string} title
   * @param {object[]} rows
   */
  const group = (title, rows) =>
    rows.length > 0 && (
      <div className="process-group" role="group" aria-label={title}>
        <div className="process-group-head">
          <p className="section-label">{title}</p>
          <span className="process-group-count">{rows.length}</span>
        </div>
        {rows.map((row) => (
          <Row
            key={row.key}
            rowKey={row.key}
            name={row.name}
            dot={row.dot}
            isRunning={row.isRunning}
            isSelected={String(row.key) === selectedStr}
            isDeployed={row.isDeployed}
            version={row.version}
            instances={row.instances}
            meta={row.isRunning ? row.meta : undefined}
            tag={row.isRunning ? undefined : row.tag}
            onSelect={onSelect}
          />
        ))}
      </div>
    );

  return (
    <aside className="app-sidebar" data-open={drawerOpen}>
      <nav className="sidebar-nav" aria-label="Main">
        <button
          type="button"
          className={`sidebar-nav-item${selection == null ? ' active' : ''}`}
          aria-current={selection == null ? 'page' : undefined}
          aria-label="Host"
          title={collapsed ? 'Host' : undefined}
          onClick={() => onSelect(null)}
        >
          <Cpu size={15} />
          <span className="sidebar-nav-label">Host</span>
          {attentionCount > 0 && (
            <span
              className="sidebar-nav-badge"
              title={`${attentionCount} ${attentionCount === 1 ? 'item needs' : 'items need'} attention`}
            >
              {attentionCount}
            </span>
          )}
        </button>
        <button
          type="button"
          className={`sidebar-nav-item${selection === SQL_EXPLORER_KEY ? ' active' : ''}`}
          aria-current={selection === SQL_EXPLORER_KEY ? 'page' : undefined}
          aria-label="SQL Explorer"
          title={collapsed ? 'SQL Explorer' : undefined}
          onClick={() => onSelect(SQL_EXPLORER_KEY)}
        >
          <Database size={15} />
          <span className="sidebar-nav-label">SQL Explorer</span>
        </button>
      </nav>

      <button
        type="button"
        className="sidebar-rail-processes"
        aria-label={`Show the ${total} processes`}
        title={`Processes: ${runningCount} running, ${total - runningCount} not running`}
        onClick={onExpand}
      >
        <List size={15} />
        <span className="num">{total}</span>
        {hasBroken && <span className="sidebar-rail-dot" />}
      </button>

      <div className="sidebar-head">
        <div className="sidebar-head-row">
          <p className="section-label">Processes</p>
          <span className="process-group-count">{total}</span>
        </div>
        {total > 6 && (
          <label className="sidebar-search">
            <MagnifyingGlass className="sidebar-search-icon" size={13} weight="bold" />
            <input
              className="input"
              type="text"
              value={filter}
              placeholder="Filter processes"
              aria-label="Filter processes"
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>
        )}
      </div>

      <div className="process-list">
        {running.length + notRunning.length === 0 && (
          <p className="sidebar-empty">
            {total === 0 ? 'No PM2 processes found.' : `Nothing matches "${filter.trim()}".`}
          </p>
        )}

        {group('Running', running)}
        {group('Not running', notRunning)}
      </div>
    </aside>
  );
}

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useMemo, useState } from 'react';
import ConfirmButton from './ConfirmButton.jsx';
import { formatBytes } from '../services/format.js';
import {
  ROW_LIMIT,
  cpuLevel,
  filterAndSortProcesses,
  formatCpuTime,
  formatUptime,
  killQuestion,
  nextSort,
  processRowKey,
} from '../services/systemProcesses.js';
import { MagnifyingGlass, Pause, Play } from './Icon.jsx';

/** Sortable columns in table order; `null` key marks a column that does not sort. */
const COLUMNS = [
  { key: 'pid', label: 'PID', width: '7%', numeric: true },
  { key: 'user', label: 'User', width: '9%' },
  { key: 'cpu', label: 'CPU %', width: '11%', numeric: true },
  { key: 'mem', label: 'MEM %', width: '7%', numeric: true },
  { key: 'rss', label: 'RES', width: '7%', numeric: true },
  { key: null, label: 'S', width: '4%', title: 'State: R running, S sleeping, D waiting for disk, Z zombie' },
  { key: 'cpuTime', label: 'Time', width: '8%', numeric: true },
  { key: 'command', label: 'Command', width: '37%' },
];

/** Tag of a process Hawkeye knows, by kind. */
const KIND_TAGS = {
  self: { label: 'This dashboard', tone: 'accent' },
  'pm2-daemon': { label: 'PM2 daemon', tone: 'warning' },
};

/**
 * One process row. The Kill button asks first, with SIGTERM (ask the
 * process to end) and SIGKILL (end it at once) as the two answers.
 *
 * @param {{
 *   proc: object,
 *   sent: string|undefined,
 *   ownUser: string,
 *   onSignal: (proc: object, signal: 'SIGTERM'|'SIGKILL') => Promise<void>,
 *   onOpenProcess: (pm2Name: string) => void,
 * }} props - `sent` is the signal sent to this process from this page, if any.
 */
function ProcessRow({ proc, sent, ownUser, onSignal, onOpenProcess }) {
  const level = cpuLevel(proc.cpu);
  const tag = KIND_TAGS[proc.kind];
  return (
    <tr className="sysproc-row" data-sent={Boolean(sent)}>
      <td className="num sysproc-dim">{proc.pid}</td>
      <td className={proc.user === ownUser ? '' : 'sysproc-dim'}>{proc.user}</td>
      <td>
        <span className="sysproc-cpu">
          <span className="num" data-level={level}>
            {proc.cpu.toFixed(1)}
          </span>
          <span className="sysproc-bar" aria-hidden="true">
            <span data-level={level} style={{ width: `${Math.min(100, proc.cpu)}%` }} />
          </span>
        </span>
      </td>
      <td className="num sysproc-right sysproc-dim">{proc.mem.toFixed(1)}</td>
      <td className="num sysproc-right sysproc-dim">{formatBytes(proc.rss)}</td>
      <td className="num" data-state={proc.state}>
        {proc.state}
      </td>
      <td className="num sysproc-muted">{formatCpuTime(proc.cpuTime)}</td>
      <td>
        <span className="sysproc-command">
          {proc.kind === 'pm2' && proc.pm2 && (
            <button
              type="button"
              className="tag sysproc-tag-link"
              title={`Open ${proc.pm2.name}`}
              onClick={() => onOpenProcess(proc.pm2.name)}
            >
              PM2 · {proc.pm2.name}
            </button>
          )}
          {tag && <span className={`tag tag--${tag.tone}`}>{tag.label}</span>}
          <span className="sysproc-command-text" title={proc.command}>
            {proc.command}
          </span>
        </span>
      </td>
      <td className="sysproc-action">
        {sent ? (
          <span className="tag tag--mono">{sent.replace('SIG', '')} sent</span>
        ) : (
          <ConfirmButton
            label="Kill"
            question={killQuestion(proc)}
            variant="danger"
            size="sm"
            className="sysproc-kill"
            disabled={!proc.canSignal}
            title={
              proc.canSignal
                ? `Send a signal to PID ${proc.pid}`
                : `Owned by ${proc.user}. Hawkeye runs as ${ownUser} and may not signal it.`
            }
            choices={[
              { label: 'SIGTERM', onConfirm: () => onSignal(proc, 'SIGTERM') },
              { label: 'SIGKILL', danger: true, onConfirm: () => onSignal(proc, 'SIGKILL') },
            ]}
          />
        )}
      </td>
    </tr>
  );
}

/**
 * Every process of the machine, like htop: a summary line, filter and owner
 * switch, then a table that sorts by any column. The values are live and
 * never stored. Pause holds the list still, so a row does not move away
 * while the user aims at its Kill button.
 *
 * @param {{
 *   snapshot: { supported: boolean, processes: object[], summary: object|null, sampledAt: number } | null,
 *   paused: boolean,
 *   onTogglePause: () => void,
 *   onSignal: (proc: object, signal: 'SIGTERM'|'SIGKILL') => Promise<void>,
 *   onOpenProcess: (pm2Name: string) => void,
 * }} props - `snapshot` is null until the first list arrived. `onSignal`
 *   resolves once the signal was sent and rejects when it was refused.
 */
export default function SystemProcesses({ snapshot, paused, onTogglePause, onSignal, onOpenProcess }) {
  const [query, setQuery] = useState('');
  const [onlyOwn, setOnlyOwn] = useState(false);
  const [order, setOrder] = useState({ sort: 'cpu', dir: -1 });
  const [showAll, setShowAll] = useState(false);
  /** Signals sent from this page, by row key, so the row says so until it is gone. */
  const [sent, setSent] = useState({});

  const summary = snapshot?.summary ?? null;
  const ownUser = summary?.user ?? '';
  const rows = useMemo(
    () =>
      filterAndSortProcesses(snapshot?.processes ?? [], {
        query,
        onlyUser: onlyOwn ? ownUser : null,
        ...order,
      }),
    [snapshot, query, onlyOwn, ownUser, order],
  );
  const shown = showAll ? rows : rows.slice(0, ROW_LIMIT);

  /**
   * Send a signal and remember it for the row.
   *
   * @param {object} proc
   * @param {'SIGTERM'|'SIGKILL'} sig
   */
  const signal = async (proc, sig) => {
    await onSignal(proc, sig);
    setSent((prev) => ({ ...prev, [processRowKey(proc)]: sig }));
  };

  if (snapshot && !snapshot.supported) {
    return (
      <div className="card">
        <p className="empty-note">Listing the processes of the machine is not supported on Windows.</p>
      </div>
    );
  }

  return (
    <div className="card sysproc">
      <div className="sysproc-summary">
        {summary ? (
          <>
            <span>
              Tasks <b className="num">{summary.tasks}</b>, <b className="num">{summary.running}</b> running
            </span>
            <span>
              Load average <b className="num">{summary.load[0].toFixed(2)}</b>{' '}
              <span className="num">
                {summary.load[1].toFixed(2)} {summary.load[2].toFixed(2)}
              </span>
            </span>
            <span>
              Uptime <b className="num">{formatUptime(summary.uptime)}</b>
            </span>
          </>
        ) : (
          <span>Loading the processes…</span>
        )}
        <span className="sysproc-spacer" />
        <span className="sysproc-live" data-paused={paused}>
          <span className="conn-dot" />
          {paused ? 'Paused' : 'Live'}
        </span>
        <button type="button" className="btn btn--sm btn--sunken" aria-pressed={paused} onClick={onTogglePause}>
          {paused ? <Play size={12} weight="fill" /> : <Pause size={12} weight="fill" />}
          {paused ? 'Resume' : 'Pause'}
        </button>
      </div>

      <div className="sysproc-toolbar">
        <label className="sysproc-search">
          <MagnifyingGlass className="sysproc-search-icon" size={13} weight="bold" />
          <input
            className="input"
            type="text"
            value={query}
            placeholder="Filter by command, user or PID"
            aria-label="Filter system processes"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {ownUser && (
          <div className="segmented" role="group" aria-label="Owner">
            <button type="button" className="segmented-item" aria-pressed={!onlyOwn} onClick={() => setOnlyOwn(false)}>
              All users
            </button>
            <button type="button" className="segmented-item" aria-pressed={onlyOwn} onClick={() => setOnlyOwn(true)}>
              Only {ownUser}
            </button>
          </div>
        )}
        <span className="sysproc-spacer" />
        <span className="hint">
          Showing <span className="num">{shown.length}</span> of <span className="num">{rows.length}</span>
        </span>
      </div>

      <div className="sysproc-scroll">
        <table className="sysproc-table">
          <thead>
            <tr>
              {COLUMNS.map((col) => {
                const active = col.key && order.sort === col.key;
                return (
                  <th
                    key={col.label}
                    scope="col"
                    style={{ width: col.width }}
                    className={col.numeric && col.key !== 'pid' ? 'sysproc-right' : ''}
                    aria-sort={active ? (order.dir < 0 ? 'descending' : 'ascending') : undefined}
                  >
                    {col.key ? (
                      <button type="button" onClick={() => setOrder((prev) => nextSort(prev, col.key))}>
                        {col.label}
                        {active && <span aria-hidden="true">{order.dir < 0 ? '↓' : '↑'}</span>}
                      </button>
                    ) : (
                      <span title={col.title}>{col.label}</span>
                    )}
                  </th>
                );
              })}
              <th scope="col" style={{ width: '10%' }}>
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((proc) => (
              <ProcessRow
                key={processRowKey(proc)}
                proc={proc}
                sent={sent[processRowKey(proc)]}
                ownUser={ownUser}
                onSignal={signal}
                onOpenProcess={onOpenProcess}
              />
            ))}
          </tbody>
        </table>
        {snapshot && rows.length === 0 && <p className="empty-note">No process matches the filter.</p>}
      </div>

      <div className="sysproc-foot">
        <p className="hint">
          {summary?.uid === 0
            ? 'Hawkeye runs as root and may signal every process.'
            : `Hawkeye runs as ${ownUser || 'its own user'} and may signal only that user's processes.`}
        </p>
        {rows.length > ROW_LIMIT && (
          <button type="button" className="btn btn--sm btn--quiet" onClick={() => setShowAll((v) => !v)}>
            {showAll ? `Show the first ${ROW_LIMIT}` : `Show all ${rows.length}`}
          </button>
        )}
      </div>
    </div>
  );
}

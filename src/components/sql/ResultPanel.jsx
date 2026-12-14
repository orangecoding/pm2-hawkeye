/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useState } from 'react';
import { copyText } from '../../services/clipboard.js';
import { isNumericType, toCsv, toTsv } from '../../services/sql.js';
import { CircleNotch, Copy, DownloadSimple, Warning, WarningCircle } from '../Icon.jsx';
import PasswordPrompt from './PasswordPrompt.jsx';

/**
 * The cells of one result row.
 *
 * @param {{ row: unknown[], numeric: boolean[], index: number }} props
 */
function ResultRow({ row, numeric, index }) {
  return (
    <tr>
      <td className="sql-grid-index num">{index + 1}</td>
      {row.map((value, i) =>
        value === null ? (
          <td key={i} className="sql-grid-null">
            NULL
          </td>
        ) : (
          <td key={i} className={numeric[i] ? 'num sql-grid-number' : undefined} title={String(value)}>
            {String(value)}
          </td>
        ),
      )}
    </tr>
  );
}

/**
 * Lines of the Messages view for a finished run.
 *
 * @param {object} result
 * @returns {string[]}
 */
function messageLines(result) {
  if (!result) return [];
  if (result.status === 'error') {
    return [
      result.error,
      result.detail && `Detail: ${result.detail}`,
      result.hint && `Hint: ${result.hint}`,
      result.position && `At character ${result.position} of the statement.`,
    ].filter(Boolean);
  }
  if (result.status !== 'ok') return [];
  const lines = [`${result.command || 'Statement'} finished in ${result.durationMs} ms.`];
  if (result.affected != null) lines.push(`${result.affected} ${result.affected === 1 ? 'row' : 'rows'} changed.`);
  if (result.columns.length > 0) {
    lines.push(
      `${result.rows.length} ${result.rows.length === 1 ? 'row' : 'rows'} returned${result.truncated ? ', more exist' : ''}.`,
    );
  }
  return lines;
}

/**
 * The lower half of a query tab: the rows of the last run, or what the
 * database said. Two questions the server raises on its own appear here
 * instead of a result: a statement that changes data waits for a yes, and a
 * connection without a kept password asks for it.
 *
 * @param {{
 *   run: { running: boolean, result: object|null, sql: string, connectionName: string, at: number } | undefined,
 *   onConfirmWrite: () => void,
 *   onDismiss: () => void,
 *   onPassword: (password: string) => void,
 * }} props - `run` is the state of the tab's last run.
 */
export default function ResultPanel({ run, onConfirmWrite, onDismiss, onPassword }) {
  const [view, setView] = useState('results');
  const [copied, setCopied] = useState(false);
  const result = run?.result ?? null;
  const hasRows = result?.status === 'ok' && result.columns.length > 0;

  // A run without rows (an error, an UPDATE) is best read as messages.
  useEffect(() => {
    if (result) setView(result.status === 'ok' && result.columns.length > 0 ? 'results' : 'messages');
  }, [result]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const exportCsv = () => {
    const blob = new Blob([toCsv(result.columns, result.rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'result.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  let body;
  if (run?.running) {
    body = (
      <p className="sql-result-note">
        <CircleNotch size={14} className="spin" /> Running on {run.connectionName}…
      </p>
    );
  } else if (!result) {
    body = <p className="sql-result-note">Run a statement to see its result here.</p>;
  } else if (result.status === 'confirm') {
    body = (
      <div className="sql-callout" role="alert">
        <Warning size={16} weight="fill" className="sql-callout-icon" />
        <div className="sql-callout-text">
          <p className="sql-callout-title">
            This {result.command || 'statement'} changes data on {run.connectionName}.
          </p>
          <p className="hint">Nothing has run yet. Run it only if you mean to change the data.</p>
        </div>
        <button type="button" className="btn btn--sm btn--quiet" onClick={onDismiss}>
          Cancel
        </button>
        <button type="button" className="btn btn--sm btn--danger" onClick={onConfirmWrite}>
          Run it
        </button>
      </div>
    );
  } else if (result.status === 'password') {
    body = (
      <div className="sql-callout">
        <PasswordPrompt
          label={`Password for ${run.connectionName}`}
          error={result.error}
          submitLabel="Connect and run"
          onSubmit={onPassword}
        />
      </div>
    );
  } else if (view === 'results' && hasRows) {
    const numeric = result.columns.map((c) => isNumericType(c.type));
    body = (
      <div className="sql-grid-scroll">
        <table className="sql-grid">
          <thead>
            <tr>
              <th scope="col" className="sql-grid-index">
                <span className="visually-hidden">Row</span>
              </th>
              {result.columns.map((column, i) => (
                <th key={`${column.name}-${i}`} scope="col" className={numeric[i] ? 'sql-grid-number' : undefined}>
                  <span className="sql-grid-name">{column.name}</span>
                  {column.type && <span className="sql-grid-type">{column.type}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, index) => (
              <ResultRow key={index} row={row} numeric={numeric} index={index} />
            ))}
          </tbody>
        </table>
        {result.rows.length === 0 && <p className="sql-result-note">No rows.</p>}
      </div>
    );
  } else {
    body = (
      <div className="sql-messages" data-error={result.status === 'error'}>
        {result.status === 'error' && <WarningCircle size={15} weight="fill" className="sql-messages-icon" />}
        <div>
          {messageLines(result).map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      </div>
    );
  }

  return (
    <section className="sql-result" aria-label="Result">
      <div className="sql-result-head">
        <div className="sql-result-tabs" role="tablist" aria-label="Result view">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'results'}
            className="sql-result-tab"
            onClick={() => setView('results')}
          >
            Results
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'messages'}
            className="sql-result-tab"
            onClick={() => setView('messages')}
          >
            Messages
          </button>
        </div>
        {result?.status === 'ok' && (
          <span className="hint">
            {hasRows ? (
              <>
                <span className="num">{result.rows.length}</span> {result.rows.length === 1 ? 'row' : 'rows'}
                {result.truncated && ' (limit reached)'} in <span className="num">{result.durationMs} ms</span>
              </>
            ) : (
              <>
                {result.command} in <span className="num">{result.durationMs} ms</span>
              </>
            )}
          </span>
        )}
        <span className="sql-spacer" />
        {hasRows && (
          <>
            <button
              type="button"
              className="btn btn--sm btn--quiet"
              onClick={() => copyText(toTsv(result.columns, result.rows)).then(() => setCopied(true))}
            >
              <Copy size={13} />
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button type="button" className="btn btn--sm btn--quiet" onClick={exportCsv}>
              <DownloadSimple size={13} />
              Export CSV
            </button>
          </>
        )}
      </div>
      <div className="sql-result-body">{body}</div>
    </section>
  );
}

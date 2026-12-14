/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { copyText } from '../../services/clipboard.js';
import { cellEditProblem, isNumericType, toCsv, toTsv } from '../../services/sql.js';
import { CircleNotch, Copy, DownloadSimple, Warning, WarningCircle } from '../Icon.jsx';
import PasswordPrompt from './PasswordPrompt.jsx';

/** How long a notice in the result head stays. */
const NOTICE_MS = 6000;

/** Height a cell editor grows to before it scrolls, in pixels. */
const EDITOR_MAX_HEIGHT = 200;

/**
 * The editor of one cell, in place of the cell. Enter saves, Shift+Enter
 * adds a line, Escape cancels. A save that the server refuses (a value that
 * does not fit the column, invalid JSON, a cell changed meanwhile) keeps the
 * editor open with the reason. Leaving the field writes nothing.
 *
 * @param {{ value: unknown, label: string, onSave: (value: string) => Promise<string|null>,
 *   onCancel: () => void }} props - `onSave` resolves to what went wrong, or null.
 */
function CellEditor({ value, label, onSave, onCancel }) {
  const initial = value === null ? '' : String(value);
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // Grow with the text, wrapped lines included.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, EDITOR_MAX_HEIGHT)}px`;
  }, [draft]);

  const save = async () => {
    // Nothing typed: a NULL cell must not turn into an empty text.
    if (draft === initial) {
      onCancel();
      return;
    }
    setSaving(true);
    setError('');
    const problem = await onSave(draft);
    // After a save that worked the editor is gone.
    if (problem) {
      setSaving(false);
      setError(problem);
      inputRef.current?.focus();
    }
  };

  const onKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) save();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    <td className="sql-grid-edit">
      <textarea
        ref={inputRef}
        className="sql-cell-input"
        value={draft}
        rows={1}
        readOnly={saving}
        spellCheck={false}
        aria-label={label}
        aria-invalid={Boolean(error)}
        onChange={(event) => {
          setDraft(event.target.value);
          setError('');
        }}
        onKeyDown={onKeyDown}
      />
      {error ? (
        <p className="sql-cell-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="sql-cell-hint">{saving ? 'Saving…' : 'Enter saves, Shift+Enter adds a line, Esc cancels'}</p>
      )}
    </td>
  );
}

/**
 * The cells of one result row; one of them may be open in an editor.
 *
 * @param {{ row: unknown[], numeric: boolean[], index: number, editColumn: number|null,
 *   columnNames: string[], onEdit: (row: number, column: number) => void,
 *   onSave: (value: string) => Promise<string|null>, onCancel: () => void }} props
 */
function ResultRow({ row, numeric, index, editColumn, columnNames, onEdit, onSave, onCancel }) {
  return (
    <tr>
      <td className="sql-grid-index num">{index + 1}</td>
      {row.map((value, i) => {
        if (i === editColumn) {
          return (
            <CellEditor
              key={i}
              value={value}
              label={`${columnNames[i]} of row ${index + 1}`}
              onSave={onSave}
              onCancel={onCancel}
            />
          );
        }
        return value === null ? (
          <td key={i} className="sql-grid-null" onDoubleClick={() => onEdit(index, i)}>
            NULL
          </td>
        ) : (
          <td
            key={i}
            className={numeric[i] ? 'num sql-grid-number' : undefined}
            title={String(value)}
            onDoubleClick={() => onEdit(index, i)}
          >
            {String(value)}
          </td>
        );
      })}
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
 * A double-click opens a cell in an editor when the result is editable (one
 * table, its primary key in the result) and the connection is not read only;
 * otherwise the head says why not.
 *
 * @param {{
 *   run: { running: boolean, result: object|null, sql: string, connectionName: string, at: number } | undefined,
 *   readOnly: boolean,
 *   onConfirmWrite: () => void,
 *   onDismiss: () => void,
 *   onPassword: (password: string) => void,
 *   onEditCell: (row: number, column: number, value: string) => Promise<string|null>,
 * }} props - `run` is the state of the tab's last run, `readOnly` that of its connection.
 *   `onEditCell` resolves to what went wrong, or null once the cell changed.
 */
export default function ResultPanel({ run, readOnly, onConfirmWrite, onDismiss, onPassword, onEditCell }) {
  const [view, setView] = useState('results');
  const [copied, setCopied] = useState(false);
  /** @type {[{ row: number, column: number } | null, Function]} */
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState('');
  const result = run?.result ?? null;
  const hasRows = result?.status === 'ok' && result.columns.length > 0;
  const canEdit = hasRows && Boolean(result.editable) && !readOnly;

  // A run without rows (an error, an UPDATE) is best read as messages.
  useEffect(() => {
    if (result) setView(result.status === 'ok' && result.columns.length > 0 ? 'results' : 'messages');
  }, [result]);

  // A new run, or another tab, closes the editor.
  useEffect(() => {
    setEditing(null);
    setNotice('');
  }, [run?.at, run?.running]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  /**
   * Open a cell in the editor, or say why it cannot be edited.
   *
   * @param {number} row
   * @param {number} column
   */
  const startEdit = (row, column) => {
    const problem = cellEditProblem(result, column, readOnly);
    setNotice(problem ?? '');
    setEditing(problem ? null : { row, column });
  };

  /**
   * Save the open cell; close the editor once it worked.
   *
   * @param {string} value
   * @returns {Promise<string|null>}
   */
  const saveEdit = async (value) => {
    const problem = await onEditCell(editing.row, editing.column, value);
    if (!problem) setEditing(null);
    return problem;
  };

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
    const columnNames = result.columns.map((c) => c.name);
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
              <ResultRow
                key={index}
                row={row}
                numeric={numeric}
                index={index}
                editColumn={editing?.row === index ? editing.column : null}
                columnNames={columnNames}
                onEdit={startEdit}
                onSave={saveEdit}
                onCancel={() => setEditing(null)}
              />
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
                {canEdit && !notice && ', double-click a cell to edit it'}
              </>
            ) : (
              <>
                {result.command} in <span className="num">{result.durationMs} ms</span>
              </>
            )}
          </span>
        )}
        {notice && (
          <span className="hint sql-result-notice" role="status">
            {notice}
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

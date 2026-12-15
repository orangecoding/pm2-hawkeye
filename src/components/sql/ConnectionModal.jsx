/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useId, useRef, useState } from 'react';
import ConfirmButton from '../ConfirmButton.jsx';
import { Toggle } from '../settings/SettingsControls.jsx';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { useDialogFocus } from '../../services/dialog.js';
import { formatBytes, formatAgo } from '../../services/format.js';
import { buildPostgresUrl, parsePostgresUrl } from '../../services/sql.js';
import { ArrowUp, CheckCircle, Database, File, Folder, WarningCircle, X } from '../Icon.jsx';

/** Labels of the SSL modes. */
const SSL_MODES = [
  { value: 'disable', label: 'Off' },
  { value: 'require', label: 'Require (encrypted, certificate not checked)' },
  { value: 'verify-full', label: 'Verify full (encrypted, certificate checked)' },
];

/** Labels of the password modes. */
const REMEMBER_MODES = [
  { value: 'always', label: 'Always' },
  { value: 'restart', label: 'Until Hawkeye restarts' },
  { value: 'never', label: 'Never, ask each time' },
];

/**
 * A labelled form field.
 *
 * @param {{ label: string, hint?: string, children: React.ReactElement, className?: string }} props
 */
function Field({ label, hint, children, className = '' }) {
  const id = useId();
  return (
    <div className={`field ${className}`}>
      <label htmlFor={id}>{label}</label>
      {React.cloneElement(children, { id })}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

/**
 * The fields of the form for a stored connection, or the defaults.
 *
 * @param {object|null} connection
 */
function initialForm(connection) {
  return {
    type: connection?.type ?? 'postgres',
    name: connection?.name ?? '',
    readOnly: connection?.readOnly ?? true,
    host: connection?.host ?? 'localhost',
    port: String(connection?.port ?? 5432),
    user: connection?.user ?? '',
    database: connection?.database ?? 'postgres',
    ssl: connection?.ssl ?? 'disable',
    rememberPassword: connection?.rememberPassword ?? 'always',
    password: '',
    path: connection?.path ?? '',
  };
}

/**
 * The name used when the user leaves the name empty.
 *
 * @param {object} form
 * @returns {string}
 */
function derivedName(form) {
  if (form.type === 'sqlite') return form.path.split('/').filter(Boolean).pop() ?? '';
  return form.host ? `${form.database || 'postgres'} on ${form.host}` : '';
}

/**
 * Folders and SQLite files of the server, for picking a file without
 * typing its path.
 *
 * @param {{ onPick: (path: string) => void, start: string }} props - `start`
 *   is the folder to open first; empty opens the deploy folder.
 */
function FileBrowser({ onPick, start }) {
  const [listing, setListing] = useState(null);
  const [error, setError] = useState('');

  const open = (dir) => {
    setError('');
    fetchJson(`/api/sql/browse${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`)
      .then(setListing)
      .catch((loadError) => setError(loadError.message));
  };

  // Opens once, at the folder of the current path.
  useEffect(() => {
    open(start);
  }, []);

  return (
    <div className="sql-browser">
      <div className="sql-browser-head">
        <button
          type="button"
          className="btn btn--icon btn--sm"
          aria-label="Parent folder"
          disabled={!listing?.parent}
          onClick={() => open(listing.parent)}
        >
          <ArrowUp size={13} />
        </button>
        {/* The span runs right to left so a long path is cut at its start;
            bdi keeps the path itself left to right. */}
        <span className="sql-browser-dir" title={listing?.dir}>
          <bdi>{listing?.dir ?? 'Loading…'}</bdi>
        </span>
      </div>
      {error && <p className="sql-browser-error">{error}</p>}
      <ul className="sql-browser-list">
        {listing?.entries.map((entry) => (
          <li key={entry.path}>
            <button
              type="button"
              className="sql-browser-item"
              onClick={() => (entry.kind === 'dir' ? open(entry.path) : onPick(entry.path))}
            >
              {entry.kind === 'dir' ? <Folder size={13} /> : <File size={13} className="sql-browser-db" />}
              <span className="sql-browser-name">{entry.name}</span>
              {entry.kind === 'sqlite' && <span className="num hint">{formatBytes(entry.size)}</span>}
            </button>
          </li>
        ))}
        {listing && listing.entries.length === 0 && (
          <li className="hint sql-browser-empty">No folders or SQLite files here.</li>
        )}
      </ul>
      {listing?.truncated && <p className="hint sql-browser-empty">Only the first 1000 entries are listed.</p>}
    </div>
  );
}

/**
 * Create or edit a connection of the SQL Explorer: PostgreSQL through its
 * fields or a URL, or a SQLite file on this machine picked from the files of
 * the deployments, from a folder browser or by its path. Test connection
 * tries the fields without saving them.
 *
 * @param {{
 *   connection: object|null,
 *   onClose: () => void,
 *   onSaved: (connection: object) => void,
 *   onDeleted: (id: string) => void,
 *   onCsrfRefresh: () => Promise<string>,
 * }} props - `connection` is null for a new one.
 */
export default function ConnectionModal({ connection, onClose, onSaved, onDeleted, onCsrfRefresh }) {
  const isEdit = Boolean(connection);
  const [form, setForm] = useState(() => initialForm(connection));
  const [mode, setMode] = useState('fields');
  const [url, setUrl] = useState('');
  const [suggestions, setSuggestions] = useState(null);
  const [browsing, setBrowsing] = useState(false);
  const [test, setTest] = useState(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const modalRef = useRef(null);
  const titleId = useId();
  useDialogFocus(modalRef, onClose);

  const set = (patch) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setTest(null);
  };

  useEffect(() => {
    if (form.type !== 'sqlite' || suggestions) return;
    fetchJson('/api/sql/sqlite-files')
      .then((payload) => setSuggestions(payload.files ?? []))
      .catch(() => setSuggestions([]));
  }, [form.type, suggestions]);

  const parsedUrl = mode === 'url' && url.trim() ? parsePostgresUrl(url) : null;

  /** The request body for the current form, the URL read into fields. */
  const body = () => {
    const fields = mode === 'url' && parsedUrl ? { ...form, ...parsedUrl, port: String(parsedUrl.port) } : form;
    const name = fields.name.trim() || derivedName(fields);
    const common = { name, type: fields.type, readOnly: fields.readOnly };
    if (fields.type === 'sqlite') return { ...common, path: fields.path.trim() };
    const payload = {
      ...common,
      host: fields.host.trim(),
      port: Number(fields.port),
      user: fields.user.trim(),
      database: fields.database.trim(),
      ssl: fields.ssl,
      rememberPassword: fields.rememberPassword,
    };
    // An empty password field keeps the stored password of an edited connection.
    if (fields.password) payload.password = fields.password;
    return payload;
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      const payload = await fetchWithCsrf('/api/sql/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body(), ...(isEdit ? { id: connection.id } : {}) }),
        onCsrfRefresh,
      });
      setTest(payload.result);
    } catch (testError) {
      setTest({ status: 'error', error: testError.message });
    } finally {
      setTesting(false);
    }
  };

  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const payload = await fetchWithCsrf(isEdit ? `/api/sql/connections/${connection.id}` : '/api/sql/connections', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body()),
        onCsrfRefresh,
      });
      onSaved(payload.connection);
    } catch (saveError) {
      setError(saveError.message);
      setSaving(false);
    }
  };

  const forgetPassword = async () => {
    try {
      const payload = await fetchWithCsrf(`/api/sql/connections/${connection.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body(), password: null }),
        onCsrfRefresh,
      });
      onSaved(payload.connection);
    } catch (forgetError) {
      setError(forgetError.message);
    }
  };

  const remove = async () => {
    try {
      await fetchWithCsrf(`/api/sql/connections/${connection.id}`, { method: 'DELETE', onCsrfRefresh });
      onDeleted(connection.id);
    } catch (deleteError) {
      setError(deleteError.message);
    }
  };

  const isPg = form.type === 'postgres';
  const pickPath = (path) => {
    set({ path });
    setBrowsing(false);
  };

  return (
    // Closes on Escape or a button, never on a click next to it.
    <div className="overlay overlay--top" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div ref={modalRef} className="modal modal--sql" tabIndex={-1}>
        <div className="modal-header modal-header--stacked">
          <div className="modal-heading">
            <h2 id={titleId} className="modal-title">
              {isEdit ? `Edit ${connection.name}` : 'New connection'}
            </h2>
            <p className="hint">Shows up in the SQL Explorer for everyone who signs in to this Hawkeye.</p>
          </div>
          <button type="button" className="btn btn--icon" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <form id="sql-connection-form" className="sql-form" onSubmit={save}>
          <div className="sql-type-picker" role="radiogroup" aria-label="Database type">
            <button
              type="button"
              role="radio"
              aria-checked={isPg}
              className="sql-type-option"
              onClick={() => set({ type: 'postgres' })}
            >
              <Database size={20} className="sql-type-icon" data-type="postgres" />
              <span>
                <span className="sql-type-name">PostgreSQL</span>
                <span className="hint">A server, here or elsewhere</span>
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!isPg}
              className="sql-type-option"
              onClick={() => set({ type: 'sqlite' })}
            >
              <File size={20} className="sql-type-icon" />
              <span>
                <span className="sql-type-name">SQLite</span>
                <span className="hint">A file on this machine</span>
              </span>
            </button>
          </div>

          <Field
            label="Name"
            hint={
              derivedName(form)
                ? `Left empty it is called "${derivedName(form)}".`
                : `Left empty it is named after the ${form.type === 'sqlite' ? 'file' : 'database and host'}.`
            }
          >
            <input
              className="input"
              type="text"
              value={form.name}
              maxLength={80}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>

          {isPg ? (
            <>
              <div className="sql-form-row">
                <span className="sql-form-label">Connect with</span>
                <div className="segmented" role="group" aria-label="Connect with">
                  <button
                    type="button"
                    className="segmented-item"
                    aria-pressed={mode === 'fields'}
                    onClick={() => setMode('fields')}
                  >
                    Fields
                  </button>
                  <button
                    type="button"
                    className="segmented-item"
                    aria-pressed={mode === 'url'}
                    onClick={() => setMode('url')}
                  >
                    URL
                  </button>
                </div>
              </div>

              {mode === 'url' ? (
                <Field
                  label="URL"
                  hint={
                    url.trim() && !parsedUrl
                      ? 'Not a PostgreSQL URL. It starts with postgresql://, and a % in it is written %25.'
                      : 'Read into the fields: host, port, user, password, database and sslmode.'
                  }
                >
                  <input
                    className="input sql-mono"
                    type="text"
                    value={url}
                    autoComplete="off"
                    placeholder="postgresql://user:password@localhost:5432/postgres"
                    onChange={(e) => {
                      setUrl(e.target.value);
                      setTest(null);
                    }}
                  />
                </Field>
              ) : (
                <>
                  <div className="sql-form-grid sql-form-grid--host">
                    <Field label="Host">
                      <input
                        className="input sql-mono"
                        type="text"
                        value={form.host}
                        onChange={(e) => set({ host: e.target.value })}
                      />
                    </Field>
                    <Field label="Port">
                      <input
                        className="input sql-mono"
                        type="number"
                        min={1}
                        max={65535}
                        value={form.port}
                        onChange={(e) => set({ port: e.target.value })}
                      />
                    </Field>
                  </div>
                  <div className="sql-form-grid">
                    <Field label="User">
                      <input
                        className="input sql-mono"
                        type="text"
                        value={form.user}
                        onChange={(e) => set({ user: e.target.value })}
                      />
                    </Field>
                    <Field label="Database">
                      <input
                        className="input sql-mono"
                        type="text"
                        value={form.database}
                        onChange={(e) => set({ database: e.target.value })}
                      />
                    </Field>
                  </div>
                </>
              )}

              <div className="sql-form-grid sql-form-grid--password">
                <Field
                  label="Password"
                  hint={
                    connection?.hasPassword
                      ? 'A password is saved. Type a new one to replace it.'
                      : mode === 'url'
                        ? 'Taken from the URL when it has one.'
                        : undefined
                  }
                >
                  <input
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={form.password}
                    onChange={(e) => set({ password: e.target.value })}
                  />
                </Field>
                <Field label="Remember password">
                  <select
                    className="select"
                    value={form.rememberPassword}
                    onChange={(e) => set({ rememberPassword: e.target.value })}
                  >
                    {REMEMBER_MODES.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {form.rememberPassword === 'always' && (
                <p className="hint sql-form-note">
                  Kept in Hawkeye&apos;s database in plain text, like the MCP key. Use a database user with only the
                  rights you need.
                </p>
              )}

              {mode === 'fields' && (
                <>
                  <Field label="SSL">
                    <select className="select" value={form.ssl} onChange={(e) => set({ ssl: e.target.value })}>
                      {SSL_MODES.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <div className="field">
                    <span className="sql-form-label">URL</span>
                    <p className="sql-url-preview">{buildPostgresUrl({ ...form, port: form.port })}</p>
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <Field label="File on this machine" hint="The user Hawkeye runs as must be allowed to read it.">
                <div className="sql-path-row">
                  <input
                    className="input sql-mono"
                    type="text"
                    value={form.path}
                    placeholder="/srv/apps/my-app/shared/data/app.db"
                    aria-label="Path of the SQLite file"
                    onChange={(e) => set({ path: e.target.value })}
                  />
                  <button type="button" className="btn" aria-expanded={browsing} onClick={() => setBrowsing((v) => !v)}>
                    Browse
                  </button>
                </div>
              </Field>
              {browsing && (
                <FileBrowser
                  start={form.path ? form.path.slice(0, form.path.lastIndexOf('/')) || '/' : ''}
                  onPick={pickPath}
                />
              )}
              {suggestions && suggestions.length > 0 && (
                <div className="sql-suggestions">
                  <p className="section-label">Found in your deployments</p>
                  <ul>
                    {suggestions.map((file) => (
                      <li key={file.path}>
                        <button
                          type="button"
                          className="sql-suggestion"
                          aria-pressed={form.path === file.path}
                          onClick={() => pickPath(file.path)}
                        >
                          <span className="sql-mono sql-suggestion-path">{file.path}</span>
                          <span className="num hint">{formatBytes(file.size)}</span>
                          <span className="hint">{file.source}</span>
                          <span className="hint">changed {formatAgo(file.modifiedAt)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}

          <div className="sql-readonly">
            <div>
              <p className="sql-readonly-title">Read only</p>
              <p className="hint">
                {form.readOnly
                  ? isPg
                    ? 'Every query runs in a read-only transaction.'
                    : 'The file is opened read-only; the app can keep writing to it.'
                  : 'INSERT, UPDATE, DELETE and DDL are allowed. Hawkeye asks before each one runs.'}
              </p>
            </div>
            <Toggle checked={form.readOnly} onChange={(readOnly) => set({ readOnly })} label="Read only" />
          </div>
        </form>

        <div className="modal-footer">
          {isEdit && (
            <ConfirmButton
              label="Delete"
              variant="danger"
              size="sm"
              question={`Delete ${connection.name}? Its tabs stay.`}
              choices={[{ label: 'Delete', danger: true, onConfirm: remove }]}
            />
          )}
          {isEdit && connection.hasPassword && (
            <button type="button" className="btn btn--sm btn--quiet" onClick={forgetPassword}>
              Forget password
            </button>
          )}
          {/* Save errors and the test outcome sit here, next to the buttons
              that caused them: the form scrolls, its end is often out of view. */}
          {error ? (
            <span className="action-result modal-footer-text" data-ok="false" role="alert">
              <WarningCircle size={13} weight="fill" />
              <span>{error}</span>
            </span>
          ) : test ? (
            <span className="action-result modal-footer-text" data-ok={test.status === 'ok'} role="status">
              {test.status === 'ok' ? (
                <CheckCircle size={13} weight="fill" />
              ) : (
                <WarningCircle size={13} weight="fill" />
              )}
              <span>
                {test.status === 'ok'
                  ? `Connected. ${test.version}, ${test.detail}.`
                  : test.status === 'password'
                    ? 'Type the password to test the connection.'
                    : test.error}
              </span>
            </span>
          ) : (
            <span className="modal-footer-text" />
          )}
          <button type="button" className="btn" disabled={testing} onClick={runTest}>
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="sql-connection-form" className="btn btn--primary" disabled={saving}>
            {saving ? 'Saving' : isEdit ? 'Save' : 'Save connection'}
          </button>
        </div>
      </div>
    </div>
  );
}

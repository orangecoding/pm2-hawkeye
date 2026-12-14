/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { formatBytes, formatDateTime } from '../../services/format.js';
import { TRIGGER_LABELS, backupContents, deploymentContents, describeSchedule } from '../../services/backup.js';
import ConfirmButton from '../ConfirmButton.jsx';
import {
  ArrowCounterClockwise,
  CheckCircle,
  DownloadSimple,
  Eye,
  EyeSlash,
  LockSimple,
  Plus,
  Trash,
  UploadSimple,
} from '../Icon.jsx';
import { CopyButton, Toggle } from './SettingsControls.jsx';
import { confirmMethodsOf } from '../../services/passkeys.js';
import IdentityCheck from './IdentityCheck.jsx';
import { RestoreOverview, RestoreProgress, RestoreUnlock } from './BackupRestore.jsx';

/** Weekdays in the order of the select, counted from 0 for Sunday like cron. */
const WEEKDAY_OPTIONS = [
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
  { value: 0, label: 'Sunday' },
];

const LOCKED_TITLE = 'A backup or restore is running.';
const NO_PASSWORD_TITLE = 'Set a backup password first.';

/**
 * Download link of a backup in the backup folder.
 *
 * @param {{ file: string }} props
 */
function DownloadLink({ file }) {
  return (
    <a className="btn btn--sm" href={`/api/backups/${encodeURIComponent(file)}`} download={file}>
      <DownloadSimple size={14} />
      Download
    </a>
  );
}

/**
 * A notice under a form: green when it worked, red when it did not.
 *
 * @param {{ notice: { type: 'success' | 'error', text: string } | null }} props
 */
function FormNotice({ notice }) {
  if (!notice) return null;
  return (
    <div
      className={`settings-notice settings-notice--${notice.type}`}
      role={notice.type === 'error' ? 'alert' : 'status'}
    >
      {notice.text}
    </div>
  );
}

/**
 * Settings page for backups. The list of backups is the page; above it sit
 * "Restore from file" and "Back up now", below it the settings of all backups
 * (automatic backup, how many are kept, the folder) and the backup password.
 * A restore opens as its own view in place of the page: the password of the
 * backup when this server's does not open it, the overview of what it does,
 * then its progress. Until a backup password is set, the page asks for one
 * first.
 *
 * @param {{
 *   csrfToken: string | null,
 *   onCsrfRefresh: () => Promise<string>,
 *   deployments: { pm2_name: string, pm2_options?: object, shared_paths?: string[] }[],
 *   restoreState: object | null,
 * }} props - `restoreState` is the latest `restore_progress` message of the
 *   WebSocket, null until one arrived.
 */
export default function BackupSettings({ csrfToken, onCsrfRefresh, deployments, restoreState }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  /** An error of a list action (create, delete, open), shown above the list. */
  const [notice, setNotice] = useState(null);
  /** Sign-in methods for the identity check, set while a restore waits for a confirmation. */
  const [confirmMethods, setConfirmMethods] = useState(null);
  /** @type {[null | 'create' | 'prepare' | 'upload' | 'password', Function]} */
  const [busy, setBusy] = useState(null);

  const [password, setPassword] = useState(null);
  const [revealed, setRevealed] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState(null);

  /** Whether the chooser of "Back up now" is open. */
  const [choosing, setChoosing] = useState(false);
  /** Deployments left out of the next backup; every other one is in. */
  const [excluded, setExcluded] = useState(() => new Set());
  const [includeSettings, setIncludeSettings] = useState(true);
  const [created, setCreated] = useState(null);

  const [form, setForm] = useState(null);
  /** Result of the last save of the settings form, shown next to its button. */
  const [formNotice, setFormNotice] = useState(null);

  /** The backup being opened for a restore: `{ source, name, uploaded }`. */
  const [opening, setOpening] = useState(null);
  /** The backup that waits for its password, shaped like `opening`. */
  const [locked, setLocked] = useState(null);
  const [unlockError, setUnlockError] = useState(null);
  const [pending, setPending] = useState(null);
  const [chosen, setChosen] = useState(() => new Set());
  const [chosenSettings, setChosenSettings] = useState(false);
  const [dismissed, setDismissed] = useState(null);

  const fileRef = useRef(null);
  const pageRef = useRef(null);

  const load = useCallback(
    () =>
      fetchJson('/api/backups')
        .then((payload) => {
          setData(payload);
          setForm((current) => current ?? formFrom(payload.settings));
        })
        .catch((err) => setNotice({ type: 'error', text: `Failed to load backups: ${err.message}` })),
    [],
  );

  useEffect(() => {
    load().finally(() => setLoading(false));
  }, [load]);

  const restore = restoreState ?? (data?.restore?.running ? data.restore : null);
  const restoreRunning = Boolean(restore?.running);

  // Reload the list once a restore ends: the settings it restored may differ.
  const wasRunning = useRef(restoreRunning);
  useEffect(() => {
    if (wasRunning.current && !restoreRunning) load();
    wasRunning.current = restoreRunning;
  }, [restoreRunning, load]);

  const showProgress = Boolean(restore) && (restore.running || dismissed !== restore.restoreId);
  /** The view in place of the page; `list` is the page itself. */
  const view = pending ? 'overview' : locked ? 'unlock' : showProgress ? 'progress' : 'list';

  // A new view starts at its top. Only the page's own scroller moves;
  // scrollIntoView would also shift the modal, which hides its overflow but
  // can still be scrolled.
  useEffect(() => {
    scrollToTop();
  }, [view]);

  /**
   * Send a JSON request with a fresh CSRF token.
   *
   * @param {string} url
   * @param {object} [body]
   * @param {string} [method]
   * @returns {Promise<object>}
   */
  function send(url, body, method = 'POST') {
    return fetchWithCsrf(url, {
      onCsrfRefresh,
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Scroll the page's own scroller to the top, where notices and new views show. */
  function scrollToTop() {
    pageRef.current?.closest('.settings-body')?.scrollTo({ top: 0 });
  }

  /**
   * Show an error above the list and bring it into view.
   *
   * @param {unknown} err
   */
  function fail(err) {
    setNotice({ type: 'error', text: err?.message ?? 'Request failed.' });
    scrollToTop();
  }

  async function togglePassword() {
    if (revealed) {
      setRevealed(false);
      return;
    }
    try {
      setPassword((await fetchJson('/api/backups/password')).password);
      setRevealed(true);
    } catch (err) {
      setPasswordNotice({ type: 'error', text: err?.message ?? 'Request failed.' });
    }
  }

  /** @param {React.FormEvent} event */
  async function savePassword(event) {
    event.preventDefault();
    setBusy('password');
    setPasswordNotice(null);
    try {
      await send('/api/backups/password', { password: newPassword });
      const first = !data.settings.passwordSet;
      setNewPassword('');
      setPassword(null);
      setRevealed(false);
      setChangingPassword(false);
      setPasswordNotice(first ? null : { type: 'success', text: 'Backup password changed.' });
      await load();
    } catch (err) {
      setPasswordNotice({ type: 'error', text: err?.message ?? 'Save failed.' });
    } finally {
      setBusy(null);
    }
  }

  function cancelPasswordChange() {
    setChangingPassword(false);
    setNewPassword('');
    setPasswordNotice(null);
  }

  /** @param {React.FormEvent} event */
  async function createBackup(event) {
    event.preventDefault();
    setBusy('create');
    setNotice(null);
    setCreated(null);
    try {
      const names = deployments.map((d) => d.pm2_name).filter((name) => !excluded.has(name));
      const { backup } = await send('/api/backups', { deployments: names, settings: includeSettings });
      setCreated(backup);
      setChoosing(false);
      await load();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  }

  /** @param {string} file */
  async function deleteBackup(file) {
    try {
      await send(`/api/backups/${encodeURIComponent(file)}`, undefined, 'DELETE');
      if (created?.file === file) setCreated(null);
      await load();
    } catch (err) {
      fail(err);
    }
  }

  /**
   * Unpack a backup and show its overview. A backup that the password of
   * this server does not open asks for its own first.
   *
   * @param {{ source: { file?: string, upload?: string }, name: string, uploaded: boolean }} target
   * @param {string} [withPassword]
   */
  async function prepare(target, withPassword) {
    setBusy('prepare');
    setOpening(target);
    setNotice(null);
    try {
      const result = await send('/api/restores', { ...target.source, password: withPassword });
      setLocked(null);
      setUnlockError(null);
      setPending(result);
      setChosen(new Set(result.plan.deployments.map((item) => item.name)));
      setChosenSettings(Boolean(result.plan.settings));
    } catch (err) {
      if (err.status === 422) {
        setLocked(target);
        // The first answer only says that a password is needed, which the
        // view says already. A password that does not fit is worth a line.
        setUnlockError(withPassword === undefined ? null : err.message);
      } else if (locked) {
        setUnlockError(err?.message ?? 'Request failed.');
      } else {
        fail(err);
      }
    } finally {
      setBusy(null);
      setOpening(null);
    }
  }

  /** @param {React.ChangeEvent<HTMLInputElement>} event */
  async function uploadFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy('upload');
    setNotice(null);
    let upload;
    try {
      ({ upload } = await fetchWithCsrf('/api/backups/upload', {
        onCsrfRefresh,
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      }));
    } catch (err) {
      setBusy(null);
      fail(err);
      return;
    }
    await prepare({ source: { upload }, name: file.name, uploaded: true });
  }

  function closeUnlock() {
    setLocked(null);
    setUnlockError(null);
  }

  async function cancelRestore() {
    const id = pending?.restoreId;
    setPending(null);
    setConfirmMethods(null);
    if (!id) return;
    try {
      await send(`/api/restores/${encodeURIComponent(id)}`, undefined, 'DELETE');
    } catch (err) {
      // An expired restore is gone already.
      if (err.status !== 404) fail(err);
    }
  }

  async function applyRestore() {
    try {
      await send(`/api/restores/${encodeURIComponent(pending.restoreId)}/apply`, {
        deployments: pending.plan.deployments.map((item) => item.name).filter((name) => chosen.has(name)),
        settings: chosenSettings,
      });
      setPending(null);
      setDismissed(null);
      setConfirmMethods(null);
    } catch (err) {
      if (err.status === 404) setPending(null);
      fail(err);
      if (err.payload?.needsConfirmation) {
        try {
          setConfirmMethods(confirmMethodsOf(await fetchJson('/api/auth/sign-in')));
        } catch (loadError) {
          fail(loadError);
        }
      }
    }
  }

  /** @param {React.FormEvent} event */
  async function saveSettings(event) {
    event.preventDefault();
    setFormNotice(null);
    try {
      const { settings } = await send('/api/backups/settings', {
        folder: form.folder,
        keep: Number(form.keep),
        schedule: {
          enabled: form.enabled,
          frequency: form.frequency,
          weekday: Number(form.weekday),
          time: form.time,
        },
      });
      setData((current) => ({ ...current, settings }));
      setForm(formFrom(settings));
      setFormNotice({ type: 'success', text: 'Saved.' });
    } catch (err) {
      setFormNotice({ type: 'error', text: err?.message ?? 'Save failed.' });
    }
  }

  /**
   * @param {Set<string>} set
   * @param {string} name
   * @returns {Set<string>}
   */
  function toggled(set, name) {
    const next = new Set(set);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    return next;
  }

  if (loading) {
    return (
      <div className="settings-page backup-page">
        <div className="settings-skeleton" />
        <div className="settings-skeleton" />
        <div className="settings-skeleton" />
      </div>
    );
  }

  if (!data) {
    return (
      <div ref={pageRef} className="settings-page backup-page">
        <FormNotice notice={notice} />
      </div>
    );
  }

  const { settings, backups } = data;
  const disabled = !csrfToken;
  const blocked = data.locked || restoreRunning || busy !== null;
  const blockedTitle = data.locked || restoreRunning ? LOCKED_TITLE : undefined;

  if (view === 'overview') {
    return (
      <div ref={pageRef} className="settings-page backup-page">
        <FormNotice notice={notice} />
        {confirmMethods && (
          <IdentityCheck
            methods={confirmMethods}
            intro="The settings of this backup change the sign-in of this server (AUTH_ keys). Confirm, then restore again."
            csrfToken={csrfToken}
            onCsrfRefresh={onCsrfRefresh}
            onConfirmed={() => {
              setConfirmMethods(null);
              setNotice({ type: 'success', text: 'Confirmed. Start the restore again.' });
            }}
          />
        )}
        <RestoreOverview
          plan={pending.plan}
          chosen={chosen}
          chosenSettings={chosenSettings}
          onToggle={(name) => setChosen((set) => toggled(set, name))}
          onToggleSettings={() => setChosenSettings((v) => !v)}
          onApply={applyRestore}
          onCancel={cancelRestore}
          disabled={disabled || blocked}
          blockedTitle={blockedTitle}
        />
      </div>
    );
  }

  if (view === 'unlock') {
    return (
      <div ref={pageRef} className="settings-page backup-page">
        <RestoreUnlock
          target={locked}
          passwordSet={settings.passwordSet}
          error={unlockError}
          busy={busy === 'prepare'}
          disabled={disabled}
          onOpen={(withPassword) => prepare(locked, withPassword)}
          onCancel={closeUnlock}
        />
      </div>
    );
  }

  if (view === 'progress') {
    return (
      <div ref={pageRef} className="settings-page backup-page">
        <RestoreProgress restore={restore} onBack={() => setDismissed(restore.restoreId)} />
      </div>
    );
  }

  const chosenCount = deployments.filter((d) => !excluded.has(d.pm2_name)).length;
  const allChosen = chosenCount === deployments.length && includeSettings;

  return (
    <div ref={pageRef} className="settings-page backup-page">
      {!settings.passwordSet && (
        <form className="backup-card backup-card--accent" aria-labelledby="backup-first-title" onSubmit={savePassword}>
          <LockSimple className="backup-card-icon" size={18} />
          <div className="backup-card-body">
            <div>
              <h3 id="backup-first-title" className="backup-card-title">
                Set a backup password to start
              </h3>
              <p className="backup-card-text">
                Every backup is encrypted with it. Without it a backup cannot be opened, so keep a copy somewhere else.
              </p>
            </div>
            <div className="field">
              <label htmlFor="backup-first-password">Password</label>
              <div className="backup-input-row">
                <input
                  id="backup-first-password"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
                <button type="submit" className="btn btn--primary" disabled={disabled || !newPassword || busy !== null}>
                  {busy === 'password' ? 'Saving' : 'Set password'}
                </button>
              </div>
              <p className="hint">At least 8 characters.</p>
            </div>
            <FormNotice notice={passwordNotice} />
          </div>
        </form>
      )}

      <FormNotice notice={notice} />

      {choosing ? (
        <form className="backup-chooser" aria-labelledby="backup-chooser-title" onSubmit={createBackup}>
          <div className="backup-chooser-head">
            <h3 id="backup-chooser-title" className="backup-chooser-title">
              What goes into the new backup
            </h3>
            <button
              type="button"
              className="backup-link"
              onClick={() => {
                setExcluded(allChosen ? new Set(deployments.map((d) => d.pm2_name)) : new Set());
                setIncludeSettings(!allChosen);
              }}
            >
              {allChosen ? 'Select none' : 'Select all'}
            </button>
          </div>
          <div className="backup-picks">
            {deployments.map((d) => (
              <label key={d.pm2_name} className="backup-pick">
                <input
                  type="checkbox"
                  checked={!excluded.has(d.pm2_name)}
                  onChange={() => setExcluded((set) => toggled(set, d.pm2_name))}
                />
                <span className="backup-pick-name">{d.pm2_name}</span>
                <span className="hint">{deploymentContents(d)}</span>
              </label>
            ))}
            <label className="backup-pick">
              <input type="checkbox" checked={includeSettings} onChange={() => setIncludeSettings((v) => !v)} />
              <span className="backup-pick-name">Hawkeye settings</span>
              <span className="hint">Alerting, MCP, every key of Hawkeye&apos;s .env</span>
            </label>
          </div>
          <p className="hint">Encrypted with the backup password and stored in the backup folder.</p>
          <div className="backup-chooser-actions">
            <button type="button" className="btn btn--quiet" onClick={() => setChoosing(false)}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn--primary"
              disabled={disabled || blocked || (chosenCount === 0 && !includeSettings)}
              title={chosenCount === 0 && !includeSettings ? 'Choose what to back up.' : blockedTitle}
            >
              {busy === 'create' ? 'Creating backup' : 'Create backup'}
            </button>
          </div>
        </form>
      ) : (
        <div className="backup-toolbar">
          <p className="backup-summary">
            {backups.length === 0 ? (
              'No backups yet.'
            ) : (
              <>
                <span className="num">{backups.length}</span> {backups.length === 1 ? 'backup' : 'backups'}.
              </>
            )}{' '}
            {settings.passwordSet && describeSchedule(settings.schedule)}
          </p>
          <div className="backup-toolbar-actions">
            <input ref={fileRef} type="file" accept=".hkb" hidden onChange={uploadFile} />
            <button
              type="button"
              className="btn"
              disabled={disabled || blocked}
              title={blockedTitle ?? 'A backup file (.hkb) from your computer, up to 5 GB.'}
              onClick={() => fileRef.current?.click()}
            >
              <UploadSimple size={14} />
              {busy === 'upload' ? 'Uploading' : opening?.uploaded ? 'Opening backup' : 'Restore from file'}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={disabled || !settings.passwordSet || blocked}
              title={!settings.passwordSet ? NO_PASSWORD_TITLE : blockedTitle}
              onClick={() => {
                setCreated(null);
                setChoosing(true);
              }}
            >
              <Plus size={14} />
              Back up now
            </button>
          </div>
        </div>
      )}

      {created && (
        <div className="callout callout--row backup-created" role="status">
          <CheckCircle className="callout-icon" size={15} />
          <p className="callout-body backup-callout-text">
            Backup ready: <code>{created.file}</code> <span className="num">{formatBytes(created.size)}</span>
          </p>
          <DownloadLink file={created.file} />
        </div>
      )}

      {backups.length === 0 ? (
        <div className="backup-empty">
          {settings.passwordSet ? (
            <p className="hint">Back up now makes the first one.</p>
          ) : (
            <>
              <p className="hint">Backups show here once the password is set.</p>
              <p className="hint">
                A backup file from another server can be restored already: it asks for that backup&apos;s password.
              </p>
            </>
          )}
        </div>
      ) : (
        <ul className="backup-list">
          {backups.map((backup) => (
            <li key={backup.file} className="backup-row">
              <div className="backup-row-text">
                <span className="num backup-row-time">{formatDateTime(backup.createdAt)}</span>
                <span className="hint">
                  {TRIGGER_LABELS[backup.trigger] ?? backup.trigger} ·{' '}
                  <span className="num">{formatBytes(backup.size)}</span>
                </span>
              </div>
              <ul className="backup-chips" aria-label="Contents">
                {backupContents(backup).map((label) => (
                  <li key={label} className="tag">
                    {label}
                  </li>
                ))}
              </ul>
              <div className="backup-row-actions">
                <DownloadLink file={backup.file} />
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={disabled || blocked}
                  title={blockedTitle}
                  onClick={() => prepare({ source: { file: backup.file }, name: backup.file, uploaded: false })}
                >
                  <ArrowCounterClockwise size={14} />
                  {opening?.source.file === backup.file ? 'Opening' : 'Restore'}
                </button>
                <ConfirmButton
                  size="sm"
                  className="btn--icon btn--quiet"
                  label=""
                  ariaLabel="Delete backup"
                  icon={<Trash size={14} />}
                  question="Delete this backup?"
                  choices={[{ label: 'Delete', danger: true, onConfirm: () => deleteBackup(backup.file) }]}
                  disabled={disabled || blocked}
                />
              </div>
            </li>
          ))}
        </ul>
      )}

      {settings.passwordSet && (
        <section className="settings-group" aria-labelledby="backup-settings-title">
          <h3 id="backup-settings-title" className="settings-group-title backup-settings-title">
            Settings
          </h3>
          <div className="backup-settings">
            <form className="backup-settings-block" onSubmit={saveSettings}>
              <span className="backup-settings-label" id="backup-auto-label">
                Automatic backup
              </span>
              <div className="backup-settings-control">
                <div className="backup-schedule" role="group" aria-labelledby="backup-auto-label">
                  <Toggle
                    checked={form.enabled}
                    onChange={(enabled) => setForm({ ...form, enabled })}
                    label="Automatic backup"
                    disabled={disabled}
                  />
                  <span className="backup-schedule-word">Every</span>
                  <select
                    className="select"
                    aria-label="Frequency"
                    value={form.frequency}
                    disabled={!form.enabled}
                    onChange={(e) => setForm({ ...form, frequency: e.target.value })}
                  >
                    <option value="daily">Day</option>
                    <option value="weekly">Week</option>
                  </select>
                  {form.frequency === 'weekly' && (
                    <>
                      <span className="backup-schedule-word">on</span>
                      <select
                        className="select"
                        aria-label="Weekday"
                        value={form.weekday}
                        disabled={!form.enabled}
                        onChange={(e) => setForm({ ...form, weekday: e.target.value })}
                      >
                        {WEEKDAY_OPTIONS.map((day) => (
                          <option key={day.value} value={day.value}>
                            {day.label}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                  <span className="backup-schedule-word">at</span>
                  <input
                    className="input num backup-time"
                    type="time"
                    aria-label="Time"
                    value={form.time}
                    disabled={!form.enabled}
                    onChange={(e) => setForm({ ...form, time: e.target.value })}
                  />
                </div>
                <p className="hint">Backs up every deployment and the Hawkeye settings.</p>
              </div>

              <label className="backup-settings-label" htmlFor="backup-keep">
                Keep
              </label>
              <div className="backup-settings-control">
                <div className="backup-inline">
                  <input
                    id="backup-keep"
                    className="input num backup-keep"
                    type="number"
                    min={1}
                    max={365}
                    value={form.keep}
                    onChange={(e) => setForm({ ...form, keep: e.target.value })}
                  />
                  <span className="backup-schedule-word">newest backups</span>
                </div>
                <p className="hint">By hand and automatic together. Older ones are deleted.</p>
              </div>

              <label className="backup-settings-label" htmlFor="backup-folder">
                Folder
              </label>
              <div className="backup-settings-control">
                <input
                  id="backup-folder"
                  className="input input-mono"
                  type="text"
                  autoComplete="off"
                  value={form.folder}
                  onChange={(e) => setForm({ ...form, folder: e.target.value })}
                />
                <p className="hint">An absolute path on this server.</p>
              </div>

              <span />
              <div className="backup-settings-control">
                <div className="backup-inline">
                  <button type="submit" className="btn btn--primary" disabled={disabled}>
                    Save
                  </button>
                </div>
                <FormNotice notice={formNotice} />
              </div>
            </form>

            <form className="backup-settings-block" onSubmit={savePassword}>
              <label className="backup-settings-label" htmlFor="backup-password">
                Password
              </label>
              <div className="backup-settings-control">
                {changingPassword ? (
                  <div className="backup-input-row">
                    <input
                      id="backup-password"
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      autoFocus
                      aria-label="New password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn--primary"
                      disabled={disabled || !newPassword || busy !== null}
                    >
                      {busy === 'password' ? 'Saving' : 'Save'}
                    </button>
                    <button type="button" className="btn btn--quiet" onClick={cancelPasswordChange}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="input-row">
                    <input
                      id="backup-password"
                      className="input input-mono"
                      type="text"
                      readOnly
                      value={revealed && password !== null ? password : '••••••••••••'}
                    />
                    <button
                      type="button"
                      className="btn btn--icon"
                      aria-label={revealed ? 'Hide password' : 'Show password'}
                      title={revealed ? 'Hide password' : 'Show password'}
                      aria-pressed={revealed}
                      onClick={togglePassword}
                    >
                      {revealed ? <EyeSlash size={15} /> : <Eye size={15} />}
                    </button>
                    {revealed && password !== null && <CopyButton text={password} label="Copy password" iconOnly />}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setPasswordNotice(null);
                        setChangingPassword(true);
                      }}
                    >
                      Change
                    </button>
                  </div>
                )}
                <p className="hint">
                  {changingPassword
                    ? 'At least 8 characters. Backups made before keep the password they were made with.'
                    : 'Encrypts every backup. Keep a copy somewhere else: without it a backup cannot be opened.'}
                </p>
                <FormNotice notice={passwordNotice} />
              </div>
            </form>
          </div>
        </section>
      )}
    </div>
  );
}

/**
 * The editable copy of the backup settings.
 *
 * @param {{ folder: string, keep: number, schedule: { enabled: boolean, frequency: string, weekday: number, time: string } }} settings
 * @returns {{ folder: string, keep: string, enabled: boolean, frequency: string, weekday: string, time: string }}
 */
function formFrom(settings) {
  return {
    folder: settings.folder,
    keep: String(settings.keep),
    enabled: settings.schedule.enabled,
    frequency: settings.schedule.frequency,
    weekday: String(settings.schedule.weekday),
    time: settings.schedule.time,
  };
}

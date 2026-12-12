/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The views of a restore on the Backup page. Each one replaces the page while
 * it is open: the password of a backup, the overview of what a restore does,
 * and its progress. They hold no request logic; BackupSettings passes the
 * state and the handlers in.
 */

import React, { useState } from 'react';
import { formatBytes, formatDateTime } from '../../services/format.js';
import { RESTORE_SCOPE_NOTE, planItemTag, planItemWarnings, settingsPlanLines } from '../../services/backup.js';
import ConfirmButton from '../ConfirmButton.jsx';
import {
  ArrowCounterClockwise,
  CaretLeft,
  CheckCircle,
  CircleNotch,
  LockSimple,
  Warning,
  WarningCircle,
} from '../Icon.jsx';

/** Words for the state of one restore step. */
const STEP_TEXT = { queued: 'Waiting', running: 'Restoring', done: 'Restored', failed: 'Failed' };

/**
 * Link back to the list of backups, at the top of a restore view.
 *
 * @param {{ onClick: () => void }} props
 */
function BackLink({ onClick }) {
  return (
    <button type="button" className="backup-back" onClick={onClick}>
      <CaretLeft size={12} />
      Backups
    </button>
  );
}

/**
 * Title of a restore view with one line under it.
 *
 * @param {{ title: React.ReactNode, children?: React.ReactNode }} props
 */
function ViewHead({ title, children }) {
  return (
    <div className="backup-view-head">
      <h3 className="backup-view-title">{title}</h3>
      {children && <p className="hint">{children}</p>}
    </div>
  );
}

/**
 * Icon for the state of one restore step.
 *
 * @param {{ status: 'queued' | 'running' | 'done' | 'failed' }} props
 */
function StepIcon({ status }) {
  if (status === 'done') return <CheckCircle className="restore-step-icon" data-status="done" size={15} />;
  if (status === 'failed') return <WarningCircle className="restore-step-icon" data-status="failed" size={15} />;
  if (status === 'running') return <CircleNotch className="restore-step-icon spin" data-status="running" size={15} />;
  return <span className="restore-step-icon restore-step-icon--queued" aria-hidden="true" />;
}

/**
 * Asks for the password of a backup that the backup password of this server
 * does not open.
 *
 * @param {{
 *   target: { name: string, uploaded: boolean },
 *   passwordSet: boolean,
 *   error: string | null,
 *   busy: boolean,
 *   disabled: boolean,
 *   onOpen: (password: string) => void,
 *   onCancel: () => void,
 * }} props - `target` is the backup being opened, `error` the answer to a
 *   password that did not fit, `passwordSet` whether this server has a
 *   backup password of its own.
 */
export function RestoreUnlock({ target, passwordSet, error, busy, disabled, onOpen, onCancel }) {
  const [password, setPassword] = useState('');

  return (
    <div className="backup-view">
      <BackLink onClick={onCancel} />
      <ViewHead
        title={
          <>
            Restore <span className="num">{target.name}</span>
          </>
        }
      >
        {target.uploaded ? 'Uploaded from this computer.' : 'From the backup folder.'}
      </ViewHead>
      <form
        className="backup-card"
        onSubmit={(event) => {
          event.preventDefault();
          onOpen(password);
        }}
      >
        <LockSimple className="backup-card-icon" size={18} />
        <div className="backup-card-body">
          <div>
            <p className="backup-card-title">
              {passwordSet ? 'This backup was made with another password' : 'This backup needs its password'}
            </p>
            <p className="hint">Enter the password that was set when it was made.</p>
          </div>
          <div className="field">
            <label htmlFor="backup-unlock">Password of this backup</label>
            <div className="backup-input-row">
              <input
                id="backup-unlock"
                className="input"
                type="password"
                autoComplete="off"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button type="submit" className="btn btn--primary" disabled={disabled || !password || busy}>
                {busy ? 'Opening' : 'Open backup'}
              </button>
              <button type="button" className="btn btn--quiet" onClick={onCancel}>
                Cancel
              </button>
            </div>
          </div>
          {error && (
            <div className="settings-notice settings-notice--error" role="alert">
              {error}
            </div>
          )}
        </div>
      </form>
    </div>
  );
}

/**
 * The overview of a prepared restore: one card per item of the backup, each
 * with a checkbox, a tag for what it does to this server, the consequences in
 * words and the facts it rests on.
 *
 * @param {{
 *   plan: { createdAt: number, deployments: object[], settings: object | null },
 *   chosen: Set<string>,
 *   chosenSettings: boolean,
 *   onToggle: (name: string) => void,
 *   onToggleSettings: () => void,
 *   onApply: () => Promise<void>,
 *   onCancel: () => void,
 *   disabled: boolean,
 *   blockedTitle?: string,
 * }} props - `plan` is the plan of POST /api/restores, `chosen` the names of
 *   the deployments to restore. `disabled` stops the restore button,
 *   `blockedTitle` says why when a backup or restore is running.
 */
export function RestoreOverview({
  plan,
  chosen,
  chosenSettings,
  onToggle,
  onToggleSettings,
  onApply,
  onCancel,
  disabled,
  blockedTitle,
}) {
  const count = chosen.size + (chosenSettings ? 1 : 0);
  const items = `${count} ${count === 1 ? 'item' : 'items'}`;

  return (
    <div className="backup-view">
      <BackLink onClick={onCancel} />
      <ViewHead
        title={
          <>
            Restore the backup of <span className="num">{formatDateTime(plan.createdAt)}</span>
          </>
        }
      >
        Choose what to restore. Nothing changes before you confirm. Apps are deployed from the head of their branch, not
        from the commit in the backup.
      </ViewHead>
      <ul className="restore-list">
        {plan.deployments.map((item) => {
          const tag = planItemTag(item);
          return (
            <li key={item.name} className="restore-item" data-warn={tag.warn}>
              <label className="restore-item-head">
                <input type="checkbox" checked={chosen.has(item.name)} onChange={() => onToggle(item.name)} />
                <strong>{item.name}</strong>
                {item.branch && (
                  <span className="hint num">
                    {item.branch}
                    {item.version ? ` · ${item.version}` : ''}
                  </span>
                )}
                <span className={`tag restore-item-tag${tag.warn ? ' tag--warning' : ''}`}>{tag.text}</span>
              </label>
              <ul className="restore-item-lines">
                {planItemWarnings(item).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <dl className="restore-facts">
                <dt>Repository</dt>
                <dd>{item.repoUrl}</dd>
                <dt>Path</dt>
                <dd>{item.deployPath}</dd>
                {item.sharedPaths.length > 0 && (
                  <>
                    <dt>Shared data</dt>
                    <dd>
                      {item.sharedPaths.map((shared, index) => (
                        <span key={shared.path}>
                          {index > 0 && ', '}
                          {shared.path} <span className="restore-facts-size">{formatBytes(shared.bytes)}</span>
                        </span>
                      ))}
                    </dd>
                  </>
                )}
                {item.envFilePath && (
                  <>
                    <dt>Env file</dt>
                    <dd>{item.envFilePath}</dd>
                  </>
                )}
              </dl>
            </li>
          );
        })}
        {plan.settings && (
          <li className="restore-item" data-warn={plan.settings.restartNeeded}>
            <label className="restore-item-head">
              <input type="checkbox" checked={chosenSettings} onChange={onToggleSettings} />
              <strong>Hawkeye settings</strong>
              {plan.settings.restartNeeded && (
                <span className="tag tag--warning restore-item-tag">Needs a restart</span>
              )}
            </label>
            <ul className="restore-item-lines">
              {settingsPlanLines(plan.settings).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </li>
        )}
      </ul>
      <p className="hint">{RESTORE_SCOPE_NOTE}</p>
      <div className="backup-view-footer">
        <ConfirmButton
          variant="primary"
          label={`Restore ${items}`}
          icon={<ArrowCounterClockwise size={14} />}
          question={`Restore ${items}?`}
          choices={[{ label: 'Restore', danger: true, onConfirm: onApply }]}
          disabled={disabled || count === 0}
          title={count === 0 ? 'Choose what to restore.' : blockedTitle}
        />
      </div>
    </div>
  );
}

/**
 * Progress of a running restore, and its outcome once it ended.
 *
 * @param {{
 *   restore: {
 *     running: boolean,
 *     settings: { status: string, error?: string, restartNeeded?: boolean } | null,
 *     items: { name: string, status: string, error?: string }[],
 *   },
 *   onBack: () => void,
 * }} props - `restore` is the latest `restore_progress` state.
 */
export function RestoreProgress({ restore, onBack }) {
  return (
    <div className="backup-view">
      <ViewHead title={restore.running ? 'Restore running' : 'Restore finished'}>
        {restore.items.length > 0 ? 'Each deploy also shows in the Deploy tab of its app.' : null}
      </ViewHead>
      <ul className="restore-steps" aria-live="polite">
        {restore.settings && (
          <li className="restore-step">
            <StepIcon status={restore.settings.status} />
            <span className="restore-step-name">Hawkeye settings</span>
            <span className="restore-step-text" data-status={restore.settings.status}>
              {restore.settings.error ?? STEP_TEXT[restore.settings.status]}
            </span>
          </li>
        )}
        {restore.items.map((item) => (
          <li key={item.name} className="restore-step">
            <StepIcon status={item.status} />
            <span className="restore-step-name">{item.name}</span>
            <span className="restore-step-text" data-status={item.status}>
              {item.error ?? STEP_TEXT[item.status]}
            </span>
          </li>
        ))}
      </ul>
      {restore.settings?.status === 'done' && restore.settings.restartNeeded && (
        <div className="callout callout--warning callout--row">
          <Warning className="callout-icon" size={15} />
          <p className="callout-body backup-callout-text">Restart pm2-hawkeye so the restored .env takes effect.</p>
        </div>
      )}
      {!restore.running && (
        <div className="backup-view-footer">
          <button type="button" className="btn btn--primary" onClick={onBack}>
            Back to backups
          </button>
        </div>
      )}
    </div>
  );
}

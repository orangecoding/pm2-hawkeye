/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The steps of the database migration assistant. Each one replaces the
 * Database page while it is open: the target, the check, the overview, and
 * the copy with its end. They hold no request logic; DatabaseSettings passes
 * the state and the handlers in.
 */

import React from 'react';
import ConfirmButton from '../ConfirmButton.jsx';
import { Check, CheckCircle, CircleNotch, LockSimple, Trash, Warning, WarningCircle } from '../Icon.jsx';
import {
  ASSISTANT_STEPS,
  CLIENT_NAMES,
  TABLE_HOLDS,
  copyEstimate,
  describeSeconds,
  formatCount,
  progressPercent,
} from '../../services/database.js';
import { formatBytes } from '../../services/format.js';

/** Words for the status of a check item, read before its title. */
const STATUS_WORDS = { ok: 'OK', warning: 'Warning', error: 'Error' };

/**
 * The five steps above every view, the current one marked, the ones before it
 * ticked off.
 *
 * @param {{ current: string }} props - One of `ASSISTANT_STEPS`.
 */
function StepList({ current }) {
  const at = ASSISTANT_STEPS.indexOf(current);
  return (
    <ol className="db-steps" aria-label="Steps">
      {ASSISTANT_STEPS.map((name, index) => {
        const state = index < at ? 'done' : index === at ? 'current' : 'next';
        return (
          <li key={name} className="db-step" data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="db-step-mark num" aria-hidden="true">
              {state === 'done' ? <Check size={12} /> : index + 1}
            </span>
            {name}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Title of a step with a line under it.
 *
 * @param {{ title: React.ReactNode, children?: React.ReactNode }} props
 */
function ViewHead({ title, children }) {
  return (
    <div className="db-view-head">
      <h3 className="db-view-title">{title}</h3>
      {children && <p className="db-text">{children}</p>}
    </div>
  );
}

/**
 * A red line for a refused request, under the content of a step.
 *
 * @param {{ text: string | null }} props
 */
function StepError({ text }) {
  if (!text) return null;
  return (
    <div className="settings-notice settings-notice--error" role="alert">
      {text}
    </div>
  );
}

/**
 * One labelled input of the Target step.
 *
 * @param {{
 *   id: string,
 *   label: string,
 *   hint?: string,
 *   value: string,
 *   onChange: (value: string) => void,
 *   type?: string,
 *   disabled?: boolean,
 *   placeholder?: string,
 *   autoComplete?: string,
 * }} props
 */
function TextField({ id, label, hint, value, onChange, type = 'text', disabled = false, placeholder, autoComplete }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input input-mono"
        type={type}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete={autoComplete ?? 'off'}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

/**
 * Step 1: where the data goes. PostgreSQL: the connection, with a URL that
 * fills the fields. SQLite: the file, and what the first good start there
 * removes of the PostgreSQL database in use.
 *
 * @param {{
 *   target: 'sqlite' | 'postgres',
 *   fields: { host: string, port: string, database: string, user: string, password: string, caFile: string },
 *   sslMode: 'disable' | 'require' | 'verify-full',
 *   onField: (name: string, value: string) => void,
 *   onSslMode: (mode: string) => void,
 *   urlText: string,
 *   onUrlText: (text: string) => void,
 *   urlError: string | null,
 *   onFillUrl: () => void,
 *   sqlitePath: string,
 *   onSqlitePath: (path: string) => void,
 *   source: { host: string, database: string, user: string } | null,
 *   envKeys: string[],
 *   error: string | null,
 *   busy: boolean,
 *   disabled: boolean,
 *   onCancel: () => void,
 *   onCheck: () => void,
 * }} props - `sslMode` is the mode in effect: the one picked, else the
 *   default for the host. `source` is the PostgreSQL database in use when the
 *   target is SQLite, `envKeys` its keys that leave .env.
 */
export function TargetStep({
  target,
  fields,
  sslMode,
  onField,
  onSslMode,
  urlText,
  onUrlText,
  urlError,
  onFillUrl,
  sqlitePath,
  onSqlitePath,
  source,
  envKeys,
  error,
  busy,
  disabled,
  onCancel,
  onCheck,
}) {
  /** @param {React.FormEvent} event */
  function submit(event) {
    event.preventDefault();
    onCheck();
  }

  if (target === 'sqlite') {
    return (
      <form className="db-view" onSubmit={submit}>
        <StepList current="Target" />
        <ViewHead title="Where should the data go?">
          A new SQLite file on this server. Hawkeye creates it and runs every migration on it.
        </ViewHead>
        <TextField
          id="db-file"
          label="SQLite file"
          hint="Must not exist yet, or be empty. The default folder, data/, is git-ignored and survives an update."
          value={sqlitePath}
          onChange={onSqlitePath}
        />
        {source && (
          <section className="db-panel" aria-labelledby="db-after">
            <h4 id="db-after" className="db-panel-title">
              After the first good start on SQLite
            </h4>
            <ul className="db-list">
              <li>
                Hawkeye drops its tables in <span className="db-em">{source.database}</span> on{' '}
                <span className="db-em">{source.host}</span>.
              </li>
              {envKeys.length > 0 && (
                <li>
                  The <span className="db-em">PG_*</span> keys leave .env.
                </li>
              )}
              <li>
                The database and the user <span className="db-em">{source.user}</span> stay. Drop them yourself once you
                are sure.
              </li>
            </ul>
          </section>
        )}
        <StepError text={error} />
        <div className="db-footer">
          <button type="button" className="btn btn--quiet" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={disabled || busy || !sqlitePath.trim()}>
            {busy ? 'Checking' : 'Check'}
          </button>
        </div>
      </form>
    );
  }

  return (
    <form className="db-view" onSubmit={submit}>
      <StepList current="Target" />
      <ViewHead title="Where should the data go?">
        Hawkeye creates the database when it does not exist yet and runs every migration on it.
      </ViewHead>

      <div className="field">
        <label htmlFor="db-url">Paste a connection URL (optional)</label>
        <div className="db-inline">
          <input
            id="db-url"
            className="input input-mono"
            value={urlText}
            placeholder="postgres://user:password@host:5432/hawkeye"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={urlError ? true : undefined}
            onChange={(e) => onUrlText(e.target.value)}
            onKeyDown={(e) => {
              // Enter fills the fields here instead of starting the check.
              if (e.key === 'Enter') {
                e.preventDefault();
                onFillUrl();
              }
            }}
          />
          <button type="button" className="btn" disabled={!urlText.trim()} onClick={onFillUrl}>
            Fill fields
          </button>
        </div>
        {urlError && (
          <p className="db-field-error" role="alert">
            {urlError}
          </p>
        )}
      </div>

      <div className="db-fields">
        <TextField
          id="db-host"
          label="Host"
          hint="Host name, IP or socket folder."
          value={fields.host}
          onChange={(value) => onField('host', value)}
        />
        <TextField id="db-port" label="Port" value={fields.port} onChange={(value) => onField('port', value)} />
        <TextField
          id="db-database"
          label="Database"
          hint="Created by Hawkeye when missing. Must be empty if it exists."
          value={fields.database}
          onChange={(value) => onField('database', value)}
        />
        <TextField id="db-user" label="User" value={fields.user} onChange={(value) => onField('user', value)} />
        <TextField
          id="db-password"
          label="Password"
          type="password"
          autoComplete="new-password"
          value={fields.password}
          onChange={(value) => onField('password', value)}
        />
        <div className="field">
          <label htmlFor="db-tls">TLS</label>
          <select id="db-tls" className="select input-mono" value={sslMode} onChange={(e) => onSslMode(e.target.value)}>
            <option value="disable">disable</option>
            <option value="require">require</option>
            <option value="verify-full">verify-full</option>
          </select>
          <p className="hint">Off for a local host, require for any other. verify-full also checks the certificate.</p>
        </div>
        <TextField
          id="db-ca"
          label="CA file (verify-full only)"
          placeholder="/etc/ssl/certs/db-ca.pem"
          disabled={sslMode !== 'verify-full'}
          value={fields.caFile}
          onChange={(value) => onField('caFile', value)}
        />
      </div>

      <p className="db-note">
        <LockSimple className="db-note-icon" size={15} />
        <span>
          The password goes to Hawkeye only to check and to migrate, over this page&apos;s connection. Hawkeye stores
          only its own login, in .env with mode 0600, and never shows it again. A superuser login can be used once to
          create that user (next step).
        </span>
      </p>

      <StepError text={error} />
      <div className="db-footer">
        <button type="button" className="btn btn--quiet" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn--primary"
          disabled={disabled || busy || !fields.host.trim() || !fields.user.trim()}
        >
          {busy ? 'Checking' : 'Check connection'}
        </button>
      </div>
    </form>
  );
}

/**
 * Icon of a check item, with its status for screen readers.
 *
 * @param {{ status: 'ok' | 'warning' | 'error' }} props
 */
function CheckIcon({ status }) {
  const Glyph = status === 'ok' ? CheckCircle : status === 'warning' ? Warning : WarningCircle;
  return <Glyph className="db-check-icon" data-status={status} size={18} aria-hidden="true" />;
}

/**
 * Step 2: the checklist of the target. Under the login item sits the offer of
 * a dedicated user when the server would create one.
 *
 * @param {{
 *   label: string,
 *   check: { items: { id: string, status: 'ok' | 'warning' | 'error', title: string, detail: string }[] },
 *   offerRole: boolean,
 *   login: string,
 *   createRole: boolean,
 *   onCreateRole: (checked: boolean) => void,
 *   roleName: string,
 *   onRoleName: (name: string) => void,
 *   roleProblem: string | null,
 *   canGoOn: boolean,
 *   error: string | null,
 *   busy: boolean,
 *   disabled: boolean,
 *   onBack: () => void,
 *   onAgain: () => void,
 *   onContinue: () => void,
 * }} props - `label` names the target, `login` the user the admin login
 *   belongs to. `canGoOn` is false while an item is an error or the user
 *   name does not work.
 */
export function CheckStep({
  label,
  check,
  offerRole,
  login,
  createRole,
  onCreateRole,
  roleName,
  onRoleName,
  roleProblem,
  canGoOn,
  error,
  busy,
  disabled,
  onBack,
  onAgain,
  onContinue,
}) {
  const hasRoleItem = check.items.some((item) => item.id === 'role');
  const rolePanel = offerRole && (
    <div className="db-role">
      <label className="db-checkbox">
        <input type="checkbox" checked={createRole} onChange={(e) => onCreateRole(e.target.checked)} />
        Create a dedicated user for Hawkeye
      </label>
      <div className="db-role-name">
        <label htmlFor="db-role">User name</label>
        <input
          id="db-role"
          className="input input-mono"
          value={roleName}
          disabled={!createRole}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={createRole && roleProblem ? true : undefined}
          onChange={(e) => onRoleName(e.target.value)}
        />
      </div>
      {createRole && roleProblem && (
        <p className="db-field-error" role="alert">
          {roleProblem}
        </p>
      )}
      <p className="hint">
        Hawkeye creates this user with a generated password, makes it the owner of the database and stores only this
        login. The login <span className="num">{login}</span> is used for this once and never stored.
      </p>
    </div>
  );

  return (
    <div className="db-view">
      <StepList current="Check" />
      <ViewHead title="Check">
        <span className="num">{label}</span>
      </ViewHead>
      <ul className="db-checks" aria-live="polite">
        {check.items.map((item, index) => (
          <li key={`${item.id}-${index}`} className="db-check">
            <CheckIcon status={item.status} />
            <div className="db-check-body">
              <strong className="db-check-title">
                <span className="visually-hidden">{STATUS_WORDS[item.status]}: </span>
                {item.title}
              </strong>
              {item.detail && <p className="db-check-detail">{item.detail}</p>}
              {item.id === 'role' && rolePanel}
            </div>
          </li>
        ))}
      </ul>
      {!hasRoleItem && rolePanel}
      <p className="hint">Continue stays off while a line shows an error. Warnings need no action.</p>
      <StepError text={error} />
      <div className="db-footer">
        <button type="button" className="btn btn--quiet" onClick={onBack}>
          Back
        </button>
        <button type="button" className="btn" disabled={disabled || busy} onClick={onAgain}>
          {busy ? 'Checking' : 'Check again'}
        </button>
        <button type="button" className="btn btn--primary" disabled={!canGoOn || busy} onClick={onContinue}>
          Continue
        </button>
      </div>
    </div>
  );
}

/**
 * Step 3: what the migration copies, what happens, what is deleted later,
 * and the identity check in front of "Start migration".
 *
 * @param {{
 *   target: 'sqlite' | 'postgres',
 *   source: 'sqlite' | 'postgres',
 *   label: string,
 *   rows: Record<string, number>,
 *   sizeBytes: number,
 *   createDatabase: boolean,
 *   role: string | null,
 *   database: string,
 *   underPm2: boolean,
 *   removal: { paths: string[], tables: string[], envKeys: string[] },
 *   sourceDatabase: { database: string, user: string } | null,
 *   identity: React.ReactNode,
 *   confirmed: boolean,
 *   error: string | null,
 *   disabled: boolean,
 *   onBack: () => void,
 *   onStart: () => Promise<void>,
 * }} props - `label` names the target, `rows` the rows per table of the
 *   database in use, `role` the dedicated user Hawkeye creates (or null),
 *   `removal` what the first good start on the target deletes, `identity`
 *   the identity check (or the line that it was confirmed).
 */
export function OverviewStep({
  target,
  source,
  label,
  rows,
  sizeBytes,
  createDatabase,
  role,
  database,
  underPm2,
  removal,
  sourceDatabase,
  identity,
  confirmed,
  error,
  disabled,
  onBack,
  onStart,
}) {
  const tables = Object.entries(rows ?? {});
  const total = tables.reduce((sum, [, count]) => sum + count, 0);
  const targetName = CLIENT_NAMES[target];
  const sourceName = CLIENT_NAMES[source];
  const estimate = copyEstimate(total);

  let creates;
  if (target === 'sqlite') {
    creates = (
      <>
        It creates the file <span className="db-em">{label}</span> and runs every migration.
      </>
    );
  } else if (role && createDatabase) {
    creates = (
      <>
        It creates the user <span className="db-em">{role}</span> and the database{' '}
        <span className="db-em">{database}</span> and runs every migration.
      </>
    );
  } else if (createDatabase) {
    creates = (
      <>
        It creates the database <span className="db-em">{database}</span> and runs every migration.
      </>
    );
  } else {
    creates = (
      <>
        It runs every migration on the database <span className="db-em">{database}</span>.
      </>
    );
  }

  return (
    <div className="db-view">
      <StepList current="Overview" />
      <ViewHead title="Overview">
        Everything below is migrated to <span className="db-em">{label}</span>.{' '}
        {estimate.charAt(0).toUpperCase() + estimate.slice(1)} for <span className="num">{formatBytes(sizeBytes)}</span>
        .
      </ViewHead>

      <table className="db-table">
        <thead>
          <tr>
            <th scope="col">Table</th>
            <th scope="col">Holds</th>
            <th scope="col" className="db-table-num">
              Rows
            </th>
          </tr>
        </thead>
        <tbody>
          {tables.map(([name, count]) => (
            <tr key={name}>
              <th scope="row" className="num">
                {name}
              </th>
              <td>{TABLE_HOLDS[name] ?? ''}</td>
              <td className="db-table-num num">{formatCount(count)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>
              <span className="num">{tables.length}</span> tables
            </td>
            <td />
            <td className="db-table-num num">{formatCount(total)}</td>
          </tr>
        </tfoot>
      </table>

      <section aria-labelledby="db-happens">
        <h4 id="db-happens" className="db-panel-title">
          What happens
        </h4>
        <ol className="db-happens">
          <li>
            Hawkeye pauses writing. Deploys and backups wait. Log lines that arrive meanwhile stay in PM2&apos;s log
            files, not in Hawkeye, and alerts on them do not fire.
          </li>
          <li>{creates}</li>
          <li>It copies every table and compares the row counts.</li>
          <li>
            {underPm2
              ? `It restarts on ${targetName}. The restart ends every session: sign in again, then this page shows the result.`
              : `Then you restart Hawkeye, which does not run under PM2. The restart ends every session: sign in again, then this page shows the result.`}
          </li>
          <li>The way back is this assistant, the other way round.</li>
        </ol>
      </section>

      <section className="callout callout--critical callout--stack" aria-labelledby="db-deleted">
        <h4 id="db-deleted" className="db-callout-title">
          <Trash size={15} />
          Deleted after the first good start on {targetName}
        </h4>
        <ul className="db-mono-list">
          {removal.paths.map((file) => (
            <li key={file}>{file}</li>
          ))}
          {removal.tables.map((table) => (
            <li key={table}>{table}</li>
          ))}
          {removal.envKeys.length > 0 && <li>{removal.envKeys.join(', ')} in .env</li>}
        </ul>
        <p className="callout-text">
          {source === 'sqlite'
            ? 'The folder stays, your backups live in it. This is a plain file removal, not a secure wipe. '
            : `The tables are dropped; the database ${sourceDatabase?.database ?? ''} and the user ${sourceDatabase?.user ?? ''} stay. Drop them yourself once you are sure. `}
          If Hawkeye cannot start on {targetName}, it goes back to {sourceName} and deletes nothing.
        </p>
      </section>

      {target === 'postgres' && (
        <p className="callout callout--warning db-secrets">
          <span>
            <strong>Secrets are migrated too.</strong> The MCP key, the backup password, SQL Explorer passwords and
            webhook tokens are stored in plain text. Anyone who can read this database or its dumps can read them.
          </span>
        </p>
      )}

      {identity}
      <StepError text={error} />

      <div className="db-footer">
        <button type="button" className="btn btn--quiet" onClick={onBack}>
          Back
        </button>
        <ConfirmButton
          variant="primary"
          label="Start migration"
          question={`Start the migration to ${targetName}?`}
          choices={[{ label: 'Start', onConfirm: onStart }]}
          disabled={disabled || !confirmed}
          title={confirmed ? undefined : 'Confirm it is you first.'}
        />
      </div>
    </div>
  );
}

/**
 * Icon of a row of the Copy step. A row that was copying when the run ended
 * (`stopped`) shows like one that waits.
 *
 * @param {{ status: 'waiting' | 'copying' | 'done' | 'stopped' }} props
 */
function RowIcon({ status }) {
  if (status === 'done') return <Check className="db-row-icon" data-status="done" size={14} aria-hidden="true" />;
  if (status === 'copying') {
    return <CircleNotch className="db-row-icon spin" data-status="copying" size={14} aria-hidden="true" />;
  }
  return <span className="db-row-icon db-row-icon--waiting" aria-hidden="true" />;
}

/** Words for the status of a row of the Copy step. */
const ROW_WORDS = { waiting: 'Waiting', copying: 'Running', done: 'Done', stopped: 'Stopped' };

/**
 * Step 4: the copy, then the comparison of the counts and the restart, from
 * the migration state; also the end of a run that failed or was cancelled.
 *
 * @param {{
 *   state: { phase: string, copiedRows: number, totalRows: number, error?: string },
 *   tables: { name: string, total: number, copied: number, status: 'waiting' | 'copying' | 'done' }[],
 *   target: 'sqlite' | 'postgres',
 *   source: 'sqlite' | 'postgres',
 *   secondsLeft: number | null,
 *   notice: { type: 'success' | 'error', text: string } | null,
 *   disabled: boolean,
 *   onCancel: () => Promise<void>,
 *   onBack: () => void,
 * }} props - `secondsLeft` is the estimate of the time left, null while
 *   there is none.
 */
export function CopyStep({ state, tables, target, source, secondsLeft, notice, disabled, onCancel, onBack }) {
  const targetName = CLIENT_NAMES[target];
  const sourceName = CLIENT_NAMES[source];
  const { phase } = state;
  const percent = progressPercent(state);
  const ended = phase === 'failed' || phase === 'cancelled';
  const cancellable = phase === 'preparing' || phase === 'copying';
  const compareStatus =
    phase === 'comparing' ? 'copying' : phase === 'restarting' || phase === 'waiting-restart' ? 'done' : 'waiting';
  const restartStatus = phase === 'restarting' || phase === 'waiting-restart' ? 'copying' : 'waiting';

  const heads = {
    preparing: ['Preparing', `Hawkeye prepares ${targetName} and runs every migration there. Writes are paused.`],
    copying: ['Copying', 'Writes are paused. You can close this page, the migration goes on without it.'],
    comparing: ['Comparing row counts', 'Every table is copied. Hawkeye compares the rows on both sides.'],
    restarting: [
      'Restarting',
      `Hawkeye restarts on ${targetName}. The restart ends every session: sign in again when it is back, and this page shows the result.`,
    ],
    'waiting-restart': ['Restart Hawkeye', 'Restart Hawkeye to finish the migration.'],
    failed: ['The migration failed', `Hawkeye writes to ${sourceName} again. Nothing changed in .env.`],
    cancelled: [
      'The migration was cancelled',
      `What this run created on ${targetName} was dropped. Hawkeye writes to ${sourceName} again.`,
    ],
  };
  const [title, text] = heads[phase] ?? heads.copying;

  return (
    <div className="db-view">
      <StepList current="Copy" />
      <ViewHead title={title}>{text}</ViewHead>

      {phase === 'waiting-restart' && (
        <div className="callout callout--warning callout--row" role="status">
          <Warning className="callout-icon" size={15} />
          <div className="callout-body">
            <p className="callout-title">Hawkeye does not run under PM2, so it cannot restart by itself.</p>
            <p className="callout-text">
              Stop it and start it again the way you started it, for example with <code>npm start</code>. Writes stay
              paused until then.
            </p>
          </div>
        </div>
      )}
      {ended && state.error && (
        <div className="callout callout--critical callout--row" role="alert">
          <WarningCircle className="callout-icon" size={15} />
          <div className="callout-body">
            <p className="callout-text db-callout-error">{state.error}</p>
          </div>
        </div>
      )}
      {notice && (
        <div
          className={`settings-notice settings-notice--${notice.type}`}
          role={notice.type === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </div>
      )}

      <div className="db-progress-block">
        <div className="db-progress-head">
          <span className="num">
            {formatCount(state.copiedRows)} of {formatCount(state.totalRows)} rows
          </span>
          <span className="num db-dim">
            {percent}%
            {secondsLeft !== null && phase === 'copying' ? ` · about ${describeSeconds(secondsLeft)} left` : ''}
          </span>
        </div>
        <div
          className="db-progress"
          role="progressbar"
          aria-label="Rows copied"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span className="db-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      </div>

      <ul className="db-rows" aria-live="polite">
        {tables.map((table) => {
          // A run that ended leaves the table it was copying where it stopped.
          const status = ended && table.status === 'copying' ? 'stopped' : table.status;
          return (
            <li key={table.name} className="db-row" data-status={status}>
              <RowIcon status={status} />
              <span className="visually-hidden">{ROW_WORDS[status]}: </span>
              <span className="db-row-name">{table.name}</span>
              {status === 'copying' && (
                <span className="db-row-bar" aria-hidden="true">
                  <span
                    className="db-progress-fill"
                    style={{ width: `${table.total ? Math.round((table.copied / table.total) * 100) : 0}%` }}
                  />
                </span>
              )}
              <span className="db-row-count num">
                {status === 'copying' || status === 'stopped'
                  ? `${formatCount(table.copied)} / ${formatCount(table.total)}`
                  : formatCount(table.total)}
              </span>
            </li>
          );
        })}
        <li className="db-row db-row--step" data-status={compareStatus}>
          <RowIcon status={compareStatus} />
          <span className="visually-hidden">{ROW_WORDS[compareStatus]}: </span>
          <span className="db-row-label">Compare row counts</span>
        </li>
        <li className="db-row db-row--step" data-status={restartStatus}>
          <RowIcon status={restartStatus} />
          <span className="visually-hidden">{ROW_WORDS[restartStatus]}: </span>
          <span className="db-row-label">Restart on {targetName}</span>
        </li>
      </ul>

      <div className="db-footer db-footer--split">
        {cancellable && (
          <>
            <p className="hint">
              Cancel drops what this run created on {targetName} and resumes writing to {sourceName}.
            </p>
            <ConfirmButton
              label="Cancel"
              question="Stop the migration and drop what it created?"
              choices={[{ label: 'Stop migration', danger: true, onConfirm: onCancel }]}
              disabled={disabled}
            />
          </>
        )}
        {ended && (
          <button type="button" className="btn btn--primary db-footer-end" onClick={onBack}>
            Back
          </button>
        )}
      </div>
    </div>
  );
}

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { confirmMethodsOf } from '../../services/passkeys.js';
import { formatBytes } from '../../services/format.js';
import {
  CLIENT_NAMES,
  defaultSslMode,
  describeSeconds,
  fieldsFromUrl,
  forgetMigration,
  formatCount,
  formatWhen,
  mergeMigrationState,
  migrateLabel,
  migrationActive,
  otherClient,
  recallDismissedRun,
  recallMigration,
  rememberDismissedRun,
  rememberMigration,
  remainingSeconds,
  roleNameProblem,
  serverVersionLabel,
  tablesOf,
  targetLabel,
  targetRequest,
  tlsNote,
  canContinue,
} from '../../services/database.js';
import ConfirmButton from '../ConfirmButton.jsx';
import IdentityCheck from './IdentityCheck.jsx';
import { CheckStep, CopyStep, OverviewStep, TargetStep } from './DatabaseAssistant.jsx';
import { CheckCircle, Database, WarningCircle, Warning } from '../Icon.jsx';

/** How often the page asks for the database while Hawkeye restarts. */
const RESTART_POLL_MS = 2000;

/** The PostgreSQL fields of the Target step before anything is typed. */
const EMPTY_FIELDS = Object.freeze({
  host: '',
  port: '5432',
  database: 'hawkeye',
  user: '',
  password: '',
  sslMode: 'require',
  caFile: '',
});

/** Default name of the dedicated user. */
const DEFAULT_ROLE = 'hawkeye';

/**
 * The card of the database in use.
 *
 * @param {{ data: object }} props - The answer of GET /api/settings/database.
 */
function DatabaseCard({ data }) {
  const pg = data.postgres;
  const rowCount = Object.values(data.rows ?? {}).reduce((sum, n) => sum + n, 0);
  const tableCount = Object.keys(data.rows ?? {}).length;
  const tls = pg ? tlsNote(pg.sslMode, pg.host) : null;

  return (
    <section className="db-card" aria-labelledby="db-inuse">
      <div className="db-card-head">
        <span className="db-card-icon">
          <Database size={20} />
        </span>
        <div className="db-card-text">
          <h3 id="db-inuse" className="db-card-title">
            {pg ? `PostgreSQL ${serverVersionLabel(pg.serverVersion)}`.trim() : 'SQLite'}
          </h3>
          <p className="hint">
            {pg ? "Hawkeye's database on a PostgreSQL server." : 'A file on this server. Nothing to run, the default.'}
          </p>
        </div>
        <span className="tag db-inuse">In use</span>
      </div>
      {pg ? (
        <dl className="db-facts">
          <dt>Server</dt>
          <dd className="num">
            {pg.host}:{pg.port}
          </dd>
          <dt>Database</dt>
          <dd className="num">
            {pg.database} · {formatBytes(pg.sizeBytes)}
          </dd>
          <dt>User</dt>
          <dd className="num">
            {pg.user} · {data.passwordSet ? 'password set' : 'no password'}
          </dd>
          <dt>TLS</dt>
          <dd>
            <span className="num">{pg.sslMode}</span>
            {tls && <span className={tls.warn ? 'db-warn' : 'db-dim'}> · {tls.text}</span>}
          </dd>
        </dl>
      ) : (
        <dl className="db-facts">
          <dt>File</dt>
          <dd className="num db-wrap">{data.sqlite?.path}</dd>
          <dt>Size</dt>
          <dd className="num">{formatBytes(data.sqlite?.sizeBytes ?? 0)}</dd>
          <dt>Rows</dt>
          <dd className="num">
            {formatCount(rowCount)} in {tableCount} tables
          </dd>
          <dt>Set in .env</dt>
          <dd className="num">DB_CLIENT=sqlite</dd>
        </dl>
      )}
    </section>
  );
}

/**
 * The outcome of the last migration: when, which way, how many rows and what
 * was removed; the error when Hawkeye went back to the old database; "Old data
 * could not be removed" with "Try again" when the removal failed.
 *
 * @param {{
 *   last: { from: string, to: string, at: number, rows: number, removed: string[], error?: string, cleanupFailed?: string } | null,
 *   extra?: { envKeys?: string[], role?: string | null } | null,
 *   backupFolder?: string | null,
 *   busy: boolean,
 *   disabled: boolean,
 *   onRetry: () => void,
 * }} props - `extra` is what the page knew of the run it watched: the .env
 *   keys that went and the dedicated user it created.
 */
function LastMigration({ last, extra, backupFolder, busy, disabled, onRetry }) {
  if (!last) {
    return (
      <section className="db-section" aria-labelledby="db-last">
        <h3 id="db-last" className="db-section-title">
          Last migration
        </h3>
        <p className="db-text db-dim">None yet.</p>
      </section>
    );
  }
  const from = CLIENT_NAMES[last.from] ?? last.from;
  const to = CLIENT_NAMES[last.to] ?? last.to;

  if (last.error) {
    return (
      <section className="db-section" aria-labelledby="db-last">
        <h3 id="db-last" className="db-section-title">
          Last migration
        </h3>
        <div className="callout callout--critical callout--row">
          <WarningCircle className="callout-icon" size={15} />
          <div className="callout-body">
            <p className="callout-title">
              {formatWhen(last.at)}, {from} to {to}: Hawkeye went back to {from}
            </p>
            <p className="callout-text">{last.error}</p>
            <p className="callout-text">
              {to} keeps a stale copy of the data from that run. Remove it there once you no longer need it.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const keys = last.cleanupFailed ? [] : (extra?.envKeys ?? []);
  return (
    <section className="db-section" aria-labelledby="db-last">
      <h3 id="db-last" className="db-section-title">
        Last migration
      </h3>
      <p className="db-text">
        {formatWhen(last.at)}, {from} to {to}, <span className="num">{formatCount(last.rows)}</span> rows.
        {last.removed?.length > 0 || keys.length > 0 ? ' Removed afterwards:' : ''}
      </p>
      {(last.removed?.length > 0 || keys.length > 0) && (
        <ul className="db-mono-list db-dim">
          {last.removed.map((item) => (
            <li key={item}>{item}</li>
          ))}
          {keys.length > 0 && <li>{keys.join(', ')} from .env</li>}
        </ul>
      )}
      {(extra?.role || backupFolder) && (
        <p className="hint">
          {extra?.role ? `The login used to create the user ${extra.role} was not stored. ` : ''}
          {backupFolder ? `Backups stay in ${backupFolder}.` : ''}
        </p>
      )}
      {last.cleanupFailed && (
        <div className="callout callout--warning callout--row">
          <Warning className="callout-icon" size={15} />
          <div className="callout-body">
            <p className="callout-title">Old data could not be removed</p>
            <p className="callout-text">{last.cleanupFailed}</p>
          </div>
          <div className="callout-actions">
            <ConfirmButton
              label={busy ? 'Removing' : 'Try again'}
              size="sm"
              disabled={disabled || busy}
              question={
                last.from === 'sqlite'
                  ? 'Delete the old SQLite file and its -wal and -shm files? This cannot be undone.'
                  : "Drop Hawkeye's tables from the old PostgreSQL database? Other tables stay. This cannot be undone."
              }
              choices={[{ label: 'Remove', danger: true, onConfirm: onRetry }]}
            />
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * Settings page of Hawkeye's own database: the database in use, the last
 * migration, and the assistant that migrates every row to the other client
 * (SQLite or PostgreSQL). The assistant replaces the page while it runs,
 * like the restore views of the Backup page: Target, Check, Overview, then
 * the copy, which follows `db_migration_progress` over the WebSocket and
 * GET /api/settings/database (the migrate request answers only when the run
 * ends and may be cut by a proxy, so its answer is never the only source).
 *
 * Hawkeye restarts at the end of a migration, which ends every session. The
 * page leaves a note in sessionStorage (no password) before that, so the
 * page after the next sign-in shows the outcome as the Done step.
 *
 * The target password lives in this component's state only and is cleared
 * when the assistant closes, its run starts or the page unmounts.
 *
 * @param {{
 *   csrfToken: string | null,
 *   onCsrfRefresh: () => Promise<string>,
 *   migrationState: object | null,
 *   wsConnected: boolean,
 *   onTitle?: (title: string | null) => void,
 *   startAssistant?: boolean,
 * }} props - `startAssistant` opens the assistant at its first step once the
 *   page has loaded (the first-run card).
 *   `migrationState` is the latest `db_migration_progress` message, null
 *   until one arrived. `onTitle` sets the title of the Settings header
 *   while the assistant is open (null for the page's own title).
 */
export default function DatabaseSettings({
  csrfToken,
  onCsrfRefresh,
  migrationState,
  wsConnected,
  onTitle,
  startAssistant = false,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState(null);
  /** The state of the running or last run of this process, merged from every source. */
  const [live, setLive] = useState(migrationState ?? null);
  /** The step of the assistant before the run: 'Target', 'Check', 'Overview', or null. */
  const [step, setStep] = useState(null);
  const [fields, setFields] = useState(EMPTY_FIELDS);
  /** Whether the TLS mode was picked; until then it follows the host. */
  const [sslPicked, setSslPicked] = useState(false);
  const [sqlitePath, setSqlitePath] = useState('');
  const [urlText, setUrlText] = useState('');
  const [urlError, setUrlError] = useState(null);
  const [check, setCheck] = useState(null);
  const [createRole, setCreateRole] = useState(true);
  const [roleName, setRoleName] = useState(DEFAULT_ROLE);
  /** @type {[null | 'check' | 'cleanup', Function]} */
  const [busy, setBusy] = useState(null);
  const [stepError, setStepError] = useState(null);
  /** The answer of GET /api/auth/sign-in, for the identity check of the Overview step. */
  const [signIn, setSignIn] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  /** Id of an ended run whose view was closed, kept in sessionStorage across visits. */
  const [dismissed, setDismissed] = useState(() => recallDismissedRun());
  /** The note of a run that restarted Hawkeye, from before the sign-in. */
  const [note, setNote] = useState(() => recallMigration());
  /** The Done step: the note and the outcome of its run. */
  const [done, setDone] = useState(null);
  const [backupFolder, setBackupFolder] = useState(null);

  /** First sample of the copy the page saw, for the time left: `{ id, at, copied }`. */
  const firstSample = useRef(null);
  /** Id of a run the page saw before its restart, so the length of its copy is known. */
  const watched = useRef(null);
  /** The dedicated user of the run this page started. */
  const startedRole = useRef(null);
  const pageRef = useRef(null);

  /**
   * Read the Database page from the server and merge its migration state.
   *
   * @returns {Promise<object>} The answer of GET /api/settings/database.
   */
  const load = useCallback(async () => {
    const payload = await fetchJson('/api/settings/database');
    setData(payload);
    setLive((current) => mergeMigrationState(current, payload.migration));
    return payload;
  }, []);

  useEffect(() => {
    load()
      .catch((err) => setNotice({ type: 'error', text: `Failed to load the database settings: ${err.message}` }))
      .finally(() => setLoading(false));
  }, [load]);

  // Every progress message of the WebSocket.
  useEffect(() => {
    if (migrationState) setLive((current) => mergeMigrationState(current, migrationState));
  }, [migrationState]);

  // Messages sent while the socket was down are lost: read the state again.
  const wasConnected = useRef(wsConnected);
  useEffect(() => {
    if (wsConnected && !wasConnected.current) load().catch(() => {});
    wasConnected.current = wsConnected;
  }, [wsConnected, load]);

  const running = migrationActive(live);
  const showRun = Boolean(live) && (running || dismissed !== live.id);
  const view = showRun ? 'Copy' : (step ?? 'rest');
  const source = data?.client ?? 'sqlite';
  const target = showRun ? (live.direction === 'to-sqlite' ? 'sqlite' : 'postgres') : otherClient(source);

  // The first sample of a copy, and which runs the page saw before their end.
  useEffect(() => {
    if (!live) return;
    if (['preparing', 'copying', 'comparing'].includes(live.phase)) watched.current = live.id;
    if (live.phase === 'copying' && firstSample.current?.id !== live.id) {
      firstSample.current = { id: live.id, at: Date.now(), copied: live.copiedRows };
    }
  }, [live]);

  // Before the restart: leave the note for the page after the next sign-in,
  // then ask for the database until Hawkeye is back. The answer after the
  // restart is a 401 (the restart ends the session), which opens the login.
  const restartPhase = live?.phase === 'restarting' || live?.phase === 'waiting-restart' ? live.phase : null;
  useEffect(() => {
    if (!restartPhase) return undefined;
    if (recallMigration()?.id !== live.id) {
      const fresh = {
        id: live.id,
        to: live.direction === 'to-sqlite' ? 'sqlite' : 'postgres',
        startedAt: live.startedAt,
        rows: live.copiedRows,
        role: startedRole.current,
        envKeys: data?.sourceRemoval?.envKeys ?? [],
        ...(watched.current === live.id ? { endedAt: Date.now() } : {}),
      };
      rememberMigration(fresh);
      setNote(fresh);
    }
    const timer = setInterval(() => load().catch(() => {}), RESTART_POLL_MS);
    return () => clearInterval(timer);
    // The run's id and phase decide; the rest of the note is read once.
  }, [restartPhase, live?.id, load]);

  // After the restart: the note and the outcome on the new start make the Done step.
  useEffect(() => {
    if (!data || !note || migrationActive(live)) return;
    const last = data.lastMigration;
    if (last && last.at >= note.startedAt) setDone({ note, last });
    forgetMigration();
    setNote(null);
  }, [data, note, live]);

  // Backups stay where they were; the Done step says where.
  useEffect(() => {
    if (!done || done.last.error || done.last.from !== 'sqlite') return;
    fetchJson('/api/backups')
      .then((payload) => setBackupFolder(payload.settings?.folder ?? null))
      .catch(() => setBackupFolder(null));
  }, [done]);

  // The header names the assistant while it is open.
  const title = view === 'rest' ? null : migrateLabel(target === 'postgres' ? 'sqlite' : 'postgres');
  useEffect(() => {
    onTitle?.(title);
  }, [title, onTitle]);
  useEffect(() => () => onTitle?.(null), [onTitle]);

  // Once a run started the target password is not needed any more, nor a
  // pasted URL that may hold it.
  useEffect(() => {
    if (!showRun) return;
    setFields((current) => (current.password ? { ...current, password: '' } : current));
    setUrlText('');
  }, [showRun]);

  // The identity check of the Overview step reads the sign-in state.
  useEffect(() => {
    if (step !== 'Overview') return;
    fetchJson('/api/auth/sign-in')
      .then((state) => {
        setNow(Date.now());
        setSignIn(state);
      })
      .catch((err) => setStepError(`Failed to load the sign-in settings: ${err.message}`));
  }, [step]);

  const confirmedUntil = signIn?.confirmedUntil ?? 0;
  useEffect(() => {
    if (!confirmedUntil) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(confirmedUntil - Date.now(), 0) + 100);
    return () => clearTimeout(timer);
  }, [confirmedUntil]);

  // A new view starts at its top.
  useEffect(() => {
    pageRef.current?.closest('.settings-body')?.scrollTo({ top: 0 });
  }, [view]);

  /**
   * Send a JSON request with a fresh CSRF token.
   *
   * @param {string} url
   * @param {object} body
   * @returns {Promise<object>}
   */
  function send(url, body) {
    return fetchWithCsrf(url, {
      onCsrfRefresh,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /**
   * Send the migrate request, which answers only when the run ends, outside
   * the queue of `fetchWithCsrf`: that queue sends one state-changing request
   * after the other, so Cancel would wait behind it until the run is over.
   * The server takes the single-use token as the request arrives; later
   * requests fetch a fresh one.
   *
   * @param {object} body
   * @returns {Promise<object>}
   */
  async function sendMigrate(body) {
    const token = await onCsrfRefresh();
    try {
      return await fetchJson('/api/database/migrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify(body),
      });
    } finally {
      // The page may be gone after the restart; a failed refresh is harmless.
      onCsrfRefresh().catch(() => {});
    }
  }

  /** The TLS mode in effect: the one picked, else the default for the host. */
  const sslMode = sslPicked ? fields.sslMode : defaultSslMode(fields.host.trim());

  /** Open the assistant at its first step with an empty form. */
  function openAssistant() {
    setFields({ ...EMPTY_FIELDS });
    setSslPicked(false);
    setSqlitePath(data?.defaultSqlitePath ?? '');
    setUrlText('');
    setUrlError(null);
    setCheck(null);
    setCreateRole(true);
    setRoleName(DEFAULT_ROLE);
    setStepError(null);
    setNotice(null);
    setDone(null);
    setStep('Target');
  }

  // The first-run card opens the assistant, once, as soon as the page has its data
  // (the default SQLite path of the way back comes from there) and no run is shown.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!startAssistant || autoOpened.current || !data || showRun) return;
    autoOpened.current = true;
    openAssistant();
    // openAssistant only reads `data`, which is in the list.
  }, [startAssistant, data, showRun]);

  /** Close the assistant and forget what was typed, the password first. */
  function closeAssistant() {
    setFields({ ...EMPTY_FIELDS });
    setUrlText('');
    setUrlError(null);
    setCheck(null);
    setSignIn(null);
    setStepError(null);
    setStep(null);
  }

  /**
   * @param {string} name
   * @param {string} value
   */
  function setField(name, value) {
    setFields((current) => ({ ...current, [name]: value }));
  }

  /** Fill the fields from the pasted URL; a URL that does not parse changes nothing. */
  function fillFromUrl() {
    const parsed = fieldsFromUrl(urlText);
    if (!parsed) {
      setUrlError(
        'This is no PostgreSQL URL. It starts with postgres:// or postgresql://, and a % in it is written %25.',
      );
      return;
    }
    setFields((current) => ({ ...current, ...parsed, port: String(parsed.port) }));
    if (parsed.sslMode) setSslPicked(true);
    setUrlText('');
    setUrlError(null);
  }

  /** Step 2: check the target and show the checklist. */
  async function runCheck() {
    setBusy('check');
    setStepError(null);
    try {
      const result = await send('/api/database/check', targetRequest(target, { ...fields, sslMode }, sqlitePath));
      setCheck(result);
      setStep('Check');
    } catch (err) {
      setStepError(err.message ?? 'The check failed.');
    } finally {
      setBusy(null);
    }
  }

  const offerRole = Boolean(check?.plan?.offerRole && check?.plan?.createDatabase);
  const withRole = target === 'postgres' && offerRole && createRole;
  const roleProblem = withRole ? roleNameProblem(roleName) : null;

  /**
   * Start the migration. The request answers when the run ended and may be
   * cut on the way (a proxy timeout); the state of the server decides what
   * happened, the error of the request is shown only when no new run exists.
   *
   * @returns {Promise<void>}
   */
  async function startMigration() {
    const before = live?.id ?? null;
    const body = targetRequest(target, { ...fields, sslMode }, sqlitePath);
    if (target === 'postgres') body.createRole = withRole ? { name: roleName } : null;
    startedRole.current = withRole ? roleName : null;
    setStepError(null);
    try {
      const answer = await sendMigrate(body);
      setLive((current) => mergeMigrationState(current, answer.migration));
    } catch (err) {
      if (err.payload?.needsConfirmation)
        setSignIn((current) => (current ? { ...current, confirmedUntil: 0 } : current));
      let state = null;
      try {
        state = (await load()).migration;
      } catch {
        // Hawkeye may be restarting; the WebSocket and the next read tell.
      }
      if (state && state.id !== before) return;
      setStepError(err.message ?? 'The migration did not start.');
    }
  }

  /** Cancel the running copy. */
  async function cancelRun() {
    setNotice(null);
    try {
      const { cancelled } = await send('/api/database/cancel', {});
      if (!cancelled) setNotice({ type: 'error', text: 'The migration is past the point where it can be cancelled.' });
    } catch (err) {
      setNotice({ type: 'error', text: err.message ?? 'Cancel failed.' });
    }
  }

  /** Close the view of an ended run and go back to the page. */
  function leaveRun() {
    setDismissed(live?.id ?? null);
    rememberDismissedRun(live?.id ?? null);
    setNotice(null);
    closeAssistant();
    load().catch(() => {});
  }

  /** Try again to remove the old data of the last migration. */
  async function retryCleanup() {
    setBusy('cleanup');
    setNotice(null);
    try {
      const { removed } = await send('/api/database/cleanup', {});
      setNotice({
        type: 'success',
        text: removed?.length ? `Old data removed: ${removed.join(', ')}.` : 'Old data removed.',
      });
    } catch (err) {
      setNotice({ type: 'error', text: err.message ?? 'The removal failed.' });
    } finally {
      setBusy(null);
      load().catch(() => {});
    }
  }

  if (loading) {
    return (
      <div className="settings-page database-page">
        <div className="settings-skeleton" />
        <div className="settings-skeleton" />
        <div className="settings-skeleton" />
      </div>
    );
  }

  if (!data) {
    return (
      <div ref={pageRef} className="settings-page database-page">
        {notice && (
          <div className="settings-notice settings-notice--error" role="alert">
            {notice.text}
          </div>
        )}
      </div>
    );
  }

  const disabled = !csrfToken;

  if (view === 'Copy') {
    return (
      <div ref={pageRef} className="settings-page database-page">
        <CopyStep
          state={live}
          tables={tablesOf(live, data.rows)}
          target={target}
          source={target === 'postgres' ? 'sqlite' : 'postgres'}
          secondsLeft={
            firstSample.current?.id === live.id ? remainingSeconds(firstSample.current, live, Date.now()) : null
          }
          notice={notice}
          disabled={disabled}
          onCancel={cancelRun}
          onBack={leaveRun}
        />
      </div>
    );
  }

  if (view === 'Target') {
    return (
      <div ref={pageRef} className="settings-page database-page">
        <TargetStep
          target={target}
          fields={fields}
          sslMode={sslMode}
          onField={setField}
          onSslMode={(mode) => {
            setSslPicked(true);
            setField('sslMode', mode);
          }}
          urlText={urlText}
          onUrlText={(text) => {
            setUrlText(text);
            setUrlError(null);
          }}
          urlError={urlError}
          onFillUrl={fillFromUrl}
          sqlitePath={sqlitePath}
          onSqlitePath={setSqlitePath}
          source={data.postgres}
          envKeys={data.sourceRemoval?.envKeys ?? []}
          error={stepError}
          busy={busy === 'check'}
          disabled={disabled}
          onCancel={closeAssistant}
          onCheck={runCheck}
        />
      </div>
    );
  }

  const label =
    target === 'postgres' ? targetLabel({ ...fields, host: fields.host.trim(), user: fields.user.trim() }) : sqlitePath;

  if (view === 'Check' && check) {
    return (
      <div ref={pageRef} className="settings-page database-page">
        <CheckStep
          label={label}
          check={check}
          offerRole={target === 'postgres' && offerRole}
          login={fields.user.trim()}
          createRole={createRole}
          onCreateRole={setCreateRole}
          roleName={roleName}
          onRoleName={setRoleName}
          roleProblem={roleProblem}
          canGoOn={canContinue(check.items) && !roleProblem}
          error={stepError}
          busy={busy === 'check'}
          disabled={disabled}
          onBack={() => {
            setStepError(null);
            setStep('Target');
          }}
          onAgain={runCheck}
          onContinue={() => {
            setStepError(null);
            setStep('Overview');
          }}
        />
      </div>
    );
  }

  if (view === 'Overview' && check) {
    const confirmed = confirmedUntil > now;
    const until = new Date(confirmedUntil).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const storedLogin = withRole ? { ...fields, user: roleName } : fields;
    const identity = !signIn ? null : confirmed ? (
      <p className="hint">
        Confirmed with {signIn.confirmedWith === 'passkey' ? 'a passkey' : 'your password'}. Start the migration before{' '}
        <span className="num">{until}</span>.
      </p>
    ) : (
      <IdentityCheck
        methods={confirmMethodsOf(signIn)}
        intro="The migration changes where your sign-in data lives."
        csrfToken={csrfToken}
        onCsrfRefresh={onCsrfRefresh}
        onConfirmed={(state) => {
          setNow(Date.now());
          setSignIn(state);
        }}
      />
    );
    return (
      <div ref={pageRef} className="settings-page database-page">
        <OverviewStep
          target={target}
          source={source}
          label={
            target === 'postgres'
              ? targetLabel({ ...storedLogin, host: storedLogin.host.trim(), user: storedLogin.user.trim() })
              : sqlitePath.trim()
          }
          rows={data.rows}
          sizeBytes={(data.sqlite ?? data.postgres)?.sizeBytes ?? 0}
          createDatabase={Boolean(check.plan?.createDatabase)}
          role={withRole ? roleName : null}
          database={fields.database.trim() || 'hawkeye'}
          underPm2={Boolean(data.underPm2)}
          removal={data.sourceRemoval ?? { paths: [], tables: [], envKeys: [] }}
          sourceDatabase={data.postgres}
          identity={identity}
          confirmed={confirmed}
          error={stepError}
          disabled={disabled}
          onBack={() => {
            setStepError(null);
            setStep('Check');
          }}
          onStart={startMigration}
        />
      </div>
    );
  }

  // The page at rest, with the outcome of the run on top when it just restarted Hawkeye.
  const last = data.lastMigration;
  const doneOk = done && !done.last.error;
  const doneSeconds = done?.note?.endedAt ? (done.note.endedAt - done.note.startedAt) / 1000 : null;
  const restartedAt = done
    ? new Date(done.last.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '';
  const migrateSection = (
    <section className="db-section" aria-labelledby="db-migrate">
      <h3 id="db-migrate" className="db-section-title">
        {migrateLabel(source)}
      </h3>
      <p className="db-text db-measure">
        {source === 'sqlite'
          ? 'Hawkeye creates the database and its tables, copies every row, logs and metrics included, compares the counts and restarts on PostgreSQL. The way back to SQLite works the same.'
          : 'The same assistant, the other way round: every row goes into a new SQLite file, then Hawkeye drops its tables here.'}
      </p>
      <div>
        <button
          type="button"
          className={`btn${source === 'sqlite' ? ' btn--primary' : ''}`}
          disabled={disabled}
          onClick={openAssistant}
        >
          {migrateLabel(source)}
        </button>
      </div>
    </section>
  );
  const lastSection = (
    <LastMigration
      last={last}
      extra={done && last && done.last.at === last.at ? done.note : null}
      backupFolder={doneOk ? backupFolder : null}
      busy={busy === 'cleanup'}
      disabled={disabled}
      onRetry={retryCleanup}
    />
  );

  return (
    <div ref={pageRef} className="settings-page database-page">
      {done && doneOk && (
        <div className="db-banner db-banner--success" role="status">
          <CheckCircle className="db-banner-icon" size={20} />
          <div>
            <p className="db-banner-title">Hawkeye runs on {CLIENT_NAMES[done.last.to]}</p>
            <p className="db-text">
              <span className="num">{formatCount(done.last.rows)}</span> rows migrated and compared
              {doneSeconds !== null && doneSeconds > 0 ? (
                <>
                  {' '}
                  in <span className="num">{describeSeconds(doneSeconds)}</span>
                </>
              ) : null}
              . Restarted at <span className="num">{restartedAt}</span>.
            </p>
          </div>
        </div>
      )}
      {done && !doneOk && (
        <div className="db-banner db-banner--critical" role="alert">
          <WarningCircle className="db-banner-icon" size={20} />
          <div>
            <p className="db-banner-title">Hawkeye is back on {CLIENT_NAMES[done.last.from]}</p>
            <p className="db-text">
              It could not start on {CLIENT_NAMES[done.last.to]}, so it went back and deleted nothing. The reason is
              under Last migration.
            </p>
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
      <DatabaseCard data={data} />
      {last ? (
        <>
          {lastSection}
          {migrateSection}
        </>
      ) : (
        <>
          {migrateSection}
          {lastSection}
        </>
      )}
      <p className="hint db-footnote">
        The database keys in .env (DB_CLIENT, SQLITE_DB_PATH, PG_*) change only here. The General page shows them read
        only, and backups never carry them.
      </p>
    </div>
  );
}

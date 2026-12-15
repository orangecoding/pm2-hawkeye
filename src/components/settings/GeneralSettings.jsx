/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { confirmMethodsOf } from '../../services/passkeys.js';
import IdentityCheck from './IdentityCheck.jsx';

/**
 * Human-readable presentation for each known .env key.
 *
 * The page previously rendered whatever the server returned as a flat list of
 * SCREAMING_SNAKE_CASE labels, which asked the reader to already know what
 * every variable did and in what unit. Keys not listed here still render, in
 * the "Other" group, using the raw key as the label.
 */
const FIELD_META = {
  HOST: { group: 'Server', label: 'Bind address', hint: 'Network interface the dashboard listens on.' },
  PORT: { group: 'Server', label: 'Port', hint: 'HTTP and WebSocket port.' },
  TRUST_PROXY: {
    group: 'Server',
    label: 'Behind a reverse proxy',
    hint: 'Set to 1 when a proxy sets X-Forwarded-For and X-Forwarded-Proto.',
  },
  COOKIE_SECURE: {
    group: 'Server',
    label: 'Secure cookies',
    hint: 'auto, always, or never. Use always when the dashboard is served over HTTPS.',
  },

  AUTH_USERNAME: { group: 'Sign in', label: 'Username', hint: 'Case-insensitive and trimmed on login.' },
  AUTH_FORCE_PASSWORD_LOGIN: {
    group: 'Sign in',
    label: 'Force password sign-in',
    hint: 'Emergency access: 1 keeps the password sign-in on even when it is turned off on the Sign-in page.',
  },
  SESSION_TTL_MS: {
    group: 'Sign in',
    label: 'Session lifetime',
    unit: 'ms',
    hint: 'How long a signed-in session stays valid. 28800000 is 8 hours.',
  },

  AUTH_MIN_RESPONSE_MS: {
    group: 'Brute-force protection',
    label: 'Minimum login response time',
    unit: 'ms',
    hint: 'Every login attempt takes at least this long, so a wrong username cannot be told apart from a wrong password by timing.',
  },
  LOGIN_WINDOW_MS: {
    group: 'Brute-force protection',
    label: 'Attempt window',
    unit: 'ms',
    hint: 'Sliding window used to count login attempts.',
  },
  LOGIN_MAX_REQUESTS: {
    group: 'Brute-force protection',
    label: 'Attempts per window',
    hint: 'Attempts allowed inside the window before requests are refused.',
  },
  LOGIN_FAILURE_WINDOW_MS: {
    group: 'Brute-force protection',
    label: 'Failure window',
    unit: 'ms',
    hint: 'Three failed logins within this period trigger a lockout.',
  },
  LOGIN_MAX_LOCKOUT_MS: {
    group: 'Brute-force protection',
    label: 'Lockout',
    unit: 'ms',
    hint: 'How long a client stays locked out after three failed logins.',
  },
  UNAUTH_WINDOW_MS: {
    group: 'Brute-force protection',
    label: 'Anonymous request window',
    unit: 'ms',
    hint: 'Rate-limit window for requests without a session.',
  },
  UNAUTH_MAX_REQUESTS: {
    group: 'Brute-force protection',
    label: 'Anonymous requests per window',
    hint: 'Requests allowed without a session before throttling kicks in.',
  },
  UNAUTH_PENALTY_MS: {
    group: 'Brute-force protection',
    label: 'Anonymous throttle delay',
    unit: 'ms',
    hint: 'Delay applied once the anonymous limit is exceeded.',
  },

  MAX_LOG_BYTES_PER_FILE: {
    group: 'Logs and retention',
    label: 'Maximum bytes read per log file',
    unit: 'bytes',
    hint: 'Cap on how much of each PM2 log file is read. 5242880 is 5 MB.',
  },
  METRICS_RETENTION_MS: {
    group: 'Logs and retention',
    label: 'Keep metrics for',
    unit: 'ms',
    hint: 'How long CPU and memory samples are stored. 86400000 is 24 hours.',
  },
  LOGS_RETENTION_MS: {
    group: 'Logs and retention',
    label: 'Keep logs for',
    unit: 'ms',
    hint: 'How long stored log lines are kept. 1209600000 is 14 days.',
  },

  DEPLOY_BASE_DIR: {
    group: 'Deployments',
    label: 'Deploy directory',
    hint: 'Base directory repositories are cloned into, relative to the app root unless absolute.',
  },
};

/**
 * The database keys, shown read only: the migration assistant on the
 * Database page is the only thing that changes them. `PG_PASSWORD` is never
 * sent to the browser, the page shows whether it is set.
 */
const DATABASE_KEYS = [
  { key: 'DB_CLIENT', label: 'Database', fallback: 'sqlite' },
  { key: 'SQLITE_DB_PATH', label: 'SQLite location' },
  { key: 'PG_HOST', label: 'PostgreSQL host' },
  { key: 'PG_PORT', label: 'PostgreSQL port' },
  { key: 'PG_DATABASE', label: 'PostgreSQL database' },
  { key: 'PG_USER', label: 'PostgreSQL user' },
  { key: 'PG_PASSWORD', label: 'PostgreSQL password' },
  { key: 'PG_SSLMODE', label: 'PostgreSQL TLS' },
  { key: 'PG_SSL_CA', label: 'PostgreSQL CA file' },
];

/** Every .env key that is not part of the General form. */
const DATABASE_KEY_NAMES = new Set([...DATABASE_KEYS.map((entry) => entry.key), 'DB_PREVIOUS_CLIENT']);

/** Order groups are rendered in. Unknown keys collect into "Other". */
const GROUP_ORDER = ['Server', 'Sign in', 'Brute-force protection', 'Logs and retention', 'Deployments', 'Other'];

/**
 * General settings page.
 *
 * Reads all KEY=VALUE pairs from the .env file on the server (via
 * GET /api/settings/general) and renders them grouped by concern with plain
 * labels. Sensitive keys (AUTH_PASSWORD_SALT, AUTH_PASSWORD_HASH, PG_PASSWORD)
 * are never returned by the server; the password is changed on the Sign-in page.
 *
 * On save, the raw env key names and their new values are sent to
 * POST /api/settings/general, which writes them back to .env on disk. A
 * changed `AUTH_` key needs a recent confirmation: the server then answers
 * with `needsConfirmation` and the page shows the identity check above the
 * save button. The database keys are listed read only and not sent back.
 *
 * @param {{
 *   csrfToken: string | null,
 *   onCsrfRefresh: () => Promise<void>,
 *   onOpenPage?: (page: string) => void,
 * }} props - `onOpenPage` switches the Settings page, used by the link to the Database page.
 */
export default function GeneralSettings({ csrfToken, onCsrfRefresh, onOpenPage }) {
  const [fields, setFields] = useState(null);
  const [passwordSet, setPasswordSet] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  /** Sign-in methods for the identity check, set while a save waits for a confirmation. */
  const [confirmMethods, setConfirmMethods] = useState(null);

  // Fetch current .env values on mount.
  useEffect(() => {
    fetchJson('/api/settings/general')
      .then((payload) => {
        setFields(payload.settings ?? {});
        setPasswordSet(Boolean(payload.databasePasswordSet));
      })
      .catch((err) => {
        setNotice({ type: 'error', text: `Failed to load settings: ${err.message}` });
      })
      .finally(() => setLoading(false));
  }, []);

  /**
   * @param {string} key
   * @param {string} value
   */
  function set(key, value) {
    setFields((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSave(e) {
    e.preventDefault();
    if (!csrfToken || !fields) return;
    setSaving(true);
    setNotice(null);
    try {
      await fetchWithCsrf('/api/settings/general', {
        onCsrfRefresh,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: Object.fromEntries(Object.entries(fields).filter(([key]) => !DATABASE_KEY_NAMES.has(key))),
        }),
      });
      setConfirmMethods(null);
      setNotice({ type: 'success', text: 'Saved. Restart pm2-hawkeye for the changes to take effect.' });
    } catch (err) {
      setNotice({ type: 'error', text: err.message ?? 'Save failed.' });
      if (err.payload?.needsConfirmation) await askForConfirmation();
    } finally {
      setSaving(false);
    }
  }

  /**
   * Load what may confirm the identity and show the identity check.
   *
   * @returns {Promise<void>}
   */
  async function askForConfirmation() {
    try {
      setConfirmMethods(confirmMethodsOf(await fetchJson('/api/auth/sign-in')));
    } catch (err) {
      setNotice({ type: 'error', text: `Failed to load the sign-in settings: ${err.message}` });
    }
  }

  if (loading) {
    return (
      <div className="settings-page">
        <div className="settings-skeleton" />
        <div className="settings-skeleton" />
        <div className="settings-skeleton" />
      </div>
    );
  }

  // Without the current values there is nothing safe to save: an empty form
  // would read as "no .env file" and saving it could drop existing keys.
  if (!fields) {
    return (
      <div className="settings-page">
        {notice && <div className={`settings-notice settings-notice--${notice.type}`}>{notice.text}</div>}
      </div>
    );
  }

  const keys = Object.keys(fields).filter((key) => !DATABASE_KEY_NAMES.has(key));
  const databaseRows = DATABASE_KEYS.map((entry) => ({
    ...entry,
    value: entry.key === 'PG_PASSWORD' ? (passwordSet ? 'set' : '') : (fields[entry.key] ?? entry.fallback ?? ''),
  })).filter((entry) => entry.value !== '' || entry.key === 'DB_CLIENT');

  // Bucket every key into its group, keeping unknown keys visible under "Other".
  const grouped = {};
  for (const key of keys) {
    const group = FIELD_META[key]?.group ?? 'Other';
    (grouped[group] ??= []).push(key);
  }

  return (
    <form className="settings-page" onSubmit={handleSave}>
      <p className="hint">
        These are written to the .env file on the server. Restart pm2-hawkeye for them to take effect.
      </p>

      {notice && <div className={`settings-notice settings-notice--${notice.type}`}>{notice.text}</div>}

      {keys.length === 0 && <p className="hint">No .env file found. It will be created when you save.</p>}

      {GROUP_ORDER.filter((group) => grouped[group]?.length).map((group) => (
        <section className="settings-group" key={group}>
          <h3 className="settings-group-title">{group}</h3>
          <div className="settings-group-fields">
            {grouped[group].map((key) => {
              const meta = FIELD_META[key];
              return (
                <div className="field" key={key}>
                  <label htmlFor={`gs-${key}`}>
                    {meta?.label ?? key}
                    {meta?.unit && <span className="settings-unit">{meta.unit}</span>}
                  </label>
                  <input
                    id={`gs-${key}`}
                    className="input"
                    type="text"
                    value={fields[key] ?? ''}
                    onChange={(e) => set(key, e.target.value)}
                    autoComplete="off"
                  />
                  <p className="hint">
                    {meta?.hint ? `${meta.hint} ` : ''}
                    <code>{key}</code>
                  </p>
                </div>
              );
            })}
          </div>
        </section>
      ))}

      <section className="settings-group">
        <h3 className="settings-group-title">Database</h3>
        <div className="settings-group-fields">
          {databaseRows.map((entry) => (
            <div className="field" key={entry.key}>
              <label htmlFor={`gs-${entry.key}`}>{entry.label}</label>
              <input id={`gs-${entry.key}`} className="input" type="text" value={entry.value} readOnly />
              <p className="hint">
                <code>{entry.key}</code>
              </p>
            </div>
          ))}
          <p className="hint">
            These are changed only by the migration assistant.{' '}
            {onOpenPage && (
              <button type="button" className="btn btn--quiet btn--sm" onClick={() => onOpenPage('Database')}>
                Open the Database page
              </button>
            )}
          </p>
        </div>
      </section>

      {confirmMethods && (
        <IdentityCheck
          methods={confirmMethods}
          intro="A changed sign-in key (AUTH_...) needs a fresh confirmation. Confirm, then save again."
          csrfToken={csrfToken}
          onCsrfRefresh={onCsrfRefresh}
          onConfirmed={() => {
            setConfirmMethods(null);
            setNotice({ type: 'success', text: 'Confirmed. Save again to write the changes.' });
          }}
        />
      )}

      <div className="settings-actions">
        <button className="btn btn--primary" type="submit" disabled={saving}>
          {saving ? 'Saving' : 'Save changes'}
        </button>
      </div>
    </form>
  );
}

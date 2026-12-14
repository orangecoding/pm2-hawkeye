/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { describePasskeyError, passkeysSupported, startAuthentication } from '../../services/passkeys.js';
import { Fingerprint, LockSimple } from '../Icon.jsx';

/**
 * Inline "confirm it is you" panel. Changes to the sign-in need a fresh
 * confirmation (POST /api/auth/confirm), so a stolen session cookie alone
 * cannot plant a passkey or set a password. It offers what signs in: the
 * password while the password sign-in is on, a passkey when one exists for
 * this address and the page can use passkeys.
 *
 * @param {{
 *   methods: { password: boolean, passkey: boolean },
 *   intro: string,
 *   csrfToken: string | null,
 *   onCsrfRefresh: () => Promise<string>,
 *   onConfirmed: (state: object) => void,
 * }} props - `methods.passkey` is true when a passkey of this address exists.
 *   `onConfirmed` receives the sign-in state the server answers with.
 */
export default function IdentityCheck({ methods, intro, csrfToken, onCsrfRefresh, onConfirmed }) {
  const [password, setPassword] = useState('');
  /** Which confirmation is running: 'password', 'passkey' or null. */
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const canUsePasskey = methods.passkey && passkeysSupported();

  /**
   * @param {object} body - `{ password }` or `{ passkey }`.
   * @returns {Promise<void>}
   */
  async function confirm(body) {
    const state = await fetchWithCsrf('/api/auth/confirm', {
      onCsrfRefresh,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    onConfirmed(state);
  }

  async function confirmWithPassword(e) {
    e.preventDefault();
    if (!password) return;
    setBusy('password');
    setError(null);
    try {
      await confirm({ password });
      setPassword('');
    } catch (err) {
      const wait = err.payload?.retryAfterSeconds;
      setError(wait ? `${err.message} Try again in about ${wait} second(s).` : err.message);
    } finally {
      setBusy(null);
    }
  }

  async function confirmWithPasskey() {
    setBusy('passkey');
    setError(null);
    try {
      const optionsJSON = await fetchJson('/api/auth/passkey/options', { method: 'POST' });
      let passkey;
      try {
        passkey = await startAuthentication({ optionsJSON });
      } catch (err) {
        throw new Error(describePasskeyError(err), { cause: err });
      }
      await confirm({ passkey });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="identity-check" role="group" aria-labelledby="identity-check-title">
      <p id="identity-check-title" className="identity-check-title">
        <LockSimple size={14} />
        Confirm it is you
      </p>
      <p className="hint">{intro}</p>

      <div className="identity-check-actions">
        {methods.password && (
          <form className="identity-check-password" onSubmit={confirmWithPassword}>
            <input
              className="input"
              type="password"
              value={password}
              placeholder="Current password"
              aria-label="Current password"
              autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
            />
            <button className="btn" type="submit" disabled={!csrfToken || busy !== null || !password}>
              {busy === 'password' ? 'Checking' : 'Confirm'}
            </button>
          </form>
        )}

        {canUsePasskey && (
          <button
            type="button"
            className={`btn${methods.password ? '' : ' btn--primary'}`}
            disabled={!csrfToken || busy !== null}
            onClick={confirmWithPasskey}
          >
            <Fingerprint size={14} />
            {busy === 'passkey' ? 'Waiting for the passkey' : 'Confirm with a passkey'}
          </button>
        )}
      </div>

      {!methods.password && !canUsePasskey && (
        <p className="hint">
          The password sign-in is off and this page cannot use a passkey of this address. Open Hawkeye over HTTPS by the
          address its passkeys were added on.
        </p>
      )}

      {error && (
        <p className="identity-check-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

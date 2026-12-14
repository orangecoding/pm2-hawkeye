/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { formatDateTime } from '../../services/format.js';
import {
  MIN_PASSWORD_LENGTH,
  confirmMethodsOf,
  describePasskeyError,
  passkeysSupported,
  startRegistration,
  suggestPasskeyName,
} from '../../services/passkeys.js';
import ConfirmButton from '../ConfirmButton.jsx';
import { Fingerprint, Trash } from '../Icon.jsx';
import IdentityCheck from './IdentityCheck.jsx';
import { Toggle } from './SettingsControls.jsx';

/**
 * Settings page of the sign-in: passkeys, the switch that turns the password
 * sign-in off, and the password itself.
 *
 * Every change here needs a recent confirmation that it is the administrator
 * (see IdentityCheck); until then the controls are locked. The server checks
 * the same, so the lock in the page is only a convenience.
 *
 * @param {{ csrfToken: string | null, onCsrfRefresh: () => Promise<string> }} props
 */
export default function SignInSettings({ csrfToken, onCsrfRefresh }) {
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState(null);
  /** Re-set when the confirmation runs out, so the controls lock again. */
  const [now, setNow] = useState(() => Date.now());
  const [passkeyName, setPasskeyName] = useState(() => suggestPasskeyName());
  const [adding, setAdding] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const supported = passkeysSupported();

  useEffect(() => {
    fetchJson('/api/auth/sign-in')
      .then(setState)
      .catch((err) => setNotice({ type: 'error', text: `Failed to load the sign-in settings: ${err.message}` }))
      .finally(() => setLoading(false));
  }, []);

  const confirmedUntil = state?.confirmedUntil ?? 0;
  useEffect(() => {
    if (!confirmedUntil) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(confirmedUntil - Date.now(), 0) + 100);
    return () => clearTimeout(timer);
  }, [confirmedUntil]);

  /**
   * Take a fresh sign-in state from the server.
   *
   * @param {object} next
   */
  function applyState(next) {
    setNow(Date.now());
    setState(next);
  }

  /**
   * Send a change of the sign-in.
   *
   * @param {string} url
   * @param {string} method
   * @param {object} [body]
   * @returns {Promise<object>}
   */
  function send(url, method, body) {
    return fetchWithCsrf(url, {
      onCsrfRefresh,
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /**
   * Show a refused change. A refusal for a missing confirmation locks the page.
   *
   * @param {Error & { payload?: object }} err
   */
  function showError(err) {
    if (err.payload?.needsConfirmation) setState((prev) => ({ ...prev, confirmedUntil: 0 }));
    setNotice({ type: 'error', text: err.message ?? 'The change failed.' });
  }

  async function addPasskey(e) {
    e.preventDefault();
    setAdding(true);
    setNotice(null);
    try {
      const optionsJSON = await send('/api/auth/passkeys/options', 'POST', {});
      let response;
      try {
        response = await startRegistration({ optionsJSON });
      } catch (err) {
        throw new Error(describePasskeyError(err), { cause: err });
      }
      const next = await send('/api/auth/passkeys', 'POST', { name: passkeyName, response });
      applyState(next);
      setNotice({ type: 'success', text: `Passkey "${passkeyName.trim()}" added. It signs in on ${next.rpId}.` });
    } catch (err) {
      showError(err);
    } finally {
      setAdding(false);
    }
  }

  async function removePasskey(passkey) {
    setNotice(null);
    try {
      applyState(await send(`/api/auth/passkeys/${encodeURIComponent(passkey.id)}`, 'DELETE'));
      setNotice({ type: 'success', text: `Passkey "${passkey.name}" removed.` });
    } catch (err) {
      showError(err);
    }
  }

  async function setPasswordLogin(enabled) {
    setNotice(null);
    try {
      applyState(await send('/api/auth/password-login', 'POST', { enabled }));
      setNotice({
        type: 'success',
        text: enabled ? 'The password signs in again.' : 'Password sign-in is off. Only passkeys sign in now.',
      });
    } catch (err) {
      showError(err);
    }
  }

  async function savePassword(e) {
    e.preventDefault();
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setNotice({ type: 'error', text: `The password needs at least ${MIN_PASSWORD_LENGTH} characters.` });
      return;
    }
    if (newPassword !== repeatPassword) {
      setNotice({ type: 'error', text: 'The two passwords differ.' });
      return;
    }
    setSavingPassword(true);
    setNotice(null);
    try {
      // Sent as typed: the login compares the password untrimmed.
      await send('/api/auth/password', 'POST', { password: newPassword });
      setNewPassword('');
      setRepeatPassword('');
      setNotice({ type: 'success', text: 'Password saved. Restart pm2-hawkeye for it to take effect.' });
    } catch (err) {
      showError(err);
    } finally {
      setSavingPassword(false);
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

  if (!state) {
    return (
      <div className="settings-page">
        {notice && <div className={`settings-notice settings-notice--${notice.type}`}>{notice.text}</div>}
      </div>
    );
  }

  const confirmed = confirmedUntil > now;
  const locked = !confirmed || !csrfToken;
  const lockedTitle = confirmed ? undefined : 'Confirm it is you first.';
  const methods = confirmMethodsOf(state);
  const passkeyHere = methods.passkey;
  const { setting: passwordOn, forced } = state.passwordLogin;
  const canTurnOff = state.passkeys.length > 0 && state.confirmedWith === 'passkey';
  const until = new Date(confirmedUntil).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="settings-page">
      {notice && (
        <div
          className={`settings-notice settings-notice--${notice.type}`}
          role={notice.type === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </div>
      )}

      {confirmed ? (
        <p className="hint">
          Confirmed with {state.confirmedWith === 'passkey' ? 'a passkey' : 'your password'}. Changes here stay unlocked
          until <span className="num">{until}</span>.
        </p>
      ) : (
        <IdentityCheck
          methods={methods}
          intro="Changes on this page need a fresh confirmation, so a stolen session cannot add its own passkey or set a password."
          csrfToken={csrfToken}
          onCsrfRefresh={onCsrfRefresh}
          onConfirmed={applyState}
        />
      )}

      <section className="settings-group" aria-labelledby="signin-passkeys-title">
        <h3 id="signin-passkeys-title" className="settings-group-title">
          Passkeys
        </h3>
        <p className="hint">
          A passkey signs in with the fingerprint, face or PIN of this device, or with your phone. There is nothing to
          guess and nothing a fake page could catch. A passkey only works over HTTPS and on the address it was added on.
        </p>

        {state.passkeys.length === 0 ? (
          <div className="backup-empty">
            <p className="hint">No passkey yet.</p>
          </div>
        ) : (
          <ul className="backup-list">
            {state.passkeys.map((passkey) => (
              <li key={passkey.id} className="passkey-row">
                <div className="backup-row-text">
                  <span className="passkey-name">{passkey.name}</span>
                  <span className="hint">
                    {passkey.rpId}
                    {passkey.rpId !== state.rpId && ' (another address, cannot sign in here)'} · added{' '}
                    <span className="num">{formatDateTime(passkey.createdAt)}</span> ·{' '}
                    {passkey.lastUsedAt ? (
                      <>
                        last used <span className="num">{formatDateTime(passkey.lastUsedAt)}</span>
                      </>
                    ) : (
                      'not used yet'
                    )}
                  </span>
                </div>
                <ConfirmButton
                  size="sm"
                  className="btn--icon btn--quiet"
                  label=""
                  ariaLabel={`Remove passkey ${passkey.name}`}
                  icon={<Trash size={14} />}
                  question="Remove this passkey?"
                  choices={[{ label: 'Remove', danger: true, onConfirm: () => removePasskey(passkey) }]}
                  disabled={locked}
                  title={lockedTitle}
                />
              </li>
            ))}
          </ul>
        )}

        {supported ? (
          <form className="passkey-add" onSubmit={addPasskey}>
            <div className="field">
              <label htmlFor="signin-passkey-name">Name of the new passkey</label>
              <input
                id="signin-passkey-name"
                className="input"
                value={passkeyName}
                maxLength={64}
                autoComplete="off"
                onChange={(e) => setPasskeyName(e.target.value)}
              />
            </div>
            <button
              className="btn btn--primary"
              type="submit"
              disabled={locked || adding || !passkeyName.trim()}
              title={lockedTitle}
            >
              <Fingerprint size={14} />
              {adding ? 'Waiting for the passkey' : 'Add a passkey'}
            </button>
          </form>
        ) : (
          <div className="settings-notice">
            This page is not opened over HTTPS, so the browser offers no passkeys. Open Hawkeye by its domain name over
            HTTPS to add one.
          </div>
        )}
      </section>

      <section className="settings-group" aria-labelledby="signin-password-login-title">
        <div className="reporter-head">
          <h3 id="signin-password-login-title" className="settings-group-title">
            Password sign-in
          </h3>
          <Toggle
            checked={passwordOn}
            onChange={setPasswordLogin}
            label="Password sign-in"
            text={passwordOn ? 'On' : 'Off'}
            disabled={locked || (passwordOn && !canTurnOff)}
          />
        </div>
        <p className="hint">
          Off means only passkeys sign in, so there is no password left to guess. If no passkey works any more, set{' '}
          <code>AUTH_FORCE_PASSWORD_LOGIN=1</code> in the .env file on the server and restart pm2-hawkeye.
        </p>
        {forced && (
          <div className="settings-notice">
            <code>AUTH_FORCE_PASSWORD_LOGIN=1</code> in the .env file keeps the password sign-in on, whatever this
            switch says. Remove it once a passkey works again.
          </div>
        )}
        {passwordOn && state.passkeys.length === 0 && (
          <p className="hint">Add a passkey first. Without one, the password is the only way in.</p>
        )}
        {passwordOn && confirmed && passkeyHere && state.confirmedWith !== 'passkey' && (
          <IdentityCheck
            methods={{ password: false, passkey: true }}
            intro="To turn the password off, confirm with a passkey first. That proves one works on this address."
            csrfToken={csrfToken}
            onCsrfRefresh={onCsrfRefresh}
            onConfirmed={applyState}
          />
        )}
      </section>

      <section className="settings-group" aria-labelledby="signin-password-title">
        <h3 id="signin-password-title" className="settings-group-title">
          Password
        </h3>
        <form className="settings-group-fields" onSubmit={savePassword}>
          <div className="field">
            <label htmlFor="signin-new-password">New password</label>
            <input
              id="signin-new-password"
              className="input"
              type="password"
              value={newPassword}
              autoComplete="new-password"
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="signin-repeat-password">Repeat the new password</label>
            <input
              id="signin-repeat-password"
              className="input"
              type="password"
              value={repeatPassword}
              autoComplete="new-password"
              onChange={(e) => setRepeatPassword(e.target.value)}
            />
            <p className="hint">
              At least {MIN_PASSWORD_LENGTH} characters. A new salt and hash go to the .env file; the plaintext is never
              stored. Takes effect after a restart
              {state.passwordLogin.enabled ? '.' : ', and only matters once the password sign-in is on again.'}
            </p>
          </div>
          <div className="settings-actions">
            <button
              className="btn btn--primary"
              type="submit"
              disabled={locked || savingPassword || !newPassword}
              title={lockedTitle}
            >
              {savingPassword ? 'Saving' : 'Save password'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

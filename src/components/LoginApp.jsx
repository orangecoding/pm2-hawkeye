/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useRef, useState } from 'react';
import { Eye, Fingerprint } from './Icon.jsx';
import LoginBackdrop from './LoginBackdrop.jsx';
import { describePasskeyError, passkeysSupported, startAuthentication } from '../services/passkeys.js';
// esbuild inlines only the `version` field, not the rest of package.json.
import { version } from '../../package.json';

/**
 * Sign-in page: a translucent panel over the animated dot field of
 * {@link LoginBackdrop}. The brand half is clear glass that lets the dots show
 * through; the form half is frosted, so the fields stay calm and legible.
 * The running version sits in the bottom left corner of the brand half, so it
 * can be read before signing in.
 *
 * The two labels above the headings ("LOGIN", "AUTHENTICATION") were dropped:
 * on a page with one form and one purpose they named what the heading directly
 * below them already said.
 *
 * Once a passkey exists, the passkey button is the way in and the password
 * form folds away behind a link, since the password still signs in until it is
 * switched off in Settings. Switched off, the link is gone too and only the
 * passkey button is left. Nothing is drawn until the server has said which
 * methods it takes, so neither the form nor the button flashes in and out.
 */
export default function LoginApp() {
  /** @type {[{text: string, tone: 'muted'|'error'|'success'}, Function]} */
  const [message, setMessage] = useState({ text: '', tone: 'muted' });
  /** Which sign-in is running: 'password', 'passkey' or null. */
  const [submitting, setSubmitting] = useState(null);
  /** What the server accepts; null until it has answered, the password alone when it cannot. */
  const [methods, setMethods] = useState(null);
  /** Whether the folded password form was opened next to the passkey button. */
  const [passwordOpen, setPasswordOpen] = useState(false);
  const usernameRef = useRef(null);
  const passwordRef = useRef(null);
  const supported = passkeysSupported();

  useEffect(() => {
    fetch('/api/auth/methods', { headers: { Accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        setMethods(
          payload
            ? { password: payload.password !== false, passkey: payload.passkey === true }
            : { password: true, passkey: false },
        );
      })
      .catch(() => {
        // Offer the password form; the sign-in itself reports a server that is down.
        setMethods({ password: true, passkey: false });
      });
  }, []);

  /**
   * Post a sign-in and go to the dashboard when it worked.
   *
   * @param {string} url
   * @param {object} body
   * @returns {Promise<void>}
   * @throws {Error} With the server's message when the sign-in was refused.
   */
  async function signIn(url, body) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });

    const payload = await response.json().catch(() => ({}));

    if (!response.ok) {
      const retryAfter = payload?.retryAfterSeconds
        ? ` Try again in about ${payload.retryAfterSeconds} second(s).`
        : '';
      throw new Error((payload.error || 'Sign-in failed.') + retryAfter);
    }

    setMessage({ text: 'Signed in. Taking you to the dashboard.', tone: 'success' });
    window.location.replace('/');
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    const username = usernameRef.current.value.trim();
    const password = passwordRef.current.value;

    if (!username || !password) {
      setMessage({ text: 'Enter both a username and a password.', tone: 'error' });
      return;
    }

    setSubmitting('password');
    setMessage({ text: '', tone: 'muted' });

    try {
      await signIn('/api/auth/login', { username, password });
    } catch (err) {
      setMessage({ text: err.message, tone: 'error' });
      passwordRef.current?.focus();
      passwordRef.current?.select();
    } finally {
      setSubmitting(null);
    }
  };

  const handlePasskey = async () => {
    setSubmitting('passkey');
    setMessage({ text: '', tone: 'muted' });

    try {
      const optionsResponse = await fetch('/api/auth/passkey/options', {
        method: 'POST',
        headers: { Accept: 'application/json' },
      });
      const optionsJSON = await optionsResponse.json().catch(() => ({}));
      if (!optionsResponse.ok) throw new Error(optionsJSON.error || 'Could not start the passkey sign-in.');

      let response;
      try {
        response = await startAuthentication({ optionsJSON });
      } catch (err) {
        throw new Error(describePasskeyError(err), { cause: err });
      }
      await signIn('/api/auth/passkey/login', { response });
    } catch (err) {
      setMessage({ text: err.message, tone: 'error' });
    } finally {
      setSubmitting(null);
    }
  };

  const showPasskey = Boolean(methods?.passkey) && supported;
  const passwordAllowed = Boolean(methods?.password);
  const showPasswordForm = passwordAllowed && (!showPasskey || passwordOpen);
  let hint = '';
  if (showPasskey) {
    hint = 'Sign in with a passkey saved on this device or your phone.';
  } else if (passwordAllowed) {
    hint = 'Use the administrator credentials from your .env file.';
  } else if (methods) {
    hint =
      'Password sign-in is turned off, and this page cannot use passkeys: open Hawkeye by its domain name over HTTPS. For emergencies, AUTH_FORCE_PASSWORD_LOGIN=1 in the .env file turns the password back on.';
  }

  return (
    <main className="login-shell">
      <LoginBackdrop />
      <section className="login-panel">
        <div className="login-brand">
          <span className="login-brand-mark">
            <Eye size={20} weight="bold" color="var(--accent)" />
          </span>
          <h1>
            <span className="brand-pm2">pm2</span>
            <span className="brand-hawkeye">-hawkeye</span>
          </h1>
          <p className="subtle">
            Live process monitoring, merged log streaming, and one-click deployments for the PM2 daemon on this server.
          </p>
          <p className="login-version">v{version}</p>
        </div>

        <div className="login-form-side">
          <h2>Sign in</h2>
          <p className="hint">{hint}</p>

          {showPasskey && (
            <div className="login-form">
              <button
                className="btn btn--primary btn--block login-submit"
                type="button"
                disabled={submitting !== null}
                onClick={handlePasskey}
              >
                <Fingerprint size={16} />
                {submitting === 'passkey' ? 'Waiting for the passkey' : 'Sign in with a passkey'}
              </button>
            </div>
          )}

          {showPasskey && passwordAllowed && !passwordOpen && (
            <button type="button" className="login-or" onClick={() => setPasswordOpen(true)}>
              Sign in with your password instead
            </button>
          )}

          {showPasskey && passwordOpen && <p className="login-or">or with your password</p>}

          {showPasswordForm && (
            <form
              className={`login-form${showPasskey ? ' login-form--after-passkey' : ''}`}
              noValidate
              onSubmit={handleSubmit}
            >
              <div className="field">
                <label htmlFor="login-username">Username</label>
                <input
                  id="login-username"
                  className="input"
                  ref={usernameRef}
                  name="username"
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck="false"
                  autoFocus
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="login-password">Password</label>
                <input
                  id="login-password"
                  className="input"
                  ref={passwordRef}
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </div>

              <button
                className={`btn ${showPasskey ? '' : 'btn--primary '}btn--block login-submit`}
                type="submit"
                disabled={submitting !== null}
              >
                {submitting === 'password' ? 'Signing in' : 'Sign in'}
              </button>
            </form>
          )}

          {/* Space is reserved so the buttons do not shift when a message appears. */}
          <p className={`login-message login-message--${message.tone}`} role="status">
            {message.text}
          </p>
        </div>
      </section>
    </main>
  );
}

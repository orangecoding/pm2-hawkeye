/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * session.js: in-memory session store with CSRF token management.
 *
 * Each session is keyed by a SHA-256 hash of a random token that lives only in
 * the client's HttpOnly cookie. A per-session CSRF token is issued at login,
 * verified before any state-changing request, and replaced after every
 * successful use, so each such request needs a fresh token from
 * `/api/auth/session`.
 *
 * Changes to how the dashboard is signed in to (passkeys, the password, the
 * password switch) also need a recent confirmation of the user's identity:
 * signing in counts as one, and `POST /api/auth/confirm` gives a new one.
 * A stolen session cookie alone therefore cannot plant its own passkey or
 * replace the password.
 */

import crypto from 'node:crypto';
import config from '../config.js';

/**
 * How a session last proved who is using it: by `password` or `passkey`.
 *
 * @typedef {'password'|'passkey'} SignInMethod
 */

/**
 * @typedef {{
 *   username: string,
 *   csrfToken: string,
 *   createdAt: number,
 *   expiresAt: number,
 *   confirmedAt: number,
 *   confirmedWith: SignInMethod,
 *   passkeyRegistration?: { challenge: string, rpID: string, expiresAt: number } | null,
 * }} Session
 */

/** @type {Map<string, Session>} */
const sessions = new Map();

/** How long a confirmation of the user's identity unlocks changes to the sign-in. */
export const CONFIRMATION_TTL_MS = 5 * 60_000;

// Helpers ─────────────────────────────────────────────────────────────────

/** Derive a storage key from the raw session token (never store the token itself). */
function getSessionKey(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

// Public API ──────────────────────────────────────────────────────────────

/**
 * Create a new session for the given username. Signing in confirms the
 * user's identity, so the session starts confirmed by `method`.
 *
 * @param {string} username
 * @param {SignInMethod} method - How the user signed in.
 * @returns {{ token: string, session: Session }}
 */
export function createSession(username, method) {
  const token = crypto.randomBytes(32).toString('base64url');
  const sessionKey = getSessionKey(token);
  const now = Date.now();
  const session = {
    username,
    csrfToken: crypto.randomBytes(32).toString('base64url'),
    createdAt: now,
    expiresAt: now + config.SESSION_TTL_MS,
    confirmedAt: now,
    confirmedWith: method,
  };

  sessions.set(sessionKey, session);
  return { token, session };
}

/**
 * Look up a valid (non-expired) session from the request cookies.
 *
 * @param {import('express').Request} req
 * @returns {object|null} The session object, or null if absent / expired.
 */
export function getAuthenticatedSession(req) {
  const token = req.cookies[config.SESSION_COOKIE_NAME];
  if (!token) {
    return null;
  }

  const sessionKey = getSessionKey(token);
  const session = sessions.get(sessionKey);
  if (!session) {
    return null;
  }

  if (session.expiresAt <= Date.now()) {
    sessions.delete(sessionKey);
    return null;
  }

  return session;
}

/**
 * Destroy the session associated with the current request cookie.
 *
 * @param {import('express').Request} req
 */
export function destroySession(req) {
  const token = req.cookies[config.SESSION_COOKIE_NAME];
  if (!token) {
    return;
  }
  sessions.delete(getSessionKey(token));
}

/**
 * Validate and consume the CSRF token sent in the X-CSRF-Token header.
 * Uses timing-safe comparison to prevent side-channel leaks.
 *
 * @param {import('express').Request} req
 * @param {object} session
 * @returns {boolean}
 */
export function consumeCsrfToken(req, session) {
  const header = req.headers['x-csrf-token'];
  if (typeof header !== 'string' || header.length === 0) {
    return false;
  }

  const provided = Buffer.from(header, 'utf8');
  const expected = Buffer.from(session.csrfToken, 'utf8');

  if (provided.length !== expected.length) {
    return false;
  }

  const valid = crypto.timingSafeEqual(provided, expected);

  // Rotate the CSRF token after every successful consumption so that each
  // state-changing request uses a unique token (one-time-use pattern).
  if (valid) {
    session.csrfToken = crypto.randomBytes(32).toString('base64url');
  }

  return valid;
}

/**
 * End every session except `keep`, e.g. once the password sign-in is turned
 * off, so a session that signed in with the password does not outlive it.
 * Open WebSockets notice within their next heartbeat.
 *
 * @param {Session} keep
 * @returns {number} How many sessions ended.
 */
export function destroyOtherSessions(keep) {
  let ended = 0;
  for (const [key, session] of sessions) {
    if (session !== keep) {
      sessions.delete(key);
      ended += 1;
    }
  }
  return ended;
}

/**
 * Record that the user of a session just proved who they are.
 *
 * @param {Session} session
 * @param {SignInMethod} method
 */
export function markConfirmed(session, method) {
  session.confirmedAt = Date.now();
  session.confirmedWith = method;
}

/**
 * Until when a session may change the sign-in, or 0 when it needs a new
 * confirmation first.
 *
 * @param {Session} session
 * @returns {number} Epoch ms.
 */
export function confirmedUntil(session) {
  const until = session.confirmedAt + CONFIRMATION_TTL_MS;
  return until > Date.now() ? until : 0;
}

/**
 * Remove expired sessions from the in-memory store.
 * Called periodically by the cleanup timer.
 */
export function purgeExpiredSessions() {
  const now = Date.now();
  for (const [key, value] of sessions.entries()) {
    if (value.expiresAt <= now) {
      sessions.delete(key);
    }
  }
}

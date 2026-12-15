/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Credential verification and brute-force protection.
 *
 * Combines constant-time credential checks (scrypt + SHA-256) with a two-tier
 * rate-limiting strategy:
 *
 *   1. **Sliding window** – caps total login attempts per client identity
 *      within a configurable time window, until a sign-in succeeds.
 *   2. **Failure lockout**: three failed logins within LOGIN_FAILURE_WINDOW_MS
 *      lock the client out for LOGIN_MAX_LOCKOUT_MS at once.
 *
 * Both layers are keyed by client IP. User-Agent is intentionally excluded
 * because an attacker can rotate that header to bypass a security limit.
 */

import crypto from 'node:crypto';
import config from '../config.js';

// In-memory rate-limit state ──────────────────────────────────────────────

/** @type {Map<string, { count: number, windowEndsAt: number }>} */
const loginRateWindow = new Map();

/** @type {Map<string, { count: number, windowEndsAt: number }>} */
const unauthRateWindow = new Map();

/** @type {Map<string, { failures: number, lastFailureAt: number, lockedUntil: number }>} */
const loginPenaltyState = new Map();

/** Maximum identities retained per in-memory limiter. */
const MAX_RATE_LIMIT_ENTRIES = 10_000;

/** Insert a limiter entry while keeping attacker-controlled state bounded. */
function setRateLimitEntry(map, identity, value) {
  if (!map.has(identity) && map.size >= MAX_RATE_LIMIT_ENTRIES) {
    map.delete(map.keys().next().value);
  }
  map.set(identity, value);
}

// Timing helpers ──────────────────────────────────────────────────────────

/** Resolve after `ms` milliseconds. */
export function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Ensure a handler never responds faster than `minimumMs` to prevent
 * timing-based user-enumeration attacks.
 */
export async function ensureMinimumResponseTime(startedAt, minimumMs) {
  const elapsed = Date.now() - startedAt;
  if (elapsed < minimumMs) {
    await delay(minimumMs - elapsed);
  }
}

// Credential verification ─────────────────────────────────────────────────

/**
 * The answer (503) of a sign-in that needs the database while it is away:
 * the password switch and the passkeys live there. It names the way in that
 * needs no database. Never a 401, which the client turns into the login page.
 */
export const SIGN_IN_NEEDS_DATABASE =
  'The database is not reachable, so the sign-in cannot be checked. ' +
  'To sign in with the password anyway, set AUTH_FORCE_PASSWORD_LOGIN=1 in .env and restart Hawkeye.';

/**
 * Verify a username / password pair against the pre-computed digests stored in
 * config.  Both comparisons use `crypto.timingSafeEqual` to prevent
 * timing side-channels.
 *
 * @param {string} username
 * @param {string} password
 * @returns {boolean}
 */
export function verifyCredentials(username, password) {
  const usernameDigest = crypto
    .createHash('sha256')
    .update(
      String(username || '')
        .trim()
        .toLowerCase(),
      'utf8',
    )
    .digest();

  const passwordHash = crypto.scryptSync(String(password || ''), config.AUTH_PASSWORD_SALT, 64);

  return (
    crypto.timingSafeEqual(usernameDigest, config.EXPECTED_USERNAME_DIGEST) &&
    crypto.timingSafeEqual(passwordHash, config.EXPECTED_PASSWORD_HASH)
  );
}

// Sliding-window rate limiter ─────────────────────────────────────────────

/**
 * Check whether the client is allowed to attempt a login right now.
 *
 * @param {string} identity - Client IP, or its /64 prefix for IPv6 (see getRateLimitIdentity).
 * @param {number} now      - Current timestamp (ms).
 * @returns {{ allowed: boolean, retryAfterMs: number }}
 */
export function checkLoginWindow(identity, now) {
  const entry = loginRateWindow.get(identity);

  if (!entry || entry.windowEndsAt <= now) {
    setRateLimitEntry(loginRateWindow, identity, {
      count: 1,
      windowEndsAt: now + config.LOGIN_WINDOW_MS,
    });
    return { allowed: true, retryAfterMs: 0 };
  }

  if (entry.count >= config.LOGIN_MAX_REQUESTS) {
    return {
      allowed: false,
      retryAfterMs: Math.max(entry.windowEndsAt - now, 0),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterMs: 0 };
}

// Failure lockout ─────────────────────────────────────────────────────────

/**
 * Return the remaining lockout time (ms) for a client, or 0 if unlocked.
 *
 * The entry is intentionally NOT deleted when the lockout has expired: it also
 * holds the consecutive-failure counter, and deleting it here would reset that
 * counter on every attempt that is not currently locked, so the third strike
 * would never be reached. Stale entries are reaped by `purgeExpiredEntries`.
 *
 * @param {string} identity
 * @param {number} now
 * @returns {number}
 */
export function getPenalty(identity, now) {
  const entry = loginPenaltyState.get(identity);
  if (!entry) {
    return 0;
  }
  if (entry.lockedUntil <= now) {
    return 0;
  }
  return entry.lockedUntil - now;
}

/**
 * Record a failed login attempt and calculate the new lockout duration.
 *
 * Two consecutive failures are tolerated as typo grace. The third (and any
 * further) consecutive failure within the failure window triggers the maximum
 * lockout immediately - no gradual ramp. This is deliberately aggressive: the
 * dashboard has a single known admin, so anyone failing three times is almost
 * certainly an attacker. Lockout state is in-memory, so restarting the service
 * (or letting LOGIN_MAX_LOCKOUT_MS elapse) clears it.
 *
 * @param {string} identity
 * @param {number} now
 * @returns {number} The lockout period applied (ms), or 0 if none.
 */
export function registerFailedAttempt(identity, now) {
  const entry = loginPenaltyState.get(identity);
  const failures = entry && now - entry.lastFailureAt <= config.LOGIN_FAILURE_WINDOW_MS ? entry.failures + 1 : 1;
  const lockoutMs = failures < 3 ? 0 : config.LOGIN_MAX_LOCKOUT_MS;

  setRateLimitEntry(loginPenaltyState, identity, {
    failures,
    lastFailureAt: now,
    lockedUntil: now + lockoutMs,
  });

  return lockoutMs;
}

/**
 * Forget a client's login attempts after a successful sign-in: the failure
 * count, any lockout and the attempt window. A client that signed in has
 * proven it holds a credential, so its earlier attempts, the successful one
 * included, must not keep it out of the next sign-in (with a strict
 * LOGIN_MAX_REQUESTS, sign in, sign out, sign in would otherwise end in a
 * 429). Someone who only guesses never gets here, so it gains nothing.
 *
 * @param {string} identity
 */
export function clearLoginAttempts(identity) {
  loginPenaltyState.delete(identity);
  loginRateWindow.delete(identity);
}

// Unauthenticated access rate limiter ─────────────────────────────────────

/**
 * Record an unauthenticated access attempt and check if the client has exceeded
 * the allowed request count within the configured window.
 *
 * Returns `{ limited: true }` once the client surpasses `UNAUTH_MAX_REQUESTS`
 * in the window so the caller can slow-path the response (delay + 429).
 *
 * `tripped` is true only on the single request that first crosses the threshold,
 * so the caller can log the block exactly once instead of on every subsequent
 * request (otherwise a single scanner floods the logs).
 *
 * @param {string} identity - Client IP, or its /64 prefix for IPv6 (see getRateLimitIdentity).
 * @param {number} now      - Current timestamp (ms).
 * @returns {{ limited: boolean, tripped: boolean, retryAfterMs: number }}
 */
export function checkUnauthWindow(identity, now) {
  const entry = unauthRateWindow.get(identity);

  if (!entry || entry.windowEndsAt <= now) {
    setRateLimitEntry(unauthRateWindow, identity, { count: 1, windowEndsAt: now + config.UNAUTH_WINDOW_MS });
    return { limited: false, tripped: false, retryAfterMs: 0 };
  }

  entry.count += 1;

  if (entry.count > config.UNAUTH_MAX_REQUESTS) {
    return {
      limited: true,
      tripped: entry.count === config.UNAUTH_MAX_REQUESTS + 1,
      retryAfterMs: Math.max(entry.windowEndsAt - now, 0),
    };
  }

  return { limited: false, tripped: false, retryAfterMs: 0 };
}

// Periodic cleanup ────────────────────────────────────────────────────────

/** Purge stale rate-limit and penalty entries (called by the global timer). */
export function purgeExpiredEntries() {
  const now = Date.now();
  for (const [key, value] of loginRateWindow.entries()) {
    if (value.windowEndsAt <= now) {
      loginRateWindow.delete(key);
    }
  }
  for (const [key, value] of loginPenaltyState.entries()) {
    // Only reap once the lockout has expired AND the failure-tracking window has
    // elapsed; deleting an entry that is still inside the window would discard an
    // in-progress failure count.
    const lockExpired = value.lockedUntil <= now;
    const trackingExpired = now - value.lastFailureAt > config.LOGIN_FAILURE_WINDOW_MS;
    if (lockExpired && trackingExpired) {
      loginPenaltyState.delete(key);
    }
  }
  for (const [key, value] of unauthRateWindow.entries()) {
    if (value.windowEndsAt <= now) {
      unauthRateWindow.delete(key);
    }
  }
}

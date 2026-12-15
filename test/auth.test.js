/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import request from 'supertest';
import * as auth from '../lib/security/auth.js';
import { getClientIdentity, getRateLimitIdentity, sanitizeForLog } from '../lib/security/security.js';
import { isPasswordLoginEnabled } from '../lib/security/passkeys.js';
import config from '../lib/config.js';
import app from '../lib/transport/server.js';
import logger from '../lib/service/logger.js';
import { swapDb } from '../lib/storage/db.js';
import { DatabaseUnavailableError } from '../lib/storage/postgresAdapter.js';
import { captureLogs, unavailableDb } from './helpers/unavailableDb.js';

describe('Authentication Logic (auth.js)', () => {
  describe('client identity', () => {
    it('uses only the client IP for rate limiting', () => {
      const first = { ip: '192.0.2.10', headers: { 'user-agent': 'first-agent' } };
      const second = { ip: '192.0.2.10', headers: { 'user-agent': 'rotated-agent' } };

      expect(getRateLimitIdentity(first)).to.equal(getRateLimitIdentity(second));
      expect(getClientIdentity(first)).not.to.equal(getClientIdentity(second));
    });

    it('keys IPv6 clients by their /64 so rotating addresses inside it does not help', () => {
      const a = { ip: '2001:db8:abcd:12:1::5', headers: {} };
      const b = { ip: '2001:db8:abcd:12:ffff:ffff:ffff:1', headers: {} };
      const other = { ip: '2001:db8:abcd:13::1', headers: {} };
      expect(getRateLimitIdentity(a)).to.equal(getRateLimitIdentity(b));
      expect(getRateLimitIdentity(a)).not.to.equal(getRateLimitIdentity(other));
    });

    it('treats IPv4-mapped IPv6 addresses as their IPv4 address', () => {
      expect(getRateLimitIdentity({ ip: '::ffff:192.0.2.10', headers: {} })).to.equal('192.0.2.10');
    });

    it('strips line breaks from client text so it cannot forge log lines', () => {
      expect(sanitizeForLog('x\n[INFO] fake success')).to.equal('x[INFO] fake success');
      expect(sanitizeForLog('y'.repeat(500), 100)).to.have.length(100);
    });

    it('bounds and sanitizes user-agent text used in logs', () => {
      const req = { ip: '192.0.2.10', headers: { 'user-agent': `bad\u001b[31m${'x'.repeat(500)}` } };
      const identity = getClientIdentity(req);

      expect(identity).not.to.include('\u001b');
      expect(identity.length).to.be.lessThan(240);
    });
  });

  describe('verifyCredentials', () => {
    it('should return true for correct credentials', () => {
      // setup.mjs sets AUTH_USERNAME=admin and hash for password 'admin'
      expect(auth.verifyCredentials('admin', 'admin')).to.be.true;
    });

    it('should return true with case-insensitive username', () => {
      expect(auth.verifyCredentials('ADMIN', 'admin')).to.be.true;
    });

    it('should return false for incorrect password', () => {
      expect(auth.verifyCredentials(config.AUTH_USERNAME, 'wrongpassword')).to.be.false;
    });

    it('should return false for incorrect username', () => {
      expect(auth.verifyCredentials('notadmin', 'admin')).to.be.false;
    });

    it('should return false for empty credentials', () => {
      expect(auth.verifyCredentials('', '')).to.be.false;
    });
  });

  describe('delay', () => {
    it('should resolve after at least the given milliseconds', async () => {
      const start = Date.now();
      await auth.delay(20);
      expect(Date.now() - start).to.be.greaterThanOrEqual(18); // small tolerance
    });
  });

  describe('ensureMinimumResponseTime', () => {
    it('should wait if elapsed time is below minimum', async () => {
      const start = Date.now();
      await auth.ensureMinimumResponseTime(start, 30);
      expect(Date.now() - start).to.be.greaterThanOrEqual(28);
    });

    it('should not wait if minimum time already elapsed', async () => {
      const past = Date.now() - 200;
      const start = Date.now();
      await auth.ensureMinimumResponseTime(past, 50);
      expect(Date.now() - start).to.be.lessThan(20);
    });
  });

  describe('Rate Limiting & Lockout', () => {
    const identity = 'test-client';

    beforeEach(() => {
      auth.clearLoginAttempts(identity);
      auth.purgeExpiredEntries();
    });

    it('should allow initial login attempt', () => {
      const result = auth.checkLoginWindow(identity, Date.now());
      expect(result.allowed).to.be.true;
    });

    it('should return penalty of 0 for a clean identity', () => {
      expect(auth.getPenalty(identity, Date.now())).to.equal(0);
    });

    it('should record failed attempts and eventually lock out', () => {
      const now = Date.now();
      auth.registerFailedAttempt(identity, now);
      auth.registerFailedAttempt(identity, now + 100);
      const lockoutMs = auth.registerFailedAttempt(identity, now + 200);
      expect(lockoutMs).to.be.greaterThan(0);
      expect(auth.getPenalty(identity, now + 200)).to.be.greaterThan(0);
    });

    it('should not lock out for the first two failures', () => {
      const now = Date.now();
      expect(auth.registerFailedAttempt(identity, now)).to.equal(0);
      expect(auth.registerFailedAttempt(identity, now + 100)).to.equal(0);
    });

    it('should jump straight to the maximum lockout on the third failure', () => {
      const now = Date.now();
      auth.registerFailedAttempt(identity, now);
      auth.registerFailedAttempt(identity, now + 100);
      const third = auth.registerFailedAttempt(identity, now + 200);
      expect(third).to.equal(config.LOGIN_MAX_LOCKOUT_MS);
    });

    it('should clear penalty after success', () => {
      const now = Date.now();
      auth.registerFailedAttempt(identity, now);
      auth.registerFailedAttempt(identity, now + 100);
      auth.registerFailedAttempt(identity, now + 200);

      expect(auth.getPenalty(identity, now + 200)).to.be.greaterThan(0);

      auth.clearLoginAttempts(identity);
      expect(auth.getPenalty(identity, now + 200)).to.equal(0);
    });

    it('opens the attempt window again after a success', () => {
      const now = Date.now();
      for (let attempt = 0; attempt < config.LOGIN_MAX_REQUESTS; attempt += 1) {
        auth.checkLoginWindow(identity, now);
      }
      expect(auth.checkLoginWindow(identity, now).allowed).to.be.false;

      auth.clearLoginAttempts(identity);
      expect(auth.checkLoginWindow(identity, now).allowed).to.be.true;
    });

    it('purgeExpiredEntries should remove stale entries', () => {
      const past = Date.now() - 10000;
      auth.registerFailedAttempt(identity, past);
      auth.purgeExpiredEntries();
      // After purge the identity should have no lockout remaining
      expect(auth.getPenalty(identity, Date.now())).to.equal(0);
    });
  });
});

describe('database startup: sign-in without a database', () => {
  let restore;
  let logs;

  beforeEach(() => {
    logs = captureLogs(logger);
    restore = swapDb(unavailableDb());
  });

  afterEach(() => {
    restore();
    logs.restore();
  });

  it('names AUTH_FORCE_PASSWORD_LOGIN when sign-in cannot read the database', async () => {
    const password = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.93')
      .send({ username: 'admin', password: 'admin' });
    expect(password.status).to.equal(503);
    expect(password.body.error).to.include('AUTH_FORCE_PASSWORD_LOGIN=1');
    expect(password.headers['set-cookie']).to.equal(undefined);

    const passkey = await request(app)
      .post('/api/auth/passkey/login')
      .set('X-Forwarded-For', '198.51.100.93')
      .send({ response: { id: 'abc' } });
    expect(passkey.status).to.equal(503);
    expect(passkey.body.error).to.include('AUTH_FORCE_PASSWORD_LOGIN=1');

    const methods = await request(app).get('/api/auth/methods');
    expect(methods.status).to.equal(503);
    expect(methods.body.error).to.include('AUTH_FORCE_PASSWORD_LOGIN=1');
  });

  it('signs in with the password and no database when forced', async () => {
    expect(await isPasswordLoginEnabled({ forced: true })).to.equal(true);
    expect(auth.verifyCredentials('admin', 'admin')).to.equal(true);
    let error;
    try {
      await isPasswordLoginEnabled({ forced: false });
    } catch (err) {
      error = err;
    }
    expect(error).to.be.instanceOf(DatabaseUnavailableError);
  });
});

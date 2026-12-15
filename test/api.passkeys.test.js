/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Integration tests for passkey sign-in, the password switch, the identity
 * confirmation and the password change. A software authenticator signs for
 * real, so the WebAuthn checks run as in production.
 */

import { expect } from 'chai';
import request from 'supertest';
import fs from 'node:fs';
import app from '../lib/transport/server.js';
import config from '../lib/config.js';
import { getDb, setMaintenance } from '../lib/storage/db.js';
import { getAuthenticatedSession } from '../lib/security/session.js';
import { createSoftAuthenticator } from './helpers/softAuthenticator.js';

const HOST = 'hawkeye.test';
const ORIGIN = `https://${HOST}`;

let nextClient = 1;

/**
 * A fresh client address, so lockouts of one test never reach another.
 *
 * @returns {string}
 */
function newClientIp() {
  nextClient += 1;
  return `198.51.100.${nextClient}`;
}

/**
 * A client of the dashboard at https://hawkeye.test (through the trusted
 * proxy the test setup turns on), with its own address and session cookie.
 *
 * @param {{ host?: string }} [options]
 */
function client({ host = HOST } = {}) {
  const ip = newClientIp();
  let cookie = null;

  /** @param {import('supertest').Test} req */
  const dress = (req) => {
    req.set('X-Forwarded-Host', host).set('X-Forwarded-Proto', 'https').set('X-Forwarded-For', ip);
    return cookie ? req.set('Cookie', cookie) : req;
  };

  return {
    get cookie() {
      return cookie;
    },
    get: (url) => dress(request(app).get(url)),
    post: (url) => dress(request(app).post(url)),
    delete: (url) => dress(request(app).delete(url)),

    /** POST with a fresh CSRF token. */
    async send(method, url, body = {}) {
      const session = await dress(request(app).get('/api/auth/session'));
      return dress(request(app)[method](url)).set('X-CSRF-Token', session.body.csrfToken).send(body);
    },

    async loginWithPassword() {
      const res = await dress(request(app).post('/api/auth/login')).send({ username: 'admin', password: 'admin' });
      expect(res.status).to.equal(200);
      cookie = res.headers['set-cookie'][0].split(';')[0];
    },

    async loginWithPasskey(authenticator) {
      const options = await dress(request(app).post('/api/auth/passkey/options'));
      const res = await dress(request(app).post('/api/auth/passkey/login')).send({
        response: authenticator.sign(options.body),
      });
      if (res.status === 200) cookie = res.headers['set-cookie'][0].split(';')[0];
      return res;
    },

    /** The server-side session object of this client. */
    session() {
      const [name, value] = cookie.split('=');
      return getAuthenticatedSession({ cookies: { [name]: value } });
    },
  };
}

/**
 * Add a passkey through the API with a session that is still confirmed.
 *
 * @param {ReturnType<typeof client>} c
 * @param {string} [name]
 */
async function addPasskey(c, name = 'Test key') {
  const authenticator = createSoftAuthenticator({ rpId: HOST, origin: ORIGIN });
  const options = await c.send('post', '/api/auth/passkeys/options');
  expect(options.status).to.equal(200);
  const res = await c.send('post', '/api/auth/passkeys', { name, response: authenticator.register(options.body) });
  expect(res.status, JSON.stringify(res.body)).to.equal(200);
  return authenticator;
}

/**
 * Confirm the identity of a client's session with a passkey.
 *
 * @param {ReturnType<typeof client>} c
 * @param {ReturnType<typeof createSoftAuthenticator>} authenticator
 */
async function confirmWithPasskey(c, authenticator) {
  const options = await c.post('/api/auth/passkey/options');
  return c.send('post', '/api/auth/confirm', { passkey: authenticator.sign(options.body) });
}

async function cleanDb() {
  await getDb().run('DELETE FROM passkeys');
  await getDb().run("DELETE FROM alerting_settings WHERE key LIKE 'auth.%'");
}

describe('Passkeys', () => {
  beforeEach(cleanDb);
  after(cleanDb);

  describe('GET /api/auth/methods', () => {
    it('offers only the password while no passkey exists', async () => {
      const res = await client().get('/api/auth/methods');
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ password: true, passkey: false });
    });
  });

  describe('adding a passkey', () => {
    it('creates options for the host the dashboard is opened on', async () => {
      const c = client();
      await c.loginWithPassword();
      const res = await c.send('post', '/api/auth/passkeys/options');
      expect(res.status).to.equal(200);
      expect(res.body.rp).to.deep.equal({ name: 'pm2-hawkeye', id: HOST });
      expect(res.body.authenticatorSelection).to.include({ residentKey: 'required', userVerification: 'required' });
    });

    it('stores a passkey and lists it without its key', async () => {
      const c = client();
      await c.loginWithPassword();
      await addPasskey(c, 'Laptop');

      const res = await c.get('/api/auth/sign-in');
      expect(res.status).to.equal(200);
      expect(res.body.passkeys).to.have.length(1);
      expect(res.body.passkeys[0]).to.include({ name: 'Laptop', rpId: HOST, lastUsedAt: null });
      expect(res.body.passkeys[0]).to.not.have.property('publicKey');
      expect(res.body.rpId).to.equal(HOST);
    });

    it('needs a recent confirmation', async () => {
      const c = client();
      await c.loginWithPassword();
      c.session().confirmedAt = 0;

      const res = await c.send('post', '/api/auth/passkeys/options');
      expect(res.status).to.equal(403);
      expect(res.body.needsConfirmation).to.equal(true);
    });

    it('refuses an answer to another challenge', async () => {
      const c = client();
      await c.loginWithPassword();
      const authenticator = createSoftAuthenticator({ rpId: HOST, origin: ORIGIN });
      const options = await c.send('post', '/api/auth/passkeys/options');
      const res = await c.send('post', '/api/auth/passkeys', {
        name: 'Key',
        response: authenticator.register(options.body, { challenge: 'AAAAAAAAAAAAAAAAAAAAAA' }),
      });
      expect(res.status).to.equal(400);
      expect((await getDb().get('SELECT COUNT(*) AS n FROM passkeys')).n).to.equal(0);
    });

    it('refuses a name with a line break', async () => {
      const c = client();
      await c.loginWithPassword();
      const authenticator = createSoftAuthenticator({ rpId: HOST, origin: ORIGIN });
      const options = await c.send('post', '/api/auth/passkeys/options');
      const res = await c.send('post', '/api/auth/passkeys', {
        name: 'Key\nforged',
        response: authenticator.register(options.body),
      });
      expect(res.status).to.equal(400);
    });
  });

  describe('signing in with a passkey', () => {
    it('signs in and records the use', async () => {
      const admin = client();
      await admin.loginWithPassword();
      const authenticator = await addPasskey(admin);

      const visitor = client();
      const res = await visitor.loginWithPasskey(authenticator);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ ok: true });
      expect((await visitor.get('/api/auth/session')).status).to.equal(200);
      expect(visitor.session().confirmedWith).to.equal('passkey');

      const state = await visitor.get('/api/auth/sign-in');
      expect(state.body.passkeys[0].lastUsedAt).to.be.a('number');
    });

    it('signs in during a database migration without recording the use', async () => {
      const admin = client();
      await admin.loginWithPassword();
      const authenticator = await addPasskey(admin);

      setMaintenance(true);
      let res;
      try {
        res = await client().loginWithPasskey(authenticator);
      } finally {
        setMaintenance(false);
      }
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const state = await admin.get('/api/auth/sign-in');
      expect(state.body.passkeys[0].lastUsedAt).to.equal(null);
    });

    it('refuses a replayed answer', async () => {
      const admin = client();
      await admin.loginWithPassword();
      const authenticator = await addPasskey(admin);

      const visitor = client();
      const options = await visitor.post('/api/auth/passkey/options');
      const answer = authenticator.sign(options.body);
      const first = await visitor.post('/api/auth/passkey/login').send({ response: answer });
      expect(first.status).to.equal(200);
      const replay = await client().post('/api/auth/passkey/login').send({ response: answer });
      expect(replay.status).to.equal(401);
      expect(replay.headers['set-cookie']).to.equal(undefined);
    });

    it('refuses a passkey on another host', async () => {
      const admin = client();
      await admin.loginWithPassword();
      const authenticator = await addPasskey(admin);

      const elsewhere = client({ host: 'other.test' });
      const options = await elsewhere.post('/api/auth/passkey/options');
      const res = await elsewhere.post('/api/auth/passkey/login').send({
        response: authenticator.sign(options.body, { rpId: 'other.test', origin: 'https://other.test' }),
      });
      expect(res.status).to.equal(401);
    });

    it('refuses a signature from another origin', async () => {
      const admin = client();
      await admin.loginWithPassword();
      const authenticator = await addPasskey(admin);

      const visitor = client();
      const options = await visitor.post('/api/auth/passkey/options');
      const res = await visitor.post('/api/auth/passkey/login').send({
        response: authenticator.sign(options.body, { origin: 'https://evil.test' }),
      });
      expect(res.status).to.equal(401);
    });

    it('refuses a signature without user verification', async () => {
      const admin = client();
      await admin.loginWithPassword();
      const authenticator = await addPasskey(admin);

      const visitor = client();
      const options = await visitor.post('/api/auth/passkey/options');
      const res = await visitor.post('/api/auth/passkey/login').send({
        response: authenticator.sign(options.body, { userVerified: false }),
      });
      expect(res.status).to.equal(401);
    });

    it('refuses a passkey that is not stored', async () => {
      const stranger = createSoftAuthenticator({ rpId: HOST, origin: ORIGIN });
      const res = await client().loginWithPasskey(stranger);
      expect(res.status).to.equal(401);
    });
  });

  describe('turning the password sign-in off', () => {
    it('needs a passkey', async () => {
      const c = client();
      await c.loginWithPassword();
      const res = await c.send('post', '/api/auth/password-login', { enabled: false });
      expect(res.status).to.equal(409);
    });

    it('needs a confirmation with a passkey, then refuses the password', async () => {
      const c = client();
      await c.loginWithPassword();
      const authenticator = await addPasskey(c);

      const withPassword = await c.send('post', '/api/auth/password-login', { enabled: false });
      expect(withPassword.status).to.equal(409);

      expect((await confirmWithPasskey(c, authenticator)).status).to.equal(200);
      const off = await c.send('post', '/api/auth/password-login', { enabled: false });
      expect(off.status).to.equal(200);
      expect(off.body.passwordLogin).to.deep.equal({ enabled: false, setting: false, forced: false });

      expect((await client().get('/api/auth/methods')).body).to.deep.equal({ password: false, passkey: true });
      const login = await client().post('/api/auth/login').send({ username: 'admin', password: 'admin' });
      expect(login.status).to.equal(403);
      expect(login.headers['set-cookie']).to.equal(undefined);

      const confirm = await c.send('post', '/api/auth/confirm', { password: 'admin' });
      expect(confirm.status).to.equal(409);

      expect((await client().loginWithPasskey(authenticator)).status).to.equal(200);
    });

    it('ends every other session', async () => {
      const other = client();
      await other.loginWithPassword();
      const c = client();
      await c.loginWithPassword();
      const authenticator = await addPasskey(c);
      await confirmWithPasskey(c, authenticator);

      expect((await c.send('post', '/api/auth/password-login', { enabled: false })).status).to.equal(200);
      expect((await other.get('/api/auth/session')).status).to.equal(401);
      expect((await c.get('/api/auth/session')).status).to.equal(200);
    });

    it('keeps the last passkey while the password sign-in is off', async () => {
      const c = client();
      await c.loginWithPassword();
      const authenticator = await addPasskey(c);
      await confirmWithPasskey(c, authenticator);
      await c.send('post', '/api/auth/password-login', { enabled: false });

      const refused = await c.send('delete', `/api/auth/passkeys/${authenticator.id}`);
      expect(refused.status).to.equal(409);

      await c.send('post', '/api/auth/password-login', { enabled: true });
      const removed = await c.send('delete', `/api/auth/passkeys/${authenticator.id}`);
      expect(removed.status).to.equal(200);
      expect(removed.body.passkeys).to.deep.equal([]);
    });
  });

  describe('POST /api/auth/confirm', () => {
    it('confirms with the password', async () => {
      const c = client();
      await c.loginWithPassword();
      c.session().confirmedAt = 0;

      const res = await c.send('post', '/api/auth/confirm', { password: 'admin' });
      expect(res.status).to.equal(200);
      expect(res.body.confirmedUntil).to.be.greaterThan(Date.now());
      expect(res.body.confirmedWith).to.equal('password');
    });

    it('answers 422 for a wrong password and locks out after three', async () => {
      const c = client();
      await c.loginWithPassword();

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = await c.send('post', '/api/auth/confirm', { password: 'wrong' });
        expect(res.status).to.equal(422);
      }
      const locked = await c.send('post', '/api/auth/confirm', { password: 'admin' });
      expect(locked.status).to.equal(429);
    });
  });

  describe('POST /api/auth/password', () => {
    it('needs a recent confirmation', async () => {
      const c = client();
      await c.loginWithPassword();
      c.session().confirmedAt = 0;

      const res = await c.send('post', '/api/auth/password', { password: 'a long new password' });
      expect(res.status).to.equal(403);
      expect(res.body.needsConfirmation).to.equal(true);
    });

    it('needs at least 12 characters', async () => {
      const c = client();
      await c.loginWithPassword();
      const res = await c.send('post', '/api/auth/password', { password: 'short' });
      expect(res.status).to.equal(400);
    });

    it('writes a new salt and hash to the .env file', async () => {
      fs.writeFileSync(config.ENV_FILE_PATH, 'PORT=3030\n', 'utf8');
      const c = client();
      await c.loginWithPassword();

      const res = await c.send('post', '/api/auth/password', { password: 'a long new password' });
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ ok: true, restartRequired: true });
      const written = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
      expect(written).to.match(/^AUTH_PASSWORD_SALT=[0-9a-f]{32}$/m);
      expect(written).to.match(/^AUTH_PASSWORD_HASH=[0-9a-f]{128}$/m);
      expect(written).to.not.include('a long new password');
    });
  });

  describe('POST /api/settings/general', () => {
    it('needs a confirmation to change a sign-in key', async () => {
      fs.writeFileSync(config.ENV_FILE_PATH, 'AUTH_USERNAME=admin\nPORT=3030\n', 'utf8');
      const c = client();
      await c.loginWithPassword();
      c.session().confirmedAt = 0;

      const changed = await c.send('post', '/api/settings/general', {
        settings: { AUTH_USERNAME: 'intruder', PORT: '3030' },
      });
      expect(changed.status).to.equal(403);
      expect(changed.body.needsConfirmation).to.equal(true);
      expect(fs.readFileSync(config.ENV_FILE_PATH, 'utf8')).to.include('AUTH_USERNAME=admin');

      const unchanged = await c.send('post', '/api/settings/general', {
        settings: { AUTH_USERNAME: 'admin', PORT: '3031' },
      });
      expect(unchanged.status).to.equal(200);
    });
  });
});

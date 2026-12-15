/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, before, after } from 'mocha';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import app from '../lib/transport/server.js';
import { getDb } from '../lib/storage/db.js';
import { checkPostgresTarget, checkSqliteTarget, tlsItem, validatePgInput } from '../lib/service/databaseCheck.js';
import { TEST_PG_URL, adminSettings, createTestDatabase } from './helpers/pg.js';

/** A password that must never appear in an answer. */
const PASSWORD = 'pw-never-echoed-9d2e';

/** Settings of a server nothing listens on. */
const DEAD = {
  host: '127.0.0.1',
  port: 1,
  database: 'hawkeye',
  user: 'hawkeye',
  password: PASSWORD,
  sslMode: 'disable',
  caFile: null,
};

/**
 * The item with an id.
 *
 * @param {{ items: Array<{ id: string }> }} result
 * @param {string} id
 * @returns {{ id: string, status: string, title: string, detail: string }}
 */
const item = (result, id) => result.items.find((entry) => entry.id === id);

/**
 * Sign in and return a cookie plus a function that gives a fresh CSRF token.
 *
 * @returns {Promise<{ cookie: string, csrf: () => Promise<string> }>}
 */
async function login() {
  const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
  const cookie = res.headers['set-cookie'][0];
  const csrf = async () => (await request(app).get('/api/auth/session').set('Cookie', cookie)).body.csrfToken;
  return { cookie, csrf };
}

describe('database check', function () {
  this.timeout(30_000);

  describe('validatePgInput', () => {
    it('fills the defaults', () => {
      const out = validatePgInput({ target: 'postgres', host: 'localhost', user: 'me', password: '' });
      assert.deepEqual(out, {
        host: 'localhost',
        port: 5432,
        database: 'hawkeye',
        user: 'me',
        password: '',
        sslMode: 'disable',
        caFile: null,
      });
    });

    it('defaults TLS to require for a remote host', () => {
      assert.equal(validatePgInput({ host: 'db.example.com', user: 'me', password: 'x' }).sslMode, 'require');
    });

    it('refuses bad input with a message', () => {
      const ok = { host: 'h', user: 'u', password: 'p' };
      for (const bad of [
        { ...ok, host: '' },
        { ...ok, port: 0 },
        { ...ok, port: 70000 },
        { ...ok, port: 'abc' },
        { ...ok, database: 'Bad-Name' },
        { ...ok, user: '' },
        { ...ok, password: 5 },
        { ...ok, sslMode: 'prefer' },
        { ...ok, sslMode: 'verify-full' },
      ]) {
        assert.equal(typeof validatePgInput(bad), 'string', JSON.stringify(bad));
      }
      assert.equal(typeof validatePgInput(null), 'string');
    });
  });

  describe('tlsItem', () => {
    const base = { host: 'db.example.com', port: 5432, database: 'h', user: 'u', password: '', caFile: null };

    it('is ok for verify-full', () => {
      const out = tlsItem({ ...base, sslMode: 'verify-full' }, true);
      assert.equal(out.status, 'ok');
      assert.equal(out.title, 'Encrypted, certificate verified');
    });

    it('warns for require, also on a local host', () => {
      for (const host of ['db.example.com', 'localhost']) {
        const out = tlsItem({ ...base, host, sslMode: 'require' }, true);
        assert.equal(out.status, 'warning');
        assert.equal(out.title, 'Encrypted, certificate not checked');
      }
    });

    it('is ok without TLS on a local host, and for an encrypted session', () => {
      const local = tlsItem({ ...base, host: 'localhost', sslMode: 'disable' }, false);
      assert.equal(local.status, 'ok');
      assert.equal(local.title, 'Not encrypted, local host');
      const encrypted = tlsItem({ ...base, sslMode: 'disable' }, true);
      assert.equal(encrypted.status, 'ok');
      assert.equal(encrypted.title, 'Encrypted');
    });

    it('warns without TLS on a remote host', () => {
      const out = tlsItem({ ...base, sslMode: 'disable' }, false);
      assert.equal(out.status, 'warning');
      assert.equal(out.title, 'Not encrypted');
    });
  });

  describe('PostgreSQL target without a server', () => {
    it('reports an unreachable server and cannot continue', async () => {
      const result = await checkPostgresTarget(DEAD);
      assert.equal(item(result, 'reach').status, 'error');
      assert.equal(result.canContinue, false);
      assert.deepEqual(result.plan, { createDatabase: false, offerRole: false });
      assert.ok(!JSON.stringify(result).includes(PASSWORD));
    });

    it('reports a CA file that cannot be read as a TLS error', async () => {
      const result = await checkPostgresTarget({ ...DEAD, sslMode: 'verify-full', caFile: '/nonexistent/ca.pem' });
      assert.equal(item(result, 'tls').status, 'error');
      assert.equal(result.canContinue, false);
    });
  });

  describe('SQLite target', () => {
    let folder;
    before(() => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-check-'));
    });
    after(() => {
      fs.chmodSync(folder, 0o700);
      fs.rmSync(folder, { recursive: true, force: true });
    });

    it('refuses a relative path', async () => {
      const result = await checkSqliteTarget('data/x.db', 1);
      assert.equal(item(result, 'file').status, 'error');
      assert.equal(result.canContinue, false);
    });

    it('refuses an existing file with content', async () => {
      const file = path.join(folder, 'full.db');
      fs.writeFileSync(file, 'data');
      const result = await checkSqliteTarget(file, 1);
      assert.equal(item(result, 'file').status, 'error');
      assert.equal(result.canContinue, false);
    });

    it('refuses a folder that does not exist', async () => {
      const result = await checkSqliteTarget(path.join(folder, 'nope', 'x.db'), 1);
      assert.equal(item(result, 'file').status, 'error');
    });

    it('refuses a folder that cannot be written', async function () {
      if (process.getuid?.() === 0) return this.skip();
      const locked = path.join(folder, 'locked');
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o500);
      const result = await checkSqliteTarget(path.join(locked, 'x.db'), 1);
      assert.equal(item(result, 'file').status, 'error');
      assert.equal(result.canContinue, false);
    });

    it('accepts a fresh path and an empty file', async () => {
      const fresh = await checkSqliteTarget(path.join(folder, 'new.db'), 1024);
      assert.equal(fresh.canContinue, true);
      assert.equal(item(fresh, 'file').status, 'ok');
      assert.equal(item(fresh, 'space').status, 'ok');
      const empty = path.join(folder, 'empty.db');
      fs.writeFileSync(empty, '');
      assert.equal((await checkSqliteTarget(empty, 1024)).canContinue, true);
    });

    it('refuses when the disk is too small and names both sizes', async () => {
      const result = await checkSqliteTarget(path.join(folder, 'big.db'), Number.MAX_SAFE_INTEGER);
      const space = item(result, 'space');
      assert.equal(space.status, 'error');
      assert.match(space.detail, /needs/);
      assert.equal(result.canContinue, false);
    });
  });

  describe('POST /api/database/check', () => {
    let session;
    before(async () => {
      session = await login();
    });

    /**
     * Post a body with a fresh CSRF token.
     *
     * @param {object} body
     * @returns {Promise<import('supertest').Response>}
     */
    const post = async (body) =>
      request(app)
        .post('/api/database/check')
        .set('Cookie', session.cookie)
        .set('X-CSRF-Token', await session.csrf())
        .send(body);

    it('needs a sign-in and a CSRF token', async () => {
      // 429 when the suite's earlier unauthenticated requests used up the rate limit.
      const anonymous = await request(app).post('/api/database/check').send({});
      assert.ok([401, 429].includes(anonymous.status), String(anonymous.status));
      const res = await request(app).post('/api/database/check').set('Cookie', session.cookie).send({});
      assert.equal(res.status, 403);
    });

    it('answers 400 without a host', async () => {
      const dialect = getDb().dialect;
      const target = dialect === 'sqlite' ? 'postgres' : 'sqlite';
      const res = await post({ target, user: 'u', password: 'p' });
      assert.equal(res.status, 400);
      assert.ok(res.body.error);
    });

    it('answers 400 for an unknown target', async () => {
      assert.equal((await post({ target: 'mysql' })).status, 400);
    });

    it('refuses the dialect in use', async () => {
      const sqlite = getDb().dialect === 'sqlite';
      const res = await post(sqlite ? { target: 'sqlite', path: '/tmp/x.db' } : { target: 'postgres', ...DEAD });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, `Hawkeye already runs on ${sqlite ? 'SQLite' : 'PostgreSQL'}.`);
    });

    it('never echoes the password, also for an unreachable host', async function () {
      if (getDb().dialect !== 'sqlite') return this.skip();
      const res = await post({ target: 'postgres', ...DEAD });
      assert.equal(res.status, 200);
      assert.equal(item(res.body, 'reach').status, 'error');
      assert.ok(!JSON.stringify(res.body).includes(PASSWORD));
    });

    it('checks a SQLite target while running on PostgreSQL', async function () {
      if (getDb().dialect !== 'postgres') return this.skip();
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-check-route-'));
      try {
        const res = await post({ target: 'sqlite', path: path.join(folder, 'x.db') });
        assert.equal(res.status, 200);
        assert.equal(res.body.canContinue, true);
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    });
  });

  describe('PostgreSQL target', function () {
    before(function () {
      if (!TEST_PG_URL) this.skip();
    });

    it('accepts an empty existing database', async () => {
      const db = await createTestDatabase();
      try {
        const result = await checkPostgresTarget(db.settings);
        assert.equal(item(result, 'reach').status, 'ok');
        assert.equal(item(result, 'version').status, 'ok');
        assert.equal(item(result, 'database').status, 'ok');
        assert.equal(result.plan.createDatabase, false);
        assert.equal(result.plan.offerRole, true);
        assert.equal(item(result, 'role').status, 'warning');
        assert.equal(result.canContinue, true);
      } finally {
        await db.drop();
      }
    });

    it('refuses a database with a table and names it', async () => {
      const db = await createTestDatabase();
      const client = new pg.Client({ ...db.settings, ssl: false });
      await client.connect();
      try {
        await client.query('CREATE TABLE leftovers (id int)');
      } finally {
        await client.end();
      }
      try {
        const result = await checkPostgresTarget(db.settings);
        const entry = item(result, 'database');
        assert.equal(entry.status, 'error');
        assert.match(entry.detail, /leftovers/);
        assert.equal(result.canContinue, false);
      } finally {
        await db.drop();
      }
    });

    it('offers to create a missing database with a superuser login', async () => {
      const settings = { ...adminSettings(), database: 'hawkeye_test_missing1' };
      const result = await checkPostgresTarget(settings);
      assert.equal(item(result, 'database').status, 'ok');
      assert.equal(result.plan.createDatabase, true);
      assert.equal(result.plan.offerRole, true);
      assert.equal(item(result, 'role').status, 'warning');
      assert.equal(result.canContinue, true);
      const admin = new pg.Client({ ...adminSettings(), ssl: false });
      await admin.connect();
      try {
        const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [settings.database]);
        assert.equal(rows.length, 0, 'the check must not create anything');
      } finally {
        await admin.end();
      }
    });

    it('says so when require meets a server without TLS', async function () {
      const db = await createTestDatabase();
      try {
        const result = await checkPostgresTarget({ ...db.settings, sslMode: 'require' });
        const tls = item(result, 'tls');
        // A server with TLS answers with the `require` warning instead, covered by the tlsItem tests.
        assert.ok(tls, 'the check reports a tls item');
        if (tls.status !== 'error') return this.skip();
        assert.equal(tls.title, 'The server does not support TLS');
        assert.match(tls.detail, /Set the TLS mode to disable/);
        assert.equal(result.canContinue, false);
        assert.ok(!JSON.stringify(result).includes(db.settings.password));
      } finally {
        await db.drop();
      }
    });

    it('reports a refused login without the password', async () => {
      const wrong = 'wrong-pw-never-echoed-41aa';
      const result = await checkPostgresTarget({ ...adminSettings(), password: wrong });
      const reach = item(result, 'reach');
      assert.equal(reach.status, 'error');
      assert.equal(reach.title, 'Login refused.');
      assert.equal(result.canContinue, false);
      assert.ok(!JSON.stringify(result).includes(wrong));
    });

    it('reports the server version', async () => {
      const result = await checkPostgresTarget(adminSettings());
      assert.match(item(result, 'version').title, /^PostgreSQL \d+/);
    });
  });
});

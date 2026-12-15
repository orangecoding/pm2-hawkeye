/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import app, { REQUEST_TIMEOUT_MS, server } from '../lib/transport/server.js';
import { getDb } from '../lib/storage/db.js';
import { saveBackupSettings, setBackupPassword } from '../lib/service/backupSettings.js';
import { stagingRoot } from '../lib/service/backupService.js';
import { getAuthenticatedSession } from '../lib/security/session.js';
import config from '../lib/config.js';

/** Log in and return a cookie plus a fresh CSRF token for each call. */
async function login() {
  const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
  const cookie = res.headers['set-cookie'][0];
  const csrf = async () => (await request(app).get('/api/auth/session').set('Cookie', cookie)).body.csrfToken;
  return { cookie, csrf };
}

/** Supertest parser that keeps a binary body as a Buffer. */
function binary(res, done) {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
}

/** The names in the staging folder. */
const staged = async () => {
  const root = await stagingRoot();
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
};

/** Wait until `check` holds, for at most `ms`. */
async function waitFor(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('backup and restore API', function () {
  this.timeout(30_000);

  let folder;
  let session;

  beforeEach(async () => {
    await getDb().run('DELETE FROM alerting_settings');
    await getDb().run('DELETE FROM deployments');
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-api-backup-'));
    await saveBackupSettings({ folder });
    await setBackupPassword('correct horse');
    session = await login();
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** POST /api/backups for the settings only, returns the backup. */
  async function makeBackup() {
    const res = await request(app)
      .post('/api/backups')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ deployments: [], settings: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.backup;
  }

  const writers = [
    ['post', '/api/backups'],
    ['delete', '/api/backups/hawkeye-backup-20261211-030000-manual.hkb'],
    ['post', '/api/backups/settings'],
    ['post', '/api/backups/password'],
    ['post', '/api/backups/upload'],
    ['post', '/api/restores'],
    ['post', '/api/restores/abc/apply'],
    ['delete', '/api/restores/abc'],
  ];
  const readers = [
    ['get', '/api/backups'],
    ['get', '/api/backups/password'],
    ['get', '/api/backups/hawkeye-backup-20261211-030000-manual.hkb'],
  ];

  // One client address per route: the unauthenticated rate limit allows ten
  // requests a minute per address.
  [...readers, ...writers].forEach(([method, url], index) => {
    it(`${method.toUpperCase()} ${url} needs a session`, async () => {
      const res = await request(app)
        [method](url)
        .set('X-Forwarded-For', `10.77.0.${index + 1}`);
      assert.equal(res.status, 401);
    });
  });

  for (const [method, url] of writers) {
    it(`${method.toUpperCase()} ${url} needs a CSRF token`, async () => {
      const res = await request(app)[method](url).set('Cookie', session.cookie);
      assert.equal(res.status, 403);
    });
  }

  it('lists settings, backups, the lock and the restore state', async () => {
    const backup = await makeBackup();
    const res = await request(app).get('/api/backups').set('Cookie', session.cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.settings.folder, folder);
    assert.equal(res.body.settings.passwordSet, true);
    assert.deepEqual(
      res.body.backups.map((b) => b.file),
      [backup.file],
    );
    assert.equal(res.body.locked, false);
    assert.equal(JSON.stringify(res.body).includes('correct horse'), false);
  });

  it('reveals the password only on its own route', async () => {
    const res = await request(app).get('/api/backups/password').set('Cookie', session.cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(res.body, { password: 'correct horse' });
  });

  it('downloads a backup as an attachment', async () => {
    const backup = await makeBackup();
    const res = await request(app)
      .get(`/api/backups/${backup.file}`)
      .set('Cookie', session.cookie)
      .buffer(true)
      .parse(binary);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-disposition'], new RegExp(`^attachment; filename="?${backup.file}"?$`));
    assert.equal(res.body.length, backup.size);
  });

  it('downloads from a backup folder below a dot folder', async () => {
    const dotted = path.join(folder, '.backups');
    await saveBackupSettings({ folder: dotted });
    const backup = await makeBackup();
    const res = await request(app)
      .get(`/api/backups/${backup.file}`)
      .set('Cookie', session.cookie)
      .buffer(true)
      .parse(binary);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, backup.size);
  });

  for (const name of ['..%2F..%2Fetc%2Fpasswd', 'notes.txt', 'hawkeye-backup-20261211-030000-manual.hkb']) {
    it(`answers 404 for ${decodeURIComponent(name)}`, async () => {
      fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
      const res = await request(app).get(`/api/backups/${name}`).set('Cookie', session.cookie);
      assert.equal(res.status, 404);
    });
  }

  it('deletes a backup', async () => {
    const backup = await makeBackup();
    const res = await request(app)
      .delete(`/api/backups/${backup.file}`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf());
    assert.deepEqual(res.body, { ok: true });
    assert.equal(fs.existsSync(path.join(folder, backup.file)), false);
  });

  it('saves the backup settings and refuses bad ones', async () => {
    const bad = await request(app)
      .post('/api/backups/settings')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ keep: 0 });
    assert.equal(bad.status, 400);
    const good = await request(app)
      .post('/api/backups/settings')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ keep: 3 });
    assert.equal(good.status, 200);
    assert.equal(good.body.settings.keep, 3);
  });

  it('refuses an upload above the limit before reading it', async () => {
    const res = await request(app)
      .post('/api/backups/upload')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Length', String(5 * 1024 ** 3 + 1))
      .send(Buffer.alloc(0))
      .catch((err) => err.response ?? { status: 'aborted' });
    assert.ok(res.status === 413 || res.status === 'aborted');
    assert.deepEqual(await staged(), []);
  });

  it('gives a large upload hours, not the five minutes Node allows by default', () => {
    assert.equal(REQUEST_TIMEOUT_MS, 4 * 60 * 60_000);
    assert.equal(server.requestTimeout, REQUEST_TIMEOUT_MS);
    assert.ok(server.headersTimeout <= 60_000, 'headers still have to arrive quickly');
  });

  it('removes an upload the browser aborted', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const csrf = await session.csrf();
      let reached = false;
      await new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port: server.address().port,
          method: 'POST',
          path: '/api/backups/upload',
          headers: {
            Cookie: session.cookie,
            'X-CSRF-Token': csrf,
            'Content-Type': 'application/octet-stream',
            'Content-Length': '1000000',
          },
        });
        req.on('error', () => {});
        req.write(Buffer.alloc(1000));
        setTimeout(async () => {
          reached = (await staged()).length === 1;
          req.destroy();
          resolve();
        }, 200);
      });
      assert.equal(reached, true, 'the upload reached the staging folder before the abort');
      // The server notices the broken connection a moment later.
      await waitFor(async () => (await staged()).length === 0);
      assert.deepEqual(await staged(), []);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('uploads, prepares and applies a restore of the settings', async () => {
    const backup = await makeBackup();
    const bytes = fs.readFileSync(path.join(folder, backup.file));

    const uploaded = await request(app)
      .post('/api/backups/upload')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    assert.match(uploaded.body.upload, /^upload-[0-9a-f-]{36}\.hkb$/);

    const prepared = await request(app)
      .post('/api/restores')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ upload: uploaded.body.upload });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    assert.equal(prepared.body.plan.deployments.length, 0);
    assert.ok(prepared.body.plan.settings);

    const applied = await request(app)
      .post(`/api/restores/${prepared.body.restoreId}/apply`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ deployments: [], settings: true });
    assert.deepEqual(applied.body, { ok: true });

    let restore;
    for (let i = 0; i < 50; i += 1) {
      restore = (await request(app).get('/api/backups').set('Cookie', session.cookie)).body.restore;
      if (!restore.running) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(restore.running, false);
    assert.equal(restore.settings.status, 'done');
  });

  it('needs a fresh confirmation to restore settings that change the sign-in', async () => {
    fs.writeFileSync(config.ENV_FILE_PATH, 'AUTH_FORCE_PASSWORD_LOGIN=1\nPORT=3030\n', 'utf8');
    const backup = await makeBackup();
    fs.writeFileSync(config.ENV_FILE_PATH, 'PORT=3030\n', 'utf8');
    const [name, value] = session.cookie.split(';')[0].split('=');
    getAuthenticatedSession({ cookies: { [name]: value } }).confirmedAt = 0;

    const prepared = await request(app)
      .post('/api/restores')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ file: backup.file });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));

    const applied = await request(app)
      .post(`/api/restores/${prepared.body.restoreId}/apply`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ deployments: [], settings: true });
    assert.equal(applied.status, 403);
    assert.equal(applied.body.needsConfirmation, true);
    assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), 'PORT=3030\n');

    await request(app)
      .delete(`/api/restores/${prepared.body.restoreId}`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf());
  });

  it('asks for the password when the stored one does not fit', async () => {
    const backup = await makeBackup();
    await setBackupPassword('another horse');
    const res = await request(app)
      .post('/api/restores')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ file: backup.file });
    // Not 401: the client treats every 401 as an expired session.
    assert.equal(res.status, 422);
    assert.equal(res.body.needsPassword, true);
  });

  it('answers 404 for an apply of a restore that expired', async () => {
    const res = await request(app)
      .post('/api/restores/abc/apply')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', await session.csrf())
      .send({ deployments: [], settings: true });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'This restore expired, pick the backup again.' });
  });
});

/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Integration tests for alerting settings, notification prefs, and general
 * settings API endpoints.
 */

import { expect } from 'chai';
import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import app from '../lib/transport/server.js';
import config from '../lib/config.js';
import { getDb } from '../lib/storage/db.js';
import { getActiveDbConfig } from '../lib/service/databaseStartup.js';
import {
  addMonitored,
  getAlertPrefs,
  getAlertsEnabled,
  setAlertIgnorePatterns,
} from '../lib/storage/monitoringStorage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Remove all alerting and monitoring rows between tests. */
async function cleanDb() {
  await getDb().run('DELETE FROM alerting_settings');
  await getDb().run('DELETE FROM log_entries');
  await getDb().run('DELETE FROM metrics_history');
  await getDb().run('DELETE FROM monitored_processes');
}

/** Log in and return { cookie, csrfToken }. */
async function getAuthSession() {
  const loginRes = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
  const cookie = loginRes.headers['set-cookie'][0];
  const sessionRes = await request(app).get('/api/auth/session').set('Cookie', cookie);
  return { cookie, csrfToken: sessionRes.body.csrfToken };
}

// ── Alerting settings ────────────────────────────────────────────────────────

describe('GET /api/alerting/settings', () => {
  beforeEach(cleanDb);

  it('returns 401 without auth', async () => {
    const res = await request(app).get('/api/alerting/settings');
    expect(res.status).to.equal(401);
  });

  it('returns { settings: {} } when DB is empty', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/alerting/settings').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    expect(res.body.settings).to.deep.equal({});
  });
});

describe('POST /api/alerting/settings', () => {
  beforeEach(cleanDb);

  it('returns 403 without CSRF token', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/settings')
      .set('Cookie', cookie)
      .send({ settings: { 'alert.mode': 'every' } });
    expect(res.status).to.equal(403);
  });

  it('returns 400 for unknown settings keys', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/settings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ settings: { 'unknown.key': 'value' } });
    expect(res.status).to.equal(400);
  });

  it('saves known keys and returns { ok: true }', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/settings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ settings: { 'alert.mode': 'throttle', 'alert.throttleMinutes': '30' } });
    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(true);

    // Verify settings were persisted.
    const { cookie: cookie2 } = await getAuthSession();
    const getRes = await request(app).get('/api/alerting/settings').set('Cookie', cookie2);
    expect(getRes.body.settings['alert.mode']).to.equal('throttle');
    expect(getRes.body.settings['alert.throttleMinutes']).to.equal('30');
  });
});

// ── Reporter tests ────────────────────────────────────────────────────────────

describe('POST /api/alerting/test/webhook', () => {
  it('returns { ok: false, error: string } for unreachable URL', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/test/webhook')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ url: 'http://localhost:19999/nonexistent', headers: [] });
    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(false);
    expect(res.body.error).to.be.a('string');
  });
});

describe('POST /api/alerting/test/ntfy', () => {
  it('returns { ok: false, error: string } for bad config', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/test/ntfy')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ serverUrl: 'http://localhost:19999', topic: 'test-topic', priority: 'default' });
    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(false);
    expect(res.body.error).to.be.a('string');
  });
});

describe('POST /api/alerting/test/alerta', () => {
  beforeEach(cleanDb);

  it('requires an apiKey', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/test/alerta')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ url: 'http://localhost:19999' });
    expect(res.status).to.equal(400);
    expect(res.body.error).to.equal('apiKey is required');
  });

  it('returns { ok: false, error: string } for an unreachable server, with no endpoints sent', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/test/alerta')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ url: 'http://localhost:19999', apiKey: 'alerta_key' });
    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(false);
    expect(res.body.error).to.be.a('string');
  });

  it('still saves when an old browser tab sends the retired targets key', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/settings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        settings: {
          'reporter.alerta.url': 'https://alerta.example.com',
          'reporter.alerta.targets': 'chriz, katha',
        },
      });
    expect(res.status).to.equal(200);
    const value = async (key) => (await getDb().get('SELECT value FROM alerting_settings WHERE key = ?', [key]))?.value;
    expect(await value('reporter.alerta.url')).to.equal('https://alerta.example.com');
    expect(await value('reporter.alerta.targets')).to.equal(undefined);
  });

  it('still saves when an old browser tab sends the retired endpoints key', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/settings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        settings: {
          'reporter.alerta.apiKey': 'alerta_key',
          'reporter.alerta.endpoints': 'homeassistant_zu_hause, telegram_familie',
        },
      });
    expect(res.status).to.equal(200);
    const value = async (key) => (await getDb().get('SELECT value FROM alerting_settings WHERE key = ?', [key]))?.value;
    expect(await value('reporter.alerta.apiKey')).to.equal('alerta_key');
    expect(await value('reporter.alerta.endpoints')).to.equal(undefined);
  });

  it('never hands a stale stored key to the UI', async () => {
    for (const key of ['reporter.alerta.targets', 'reporter.alerta.endpoints']) {
      await getDb().run('INSERT INTO alerting_settings (key, value, updated_at) VALUES (?, ?, ?)', [
        key,
        'chriz, katha',
        Date.now(),
      ]);
    }
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/alerting/settings').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    expect(res.body.settings).to.not.have.property('reporter.alerta.targets');
    expect(res.body.settings).to.not.have.property('reporter.alerta.endpoints');
  });

  it('never returns the backup settings, the password above all', async () => {
    await getDb().run('INSERT INTO alerting_settings (key, value, updated_at) VALUES (?, ?, ?)', [
      'backup.password',
      'correct horse',
      Date.now(),
    ]);
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/alerting/settings').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    expect(JSON.stringify(res.body)).to.not.include('correct horse');
  });

  it('saves the alerta settings keys', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/alerting/settings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        settings: {
          'reporter.alerta.enabled': '1',
          'reporter.alerta.url': 'https://alerta.example.com',
          'reporter.alerta.apiKey': 'alerta_key',
          'reporter.alerta.priority': 'critical',
        },
      });
    expect(res.status).to.equal(200);
  });
});

// ── Session config block ──────────────────────────────────────────────────────

describe('GET /api/auth/session (config block)', () => {
  it('returns config block with env values', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/auth/session').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    const { config } = res.body;
    expect(config).to.be.an('object');
    expect(config).to.have.all.keys(
      'host',
      'port',
      'authUsername',
      'sessionTtlMs',
      'cookieSecure',
      'trustProxy',
      'maxLogBytesPerFile',
      'metricsRetentionMs',
      'logsRetentionMs',
      'database',
      'deployBaseDir',
    );
  });

  it('reports the database it runs on in the session config', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/auth/session').set('Cookie', cookie);
    expect(res.body.config).to.not.have.property('sqliteDbPath');
    // The database test/setup.mjs opened, not the SQLite default the empty .env would name.
    const active = getActiveDbConfig();
    expect(res.body.config.database).to.deep.equal(
      active.client === 'postgres'
        ? { client: 'postgres', host: active.pg.host, port: active.pg.port, database: active.pg.database }
        : { client: 'sqlite', path: ':memory:' },
    );
    expect(JSON.stringify(res.body)).to.not.include('"password"');
  });

  it('returns the absolute deploy base directory for the deploy form preview', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/auth/session').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    expect(res.body.config.deployBaseDir).to.equal(config.DEPLOY_BASE_DIR);
    expect(path.isAbsolute(res.body.config.deployBaseDir)).to.equal(true);
  });
});

// ── General settings ──────────────────────────────────────────────────────────

// Safety net: these tests rewrite config.ENV_FILE_PATH, which test/setup.mjs
// points at a temp file. Refuse to run if it ever resolves to the real .env.
before(() => {
  expect(config.ENV_FILE_PATH).to.not.equal(path.resolve(__dirname, '..', '.env'));
});

describe('GET /api/settings/general', () => {
  it('returns settings object read from the .env file', async () => {
    fs.writeFileSync(config.ENV_FILE_PATH, 'HOST=0.0.0.0\nPORT=3030\n', 'utf8');

    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/settings/general').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    expect(res.body.settings).to.be.an('object');
    // Raw env key names are returned (not camelCase field names).
    expect(res.body.settings.HOST).to.be.a('string');
    expect(res.body.settings.PORT).to.be.a('string');
  });
});

describe('database keys on the General settings', () => {
  const dbEnv = 'DB_CLIENT=sqlite\nSQLITE_DB_PATH=/data/h.db\nPG_HOST=db\nPG_PASSWORD=s3cret\nPORT=3030\n';

  it('never returns PG_PASSWORD from the General settings', async () => {
    fs.writeFileSync(config.ENV_FILE_PATH, dbEnv, 'utf8');
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/settings/general').set('Cookie', cookie);
    expect(res.status).to.equal(200);
    expect(res.body.settings).to.not.have.property('PG_PASSWORD');
    expect(JSON.stringify(res.body)).to.not.include('s3cret');
    expect(res.body.databasePasswordSet).to.equal(true);
    expect(res.body.settings.PG_HOST).to.equal('db');
  });

  it('ignores database keys posted to the General settings', async () => {
    fs.writeFileSync(config.ENV_FILE_PATH, dbEnv, 'utf8');
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/settings/general')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        settings: {
          DB_CLIENT: 'postgres',
          PG_PASSWORD: 'evil',
          SQLITE_DB_PATH: '/evil',
          PG_HOST: 'evil',
          PORT: '4000',
        },
      });
    expect(res.status).to.equal(200);
    const written = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    expect(written).to.include('DB_CLIENT=sqlite');
    expect(written).to.include('PG_PASSWORD=s3cret');
    expect(written).to.include('SQLITE_DB_PATH=/data/h.db');
    expect(written).to.include('PG_HOST=db');
    expect(written).to.not.include('evil');
    expect(written).to.include('PORT=4000');
  });
});

describe('POST /api/settings/general', () => {
  it('returns { ok: true, restartRequired: true }', async () => {
    // test/setup.mjs points config.ENV_FILE_PATH at a temp file.
    fs.writeFileSync(config.ENV_FILE_PATH, 'HOST=0.0.0.0\nPORT=3030\n', 'utf8');

    const { cookie, csrfToken } = await getAuthSession();

    // POST accepts raw env key names directly.
    const res = await request(app)
      .post('/api/settings/general')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ settings: { HOST: '127.0.0.1' } });

    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(true);
    expect(res.body.restartRequired).to.equal(true);

    // Verify the .env was updated.
    const written = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    expect(written).to.include('HOST=127.0.0.1');
  });

  it('rejects values containing line breaks to prevent .env injection', async () => {
    const { cookie, csrfToken } = await getAuthSession();

    fs.writeFileSync(config.ENV_FILE_PATH, 'HOST=0.0.0.0\nPORT=3030\n', 'utf8');

    const res = await request(app)
      .post('/api/settings/general')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ settings: { HOST: '0.0.0.0\nAUTH_PASSWORD_HASH=deadbeef' } });

    expect(res.status).to.equal(400);
    expect(res.body.error).to.include('line breaks');

    // The injected line must not have been written to disk.
    const written = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    expect(written).to.not.include('AUTH_PASSWORD_HASH=deadbeef');
  });
});

// ── Notification prefs ────────────────────────────────────────────────────────

describe('POST /api/notification-prefs', () => {
  beforeEach(cleanDb);

  it('returns 403 without CSRF', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app)
      .post('/api/notification-prefs')
      .set('Cookie', cookie)
      .send({ pm2Name: 'my-app', alertsEnabled: false });
    expect(res.status).to.equal(403);
  });

  it('updates alerts_enabled on a monitored process and returns correct shape', async () => {
    await addMonitored('pref-test-app');

    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/notification-prefs')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ pm2Name: 'pref-test-app', alertsEnabled: false });

    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(true);
    expect(res.body.pm2Name).to.equal('pref-test-app');
    expect(res.body.alertsEnabled).to.equal(false);
  });

  /**
   * Send a notification-prefs change with a fresh session.
   *
   * @param {object} body
   * @returns {Promise<import('supertest').Response>}
   */
  async function postPrefs(body) {
    const { cookie, csrfToken } = await getAuthSession();
    return request(app).post('/api/notification-prefs').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send(body);
  }

  it('adds an ignore pattern and answers with the stored list', async () => {
    await addMonitored('pref-ignore-app');

    const res = await postPrefs({
      pm2Name: 'pref-ignore-app',
      addAlertIgnorePattern: ' %Registration%not yet started% ',
    });

    expect(res.status).to.equal(200);
    expect(res.body.alertIgnorePatterns).to.deep.equal(['%Registration%not yet started%']);
    expect(res.body).to.not.have.property('alertsEnabled');
    expect((await getAlertPrefs('pref-ignore-app')).ignorePatterns).to.deep.equal(['%Registration%not yet started%']);
    expect(await getAlertsEnabled('pref-ignore-app')).to.equal(true);
  });

  it('applies a change to the stored list, so a change made elsewhere is kept', async () => {
    await addMonitored('pref-ignore-app');
    await setAlertIgnorePatterns('pref-ignore-app', ['first']);

    // A client still showing an empty list adds a second pattern.
    const res = await postPrefs({ pm2Name: 'pref-ignore-app', addAlertIgnorePattern: 'second' });

    expect(res.status).to.equal(200);
    expect(res.body.alertIgnorePatterns).to.deep.equal(['first', 'second']);
  });

  it('removes one ignore pattern and keeps the others', async () => {
    await addMonitored('pref-ignore-app');
    await setAlertIgnorePatterns('pref-ignore-app', ['first', 'second']);

    const res = await postPrefs({ pm2Name: 'pref-ignore-app', removeAlertIgnorePattern: 'first' });

    expect(res.status).to.equal(200);
    expect(res.body.alertIgnorePatterns).to.deep.equal(['second']);
    expect((await getAlertPrefs('pref-ignore-app')).ignorePatterns).to.deep.equal(['second']);
  });

  it('does not add a pattern the list holds in another spelling', async () => {
    await addMonitored('pref-ignore-app');
    await setAlertIgnorePatterns('pref-ignore-app', ['Timeout']);

    const res = await postPrefs({ pm2Name: 'pref-ignore-app', addAlertIgnorePattern: 'timeout' });

    expect(res.status).to.equal(200);
    expect(res.body.alertIgnorePatterns).to.deep.equal(['Timeout']);
  });

  it('rejects an ignore pattern that would ignore every message', async () => {
    await addMonitored('pref-ignore-app');

    const res = await postPrefs({ pm2Name: 'pref-ignore-app', addAlertIgnorePattern: '%' });

    expect(res.status).to.equal(400);
    expect((await getAlertPrefs('pref-ignore-app')).ignorePatterns).to.deep.equal([]);
  });

  it('answers 404 to a pattern change for a process that is not monitored', async () => {
    const res = await postPrefs({ pm2Name: 'not-monitored', addAlertIgnorePattern: 'boom' });

    expect(res.status).to.equal(404);
  });

  it('stores nothing when one part of a combined change is invalid', async () => {
    await addMonitored('pref-ignore-app');
    await setAlertIgnorePatterns(
      'pref-ignore-app',
      Array.from({ length: 50 }, (_, i) => `p${i}`),
    );

    const res = await postPrefs({
      pm2Name: 'pref-ignore-app',
      alertsEnabled: false,
      addAlertIgnorePattern: 'one more',
    });

    expect(res.status).to.equal(400);
    expect(await getAlertsEnabled('pref-ignore-app')).to.equal(true);
    expect((await getAlertPrefs('pref-ignore-app')).ignorePatterns).to.have.length(50);
  });

  it('rejects a request that changes nothing', async () => {
    const res = await postPrefs({ pm2Name: 'pref-test-app' });

    expect(res.status).to.equal(400);
  });

  it('is a no-op (200) for a process not in monitored_processes', async () => {
    const { cookie, csrfToken } = await getAuthSession();
    const res = await request(app)
      .post('/api/notification-prefs')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ pm2Name: 'not-monitored', alertsEnabled: false });

    expect(res.status).to.equal(200);
    expect(res.body.ok).to.equal(true);
  });
});

describe('POST /api/database/choice (first-run card)', () => {
  beforeEach(cleanDb);

  /**
   * Post a body to the choice route; the CSRF token is single use, so every
   * call signs in anew.
   *
   * @param {object} body
   * @returns {Promise<import('supertest').Response>}
   */
  async function postChoice(body) {
    const { cookie, csrfToken } = await getAuthSession();
    return request(app).post('/api/database/choice').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send(body);
  }

  it('answers 401 without a session', async () => {
    const res = await request(app).post('/api/database/choice').send({ keep: 'sqlite' });
    expect(res.status).to.equal(401);
  });

  it('needs the CSRF token', async () => {
    const { cookie } = await getAuthSession();
    const res = await request(app).post('/api/database/choice').set('Cookie', cookie).send({ keep: 'sqlite' });
    expect(res.status).to.equal(403);
  });

  it('answers 400 for any body but { keep: "sqlite" }', async () => {
    for (const body of [{}, { keep: 'postgres' }, { keep: 1 }, { keep: 'SQLite' }]) {
      const res = await postChoice(body);
      expect(res.status, JSON.stringify(body)).to.equal(400);
    }
    const { cookie } = await getAuthSession();
    const page = await request(app).get('/api/settings/database').set('Cookie', cookie);
    expect(page.body.choiceMade).to.equal(false);
  });

  it('sets the choice, which GET /api/settings/database then reports', async () => {
    const res = await postChoice({ keep: 'sqlite' });
    expect(res.status).to.equal(200);
    const { cookie } = await getAuthSession();
    const page = await request(app).get('/api/settings/database').set('Cookie', cookie);
    expect(page.body.choiceMade).to.equal(true);
  });

  it('keeps database.choiceMade out of the alerting settings', async () => {
    await postChoice({ keep: 'sqlite' });
    const { cookie } = await getAuthSession();
    const res = await request(app).get('/api/alerting/settings').set('Cookie', cookie);
    expect(res.body.settings).to.not.have.property('database.choiceMade');
  });
});

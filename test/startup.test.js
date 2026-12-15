/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { startRuntime } from '../lib/transport/startup.js';
import app, { server } from '../lib/transport/server.js';
import config from '../lib/config.js';
import logger from '../lib/service/logger.js';
import { getActiveDbConfig, getStartupStatus, openDatabase } from '../lib/service/databaseStartup.js';
import { getDb, swapDb } from '../lib/storage/db.js';
import { MigrationError } from '../lib/storage/migrate.js';
import { purgeExpired, sampleOnce } from '../lib/service/metricsScheduler.js';
import { runWatchCycle } from '../lib/service/branchWatcher.js';
import { runAutoBackup } from '../lib/service/backupService.js';
import { createDropWarning, storePacketLines } from '../lib/service/logBus.js';
import { captureLogs, unavailableDb, unavailableError } from './helpers/unavailableDb.js';

/**
 * The error the PM2 client gives when the daemon's socket is gone.
 *
 * @returns {Error}
 */
function pm2Refused() {
  return Object.assign(new Error('connect ECONNREFUSED /home/hawkeye/.pm2/rpc.sock'), { code: 'ECONNREFUSED' });
}

describe('runtime startup', () => {
  it('starts the log bus and listener before launching backfill in the background', async () => {
    const events = [];
    let onListening;

    await startRuntime({
      startLogBus: async () => events.push('bus'),
      startServices: () => events.push('services'),
      listen: (callback) => {
        events.push('listen');
        onListening = callback;
      },
      backfill: async () => events.push('backfill'),
      onBackfillError: () => assert.fail('backfill should not fail'),
    });

    assert.deepEqual(events, ['services', 'listen']);
    onListening();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['services', 'listen', 'bus', 'backfill']);
  });

  it('retries a failed log bus attach and backfills only after it succeeds', async () => {
    const events = [];
    let onListening;
    let attempts = 0;

    await startRuntime({
      startLogBus: async () => {
        attempts += 1;
        events.push(`bus-${attempts}`);
        if (attempts === 1) throw new Error('PM2 unavailable');
      },
      startServices: () => {},
      listen: (callback) => {
        onListening = callback;
      },
      backfill: async () => events.push('backfill'),
      onBackfillError: (error) => events.push(`error:${error.message}`),
      waitBeforeRetry: async () => events.push('wait'),
    });

    onListening();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(events, ['bus-1', 'error:PM2 unavailable', 'wait', 'bus-2', 'backfill']);
  });
});

describe('database startup: status page', () => {
  let suiteConfig;
  let logs;

  beforeEach(() => {
    suiteConfig = getActiveDbConfig();
    logs = captureLogs(logger);
  });

  afterEach(async () => {
    // Back to 'ready' with the suite's database.
    await openDatabase({ readConfig: () => suiteConfig, connect: async () => getDb() });
    logs.restore();
  });

  /**
   * Put the startup into the given state the way a database that is away
   * (waiting) or a failed migration (failed) does.
   *
   * @param {'waiting'|'failed'} state
   * @returns {Promise<void>}
   */
  async function enter(state) {
    const controller = new AbortController();
    const db = await openDatabase({
      readConfig: () => ({ client: 'sqlite', previousClient: null, sqlitePath: '/nonexistent/x.db', pg: null }),
      connect: async () => {
        throw state === 'waiting' ? unavailableError() : new MigrationError('099.x.js', new Error('boom'));
      },
      sleep: async () => controller.abort(),
      signal: controller.signal,
    });
    assert.equal(db, null);
    assert.equal(getStartupStatus(), state);
  }

  /**
   * The text between <body> and </body>.
   *
   * @param {string} html
   * @returns {string}
   */
  function bodyOf(html) {
    return html.match(/<body>([\s\S]*)<\/body>/)[1].trim();
  }

  it('answers 503 with only the sentence while waiting', async () => {
    await enter('waiting');
    const sentence = 'Hawkeye is waiting for its database.';

    const api = await request(app).get('/api/auth/session');
    assert.equal(api.status, 503);
    assert.deepEqual(api.body, { error: sentence });
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
    assert.equal(login.status, 503);
    assert.deepEqual(login.body, { error: sentence });
    const mcp = await request(app).post('/mcp').send({});
    assert.equal(mcp.status, 503);
    assert.deepEqual(mcp.body, { error: sentence });

    for (const page of ['/', '/login', '/app.js', '/styles.css']) {
      const res = await request(app).get(page);
      assert.equal(res.status, 503, page);
      assert.match(res.headers['content-type'], /^text\/html/, page);
      assert.equal(bodyOf(res.text), sentence, page);
      assert.doesNotMatch(res.text, /<script|<a\b|<img|<link|<form/i, page);
      for (const secret of [os.hostname(), config.AUTH_USERNAME, String(config.PORT)]) {
        assert.ok(!res.text.includes(secret), `${page} shows ${secret}`);
      }
    }
  });

  it('says it cannot start after a failure', async () => {
    await enter('failed');
    const sentence = 'Hawkeye cannot start, see its log.';

    const api = await request(app).get('/api/processes');
    assert.equal(api.status, 503);
    assert.deepEqual(api.body, { error: sentence });
    const page = await request(app).get('/');
    assert.equal(page.status, 503);
    assert.equal(bodyOf(page.text), sentence);
    assert.ok(!page.text.includes('099.x.js'), 'the error stays in the log');
  });

  it('refuses the WebSocket until the database is ready', async () => {
    await enter('waiting');
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const answer = await new Promise((resolve, reject) => {
        const socket = net.connect(server.address().port, '127.0.0.1', () => {
          socket.write(
            'GET /ws/stream HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
          );
        });
        let data = '';
        socket.on('data', (chunk) => (data += chunk));
        socket.on('close', () => resolve(data));
        socket.on('error', reject);
      });
      assert.match(answer, /^HTTP\/1\.1 503 /);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('answers 503 when the database goes away while running', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.92')
      .send({ username: 'admin', password: 'admin' });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'];

    const restore = swapDb(unavailableDb());
    try {
      // A route that catches its errors, and one that leaves them to the error handler.
      for (const route of ['/api/alerting/settings', '/api/auth/sign-in']) {
        const res = await request(app).get(route).set('Cookie', cookie);
        assert.equal(res.status, 503, route);
        assert.deepEqual(res.body, { error: 'Database not reachable' }, route);
      }
    } finally {
      restore();
    }
  });
  it('answers 500, not 503, for a connection error that is not the database', async () => {
    // PM2 routes cannot be pointed at a fake daemon, and this machine may run
    // a real one; the error reaches the same answer paths through the
    // shared adapter instead. A raw ECONNREFUSED (PM2, a webhook) is not the database.
    const login = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.94')
      .send({ username: 'admin', password: 'admin' });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'];
    const refused = async () => {
      throw pm2Refused();
    };
    const restore = swapDb({ ...unavailableDb(), get: refused, all: refused, run: refused });
    try {
      const caught = await request(app).get('/api/alerting/settings').set('Cookie', cookie);
      assert.equal(caught.status, 500);
      assert.match(caught.body.error, /ECONNREFUSED/);
      const handled = await request(app).get('/api/auth/sign-in').set('Cookie', cookie);
      assert.equal(handled.status, 500);
      assert.deepEqual(handled.body, { error: 'Internal server error' });
    } finally {
      restore();
    }
  });
});

describe('database startup: background jobs without a database', () => {
  let logs;
  let restore;

  beforeEach(() => {
    logs = captureLogs(logger);
    restore = swapDb(unavailableDb());
  });

  afterEach(() => {
    restore();
    logs.restore();
  });

  /** The captured lines that say the database is away. */
  const awayLines = () => logs.lines.filter((line) => /not reachable/i.test(line));

  it('reports a PM2 outage as a sampling error, not as the database', async () => {
    await sampleOnce({
      loadProcessList: async () => {
        throw pm2Refused();
      },
      collectHost: async () => ({ cpu: 1, ram: 2, disk: 3 }),
    });
    assert.equal(logs.lines.length, 1, logs.lines.join('\n'));
    assert.match(logs.lines[0], /Sampling error: connect ECONNREFUSED/);
    assert.equal(awayLines().length, 0);
  });

  it('skips a metrics sample with one line', async () => {
    await sampleOnce({
      loadProcessList: async () => [{ pm_id: 0, name: 'api', monit: { cpu: 1, memory: 2 }, pm2_env: {} }],
      collectHost: async () => ({ cpu: 1, ram: 2, disk: 3 }),
    });
    assert.equal(logs.lines.length, 1, logs.lines.join('\n'));
    assert.equal(awayLines().length, 1);
  });

  it('skips the host sample and the rest of the tick with one line', async () => {
    // The orphan check works, the host sample is the first write that fails.
    restore();
    const db = unavailableDb();
    restore = swapDb({ ...db, transaction: async (fn) => fn({ ...db, all: async () => [] }) });
    await sampleOnce({ loadProcessList: async () => [], collectHost: async () => ({ cpu: 1, ram: 2, disk: 3 }) });
    assert.equal(logs.lines.length, 1, logs.lines.join('\n'));
    assert.equal(awayLines().length, 1);
  });

  it('skips the purge with one line', async () => {
    await purgeExpired('Purge');
    assert.equal(logs.lines.length, 1, logs.lines.join('\n'));
    assert.equal(awayLines().length, 1);
  });

  it('skips a branch watcher cycle with one line', async () => {
    // The watched deployments can be read, the database is gone right after.
    restore();
    const db = unavailableDb();
    let reads = 0;
    const row = {
      id: 'd1',
      pm2_name: 'watched-app',
      repo_url: path.join(os.tmpdir(), 'hawkeye-no-such-repo.git'),
      branch: 'main',
      deploy_path: path.join(os.tmpdir(), 'hawkeye-no-such-deploy'),
      watch_enabled: 1,
      watch_last_checked_at: null,
      deploying: 0,
    };
    restore = swapDb({ ...db, all: async () => (reads++ === 0 ? [row] : db.all()) });
    // The poll fails first (no such repository), then recording that fails:
    // the cycle ends with one line about the database instead of a rejection.
    await runWatchCycle();
    assert.equal(awayLines().length, 1, logs.lines.join('\n'));
    assert.ok(
      logs.lines.every((line) => /not reachable|poll failed/.test(line)),
      logs.lines.join('\n'),
    );
  });

  it('skips an auto backup with one line', async () => {
    let notified = 0;
    await runAutoBackup({ notify: async () => notified++ });
    assert.equal(notified, 0);
    assert.equal(logs.lines.length, 1, logs.lines.join('\n'));
    assert.equal(awayLines().length, 1);
  });

  it('drops log lines and warns once a minute with the count', async () => {
    let clock = 0;
    const warn = createDropWarning((count) => `Database not reachable, dropped ${count} log lines`, {
      now: () => clock,
    });
    await storePacketLines('api', ['a', 'b'], 'stdout', 1, { onDatabaseAway: warn });
    await storePacketLines('api', ['c'], 'stdout', 2, { onDatabaseAway: warn });
    clock += 60_000;
    await storePacketLines('api', ['d'], 'stdout', 3, { onDatabaseAway: warn });
    assert.deepEqual(
      logs.lines.map((line) => line.replace(/^WARN /, '')),
      [
        '[LOG_BUS] Database not reachable, dropped 2 log lines',
        '[LOG_BUS] Database not reachable, dropped 2 log lines',
      ],
    );
  });
});

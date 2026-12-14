/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import request from 'supertest';
import app from '../lib/transport/server.js';
import {
  annotateSystemProcesses,
  cpuPercent,
  listSystemProcesses,
  parseCpuTime,
  parsePasswd,
  parseProcStat,
  parseProcStatus,
  parsePsLine,
  signalProcess,
} from '../lib/service/systemProcesses.js';

const ACTOR = { name: 'User: test', identity: 'test' };
const supported = process.platform !== 'win32';

/** Start a Node process that idles until it is signalled. */
async function startSleeper() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  return child;
}

/** The start time the process list shows for `pid`. */
async function listedStart(pid) {
  const { processes } = await listSystemProcesses();
  return processes.find((p) => p.pid === pid)?.startedAt;
}

describe('system processes', () => {
  describe('parsing', () => {
    it('reads /proc/<pid>/stat even when the name holds spaces and parentheses', () => {
      const fields = ['S', '1', '2', '2', '0', '-1', '4194560', '100', '0', '0', '0', '250', '50'];
      const rest = [...fields, '0', '0', '20', '0', '4', '0', '123456', '1000'];
      const stat = parseProcStat(`4242 (my (odd) app) ${rest.join(' ')}`);
      assert.deepEqual(stat, { comm: 'my (odd) app', state: 'S', ppid: 1, ticks: 300, startTicks: 123456 });
    });

    it('returns null for a truncated stat line', () => {
      assert.equal(parseProcStat('12 (x) S 1'), null);
    });

    it('reads uid and resident memory from /proc/<pid>/status', () => {
      const text = 'Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t  20480 kB\n';
      assert.deepEqual(parseProcStatus(text), { uid: 1000, rssKb: 20480 });
      assert.deepEqual(parseProcStatus('Name:\tkthreadd\nUid:\t0\t0\t0\t0\n'), { uid: 0, rssKb: 0 });
    });

    it('maps user ids to names from /etc/passwd', () => {
      const users = parsePasswd(
        'root:x:0:0:root:/root:/bin/bash\n# comment\ndeploy:x:1000:1000::/home/deploy:/bin/sh\n',
      );
      assert.equal(users.get(0), 'root');
      assert.equal(users.get(1000), 'deploy');
      assert.equal(users.size, 2);
    });

    it('turns the TIME column of ps into seconds', () => {
      assert.equal(parseCpuTime('0:00.42'), 0.42);
      assert.equal(parseCpuTime('2:41:07'), 9667);
      assert.equal(parseCpuTime('1-02:03:04'), 93784);
    });

    it('parses a line of ps with a start date and a command with spaces', () => {
      const row = parsePsLine(
        '  3120     1   501 deploy   64.2  5.1 419840 R+     2:41.07 Mon Dec 14 08:41:14 2026 node /srv/a b.js',
      );
      assert.equal(row.pid, 3120);
      assert.equal(row.user, 'deploy');
      assert.equal(row.cpu, 64.2);
      assert.equal(row.rss, 419840 * 1024);
      assert.equal(row.state, 'R');
      assert.equal(row.command, 'node /srv/a b.js');
      assert.equal(row.startedAt, new Date(2026, 11, 14, 8, 41, 14).getTime());
    });

    it('computes the share of one core between two samples', () => {
      // 150 ticks (1.5 s of CPU) in 2 s of wall time.
      assert.equal(cpuPercent(100, 250, 2000), 75);
      assert.equal(cpuPercent(250, 100, 2000), 0);
      assert.equal(cpuPercent(0, 10, 0), 0);
    });
  });

  describe('annotation', () => {
    const rows = [
      { pid: 10, uid: 1000, command: 'node server.js' },
      { pid: 11, uid: 1000, command: 'PM2 v7.0.2: God Daemon (/home/deploy/.pm2)' },
      { pid: 12, uid: 1000, command: 'node lib/transport/server.js' },
      { pid: 13, uid: 0, command: '/sbin/init' },
    ];

    it('marks PM2 apps, the PM2 daemon and Hawkeye itself', () => {
      const annotated = annotateSystemProcesses(rows, [{ pid: 10, pm_id: 3, name: 'api' }], { selfPid: 12, uid: 1000 });
      assert.deepEqual(
        annotated.map((p) => [p.pid, p.kind, p.pm2]),
        [
          [10, 'pm2', { id: 3, name: 'api' }],
          [11, 'pm2-daemon', null],
          [12, 'self', null],
          [13, null, null],
        ],
      );
    });

    it('lets a user signal only their own processes, and root every one', () => {
      const asUser = annotateSystemProcesses(rows, [], { selfPid: 1, uid: 1000 });
      assert.deepEqual(
        asUser.map((p) => p.canSignal),
        [true, true, true, false],
      );
      const asRoot = annotateSystemProcesses(rows, [], { selfPid: 1, uid: 0 });
      assert.ok(asRoot.every((p) => p.canSignal));
    });
  });

  (supported ? describe : describe.skip)('on this machine', function () {
    this.timeout(15_000);

    it('lists this test process with a summary', async () => {
      const result = await listSystemProcesses();
      assert.equal(result.supported, true);
      const self = result.processes.find((p) => p.pid === process.pid);
      assert.ok(self, 'the test process is listed');
      assert.ok(self.startedAt > 0);
      assert.ok(self.rss > 0);
      assert.equal(result.summary.tasks, result.processes.length);
      assert.equal(result.summary.load.length, 3);
    });

    it('refuses an invalid pid or signal', async () => {
      assert.equal((await signalProcess({ pid: 1, signal: 'SIGTERM' }, ACTOR)).status, 400);
      assert.equal((await signalProcess({ pid: 0.5, signal: 'SIGTERM' }, ACTOR)).status, 400);
      assert.equal((await signalProcess({ pid: process.pid, signal: 'SIGHUP' }, ACTOR)).status, 400);
    });

    it('sends nothing when the pid now belongs to another process', async () => {
      const child = await startSleeper();
      try {
        const startedAt = await listedStart(child.pid);
        const result = await signalProcess({ pid: child.pid, signal: 'SIGTERM', startedAt: startedAt - 60_000 }, ACTOR);
        assert.equal(result.status, 409);
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
      } finally {
        child.kill('SIGKILL');
      }
    });

    it('ends a process and answers 404 once it is gone', async () => {
      const child = await startSleeper();
      const startedAt = await listedStart(child.pid);
      const exited = once(child, 'exit');
      assert.deepEqual(await signalProcess({ pid: child.pid, signal: 'SIGTERM', startedAt }, ACTOR), { ok: true });
      const [, signal] = await exited;
      assert.equal(signal, 'SIGTERM');
      assert.equal((await signalProcess({ pid: child.pid, signal: 'SIGKILL', startedAt }, ACTOR)).status, 404);
    });
  });

  (supported ? describe : describe.skip)('POST /api/system/processes/:pid/signal', function () {
    this.timeout(15_000);
    let cookie;

    before(async () => {
      const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
      cookie = res.headers['set-cookie'][0];
    });

    /** A fresh single-use CSRF token. */
    const csrf = async () => (await request(app).get('/api/auth/session').set('Cookie', cookie)).body.csrfToken;

    it('needs a CSRF token', async () => {
      const res = await request(app)
        .post(`/api/system/processes/${process.pid}/signal`)
        .set('Cookie', cookie)
        .send({ signal: 'SIGTERM' });
      assert.equal(res.status, 403);
    });

    it('refuses a pid that is not a number', async () => {
      const res = await request(app)
        .post('/api/system/processes/abc/signal')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', await csrf())
        .send({ signal: 'SIGTERM' });
      assert.equal(res.status, 400);
    });

    it('signals a process', async () => {
      const child = await startSleeper();
      const startedAt = await listedStart(child.pid);
      const exited = once(child, 'exit');
      const res = await request(app)
        .post(`/api/system/processes/${child.pid}/signal`)
        .set('Cookie', cookie)
        .set('X-CSRF-Token', await csrf())
        .send({ signal: 'SIGKILL', startedAt });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const [, signal] = await exited;
      assert.equal(signal, 'SIGKILL');
    });
  });
});

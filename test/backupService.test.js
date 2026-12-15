/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../lib/config.js';
import { getDb } from '../lib/storage/db.js';
import { createDeployment } from '../lib/storage/deploymentStorage.js';
import { saveBackupSettings, setBackupPassword } from '../lib/service/backupSettings.js';
import { unpackBackup } from '../lib/service/backupArchive.js';
import {
  backupFilePath,
  cleanupBackupLeftovers,
  createBackup,
  cronForSchedule,
  deleteBackup,
  listBackups,
  runAutoBackup,
  saveUpload,
  stagingRoot,
  withBackupLock,
} from '../lib/service/backupService.js';
import { Readable } from 'node:stream';

const AT_3AM = Date.UTC(2026, 11, 11, 3, 0, 0);

/** A deployment with shared data in `.shared/<name>/db`. */
async function makeDeployment(name) {
  const deployPath = path.join(config.DEPLOY_BASE_DIR, name);
  await createDeployment({
    pm2Name: name,
    repoUrl: 'https://github.com/example/app.git',
    branch: 'master',
    deployPath,
    startScript: 'index.js',
    installCmd: 'npm install',
    envVars: {},
    pm2Options: {},
    sharedPaths: ['db'],
  });
  const db = path.join(config.DEPLOY_BASE_DIR, '.shared', name, 'db');
  fs.mkdirSync(db, { recursive: true });
  fs.writeFileSync(path.join(db, 'data.txt'), `data of ${name}`);
  return db;
}

describe('backupService', () => {
  let folder;

  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
    await getDb().run('DELETE FROM alerting_settings');
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-backups-'));
    assert.equal((await saveBackupSettings({ folder })).ok, true);
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(path.join(config.DEPLOY_BASE_DIR, '.shared'), { recursive: true, force: true });
  });

  it('refuses without a password', async () => {
    const result = await createBackup({ deployments: 'all', settings: true, trigger: 'manual' });
    assert.deepEqual(result, { ok: false, status: 400, error: 'Set a backup password first.' });
  });

  it('leaves the mode of a backup folder that already exists', async () => {
    await setBackupPassword('correct horse');
    fs.chmodSync(folder, 0o755);
    const result = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    assert.equal(result.ok, true, result.error);
    assert.equal(fs.statSync(folder).mode & 0o777, 0o755);
  });

  it('creates a missing backup folder for its owner only', async () => {
    await setBackupPassword('correct horse');
    const nested = path.join(folder, 'nested');
    assert.equal((await saveBackupSettings({ folder: nested })).ok, true);
    const result = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    assert.equal(result.ok, true, result.error);
    assert.equal(fs.statSync(nested).mode & 0o777, 0o700);
  });

  it('refuses a backup of nothing', async () => {
    await setBackupPassword('correct horse');
    const result = await createBackup({ deployments: [], settings: false, trigger: 'manual' });
    assert.equal(result.status, 400);
  });

  it('refuses a deployment it does not know', async () => {
    await setBackupPassword('correct horse');
    const result = await createBackup({ deployments: ['nope'], settings: false, trigger: 'manual' });
    assert.deepEqual(result, { ok: false, status: 400, error: 'Deployment "nope" not found.' });
  });

  it('writes a file named by time and trigger, mode 600, that unpacks', async () => {
    await setBackupPassword('correct horse');
    await makeDeployment('app_a');
    const result = await createBackup(
      { deployments: ['app_a'], settings: false, trigger: 'auto' },
      { now: () => AT_3AM },
    );
    assert.equal(result.ok, true);
    assert.equal(result.backup.file, 'hawkeye-backup-20261211-030000-auto.hkb');
    const file = path.join(folder, result.backup.file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-unpacked-'));
    try {
      await unpackBackup(file, 'correct horse', target);
      assert.equal(fs.readFileSync(path.join(target, 'deployments/app_a/shared/db/data.txt'), 'utf8'), 'data of app_a');
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
    assert.deepEqual(fs.readdirSync(await stagingRoot()), []);
  });

  it("'all' means every deployment", async () => {
    await setBackupPassword('correct horse');
    await makeDeployment('app_a');
    await makeDeployment('app_b');
    const result = await createBackup({ deployments: 'all', settings: true, trigger: 'manual' });
    assert.deepEqual([...result.backup.deployments].sort(), ['app_a', 'app_b']);
    assert.equal(result.backup.settings, true);
  });

  it('lists backups newest first and ignores foreign files, temp files and staging', async () => {
    await setBackupPassword('correct horse');
    await createBackup({ deployments: [], settings: true, trigger: 'manual' }, { now: () => AT_3AM });
    await createBackup({ deployments: [], settings: true, trigger: 'mcp' }, { now: () => AT_3AM + 60_000 });
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(folder, 'hawkeye-backup-20261211-040000-auto.hkb.tmp'), 'x');
    fs.mkdirSync(path.join(await stagingRoot(), 'abc'), { recursive: true });

    const list = await listBackups();
    assert.deepEqual(
      list.map((b) => b.file),
      ['hawkeye-backup-20261211-030100-mcp.hkb', 'hawkeye-backup-20261211-030000-manual.hkb'],
    );
    assert.equal(list[0].trigger, 'mcp');
    assert.equal(list[0].settings, true);
    assert.deepEqual(list[0].deployments, []);
    assert.equal(list[0].size, fs.statSync(path.join(folder, list[0].file)).size);
    assert.equal(list[0].createdAt, AT_3AM + 60_000);
  });

  it('keeps the newest N backups after a backup', async () => {
    await setBackupPassword('correct horse');
    await saveBackupSettings({ keep: 2 });
    for (let i = 0; i < 4; i += 1) {
      await createBackup({ deployments: [], settings: true, trigger: 'auto' }, { now: () => AT_3AM + i * 1000 });
    }
    assert.deepEqual(
      (await listBackups()).map((b) => b.file),
      ['hawkeye-backup-20261211-030003-auto.hkb', 'hawkeye-backup-20261211-030002-auto.hkb'],
    );
  });

  it('a second backup while one runs gets 409', async () => {
    await setBackupPassword('correct horse');
    let release;
    const held = withBackupLock(() => new Promise((resolve) => (release = resolve)));
    const result = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    assert.deepEqual(result, { ok: false, status: 409, error: 'A backup or restore is running.' });
    release();
    await held;
    assert.equal((await createBackup({ deployments: [], settings: true, trigger: 'manual' })).ok, true);
  });

  it('a failing backup leaves no file and no stage folder', async function () {
    if (process.getuid?.() === 0) this.skip();
    await setBackupPassword('correct horse');
    const db = await makeDeployment('app_a');
    fs.chmodSync(path.join(db, 'data.txt'), 0o000);
    try {
      const result = await createBackup({ deployments: ['app_a'], settings: false, trigger: 'manual' });
      assert.equal(result.ok, false);
      assert.equal(result.status, 500);
      assert.match(result.error, /^Backup failed: /);
    } finally {
      fs.chmodSync(path.join(db, 'data.txt'), 0o600);
    }
    assert.deepEqual(
      fs.readdirSync(folder).filter((name) => name !== '.staging'),
      [],
    );
    assert.deepEqual(fs.readdirSync(await stagingRoot()), []);
  });

  it('backupFilePath accepts only backup names', async () => {
    assert.equal(await backupFilePath('../x.hkb'), null);
    assert.equal(await backupFilePath('hawkeye-backup-x.hkb'), null);
    assert.equal(await backupFilePath('hawkeye-backup-20261211-030000-manual.hkb/../../etc'), null);
    assert.equal(
      await backupFilePath('hawkeye-backup-20261211-030000-manual.hkb'),
      path.join(folder, 'hawkeye-backup-20261211-030000-manual.hkb'),
    );
  });

  it('deletes a backup and refuses a name that is none', async () => {
    await setBackupPassword('correct horse');
    const { backup } = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    assert.deepEqual(await deleteBackup(backup.file), { ok: true });
    assert.deepEqual(await listBackups(), []);
    assert.equal((await deleteBackup('notes.txt')).status, 404);
  });

  it('cleans up temp files and staging left by a stop in the middle', async () => {
    fs.writeFileSync(path.join(folder, 'hawkeye-backup-20261211-030000-auto.hkb.tmp'), 'x');
    fs.mkdirSync(path.join(await stagingRoot(), 'restore-1'), { recursive: true });
    fs.writeFileSync(path.join(await stagingRoot(), 'upload-1.hkb'), 'x');
    await cleanupBackupLeftovers();
    assert.deepEqual(
      fs.readdirSync(folder).filter((name) => name !== '.staging'),
      [],
    );
    assert.deepEqual(fs.readdirSync(await stagingRoot()), []);
  });

  describe('auto backup', () => {
    it('turns a schedule into a cron expression', () => {
      assert.equal(cronForSchedule({ enabled: true, frequency: 'daily', weekday: 1, time: '03:00' }), '0 3 * * *');
      assert.equal(cronForSchedule({ enabled: true, frequency: 'weekly', weekday: 0, time: '02:30' }), '30 2 * * 0');
      assert.equal(cronForSchedule({ enabled: false, frequency: 'daily', weekday: 1, time: '03:00' }), null);
    });

    it('backs up everything with trigger auto', async () => {
      await setBackupPassword('correct horse');
      await makeDeployment('app_a');
      await runAutoBackup();
      const [backup] = await listBackups();
      assert.equal(backup.trigger, 'auto');
      assert.deepEqual(backup.deployments, ['app_a']);
      assert.equal(backup.settings, true);
    });

    it('alerts once when it fails', async () => {
      const sent = [];
      await runAutoBackup({ notify: async (...args) => sent.push(args) });
      assert.equal(sent.length, 1);
      assert.equal(sent[0][0], 'pm2-hawkeye');
      assert.equal(sent[0][1], 'error');
      assert.match(sent[0][2], /^Auto backup failed: Set a backup password first\./);
    });

    it('skips its run while a backup or restore runs', async () => {
      await setBackupPassword('correct horse');
      const sent = [];
      let release;
      const held = withBackupLock(() => new Promise((resolve) => (release = resolve)));
      await runAutoBackup({ notify: async (...args) => sent.push(args) });
      release();
      await held;
      assert.deepEqual(await listBackups(), []);
      assert.deepEqual(sent, []);
    });
  });

  describe('saveUpload', () => {
    it('stores an upload in the staging folder', async () => {
      const result = await saveUpload(Readable.from([Buffer.from('backup bytes')]));
      assert.equal(result.ok, true);
      assert.equal(fs.readFileSync(path.join(await stagingRoot(), result.upload), 'utf8'), 'backup bytes');
    });

    it('refuses an upload that grows past the limit and keeps no file', async () => {
      const body = Readable.from([Buffer.alloc(8), Buffer.alloc(8)]);
      const result = await saveUpload(body, { maxBytes: 10 });
      assert.deepEqual(result, { ok: false, status: 413, error: 'A backup to restore can be at most 5 GB.' });
      assert.deepEqual(fs.readdirSync(await stagingRoot()), []);
    });

    it('keeps no file of a body that breaks off', async () => {
      const body = new Readable({
        read() {
          this.destroy(new Error('aborted'));
        },
      });
      await assert.rejects(saveUpload(body), /aborted/);
      assert.deepEqual(fs.readdirSync(await stagingRoot()), []);
    });

    it('keeps no file of a body that broke off before it was read', async () => {
      const body = new Readable({ read() {} });
      body.on('error', () => {});
      body.destroy(new Error('aborted'));
      await assert.rejects(saveUpload(body));
      // A file opened late would show up only after the cleanup ran.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(fs.readdirSync(await stagingRoot()), []);
    });
  });
});

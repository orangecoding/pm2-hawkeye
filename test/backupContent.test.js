/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import config from '../lib/config.js';
import { getDb } from '../lib/storage/db.js';
import { createDeployment } from '../lib/storage/deploymentStorage.js';
import { addMonitored, setAlertIgnorePatterns } from '../lib/storage/monitoringStorage.js';
import { setSetting } from '../lib/storage/alertingSettingsStorage.js';
import { stageBackup } from '../lib/service/backupContent.js';

const APP = 'backup_app';
const deployPath = path.join(config.DEPLOY_BASE_DIR, APP);
const shared = path.join(config.DEPLOY_BASE_DIR, '.shared', APP);

/** Create the deployment record the tests back up. */
async function makeDeployment({ envFile = '', sharedPaths = ['db'] } = {}) {
  return await createDeployment({
    pm2Name: APP,
    repoUrl: 'https://github.com/example/app.git',
    branch: 'master',
    deployPath,
    startScript: 'index.js',
    installCmd: 'npm install',
    buildCmd: null,
    preSetupScript: null,
    postSetupScript: null,
    envVars: { NODE_ENV: 'production' },
    pm2Options: { env_file: envFile },
    sharedPaths,
  });
}

describe('backupContent', () => {
  let tmp;
  let stage;
  let envBefore;

  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
    await getDb().run('DELETE FROM monitored_processes');
    await getDb().run('DELETE FROM alerting_settings');
    fs.rmSync(shared, { recursive: true, force: true });
    fs.mkdirSync(path.join(shared, 'db'), { recursive: true });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-content-'));
    stage = path.join(tmp, 'stage');
    fs.mkdirSync(stage);
    envBefore = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(shared, { recursive: true, force: true });
    fs.writeFileSync(config.ENV_FILE_PATH, envBefore, 'utf8');
  });

  it('copies a SQLite database in WAL mode while another connection writes', async () => {
    await makeDeployment();
    const writer = new Database(path.join(shared, 'db', 'listings.db'));
    try {
      writer.pragma('journal_mode = WAL');
      writer.pragma('wal_autocheckpoint = 0');
      writer.exec('CREATE TABLE t (n INTEGER)');
      const insert = writer.prepare('INSERT INTO t VALUES (?)');
      for (let i = 0; i < 100; i += 1) insert.run(i);
      assert.equal(fs.existsSync(path.join(shared, 'db', 'listings.db-wal')), true);

      await stageBackup({ deployments: [APP], settings: false }, stage);
    } finally {
      writer.close();
    }
    const staged = path.join(stage, 'deployments', APP, 'shared', 'db');
    // Before opening the copy, which creates its own -wal and -shm files.
    assert.deepEqual(fs.readdirSync(staged), ['listings.db']);
    const copy = new Database(path.join(staged, 'listings.db'), { readonly: true });
    try {
      assert.equal(copy.prepare('SELECT count(*) AS n FROM t').get().n, 100);
    } finally {
      copy.close();
    }
  });

  it('copies other files as they are and skips links, naming them in the log', async () => {
    await makeDeployment();
    fs.writeFileSync(path.join(shared, 'db', 'notes.json'), '{"a":1}');
    fs.mkdirSync(path.join(shared, 'db', 'sub'));
    fs.writeFileSync(path.join(shared, 'db', 'sub', 'x.txt'), 'x');
    fs.symlinkSync('/etc', path.join(shared, 'db', 'etc-link'));
    const log = [];

    await stageBackup({ deployments: [APP], settings: false }, stage, (line) => log.push(line));

    const staged = path.join(stage, 'deployments', APP, 'shared', 'db');
    assert.equal(fs.readFileSync(path.join(staged, 'notes.json'), 'utf8'), '{"a":1}');
    assert.equal(fs.readFileSync(path.join(staged, 'sub', 'x.txt'), 'utf8'), 'x');
    assert.equal(fs.existsSync(path.join(staged, 'etc-link')), false);
    assert.ok(log.some((line) => line.includes('etc-link')));
  });

  it('writes the manifest and the deployment fields', async () => {
    await makeDeployment();
    fs.writeFileSync(path.join(shared, 'db', 'notes.json'), '12345');

    const manifest = await stageBackup({ deployments: [APP], settings: false }, stage);

    assert.equal(manifest.format, 1);
    assert.equal(manifest.settings, false);
    assert.equal(manifest.hawkeyeVersion, config.APP_VERSION);
    assert.equal(manifest.deployments.length, 1);
    const [entry] = manifest.deployments;
    assert.equal(entry.name, APP);
    assert.equal(entry.repoUrl, 'https://github.com/example/app.git');
    assert.equal(entry.branch, 'master');
    assert.deepEqual(entry.sharedPaths, [{ path: 'db', bytes: 5 }]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(stage, 'manifest.json'), 'utf8')),
      JSON.parse(JSON.stringify(manifest)),
    );
    const stored = JSON.parse(fs.readFileSync(path.join(stage, 'deployments', APP, 'deployment.json'), 'utf8'));
    assert.equal(stored.appName, APP);
    assert.deepEqual(stored.fields.envVars, { NODE_ENV: 'production' });
    assert.deepEqual(stored.fields.sharedPaths, ['db']);
  });

  it('includes the env file content when the path is editable', async () => {
    const envFile = path.join(tmp, 'env', '.env');
    fs.mkdirSync(path.dirname(envFile));
    fs.writeFileSync(envFile, 'TOKEN=abc\n');
    await makeDeployment({ envFile });

    const manifest = await stageBackup({ deployments: [APP], settings: false }, stage);

    const stored = JSON.parse(fs.readFileSync(path.join(stage, 'deployments', APP, 'deployment.json'), 'utf8'));
    assert.equal(stored.envFileContent, 'TOKEN=abc\n');
    assert.deepEqual(manifest.deployments[0].envFile, { path: envFile, included: true });
  });

  it('notes why when the env file comes from the repository', async () => {
    await makeDeployment({ envFile: '.env' });
    const manifest = await stageBackup({ deployments: [APP], settings: false }, stage);
    assert.equal(manifest.deployments[0].envFile.included, false);
    assert.match(manifest.deployments[0].envFile.reason, /repository/);
  });

  it('notes a missing env file', async () => {
    await makeDeployment({ envFile: path.join(tmp, 'missing', '.env') });
    const manifest = await stageBackup({ deployments: [APP], settings: false }, stage);
    assert.equal(manifest.deployments[0].envFile.included, false);
    assert.match(manifest.deployments[0].envFile.reason, /does not exist/);
  });

  it('includes the monitoring prefs', async () => {
    await makeDeployment();
    await addMonitored(APP);
    await setAlertIgnorePatterns(APP, ['%timeout%']);
    await stageBackup({ deployments: [APP], settings: false }, stage);
    const stored = JSON.parse(fs.readFileSync(path.join(stage, 'deployments', APP, 'deployment.json'), 'utf8'));
    assert.deepEqual(stored.monitoring, { monitored: true, alertsEnabled: true, alertIgnorePatterns: ['%timeout%'] });
  });

  it('settings leave out backup.* and auth.* and take every .env key', async () => {
    await setSetting('backup.password', 'correct horse');
    await setSetting('auth.passwordLogin', '0');
    await setSetting('alert.mode', 'all');
    await setSetting('mcp.key', 'secret-mcp-key');
    fs.writeFileSync(config.ENV_FILE_PATH, 'PORT=3030\nAUTH_PASSWORD_HASH=abc\n', 'utf8');

    const manifest = await stageBackup({ deployments: [], settings: true }, stage);

    assert.equal(manifest.settings, true);
    const settings = JSON.parse(fs.readFileSync(path.join(stage, 'settings', 'settings.json'), 'utf8'));
    assert.deepEqual(settings.alerting, { 'alert.mode': 'all', 'mcp.key': 'secret-mcp-key' });
    assert.deepEqual(settings.env, { PORT: '3030', AUTH_PASSWORD_HASH: 'abc' });
  });

  it('keeps database keys and database.* settings out of a backup', async () => {
    await setSetting('database.migration', '{"state":"x"}');
    await setSetting('alert.mode', 'all');
    fs.writeFileSync(
      config.ENV_FILE_PATH,
      'PORT=3030\nDB_CLIENT=postgres\nSQLITE_DB_PATH=/x.db\nPG_HOST=h\nPG_PASSWORD=secret\n',
      'utf8',
    );

    await stageBackup({ deployments: [], settings: true }, stage);

    const raw = fs.readFileSync(path.join(stage, 'settings', 'settings.json'), 'utf8');
    const settings = JSON.parse(raw);
    assert.deepEqual(settings.alerting, { 'alert.mode': 'all' });
    assert.deepEqual(settings.env, { PORT: '3030' });
    assert.equal(raw.includes('secret'), false);
  });

  it('rejects a deployment it does not know', async () => {
    await assert.rejects(stageBackup({ deployments: ['nope'], settings: false }, stage), /Deployment "nope" not found/);
  });
});

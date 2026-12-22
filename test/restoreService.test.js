/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../lib/config.js';
import { getDb } from '../lib/storage/db.js';
import {
  createDeployment,
  deleteDeployment,
  getAllDeployments,
  getDeploymentByName,
  setDeploying,
} from '../lib/storage/deploymentStorage.js';
import { getSetting, setSetting } from '../lib/storage/alertingSettingsStorage.js';
import { addMonitored, getAlertPrefs, isMonitored, setAlertIgnorePatterns } from '../lib/storage/monitoringStorage.js';
import { runDeploy } from '../lib/service/deployRunner.js';
import { createDeploymentRecord, deploymentToFields, editDeployment } from '../lib/service/deploymentOperations.js';
import { fakePm2, git } from './helpers/deployFixtures.js';
import { saveBackupSettings, setBackupPassword } from '../lib/service/backupSettings.js';
import { createBackup, stagingRoot, withBackupLock } from '../lib/service/backupService.js';
import {
  applyRestore,
  cancelRestore,
  getPendingRestore,
  getRestoreState,
  moveDir,
  planRestore,
  prepareRestore,
} from '../lib/service/restoreService.js';

/** The staging folder a prepared restore unpacked into. */
const getPendingDir = async (restoreId) => path.join(await stagingRoot(), `restore-${restoreId}`);

const noProcesses = { loadProcessList: async () => [] };

/** A deployment record with shared data in `.shared/<name>/db`. */
async function makeDeployment(name) {
  await createDeployment({
    pm2Name: name,
    repoUrl: 'https://github.com/example/app.git',
    branch: 'master',
    deployPath: path.join(config.DEPLOY_BASE_DIR, name),
    startScript: 'index.js',
    installCmd: 'skip',
    envVars: {},
    pm2Options: {},
    sharedPaths: ['db'],
  });
  const db = path.join(config.DEPLOY_BASE_DIR, '.shared', name, 'db');
  fs.mkdirSync(db, { recursive: true });
  fs.writeFileSync(path.join(db, 'data.txt'), `data of ${name}`);
}

describe('restoreService: prepare and plan', () => {
  let folder;

  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
    await getDb().run('DELETE FROM alerting_settings');
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-restore-'));
    await saveBackupSettings({ folder });
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(path.join(config.DEPLOY_BASE_DIR, '.shared'), { recursive: true, force: true });
  });

  it('tries the stored password first, then asks for the one of the file', async () => {
    await setBackupPassword('first pass');
    await makeDeployment('app_a');
    const { backup } = await createBackup({ deployments: ['app_a'], settings: false, trigger: 'manual' });
    await setBackupPassword('second pass');

    const asked = await prepareRestore({ file: backup.file }, noProcesses);
    assert.equal(asked.ok, false);
    assert.equal(asked.status, 422);
    assert.equal(asked.needsPassword, true);

    const wrong = await prepareRestore({ file: backup.file, password: 'third pass' }, noProcesses);
    assert.equal(wrong.status, 422);
    assert.match(wrong.error, /does not fit/);

    const ok = await prepareRestore({ file: backup.file, password: 'first pass' }, noProcesses);
    assert.equal(ok.ok, true);
    assert.deepEqual(
      ok.plan.deployments.map((item) => [item.name, item.kind]),
      [['app_a', 'existing']],
    );
    assert.equal(ok.plan.settings, null);
    const pending = getPendingRestore(ok.restoreId);
    assert.equal(
      fs.readFileSync(path.join(pending.dir, 'deployments/app_a/shared/db/data.txt'), 'utf8'),
      'data of app_a',
    );
    cancelRestore(ok.restoreId);
  });

  it('refuses a backup that is not there', async () => {
    const result = await prepareRestore({ file: 'hawkeye-backup-20261211-030000-manual.hkb' }, noProcesses);
    assert.deepEqual(result, { ok: false, status: 404, error: 'Backup not found.' });
  });

  it('refuses a file that is not a backup', async () => {
    await setBackupPassword('first pass');
    fs.mkdirSync(await stagingRoot(), { recursive: true });
    const upload = 'upload-00000000-0000-4000-8000-000000000000.hkb';
    fs.writeFileSync(path.join(await stagingRoot(), upload), 'hello');
    const result = await prepareRestore({ upload }, noProcesses);
    assert.equal(result.status, 400);
    assert.match(result.error, /not a Hawkeye backup/);
  });

  it('refuses while a backup or restore runs', async () => {
    await setBackupPassword('first pass');
    const { backup } = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    let release;
    const held = withBackupLock(() => new Promise((resolve) => (release = resolve)));
    const result = await prepareRestore({ file: backup.file }, noProcesses);
    release();
    await held;
    assert.deepEqual(result, { ok: false, status: 409, error: 'A backup or restore is running.' });
  });

  it('expires a restore nobody applied', async () => {
    await setBackupPassword('first pass');
    const { backup } = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    const prepared = await prepareRestore({ file: backup.file }, { ...noProcesses, expireMs: 20 });
    const { dir } = getPendingRestore(prepared.restoreId);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(getPendingRestore(prepared.restoreId), null);
    assert.equal(fs.existsSync(dir), false);
  });

  it('cancel removes the staging folder', async () => {
    await setBackupPassword('first pass');
    const { backup } = await createBackup({ deployments: [], settings: true, trigger: 'manual' });
    const prepared = await prepareRestore({ file: backup.file }, noProcesses);
    const { dir } = getPendingRestore(prepared.restoreId);
    assert.deepEqual(cancelRestore(prepared.restoreId), { ok: true });
    assert.equal(fs.existsSync(dir), false);
    assert.deepEqual(cancelRestore(prepared.restoreId), {
      ok: false,
      status: 404,
      error: 'This restore expired, pick the backup again.',
    });
  });

  describe('planRestore', () => {
    const manifest = {
      format: 1,
      createdAt: 1797013000000,
      deployments: ['a', 'b', 'c', 'd'].map((name) => ({
        name,
        repoUrl: `https://github.com/example/${name}.git`,
        branch: 'main',
        commit: 'abc1234',
        version: '1.0.0',
        sharedPaths: name === 'a' ? [{ path: 'db', bytes: 10 }] : [],
        envFile: name === 'a' ? { path: '/etc/app/.env', included: true } : null,
      })),
      settings: true,
    };
    const settings = {
      alerting: { 'alert.mode': 'all', 'mcp.key': 'key-from-backup', 'mcp.enabled': '1' },
      env: { PORT: '3030', AUTH_PASSWORD_HASH: 'hash-from-backup', HOST: '0.0.0.0' },
    };
    const live = (overrides = {}) => ({
      deploymentNames: new Set(['a']),
      pm2Names: new Set(['a', 'b']),
      folderExists: (name) => name === 'c',
      deployPathOf: (name) => `/apps/${name}`,
      mcpKey: 'live-key',
      env: { PORT: '3030', AUTH_PASSWORD_HASH: 'live-hash' },
      sharedExists: () => false,
      ...overrides,
    });

    it('names the shared data a new or plain PM2 item would set aside', () => {
      const withData = {
        ...manifest,
        deployments: manifest.deployments.map((d) => ({
          ...d,
          sharedPaths: [
            { path: 'db', bytes: 10 },
            { path: 'uploads', bytes: 5 },
          ],
        })),
      };
      const plan = planRestore(withData, { settings }, live({ sharedExists: (name, p) => p === 'db' }));
      assert.deepEqual(
        plan.deployments.map((item) => [item.name, item.sharedDataNow]),
        [
          ['a', []],
          ['b', ['db']],
          ['c', ['db']],
          ['d', ['db']],
        ],
      );
    });

    it('tells new, existing and plain PM2 names apart', () => {
      const plan = planRestore(manifest, { settings }, live());
      assert.deepEqual(
        plan.deployments.map((item) => [item.name, item.kind, item.folderAtPath]),
        [
          ['a', 'existing', false],
          ['b', 'plain-pm2', false],
          ['c', 'new', true],
          ['d', 'new', false],
        ],
      );
      assert.equal(plan.deployments[0].envFilePath, '/etc/app/.env');
      assert.equal(plan.deployments[2].deployPath, '/apps/c');
      assert.deepEqual(plan.deployments[0].sharedPaths, [{ path: 'db', bytes: 10 }]);
    });

    it('keeps a live MCP key and takes the one of the backup when there is none', () => {
      assert.equal(planRestore(manifest, { settings }, live()).settings.mcpKeyTakenOver, false);
      assert.equal(planRestore(manifest, { settings }, live({ mcpKey: null })).settings.mcpKeyTakenOver, true);
    });

    it('lists the .env keys that change without their values', () => {
      const plan = planRestore(manifest, { settings }, live());
      assert.deepEqual(plan.settings.envChanges, [
        { key: 'AUTH_PASSWORD_HASH', secret: true },
        { key: 'HOST', secret: false },
      ]);
      assert.equal(plan.settings.restartNeeded, true);
      assert.equal(plan.settings.alerting, true);
      assert.equal(JSON.stringify(plan).includes('hash-from-backup'), false);
      assert.equal(JSON.stringify(plan).includes('key-from-backup'), false);
    });

    it('has no settings row for a backup without settings', () => {
      assert.equal(planRestore({ ...manifest, settings: false }, { settings: null }, live()).settings, null);
    });
  });
});

describe('restoreService: apply', function () {
  // Every restore deploys from a local repository.
  this.timeout(60_000);

  // A URL the deployment validation accepts; git is told to fetch it from the
  // local test repository instead (url.<base>.insteadOf).
  const REPO_URL = 'https://github.com/example/restore-app.git';
  const gitConfigEnv = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];

  let dir;
  let folder;
  let remote;
  let work;
  let pm2;
  let clock;
  let order;
  let envBefore;

  /** Commit a new start script to the remote branch. */
  function pushIndex(content) {
    fs.writeFileSync(path.join(work, 'index.js'), content);
    git(work, 'add', 'index.js');
    git(work, 'commit', '-q', '-m', content);
    git(work, 'push', '-q', remote, 'HEAD:refs/heads/main');
  }

  function ops() {
    return {
      startProcess: async (options) => {
        order.push(`start ${options.name}`);
        return pm2.startProcess(options);
      },
      loadProcessList: pm2.loadProcessList,
      saveProcessList: pm2.saveProcessList.bind(pm2),
      stopProcess: async (id) => {
        order.push(`stop ${id}`);
        return pm2.stopProcess(id);
      },
      deleteProcess: async (name) => {
        order.push(`delete ${name}`);
        return pm2.deleteProcess(name);
      },
      now: () => (clock += 1000),
      sleep: async () => {},
      healthWindowMs: 3000,
      healthPollMs: 1000,
    };
  }

  const sharedData = (name) => path.join(config.DEPLOY_BASE_DIR, '.shared', name, 'db', 'data.txt');

  /** A deployed app with `content` in its shared data. */
  async function deployedApp(name, content = `data of ${name}`) {
    const created = await createDeploymentRecord({
      appName: name,
      repoUrl: REPO_URL,
      branch: 'main',
      startScript: 'index.js',
      installCmd: 'skip',
      sharedPaths: ['db'],
    });
    assert.equal(created.ok, true, created.error);
    const result = await runDeploy(created.deployment, { isRedeploy: false, ops: ops() });
    assert.deepEqual(result, { ok: true });
    fs.writeFileSync(sharedData(name), content);
    return created.deployment;
  }

  /** Remove every trace of a deployment, as if the server had lost it. */
  async function forget(name) {
    await deleteDeployment((await getDeploymentByName(name)).id);
    pm2.processes.delete(name);
    fs.rmSync(path.join(config.DEPLOY_BASE_DIR, name), { recursive: true, force: true });
    fs.rmSync(path.join(config.DEPLOY_BASE_DIR, '.releases', name), { recursive: true, force: true });
    fs.rmSync(path.join(config.DEPLOY_BASE_DIR, '.shared', name), { recursive: true, force: true });
  }

  async function backupOf(deployments, settings = false) {
    const result = await createBackup({ deployments, settings, trigger: 'manual' });
    assert.equal(result.ok, true, result.error);
    return result.backup.file;
  }

  async function restore(file, choice) {
    const prepared = await prepareRestore({ file }, { loadProcessList: pm2.loadProcessList });
    assert.equal(prepared.ok, true, prepared.error);
    const applied = applyRestore(prepared.restoreId, choice, { ops: ops() });
    assert.equal(applied.ok, true, applied.error);
    await applied.done;
    return { prepared, state: getRestoreState() };
  }

  const leftovers = (name) => fs.readdirSync(path.join(config.DEPLOY_BASE_DIR, '.shared', name)).sort();

  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
    await getDb().run('DELETE FROM alerting_settings');
    await getDb().run('DELETE FROM monitored_processes');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-restore-apply-'));
    folder = path.join(dir, 'backups');
    remote = path.join(dir, 'remote.git');
    work = path.join(dir, 'work');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['init', '-q', work]);
    pushIndex('// one');
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = `url.${remote}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = REPO_URL;
    pm2 = fakePm2();
    clock = Date.UTC(2026, 11, 1, 12, 0, 0);
    order = [];
    await saveBackupSettings({ folder });
    await setBackupPassword('correct horse');
    envBefore = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
  });

  afterEach(() => {
    for (const name of fs.readdirSync(config.DEPLOY_BASE_DIR)) {
      fs.rmSync(path.join(config.DEPLOY_BASE_DIR, name), { recursive: true, force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(config.ENV_FILE_PATH, envBefore, 'utf8');
    for (const name of gitConfigEnv) delete process.env[name];
  });

  it('restores a lost app with its shared data and deploys it', async () => {
    await deployedApp('app_x', 'backup data');
    const file = await backupOf(['app_x']);
    await forget('app_x');

    const { prepared, state } = await restore(file, { deployments: ['app_x'], settings: false });

    assert.equal(prepared.plan.deployments[0].kind, 'new');
    assert.deepEqual(state.items, [{ name: 'app_x', status: 'done' }]);
    assert.equal(state.running, false);
    assert.equal(fs.readFileSync(sharedData('app_x'), 'utf8'), 'backup data');
    assert.equal(pm2.processes.get('app_x').pm2_env.status, 'online');
    const record = (await getAllDeployments()).find((d) => d.pm2_name === 'app_x');
    assert.equal(record.deploys[0].triggered_by, 'restore');
    assert.equal(fs.existsSync(await getPendingDir(prepared.restoreId)), false, 'the staging folder is gone');
  });

  it("replaces an existing app's data, keeps the old copy and stops the app right before the switch", async () => {
    await deployedApp('app_x', 'backup data');
    const file = await backupOf(['app_x']);
    fs.writeFileSync(sharedData('app_x'), 'newer data');
    order = [];

    const { state } = await restore(file, { deployments: ['app_x'], settings: false });

    assert.deepEqual(state.items, [{ name: 'app_x', status: 'done' }]);
    assert.equal(fs.readFileSync(sharedData('app_x'), 'utf8'), 'backup data');
    const kept = leftovers('app_x').filter((name) => name.startsWith('db.before-restore-'));
    assert.equal(kept.length, 1);
    assert.equal(
      fs.readFileSync(path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_x', kept[0], 'data.txt'), 'utf8'),
      'newer data',
    );
    // By name, so every instance of a cluster stops.
    assert.deepEqual(
      order.filter((step) => step.startsWith('stop') || step.startsWith('start')),
      ['stop app_x', 'start app_x'],
    );
  });

  it('stops the app again before it puts the previous data back', async () => {
    await deployedApp('app_x', 'backup data');
    const file = await backupOf(['app_x']);
    pushIndex('CRASH');
    order = [];

    const { state } = await restore(file, { deployments: ['app_x'], settings: false });

    assert.equal(state.items[0].status, 'failed');
    assert.deepEqual(
      order.filter((step) => step.startsWith('stop') || step.startsWith('start')),
      ['stop app_x', 'start app_x', 'stop app_x', 'start app_x'],
    );
  });

  it('sets aside only the shared paths the backup brings for an app Hawkeye lost', async () => {
    await deployedApp('app_x', 'backup data');
    const file = await backupOf(['app_x']);
    // Hawkeye lost its record and the process is gone, the data stayed.
    fs.writeFileSync(sharedData('app_x'), 'newer data');
    fs.mkdirSync(path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_x', 'uploads'));
    fs.writeFileSync(path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_x', 'uploads', 'u.txt'), 'upload');
    await deleteDeployment((await getDeploymentByName('app_x')).id);
    pm2.processes.delete('app_x');

    const { prepared, state } = await restore(file, { deployments: ['app_x'], settings: false });

    assert.deepEqual(prepared.plan.deployments[0].sharedDataNow, ['db']);
    assert.equal(state.items[0].status, 'done', state.items[0].error);
    assert.equal(fs.readFileSync(sharedData('app_x'), 'utf8'), 'backup data');
    const kept = leftovers('app_x').find((name) => name.startsWith('db.before-restore-'));
    assert.ok(kept, leftovers('app_x').join(', '));
    assert.equal(
      fs.readFileSync(path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_x', kept, 'data.txt'), 'utf8'),
      'newer data',
    );
    assert.equal(
      fs.readFileSync(path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_x', 'uploads', 'u.txt'), 'utf8'),
      'upload',
    );
    assert.equal(fs.existsSync(path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_x.before-restore')), false);
  });

  describe('configuration and env file of an existing app', () => {
    let envPath;

    beforeEach(() => {
      envPath = path.join(dir, 'secrets', 'app_e', '.env');
    });

    /** A deployed app with an env file outside its folder, backed up with A=backup. */
    async function backedUpApp() {
      const created = await createDeploymentRecord({
        appName: 'app_e',
        repoUrl: REPO_URL,
        branch: 'main',
        startScript: 'index.js',
        installCmd: 'skip',
        pm2Options: { env_file: envPath },
        envFileContent: 'A=backup\n',
      });
      assert.equal(created.ok, true, created.error);
      assert.deepEqual(await runDeploy(created.deployment, { isRedeploy: false, ops: ops() }), { ok: true });
      const file = await backupOf(['app_e']);
      // Changed since the backup.
      const record = await getDeploymentByName('app_e');
      const edited = await editDeployment(record.id, { ...deploymentToFields(record), envVars: { B: '2' } });
      assert.equal(edited.ok, true, edited.error);
      fs.writeFileSync(envPath, 'A=newer\n');
      return file;
    }

    it('puts the previous configuration and env file back when the deploy fails', async () => {
      const file = await backedUpApp();
      pushIndex('CRASH');

      const { state } = await restore(file, { deployments: ['app_e'], settings: false });

      assert.equal(state.items[0].status, 'failed');
      assert.deepEqual((await getDeploymentByName('app_e')).env_vars, { B: '2' });
      assert.equal(fs.readFileSync(envPath, 'utf8'), 'A=newer\n');
      assert.deepEqual(fs.readdirSync(path.dirname(envPath)), ['.env']);
    });

    it('keeps the env file it replaced next to it', async () => {
      const file = await backedUpApp();

      const { state } = await restore(file, { deployments: ['app_e'], settings: false });

      assert.equal(state.items[0].status, 'done', state.items[0].error);
      assert.deepEqual((await getDeploymentByName('app_e')).env_vars, {});
      assert.equal(fs.readFileSync(envPath, 'utf8'), 'A=backup\n');
      const kept = fs.readdirSync(path.dirname(envPath)).find((name) => name.startsWith('.env.before-restore-'));
      assert.ok(kept);
      assert.equal(fs.readFileSync(path.join(path.dirname(envPath), kept), 'utf8'), 'A=newer\n');
      assert.equal(fs.statSync(path.join(path.dirname(envPath), kept)).mode & 0o777, 0o600);
    });
  });

  describe('a database shared as a single file', () => {
    const shared = (name, file) => path.join(config.DEPLOY_BASE_DIR, '.shared', 'app_db', file);

    /** A deployed app whose shared path is the file data.db. */
    async function appWithDbFile() {
      const created = await createDeploymentRecord({
        appName: 'app_db',
        repoUrl: REPO_URL,
        branch: 'main',
        startScript: 'index.js',
        installCmd: 'skip',
        sharedPaths: ['data.db'],
      });
      assert.equal(created.ok, true, created.error);
      assert.deepEqual(await runDeploy(created.deployment, { isRedeploy: false, ops: ops() }), { ok: true });
      fs.rmSync(shared('app_db', 'data.db'), { recursive: true, force: true });
      fs.writeFileSync(shared('app_db', 'data.db'), 'backup db');
    }

    /** The live database as an app left it: main file plus WAL and index. */
    function liveDb() {
      fs.writeFileSync(shared('app_db', 'data.db'), 'newer db');
      fs.writeFileSync(shared('app_db', 'data.db-wal'), 'newer wal');
      fs.writeFileSync(shared('app_db', 'data.db-shm'), 'newer shm');
    }

    it('keeps the WAL with the old copy and opens the restored file without it', async () => {
      await appWithDbFile();
      const file = await backupOf(['app_db']);
      liveDb();

      const { state } = await restore(file, { deployments: ['app_db'], settings: false });

      assert.equal(state.items[0].status, 'done', state.items[0].error);
      assert.equal(fs.readFileSync(shared('app_db', 'data.db'), 'utf8'), 'backup db');
      const kept = leftovers('app_db').find((name) => /^data\.db\.before-restore-\d{8}-\d{6}$/.test(name));
      assert.ok(kept, leftovers('app_db').join(', '));
      assert.deepEqual(leftovers('app_db'), ['data.db', kept, `${kept}-shm`, `${kept}-wal`].sort());
      assert.equal(fs.readFileSync(shared('app_db', kept), 'utf8'), 'newer db');
      assert.equal(fs.readFileSync(shared('app_db', `${kept}-wal`), 'utf8'), 'newer wal');
    });

    it('puts the WAL back with the file when the deploy fails', async () => {
      await appWithDbFile();
      const file = await backupOf(['app_db']);
      liveDb();
      pushIndex('CRASH');
      const restoreOps = ops();
      const start = restoreOps.startProcess;
      // The failing release writes a WAL of its own next to the restored file.
      restoreOps.startProcess = async (options) => {
        if (fs.readFileSync(path.resolve(options.cwd, options.script), 'utf8').includes('CRASH')) {
          fs.writeFileSync(shared('app_db', 'data.db-wal'), 'wal of the restored copy');
        }
        return start(options);
      };
      const prepared = await prepareRestore({ file }, { loadProcessList: pm2.loadProcessList });
      const applied = applyRestore(
        prepared.restoreId,
        { deployments: ['app_db'], settings: false },
        { ops: restoreOps },
      );
      await applied.done;

      assert.equal(getRestoreState().items[0].status, 'failed');
      assert.equal(fs.readFileSync(shared('app_db', 'data.db'), 'utf8'), 'newer db');
      assert.equal(fs.readFileSync(shared('app_db', 'data.db-wal'), 'utf8'), 'newer wal');
      assert.equal(fs.readFileSync(shared('app_db', 'data.db-shm'), 'utf8'), 'newer shm');
      assert.deepEqual(leftovers('app_db'), ['data.db', 'data.db-shm', 'data.db-wal']);
    });
  });

  it('puts the previous data back when the deploy fails', async () => {
    await deployedApp('app_x', 'backup data');
    const file = await backupOf(['app_x']);
    fs.writeFileSync(sharedData('app_x'), 'newer data');
    pushIndex('CRASH');

    const { state } = await restore(file, { deployments: ['app_x'], settings: false });

    assert.equal(state.items[0].status, 'failed');
    assert.match(state.items[0].error, /Health check failed/);
    assert.equal(fs.readFileSync(sharedData('app_x'), 'utf8'), 'newer data');
    assert.deepEqual(leftovers('app_x'), ['db']);
  });

  it('fails the item of an app that is deploying and goes on with the next', async () => {
    const a = await deployedApp('app_a');
    await deployedApp('app_b');
    const file = await backupOf(['app_a', 'app_b']);
    await setDeploying(a.id, true);

    const { state } = await restore(file, { deployments: ['app_a', 'app_b'], settings: false });

    assert.deepEqual(state.items, [
      { name: 'app_a', status: 'failed', error: 'A deploy is in progress.' },
      { name: 'app_b', status: 'done' },
    ]);
    await setDeploying(a.id, false);
  });

  it('fails an item that no longer validates and goes on with the next', async () => {
    await deployedApp('app_a');
    await deployedApp('app_b');
    const file = await backupOf(['app_a', 'app_b']);
    const prepared = await prepareRestore({ file }, { loadProcessList: pm2.loadProcessList });
    const stored = getPendingRestore(prepared.restoreId).deployments.app_a;
    stored.fields.pm2Options = { env_file: path.join(config.DEPLOY_BASE_DIR, 'app_a', '.env') };
    stored.envFileContent = 'A=1\n';

    const applied = applyRestore(
      prepared.restoreId,
      { deployments: ['app_a', 'app_b'], settings: false },
      { ops: ops() },
    );
    await applied.done;
    const state = getRestoreState();

    assert.equal(state.items[0].status, 'failed');
    assert.match(state.items[0].error, /inside the app folder/);
    assert.equal(state.items[1].status, 'done');
  });

  it('removes a plain PM2 process of the same name, then deploys', async () => {
    await deployedApp('app_p');
    const file = await backupOf(['app_p']);
    await forget('app_p');
    pm2.processes.set('app_p', { name: 'app_p', pid: 1, pm_id: 42, pm2_env: { status: 'online' } });
    order = [];

    const { prepared, state } = await restore(file, { deployments: ['app_p'], settings: false });

    assert.equal(prepared.plan.deployments[0].kind, 'plain-pm2');
    assert.equal(state.items[0].status, 'done');
    assert.ok(order.indexOf('delete app_p') < order.indexOf('start app_p'));
    assert.equal(pm2.processes.get('app_p').pm2_env.status, 'online');
  });

  it('restores monitoring prefs after the deploy', async () => {
    await deployedApp('app_x');
    await addMonitored('app_x');
    await setAlertIgnorePatterns('app_x', ['%timeout%']);
    const file = await backupOf(['app_x']);
    await forget('app_x');
    await getDb().run('DELETE FROM monitored_processes');

    await restore(file, { deployments: ['app_x'], settings: false });

    assert.equal(await isMonitored('app_x'), true);
    assert.deepEqual((await getAlertPrefs('app_x')).ignorePatterns, ['%timeout%']);
  });

  it('restores settings, never backup.*, and keeps a live MCP key', async () => {
    await setSetting('alert.mode', 'all');
    await setSetting('mcp.key', 'key-of-backup');
    await setSetting('mcp.enabled', '1');
    fs.writeFileSync(config.ENV_FILE_PATH, 'PORT=3030\n', 'utf8');
    const file = await backupOf([], true);
    await setSetting('alert.mode', 'errors');
    await setSetting('mcp.key', 'live-key');
    await setSetting('mcp.enabled', '0');
    fs.writeFileSync(config.ENV_FILE_PATH, 'PORT=4000\n', 'utf8');
    const prepared = await prepareRestore({ file }, { loadProcessList: pm2.loadProcessList });
    getPendingRestore(prepared.restoreId).settings.alerting['backup.password'] = 'evil';

    const applied = applyRestore(prepared.restoreId, { deployments: [], settings: true }, { ops: ops() });
    await applied.done;
    const state = getRestoreState();

    assert.equal(state.settings.status, 'done');
    assert.equal(state.settings.restartNeeded, true);
    assert.equal(await getSetting('alert.mode'), 'all');
    assert.equal(await getSetting('mcp.key'), 'live-key');
    assert.equal(await getSetting('mcp.enabled'), '0');
    assert.equal(await getSetting('backup.password'), 'correct horse');
    assert.match(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), /^PORT=3030$/m);
  });

  it('restores no database key', async () => {
    fs.writeFileSync(config.ENV_FILE_PATH, 'PORT=3030\n', 'utf8');
    const file = await backupOf([], true);
    fs.writeFileSync(
      config.ENV_FILE_PATH,
      'PORT=4000\nDB_CLIENT=postgres\nSQLITE_DB_PATH=/live.db\nPG_PASSWORD=live-secret\n',
      'utf8',
    );
    const prepared = await prepareRestore({ file }, { loadProcessList: pm2.loadProcessList });
    const pending = getPendingRestore(prepared.restoreId).settings;
    // An older backup may hold database keys.
    pending.env = { ...pending.env, SQLITE_DB_PATH: '/old.db', PG_PASSWORD: 'old-secret', DB_CLIENT: 'sqlite' };

    const applied = applyRestore(prepared.restoreId, { deployments: [], settings: true }, { ops: ops() });
    await applied.done;

    const written = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
    assert.match(written, /^PORT=3030$/m);
    assert.match(written, /^DB_CLIENT=postgres$/m);
    assert.match(written, /^SQLITE_DB_PATH=\/live\.db$/m);
    assert.match(written, /^PG_PASSWORD=live-secret$/m);
    assert.equal(written.includes('old'), false);
  });

  it('takes the MCP key of the backup when none is set', async () => {
    await setSetting('mcp.key', 'key-of-backup');
    await setSetting('mcp.enabled', '1');
    const file = await backupOf([], true);
    await getDb().run("DELETE FROM alerting_settings WHERE key LIKE 'mcp.%'");

    await restore(file, { deployments: [], settings: true });

    assert.equal(await getSetting('mcp.key'), 'key-of-backup');
    assert.equal(await getSetting('mcp.enabled'), '1');
  });

  it('refuses an apply of a restore that expired, or of names not in the backup', async () => {
    assert.deepEqual(applyRestore('nope', { deployments: [], settings: false }), {
      ok: false,
      status: 404,
      error: 'This restore expired, pick the backup again.',
    });
    await deployedApp('app_x');
    const file = await backupOf(['app_x']);
    const prepared = await prepareRestore({ file }, { loadProcessList: pm2.loadProcessList });
    const result = applyRestore(prepared.restoreId, { deployments: ['other'], settings: false });
    assert.equal(result.status, 400);
    cancelRestore(prepared.restoreId);
  });

  it('moveDir falls back to copy and remove across file systems', async () => {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'sub', 'x.txt'), 'x');
    const dest = path.join(dir, 'elsewhere', 'dest');
    let calls = 0;

    await moveDir(src, dest, {
      rename: async () => {
        calls += 1;
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      },
    });

    assert.equal(calls, 1);
    assert.equal(fs.readFileSync(path.join(dest, 'sub', 'x.txt'), 'utf8'), 'x');
    assert.equal(fs.existsSync(src), false);
  });
});

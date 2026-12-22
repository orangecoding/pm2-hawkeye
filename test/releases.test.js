/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Release folders, shared paths, the health check after a deploy and the
 * rollback. The deploy tests clone a real local git repository; PM2 is
 * replaced by a fake that "runs" whatever the start script of the live
 * release says: a script containing CRASH keeps restarting.
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isUnderSharedPath,
  listReleases,
  normalizeSharedPaths,
  parseStatusEntries,
  releaseName,
  releasesDir,
  sharedDir,
} from '../lib/service/releases.js';
import { fakePm2, git } from './helpers/deployFixtures.js';
import { getDb, swapDb } from '../lib/storage/db.js';
import { unavailableError } from './helpers/unavailableDb.js';
import { checkHealth, healthBaseline, normalizeHealthUrl } from '../lib/service/healthCheck.js';
import { getDeployRun, resolveConfirmation, runDeploy, runRestart, runRollback } from '../lib/service/deployRunner.js';
import {
  createDeployment,
  deleteDeployment,
  getAllDeployments,
  getDeploymentById,
} from '../lib/storage/deploymentStorage.js';

describe('releases', () => {
  describe('normalizeSharedPaths', () => {
    it('trims, normalizes and drops duplicates', () => {
      assert.deepEqual(normalizeSharedPaths([' db/ ', 'data/./uploads', 'db']), {
        ok: true,
        paths: ['db', 'data/uploads'],
      });
      assert.deepEqual(normalizeSharedPaths(undefined), { ok: true, paths: [] });
    });

    it('rejects paths that leave the repository or overlap', () => {
      for (const bad of [['/etc'], ['..'], ['a/../../b'], ['.git'], ['node_modules'], ['a/node_modules'], ['.']]) {
        assert.equal(normalizeSharedPaths(bad).ok, false, JSON.stringify(bad));
      }
      assert.equal(normalizeSharedPaths(['data', 'data/uploads']).ok, false);
      assert.equal(normalizeSharedPaths('db').ok, false);
    });
  });

  it('names a release by its UTC build time and short commit', () => {
    const date = new Date(Date.UTC(2026, 11, 11, 7, 5, 9));
    assert.equal(releaseName(date, 'abcdef1234567'), '20261211-070509-abcdef1');
    assert.equal(releaseName(date, null), '20261211-070509-unknown');
  });

  it('tells which status entries fall under a shared path', () => {
    assert.equal(isUnderSharedPath('db', ['db']), true);
    assert.equal(isUnderSharedPath('db/data.sqlite', ['db']), true);
    assert.equal(isUnderSharedPath('dbx', ['db']), false);
    assert.deepEqual(parseStatusEntries('?? new.txt\0R  b.js\0a.js\0!! .env\0'), [
      { status: '??', path: 'new.txt' },
      { status: 'R ', path: 'b.js' },
      { status: '!!', path: '.env' },
    ]);
  });
});

describe('healthCheck', () => {
  const quick = { sleep: async () => {}, windowMs: 3, pollMs: 1 };
  const up = (restartTime = 0, status = 'online') => [
    { name: 'app', pm_id: 0, pm2_env: { status, restart_time: restartTime } },
  ];

  it('passes an app that stays up', async () => {
    const result = await checkHealth({
      name: 'app',
      baseline: healthBaseline(up(), 'app'),
      loadProcessList: async () => up(),
      ...quick,
    });
    assert.deepEqual(result, { ok: true });
  });

  it('fails an app that restarts, errors or is gone', async () => {
    const baseline = healthBaseline(up(2), 'app');
    const restarted = await checkHealth({ name: 'app', baseline, loadProcessList: async () => up(3), ...quick });
    assert.deepEqual(restarted, { ok: false, reason: 'app restarted 1 time after the start' });
    const errored = await checkHealth({
      name: 'app',
      baseline,
      loadProcessList: async () => up(2, 'errored'),
      ...quick,
    });
    assert.equal(errored.reason, 'app is errored');
    const gone = await checkHealth({ name: 'app', baseline, loadProcessList: async () => [], ...quick });
    assert.equal(gone.reason, 'app is gone from PM2');
  });

  it('needs one 2xx answer from the health URL', async () => {
    const baseline = healthBaseline(up(), 'app');
    let calls = 0;
    const ok = await checkHealth({
      name: 'app',
      healthUrl: 'http://127.0.0.1:1/health',
      baseline,
      loadProcessList: async () => up(),
      fetchImpl: async () => ({ status: ++calls < 2 ? 503 : 200 }),
      ...quick,
      windowMs: 1000,
    });
    assert.deepEqual(ok, { ok: true });

    const down = await checkHealth({
      name: 'app',
      healthUrl: 'http://127.0.0.1:1/health',
      baseline,
      loadProcessList: async () => up(),
      fetchImpl: async () => ({ status: 500 }),
      ...quick,
    });
    assert.equal(down.reason, 'http://127.0.0.1:1/health did not answer with 2xx (answered 500)');
  });

  it('accepts only http(s) health URLs', () => {
    assert.deepEqual(normalizeHealthUrl(''), { ok: true, url: null });
    assert.deepEqual(normalizeHealthUrl(' http://127.0.0.1:3000/health '), {
      ok: true,
      url: 'http://127.0.0.1:3000/health',
    });
    assert.equal(normalizeHealthUrl('file:///etc/passwd').ok, false);
  });
});

describe('deploying into releases', function () {
  // Every deploy clones a repository.
  this.timeout(30_000);

  let dir;
  let remote;
  let work;
  let deployPath;
  let deploymentId;
  let pm2;
  let clock;

  /** Commit a new start script to the remote branch. */
  function pushIndex(content) {
    fs.writeFileSync(path.join(work, 'index.js'), content);
    git(work, 'add', 'index.js');
    git(work, 'commit', '-q', '-m', content);
    git(work, 'push', '-q', remote, 'HEAD:refs/heads/main');
    return git(work, 'rev-parse', 'HEAD');
  }

  async function create(overrides = {}) {
    deploymentId = (
      await createDeployment({
        pm2Name: 'release-app',
        repoUrl: remote,
        branch: 'main',
        deployPath,
        startScript: 'index.js',
        installCmd: 'skip',
        ...overrides,
      })
    ).id;
    return await getDeploymentById(deploymentId);
  }

  function ops() {
    return {
      startProcess: pm2.startProcess.bind(pm2),
      loadProcessList: pm2.loadProcessList,
      saveProcessList: pm2.saveProcessList.bind(pm2),
      // Every look at the clock moves it a second on, so release names differ
      // and the health window ends after a few polls without real waiting.
      now: () => (clock += 1000),
      sleep: async () => {},
      healthWindowMs: 3000,
      healthPollMs: 1000,
    };
  }

  const deploy = async (opts = {}) =>
    runDeploy(await getDeploymentById(deploymentId), { isRedeploy: true, ops: ops(), ...opts });

  const live = () => path.basename(fs.realpathSync(deployPath));

  /** The record with its deploy history, newest first. */
  const withHistory = async () => (await getAllDeployments()).find((d) => d.id === deploymentId);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-releases-'));
    remote = path.join(dir, 'remote.git');
    work = path.join(dir, 'work');
    deployPath = path.join(dir, 'apps', 'release-app');
    fs.mkdirSync(path.dirname(deployPath));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['init', '-q', work]);
    pm2 = fakePm2();
    clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  });

  afterEach(async () => {
    if (deploymentId) await deleteDeployment(deploymentId);
    deploymentId = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('builds a release folder and points the app path at it', async () => {
    const commit = pushIndex('// one');
    await create();

    const result = await deploy({ isRedeploy: false });

    assert.deepEqual(result, { ok: true });
    assert.ok(fs.lstatSync(deployPath).isSymbolicLink());
    const releases = await listReleases(deployPath);
    assert.equal(releases.length, 1);
    assert.equal(releases[0].active, true);
    assert.equal(releases[0].commit, commit.slice(0, 7));
    assert.equal(pm2.processes.get('release-app').pm2_env.pm_cwd, deployPath);
    const record = await withHistory();
    assert.equal(record.deploys[0].commit_sha, commit);
    assert.ok(record.last_deployed_at);
  });

  it('turns a plain app folder into a release and moves its data to a shared path', async () => {
    pushIndex('// one');
    execFileSync('git', ['clone', '-q', remote, deployPath]);
    fs.mkdirSync(path.join(deployPath, 'db'));
    fs.writeFileSync(path.join(deployPath, 'db', 'data.sqlite'), 'rows');
    pushIndex('// two');
    await create({ sharedPaths: ['db'] });

    const result = await deploy();

    assert.deepEqual(result, { ok: true });
    const shared = path.join(sharedDir(deployPath), 'db');
    assert.equal(fs.readFileSync(path.join(shared, 'data.sqlite'), 'utf8'), 'rows');
    assert.equal(fs.readFileSync(path.join(deployPath, 'db', 'data.sqlite'), 'utf8'), 'rows');
    assert.ok(fs.lstatSync(path.join(deployPath, 'db')).isSymbolicLink());
    const releases = await listReleases(deployPath);
    assert.equal(releases.length, 2, 'the old folder stays as a release to roll back to');
    assert.equal(releases[0].active, true);
    assert.ok(fs.lstatSync(path.join(releasesDir(deployPath), releases[1].name, 'db')).isSymbolicLink());
  });

  it('stops an unattended deploy that would leave files of the running release behind', async () => {
    pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false });
    const before = live();
    fs.writeFileSync(path.join(deployPath, 'data.sqlite'), 'rows');
    pushIndex('// two');

    const result = await deploy({ autoConfirm: true });

    assert.equal(result.ok, false);
    assert.equal(result.permanent, true);
    assert.match(result.error, /Files of the running release would be lost: data\.sqlite\. Add them to Shared paths/);
    assert.equal(live(), before);
    assert.equal(fs.readFileSync(path.join(deployPath, 'data.sqlite'), 'utf8'), 'rows');
    assert.equal((await listReleases(deployPath)).length, 1, 'the unused release is removed');
    assert.deepEqual(
      fs.readdirSync(releasesDir(deployPath)).filter((name) => name.startsWith('.building')),
      [],
    );
  });

  it('asks before leaving files behind on a deploy started by hand', async () => {
    pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false });
    fs.writeFileSync(path.join(deployPath, 'notes.txt'), 'scratch');
    pushIndex('// two');

    const running = deploy();
    for (let i = 0; i < 200 && getDeployRun(deploymentId)?.status !== 'confirm'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const run = getDeployRun(deploymentId);
    assert.equal(run.stage, 'start');
    assert.equal(run.pendingChanges, 'notes.txt');
    assert.equal(resolveConfirmation(deploymentId, true), true);

    assert.deepEqual(await running, { ok: true });
    assert.equal(fs.existsSync(path.join(deployPath, 'notes.txt')), false);
  });

  it('rolls back to the previous release when the new one fails the health check', async () => {
    pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false });
    const good = live();
    pushIndex('CRASH');

    const result = await deploy();

    assert.equal(result.ok, false);
    assert.equal(result.permanent, true);
    assert.match(result.error, /^Health check failed: release-app restarted \d+ times? after the start\./);
    assert.match(result.error, new RegExp(`Rolled back to release ${good}\\.$`));
    assert.equal(live(), good);
    assert.equal((await listReleases(deployPath)).length, 1, 'the failed release is removed');
    assert.equal(fs.readFileSync(pm2.processes.get('release-app').pm2_env.pm_exec_path, 'utf8'), '// one');
  });

  describe('beforeActivate', () => {
    it('runs once, right before the switch', async () => {
      pushIndex('// one');
      await create();
      await deploy({ isRedeploy: false });
      const good = live();
      const startsBefore = pm2.starts.length;
      pushIndex('// two');
      const seen = [];

      const result = await deploy({
        beforeActivate: async () => {
          seen.push({ live: live(), starts: pm2.starts.length, releases: (await listReleases(deployPath)).length });
          return async () => {};
        },
      });

      assert.deepEqual(result, { ok: true });
      assert.deepEqual(seen, [{ live: good, starts: startsBefore, releases: 2 }]);
    });

    it('undoes before the previous release starts again when the health check fails', async () => {
      pushIndex('// one');
      await create();
      await deploy({ isRedeploy: false });
      pushIndex('CRASH');
      const order = [];
      const start = pm2.startProcess;
      pm2.startProcess = async function (options) {
        order.push(`start ${fs.readFileSync(path.resolve(options.cwd, options.script), 'utf8')}`);
        return start.call(this, options);
      };

      const result = await deploy({
        beforeActivate: async () => {
          order.push('hook');
          return async () => order.push('undo');
        },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(order, ['hook', 'start CRASH', 'undo', 'start // one']);
    });

    it('starts the running release again when the switch itself fails after the hook', async () => {
      pushIndex('// one');
      await create();
      await deploy({ isRedeploy: false });
      pushIndex('// two');
      const order = [];
      const start = pm2.startProcess;
      pm2.startProcess = async function (options) {
        order.push(`start ${fs.readFileSync(path.resolve(options.cwd, options.script), 'utf8')}`);
        return start.call(this, options);
      };
      const parent = path.dirname(deployPath);

      let result;
      try {
        result = await deploy({
          beforeActivate: async () => {
            order.push('hook');
            // The link cannot be replaced in a folder nobody may write to.
            fs.chmodSync(parent, 0o555);
            return async () => order.push('undo');
          },
        });
      } finally {
        fs.chmodSync(parent, 0o755);
      }

      assert.equal(result.ok, false);
      assert.deepEqual(order, ['hook', 'undo', 'start // one']);
      assert.match(result.error, /Started the running release again\./);
    });

    it('is not called and nothing is undone when the deploy fails before the switch', async () => {
      pushIndex('// one');
      await create({ installCmd: 'false' });
      const calls = [];

      const result = await deploy({
        isRedeploy: false,
        beforeActivate: async () => {
          calls.push('hook');
          return async () => calls.push('undo');
        },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(calls, []);
    });
  });

  it('stores the restore trigger in the deploy history', async () => {
    pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false, trigger: 'restore' });
    assert.equal((await withHistory()).deploys[0].triggered_by, 'restore');
  });

  it('keeps the three newest releases', async () => {
    pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false });
    for (const content of ['// two', '// three', '// four']) {
      pushIndex(content);
      assert.deepEqual(await deploy(), { ok: true });
    }
    const releases = await listReleases(deployPath);
    assert.equal(releases.length, 3);
    assert.equal(releases[0].active, true);
    assert.equal(fs.readFileSync(path.join(deployPath, 'index.js'), 'utf8'), '// four');
  });

  it('rolls back to the release before the live one and keeps the watcher off the commit it left', async () => {
    const first = pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false });
    const second = pushIndex('// two');
    await deploy();

    const result = await runRollback(await getDeploymentById(deploymentId), { ops: ops() });

    assert.deepEqual(result, { ok: true });
    assert.equal(fs.readFileSync(path.join(deployPath, 'index.js'), 'utf8'), '// one');
    const record = await withHistory();
    assert.equal(record.deploys[0].triggered_by, 'rollback');
    assert.equal(record.deploys[0].commit_sha, first);
    assert.equal(record.watch_last_commit, second);
    assert.equal(getDeployRun(deploymentId).kind, 'rollback');
  });

  it('switches back when the release it rolls back to is not healthy', async () => {
    pushIndex('CRASH');
    await create();
    // The first release crashes, but with nothing to go back to it stays.
    assert.equal((await deploy({ isRedeploy: false })).ok, false);
    pushIndex('// two');
    assert.deepEqual(await deploy(), { ok: true });
    const good = live();

    const result = await runRollback(await getDeploymentById(deploymentId), { ops: ops() });

    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(`Switched back to release ${good}\\.$`));
    assert.equal(live(), good);
  });

  it('refuses a rollback without an earlier release', async () => {
    pushIndex('// one');
    await create();
    await deploy({ isRedeploy: false });
    const result = await runRollback(await getDeploymentById(deploymentId), { ops: ops() });
    assert.deepEqual(result, { ok: false, error: 'There is no earlier release to roll back to.' });
  });

  it('restarts with the env file as it is now, without a new release', async () => {
    const envFile = path.join(dir, 'secrets', '.env');
    fs.mkdirSync(path.dirname(envFile));
    fs.writeFileSync(envFile, 'TOKEN=old\n');
    pushIndex('// one');
    await create({ pm2Options: { env_file: envFile } });
    assert.deepEqual(await deploy({ isRedeploy: false }), { ok: true });
    const release = live();
    assert.equal(pm2.starts.at(-1).env.TOKEN, 'old');

    fs.writeFileSync(envFile, 'TOKEN=new\n');
    const result = await runRestart(await getDeploymentById(deploymentId), { ops: ops() });

    assert.deepEqual(result, { ok: true });
    assert.equal(pm2.starts.at(-1).env.TOKEN, 'new');
    assert.equal(live(), release);
    assert.equal(getDeployRun(deploymentId).kind, 'restart');
    assert.equal(getDeployRun(deploymentId).status, 'success');
    assert.ok(!(await getDeploymentById(deploymentId)).deploying);
  });

  describe('saving the PM2 process list', () => {
    it('saves after a deploy and after a restart, with the environment the app runs with', async () => {
      const envFile = path.join(dir, 'secrets', '.env');
      fs.mkdirSync(path.dirname(envFile));
      fs.writeFileSync(envFile, 'TOKEN=old\n');
      pushIndex('// one');
      await create({ pm2Options: { env_file: envFile } });
      assert.deepEqual(await deploy({ isRedeploy: false }), { ok: true });
      assert.deepEqual(
        pm2.saves.map((saved) => saved['release-app'].TOKEN),
        ['old'],
      );

      fs.writeFileSync(envFile, 'TOKEN=new\n');
      assert.deepEqual(await runRestart(await getDeploymentById(deploymentId), { ops: ops() }), { ok: true });

      assert.deepEqual(
        pm2.saves.map((saved) => saved['release-app'].TOKEN),
        ['old', 'new'],
      );
    });

    it('saves after a rollback', async () => {
      pushIndex('// one');
      await create();
      await deploy({ isRedeploy: false });
      pushIndex('// two');
      await deploy();
      pm2.saves.length = 0;

      assert.deepEqual(await runRollback(await getDeploymentById(deploymentId), { ops: ops() }), { ok: true });

      assert.equal(pm2.saves.length, 1);
    });

    it('keeps the last saved list when the app does not stay up', async () => {
      pushIndex('// one');
      await create();
      await deploy({ isRedeploy: false });
      pm2.saves.length = 0;
      pushIndex('// CRASH');

      assert.equal((await deploy()).ok, false);

      assert.equal(pm2.saves.length, 0);
    });

    it('finishes the deploy when saving fails, and says so in the output', async () => {
      pushIndex('// one');
      await create();
      const failing = {
        ...ops(),
        saveProcessList: async () => {
          throw new Error('disk full');
        },
      };

      assert.deepEqual(await deploy({ isRedeploy: false, ops: failing }), { ok: true });

      const run = getDeployRun(deploymentId);
      assert.equal(run.status, 'success');
      assert.match(run.output, /Could not save the PM2 process list: disk full/);
    });
  });

  it('clears the deploying flag after the error went out, also when the database drops once', async () => {
    pushIndex('// CRASH');
    await create();
    await deploy({ isRedeploy: false });

    const shared = getDb();
    let dropped = 0;
    const restore = swapDb({
      ...shared,
      run: async (sql, params) => {
        if (/SET deploying = \?/.test(sql) && params[0] === 0 && dropped++ === 0) throw unavailableError();
        return shared.run(sql, params);
      },
    });
    let result;
    try {
      result = await runRestart(await getDeploymentById(deploymentId), { ops: ops() });
    } finally {
      restore();
    }

    assert.equal(result.ok, false);
    assert.equal(dropped, 2, 'the first reset failed, the second one went through');
    assert.equal(getDeployRun(deploymentId).status, 'error', 'the error was broadcast');
    assert.ok(!(await getDeploymentById(deploymentId)).deploying);
  });

  it('reports a restart whose app does not stay up', async () => {
    pushIndex('// CRASH');
    await create();
    await deploy({ isRedeploy: false });

    const result = await runRestart(await getDeploymentById(deploymentId), { ops: ops() });

    assert.equal(result.ok, false);
    assert.match(result.error, /^Health check failed/);
    assert.equal(getDeployRun(deploymentId).status, 'error');
    assert.ok(!(await getDeploymentById(deploymentId)).deploying);
  });
});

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
import { getDeploymentById, getDeploymentByName } from '../lib/storage/deploymentStorage.js';
import { getDeployRun } from '../lib/service/deployRunner.js';
import {
  createDeploymentRecord,
  removeDeployment,
  startDeployment,
  startRedeploy,
} from '../lib/service/deploymentOperations.js';

describe('createDeploymentRecord', () => {
  let tmp;

  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-ops-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const body = (overrides = {}) => ({
    appName: 'record_app',
    repoUrl: 'https://github.com/example/app.git',
    branch: 'main',
    startScript: 'index.js',
    installCmd: 'skip',
    ...overrides,
  });

  it('creates the record and writes the env file without starting a deploy', async () => {
    const envFile = path.join(tmp, 'env', '.env');
    const result = await createDeploymentRecord(
      body({ pm2Options: { env_file: envFile }, envFileContent: 'TOKEN=abc\n' }),
    );

    assert.equal(result.ok, true);
    assert.equal(result.deployment.pm2_name, 'record_app');
    assert.equal(result.deployment.deploy_path, path.join(config.DEPLOY_BASE_DIR, 'record_app'));
    assert.equal((await getDeploymentByName('record_app')).id, result.deployment.id);
    assert.equal(fs.readFileSync(envFile, 'utf8'), 'TOKEN=abc\n');
    assert.equal(getDeployRun(result.deployment.id), null);
  });

  it('refuses a name that exists', async () => {
    assert.equal((await createDeploymentRecord(body())).ok, true);
    const again = await createDeploymentRecord(body());
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
  });

  it('stores cluster mode with its instance count as a number', async () => {
    const result = await createDeploymentRecord(body({ pm2Options: { exec_mode: 'cluster_mode', instances: '4' } }));
    assert.equal(result.ok, true);
    assert.deepEqual((await getDeploymentByName('record_app')).pm2_options, { exec_mode: 'cluster', instances: 4 });
  });

  it('keeps PM2 options without a run mode as they are', async () => {
    assert.equal((await createDeploymentRecord(body({ pm2Options: { max_memory_restart: '300M' } }))).ok, true);
    assert.deepEqual((await getDeploymentByName('record_app')).pm2_options, { max_memory_restart: '300M' });
  });

  for (const instances of [0, 11, 2.5, -1, '', 'many']) {
    it(`refuses cluster mode with ${JSON.stringify(instances)} instances`, async () => {
      const result = await createDeploymentRecord(body({ pm2Options: { exec_mode: 'cluster', instances } }));
      assert.equal(result.ok, false);
      assert.equal(result.status, 400);
      assert.match(result.error, /between 1 and 10 instances/);
    });
  }

  it('refuses several instances in fork mode and an unknown mode', async () => {
    const fork = await createDeploymentRecord(body({ pm2Options: { exec_mode: 'fork', instances: 3 } }));
    assert.equal(fork.ok, false);
    assert.match(fork.error, /Fork mode runs one instance/);
    const unknown = await createDeploymentRecord(body({ pm2Options: { exec_mode: 'docker' } }));
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /fork or cluster/);
  });

  it('refuses an invalid name', async () => {
    const result = await createDeploymentRecord(body({ appName: '../x' }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
  });
});

describe('startRedeploy', () => {
  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
  });

  it('starts one run when two redeploys arrive at the same time', async () => {
    const created = await createDeploymentRecord({
      appName: 'race_app',
      repoUrl: 'https://github.com/example/app.git',
      branch: 'main',
      startScript: 'index.js',
      installCmd: 'skip',
    });
    const id = created.deployment.id;
    // A repository that does not exist, so the run ends fast without network.
    await getDb().run('UPDATE deployments SET repo_url = ? WHERE id = ?', ['/nonexistent/repo.git', id]);

    const [first, second] = await Promise.all([startRedeploy(id), startRedeploy(id)]);
    const results = [first, second].sort((a, b) => Number(b.ok) - Number(a.ok));
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
    assert.equal(results[1].status, 409);

    // Let the failing run finish so it does not reach into the next test.
    const deadline = Date.now() + 10000;
    while ((await getDeploymentById(id)).deploying && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await getDeploymentById(id)).deploying, 0);
  });
});

describe('startDeployment', () => {
  beforeEach(async () => {
    await getDb().run('DELETE FROM deployments');
  });

  it('holds the deploying flag when it answers, so a delete right after is refused', async () => {
    // The pre-setup script fails first, so the run ends fast without network.
    const started = await startDeployment({
      appName: 'first_run_app',
      repoUrl: 'https://github.com/example/app.git',
      branch: 'main',
      startScript: 'index.js',
      installCmd: 'skip',
      preSetupScript: 'exit 1',
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const id = started.deploymentId;

    assert.equal((await getDeploymentById(id)).deploying, 1);
    const refused = await removeDeployment(id);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);

    // Let the failing run finish so it does not reach into the next test.
    const deadline = Date.now() + 10000;
    while ((await getDeploymentById(id)).deploying && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await getDeploymentById(id)).deploying, 0);
  });
});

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
import { getDeploymentByName } from '../lib/storage/deploymentStorage.js';
import { getDeployRun } from '../lib/service/deployRunner.js';
import { createDeploymentRecord } from '../lib/service/deploymentOperations.js';

describe('createDeploymentRecord', () => {
  let tmp;

  beforeEach(() => {
    getDb().prepare('DELETE FROM deployments').run();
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

  it('creates the record and writes the env file without starting a deploy', () => {
    const envFile = path.join(tmp, 'env', '.env');
    const result = createDeploymentRecord(body({ pm2Options: { env_file: envFile }, envFileContent: 'TOKEN=abc\n' }));

    assert.equal(result.ok, true);
    assert.equal(result.deployment.pm2_name, 'record_app');
    assert.equal(result.deployment.deploy_path, path.join(config.DEPLOY_BASE_DIR, 'record_app'));
    assert.equal(getDeploymentByName('record_app').id, result.deployment.id);
    assert.equal(fs.readFileSync(envFile, 'utf8'), 'TOKEN=abc\n');
    assert.equal(getDeployRun(result.deployment.id), null);
  });

  it('refuses a name that exists', () => {
    assert.equal(createDeploymentRecord(body()).ok, true);
    const again = createDeploymentRecord(body());
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
  });

  it('stores cluster mode with its instance count as a number', () => {
    const result = createDeploymentRecord(body({ pm2Options: { exec_mode: 'cluster_mode', instances: '4' } }));
    assert.equal(result.ok, true);
    assert.deepEqual(getDeploymentByName('record_app').pm2_options, { exec_mode: 'cluster', instances: 4 });
  });

  it('keeps PM2 options without a run mode as they are', () => {
    assert.equal(createDeploymentRecord(body({ pm2Options: { max_memory_restart: '300M' } })).ok, true);
    assert.deepEqual(getDeploymentByName('record_app').pm2_options, { max_memory_restart: '300M' });
  });

  for (const instances of [0, 11, 2.5, -1, '', 'many']) {
    it(`refuses cluster mode with ${JSON.stringify(instances)} instances`, () => {
      const result = createDeploymentRecord(body({ pm2Options: { exec_mode: 'cluster', instances } }));
      assert.equal(result.ok, false);
      assert.equal(result.status, 400);
      assert.match(result.error, /between 1 and 10 instances/);
    });
  }

  it('refuses several instances in fork mode and an unknown mode', () => {
    const fork = createDeploymentRecord(body({ pm2Options: { exec_mode: 'fork', instances: 3 } }));
    assert.equal(fork.ok, false);
    assert.match(fork.error, /Fork mode runs one instance/);
    const unknown = createDeploymentRecord(body({ pm2Options: { exec_mode: 'docker' } }));
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /fork or cluster/);
  });

  it('refuses an invalid name', () => {
    const result = createDeploymentRecord(body({ appName: '../x' }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
  });
});

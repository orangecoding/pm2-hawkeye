/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Unit tests for deploymentStorage.
 *
 * All tests operate on the in-memory SQLite database initialised in setup.mjs.
 */

import { strict as assert } from 'node:assert';
import { getDb } from '../lib/storage/db.js';
import {
  createDeployment,
  getDeploymentByName,
  getDeploymentById,
  getAllDeployments,
  setDeploying,
  updateLastDeployed,
  deleteDeployment,
  getWatchedDeployments,
  updateWatchState,
  updateDeployment,
  recordDeploy,
  getDeploymentsWithoutHistory,
  purgeOldDeployHistory,
} from '../lib/storage/deploymentStorage.js';

function cleanDb() {
  getDb().prepare('DELETE FROM deployments').run();
}

/** Minimal valid opts for createDeployment. */
function baseOpts(overrides = {}) {
  return {
    pm2Name: 'test-app',
    repoUrl: 'https://github.com/owner/repo',
    branch: 'master',
    deployPath: '/tmp/apps/test-app',
    startScript: 'index.js',
    installCmd: 'npm install',
    buildCmd: null,
    preSetupScript: null,
    postSetupScript: null,
    envVars: {},
    pm2Options: {},
    ...overrides,
  };
}

describe('deploymentStorage', () => {
  beforeEach(cleanDb);

  it('createDeployment inserts a record and returns id + pm2_name', () => {
    const result = createDeployment(baseOpts());
    assert.ok(result.id, 'should have an id');
    assert.equal(result.pm2_name, 'test-app');
    assert.ok(typeof result.created_at === 'number');
  });

  it('getDeploymentByName returns the record', () => {
    createDeployment(baseOpts());
    const row = getDeploymentByName('test-app');
    assert.ok(row, 'should find the record');
    assert.equal(row.pm2_name, 'test-app');
    assert.equal(row.branch, 'master');
  });

  it('getDeploymentByName returns undefined for unknown name', () => {
    assert.equal(getDeploymentByName('no-such-app'), undefined);
  });

  it('getDeploymentById returns the record', () => {
    const { id } = createDeployment(baseOpts());
    const row = getDeploymentById(id);
    assert.ok(row);
    assert.equal(row.id, id);
  });

  it('getAllDeployments returns all records', () => {
    createDeployment(baseOpts({ pm2Name: 'app-a' }));
    createDeployment(baseOpts({ pm2Name: 'app-b' }));
    const all = getAllDeployments();
    assert.equal(all.length, 2);
    const names = all.map((r) => r.pm2_name).sort();
    assert.deepEqual(names, ['app-a', 'app-b']);
  });

  it('JSON fields round-trip correctly', () => {
    createDeployment(
      baseOpts({
        envVars: { NODE_ENV: 'production', PORT: '3000' },
        pm2Options: { instances: 2, exec_mode: 'cluster' },
      }),
    );
    const row = getDeploymentByName('test-app');
    assert.deepEqual(row.env_vars, { NODE_ENV: 'production', PORT: '3000' });
    assert.deepEqual(row.pm2_options, { instances: 2, exec_mode: 'cluster' });
  });

  it('setDeploying toggles the flag', () => {
    const { id } = createDeployment(baseOpts());
    assert.equal(getDeploymentById(id).deploying, 0);
    setDeploying(id, true);
    assert.equal(getDeploymentById(id).deploying, 1);
    setDeploying(id, false);
    assert.equal(getDeploymentById(id).deploying, 0);
  });

  it('updateLastDeployed sets last_deployed_at to now', () => {
    const { id } = createDeployment(baseOpts());
    assert.equal(getDeploymentById(id).last_deployed_at, null);
    const before = Date.now();
    updateLastDeployed(id);
    const after = Date.now();
    const ts = getDeploymentById(id).last_deployed_at;
    assert.ok(ts >= before && ts <= after, 'timestamp should be recent');
  });

  it('deleteDeployment removes the record', () => {
    const { id } = createDeployment(baseOpts());
    deleteDeployment(id);
    assert.equal(getDeploymentById(id), undefined);
  });

  it('rejects duplicate pm2_name (UNIQUE constraint)', () => {
    createDeployment(baseOpts());
    assert.throws(() => createDeployment(baseOpts()), /UNIQUE constraint failed/);
  });
  describe('discard local changes', () => {
    it('defaults to asking before discarding', () => {
      createDeployment(baseOpts());
      assert.equal(getDeploymentByName('test-app').discard_local_changes, 0);
    });

    it('stores the flag on create and update', () => {
      const { id } = createDeployment(baseOpts({ discardLocalChanges: true }));
      assert.equal(getDeploymentById(id).discard_local_changes, 1);

      updateDeployment(id, { ...baseOpts(), discardLocalChanges: false });
      assert.equal(getDeploymentById(id).discard_local_changes, 0);
    });
  });

  describe('branch watching', () => {
    it('defaults to watching disabled with a 5 minute interval', () => {
      createDeployment(baseOpts());
      const row = getDeploymentByName('test-app');
      assert.equal(row.watch_enabled, 0);
      assert.equal(row.watch_interval_minutes, 5);
      assert.equal(row.watch_last_checked_at, null);
      assert.equal(row.watch_last_commit, null);
      assert.equal(row.watch_last_error, null);
    });

    it('stores the watch fields passed to createDeployment', () => {
      createDeployment(baseOpts({ watchEnabled: true, watchIntervalMinutes: 15 }));
      const row = getDeploymentByName('test-app');
      assert.equal(row.watch_enabled, 1);
      assert.equal(row.watch_interval_minutes, 15);
    });

    it('getWatchedDeployments returns only watched records', () => {
      createDeployment(baseOpts({ pm2Name: 'watched', watchEnabled: true }));
      createDeployment(baseOpts({ pm2Name: 'unwatched' }));
      const watched = getWatchedDeployments();
      assert.equal(watched.length, 1);
      assert.equal(watched[0].pm2_name, 'watched');
    });

    it('updateWatchState writes check time, commit and error', () => {
      const { id } = createDeployment(baseOpts({ watchEnabled: true }));
      updateWatchState(id, { lastCheckedAt: 1234, lastCommit: 'abc', lastError: 'boom' });
      let row = getDeploymentById(id);
      assert.equal(row.watch_last_checked_at, 1234);
      assert.equal(row.watch_last_commit, 'abc');
      assert.equal(row.watch_last_error, 'boom');

      // A later successful poll clears the error text.
      updateWatchState(id, { lastCheckedAt: 5678, lastCommit: 'abc', lastError: null });
      row = getDeploymentById(id);
      assert.equal(row.watch_last_error, null);
    });
  });
  describe('deploy history', () => {
    const HOUR = 3_600_000;

    it('getAllDeployments lists the deploys of each deployment, newest first', () => {
      const { id } = createDeployment(baseOpts());
      createDeployment(baseOpts({ pm2Name: 'other-app' }));
      recordDeploy(id, { deployedAt: 1000, commit: 'a'.repeat(40), version: '1.0.0', triggeredBy: 'manual' });
      recordDeploy(id, { deployedAt: 2000, commit: 'b'.repeat(40), version: '1.1.0', triggeredBy: 'watcher' });

      const all = getAllDeployments();
      const deployed = all.find((d) => d.id === id);
      assert.deepEqual(deployed.deploys, [
        { deployed_at: 2000, commit_sha: 'b'.repeat(40), version: '1.1.0', triggered_by: 'watcher' },
        { deployed_at: 1000, commit_sha: 'a'.repeat(40), version: '1.0.0', triggered_by: 'manual' },
      ]);
      assert.deepEqual(all.find((d) => d.pm2_name === 'other-app').deploys, []);
    });

    it('deleting a deployment deletes its history', () => {
      const { id } = createDeployment(baseOpts());
      recordDeploy(id, { commit: null, version: '1.0.0', triggeredBy: 'mcp' });
      deleteDeployment(id);
      const left = getDb().prepare('SELECT COUNT(*) AS n FROM deployment_history').get().n;
      assert.equal(left, 0);
    });

    it('getDeploymentsWithoutHistory returns deployed records that have no history', () => {
      const { id: neverDeployed } = createDeployment(baseOpts({ pm2Name: 'never' }));
      const { id: withHistory } = createDeployment(baseOpts({ pm2Name: 'with-history' }));
      const { id: withoutHistory } = createDeployment(baseOpts({ pm2Name: 'without-history' }));
      updateLastDeployed(withHistory);
      updateLastDeployed(withoutHistory);
      recordDeploy(withHistory, { commit: null, version: '2.0.0', triggeredBy: 'manual' });

      const ids = getDeploymentsWithoutHistory().map((d) => d.id);
      assert.deepEqual(ids, [withoutHistory]);
      assert.ok(!ids.includes(neverDeployed));
    });

    it('purgeOldDeployHistory drops expired deploys but keeps the newest three', () => {
      const { id } = createDeployment(baseOpts());
      const now = Date.now();
      for (const hoursAgo of [50, 40, 30, 28, 1]) {
        recordDeploy(id, {
          deployedAt: now - hoursAgo * HOUR,
          commit: null,
          version: `${hoursAgo}`,
          triggeredBy: 'manual',
        });
      }

      const deleted = purgeOldDeployHistory(24 * HOUR, 3);

      assert.equal(deleted, 2);
      const versions = getAllDeployments()[0].deploys.map((d) => d.version);
      assert.deepEqual(versions, ['1', '28', '30']);
    });

    it('purgeOldDeployHistory keeps every deploy inside the window', () => {
      const { id } = createDeployment(baseOpts());
      const now = Date.now();
      for (const hoursAgo of [5, 4, 3, 2, 1]) {
        recordDeploy(id, {
          deployedAt: now - hoursAgo * HOUR,
          commit: null,
          version: `${hoursAgo}`,
          triggeredBy: 'manual',
        });
      }

      assert.equal(purgeOldDeployHistory(24 * HOUR, 3), 0);
      assert.equal(getAllDeployments()[0].deploys.length, 5);
    });
  });
});

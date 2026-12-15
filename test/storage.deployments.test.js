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

async function cleanDb() {
  await getDb().run('DELETE FROM deployments');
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

  it('createDeployment inserts a record and returns id + pm2_name', async () => {
    const result = await createDeployment(baseOpts());
    assert.ok(result.id, 'should have an id');
    assert.equal(result.pm2_name, 'test-app');
    assert.ok(typeof result.created_at === 'number');
  });

  it('getDeploymentByName returns the record', async () => {
    await createDeployment(baseOpts());
    const row = await getDeploymentByName('test-app');
    assert.ok(row, 'should find the record');
    assert.equal(row.pm2_name, 'test-app');
    assert.equal(row.branch, 'master');
  });

  it('getDeploymentByName returns undefined for unknown name', async () => {
    assert.equal(await getDeploymentByName('no-such-app'), undefined);
  });

  it('getDeploymentById returns the record', async () => {
    const { id } = await createDeployment(baseOpts());
    const row = await getDeploymentById(id);
    assert.ok(row);
    assert.equal(row.id, id);
  });

  it('getAllDeployments returns all records', async () => {
    await createDeployment(baseOpts({ pm2Name: 'app-a' }));
    await createDeployment(baseOpts({ pm2Name: 'app-b' }));
    const all = await getAllDeployments();
    assert.equal(all.length, 2);
    const names = all.map((r) => r.pm2_name).sort();
    assert.deepEqual(names, ['app-a', 'app-b']);
  });

  it('JSON fields round-trip correctly', async () => {
    await createDeployment(
      baseOpts({
        envVars: { NODE_ENV: 'production', PORT: '3000' },
        pm2Options: { instances: 2, exec_mode: 'cluster' },
      }),
    );
    const row = await getDeploymentByName('test-app');
    assert.deepEqual(row.env_vars, { NODE_ENV: 'production', PORT: '3000' });
    assert.deepEqual(row.pm2_options, { instances: 2, exec_mode: 'cluster' });
  });

  it('setDeploying toggles the flag', async () => {
    const { id } = await createDeployment(baseOpts());
    assert.equal((await getDeploymentById(id)).deploying, 0);
    await setDeploying(id, true);
    assert.equal((await getDeploymentById(id)).deploying, 1);
    await setDeploying(id, false);
    assert.equal((await getDeploymentById(id)).deploying, 0);
  });

  it('updateLastDeployed sets last_deployed_at to now', async () => {
    const { id } = await createDeployment(baseOpts());
    assert.equal((await getDeploymentById(id)).last_deployed_at, null);
    const before = Date.now();
    await updateLastDeployed(id);
    const after = Date.now();
    const ts = (await getDeploymentById(id)).last_deployed_at;
    assert.ok(ts >= before && ts <= after, 'timestamp should be recent');
  });

  it('deleteDeployment removes the record', async () => {
    const { id } = await createDeployment(baseOpts());
    await deleteDeployment(id);
    assert.equal(await getDeploymentById(id), undefined);
  });

  it('rejects duplicate pm2_name (UNIQUE constraint)', async () => {
    await createDeployment(baseOpts());
    await assert.rejects(createDeployment(baseOpts()), /UNIQUE constraint failed|duplicate key/);
  });
  describe('discard local changes', () => {
    it('defaults to asking before discarding', async () => {
      await createDeployment(baseOpts());
      assert.equal((await getDeploymentByName('test-app')).discard_local_changes, 0);
    });

    it('stores the flag on create and update', async () => {
      const { id } = await createDeployment(baseOpts({ discardLocalChanges: true }));
      assert.equal((await getDeploymentById(id)).discard_local_changes, 1);

      await updateDeployment(id, { ...baseOpts(), discardLocalChanges: false });
      assert.equal((await getDeploymentById(id)).discard_local_changes, 0);
    });
  });

  describe('branch watching', () => {
    it('defaults to watching disabled with a 5 minute interval', async () => {
      await createDeployment(baseOpts());
      const row = await getDeploymentByName('test-app');
      assert.equal(row.watch_enabled, 0);
      assert.equal(row.watch_interval_minutes, 5);
      assert.equal(row.watch_last_checked_at, null);
      assert.equal(row.watch_last_commit, null);
      assert.equal(row.watch_last_error, null);
    });

    it('stores the watch fields passed to createDeployment', async () => {
      await createDeployment(baseOpts({ watchEnabled: true, watchIntervalMinutes: 15 }));
      const row = await getDeploymentByName('test-app');
      assert.equal(row.watch_enabled, 1);
      assert.equal(row.watch_interval_minutes, 15);
    });

    it('getWatchedDeployments returns only watched records', async () => {
      await createDeployment(baseOpts({ pm2Name: 'watched', watchEnabled: true }));
      await createDeployment(baseOpts({ pm2Name: 'unwatched' }));
      const watched = await getWatchedDeployments();
      assert.equal(watched.length, 1);
      assert.equal(watched[0].pm2_name, 'watched');
    });

    it('updateWatchState writes check time, commit and error', async () => {
      const { id } = await createDeployment(baseOpts({ watchEnabled: true }));
      await updateWatchState(id, { lastCheckedAt: 1234, lastCommit: 'abc', lastError: 'boom' });
      let row = await getDeploymentById(id);
      assert.equal(row.watch_last_checked_at, 1234);
      assert.equal(row.watch_last_commit, 'abc');
      assert.equal(row.watch_last_error, 'boom');

      // A later successful poll clears the error text.
      await updateWatchState(id, { lastCheckedAt: 5678, lastCommit: 'abc', lastError: null });
      row = await getDeploymentById(id);
      assert.equal(row.watch_last_error, null);
    });
  });
  describe('deploy history', () => {
    const HOUR = 3_600_000;

    it('getAllDeployments lists the deploys of each deployment, newest first', async () => {
      const { id } = await createDeployment(baseOpts());
      await createDeployment(baseOpts({ pm2Name: 'other-app' }));
      await recordDeploy(id, { deployedAt: 1000, commit: 'a'.repeat(40), version: '1.0.0', triggeredBy: 'manual' });
      await recordDeploy(id, { deployedAt: 2000, commit: 'b'.repeat(40), version: '1.1.0', triggeredBy: 'watcher' });

      const all = await getAllDeployments();
      const deployed = all.find((d) => d.id === id);
      assert.deepEqual(deployed.deploys, [
        { deployed_at: 2000, commit_sha: 'b'.repeat(40), version: '1.1.0', triggered_by: 'watcher' },
        { deployed_at: 1000, commit_sha: 'a'.repeat(40), version: '1.0.0', triggered_by: 'manual' },
      ]);
      assert.deepEqual(all.find((d) => d.pm2_name === 'other-app').deploys, []);
    });

    it('deleting a deployment deletes its history', async () => {
      const { id } = await createDeployment(baseOpts());
      await recordDeploy(id, { commit: null, version: '1.0.0', triggeredBy: 'mcp' });
      await deleteDeployment(id);
      const left = (await getDb().get('SELECT COUNT(*) AS n FROM deployment_history')).n;
      assert.equal(left, 0);
    });

    it('getDeploymentsWithoutHistory returns deployed records that have no history', async () => {
      const { id: neverDeployed } = await createDeployment(baseOpts({ pm2Name: 'never' }));
      const { id: withHistory } = await createDeployment(baseOpts({ pm2Name: 'with-history' }));
      const { id: withoutHistory } = await createDeployment(baseOpts({ pm2Name: 'without-history' }));
      await updateLastDeployed(withHistory);
      await updateLastDeployed(withoutHistory);
      await recordDeploy(withHistory, { commit: null, version: '2.0.0', triggeredBy: 'manual' });

      const ids = (await getDeploymentsWithoutHistory()).map((d) => d.id);
      assert.deepEqual(ids, [withoutHistory]);
      assert.ok(!ids.includes(neverDeployed));
    });

    it('purgeOldDeployHistory drops expired deploys but keeps the newest three', async () => {
      const { id } = await createDeployment(baseOpts());
      const now = Date.now();
      for (const hoursAgo of [50, 40, 30, 28, 1]) {
        await recordDeploy(id, {
          deployedAt: now - hoursAgo * HOUR,
          commit: null,
          version: `${hoursAgo}`,
          triggeredBy: 'manual',
        });
      }

      const deleted = await purgeOldDeployHistory(24 * HOUR, 3);

      assert.equal(deleted, 2);
      const versions = (await getAllDeployments())[0].deploys.map((d) => d.version);
      assert.deepEqual(versions, ['1', '28', '30']);
    });

    it('purgeOldDeployHistory keeps every deploy inside the window', async () => {
      const { id } = await createDeployment(baseOpts());
      const now = Date.now();
      for (const hoursAgo of [5, 4, 3, 2, 1]) {
        await recordDeploy(id, {
          deployedAt: now - hoursAgo * HOUR,
          commit: null,
          version: `${hoursAgo}`,
          triggeredBy: 'manual',
        });
      }

      assert.equal(await purgeOldDeployHistory(24 * HOUR, 3), 0);
      assert.equal((await getAllDeployments())[0].deploys.length, 5);
    });
  });
});

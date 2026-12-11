---
title: "A pre-setup script that copies files into the app path reaches the running release, not the one being deployed"
author: Christian
date: 2026-12-11
branch: master
cost: { minutes: 2, tokens: 52173 }
id: l-05203dbf
scope: repo
status: active
src: agent
touches:
  - lib/service/deployRunner.js
  - lib/service/branchWatcher.js
---

## Decided
No code change. A watcher deploy that stops with "Files of the running release would be lost" is the release-folder safety net doing its job: the app keeps data in its own folder and the deployment has no Shared paths. The fix is configuration (Shared paths), then one deploy by hand, because the watcher marks that failure permanent and does not retry the same commit after the record is edited.

## Tried and ruled out
- Treating it as a bug in the leftover check: shared paths are excluded correctly, the prod deployments simply had none set.

## Watch out
- Pre-setup runs before the clone, in DEPLOY_BASE_DIR. With releases the app path is a symlink to the live release, so a script like `cp <file> <deploy_path>/conf` writes into the old release and the new one never sees it. Copying config into the new release belongs in post-setup, which runs inside the new release.
- For a file the repo tracks (Fredy's conf/config.json) this was already a no-op before releases: the old in-place deploy reverted it with reset --hard.
- Editing a deployment does not clear a permanent watcher failure (kept in memory, retryAt Infinity). Only a new commit, a deploy by hand or a Hawkeye restart does.

In the code:
- lib/service/deployRunner.js runDeploy: pre_setup via runScript(..., config.DEPLOY_BASE_DIR) before newBuildDir/clone; post_setup runs in releaseDir.
- lib/service/deployRunner.js findLeftovers: untracked/ignored files of the running release missing in the new one, shared paths and node_modules excepted.
- lib/service/branchWatcher.js checkDeployment: failedDeploys entry with retryAt Infinity for result.permanent; cleared only by a new remote commit or last_deployed_at moving past failedAt.
- Prod case: fredy_self and fredy-demo, SQLite in db/ (Fredy ignores db/*.db*), shared_paths empty.

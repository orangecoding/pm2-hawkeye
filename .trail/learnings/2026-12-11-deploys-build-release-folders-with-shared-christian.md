---
title: "Deploys build release folders with shared paths, a health check and rollback"
author: Christian
date: 2026-12-11
branch: master
id: l-40536a64
scope: repo
status: active
src: agent
touches:
  - lib/service/deployRunner.js
  - lib/service/branchWatcher.js
  - "lib/service/deploymentOperations.js#prepareEnvFile"
  - "lib/service/deployRunner.js#runRestart"
  - "src/services/deployment.js#recordDeployEvent"
  - "src/components/DeployModal.jsx#useEnvFile"
  - test/releases.test.js
  - "lib/service/envFile.js#updateEnvContent"
  - "lib/service/deploymentOperations.js#updateDeploymentEnvFile"
  - lib/transport/mcpTools.js
---

## Decided
Every deploy clones into DEPLOY_BASE_DIR/.releases/<app>/<UTC time>-<sha7> and deploy_path becomes a symlink to the live release, switched atomically (symlink next to it, then rename). PM2 keeps deploy_path as cwd: it uses path.resolve, not realpath, for pm_cwd and pm_exec_path, so activateDeployment's path checks still match. Three releases are kept, the live one always. After the restart the app is watched for 30 s (errored/stopped/restart count/gone, plus one 2xx from health_url if set); a failure switches back to the previous release and deletes the failed one. Why: the user asked for rollbackable deploys after comparing Hawkeye with Capistrano style tools; the in-place git fetch/reset left no way back.

Data the app writes (Fredy keeps its SQLite in db/ inside the app folder, fredy-demo has 223 MB there) goes into shared_paths, stored once in .shared/<app>/ and symlinked into each release. The first deploy with a new shared path moves the running release's copy there and leaves a link behind. The user picked configurable shared paths over changing Fredy or guessing automatically.

Before the switch, untracked and ignored files of the running release that the new one lacks (node_modules, shared paths and OS junk excepted) are a safety net: a manual deploy asks (confirm at stage start), an unattended one fails permanently and the old release keeps running.

Permanent failures (health check, leftovers, both copies of a shared path present) are not retried by the watcher: retryAt Infinity, one alert. A retry would take the app down again for every attempt. Transient failures keep the doubling retry.

A manual rollback sets watch_last_commit to the commit it left, so the watcher does not redeploy it until the branch moves.
- The deploy form edits only an absolute env file path outside the app folder and its releases (checkEnvFilePath in lib/service/envFile.js). Inside the app folder the file would live in a release and vanish on the next deploy. Hawkeye's own .env is compared by realpath, so a linked folder cannot reach it. File name must be .env, .env.<x> or <x>.env, since Hawkeye runs as root on prod.
- The content travels with the normal create/update body as `envFileContent` and is written before the record is saved. The form sends it only when the text differs from what it loaded, so an untouched Save never rewrites a hand-edited file.
- runRestart opens with its own stage `restart`, not `start`. The client decides a run's kind from the first event it sees, and a run first seen at stage `start` is a deploy (the leftover-files question pauses there).
- A failed restart is not undone: the code did not change, only the configuration did, and the old .env is gone.
- update_env_file (MCP, write, off by default) sets and removes single variables instead of taking the whole file: agents never read a value, so a whole-content write would wipe what they do not know about. Answers list names only.
- formatEnvValue writes plain, then '...', then `...`, then "..." with \n escapes, whichever dotenv reads back unchanged; a value no style can hold is refused, naming the variable but not the value.
- restart: true after a written file never fails the call; a restart that cannot start is reported as restartError next to it.

## Tried and ruled out
- Keeping the in-place fetch plus a separate backup copy: no atomic switch, and node_modules would be rebuilt in the live folder.
- Sharing node_modules: releases need their own for a rollback to work; it is copied with cp -a from the running release instead, so installs stay incremental.
- Retrying a failed health check with backoff like other failures: each try restarts the app into a broken state.
- A `title` on the "Save and restart" button: the accessibility tree then named the button by the title, not its visible text. Dropped.

## Watch out
- After deploying 7.6.0 on a server, apps with data in the app folder need their shared paths set before the next watcher deploy, or that deploy fails with "Files of the running release would be lost". Nothing is lost then.
- Rollback activation is preflighted (start script exists, pm2 option transitions allowed) before the switch, so a rollback does not fail on something checkable earlier.
- The legacy plain folder is moved into .releases on the first deploy, named before the new release so the order of names stays the order they went live in.
- The fake PM2 in test/releases.test.js has to keep `env` under `pm2_env.env`: activateDeployment checks every variable there and fails with "PM2 did not apply environment variable" otherwise.
- PM2 only takes a new env when Hawkeye starts the app with the full options object (activateDeployment). The plain Restart button in the process header keeps the old env.
- In test/mcp.test.js the temp env path contains "secrets", so "never returns values" is checked against the exact values, not the word secret.
